/**
 * Verificatore sui byte del DICOMDIR dell'esportazione.
 *
 * È **indipendente** da `dicomdir.ts` (il parser di lettura, che per tolleranza ripiega
 * sull'ordine dei record quando gli offset sono guasti e può dare `offsets` con record
 * irraggiungibili) e da `dicomdir-scrittura.ts`: ha un suo lettore di elementi Explicit VR
 * Little Endian, e decide solo sui byte. Serve a un fine solo: dire se il DICOMDIR descrive
 * **esattamente** i file scritti, con una gerarchia percorribile per offset.
 *
 * Cammina la sequenza (0004,1220) item per item e raccoglie gli offset d'inizio di ogni item
 * (contati dal byte 0 del file, preambolo compreso). Ogni offset diverso da zero deve essere
 * l'inizio esatto di un item, non l'inizio del suo valore. Poi percorre l'albero dagli offset:
 * la catena di radice è di soli PATIENT e (0004,1202) è il suo ultimo record; ogni item si
 * visita una sola volta; i raggiungibili sono tutti e soli i fisici.
 *
 * Il lettore capisce solo ciò che il nostro scrittore produce: sequenze e item di lunghezza
 * definita. Una lunghezza indefinita è un errore `STRUTTURA`, non un caso da gestire.
 *
 * RISERVATEZZA: i dettagli degli errori nominano soli offset, File ID e UID, mai valori
 * anagrafici; il chiamante può metterli nel registro così come sono, ma di norma ne basta il codice.
 */

/** Tutti i codici d'errore; il collaudo pretende che ciascuno esca da almeno un rosso. */
export const CODICI_ERRORE = [
  'NON_DICOM',
  'STRUTTURA',
  'META',
  'CONSISTENZA',
  'RADICE_PRIMO_NON_ITEM',
  'RADICE_ULTIMO_NON_ITEM',
  'RADICE_VUOTA_CON_RECORD',
  'RADICE_NON_PATIENT',
  'ULTIMO_RADICE_DIVERSO',
  'NEXT_NON_ITEM',
  'FIGLIO_NON_ITEM',
  'CICLO',
  'ITEM_RIFERITO_DUE_VOLTE',
  'IRRAGGIUNGIBILE',
  'FLAG_NON_FFFF',
  'TIPO_SCONOSCIUTO',
  'GERARCHIA',
  'CHIAVE_MANCANTE',
  'FILEID_MANCANTE',
  'FILEID_NON_VALIDO',
  'FILEID_RIPETUTO',
  'SOP_RIPETUTO',
  'RECORD_SENZA_FILE',
  'FILE_SENZA_RECORD',
  'SOP_CLASSE_DIVERSA',
  'SOP_ISTANZA_DIVERSA',
  'SINTASSI_DIVERSA',
  'ANTENATO_MANCANTE',
  'STUDY_NON_CORRISPONDE',
  'SERIE_NON_CORRISPONDE',
  'PAZIENTE_NON_CORRISPONDE',
  'TIPO_FOGLIA',
  'PAZIENTE_ID_RIPETUTO',
  'STUDY_UID_RIPETUTO',
  'SERIE_UID_RIPETUTA',
] as const

export type CodiceErrore = (typeof CODICI_ERRORE)[number]

export interface ErroreVerifica {
  codice: CodiceErrore
  dettaglio: string
}

/** Un file scritto, come lo conosce chi ha scritto: la verità contro cui si confronta il DICOMDIR. */
export interface FileAtteso {
  fileId: string[]
  tipo: 'IMAGE' | 'ENCAP DOC'
  sopClassUid: string
  sopInstanceUid: string
  transferSyntaxUid: string
  studyInstanceUid: string
  seriesInstanceUid: string
}

export interface AttesoDicomdir {
  files: FileAtteso[]
  /** PatientID del file di riferimento, decodificato; vuoto se lo studio non ne ha. */
  patientId: string
}

export interface OpzioniVerifica {
  /** Solo per le prove: toglie dall'esito gli errori di questi codici (la regola «tolta»). */
  disattiva?: CodiceErrore[]
}

