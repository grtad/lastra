/**
 * Scrittura del DICOMDIR dell'esportazione.
 *
 * Modulo **puro**: prende l'elenco dei file scritti e i valori del dataset che servono alle
 * chiavi, restituisce i byte del DICOMDIR. Non tocca il filesystem e non legge nessun file. Il
 * suo parente nei test, `scripts/dicomdir-writer.mjs`, resta com'è: è l'oracolo del parser di
 * lettura (`dicomdir.ts`), con chiavi facoltative e offset sbagliabili a piacere; questo invece
 * scrive solo DICOMDIR conformi, e la sua uscita si controlla con `dicomdir-verifica.ts`, che
 * non condivide codice né con questo file né col parser.
 *
 * Le chiavi vengono da PS3.3 Annex F (tabelle F.3-3, F.5-1, F.5-2, F.5-3, F.5-4, F.5-32), lette
 * sulla edizione 2026e, più le chiavi addizionali del profilo STD-GEN-USB
 * (PS3.11 Annex J rimanda alla Table H.3-2).
 *
 * LIMITI DICHIARATI (la conformità a STD-GEN-USB non è piena):
 *  - delle chiavi 1C di H.3-2 si copiano solo quelle **semplici** (non sequenze) lette al livello
 *    principale del dataset con valore non vuoto. Niente Referenced Image Sequence (0008,1140),
 *    niente valori annidati nei functional group (Shared Functional Groups Sequence): un
 *    multiframe Enhanced porta quei dati lì dentro e nel DICOMDIR non compaiono;
 *  - Concept Name Code Sequence (0040,A043) del record ENCAP DOC, tipo 2, si scrive sempre
 *    vuota anche se il file ha un titolo codificato;
 *  - vedi sotto, TYPE 1 CHE NESSUN FILE PORTA.
 *
 * TYPE 1 CHE NESSUN FILE PORTA. Lo standard (nota sotto H.3-2) dice che devono esserci, ma non
 * dice come procurarli. La scelta di Lastra: Series Number e Instance Number
 * prendono un progressivo (posizione della serie nello studio, posizione dell'istanza nella
 * serie, nell'ordine in cui arrivano in ingresso); Patient ID, Study Date, Study Time e Study ID
 * restano **vuoti**. È uno scostamento dichiarato dallo standard, che per il tipo 1 vieta il
 * vuoto: non si inventano dati d'aspetto clinico (una data dello studio o un identificativo del
 * paziente falsi finirebbero in un'anagrafica vera).
 *
 * RISERVATEZZA: i valori passano di qui ma non vengono mai scritti da nessuna parte, né in
 * messaggi d'errore né nel registro. Gli errori sollevati nominano soli File ID e UID.
 */

const MEDIA_STORAGE_DIRECTORY = '1.2.840.10008.1.3.10'
const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const ITEM_TAG = 0xfffee000
const FLAG_IN_USO = 0xffff

/** Un valore testuale: byte così come stanno nel file (consigliato) o stringa da codificare. */
export type Testo = string | Uint8Array

/** Valori del dataset di un file che alimentano le chiavi del DICOMDIR. Tutti facoltativi. */
export interface ValoriFile {
  /** (0008,0005), valori separati da backslash. */
  charset?: string

  // Testuali (PN, LO, SH, ST): si scrivono con la (0008,0005) del file da cui vengono.
  patientName?: Testo
  patientId?: Testo
  studyDescription?: Testo
  studyId?: Testo
  accessionNumber?: Testo
  institutionName?: Testo
  institutionAddress?: Testo
  performingPhysiciansName?: Testo
  documentTitle?: Testo
  mimeType?: Testo
  hl7InstanceIdentifier?: Testo

  // Non testuali: indipendenti dalla codifica, quindi prendibili da un'altra istanza.
  patientBirthDate?: string
  patientSex?: string
  studyDate?: string
  studyTime?: string
  modality?: string
  seriesNumber?: string | number
  instanceNumber?: string | number
  contentDate?: string
  contentTime?: string
  /** (0008,001A): se c'è, il record porta (0004,151A). */
  relatedGeneralSopClassUid?: string

