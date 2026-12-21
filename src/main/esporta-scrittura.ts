/**
 * Il protocollo di scrittura dell'esportazione, dalla cartella provvisoria alla pulizia, con il disco
 * della destinazione **iniettato**: il motore (`esporta.ts`) non importa `fs`, e `test:esporta-motore`
 * lo prova su un filesystem finto che modella due volumi e lo scambio della chiavetta.
 *
 * **Un solo elenco** delle voci create in questa esportazione (`Scrittore.voci`), verificate o no. Una
 * voce entra nell'elenco appena `mkdir` o `open('wx')` riescono, come «non verificata», ed esce solo
 * quando Lastra l'ha tolta davvero. È l'unica fonte sia delle rimozioni sia degli avvisi di pulizia:
 *
 * - **dopo** ogni creazione si verifica la voce: per un file `fh.stat().dev` sull'handle appena aperto
 *   (ancorato all'handle, senza finestra), per una cartella `stat(voce).dev`; per la provvisoria anche
 *   il percorso reale, che deve essere la figlia diretta della destinazione reale fissata (un
 *   collegamento già presente sul supporto rimontato è un incidente). Si scrive solo su handle di voci
 *   verificate;
 * - una voce nata altrove (volume o percorso reale diversi) si toglie subito, non ricorsivamente, e
 *   esce dall'elenco solo se la rimozione riesce; l'esportazione si interrompe con «destinazione
 *   cambiata»; uno `stat`, un `realpath` o un `fh.stat()` che falliscono dopo una creazione riuscita
 *   sono lo stesso motivo, e la voce **resta** nell'elenco come non verificata;
 * - prima di ogni creazione il volume della destinazione si ricontrolla (`stat(dest).dev`, fissato
 *   alla scelta e mai rinnovato);
 * - la pulizia rimuove **tutte** le voci dell'elenco, dal basso, mai ricorsivamente, e solo se la
 *   destinazione risolve ancora nello stesso posto e sullo stesso volume: se no non rimuove niente
 *   (le voci stanno sul supporto tolto) e dichiara la pulizia non riuscita. Elenco vuoto: né
 *   pulizia né avviso.
 *
 * Nessuna eccezione porta un percorso o un testo di `fs` oltre al `code`: niente dati del paziente
 * nel registro.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import nodePath from 'node:path'
import { promisify } from 'node:util'
import type { MotivoInterruzione } from './esporta-registro'
import { codiceDi } from './esporta-lettura'

/** La semantica dei percorsi dell'esportazione (di norma `node:path`; i test usano `posix` e `win32`). */
export type PercorsoEsportazione = Pick<typeof nodePath, 'join' | 'resolve' | 'relative' | 'isAbsolute' | 'sep'>

export interface HandleDestinazione {
  stat(): Promise<{ dev: number; size: number }>
  /** Scrive `lunghezza` byte di `buffer` da `offset` alla posizione `posizione` del file. */
  write(buffer: Uint8Array, offset: number, lunghezza: number, posizione: number): Promise<{ bytesWritten: number }>
  read(buffer: Uint8Array, offset: number, lunghezza: number, posizione: number): Promise<{ bytesRead: number }>
  sync(): Promise<void>
  close(): Promise<void>
}

export interface VoceCartella {
  nome: string
  /** Una cartella vera: un collegamento (junction) non lo è. */
  cartella: boolean
}

/** Il disco della destinazione, come lo vede il motore. */
export interface DestinazioneIO {
  /** `realpath` nativo. */
  realpath(percorso: string): Promise<string>
  /** Segue i collegamenti: il `dev` di dove il percorso arriva davvero. */
  stat(percorso: string): Promise<{ dev: number }>
  elenca(percorso: string): Promise<VoceCartella[]>
  /** Non ricorsivo: `EEXIST` se c'è già qualcosa. */
  mkdir(percorso: string): Promise<void>
  /** `'wx'`: crea e fallisce con `EEXIST` se esiste; `'r'`: lettura. */
  apri(percorso: string, modo: 'wx' | 'r'): Promise<HandleDestinazione>
  unlink(percorso: string): Promise<void>
  /** Non ricorsivo. */
  rmdir(percorso: string): Promise<void>
  rename(da: string, a: string): Promise<void>
}

const realpathNativo = promisify(fs.realpath.native)