export interface EsitoVerifica {
  ok: boolean
  errori: ErroreVerifica[]
}

// =================================================================================================
// Lettore di byte

/** Posizione e lunghezza del valore di un elemento, e il suo VR. */
export interface ValoreElemento {
  vr: string
  /** Primo byte del valore (non dell'intestazione). */
  pos: number
  len: number
}

export interface RecordFisico {
  /** Inizio dell'item (il suo tag FFFE,E000): è ciò che gli offset devono indicare. */
  offset: number
  fine: number
  tipo: string
  valori: Map<number, ValoreElemento>
}

export interface StrutturaDicomdir {
  bytes: Uint8Array
  meta: Map<number, ValoreElemento>
  principale: Map<number, ValoreElemento>
  records: RecordFisico[]
}

const VR_LUNGHI = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV'])
const tag = (g: number, e: number): number => g * 0x10000 + e

const T_ITEM = 0xfffee000
const T_RECORD_SEQUENCE = tag(0x0004, 0x1220)
const T_PRIMO = tag(0x0004, 0x1200)
const T_ULTIMO = tag(0x0004, 0x1202)
const T_CONSISTENZA = tag(0x0004, 0x1212)
const T_NEXT = tag(0x0004, 0x1400)
const T_FLAG = tag(0x0004, 0x1410)
const T_FIGLIO = tag(0x0004, 0x1420)
const T_TIPO = tag(0x0004, 0x1430)
const T_FILE_ID = tag(0x0004, 0x1500)
const T_SOP_CLASS = tag(0x0004, 0x1510)

/**
 * La SOP Class dell'Encapsulated PDF, la sola che Lastra scrive in un record
 * ENCAP DOC (CDA, SR e Presentation State restano fuori). Copia propria: il verificatore non
 * importa dal lettore né dal motore, e il tipo di un record lo giudica dalla classe scritta nel record.
 */
const SOP_CLASS_PDF_INCAPSULATO = '1.2.840.10008.5.1.4.1.1.104.1'

/** Le SOP Class dei documenti incapsulati (PDF, CDA, STL, OBJ, MTL): nessuna è un'immagine. */
const PREFISSO_DOCUMENTI_INCAPSULATI = '1.2.840.10008.5.1.4.1.1.104.'

/** Il tipo di foglia che una SOP Class giustifica: ENCAP DOC per il PDF incapsulato, IMAGE per ogni altra. */
export function tipoFogliaDaSopClass(sopClassUid: string): 'IMAGE' | 'ENCAP DOC' {
  return sopClassUid === SOP_CLASS_PDF_INCAPSULATO ? 'ENCAP DOC' : 'IMAGE'
}
const T_SOP_INST = tag(0x0004, 0x1511)
const T_TS = tag(0x0004, 0x1512)
const T_CHARSET = tag(0x0008, 0x0005)
const T_PATIENT_ID = tag(0x0010, 0x0020)
const T_STUDY_UID = tag(0x0020, 0x000d)
const T_SERIE_UID = tag(0x0020, 0x000e)

class FineDati extends Error {}

/**
 * Legge gli elementi consecutivi fra `da` e `fine` (Explicit VR LE). Un elemento il cui valore
 * esce dai limiti, o una lunghezza indefinita, interrompe la lettura con `FineDati`. Con `fermaA`
 * la lettura si ferma **dopo** quell'elemento (il primo che ha quel tag): ciò che segue non si legge.
 */
function leggiElementi(b: Uint8Array, da: number, fine: number, fermaA?: number): Map<number, ValoreElemento> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const out = new Map<number, ValoreElemento>()
  let pos = da
  while (pos < fine) {
    if (pos + 8 > fine) throw new FineDati('intestazione di elemento troncata')
    const t = dv.getUint16(pos, true) * 0x10000 + dv.getUint16(pos + 2, true)
    const vr = String.fromCharCode(b[pos + 4], b[pos + 5])
    let len: number
    let inizioValore: number
    if (VR_LUNGHI.has(vr)) {
      if (pos + 12 > fine) throw new FineDati('intestazione di elemento troncata')
      len = dv.getUint32(pos + 8, true)
      inizioValore = pos + 12
    } else {
      len = dv.getUint16(pos + 6, true)
      inizioValore = pos + 8
    }
    if (len === 0xffffffff) throw new FineDati('lunghezza indefinita non gestita')
    if (inizioValore + len > fine) throw new FineDati('valore oltre il limite')
    out.set(t, { vr, pos: inizioValore, len })
    pos = inizioValore + len
    if (t === fermaA) break
  }
  return out
}

