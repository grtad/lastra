import dicomParser from 'dicom-parser'

/**
 * Alcuni CD non conformi scrivono i DICOM come dataset grezzo, senza preambolo di 128 byte
 * né magic 'DICM' (prassi di software di masterizzazione molto datati). dicom-parser sa
 * comunque interpretarli se gli si forza la transfer syntax (readPart10Header, non trovando
 * 'DICM', riparte da offset 0 usando quella indicata). Si tenta prima Implicit VR Little
 * Endian — la codifica storica dei dump grezzi — poi Explicit VR Little Endian.
 */
export const PIXEL_DATA_TAG = 'x7fe00010'
const IMPLICIT_VR_LE = '1.2.840.10008.1.2'
const EXPLICIT_VR_LE = '1.2.840.10008.1.2.1'
const CANDIDATE_TRANSFER_SYNTAXES = [IMPLICIT_VR_LE, EXPLICIT_VR_LE]
const MAX_PLAUSIBLE_DIMENSION = 16384

/** True se il buffer ha il preambolo Part10: 128 byte e poi `DICM` (servono almeno 132 byte). */
export function haMagicDicm(buf: Buffer): boolean {
  return buf.length >= 132 && buf.toString('latin1', 128, 132) === 'DICM'
}

export interface HeaderlessParse {
  transferSyntax: string
  dataSet: dicomParser.DataSet
}

function isPlausibleImageDataSet(ds: dicomParser.DataSet): boolean {
  const rows = ds.uint16('x00280010')
  const columns = ds.uint16('x00280011')
  return (
    !!rows && !!columns && rows > 0 && rows <= MAX_PLAUSIBLE_DIMENSION && columns <= MAX_PLAUSIBLE_DIMENSION
  )
}

/**
 * Prova a leggere un buffer privo di preambolo/magic come dataset DICOM grezzo.
 * Restituisce null se nessuna delle transfer syntax candidate produce un'immagine plausibile
 * (in quel caso il file semplicemente non è un DICOM, es. un file di sistema del CD).
 */
export function parseHeaderless(buf: Buffer, untilTag?: string): HeaderlessParse | null {
  for (const transferSyntax of CANDIDATE_TRANSFER_SYNTAXES) {
    try {
      const dataSet = dicomParser.parseDicom(buf, { untilTag, TransferSyntaxUID: transferSyntax })
      if (isPlausibleImageDataSet(dataSet)) return { transferSyntax, dataSet }
    } catch {
      // formato non compatibile con questa ipotesi: si prova la successiva
    }
  }
  return null
}

/** Codifica Explicit VR Little Endian di un elemento a VR corta (header fisso a 8 byte). */
function encodeShortElement(group: number, element: number, vr: string, value: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt16LE(group, 0)
  header.writeUInt16LE(element, 2)
  header.write(vr, 4, 2, 'ascii')
  header.writeUInt16LE(value.length, 6)
  return Buffer.concat([header, value])
}

/**
 * CS-AGGANCIO(19): `dcmjs` (via `@cornerstonejs/metadata`) pretende il group length come primo elemento dopo DICM — verifica: `dcmjs` `DicomMessage.readFile`; coperto da APRI-CD su testdata-headerless
 * Meta-gruppo minimo: (0002,0000) FileMetaInformationGroupLength + (0002,0010)
 * TransferSyntaxUID. dicom-parser da solo si accontenterebbe del solo secondo elemento (il
 * ciclo di lettura del meta-gruppo si ferma al primo tag fuori dal gruppo 0002), ma altri
 * consumer nella pipeline del renderer (dcmjs, usato da @cornerstonejs/metadata per i
 * metadati) pretendono che il PRIMO tag dopo 'DICM' sia proprio il group length, altrimenti
 * rifiutano il file — va quindi incluso anche se il suo valore non serve a noi.
 */
function encodeMetaGroup(transferSyntax: string): Buffer {
  const tsValue = transferSyntax.length % 2 === 0 ? transferSyntax : `${transferSyntax}\0`
  const tsElement = encodeShortElement(0x0002, 0x0010, 'UI', Buffer.from(tsValue, 'ascii'))
  const groupLengthValue = Buffer.alloc(4)
  groupLengthValue.writeUInt32LE(tsElement.length, 0)
  const groupLengthElement = encodeShortElement(0x0002, 0x0000, 'UL', groupLengthValue)
  return Buffer.concat([groupLengthElement, tsElement])
}

/**
 * Antepone un preambolo Part10 minimo e valido a un dataset grezzo senza header, così
 * qualunque lettore che si aspetti un file DICOM standard (in particolare il loader immagini
 * del renderer, che non offre un'opzione per bypassare il controllo del magic) lo riconosce
 * correttamente. Il dataset originale non viene toccato, solo preceduto dai byte mancanti.
 */
