import dicomParser from 'dicom-parser'

/**
 * Lettura del DICOMDIR, l'indice che quasi tutti i CD di reparto si portano dietro.
 *
 * Perché esiste questo file: su un lettore ottico il costo è il **numero di file che la testina
 * deve raggiungere**, non i byte letti (misurato su un CD reale).
 * Aprire i 4249 file di un CD per leggerne gli header sono cinque minuti; leggere il DICOMDIR è
 * un file solo, 1,4 MB, meno di un secondo. La cura non è leggere di meno, è **visitare meno
 * posti**.
 *
 * Questo modulo è di proposito **puro**: prende byte e restituisce un albero. Non tocca il
 * filesystem, non risolve percorsi, non registra nulla. Così si può collaudare contro un
 * DICOMDIR sintetico (`npm run test:dicomdir`) e, in locale, contro quelli veri.
 *
 * RISERVATEZZA — il DICOMDIR è pieno di dati del paziente (nome, identificativo, data di
 * nascita, sesso, numero di accettazione, descrizione dello studio). Il parser li restituisce
 * perché servono a comporre la scheda dello studio, ma **non deve loggarne nessuno**: per il
 * registro diagnostico c'è `describeIndex()`, che produce soli conteggi.
 */

// Tag dei record di direttorio (PS3.10 §8.6, PS3.3 F.3).
const T_FILE_SET_FIRST_RECORD = 'x00041200'
const T_RECORD_SEQUENCE = 'x00041220'
const T_NEXT_RECORD_OFFSET = 'x00041400'
const T_RECORD_IN_USE = 'x00041410'
const T_CHILD_RECORD_OFFSET = 'x00041420'
const T_RECORD_TYPE = 'x00041430'
const T_REFERENCED_FILE_ID = 'x00041500'
const T_REF_SOP_CLASS_UID = 'x00041510'
const T_REF_SOP_INSTANCE_UID = 'x00041511'
const T_REF_TRANSFER_SYNTAX_UID = 'x00041512'

// L'header di un item di sequenza è sempre tag (FFFE,E000) + lunghezza = 8 byte, e gli offset
// del DICOMDIR puntano al primo di quegli 8. `dicom-parser` espone invece l'offset del **dato**.
const ITEM_HEADER_BYTES = 8

// Un DICOMDIR malformato potrebbe contenere un anello negli offset: il cammino si ferma
// comunque, perché ogni record si visita una volta sola, ma il tetto rende esplicito il limite.
const MAX_RECORDS = 2_000_000

/** Tipi di record che stanno sotto una serie e puntano a un file. */
const LEAF_TYPES = new Set([
  'IMAGE',
  'SR DOCUMENT',
  'PRESENTATION',
  'KEY OBJECT DOC',
  'WAVEFORM',
  'SPECTROSCOPY',
  'RAW DATA',
  'ENCAP DOC',
  'REGISTRATION',
  'FIDUCIAL',
  'VALUE MAP',
  'STEREOMETRIC',
  'RT DOSE',
  'RT STRUCTURE SET',
  'RT PLAN',
  'RT TREAT RECORD',
  'MEASUREMENT',
  'SURFACE',
  'TRACT',
  'ASSESSMENT',
  'RADIOTHERAPY',
  'PLAN',
  'IMPLANT',
  'PRIVATE'
])

/** Un file referenziato dal DICOMDIR: quasi sempre un'immagine, a volte un referto. */
export interface DicomdirFile {
  /** Componenti di ReferencedFileID (0004,1500): nel DICOMDIR sono separati da backslash,
   *  che è il separatore **DICOM**, non quello del sistema operativo. La ricomposizione in un
   *  percorso vero spetta al chiamante, che deve anche passarla dal contenimento percorsi. */
  fileIdComponents: string[]
  recordType: string
  sopClassUID?: string
  sopInstanceUID?: string
  transferSyntaxUID?: string
  instanceNumber?: number
  /**
   * Solo sui record `ENCAP DOC`: titolo (0042,0010), tipo MIME (0042,0012) e data del contenuto
   * (0008,0023). Il record li porta già, ed è ciò che permette di elencare un referto senza
   * aprire il file. Il titolo lo scrive il masterizzatore e può essere il cognome: come il
   * resto del DICOMDIR non va mai nel registro (`describeIndex` conta e basta).
   */
  documentTitle?: string
  mimeType?: string
  contentDate?: string
}

export interface DicomdirSeries {
  seriesInstanceUID?: string
  seriesNumber?: number
  modality?: string
  files: DicomdirFile[]
}

