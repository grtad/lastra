// Costruttore di DICOM sintetici condiviso dai test dell'esportazione (1.3.9): spostato da
// `test-esporta-parita.ts` senza cambiarne una riga di logica, perché lo usa anche
// `test-esporta-motore.ts`. Nessun effetto all'importazione.
import { deflateRawSync } from 'node:zlib'
// ---------------------------------------------------------------------------------------------
// Costruttore di DICOM sintetici

export const SOP_A = '1.2.826.0.1.3680043.9999.50.11'
export const SOP_B = '1.2.826.0.1.3680043.9999.50.12'
export const SOP_CLASS = '1.2.840.10008.5.1.4.1.1.7'
export const STUDIO = '1.2.826.0.1.3680043.9999.50.1'
export const ALTRO_STUDIO = '1.2.826.0.1.3680043.9999.50.2'
export const SERIE = '1.2.826.0.1.3680043.9999.50.21'
export const TS_EXPLICIT = '1.2.840.10008.1.2.1'
export const TS_IMPLICIT = '1.2.840.10008.1.2'
export const TS_DEFLATED = '1.2.840.10008.1.2.1.99'
export const MIB = 1024 * 1024

export const VR_LUNGHE = new Set(['OB', 'OW', 'OD', 'OF', 'SQ', 'UN', 'UT', 'UR', 'UC'])

export function elemento(g: number, e: number, vr: string, valore: Buffer, implicito = false): Buffer {
  if (implicito) {
    const h = Buffer.alloc(8)
    h.writeUInt16LE(g, 0)
    h.writeUInt16LE(e, 2)
    h.writeUInt32LE(valore.length, 4)
    return Buffer.concat([h, valore])
  }
  const lungo = VR_LUNGHE.has(vr)
  const h = Buffer.alloc(lungo ? 12 : 8)
  h.writeUInt16LE(g, 0)
  h.writeUInt16LE(e, 2)
  h.write(vr, 4, 2, 'latin1')
  if (lungo) h.writeUInt32LE(valore.length, 8)
  else h.writeUInt16LE(valore.length, 6)
  return Buffer.concat([h, valore])
}

export const ui = (v: string): Buffer => Buffer.from(v.length % 2 ? `${v}\0` : v, 'latin1')
export const testo = (v: string | Buffer): Buffer => {
  const b = typeof v === 'string' ? Buffer.from(v, 'latin1') : v
  return b.length % 2 ? Buffer.concat([b, Buffer.from(' ')]) : b
}
export const us = (n: number): Buffer => {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n)
  return b
}

export interface Opz {
  sop?: string | null
  sopClass?: string | null
  studio?: string | null
  serie?: string | null
  paziente?: string | null
  /** Issuer of Patient ID (0010,0021), dopo il PatientID. */
  emittente?: string | null
  nome?: string | Buffer | null
  charset?: string
  descrizione?: string
  lato?: number
  part10?: boolean
  implicito?: boolean
  deflated?: boolean
  metaMonca?: boolean
  metaSop?: string
  /** Byte di un elemento privato fra il SOP e il PatientID: sposta l'identità oltre il prefisso. */
  privati?: number
  /** Un PDF incapsulato: (0042,0010), (0042,0011) e, dopo il documento, (0042,0012). */
  pdf?: Buffer
  /**
   * Pixel Data incapsulato (lunghezza indefinita): una voce per frammento, preceduti da un
   * Basic Offset Table vuoto e seguiti dal delimitatore di sequenza. Solo Explicit VR.
   */
  frammenti?: Buffer[]
  /** Un oggetto di immagine senza (0028,0010) e (0028,0011), con il Pixel Data. */
  senzaRighe?: boolean
  /** Un oggetto di immagine con Rows e Columns ma senza il Pixel Data. */
  senzaPixel?: boolean
  mime?: string
}

/** Un item di sequenza (FFFE,E000) con `n` byte di valore, o un delimitatore (FFFE,E0DD) di lunghezza zero. */
export function itemIncapsulato(valore: Buffer | 'fine'): Buffer {
  const h = Buffer.alloc(8)
  h.writeUInt16LE(0xfffe, 0)
  h.writeUInt16LE(valore === 'fine' ? 0xe0dd : 0xe000, 2)
  h.writeUInt32LE(valore === 'fine' ? 0 : valore.length, 4)
  return valore === 'fine' ? h : Buffer.concat([h, valore])
}

/** Pixel Data (7FE0,0010) OB a lunghezza indefinita: tabella degli offset vuota, un item per frammento, delimitatore. */
export function pixelIncapsulato(frammenti: Buffer[]): Buffer {
  const h = Buffer.alloc(12)
  h.writeUInt16LE(0x7fe0, 0)
  h.writeUInt16LE(0x0010, 2)
  h.write('OB', 4, 2, 'latin1')
  h.writeUInt32LE(0xffffffff, 8)
  return Buffer.concat([h, itemIncapsulato(Buffer.alloc(0)), ...frammenti.map((f) => itemIncapsulato(f)), itemIncapsulato('fine')])
}

