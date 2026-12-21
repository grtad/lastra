import type { RawDocument, RawInstance, SeriesInfo, StudyInfo } from '../types'
import {
  computeVolumetric,
  estimateVolumetric,
  geometryState,
  documentoNoto,
  instancesFromRecord,
  label,
  marcaAmbigui,
  nuovoStudio,
  ordinaDocumenti,
  referenceInstance,
  seriesKeyOf,
  sortInstances,
  studyDescriptionLabel,
  studyKeyOf
} from './organize'
import { t } from '../../../shared/testi'

const studiesByUID = new Map<string, StudyInfo>()
const seriesByUID = new Map<string, SeriesInfo>()
const seenSOPInstanceUIDs = new Set<string>()
const pendingScansBySeries = new Map<SeriesInfo, Set<string>>()
const seriesByScan = new Map<string, Set<SeriesInfo>>()
const studies: StudyInfo[] = []

// I fallback sono valori visibili validi, quindi conserviamo a parte quali campi mancavano
// davvero nel primo record. In questo modo un record successivo può completarli senza dover
// indovinare dal testo mostrato all'utente.
const missingStudyFields = new Map<StudyInfo, Set<keyof StudyInfo>>()
const missingSeriesFields = new Map<SeriesInfo, Set<keyof SeriesInfo>>()

const SCAN_IN_PROGRESS_NOTE = t('mpr.nota.scansioneInCorso')

function hasText(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== ''
}

/** Lo studio nasce dal primo record che lo nomina: un'immagine o, se arriva prima, un referto. */
function createStudy(rec: RawInstance | RawDocument, studyUID: string, uidMissing: boolean): StudyInfo {
  const study = nuovoStudio(rec, studyUID, uidMissing)
  const missing = new Set<keyof StudyInfo>()
  if (rec.studyDate === undefined) missing.add('studyDate')
  if (!hasText(rec.studyDescription)) missing.add('studyDescription')
  if (rec.accessionNumber === undefined) missing.add('accessionNumber')
  if (!hasText(rec.patientName)) missing.add('patientName')
  if (!hasText(rec.patientId)) missing.add('patientId')
  if (rec.patientBirthDate === undefined) missing.add('patientBirthDate')
  if (rec.patientSex === undefined) missing.add('patientSex')
  missingStudyFields.set(study, missing)
  return study
}

/**
 * Riempie solo valori che mancavano: un dato già mostrato non cambia sotto gli occhi dell'utente.
 * `dateChanged` dice se è cambiata la data (l'elenco degli studi va riordinato), `filled` se è
 * cambiato un campo qualunque (la testata dello studio va ridisegnata).
 */
function fillMissingStudyFields(study: StudyInfo, rec: RawInstance | RawDocument): { dateChanged: boolean; filled: boolean } {
  const missing = missingStudyFields.get(study)
  if (!missing) return { dateChanged: false, filled: false }
  const prima = missing.size
  let dateChanged = false

  if (missing.has('studyDate') && rec.studyDate !== undefined) {
    study.studyDate = rec.studyDate
    missing.delete('studyDate')
    dateChanged = true
  }
  if (missing.has('studyDescription') && hasText(rec.studyDescription)) {
    study.studyDescription = studyDescriptionLabel(rec.studyDescription, study.uidMissing === true)
    missing.delete('studyDescription')
  }
  if (missing.has('accessionNumber') && rec.accessionNumber !== undefined) {
    study.accessionNumber = rec.accessionNumber
    missing.delete('accessionNumber')
  }
  if (missing.has('patientName') && hasText(rec.patientName)) {
    study.patientName = label(rec.patientName?.replace(/\^/g, ' '), t('studio.pazienteSconosciuto'))
    study.patientNameRaw = rec.patientName
    missing.delete('patientName')
  }
  if (missing.has('patientId') && hasText(rec.patientId)) {
    study.patientId = label(rec.patientId, '—')
    missing.delete('patientId')
  }
  if (missing.has('patientBirthDate') && rec.patientBirthDate !== undefined) {
    study.patientBirthDate = rec.patientBirthDate
    missing.delete('patientBirthDate')
  }
  if (missing.has('patientSex') && rec.patientSex !== undefined) {
    study.patientSex = rec.patientSex
    missing.delete('patientSex')
  }
  return { dateChanged, filled: missing.size !== prima }
}