export interface DicomdirStudy {
  studyInstanceUID?: string
  studyDate?: string
  studyTime?: string
  studyDescription?: string
  accessionNumber?: string
  series: DicomdirSeries[]
}

export interface DicomdirPatient {
  patientName?: string
  patientId?: string
  patientBirthDate?: string
  patientSex?: string
  studies: DicomdirStudy[]
}

export interface DicomdirIndex {
  patients: DicomdirPatient[]
  /** Come è stata ricostruita la gerarchia: dagli offset (primario) o dall'ordine (ripiego). */
  hierarchy: 'offsets' | 'sequence'
  /** Item della sequenza di direttorio, compresi quelli poi scartati. */
  totalRecords: number
  /** Record fuori uso (0004,1410 = 0): il DICOMDIR li dichiara cancellati. */
  inactiveRecords: number
  /** Record non collocabili nell'albero (padre di tipo inatteso, o orfani). */
  orphanRecords: number
  /** Record foglia senza ReferencedFileID: dichiarati e non trovabili. */
  filesWithoutId: number
  /** Offset di navigazione che non corrispondono ad alcun record. */
  brokenOffsets: number
  /** Quanti file (di ogni tipo) l'albero referenzia. */
  fileCount: number
}

type Item = { ds: dicomParser.DataSet; offset: number }

function str(ds: dicomParser.DataSet, tag: string): string | undefined {
  const v = ds.string(tag)
  if (v === undefined) return undefined
  const t = v.trim()
  return t === '' ? undefined : t
}

function intOf(ds: dicomParser.DataSet, tag: string): number | undefined {
  const s = str(ds, tag)
  if (s === undefined) return undefined
  const v = parseInt(s, 10)
  return Number.isFinite(v) ? v : undefined
}

function offsetOf(ds: dicomParser.DataSet, tag: string): number {
  try {
    return ds.uint32(tag) ?? 0
  } catch {
    return 0
  }
}

/**
 * RecordInUseFlag (0004,1410) è US, due byte: leggerlo come UL restituisce zero o solleva, e
 * zero significa "record cancellato" — cioè ogni record del disco verrebbe scartato in
 * silenzio, che è esattamente il guasto che questo progetto non tollera. Assente vale "in uso":
 * un DICOMDIR che non dichiara il flag non sta dichiarando record cancellati.
 */
function inUse(ds: dicomParser.DataSet): boolean {
  try {
    const v = ds.uint16(T_RECORD_IN_USE)
    return v === undefined || v !== 0
  } catch {
    return true
  }
}

function fileOf(ds: dicomParser.DataSet, recordType: string): DicomdirFile | null {
  const raw = ds.string(T_REFERENCED_FILE_ID)
  if (raw === undefined) return null
  // Il separatore è il backslash DICOM. I componenti vuoti si scartano: un percorso come
  // "DICOM\\\\IM0001" non deve produrre un segmento vuoto che path.join collasserebbe in
  // silenzio, e un componente '.' non aggiunge niente.
  const components = raw
    .split('\\')
    .map((c) => c.trim())
    .filter((c) => c !== '' && c !== '.')
  if (components.length === 0) return null
  const file: DicomdirFile = {
    fileIdComponents: components,
    recordType,
    sopClassUID: str(ds, T_REF_SOP_CLASS_UID),
    sopInstanceUID: str(ds, T_REF_SOP_INSTANCE_UID),
    transferSyntaxUID: str(ds, T_REF_TRANSFER_SYNTAX_UID),
    instanceNumber: intOf(ds, 'x00200013')
  }
  if (recordType === 'ENCAP DOC') {
    file.documentTitle = str(ds, 'x00420010')
    file.mimeType = str(ds, 'x00420012')
    file.contentDate = str(ds, 'x00080023')
  }
  return file
}

function patientOf(ds: dicomParser.DataSet): DicomdirPatient {
  return {
    patientName: str(ds, 'x00100010'),
    patientId: str(ds, 'x00100020'),
    patientBirthDate: str(ds, 'x00100030'),
    patientSex: str(ds, 'x00100040'),
    studies: []
  }
}

function studyOf(ds: dicomParser.DataSet): DicomdirStudy {
  return {
    studyInstanceUID: str(ds, 'x0020000d'),
    studyDate: str(ds, 'x00080020'),
    studyTime: str(ds, 'x00080030'),
    studyDescription: str(ds, 'x00081030'),
    accessionNumber: str(ds, 'x00080050'),
    series: []
  }
}

function seriesOf(ds: dicomParser.DataSet): DicomdirSeries {
  return {
    seriesInstanceUID: str(ds, 'x0020000e'),
    seriesNumber: intOf(ds, 'x00200011'),
    modality: str(ds, 'x00080060'),
    files: []
  }
}