export function wrapAsPart10(raw: Buffer, transferSyntax: string): Buffer {
  const preamble = Buffer.alloc(128) // zeri: nessun significato per i lettori standard
  const magic = Buffer.from('DICM', 'ascii')
  return Buffer.concat([preamble, magic, encodeMetaGroup(transferSyntax), raw])
}

// ---------------------------------------------------------------------------------------------
// Meta-gruppo completo per l'esportazione

/**
 * UID d'implementazione di Lastra (0002,0012), fisso: un UUID v4 generato una volta
 * e scritto nella radice `2.25` (UUID come UID, ITU-T X.667). Non cambia da una versione all'altra:
 * la versione sta in (0002,0013).
 */
export const UID_IMPLEMENTAZIONE_LASTRA = '2.25.71372254549127946392915066131342134764'
/** (0002,0013) ImplementationVersionName (SH, al più 16 caratteri). */
export const VERSIONE_IMPLEMENTAZIONE_LASTRA = 'LASTRA_139'

const FORMA_UID = /^[0-9]+(\.[0-9]+)*$/

/** Elemento UI (VR corta): valore con il NUL di riempimento se la lunghezza è dispari. */
function encodeUI(group: number, element: number, uid: string): Buffer {
  const valore = uid.length % 2 === 0 ? uid : `${uid}\0`
  return encodeShortElement(group, element, 'UI', Buffer.from(valore, 'ascii'))
}

/** (0002,0001) FileMetaInformationVersion: OB, VR lunga (header da 12 byte), valore `00 01`. */
function encodeVersioneMeta(): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16LE(0x0002, 0)
  header.writeUInt16LE(0x0001, 2)
  header.write('OB', 4, 2, 'ascii')
  header.writeUInt32LE(2, 8)
  return Buffer.concat([header, Buffer.from([0x00, 0x01])])
}

/**
 * Il meta-gruppo completo di PS3.10 per un dataset senza preambolo: (0002,0000) lunghezza del
 * gruppo, (0002,0001) versione `00 01`, (0002,0002) SOP Class e (0002,0003) SOP Instance dal
 * dataset, (0002,0010) transfer syntax, (0002,0012) UID d'implementazione di Lastra, (0002,0013)
 * `LASTRA_139`. In ordine di tag, la lunghezza del gruppo esatta.
 */
function encodeMetaGruppoCompleto(transferSyntax: string, sopClassUID: string, sopInstanceUID: string): Buffer {
  for (const uid of [transferSyntax, sopClassUID, sopInstanceUID]) {
    if (uid.length === 0 || uid.length > 64 || !FORMA_UID.test(uid)) throw new RangeError('uid-non-valido')
  }
  const versione = Buffer.from(VERSIONE_IMPLEMENTAZIONE_LASTRA, 'ascii')
  const resto = Buffer.concat([
    encodeVersioneMeta(),
    encodeUI(0x0002, 0x0002, sopClassUID),
    encodeUI(0x0002, 0x0003, sopInstanceUID),
    encodeUI(0x0002, 0x0010, transferSyntax),
    encodeUI(0x0002, 0x0012, UID_IMPLEMENTAZIONE_LASTRA),
    encodeShortElement(0x0002, 0x0013, 'SH', versione.length % 2 === 0 ? versione : Buffer.concat([versione, Buffer.from(' ')]))
  ])
  const lunghezza = Buffer.alloc(4)
  lunghezza.writeUInt32LE(resto.length, 0)
  return Buffer.concat([encodeShortElement(0x0002, 0x0000, 'UL', lunghezza), resto])
}

/**
 * Come `wrapAsPart10`, ma con il meta-gruppo **completo**, per i file che l'esportazione
 * scrive senza preambolo. `wrapAsPart10` non si tocca: i suoi byte li vede l'autorun.
 * Il dataset esce intatto, preceduto dal solo preambolo e dal meta-gruppo. SOP Class e SOP
 * Instance sono quelli del dataset (`valutaRappresentabilita` dice se ci sono e se sono leggibili).
 */
export function wrapAsPart10Completo(
  raw: Buffer,
  transferSyntax: string,
  sopClassUID: string,
  sopInstanceUID: string
): Buffer {
  const preamble = Buffer.alloc(128)
  const magic = Buffer.from('DICM', 'ascii')
  return Buffer.concat([preamble, magic, encodeMetaGruppoCompleto(transferSyntax, sopClassUID, sopInstanceUID), raw])
}

