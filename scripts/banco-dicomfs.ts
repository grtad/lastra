// Il banco di prova di `dicomfs://` condiviso: un DICOM sintetico e un filesystem finto che cambia
// contenuto nei momenti peggiori. Spostato da `test-dicomfs-guard.ts` (1.3.9) senza cambiarne una
// riga, perché lo usa anche `test-esporta-parita.ts`: il lettore dell'esportazione gira sullo stesso
// disco finto del gestore. Nessun effetto all'importazione.
import type { DicomfsIO, Handle } from '../src/main/dicomfs-serve'

/** DICOM sintetico, Explicit VR Little Endian: SOPInstanceUID, matrice e pixel. */
export function dicom(
  sop: string | null,
  lato: number,
  part10 = true,
  chi: { studio?: string; paziente?: string } = {}
): Buffer {
  const elemento = (g: number, e: number, vr: string, valore: Buffer): Buffer => {
    const lungo = vr === 'OW' || vr === 'OB'
    const h = Buffer.alloc(lungo ? 12 : 8)
    h.writeUInt16LE(g, 0)
    h.writeUInt16LE(e, 2)
    h.write(vr, 4, 'latin1')
    if (lungo) h.writeUInt32LE(valore.length, 8)
    else h.writeUInt16LE(valore.length, 6)
    return Buffer.concat([h, valore])
  }
  const ui = (v: string): Buffer => Buffer.from(v.length % 2 ? `${v}\0` : v, 'latin1')
  const us = (n: number): Buffer => {
    const b = Buffer.alloc(2)
    b.writeUInt16LE(n)
    return b
  }
  const lo = (v: string): Buffer => Buffer.from(v.length % 2 ? `${v} ` : v, 'latin1')
  const corpo = Buffer.concat([
    ...(sop === null ? [] : [elemento(0x0008, 0x0018, 'UI', ui(sop))]),
    ...(chi.paziente === undefined ? [] : [elemento(0x0010, 0x0020, 'LO', lo(chi.paziente))]),
    ...(chi.studio === undefined ? [] : [elemento(0x0020, 0x000d, 'UI', ui(chi.studio))]),
    elemento(0x0028, 0x0010, 'US', us(lato)),
    elemento(0x0028, 0x0011, 'US', us(lato)),
    elemento(0x7fe0, 0x0010, 'OW', Buffer.alloc(lato * lato * 2, 7))
  ])
  if (!part10) return corpo
  const ts = elemento(0x0002, 0x0010, 'UI', ui('1.2.840.10008.1.2.1'))
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(ts.length)
  const meta = Buffer.concat([elemento(0x0002, 0x0000, 'UL', gl), ts])
  const preambolo = Buffer.alloc(132)
  preambolo.write('DICM', 128, 'latin1')
  return Buffer.concat([preambolo, meta, corpo])
}

export interface FileFinto {
  dev: number
  dati: Buffer
}

/**
 * Filesystem finto. Un handle aperto conserva il contenuto che c'era all'apertura (come un
 * descrittore sul file vero); i ganci permettono di cambiare disco, revocare la chiave o far
 * fallire una lettura esattamente fra un passo e l'altro del gestore.
 */
export class DiscoFinto implements DicomfsIO {
  file = new Map<string, FileFinto>()
  radici = new Map<string, number>()
  aperture = 0
  handleAperti = 0
  dopoStat?: () => void
  dopoLettura?: (posizione: number) => void
  erroreLettura?: (posizione: number) => string | undefined
  erroreApertura: string[] = []
  // Ganci che sospendono il gestore dentro un'attesa del disco (il test li rilascia dopo la chiusura).
  sospendiLettura?: (posizione: number) => Promise<void> | undefined
  statDevHook?: (p: string) => Promise<number>
  inChiusura?: () => void | Promise<void>

  async open(p: string): Promise<Handle> {
    this.aperture++
    const codice = this.erroreApertura.shift()
    if (codice) throw Object.assign(new Error(codice), { code: codice })
    const f = this.file.get(p)
    if (!f) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const fotografia = { dev: f.dev, dati: f.dati }
    this.handleAperti++
    const disco = this
    let chiuso = false
    return {
      async stat() {
        disco.dopoStat?.()
        return { dev: fotografia.dev, size: fotografia.dati.length } as Awaited<ReturnType<Handle['stat']>>
      },
      async read(buf: Buffer, off: number, len: number, pos: number) {
        const codice = disco.erroreLettura?.(pos)
        if (codice) throw Object.assign(new Error(codice), { code: codice })
        const sospesa = disco.sospendiLettura?.(pos)
        if (sospesa) await sospesa
        const n = Math.max(0, Math.min(len, fotografia.dati.length - pos))
        fotografia.dati.copy(buf, off, pos, pos + n)
        disco.dopoLettura?.(pos + n)
        return { bytesRead: n, buffer: buf }
      },
      async close() {
        const gancio = disco.inChiusura
        disco.inChiusura = undefined // una volta sola, alla prima chiusura
        await gancio?.()
        if (!chiuso) disco.handleAperti--
        chiuso = true
      }
    } as unknown as Handle
  }

  async statDev(p: string): Promise<number> {
    if (this.statDevHook) return this.statDevHook(p)
    const d = this.radici.get(p)
    if (d === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return d
  }
}