  // Chiavi di IMAGE (Table H.3-2).
  rows?: number
  columns?: number
  imageType?: string
  calibrationImage?: string
  lossyImageCompressionRatio?: string
  frameOfReferenceUid?: string
  synchronizationFrameOfReferenceUid?: string
  numberOfFrames?: string | number
  acquisitionTimeSynchronized?: string
  acquisitionDateTime?: string
  imagePositionPatient?: string
  imageOrientationPatient?: string
  pixelSpacing?: string
}

export type TipoFoglia = 'IMAGE' | 'ENCAP DOC'

/** La SOP Class dell'Encapsulated PDF: la sola che Lastra scrive in un record ENCAP DOC. */
const SOP_CLASS_PDF_INCAPSULATO = '1.2.840.10008.5.1.4.1.1.104.1'

/**
 * Il tipo di foglia che una SOP Class giustifica. Il motore lo decide da qui, dalla
 * (0008,0016) letta nell'header del file copiato; il verificatore (`dicomdir-verifica.ts`) ne ha una copia sua.
 */
export function tipoFogliaDaSopClass(sopClassUid: string): TipoFoglia {
  return sopClassUid === SOP_CLASS_PDF_INCAPSULATO ? 'ENCAP DOC' : 'IMAGE'
}

/** Un file scritto nella cartella d'esportazione. */
export interface FileScritto {
  /** Componenti del File ID, per esempio `['DICOM', 'SE000001', 'IM000001']`. */
  fileId: string[]
  tipo: TipoFoglia
  sopClassUid: string
  sopInstanceUid: string
  transferSyntaxUid: string
  studyInstanceUid: string
  seriesInstanceUid: string
  valori: ValoriFile
}

export interface IngressoDicomdir {
  /** File-set UID, nuovo a ogni esportazione (radice `2.25`); passato dal chiamante. */
  fileSetUid: string
  /** (0002,0012): UID d'implementazione fisso di Lastra (lo definisce il chiamante). */
  uidImplementazione: string
  /** (0002,0013); ripiego `LASTRA_139`. */
  nomeImplementazione?: string
  /** File-set ID (0004,1130); ripiego `LASTRA`. */
  fileSetId?: string
  /** Valori del file di riferimento dello studio: PATIENT e STUDY vengono da qui. */
  riferimento: ValoriFile
  /** I file scritti, nell'ordine d'ingresso. Serie e istanze escono in quell'ordine. */
  files: FileScritto[]
}

// =================================================================================================
// Codifica degli elementi (Explicit VR Little Endian)

interface Elemento {
  tag: number
  vr: string
  valore: Uint8Array
}

const VR_LUNGHI = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV'])

const tag = (gruppo: number, elemento: number): number => gruppo * 0x10000 + elemento

function bytesDi(testo: string): Uint8Array {
  return Uint8Array.from(Buffer.from(testo, 'latin1'))
}

/** Toglie il riempimento in coda (spazio e NUL): non porta significato in nessun VR testuale. */
function senzaRiempimento(b: Uint8Array): Uint8Array {
  let fine = b.length
  while (fine > 0 && (b[fine - 1] === 0x20 || b[fine - 1] === 0x00)) fine--
  return b.subarray(0, fine)
}

function usaUtf8(charset: string | undefined): boolean {
  return (charset ?? '').split('\\').some((c) => c.trim() === 'ISO_IR 192')
}

/** Byte di un valore testuale: i byte originali, o la stringa nella codifica del file. */
function byteDiTesto(t: Testo | undefined, charset: string | undefined): Uint8Array {
  if (t === undefined) return new Uint8Array(0)
  const crudo = typeof t === 'string' ? Uint8Array.from(Buffer.from(t, usaUtf8(charset) ? 'utf8' : 'latin1')) : t
  return senzaRiempimento(crudo)
}

function vuoto(t: Testo | undefined): boolean {
  if (t === undefined) return true
  return senzaRiempimento(typeof t === 'string' ? Buffer.from(t, 'latin1') : t).length === 0
}