/** Stringa di un valore CS/UI/LO…: byte come latin1, senza riempimento in coda. */
export function testoDi(b: Uint8Array, v: ValoreElemento | undefined): string {
  if (!v) return ''
  let fine = v.pos + v.len
  while (fine > v.pos && (b[fine - 1] === 0x20 || b[fine - 1] === 0x00)) fine--
  return Buffer.from(b.subarray(v.pos, fine)).toString('latin1')
}

function ulDi(b: Uint8Array, v: ValoreElemento | undefined): number | undefined {
  if (!v || v.len !== 4) return undefined
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(v.pos, true)
}

function usDi(b: Uint8Array, v: ValoreElemento | undefined): number | undefined {
  if (!v || v.len !== 2) return undefined
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(v.pos, true)
}

/**
 * Legge la struttura del file: meta, elementi principali, record fisici con i loro elementi.
 * Restituisce `errore` e nessuna struttura se il file non si lascia leggere.
 */
export function leggiStrutturaDicomdir(
  bytes: Uint8Array
): { struttura: StrutturaDicomdir; errore?: undefined } | { struttura?: undefined; errore: ErroreVerifica } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const stop = (codice: CodiceErrore, dettaglio: string) => ({ errore: { codice, dettaglio } })
  if (bytes.length < 144 || Buffer.from(bytes.subarray(128, 132)).toString('latin1') !== 'DICM') {
    return stop('NON_DICOM', 'preambolo o DICM assenti')
  }
  try {
    // Meta: (0002,0000) con la lunghezza del resto del gruppo.
    const gl = leggiElementi(bytes, 132, 144)
    const g = gl.get(tag(0x0002, 0x0000))
    const lunghezzaMeta = ulDi(bytes, g)
    if (lunghezzaMeta === undefined) return stop('META', '(0002,0000) assente o non UL')
    const fineMeta = 144 + lunghezzaMeta
    if (fineMeta > bytes.length) return stop('META', 'gruppo meta oltre la fine del file')
    const meta = leggiElementi(bytes, 144, fineMeta)
    meta.set(tag(0x0002, 0x0000), g as ValoreElemento)

    // Elementi principali, fino a (0004,1220) escluso, poi la sequenza.
    const principale = leggiElementi(bytes, fineMeta, bytes.length, T_RECORD_SEQUENCE)
    const sequenza = principale.get(T_RECORD_SEQUENCE)
    if (!sequenza) return stop('STRUTTURA', '(0004,1220) assente')
    // Dopo la sequenza dei record non c'è altro: né byte né una seconda sequenza.
    if (sequenza.pos + sequenza.len !== bytes.length) return stop('STRUTTURA', 'byte dopo la fine della sequenza')

    // Item per item.
    const records: RecordFisico[] = []
    let p = sequenza.pos
    while (p < sequenza.pos + sequenza.len) {
      if (p + 8 > bytes.length) return stop('STRUTTURA', 'item troncato')
      const t = dv.getUint16(p, true) * 0x10000 + dv.getUint16(p + 2, true)
      const len = dv.getUint32(p + 4, true)
      if (t !== T_ITEM) return stop('STRUTTURA', `all'offset ${p} non c'è un item`)
      if (len === 0xffffffff) return stop('STRUTTURA', 'item di lunghezza indefinita non gestito')
      const fine = p + 8 + len
      if (fine > sequenza.pos + sequenza.len) return stop('STRUTTURA', `item a ${p} oltre la sequenza`)
      const valori = leggiElementi(bytes, p + 8, fine)
      records.push({ offset: p, fine, tipo: testoDi(bytes, valori.get(T_TIPO)), valori })
      p = fine
    }
    if (p !== sequenza.pos + sequenza.len) return stop('STRUTTURA', 'la sequenza non finisce su un item')
    return { struttura: { bytes, meta, principale, records } }
  } catch (e) {
    if (e instanceof FineDati) return stop('STRUTTURA', e.message)
    throw e
  }
}