function createSeries(rec: RawInstance, studyUID: string, seriesUID: string, scanId: string): SeriesInfo {
  const series: SeriesInfo = {
    seriesInstanceUID: seriesUID,
    seriesNumber: rec.seriesNumber,
    seriesDescription: label(rec.seriesDescription, t('serie.senzaDescrizione', { n: rec.seriesNumber ?? '' }).trim()),
    modality: label(rec.modality, '?'),
    studyInstanceUID: studyUID,
    instances: [],
    imageIds: [],
    isVolumetric: false,
    mprNote: SCAN_IN_PROGRESS_NOTE,
    geometry: 'none',
    detectorCalibration: false,
    sourceScanId: scanId,
    complete: false
  }
  const missing = new Set<keyof SeriesInfo>()
  if (rec.seriesNumber === undefined) missing.add('seriesNumber')
  if (!hasText(rec.seriesDescription)) missing.add('seriesDescription')
  if (!hasText(rec.modality)) missing.add('modality')
  missingSeriesFields.set(series, missing)
  return series
}

function fillMissingSeriesFields(series: SeriesInfo, rec: RawInstance): boolean {
  const missing = missingSeriesFields.get(series)
  if (!missing) return false
  let numberChanged = false

  if (missing.has('seriesNumber') && rec.seriesNumber !== undefined) {
    series.seriesNumber = rec.seriesNumber
    missing.delete('seriesNumber')
    numberChanged = true
  }
  if (missing.has('seriesDescription') && hasText(rec.seriesDescription)) {
    series.seriesDescription = label(rec.seriesDescription, t('serie.senzaDescrizione', { n: series.seriesNumber ?? '' }).trim())
    missing.delete('seriesDescription')
  }
  if (missing.has('modality') && hasText(rec.modality)) {
    series.modality = label(rec.modality, '?')
    missing.delete('modality')
  }
  return numberChanged
}

function rememberPendingScan(series: SeriesInfo, scanId: string): void {
  let pending = pendingScansBySeries.get(series)
  if (!pending) {
    pending = new Set<string>()
    pendingScansBySeries.set(series, pending)
  }
  pending.add(scanId)

  let scannedSeries = seriesByScan.get(scanId)
  if (!scannedSeries) {
    scannedSeries = new Set<SeriesInfo>()
    seriesByScan.set(scanId, scannedSeries)
  }
  scannedSeries.add(series)

  // Se una seconda apertura aggiunge nuove istanze a una serie già conclusa, la serie torna
  // parziale fino alla fine della nuova sorgente. Il caso di scansioni concorrenti è gestito
  // internamente dal set, anche se il tipo espone solo l'ultimo scanId che l'ha alimentata.
  series.sourceScanId = scanId
  series.complete = false
  series.isVolumetric = false
  delete series.mprQuality
  delete series.mprTratto
  series.mprNote = SCAN_IN_PROGRESS_NOTE
}

/**
 * Calibrazione e sistema di riferimento della serie. Si prendono dalla **prima istanza con
 * l'header letto**, non dalla prima in assoluto: sul percorso DICOMDIR le istanze sono quasi
 * tutte senza geometria, e leggere da una di quelle darebbe "serie senza PixelSpacing" — cioè
 * un avviso di misure non calibrate — su serie che invece sono calibrate benissimo.
 */
function updateGeometry(series: SeriesInfo): void {
  series.geometry = geometryState(series.instances)
  const first = referenceInstance(series.instances)
  if (!first) return
  series.frameOfReferenceUID = first.frameOfReferenceUID
  series.detectorCalibration = false
  delete series.effectivePixelSpacing
  if (first.pixelSpacing) {
    series.effectivePixelSpacing = first.pixelSpacing
  } else if (first.imagerPixelSpacing) {
    series.effectivePixelSpacing = first.imagerPixelSpacing
    series.detectorCalibration = true
  }
}