/** Stringa non testuale (DA, TM, IS, CS, DS, UI): vuota se assente o di soli spazi. */
function stringa(v: string | number | undefined): string {
  return v === undefined ? '' : String(v).trim()
}

function codifica(e: Elemento): Uint8Array {
  let valore = e.valore
  if (valore.length % 2 === 1) {
    // UI e OB si completano con NUL, ogni altro VR testuale con spazio (PS3.5 6.2).
    const riempi = e.vr === 'UI' || e.vr === 'OB' ? 0x00 : 0x20
    const piu = new Uint8Array(valore.length + 1)
    piu.set(valore)
    piu[valore.length] = riempi
    valore = piu
  }
  const lungo = VR_LUNGHI.has(e.vr)
  if (!lungo && valore.length > 0xffff) throw new Error(`valore troppo lungo per il VR ${e.vr}`)
  const testa = new Uint8Array(lungo ? 12 : 8)
  const dv = new DataView(testa.buffer)
  dv.setUint16(0, e.tag >>> 16, true)
  dv.setUint16(2, e.tag & 0xffff, true)
  testa[4] = e.vr.charCodeAt(0)
  testa[5] = e.vr.charCodeAt(1)
  if (lungo) dv.setUint32(8, valore.length, true)
  else dv.setUint16(6, valore.length, true)
  const out = new Uint8Array(testa.length + valore.length)
  out.set(testa)
  out.set(valore, testa.length)
  return out
}

function unisci(parti: Uint8Array[]): Uint8Array {
  const totale = parti.reduce((a, p) => a + p.length, 0)
  const out = new Uint8Array(totale)
  let pos = 0
  for (const p of parti) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n >>> 0, true)
  return b
}

function u16(n: number): Uint8Array {
  const b = new Uint8Array(2)
  new DataView(b.buffer).setUint16(0, n, true)
  return b
}

const ascii = (t: number, vr: string, v: string): Elemento => ({ tag: t, vr, valore: bytesDi(v) })
const testuale = (t: number, vr: string, v: Testo | undefined, charset: string | undefined): Elemento => ({
  tag: t,
  vr,
  valore: byteDiTesto(v, charset)
})

// =================================================================================================
// Albero dei record

/** Un record della directory: chiavi proprie (gli offset e il tipo si aggiungono all'assemblaggio). */
export interface NodoRecord {
  tipo: string
  elementi: Elemento[]
  figli: NodoRecord[]
}

const FILE_ID_COMPONENTE = /^[A-Z0-9_]{1,8}$/

function controllaFileId(fileId: string[]): void {
  if (fileId.length < 1 || fileId.length > 8) throw new Error(`File ID con ${fileId.length} componenti`)
  for (const c of fileId) {
    if (!FILE_ID_COMPONENTE.test(c)) throw new Error(`componente di File ID non valido: ${c}`)
  }
  if (fileId.length === 1 && fileId[0] === 'DICOMDIR') throw new Error('File ID riservato al DICOMDIR')
}

function controllaIngresso(ing: IngressoDicomdir): void {
  if (ing.files.length === 0) throw new Error('nessun file da descrivere')
  const idVisti = new Set<string>()
  const sopVisti = new Set<string>()
  for (const f of ing.files) {
    controllaFileId(f.fileId)
    const id = f.fileId.join('\\')
    if (idVisti.has(id)) throw new Error(`File ID ripetuto: ${id}`)
    idVisti.add(id)
    if (sopVisti.has(f.sopInstanceUid)) throw new Error(`SOP Instance UID ripetuto: ${f.sopInstanceUid}`)
    sopVisti.add(f.sopInstanceUid)
    if (f.studyInstanceUid !== ing.files[0].studyInstanceUid) {
      throw new Error('i file appartengono a studi diversi')
    }
    if (f.seriesInstanceUid === '') throw new Error(`SeriesInstanceUID vuoto: ${id}`)
  }
}

/** Primo valore non vuoto fra i candidati (non testuali: da un'altra istanza dello stesso livello). */
function primo<T>(candidati: ValoriFile[], leggi: (v: ValoriFile) => T | undefined, pieno: (x: T) => boolean): T | undefined {
  for (const c of candidati) {
    const x = leggi(c)
    if (x !== undefined && pieno(x)) return x
  }
  return undefined
}
const stringaPiena = (s: string | number): boolean => String(s).trim() !== ''