// =================================================================================================
// Gerarchia ammessa: la parte di PS3.3 Table F.4-1 che Lastra scrive. Il verificatore legge solo DICOMDIR
// appena scritti da Lastra: ogni altro tipo di record, anche dove lo standard lo ammette, è `TIPO_SCONOSCIUTO`.

const FOGLIE = ['IMAGE', 'ENCAP DOC']
// `Map` e non un oggetto: il tipo del record è un valore del file, e `toString` o `__proto__` non devono trovare il prototipo.
const SOTTO = new Map<string, string[]>([
  ['PATIENT', ['STUDY']],
  ['STUDY', ['SERIES']],
  ['SERIES', FOGLIE]
])
const TIPI_NOTI = new Set(['PATIENT', 'STUDY', 'SERIES', ...FOGLIE])

/** Chiavi che un record deve avere (tipo 1 e tipo 2; il valore può essere vuoto, vedi dicomdir-scrittura). */
const PRESENTI_PER_TIPO: Record<string, number[]> = {
  PATIENT: [tag(0x0010, 0x0010), T_PATIENT_ID],
  STUDY: [tag(0x0008, 0x0020), tag(0x0008, 0x0030), tag(0x0008, 0x1030), T_STUDY_UID, tag(0x0020, 0x0010), tag(0x0008, 0x0050)],
  SERIES: [tag(0x0008, 0x0060), T_SERIE_UID, tag(0x0020, 0x0011)],
  IMAGE: [tag(0x0020, 0x0013), tag(0x0028, 0x0010), tag(0x0028, 0x0011), T_FILE_ID, T_SOP_CLASS, T_SOP_INST, T_TS],
  'ENCAP DOC': [
    tag(0x0008, 0x0023),
    tag(0x0008, 0x0033),
    tag(0x0020, 0x0013),
    tag(0x0042, 0x0010),
    tag(0x0040, 0xa043),
    tag(0x0042, 0x0012),
    T_FILE_ID,
    T_SOP_CLASS,
    T_SOP_INST,
    T_TS
  ]
}
const PRESENTI = new Map(Object.entries(PRESENTI_PER_TIPO))

const FILE_ID_COMPONENTE = /^[A-Z0-9_]{1,8}$/

function esadecimale(t: number): string {
  const h = t.toString(16).padStart(8, '0').toUpperCase()
  return `(${h.slice(0, 4)},${h.slice(4)})`
}

/** Decodifica del solo PatientID, come nell'esportazione: UTF-8 con `ISO_IR 192`, altrimenti byte a byte (latin1). */
function decodificaPatientId(b: Uint8Array, rec: RecordFisico): string {
  const v = rec.valori.get(T_PATIENT_ID)
  if (!v) return ''
  const cs = testoDi(b, rec.valori.get(T_CHARSET)).split('\\').map((c) => c.trim())
  let fine = v.pos + v.len
  while (fine > v.pos && (b[fine - 1] === 0x20 || b[fine - 1] === 0x00)) fine--
  const crudo = Buffer.from(b.subarray(v.pos, fine))
  // Come in Python: gli spazi iniziali non portano significato (il riempimento in coda è già tolto).
  return (cs.includes('ISO_IR 192') ? crudo.toString('utf8') : crudo.toString('latin1')).trim()
}

// =================================================================================================
// Verifica

/**
 * Verifica i byte di un DICOMDIR contro i file scritti. `ok` solo se non c'è alcun errore.
 * Ogni errore ha un codice; l'ordine è quello in cui i controlli sono scritti.
 */