/** Il disco vero (Node). Il resto del motore non importa `fs`. */
export const ioDestinazioneFs: DestinazioneIO = {
  realpath: (p) => realpathNativo(p),
  stat: async (p) => ({ dev: (await fsp.stat(p)).dev }),
  elenca: async (p) => (await fsp.readdir(p, { withFileTypes: true })).map((d) => ({ nome: d.name, cartella: d.isDirectory() })),
  mkdir: async (p) => {
    await fsp.mkdir(p)
  },
  apri: async (p, modo) => {
    const fh = await fsp.open(p, modo)
    return {
      stat: async () => {
        const st = await fh.stat()
        return { dev: st.dev, size: st.size }
      },
      write: (buffer, offset, lunghezza, posizione) => fh.write(buffer, offset, lunghezza, posizione),
      read: (buffer, offset, lunghezza, posizione) => fh.read(buffer, offset, lunghezza, posizione),
      sync: () => fh.sync(),
      close: () => fh.close()
    }
  },
  unlink: (p) => fsp.unlink(p),
  rmdir: (p) => fsp.rmdir(p),
  rename: (da, a) => fsp.rename(da, a)
}

/** L'esportazione si ferma, con il suo motivo d'interruzione e, se c'è, il `code` di `fs` (mai altro testo). */
export class InterruzioneEsportazione extends Error {
  constructor(
    readonly motivo: MotivoInterruzione,
    readonly codice?: string
  ) {
    super(motivo)
  }
}

/** Un errore di `fs` durante una scrittura o una creazione, nel motivo d'interruzione che gli spetta. */
export function interruzioneDaErroreFs(err: unknown): InterruzioneEsportazione {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const codice = codiceDi(err)
  if (code === 'ENOSPC' || code === 'EDQUOT') return new InterruzioneEsportazione('spazio-esaurito', codice)
  if (code === 'EEXIST') return new InterruzioneEsportazione('voce-inattesa', codice)
  // La cartella che doveva esserci non c'è più: supporto estratto o scambiato.
  if (code === 'ENOENT' || code === 'ENOTDIR') return new InterruzioneEsportazione('destinazione-cambiata', codice)
  return new InterruzioneEsportazione('errore-scrittura', codice)
}

/** Le regole del protocollo che i controlli negativi spengono, una per una. Solo prove. */
export interface ManopoleScrittura {
  /** Il volume della destinazione non si ricontrolla (prima di ogni creazione, pubblicazione, pulizia): `senzaVolumeDestinazione`. */
  senzaVolumeDestinazione?: boolean
  /** Il volume della voce non si verifica dopo la creazione: `senzaVolumeDopoCreazione`. */
  senzaVolumeDopoCreazione?: boolean
  /** Il percorso reale della provvisoria non si verifica: `senzaRealpathProvvisoria`. */
  senzaRealpathProvvisoria?: boolean
  /** Il percorso reale della destinazione non si ricontrolla (pubblicazione, pulizia): `senzaRealpath`. */
  senzaRealpath?: boolean
  /** La pulizia non rimuove niente: `senzaPulizia`. */
  senzaPulizia?: boolean
}

export interface VoceElenco {
  percorso: string
  tipo: 'cartella' | 'file'
  verificata: boolean
}

export interface DestinazioneFissata {
  /** Percorso reale della destinazione, fissato alla scelta. */
  reale: string
  /** `stat(reale).dev` alla scelta: mai rinnovato. */
  dev: number
}

/** Il protocollo di scrittura, per una esportazione. */
export class Scrittore {
  /** L'elenco della pulizia: ogni voce creata e non ancora tolta, in ordine di creazione. */
  readonly voci: VoceElenco[] = []

  constructor(
    private readonly io: DestinazioneIO,
    private readonly dest: DestinazioneFissata,
    private readonly path: PercorsoEsportazione,
    private readonly insensibile: boolean,
    private readonly m: ManopoleScrittura = {}
  ) {}

  private norm(p: string): string {
    const r = this.path.resolve(p)
    return this.insensibile ? r.toLowerCase() : r
  }

  /** `stat(dest).dev === devDest`: se no, «destinazione cambiata». Uno `stat` che fallisce vale lo stesso. */
  async controllaVolume(): Promise<void> {
    if (this.m.senzaVolumeDestinazione) return
    let dev: number
    try {
      dev = (await this.io.stat(this.dest.reale)).dev
    } catch (err) {
      throw interruzioneDaErroreFs(err)
    }
    if (dev !== this.dest.dev) throw new InterruzioneEsportazione('destinazione-cambiata')
  }

  /** La destinazione risolve ancora nello stesso posto (percorso reale uguale a quello fissato)? */
  async controllaRealpath(): Promise<void> {
    if (this.m.senzaRealpath) return
    let reale: string
    try {
      reale = await this.io.realpath(this.dest.reale)
    } catch (err) {
      throw interruzioneDaErroreFs(err)
    }
    if (this.norm(reale) !== this.norm(this.dest.reale)) throw new InterruzioneEsportazione('destinazione-cambiata')
  }