/** (0008,0005) del record: solo se il file ha un set di caratteri e il record ha testo da leggere. */
function conCharset(sorgente: ValoriFile, elementi: Elemento[], testuali: number[]): Elemento[] {
  const cs = stringa(sorgente.charset)
  if (cs === '') return elementi
  const haTesto = elementi.some((e) => testuali.includes(e.tag) && e.valore.length > 0)
  if (!haTesto) return elementi
  return [ascii(tag(0x0008, 0x0005), 'CS', cs), ...elementi]
}

/** Chiave semplice 1C: presente solo se il file la porta con valore non vuoto. */
function se1c(t: number, vr: string, v: string | number | undefined): Elemento[] {
  const s = stringa(v)
  return s === '' ? [] : [ascii(t, vr, s)]
}

function nodoPaziente(ing: IngressoDicomdir, tutti: ValoriFile[]): NodoRecord {
  const rif = ing.riferimento
  const testuali = [tag(0x0010, 0x0010), tag(0x0010, 0x0020)]
  const nascita = primo([rif, ...tutti], (v) => v.patientBirthDate, stringaPiena)
  const sesso = primo([rif, ...tutti], (v) => v.patientSex, stringaPiena)
  const elementi: Elemento[] = [
    testuale(tag(0x0010, 0x0010), 'PN', rif.patientName, rif.charset), // tipo 2
    // Tipo 1 che il file può non avere: vuoto, scostamento dichiarato in testa al file.
    testuale(tag(0x0010, 0x0020), 'LO', rif.patientId, rif.charset),
    ...se1c(tag(0x0010, 0x0030), 'DA', nascita),
    ...se1c(tag(0x0010, 0x0040), 'CS', sesso)
  ]
  return { tipo: 'PATIENT', elementi: conCharset(rif, elementi, testuali), figli: [] }
}

function nodoStudio(ing: IngressoDicomdir, tutti: ValoriFile[], studyUid: string): NodoRecord {
  const rif = ing.riferimento
  const testuali = [tag(0x0008, 0x1030), tag(0x0020, 0x0010), tag(0x0008, 0x0050)]
  const data = primo([rif, ...tutti], (v) => v.studyDate, stringaPiena)
  const ora = primo([rif, ...tutti], (v) => v.studyTime, stringaPiena)
  const elementi: Elemento[] = [
    ascii(tag(0x0008, 0x0020), 'DA', stringa(data)), // tipo 1, vuoto se nessuno la porta
    ascii(tag(0x0008, 0x0030), 'TM', stringa(ora)), // tipo 1, vuoto se nessuno la porta
    testuale(tag(0x0008, 0x0050), 'SH', rif.accessionNumber, rif.charset), // tipo 2
    testuale(tag(0x0008, 0x1030), 'LO', rif.studyDescription, rif.charset), // tipo 2
    ascii(tag(0x0020, 0x000d), 'UI', studyUid),
    testuale(tag(0x0020, 0x0010), 'SH', rif.studyId, rif.charset) // tipo 1, vuoto se manca
  ]
  return { tipo: 'STUDY', elementi: conCharset(rif, elementi, testuali), figli: [] }
}