/**
 * Verdetto MPR di una serie conclusa. Con la geometria completa è un giudizio sui dati veri;
 * col solo campione del DICOMDIR è una **stima**, e la nota lo dice; senza geometria non è
 * nulla. `enterMpr` non entra mai su una serie che non sia `full` (vedi `viewer/mpr.ts`).
 */
function valutaMpr(series: SeriesInfo): void {
  const check =
    series.geometry === 'full'
      ? computeVolumetric(series.instances)
      : estimateVolumetric(referenceInstance(series.instances), series.instances.length)
  series.isVolumetric = check.ok
  series.mprNote = check.note
  if (check.ok) series.mprQuality = check.quality
  else delete series.mprQuality
  if (check.ok && check.tratto) series.mprTratto = check.tratto
  else delete series.mprTratto
}

/**
 * Ricalcola lo stato di una serie dopo che la passata di lettura ne ha depositato la geometria
 * (`viewer/series-loader.ts`). È l'unico modo in cui una serie passa da `sample` a `full` senza
 * una nuova scansione. Restituisce true se lo stato mostrato all'utente è cambiato.
 */
export function revalidateSeries(series: SeriesInfo): { changed: boolean; reordered: boolean } {
  const primaStato = series.geometry
  const primaMpr = series.isVolumetric
  const primaQualita = series.mprQuality
  const primaNota = series.mprNote
  const primaOrdine = series.imageIds
  sortInstances(series.instances)
  // CS-AGGANCIO(17): `setStack` conserva l'array ricevuto con la mappa imageId→indice: `imageIds` si sostituisce, mai si muta — verifica: `StackViewport.js` `setStack`/`imageIds`
  // `imageIds` viene sempre **ricreato**, mai mutato: Cornerstone conserva l'array passato a
  // `setStack` insieme alla mappa imageId→indice.
  series.imageIds = series.instances.map((instance) => instance.imageId)
  updateGeometry(series)
  if (series.complete) valutaMpr(series)

  // Finché una sola istanza è priva di ImagePositionPatient, `sortInstances` ordina per
  // InstanceNumber; quando l'ultima geometria arriva passa all'ordine per posizione nello
  // spazio, che è quello giusto. Sulla gran parte delle serie i due coincidono, ma non è
  // garantito: se l'ordine cambia sotto un viewport aperto, la pila va rifatta o l'indice
  // mostrato non corrisponderebbe più all'immagine.
  const reordered =
    primaOrdine.length === series.imageIds.length &&
    primaOrdine.some((id, i) => id !== series.imageIds[i])
  return {
    changed:
      reordered ||
      series.geometry !== primaStato ||
      series.isVolumetric !== primaMpr ||
      series.mprQuality !== primaQualita ||
      series.mprNote !== primaNota,
    reordered
  }
}

/**
 * Aggiunge un lotto senza sostituire gli oggetti già consegnati alla UI. `documenti` sono i referti
 * PDF dello stesso lotto: ognuno va nel suo studio — che nasce da lui se le immagini non lo
 * hanno ancora creato — con la prima apertura che vince e la stessa chiave di ripiego delle
 * immagini per gli studi senza UID. Uno studio che gli viene da un referto è in `newStudies`; uno
 * già noto che guadagna un referto no: la sidebar riconcilia da sé i referti di ogni studio. Uno
 * già noto i cui campi mancanti sono stati completati da un documento è in `touchedStudies`.
 */