/** Il dataset (senza meta) nell'ordine dei tag. */
export function dataset(o: Opz, implicito: boolean): Buffer {
  const e = (g: number, el: number, vr: string, v: Buffer): Buffer => elemento(g, el, vr, v, implicito)
  const parti: Buffer[] = []
  if (o.charset !== undefined) parti.push(e(0x0008, 0x0005, 'CS', testo(o.charset)))
  if (o.sopClass !== null) parti.push(e(0x0008, 0x0016, 'UI', ui(o.sopClass ?? SOP_CLASS)))
  if (o.sop !== null) parti.push(e(0x0008, 0x0018, 'UI', ui(o.sop ?? SOP_A)))
  if (o.descrizione !== undefined) parti.push(e(0x0008, 0x1030, 'LO', testo(o.descrizione)))
  if (o.privati) parti.push(e(0x0009, 0x1001, 'OB', Buffer.alloc(o.privati, 0x5a)))
  if (o.nome !== null) parti.push(e(0x0010, 0x0010, 'PN', testo(o.nome ?? 'ROSSI^MARIO')))
  if (o.paziente !== null) parti.push(e(0x0010, 0x0020, 'LO', testo(o.paziente ?? 'PAZ1')))
  if (o.emittente !== undefined && o.emittente !== null) parti.push(e(0x0010, 0x0021, 'LO', testo(o.emittente)))
  if (o.studio !== null) parti.push(e(0x0020, 0x000d, 'UI', ui(o.studio ?? STUDIO)))
  if (o.serie !== null) parti.push(e(0x0020, 0x000e, 'UI', ui(o.serie ?? SERIE)))
  if (o.pdf) {
    parti.push(e(0x0042, 0x0010, 'ST', testo('Referto')))
    parti.push(e(0x0042, 0x0011, 'OB', o.pdf.length % 2 ? Buffer.concat([o.pdf, Buffer.alloc(1)]) : o.pdf))
    parti.push(e(0x0042, 0x0012, 'LO', testo(o.mime ?? 'application/pdf')))
  } else {
    const lato = o.lato ?? 16
    if (!o.senzaRighe) {
      parti.push(e(0x0028, 0x0010, 'US', us(lato)))
      parti.push(e(0x0028, 0x0011, 'US', us(lato)))
    }
    if (!o.senzaPixel) parti.push(o.frammenti ? pixelIncapsulato(o.frammenti) : e(0x7fe0, 0x0010, 'OW', Buffer.alloc(lato * lato * 2, 7)))
  }
  return Buffer.concat(parti)
}

/** Un file DICOM sintetico: Part10 con meta completo (di norma), o dataset grezzo senza preambolo. */
export function costruisci(o: Opz = {}): Buffer {
  const implicito = o.implicito ?? false
  const part10 = o.part10 ?? true
  if (!part10) return dataset(o, implicito)
  const ts = o.deflated ? TS_DEFLATED : implicito ? TS_IMPLICIT : TS_EXPLICIT
  const sopClass = o.sopClass ?? SOP_CLASS
  const sop = o.sop ?? SOP_A
  const resto = Buffer.concat([
    elemento(0x0002, 0x0001, 'OB', Buffer.from([0, 1])),
    ...(o.metaMonca ? [] : [elemento(0x0002, 0x0002, 'UI', ui(sopClass ?? SOP_CLASS)), elemento(0x0002, 0x0003, 'UI', ui(o.metaSop ?? sop))]),
    elemento(0x0002, 0x0010, 'UI', ui(ts))
  ])
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(resto.length)
  const meta = Buffer.concat([elemento(0x0002, 0x0000, 'UL', gl), resto])
  const preambolo = Buffer.alloc(132)
  preambolo.write('DICM', 128, 'latin1')
  const corpo = dataset(o, implicito && !o.deflated)
  return Buffer.concat([preambolo, meta, o.deflated ? deflateRawSync(corpo) : corpo])
}

/** Byte incomprimibili (deterministici): il Deflated resta oltre il prefisso. */
export function rumore(n: number): Buffer {
  const b = Buffer.alloc(n)
  let x = 2463534242 // xorshift32
  for (let i = 0; i < n; i++) {
    x ^= x << 13
    x >>>= 0
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    b[i] = x & 0xff
  }
  return b
}

/** Il file con un elemento privato (0009,1001) di `privato` byte fra il SOP e il PatientID. */
export function costruisciConPrivato(o: Opz, privato: Buffer): Buffer {
  const implicito = o.implicito ?? false
  const e = (g: number, el: number, vr: string, v: Buffer): Buffer => elemento(g, el, vr, v, implicito && !o.deflated)
  const base = dataset({ ...o, privati: 0 }, implicito && !o.deflated)
  // Il privato va dopo (0008,0018) e prima di (0010,0010): si spezza il dataset sul primo elemento (0010,xxxx).
  const taglio = trovaTag(base, 0x0010, 0x0010, implicito && !o.deflated)
  const corpo = Buffer.concat([base.subarray(0, taglio), e(0x0009, 0x1001, 'OB', privato), base.subarray(taglio)])
  const part10 = costruisci({ ...o, privati: 0, deflated: o.deflated })
  // Ricostruisce il file con il corpo nuovo: stessa intestazione (preambolo e meta) del Part10 base.
  const lunghezzaCorpoVecchio = (o.deflated ? deflateRawSync(base) : base).length
  const intestazione = part10.subarray(0, part10.length - lunghezzaCorpoVecchio)
  return Buffer.concat([intestazione, o.deflated ? deflateRawSync(corpo) : corpo])
}

export function trovaTag(buf: Buffer, g: number, e: number, implicito: boolean): number {
  let pos = 0
  while (pos + 8 <= buf.length) {
    const gg = buf.readUInt16LE(pos)
    const ee = buf.readUInt16LE(pos + 2)
    if (gg === g && ee === e) return pos
    let lunghezza: number
    let header: number
    if (implicito) {
      lunghezza = buf.readUInt32LE(pos + 4)
      header = 8
    } else {
      const vr = buf.toString('latin1', pos + 4, pos + 6)
      if (VR_LUNGHE.has(vr)) {
        lunghezza = buf.readUInt32LE(pos + 8)
        header = 12
      } else {
        lunghezza = buf.readUInt16LE(pos + 6)
        header = 8
      }
    }
    pos += header + lunghezza
  }
  throw new Error('tag non trovato')
}