/** Contatori dell'albero costruito: usati per decidere se l'esito è credibile. */
interface Costruzione {
  patients: DicomdirPatient[]
  orphanRecords: number
  filesWithoutId: number
  brokenOffsets: number
  fileCount: number
}

/**
 * Cammino per offset (primario). La gerarchia di un DICOMDIR sta negli offset — (0004,1400)
 * "record successivo allo stesso livello" e (0004,1420) "primo figlio" — **non** nell'ordine
 * degli item: nella pratica i record sono scritti in ordine gerarchico, ma lo standard non lo
 * impone e un disco che se ne discostasse produrrebbe un albero rimescolato in silenzio.
 */
function buildByOffsets(perOffset: Map<number, Item>, rootOffset: number): Costruzione | null {
  const out: Costruzione = {
    patients: [],
    orphanRecords: 0,
    filesWithoutId: 0,
    brokenOffsets: 0,
    fileCount: 0
  }
  const visitati = new Set<number>()
  let contati = 0

  /** Percorre una catena di fratelli a partire da `offset`, delegando a `visita` ogni record. */
  const catena = (offset: number, visita: (item: Item, tipo: string) => void): void => {
    let corrente = offset
    while (corrente !== 0) {
      if (contati++ > MAX_RECORDS) return
      if (visitati.has(corrente)) {
        // Anello negli offset: fermarsi qui è l'unico modo di non girare per sempre.
        out.brokenOffsets++
        return
      }
      visitati.add(corrente)
      const item = perOffset.get(corrente)
      if (!item) {
        out.brokenOffsets++
        return
      }
      const tipo = (str(item.ds, T_RECORD_TYPE) ?? '').toUpperCase()
      // Record cancellato dal produttore del disco: non è un errore, va solo saltato.
      if (inUse(item.ds)) visita(item, tipo)
      corrente = offsetOf(item.ds, T_NEXT_RECORD_OFFSET)
    }
  }

  const visitaFoglia = (item: Item, tipo: string, series: DicomdirSeries): void => {
    const file = fileOf(item.ds, tipo)
    if (!file) {
      out.filesWithoutId++
      return
    }
    series.files.push(file)
    out.fileCount++
  }

  const visitaSeries = (item: Item, tipo: string, study: DicomdirStudy): void => {
    if (tipo !== 'SERIES') {
      out.orphanRecords++
      return
    }
    const series = seriesOf(item.ds)
    study.series.push(series)
    catena(offsetOf(item.ds, T_CHILD_RECORD_OFFSET), (child, tipoChild) => {
      if (!LEAF_TYPES.has(tipoChild)) {
        out.orphanRecords++
        return
      }
      visitaFoglia(child, tipoChild, series)
    })
  }

  const visitaStudy = (item: Item, tipo: string, patient: DicomdirPatient): void => {
    if (tipo !== 'STUDY') {
      out.orphanRecords++
      return
    }
    const study = studyOf(item.ds)
    patient.studies.push(study)
    catena(offsetOf(item.ds, T_CHILD_RECORD_OFFSET), (child, tipoChild) =>
      visitaSeries(child, tipoChild, study)
    )
  }

  catena(rootOffset, (item, tipo) => {
    if (tipo !== 'PATIENT') {
      out.orphanRecords++
      return
    }
    const patient = patientOf(item.ds)
    out.patients.push(patient)
    catena(offsetOf(item.ds, T_CHILD_RECORD_OFFSET), (child, tipoChild) =>
      visitaStudy(child, tipoChild, patient)
    )
  })

  return out
}

/**
 * Ripiego: la gerarchia dall'ordine degli item. Vale quando gli offset non producono un albero
 * (produttore che li scrive sbagliati, o convenzione di offset diversa da quelle riconosciute).
 * È l'ipotesi che i record siano scritti nell'ordine paziente → studio → serie → immagini, che
 * nella pratica è sempre vera ma che lo standard non garantisce.
 */