  /** Una cartella (non ricorsiva). La provvisoria passa anche dal controllo del percorso reale. */
  async creaCartella(percorso: string, provvisoria = false): Promise<void> {
    await this.crea(percorso, 'cartella', provvisoria)
  }

  /** Un file nuovo: l'handle torna solo se la voce è verificata. */
  async creaFile(percorso: string): Promise<HandleDestinazione> {
    return (await this.crea(percorso, 'file', false)) as HandleDestinazione
  }

  private async crea(percorso: string, tipo: 'cartella' | 'file', provvisoria: boolean): Promise<HandleDestinazione | undefined> {
    await this.controllaVolume()
    let fh: HandleDestinazione | undefined
    try {
      if (tipo === 'cartella') await this.io.mkdir(percorso)
      else fh = await this.io.apri(percorso, 'wx')
    } catch (err) {
      // La creazione non è riuscita: la voce non è di Lastra e non entra nell'elenco (`EEXIST` compreso).
      throw interruzioneDaErroreFs(err)
    }
    const voce: VoceElenco = { percorso, tipo, verificata: false }
    this.voci.push(voce)

    let dev: number
    let reale: string | undefined
    try {
      dev = tipo === 'file' ? (await (fh as HandleDestinazione).stat()).dev : (await this.io.stat(percorso)).dev
      if (provvisoria) reale = await this.io.realpath(percorso)
    } catch (err) {
      // `ENOENT` dopo una creazione riuscita: supporto estratto o secondo scambio. La voce resta non verificata.
      await this.chiudi(fh)
      throw new InterruzioneEsportazione('destinazione-cambiata', codiceDi(err))
    }
    const volumeSbagliato = dev !== this.dest.dev && !this.m.senzaVolumeDopoCreazione
    const percorsoSbagliato =
      provvisoria && reale !== undefined && this.norm(reale) !== this.norm(percorso) && !this.m.senzaRealpathProvvisoria
    if (volumeSbagliato || percorsoSbagliato) {
      // Nata altrove, vuota e di Lastra: si toglie subito, sul percorso reale appena letto se c'è.
      await this.chiudi(fh)
      await this.togliVoce(voce, provvisoria && reale !== undefined ? reale : percorso)
      throw new InterruzioneEsportazione('destinazione-cambiata')
    }
    voce.verificata = true
    return fh
  }

  /** `unlink` o `rmdir` non ricorsivo; la voce esce dall'elenco solo se la rimozione riesce. */
  private async togliVoce(voce: VoceElenco, percorso: string): Promise<boolean> {
    try {
      if (voce.tipo === 'file') await this.io.unlink(percorso)
      else await this.io.rmdir(percorso)
    } catch {
      return false
    }
    const i = this.voci.indexOf(voce)
    if (i >= 0) this.voci.splice(i, 1)
    return true
  }

  /** Toglie una voce dell'elenco per percorso (un file scritto a metà, una serie rimasta vuota). */
  async togli(percorso: string): Promise<boolean> {
    const voce = this.voci.find((v) => v.percorso === percorso)
    return voce === undefined ? true : this.togliVoce(voce, percorso)
  }

  private async chiudi(fh: HandleDestinazione | undefined): Promise<void> {
    try {
      await fh?.close()
    } catch {
      // un handle che non si chiude non cambia la decisione: la voce è nell'elenco
    }
  }

  /**
   * La pulizia. Elenco vuoto: niente. Altrimenti, se la destinazione non risolve più nello stesso posto
   * o il volume è cambiato non si rimuove niente; se no tutte le voci dal basso verso l'alto. Le voci
   * rimaste sono la pulizia non riuscita. Nessuna rimozione è ricorsiva.
   */
  async pulisci(): Promise<{ rimaste: number }> {
    if (this.voci.length === 0) return { rimaste: 0 }
    if (this.m.senzaPulizia) return { rimaste: this.voci.length }
    try {
      await this.controllaRealpath()
      await this.controllaVolume()
    } catch {
      return { rimaste: this.voci.length }
    }
    for (let i = this.voci.length - 1; i >= 0; i--) {
      const voce = this.voci[i]
      try {
        if (voce.tipo === 'file') await this.io.unlink(voce.percorso)
        else await this.io.rmdir(voce.percorso)
        this.voci.splice(i, 1)
      } catch {
        // resta nell'elenco: la pulizia è dichiarata non riuscita
      }
    }
    return { rimaste: this.voci.length }
  }
}