export function addRecords(
  records: RawInstance[],
  scanId: string,
  documenti: RawDocument[] = []
): { newStudies: StudyInfo[]; newSeries: SeriesInfo[]; touchedSeries: SeriesInfo[]; touchedStudies: StudyInfo[] } {
  const newStudies: StudyInfo[] = []
  const completatiDaDocumenti = new Set<StudyInfo>()
  const newSeries: SeriesInfo[] = []
  const touched = new Set<SeriesInfo>()
  const studiesToResort = new Set<StudyInfo>()
  let resortStudies = false

  for (const rec of records) {
    const { key: studyUID, uidMissing } = studyKeyOf(rec)
    const seriesUID = seriesKeyOf(rec, studyUID)

    if (rec.sopInstanceUID !== undefined && seenSOPInstanceUIDs.has(rec.sopInstanceUID)) {
      // Istanza già nota (riapertura della stessa cartella, o radice dopo una sottocartella).
      // Non aggiunge nulla, ma dice che questa scansione sta lavorando su quella serie: va
      // riportata a parziale lo stesso, o mentre lo scanner macina i duplicati iniziali la
      // serie resterebbe "completa" e si potrebbe entrare in MPR su un volume che sta per
      // cambiare.
      const nota = seriesByUID.get(seriesUID)
      if (nota) {
        rememberPendingScan(nota, scanId)
        touched.add(nota)
      }
      continue
    }
    if (rec.sopInstanceUID !== undefined) seenSOPInstanceUIDs.add(rec.sopInstanceUID)
    let study = studiesByUID.get(studyUID)
    if (!study) {
      study = createStudy(rec, studyUID, uidMissing)
      studiesByUID.set(studyUID, study)
      studies.push(study)
      newStudies.push(study)
      resortStudies = true
    } else if (fillMissingStudyFields(study, rec).dateChanged) {
      resortStudies = true
    }

    let series = seriesByUID.get(seriesUID)
    if (!series) {
      series = createSeries(rec, studyUID, seriesUID, scanId)
      seriesByUID.set(seriesUID, series)
      study.series.push(series)
      newSeries.push(series)
      studiesToResort.add(study)
    } else {
      // Stessa serie sotto due studi: l'istanza va nella serie del primo arrivato e i due studi
      // diventano ambigui, in qualunque ordine arrivino.
      if (series.studyInstanceUID !== studyUID) marcaAmbigui(study, studiesByUID.get(series.studyInstanceUID))
      if (fillMissingSeriesFields(series, rec)) {
        const owner = studiesByUID.get(series.studyInstanceUID)
        if (owner) studiesToResort.add(owner)
      }
    }

    // L'imageId porta la chiave di **questa** scansione. Un
    // duplicato scartato qui sopra conserva invece quello della prima apertura, che resta valido
    // finché la sua radice resta autorizzata.
    series.instances.push(...instancesFromRecord(rec, scanId))
    touched.add(series)
    rememberPendingScan(series, scanId)
  }

  for (const doc of documenti) {
    const { key: studyUID, uidMissing } = studyKeyOf(doc)
    if (doc.sopInstanceUID !== undefined) {
      if (seenSOPInstanceUIDs.has(doc.sopInstanceUID)) continue
      seenSOPInstanceUIDs.add(doc.sopInstanceUID)
    }
    let study = studiesByUID.get(studyUID)
    if (!study) {
      study = createStudy(doc, studyUID, uidMissing)
      studiesByUID.set(studyUID, study)
      studies.push(study)
      newStudies.push(study)
      resortStudies = true
    } else {
      const { dateChanged, filled } = fillMissingStudyFields(study, doc)
      if (dateChanged) resortStudies = true
      // La testata dello studio cambia anche se il lotto non tocca nessuna serie: la sidebar deve
      // saperlo per ridisegnarla.
      if (filled) completatiDaDocumenti.add(study)
    }
    if (documentoNoto(study, doc)) continue
    study.documenti.push({ ...doc, chiave: scanId })
    ordinaDocumenti(study.documenti)
  }

  // Un lotto può toccare molte istanze della stessa serie: si ordina e si ricrea la pila una
  // volta sola. Le serie estranee al lotto non vengono neppure percorse.
  for (const series of touched) {
    sortInstances(series.instances)
    series.imageIds = series.instances.map((instance) => instance.imageId)
    updateGeometry(series)
  }

  if (resortStudies) {
    studies.sort((a, b) => (b.studyDate ?? '').localeCompare(a.studyDate ?? ''))
  }
  for (const study of studiesToResort) {
    study.series.sort((a, b) => (a.seriesNumber ?? 0) - (b.seriesNumber ?? 0))
  }

  // Gli studi nati in questo lotto stanno già in `newStudies`: qui solo quelli già noti.
  const newSet = new Set(newStudies)
  const touchedStudies = [...completatiDaDocumenti].filter((study) => !newSet.has(study))
  return { newStudies, newSeries, touchedSeries: [...touched], touchedStudies }
}