function nodoSerie(fs: FileScritto[], posizione: number): NodoRecord {
  const valori = fs.map((f) => f.valori)
  const prima = fs[0].valori // i valori testuali vengono tutti dal primo file della serie
  const testuali = [tag(0x0008, 0x0080), tag(0x0008, 0x0081), tag(0x0008, 0x1050)]
  const modalita = primo(valori, (v) => v.modality, stringaPiena)
  const numero = primo(valori, (v) => v.seriesNumber, stringaPiena)
  const elementi: Elemento[] = [
    ascii(tag(0x0008, 0x0060), 'CS', stringa(modalita)),
    ascii(tag(0x0020, 0x000e), 'UI', fs[0].seriesInstanceUid),
    // Tipo 1: se nessun file della serie lo porta, la posizione della serie nello studio.
    ascii(tag(0x0020, 0x0011), 'IS', numero === undefined ? String(posizione) : stringa(numero))
  ]
  // Table H.3-2, 1C: solo se il primo file della serie le porta con valore non vuoto.
  if (!vuoto(prima.institutionName)) {
    elementi.push(testuale(tag(0x0008, 0x0080), 'LO', prima.institutionName, prima.charset))
  }
  if (!vuoto(prima.institutionAddress)) {
    elementi.push(testuale(tag(0x0008, 0x0081), 'ST', prima.institutionAddress, prima.charset))
  }
  if (!vuoto(prima.performingPhysiciansName)) {
    elementi.push(testuale(tag(0x0008, 0x1050), 'PN', prima.performingPhysiciansName, prima.charset))
  }
  return { tipo: 'SERIES', elementi: conCharset(prima, elementi, testuali), figli: [] }
}

/** Gli elementi che ogni record di istanza ha per riferire il suo file: (0004,1500) e 1510-151A. */
function riferimentoFile(f: FileScritto): Elemento[] {
  const els: Elemento[] = [
    ascii(tag(0x0004, 0x1500), 'CS', f.fileId.join('\\')),
    ascii(tag(0x0004, 0x1510), 'UI', f.sopClassUid),
    ascii(tag(0x0004, 0x1511), 'UI', f.sopInstanceUid),
    ascii(tag(0x0004, 0x1512), 'UI', f.transferSyntaxUid)
  ]
  // (0004,151A) 1C: solo se il file referenziato porta (0008,001A).
  els.push(...se1c(tag(0x0004, 0x151a), 'UI', f.valori.relatedGeneralSopClassUid))
  return els
}

function nodoImmagine(f: FileScritto, posizione: number): NodoRecord {
  const v = f.valori
  const numero = stringa(v.instanceNumber)
  const elementi: Elemento[] = [
    // Tipo 1: progressivo nella serie se il file non lo porta.
    ascii(tag(0x0020, 0x0013), 'IS', numero === '' ? String(posizione) : numero),
    // Table H.3-2: Rows e Columns tipo 1, sempre presenti sui record IMAGE.
    { tag: tag(0x0028, 0x0010), vr: 'US', valore: v.rows === undefined ? new Uint8Array(0) : u16(v.rows) },
    { tag: tag(0x0028, 0x0011), vr: 'US', valore: v.columns === undefined ? new Uint8Array(0) : u16(v.columns) },
    ...se1c(tag(0x0008, 0x0008), 'CS', v.imageType),
    ...se1c(tag(0x0050, 0x0004), 'CS', v.calibrationImage),
    ...se1c(tag(0x0028, 0x2112), 'DS', v.lossyImageCompressionRatio),
    ...se1c(tag(0x0020, 0x0052), 'UI', v.frameOfReferenceUid),
    ...se1c(tag(0x0020, 0x0200), 'UI', v.synchronizationFrameOfReferenceUid),
    ...se1c(tag(0x0028, 0x0008), 'IS', v.numberOfFrames),
    ...se1c(tag(0x0018, 0x1800), 'CS', v.acquisitionTimeSynchronized),
    ...se1c(tag(0x0008, 0x002a), 'DT', v.acquisitionDateTime),
    ...se1c(tag(0x0020, 0x0032), 'DS', v.imagePositionPatient),
    ...se1c(tag(0x0020, 0x0037), 'DS', v.imageOrientationPatient),
    ...se1c(tag(0x0028, 0x0030), 'DS', v.pixelSpacing),
    ...riferimentoFile(f)
  ]
  // Nessuna chiave testuale nel record IMAGE: la (0008,0005) non serve.
  return { tipo: 'IMAGE', elementi, figli: [] }
}