function buildBySequence(items: Item[]): Costruzione {
  const out: Costruzione = {
    patients: [],
    orphanRecords: 0,
    filesWithoutId: 0,
    brokenOffsets: 0,
    fileCount: 0
  }
  let patient: DicomdirPatient | null = null
  let study: DicomdirStudy | null = null
  let series: DicomdirSeries | null = null

  for (const item of items) {
    if (!inUse(item.ds)) continue
    const tipo = (str(item.ds, T_RECORD_TYPE) ?? '').toUpperCase()
    if (tipo === 'PATIENT') {
      patient = patientOf(item.ds)
      out.patients.push(patient)
      study = null
      series = null
    } else if (tipo === 'STUDY') {
      if (!patient) {
        // Studio senza paziente: si crea un contenitore anonimo invece di perdere le immagini.
        patient = { studies: [] }
        out.patients.push(patient)
      }
      study = studyOf(item.ds)
      patient.studies.push(study)
      series = null
    } else if (tipo === 'SERIES') {
      if (!study) {
        if (!patient) {
          patient = { studies: [] }
          out.patients.push(patient)
        }
        study = { series: [] }
        patient.studies.push(study)
      }
      series = seriesOf(item.ds)
      study.series.push(series)
    } else if (LEAF_TYPES.has(tipo)) {
      if (!series) {
        out.orphanRecords++
        continue
      }
      const file = fileOf(item.ds, tipo)
      if (!file) {
        out.filesWithoutId++
        continue
      }
      series.files.push(file)
      out.fileCount++
    } else {
      out.orphanRecords++
    }
  }
  return out
}

/**
 * Legge un DICOMDIR e restituisce l'albero paziente → studio → serie → file.
 * Restituisce `null` quando il file non è un DICOMDIR interpretabile: in quel caso il chiamante
 * ricade sulla scansione completa, che è sempre la rete di sicurezza.
 */
export function parseDicomdir(buffer: Uint8Array): DicomdirIndex | null {
  let ds: dicomParser.DataSet
  try {
    ds = dicomParser.parseDicom(buffer as Buffer)
  } catch {
    return null
  }

  const seq = ds.elements[T_RECORD_SEQUENCE]
  if (!seq || !seq.items || seq.items.length === 0) return null

  const items: Item[] = []
  seq.items.forEach((item) => {
    if (item.dataSet) items.push({ ds: item.dataSet, offset: item.dataOffset })
  })
  if (items.length === 0) return null

  const rootOffset = offsetOf(ds, T_FILE_SET_FIRST_RECORD)

  // Convenzione degli offset: dicom-parser espone l'offset del **dato** dell'item, il DICOMDIR
  // punta all'header dell'item (8 byte prima). Si verifica sul record radice invece di darlo
  // per scontato, e se non torna nessuna delle due si passa direttamente al ripiego.
  let costruzione: Costruzione | null = null
  let hierarchy: DicomdirIndex['hierarchy'] = 'sequence'
  if (rootOffset !== 0) {
    for (const scarto of [ITEM_HEADER_BYTES, 0]) {
      const perOffset = new Map<number, Item>()
      for (const item of items) perOffset.set(item.offset - scarto, item)
      if (!perOffset.has(rootOffset)) continue
      const tentativo = buildByOffsets(perOffset, rootOffset)
      if (tentativo && tentativo.fileCount > 0) {
        costruzione = tentativo
        hierarchy = 'offsets'
        break
      }
    }
  }

  // Il cammino per offset non ha prodotto un albero con dei file: si prova l'ordine. Se neppure
  // quello produce nulla, il DICOMDIR si dichiara inservibile (null) e si scandisce come sempre.
  if (!costruzione) {
    const perOrdine = buildBySequence(items)
    if (perOrdine.fileCount === 0) return null
    costruzione = perOrdine
    hierarchy = 'sequence'
  }

  let inactive = 0
  for (const item of items) if (!inUse(item.ds)) inactive++

  return {
    patients: costruzione.patients,
    hierarchy,
    totalRecords: items.length,
    inactiveRecords: inactive,
    orphanRecords: costruzione.orphanRecords,
    filesWithoutId: costruzione.filesWithoutId,
    brokenOffsets: costruzione.brokenOffsets,
    fileCount: costruzione.fileCount
  }
}

/**
 * Riga per il registro diagnostico: **soli conteggi**, mai un dato del paziente. Il registro
 * nasce per essere spedito, e il DICOMDIR è la parte più indiscreta del disco.
 */
export function describeIndex(index: DicomdirIndex): string {
  let studies = 0
  let series = 0
  for (const p of index.patients) {
    studies += p.studies.length
    for (const st of p.studies) series += st.series.length
  }
  return (
    `${index.patients.length} pazienti, ${studies} studi, ${series} serie, ${index.fileCount} file; ` +
    `gerarchia da ${index.hierarchy === 'offsets' ? 'offset' : 'ordine dei record'}; ` +
    `${index.totalRecords} record (${index.inactiveRecords} fuori uso, ${index.orphanRecords} orfani, ` +
    `${index.filesWithoutId} senza percorso, ${index.brokenOffsets} offset rotti)`
  )
}
