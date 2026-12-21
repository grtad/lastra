// Il filesystem finto della destinazione dell'esportazione: **due volumi** con il proprio
// `dev` e il proprio albero, una tabella di montaggio che si scambia a un cancello (la chiavetta
// sostituita sulla stessa lettera), le junction (un collegamento già presente su un volume verso un
// percorso assoluto che si risolve con i montaggi di adesso), handle ancorati al nodo del volume
// d'origine (dopo lo scambio non scrivono su un altro volume), un cancello e un errore iniettabili per
// ogni operazione. Percorsi posix assoluti: un punto di montaggio è un prefisso (`/mnt/E`).
// Nessun effetto all'importazione.
import nodePath from 'node:path'
import type { DestinazioneIO, HandleDestinazione, VoceCartella } from '../src/main/esporta-scrittura'

const posix = nodePath.posix

export type NodoFinto =
  | { tipo: 'cartella' }
  | { tipo: 'file'; dati: Buffer }
  | { tipo: 'junction'; bersaglio: string }

export class VolumeFinto {
  /** L'albero: percorso relativo al volume (`''` è la radice, `Esporta/x`) → nodo. */
  readonly nodi = new Map<string, NodoFinto>([['', { tipo: 'cartella' }]])
  constructor(
    readonly nome: string,
    readonly dev: number
  ) {}
}

function errno(code: string, dettaglio?: string): Error {
  // Il messaggio porta il percorso, come quello di `fs` vero: il registro non deve mai riportarlo.
  return Object.assign(new Error(dettaglio === undefined ? code : `${code}: ${dettaglio}`), { code })
}

/** `fase` di un cancello: prima dell'operazione, o dopo che ha cambiato lo stato e prima che risponda. */
export type FaseOperazione = 'prima' | 'dopo'

interface Risolto {
  volume: VolumeFinto
  punto: string
  rel: string
  nodo?: NodoFinto
}

export class FsFinto implements DestinazioneIO {
  /** Punto di montaggio → volume. Lo scambio della chiavetta è un `monta` diverso sullo stesso punto. */
  readonly montaggi = new Map<string, VolumeFinto>()
  /** Ogni operazione, nell'ordine, `operazione percorso`. */
  readonly log: string[] = []
  /** Un cancello per ogni operazione: il test lo usa per scambiare, trattenere, annullare. */
  gancio?: (op: string, percorso: string, fase: FaseOperazione) => void | Promise<void>
  /** Il `code` di `errno` con cui far fallire un'operazione, o `undefined`. Valutato dopo il cancello `prima`. */
  errore?: (op: string, percorso: string) => string | undefined
  /** Chi scrive su un file: una scrittura che la «disco» altera (DICOMDIR sbagliato dal masterizzatore). */
  altera?: (percorsoReale: string, dati: Buffer) => Buffer
  /** Percorsi per cui `realpath` risponde altro (il maiuscolo/minuscolo del volume, un collegamento esterno al finto). */
  readonly reali = new Map<string, string>()
  /** Ogni voce creata (`mkdir`, `apri wx`, `rename`), con il volume dove è nata: `A:Esporta/x`. */
  readonly creazioni: string[] = []
  handleAperti = 0
  handleChiusi = 0

  // ---- costruzione --------------------------------------------------------------------------

  monta(punto: string, volume: VolumeFinto): void {
    this.montaggi.set(punto, volume)
  }

  smonta(punto: string): void {
    this.montaggi.delete(punto)
  }

  cartella(volume: VolumeFinto, rel: string): void {
    volume.nodi.set(rel, { tipo: 'cartella' })
  }

  file(volume: VolumeFinto, rel: string, dati: string | Buffer = 'x'): void {
    volume.nodi.set(rel, { tipo: 'file', dati: Buffer.from(dati) })
  }

  junction(volume: VolumeFinto, rel: string, bersaglio: string): void {
    volume.nodi.set(rel, { tipo: 'junction', bersaglio })
  }

  /** Tutto ciò che c'è su un volume, ordinato: `Esporta/`, `Esporta/x (3)`, `Esporta/j -> /mnt/F/Altro`. */
  albero(volume: VolumeFinto): string[] {
    const righe: string[] = []
    for (const [rel, n] of volume.nodi) {
      if (rel === '') continue
      righe.push(n.tipo === 'cartella' ? `${rel}/` : n.tipo === 'file' ? `${rel} (${n.dati.length})` : `${rel} -> ${n.bersaglio}`)
    }
    return righe.sort()
  }

  contenuto(volume: VolumeFinto, rel: string): Buffer | undefined {
    const n = volume.nodi.get(rel)
    return n?.tipo === 'file' ? n.dati : undefined
  }