function nodoDocumento(f: FileScritto, posizione: number): NodoRecord {
  const v = f.valori
  const numero = stringa(v.instanceNumber)
  const testuali = [tag(0x0042, 0x0010), tag(0x0040, 0xe001), tag(0x0042, 0x0012)]
  const elementi: Elemento[] = [
    ascii(tag(0x0008, 0x0023), 'DA', stringa(v.contentDate)), // tipo 2
    ascii(tag(0x0008, 0x0033), 'TM', stringa(v.contentTime)), // tipo 2
    ascii(tag(0x0020, 0x0013), 'IS', numero === '' ? String(posizione) : numero),
    testuale(tag(0x0042, 0x0010), 'ST', v.documentTitle, v.charset), // tipo 2
    // Tipo 2, sempre vuota: limite dichiarato in testa al file.
    { tag: tag(0x0040, 0xa043), vr: 'SQ', valore: new Uint8Array(0) },
    testuale(tag(0x0042, 0x0012), 'LO', v.mimeType, v.charset), // tipo 1
    ...(vuoto(v.hl7InstanceIdentifier)
      ? []
      : [testuale(tag(0x0040, 0xe001), 'ST', v.hl7InstanceIdentifier, v.charset)]),
    ...riferimentoFile(f)
  ]
  return { tipo: 'ENCAP DOC', elementi: conCharset(v, elementi, testuali), figli: [] }
}

/** Costruisce l'albero PATIENT → STUDY → SERIES → foglie per uno studio di un paziente. */
export function costruisciAlbero(ing: IngressoDicomdir): NodoRecord {
  controllaIngresso(ing)
  const tutti = ing.files.map((f) => f.valori)
  const paziente = nodoPaziente(ing, tutti)
  const studio = nodoStudio(ing, tutti, ing.files[0].studyInstanceUid)
  paziente.figli.push(studio)
  // Serie nell'ordine della prima apparizione, file nell'ordine d'ingresso.
  const perSerie = new Map<string, FileScritto[]>()
  for (const f of ing.files) {
    const lista = perSerie.get(f.seriesInstanceUid)
    if (lista) lista.push(f)
    else perSerie.set(f.seriesInstanceUid, [f])
  }
  let posizioneSerie = 0
  for (const fs of perSerie.values()) {
    posizioneSerie++
    const serie = nodoSerie(fs, posizioneSerie)
    fs.forEach((f, i) => {
      serie.figli.push(f.tipo === 'ENCAP DOC' ? nodoDocumento(f, i + 1) : nodoImmagine(f, i + 1))
    })
    studio.figli.push(serie)
  }
  return paziente
}

// =================================================================================================
// Assemblaggio dei byte

interface ParametriFile {
  fileSetUid: string
  uidImplementazione: string
  nomeImplementazione?: string
  fileSetId?: string
}

function ordina(els: Elemento[]): Elemento[] {
  return [...els].sort((a, b) => a.tag - b.tag)
}

/**
 * Scrive i byte: preambolo, meta completo, File-set Identification e Directory Information,
 * record in ordine gerarchico (padre, poi per ciascun figlio il figlio e i suoi discendenti).
 * Gli offset contano dal byte 0 del file, preambolo e `DICM` compresi (F.3-3).
 * `radici` sono le catene di radice: la scrittura del prodotto ne ha una, i test ne
 * possono dare due per provare un ramo irraggiungibile.
 */