/**
 * Perché un file non si può esportare: si conta a parte, non si copia.
 * - `identita-illeggibile`: il parse non arriva a SOP Class e SOP Instance;
 * - `senza-sop-class`, `senza-sop-instance`: (0008,0016) o (0008,0018) assenti o vuoti nel dataset;
 * - `meta-monco`: Part10 senza (0002,0002), (0002,0003) o (0002,0010) (quelli da cui il DICOMDIR
 *   prende (0004,1510), (0004,1511) e (0004,1512)); `wrapAsPart10` ne produce uno così;
 * - `meta-discordante`: (0002,0002) o (0002,0003) diversi da (0008,0016) o (0008,0018).
 */
export type MotivoNonRappresentabile =
  | 'identita-illeggibile'
  | 'senza-sop-class'
  | 'senza-sop-instance'
  | 'meta-monco'
  | 'meta-discordante'

export type Rappresentabilita =
  | { rappresentabile: true; sopClassUID: string; sopInstanceUID: string; transferSyntax: string }
  | { rappresentabile: false; motivo: MotivoNonRappresentabile }

function testo(ds: dicomParser.DataSet, tag: string): string | undefined {
  const v = ds.string(tag)?.replace(/\0/g, '').trim()
  return v === undefined || v === '' ? undefined : v
}

const VR_LUNGHE = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV'])

/**
 * Gli elementi del gruppo 0002 di un Part10 (sempre Explicit VR Little Endian), camminati sui byte:
 * numero di elemento → valore. Serve a dire «meta monco» anche quando dicom-parser, che pretende
 * (0002,0010), lancerebbe prima. `null` se il preambolo o un elemento non sono leggibili.
 */
function elementiMeta(buf: Buffer): Map<number, string> | null {
  if (!haMagicDicm(buf)) return null
  const elementi = new Map<number, string>()
  let pos = 132
  while (pos + 8 <= buf.length && buf.readUInt16LE(pos) === 0x0002) {
    const vr = buf.toString('ascii', pos + 4, pos + 6)
    const lungo = VR_LUNGHE.has(vr)
    if (lungo && pos + 12 > buf.length) return null
    const header = lungo ? 12 : 8
    const lunghezza = lungo ? buf.readUInt32LE(pos + 8) : buf.readUInt16LE(pos + 6)
    if (pos + header + lunghezza > buf.length) return null
    elementi.set(buf.readUInt16LE(pos + 2), buf.toString('latin1', pos + header, pos + header + lunghezza).replace(/\0/g, '').trim())
    pos += header + lunghezza
  }
  // Il buffer finisce dove dovrebbe cominciare un elemento: il file è troncato, non monco.
  return pos + 8 > buf.length ? null : elementi
}

/**
 * Dato un dataset, il file è rappresentabile nell'esportazione? Funzione pura sui byte già letti.
 * `part10` vero: `buf` è un Part10 (prefisso o file intero, il parse si ferma a (0008,0018)); falso:
 * `headerless` è l'esito di `parseHeaderless` sullo stesso buffer. Un Part10 esce identico al byte
 * solo se il suo meta-gruppo c'è e dice la stessa cosa del dataset; uno senza preambolo si
 * completa con `wrapAsPart10Completo`, ma solo se SOP Class e SOP Instance si leggono.
 */
export function valutaRappresentabilita(
  buf: Buffer,
  part10: boolean,
  headerless?: HeaderlessParse | null
): Rappresentabilita {
  let ds: dicomParser.DataSet
  let transferSyntax: string | undefined
  let meta: Map<number, string> | null = null
  if (part10) {
    meta = elementiMeta(buf)
    if (meta === null) return { rappresentabile: false, motivo: 'identita-illeggibile' }
    transferSyntax = meta.get(0x0010) || undefined
    // dicom-parser lancia se manca (0002,0010): senza si riconosce il meta monco prima, dai byte.
    if (transferSyntax === undefined) return { rappresentabile: false, motivo: 'meta-monco' }
    try {
      ds = dicomParser.parseDicom(buf, { untilTag: 'x00080018' })
    } catch {
      return { rappresentabile: false, motivo: 'identita-illeggibile' }
    }
  } else {
    if (!headerless) return { rappresentabile: false, motivo: 'identita-illeggibile' }
    ds = headerless.dataSet
    transferSyntax = headerless.transferSyntax
  }
  const sopClassUID = testo(ds, 'x00080016')
  const sopInstanceUID = testo(ds, 'x00080018')
  if (sopClassUID === undefined) return { rappresentabile: false, motivo: 'senza-sop-class' }
  if (sopInstanceUID === undefined) return { rappresentabile: false, motivo: 'senza-sop-instance' }
  if (meta !== null) {
    if (!meta.get(0x0002) || !meta.get(0x0003)) return { rappresentabile: false, motivo: 'meta-monco' }
    if (meta.get(0x0002) !== sopClassUID || meta.get(0x0003) !== sopInstanceUID) {
      return { rappresentabile: false, motivo: 'meta-discordante' }
    }
  }
  return { rappresentabile: true, sopClassUID, sopInstanceUID, transferSyntax }
}