  private montato(volume: VolumeFinto): boolean {
    for (const v of this.montaggi.values()) if (v === volume) return true
    return false
  }

  // ---- risoluzione --------------------------------------------------------------------------

  private risolvi(percorso: string, seguiUltimo: boolean, profondita = 0): Risolto {
    if (profondita > 8) throw errno('ELOOP')
    const p = posix.normalize(percorso)
    let punto: string | undefined
    for (const candidato of this.montaggi.keys()) {
      if ((p === candidato || p.startsWith(candidato + '/')) && (punto === undefined || candidato.length > punto.length)) punto = candidato
    }
    if (punto === undefined) throw errno('ENOENT')
    const volume = this.montaggi.get(punto) as VolumeFinto
    const comps = p.slice(punto.length).split('/').filter((c) => c !== '')
    let corrente = ''
    for (let i = 0; i < comps.length; i++) {
      const prossimo = corrente === '' ? comps[i] : `${corrente}/${comps[i]}`
      const nodo = volume.nodi.get(prossimo)
      const ultimo = i === comps.length - 1
      if (!nodo) {
        if (ultimo) return { volume, punto, rel: prossimo }
        throw errno('ENOENT')
      }
      if (nodo.tipo === 'junction' && (!ultimo || seguiUltimo)) {
        return this.risolvi(posix.join(nodo.bersaglio, ...comps.slice(i + 1)), seguiUltimo, profondita + 1)
      }
      if (!ultimo && nodo.tipo !== 'cartella') throw errno('ENOTDIR')
      corrente = prossimo
    }
    return { volume, punto, rel: corrente, nodo: volume.nodi.get(corrente) }
  }

  private async passo(op: string, percorso: string, fase: FaseOperazione): Promise<void> {
    if (fase === 'prima') this.log.push(`${op} ${percorso}`)
    await this.gancio?.(op, percorso, fase)
    if (fase === 'prima') {
      const code = this.errore?.(op, percorso)
      if (code) throw errno(code, `${op} '${percorso}'`)
    }
  }

  private async operazione<T>(op: string, percorso: string, f: () => T): Promise<T> {
    await this.passo(op, percorso, 'prima')
    const r = f()
    await this.passo(op, percorso, 'dopo')
    return r
  }

  /** Il genitore dove creare `percorso`: esiste, è una cartella, e il nome non c'è già (`EEXIST`). */
  private perCreare(percorso: string): { volume: VolumeFinto; rel: string; reale: string } {
    const genitore = this.risolvi(posix.dirname(percorso), true)
    if (!genitore.nodo) throw errno('ENOENT')
    if (genitore.nodo.tipo !== 'cartella') throw errno('ENOTDIR')
    const rel = genitore.rel === '' ? posix.basename(percorso) : `${genitore.rel}/${posix.basename(percorso)}`
    if (genitore.volume.nodi.has(rel)) throw errno('EEXIST')
    return { volume: genitore.volume, rel, reale: posix.join(genitore.punto, rel) }
  }

  // ---- DestinazioneIO -----------------------------------------------------------------------

  realpath(percorso: string): Promise<string> {
    return this.operazione('realpath', percorso, () => {
      const altro = this.reali.get(percorso)
      if (altro !== undefined) return altro
      const r = this.risolvi(percorso, true)
      if (!r.nodo) throw errno('ENOENT')
      return r.rel === '' ? r.punto : `${r.punto}/${r.rel}`
    })
  }

  stat(percorso: string): Promise<{ dev: number }> {
    return this.operazione('stat', percorso, () => {
      const r = this.risolvi(percorso, true)
      if (!r.nodo) throw errno('ENOENT')
      return { dev: r.volume.dev }
    })
  }

  elenca(percorso: string): Promise<VoceCartella[]> {
    return this.operazione('elenca', percorso, () => {
      const r = this.risolvi(percorso, true)
      if (!r.nodo) throw errno('ENOENT')
      if (r.nodo.tipo !== 'cartella') throw errno('ENOTDIR')
      const base = r.rel === '' ? '' : `${r.rel}/`
      const figli: VoceCartella[] = []
      for (const [rel, n] of r.volume.nodi) {
        if (rel === '' || !rel.startsWith(base)) continue
        const resto = rel.slice(base.length)
        if (resto === '' || resto.includes('/')) continue
        figli.push({ nome: resto, cartella: n.tipo === 'cartella' })
      }
      return figli
    })
  }

  mkdir(percorso: string): Promise<void> {
    return this.operazione('mkdir', percorso, () => {
      const c = this.perCreare(percorso)
      this.creazioni.push(`${c.volume.nome}:${c.rel}`)
      c.volume.nodi.set(c.rel, { tipo: 'cartella' })
    })
  }