export function assemblaDicomdir(p: ParametriFile, radici: NodoRecord[]): Uint8Array {
  // Meta (PS3.10 7.1): (0002,0000) è la lunghezza di tutto ciò che segue nel gruppo.
  const metaEls = [
    { tag: tag(0x0002, 0x0001), vr: 'OB', valore: Uint8Array.from([0x00, 0x01]) },
    ascii(tag(0x0002, 0x0002), 'UI', MEDIA_STORAGE_DIRECTORY),
    ascii(tag(0x0002, 0x0003), 'UI', p.fileSetUid),
    ascii(tag(0x0002, 0x0010), 'UI', EXPLICIT_LE),
    ascii(tag(0x0002, 0x0012), 'UI', p.uidImplementazione),
    ascii(tag(0x0002, 0x0013), 'SH', p.nomeImplementazione ?? 'LASTRA_139')
  ].map(codifica)
  const metaLen = metaEls.reduce((a, b) => a + b.length, 0)
  const preambolo = new Uint8Array(132)
  preambolo.set(bytesDi('DICM'), 128)
  const testa = unisci([
    preambolo,
    codifica({ tag: tag(0x0002, 0x0000), vr: 'UL', valore: u32(metaLen) }),
    ...metaEls
  ])

  // Elenco dei record in ordine fisico, con padre e fratello successivo.
  interface Fisico {
    nodo: NodoRecord
    successivo: Fisico | null
    primoFiglio: Fisico | null
    offset: number
    byteTotali: number
  }
  const fisici: Fisico[] = []
  const impila = (nodi: NodoRecord[]): Fisico | null => {
    let precedente: Fisico | null = null
    let primoDellaCatena: Fisico | null = null
    for (const nodo of nodi) {
      const f: Fisico = { nodo, successivo: null, primoFiglio: null, offset: 0, byteTotali: 0 }
      fisici.push(f)
      if (precedente) precedente.successivo = f
      else primoDellaCatena = f
      f.primoFiglio = impila(nodo.figli)
      precedente = f
    }
    return primoDellaCatena
  }
  const primaRadice = impila(radici)
  // Le dimensioni non dipendono dai valori degli offset (UL è sempre di 4 byte).
  const elementiDi = (f: Fisico): Elemento[] =>
    ordina([
      { tag: tag(0x0004, 0x1400), vr: 'UL', valore: u32(f.successivo?.offset ?? 0) },
      { tag: tag(0x0004, 0x1410), vr: 'US', valore: u16(FLAG_IN_USO) },
      { tag: tag(0x0004, 0x1420), vr: 'UL', valore: u32(f.primoFiglio?.offset ?? 0) },
      ascii(tag(0x0004, 0x1430), 'CS', f.nodo.tipo),
      ...f.nodo.elementi
    ])
  for (const f of fisici) {
    f.byteTotali = 8 + unisci(elementiDi(f).map(codifica)).length
  }

  const preSeq = (primo: number, ultimo: number): Uint8Array =>
    unisci(
      [
        ascii(tag(0x0004, 0x1130), 'CS', p.fileSetId ?? 'LASTRA'),
        { tag: tag(0x0004, 0x1200), vr: 'UL', valore: u32(primo) },
        { tag: tag(0x0004, 0x1202), vr: 'UL', valore: u32(ultimo) },
        { tag: tag(0x0004, 0x1212), vr: 'US', valore: u16(0) } // nessuna incoerenza nota
      ].map(codifica)
    )
  const lunghezzaPreSeq = preSeq(0, 0).length
  let pos = testa.length + lunghezzaPreSeq + 12 // 12 = intestazione di (0004,1220)
  for (const f of fisici) {
    f.offset = pos
    pos += f.byteTotali
  }
  const contenuto = unisci(
    fisici.map((f) => {
      const els = unisci(elementiDi(f).map(codifica))
      const item = new Uint8Array(8)
      const dv = new DataView(item.buffer)
      dv.setUint16(0, ITEM_TAG >>> 16, true)
      dv.setUint16(2, ITEM_TAG & 0xffff, true)
      dv.setUint32(4, els.length, true)
      return unisci([item, els])
    })
  )
  const ultimaRadice = radici.length === 0 ? undefined : fisici.find((f) => f.nodo === radici[radici.length - 1])
  const intestazioneSeq = codifica({ tag: tag(0x0004, 0x1220), vr: 'SQ', valore: new Uint8Array(0) })
  new DataView(intestazioneSeq.buffer).setUint32(8, contenuto.length, true)
  return unisci([
    testa,
    preSeq(primaRadice?.offset ?? 0, ultimaRadice?.offset ?? 0),
    intestazioneSeq,
    contenuto
  ])
}

/** Il DICOMDIR dell'esportazione: un paziente, uno studio, le serie e i file scritti. */
export function scriviDicomdir(ing: IngressoDicomdir): Uint8Array {
  const radice = costruisciAlbero(ing)
  return assemblaDicomdir(
    {
      fileSetUid: ing.fileSetUid,
      uidImplementazione: ing.uidImplementazione,
      nomeImplementazione: ing.nomeImplementazione,
      fileSetId: ing.fileSetId
    },
    [radice]
  )
}