/**
 * Conclude una sorgente e valuta l'MPR soltanto per le serie alimentate da quella scansione.
 * `lossy` dice che quella scansione ha perso file illeggibili: le sue serie se lo portano dietro,
 * perché una slice mancante non si vede dalla geometria.
 */
export function markScanComplete(scanId: string, lossy = false): SeriesInfo[] {
  const scannedSeries = seriesByScan.get(scanId)
  if (!scannedSeries) return []
  const completed: SeriesInfo[] = []

  for (const series of scannedSeries) {
    const pending = pendingScansBySeries.get(series)
    pending?.delete(scanId)
    if (pending && pending.size > 0) {
      // Il campo pubblico è singolo; se più scansioni concorrenti alimentano eccezionalmente
      // la stessa serie, lo facciamo comunque puntare a una sorgente ancora in corso.
      if (series.sourceScanId === scanId) series.sourceScanId = pending.values().next().value
      continue
    }

    pendingScansBySeries.delete(series)
    series.complete = true
    if (lossy) series.sourceLossy = true
    valutaMpr(series)
    completed.push(series)
  }
  seriesByScan.delete(scanId)
  return completed
}

/** Restituisce la vista corrente; gli oggetti contenuti conservano sempre la loro identità. */
export function getStudies(): StudyInfo[] {
  return studies
}

/**
 * Toglie uno studio dall'indice, identificato dall'**oggetto**: una
 * riapertura ne dà uno nuovo con la stessa chiave, e un oggetto vecchio non deve portarsi via
 * quello nuovo. Via lo studio da `studiesByUID` e da `studies`, le sue serie da `seriesByUID`,
 * `pendingScansBySeries` e da ogni insieme di `seriesByScan`, le voci delle mappe `missing*` e,
 * da `seenSOPInstanceUIDs`, il SOP di **ogni istanza e referto** dello studio: altrimenti la
 * riapertura scarterebbe tutto come duplicato. Il resto dell'indice resta quello che
 * `organize()` darebbe senza lo studio. Restituisce false se lo studio non è nell'indice.
 */
export function removeStudy(studio: StudyInfo): boolean {
  const posto = studies.indexOf(studio)
  if (posto < 0) return false
  studies.splice(posto, 1)
  if (studiesByUID.get(studio.studyInstanceUID) === studio) studiesByUID.delete(studio.studyInstanceUID)
  missingStudyFields.delete(studio)

  for (const series of studio.series) {
    if (seriesByUID.get(series.seriesInstanceUID) === series) seriesByUID.delete(series.seriesInstanceUID)
    pendingScansBySeries.delete(series)
    missingSeriesFields.delete(series)
    for (const [scanId, insieme] of seriesByScan) {
      if (insieme.delete(series) && insieme.size === 0) seriesByScan.delete(scanId)
    }
    for (const istanza of series.instances) {
      if (istanza.sopInstanceUID !== undefined) seenSOPInstanceUIDs.delete(istanza.sopInstanceUID)
    }
  }
  for (const documento of studio.documenti) {
    if (documento.sopInstanceUID !== undefined) seenSOPInstanceUIDs.delete(documento.sopInstanceUID)
  }
  return true
}

/** Svuota ogni struttura, inclusi deduplica e completamenti pendenti. */
export function resetIndex(): void {
  studiesByUID.clear()
  seriesByUID.clear()
  seenSOPInstanceUIDs.clear()
  pendingScansBySeries.clear()
  seriesByScan.clear()
  missingStudyFields.clear()
  missingSeriesFields.clear()
  studies.length = 0
}