  async apri(percorso: string, modo: 'wx' | 'r'): Promise<HandleDestinazione> {
    const nodoFile = await this.operazione(`apri-${modo}`, percorso, () => {
      if (modo === 'wx') {
        const c = this.perCreare(percorso)
        this.creazioni.push(`${c.volume.nome}:${c.rel}`)
        const nodo: NodoFinto = { tipo: 'file', dati: Buffer.alloc(0) }
        c.volume.nodi.set(c.rel, nodo)
        return { nodo, volume: c.volume, reale: c.reale }
      }
      const r = this.risolvi(percorso, true)
      if (!r.nodo) throw errno('ENOENT')
      if (r.nodo.tipo !== 'file') throw errno('EISDIR')
      return { nodo: r.nodo, volume: r.volume, reale: r.rel === '' ? r.punto : `${r.punto}/${r.rel}` }
    })
    this.handleAperti++
    const { nodo, volume, reale } = nodoFile
    const fs = this
    const scrivibile = modo === 'wx'
    let chiuso = false
    const vivo = (): void => {
      if (chiuso) throw errno('EBADF')
      // Un supporto che non è più montato da nessuna parte: l'handle già aperto fallisce.
      if (!fs.montato(volume)) throw errno('EIO')
    }
    return {
      stat: () =>
        fs.operazione('fh.stat', percorso, () => {
          vivo()
          return { dev: volume.dev, size: (nodo as { dati: Buffer }).dati.length }
        }),
      write: (buffer: Uint8Array, offset: number, lunghezza: number, posizione: number) =>
        fs.operazione('fh.write', percorso, () => {
          vivo()
          if (!scrivibile) throw errno('EBADF')
          const f = nodo as { tipo: 'file'; dati: Buffer }
          let nuovo: Buffer = Buffer.from(buffer.subarray(offset, offset + lunghezza))
          if (fs.altera) nuovo = fs.altera(reale, nuovo)
          const fine = posizione + nuovo.length
          const dati = Buffer.alloc(Math.max(f.dati.length, fine))
          f.dati.copy(dati)
          nuovo.copy(dati, posizione)
          f.dati = dati
          return { bytesWritten: lunghezza }
        }),
      read: (buffer: Uint8Array, offset: number, lunghezza: number, posizione: number) =>
        fs.operazione('fh.read', percorso, () => {
          vivo()
          const f = nodo as { dati: Buffer }
          const n = Math.max(0, Math.min(lunghezza, f.dati.length - posizione))
          f.dati.copy(buffer as Buffer, offset, posizione, posizione + n)
          return { bytesRead: n }
        }),
      sync: () =>
        fs.operazione('fh.sync', percorso, () => {
          vivo()
        }),
      close: () =>
        fs.operazione('fh.close', percorso, () => {
          if (!chiuso) {
            chiuso = true
            fs.handleChiusi++
          }
        })
    }
  }

  unlink(percorso: string): Promise<void> {
    return this.operazione('unlink', percorso, () => {
      const r = this.risolvi(percorso, false)
      if (!r.nodo) throw errno('ENOENT')
      if (r.nodo.tipo === 'cartella') throw errno('EISDIR')
      r.volume.nodi.delete(r.rel)
    })
  }

  rmdir(percorso: string): Promise<void> {
    return this.operazione('rmdir', percorso, () => {
      const r = this.risolvi(percorso, false)
      if (!r.nodo) throw errno('ENOENT')
      if (r.nodo.tipo !== 'cartella') throw errno('ENOTDIR')
      if (r.rel === '') throw errno('EBUSY')
      const base = `${r.rel}/`
      for (const rel of r.volume.nodi.keys()) if (rel.startsWith(base)) throw errno('ENOTEMPTY')
      r.volume.nodi.delete(r.rel)
    })
  }

  rename(da: string, a: string): Promise<void> {
    return this.operazione('rename', da, () => {
      const sorgente = this.risolvi(da, false)
      if (!sorgente.nodo) throw errno('ENOENT')
      const destinazione = this.perCreare(a)
      this.creazioni.push(`${destinazione.volume.nome}:${destinazione.rel}`)
      if (destinazione.volume !== sorgente.volume) throw errno('EXDEV')
      const spostati: Array<[string, NodoFinto]> = []
      for (const [rel, n] of sorgente.volume.nodi) {
        if (rel === sorgente.rel || rel.startsWith(`${sorgente.rel}/`)) spostati.push([rel, n])
      }
      for (const [rel] of spostati) sorgente.volume.nodi.delete(rel)
      for (const [rel, n] of spostati) sorgente.volume.nodi.set(destinazione.rel + rel.slice(sorgente.rel.length), n)
    })
  }
}