export function verificaDicomdir(bytes: Uint8Array, atteso: AttesoDicomdir, opzioni: OpzioniVerifica = {}): EsitoVerifica {
  const errori: ErroreVerifica[] = []
  const err = (codice: CodiceErrore, dettaglio: string): void => {
    if (!opzioni.disattiva?.includes(codice)) errori.push({ codice, dettaglio })
  }
  const fine = (): EsitoVerifica => ({ ok: errori.length === 0, errori })

  const lettura = leggiStrutturaDicomdir(bytes)
  if (!lettura.struttura) {
    err(lettura.errore.codice, lettura.errore.dettaglio)
    return fine()
  }
  const { meta, principale, records } = lettura.struttura

  // --- meta e File-set Identification --------------------------------------------------------
  if (testoDi(bytes, meta.get(tag(0x0002, 0x0002))) !== '1.2.840.10008.1.3.10') err('META', '(0002,0002) non è Media Storage Directory')
  if (testoDi(bytes, meta.get(tag(0x0002, 0x0003))) === '') err('META', '(0002,0003) File-set UID vuoto')
  if (testoDi(bytes, meta.get(tag(0x0002, 0x0010))) !== '1.2.840.10008.1.2.1') err('META', '(0002,0010) non è Explicit VR Little Endian')
  if (usDi(bytes, principale.get(T_CONSISTENZA)) !== 0) err('CONSISTENZA', '(0004,1212) diverso da 0000')

  // --- offset d'inizio degli item ------------------------------------------------------------
  const perOffset = new Map<number, RecordFisico>()
  for (const r of records) perOffset.set(r.offset, r)

  const primo = ulDi(bytes, principale.get(T_PRIMO))
  const ultimo = ulDi(bytes, principale.get(T_ULTIMO))
  if (primo === undefined || ultimo === undefined) {
    err('STRUTTURA', '(0004,1200) o (0004,1202) assenti')
    return fine()
  }
  if (records.length === 0) {
    if (primo !== 0 || ultimo !== 0) err('RADICE_VUOTA_CON_RECORD', 'radice senza record con offset diversi da zero')
  }
  if (primo !== 0 && !perOffset.has(primo)) err('RADICE_PRIMO_NON_ITEM', `(0004,1200) = ${primo} non è l'inizio di un item`)
  if (ultimo !== 0 && !perOffset.has(ultimo)) err('RADICE_ULTIMO_NON_ITEM', `(0004,1202) = ${ultimo} non è l'inizio di un item`)
  if (records.length > 0 && primo === 0) err('RADICE_VUOTA_CON_RECORD', 'record presenti ma (0004,1200) è zero')

  // --- cammino per offset --------------------------------------------------------------------
  interface Antenati {
    patient?: RecordFisico
    study?: RecordFisico
    series?: RecordFisico
  }
  interface Foglia {
    rec: RecordFisico
    antenati: Antenati
  }
  const visitati = new Set<number>()
  const foglie: Foglia[] = []
  const pazienti: RecordFisico[] = []
  const studi: RecordFisico[] = []
  const serie: RecordFisico[] = []
  let ultimoDellaRadice: RecordFisico | undefined

  const catena = (inizio: number, tipoGenitore: string, antenati: Antenati, comeSiArriva: CodiceErrore): void => {
    const nellaCatena = new Set<number>()
    let corrente = inizio
    let primoGiro = true
    while (corrente !== 0) {
      const r = perOffset.get(corrente)
      if (!r) {
        // Per la radice l'errore è già dato sopra; per il resto si dice da quale offset si arriva.
        if (tipoGenitore !== 'RADICE' || !primoGiro) err(comeSiArriva, `offset ${corrente} non è l'inizio di un item`)
        return
      }
      if (nellaCatena.has(corrente)) {
        err('CICLO', `l'item a ${corrente} è già nella catena`)
        return
      }
      if (visitati.has(corrente)) {
        err('ITEM_RIFERITO_DUE_VOLTE', `l'item a ${corrente} è raggiunto da due catene`)
        return
      }
      nellaCatena.add(corrente)
      visitati.add(corrente)
      if (tipoGenitore === 'RADICE') ultimoDellaRadice = r

      if (!TIPI_NOTI.has(r.tipo)) err('TIPO_SCONOSCIUTO', `item a ${r.offset}: tipo non ammesso`)
      else if (tipoGenitore === 'RADICE') {
        if (r.tipo !== 'PATIENT') err('RADICE_NON_PATIENT', `item a ${r.offset}: ${r.tipo} nella catena di radice`)
      } else if (!SOTTO.get(tipoGenitore)?.includes(r.tipo)) {
        err('GERARCHIA', `item a ${r.offset}: ${r.tipo} sotto ${tipoGenitore}`)
      }
      if (usDi(bytes, r.valori.get(T_FLAG)) !== 0xffff) err('FLAG_NON_FFFF', `item a ${r.offset}`)
      for (const t of PRESENTI.get(r.tipo) ?? []) {
        if (!r.valori.has(t)) err('CHIAVE_MANCANTE', `item a ${r.offset} (${r.tipo}): manca ${esadecimale(t)}`)
      }

      const nuovi: Antenati = { ...antenati }
      if (r.tipo === 'PATIENT') {
        nuovi.patient = r
        pazienti.push(r)
      } else if (r.tipo === 'STUDY') {
        nuovi.study = r
        studi.push(r)
      } else if (r.tipo === 'SERIES') {
        nuovi.series = r
        serie.push(r)
      } else if (FOGLIE.includes(r.tipo)) {
        foglie.push({ rec: r, antenati })
      }
      const figlio = ulDi(bytes, r.valori.get(T_FIGLIO))
      if (figlio === undefined) err('CHIAVE_MANCANTE', `item a ${r.offset}: manca ${esadecimale(T_FIGLIO)}`)
      else if (figlio !== 0) catena(figlio, r.tipo, nuovi, 'FIGLIO_NON_ITEM')
      const prossimo = ulDi(bytes, r.valori.get(T_NEXT))
      if (prossimo === undefined) {
        err('CHIAVE_MANCANTE', `item a ${r.offset}: manca ${esadecimale(T_NEXT)}`)
        return
      }
      corrente = prossimo
      primoGiro = false
      comeSiArriva = 'NEXT_NON_ITEM'
    }
  }
  if (primo !== 0) catena(primo, 'RADICE', {}, 'RADICE_PRIMO_NON_ITEM')

  // Anche a zero: con la catena di radice piena (0004,1202) deve essere esattamente il suo ultimo record.
  // Un offset che non è un item è già RADICE_ULTIMO_NON_ITEM e non si ripete qui.
  if (ultimoDellaRadice && ultimoDellaRadice.offset !== ultimo && (ultimo === 0 || perOffset.has(ultimo))) {
    err('ULTIMO_RADICE_DIVERSO', `(0004,1202) = ${ultimo}, l'ultimo record della radice è a ${ultimoDellaRadice.offset}`)
  }
  for (const r of records) {
    if (!visitati.has(r.offset)) err('IRRAGGIUNGIBILE', `item a ${r.offset} (${r.tipo}) non raggiungibile dalla radice`)
  }

  // --- corrispondenza uno a uno ---------------------------------------------------------------
  const chiaveId = (comp: string[]): string => comp.join('\\')
  const perId = new Map<string, FileAtteso>()
  const sopAttesi = new Set<string>()
  for (const f of atteso.files) {
    const id = chiaveId(f.fileId)
    if (perId.has(id)) err('FILEID_RIPETUTO', `tra i file scritti: ${id}`)
    perId.set(id, f)
    if (sopAttesi.has(f.sopInstanceUid)) err('SOP_RIPETUTO', `tra i file scritti: ${f.sopInstanceUid}`)
    sopAttesi.add(f.sopInstanceUid)
  }
  const idVisti = new Set<string>()
  const sopVisti = new Set<string>()
  const coperti = new Set<string>()
  for (const { rec, antenati } of foglie) {
    const idTesto = testoDi(bytes, rec.valori.get(T_FILE_ID))
    if (idTesto === '') {
      err('FILEID_MANCANTE', `record a ${rec.offset} senza File ID`)
      continue
    }
    const comp = idTesto.split('\\')
    if (comp.length > 8 || comp.some((c) => !FILE_ID_COMPONENTE.test(c))) {
      err('FILEID_NON_VALIDO', `record a ${rec.offset}: File ID ${idTesto}`)
    }
    if (idVisti.has(idTesto)) err('FILEID_RIPETUTO', `File ID ${idTesto} in più record`)
    idVisti.add(idTesto)
    const sop = testoDi(bytes, rec.valori.get(T_SOP_INST))
    if (sopVisti.has(sop)) err('SOP_RIPETUTO', `SOP ${sop} in più record`)
    sopVisti.add(sop)

    // Il tipo del record contro la SOP Class scritta nel record stesso, prima e a prescindere da ciò che
    // il chiamante si aspetta dal file: un ENCAP DOC con la classe di un'immagine non vale.
    const classe = testoDi(bytes, rec.valori.get(T_SOP_CLASS))
    if (rec.tipo !== tipoFogliaDaSopClass(classe)) err('TIPO_FOGLIA', `File ID ${idTesto}: record ${rec.tipo}, classe ${classe}`)
    // Un record IMAGE non porta la classe di un documento incapsulato (CDA, STL, OBJ, MTL): non è un'immagine.
    // Dai soli byte del DICOMDIR non si può dire di più: il resto lo guarda `verificaScritti` sul file.
    else if (rec.tipo === 'IMAGE' && classe.startsWith(PREFISSO_DOCUMENTI_INCAPSULATI)) err('TIPO_FOGLIA', `File ID ${idTesto}: record IMAGE, classe ${classe}`)

    const f = perId.get(idTesto)
    if (!f) {
      err('RECORD_SENZA_FILE', `record a ${rec.offset}: nessun file scritto con File ID ${idTesto}`)
      continue
    }
    coperti.add(idTesto)
    if (testoDi(bytes, rec.valori.get(T_SOP_CLASS)) !== f.sopClassUid) err('SOP_CLASSE_DIVERSA', `File ID ${idTesto}`)
    if (sop !== f.sopInstanceUid) err('SOP_ISTANZA_DIVERSA', `File ID ${idTesto}`)
    if (testoDi(bytes, rec.valori.get(T_TS)) !== f.transferSyntaxUid) err('SINTASSI_DIVERSA', `File ID ${idTesto}`)
    if (rec.tipo !== f.tipo) err('TIPO_FOGLIA', `File ID ${idTesto}: record ${rec.tipo}, file ${f.tipo}`)

    if (!antenati.patient || !antenati.study || !antenati.series) {
      err('ANTENATO_MANCANTE', `File ID ${idTesto}`)
      continue
    }
    if (testoDi(bytes, antenati.study.valori.get(T_STUDY_UID)) !== f.studyInstanceUid) {
      err('STUDY_NON_CORRISPONDE', `File ID ${idTesto}`)
    }
    if (testoDi(bytes, antenati.series.valori.get(T_SERIE_UID)) !== f.seriesInstanceUid) {
      err('SERIE_NON_CORRISPONDE', `File ID ${idTesto}`)
    }
    if (decodificaPatientId(bytes, antenati.patient) !== atteso.patientId.trim()) {
      err('PAZIENTE_NON_CORRISPONDE', `File ID ${idTesto}`)
    }
  }
  for (const [id] of perId) {
    if (!coperti.has(id)) err('FILE_SENZA_RECORD', `nessun record raggiungibile per il File ID ${id}`)
  }

  // --- unicità (PS3.3 F.5: Patient ID, Study UID e Series UID unici nel file-set) -------------
  const unici = (recs: RecordFisico[], letto: (r: RecordFisico) => string, codice: CodiceErrore): void => {
    const visti = new Set<string>()
    for (const r of recs) {
      const v = letto(r)
      if (v === '') continue
      if (visti.has(v)) err(codice, `valore ripetuto nei record di tipo ${r.tipo}`)
      visti.add(v)
    }
  }
  unici(pazienti, (r) => decodificaPatientId(bytes, r), 'PAZIENTE_ID_RIPETUTO')
  unici(studi, (r) => testoDi(bytes, r.valori.get(T_STUDY_UID)), 'STUDY_UID_RIPETUTO')
  unici(serie, (r) => testoDi(bytes, r.valori.get(T_SERIE_UID)), 'SERIE_UID_RIPETUTA')

  return fine()
}
