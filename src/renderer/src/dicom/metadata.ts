import type { InstanceInfo, SeriesInfo, StudyInfo } from '../types'

interface Entry {
  inst: InstanceInfo
  series: SeriesInfo
  study: StudyInfo
}

const byImageId = new Map<string, Entry>()

/** Registra le istanze indicate di una serie, senza ripercorrere l'intero indice. */
export function registerSeries(
  study: StudyInfo,
  series: SeriesInfo,
  instances: InstanceInfo[] = series.instances
): void {
  for (const inst of instances) {
    byImageId.set(inst.imageId, { inst, series, study })
  }
}

/** Svuota il provider alla chiusura degli studi (altrimenti la mappa cresce per sempre). */
export function clearStudies(): void {
  byImageId.clear()
}

/**
 * Toglie dal provider le voci degli imageId indicati: le serie di uno studio
 * chiuso. Gli altri studi non si toccano; un id che non c'è si ignora. Restituisce quante voci
 * sono uscite davvero.
 */
export function dimenticaSerie(imageIds: Iterable<string>): number {
  let tolte = 0
  for (const id of imageIds) if (byImageId.delete(id)) tolte++
  return tolte
}

export function lookup(imageId: string): Entry | undefined {
  return byImageId.get(imageId)
}

/** I moduli che il DICOMDIR garantisce da solo, senza aver aperto il file: vedi il commento
 *  di `metadataProvider`. Tutto il resto, per un'istanza senza header, deve restare `undefined`. */
const MODULI_SENZA_HEADER = new Set([
  'generalSeriesModule',
  'generalStudyModule',
  'patientModule',
  'sopCommonModule',
  'generalImageModule'
])

/**
 * Geometria raccolta dalla passata di serie: l'immagine è stata letta davvero, quindi i suoi
 * tag vengono dal provider del loader — che li ha in mano — e da qui in poi sono nostri.
 *
 * Serve perché la cache immagini è limitata a 1 GB: uno sfratto porterebbe via, insieme ai
 * pixel, anche i metadati del loader. Una volta letta, la geometria non si rilegge mai più.
 * Restituisce true se l'istanza è passata da "senza header" a "con header": è il segnale che
 * la serie può essere rivalutata per l'MPR.
 */
export function depositGeometry(imageId: string, plane: unknown, pixel: unknown): boolean {
  const entry = byImageId.get(imageId)
  if (!entry) return false
  const inst = entry.inst
  const era = inst.fromHeader === false

  // CS-AGGANCIO(11): forma dei moduli del loader (`rowCosines`/`columnCosines`, `pixelSpacing`) — verifica: `wadouri/metaData/metaDataProvider.js`
  const p = plane as Record<string, unknown> | undefined
  if (p) {
    if (Array.isArray(p.imagePositionPatient)) inst.imagePositionPatient = [...(p.imagePositionPatient as number[])]
    const iop = p.imageOrientationPatient ?? p.rowCosines
    if (Array.isArray(iop) && iop.length === 6) inst.imageOrientationPatient = [...(iop as number[])]
    else if (Array.isArray(p.rowCosines) && Array.isArray(p.columnCosines)) {
      inst.imageOrientationPatient = [...(p.rowCosines as number[]), ...(p.columnCosines as number[])]
    }
    if (Array.isArray(p.pixelSpacing)) inst.pixelSpacing = [...(p.pixelSpacing as number[])]
    if (typeof p.rows === 'number') inst.rows = p.rows
    if (typeof p.columns === 'number') inst.columns = p.columns
    if (typeof p.sliceThickness === 'number') inst.sliceThickness = p.sliceThickness
    if (typeof p.sliceLocation === 'number') inst.sliceLocation = p.sliceLocation
    if (typeof p.spacingBetweenSlices === 'number') inst.spacingBetweenSlices = p.spacingBetweenSlices
    if (typeof p.frameOfReferenceUID === 'string') inst.frameOfReferenceUID = p.frameOfReferenceUID
  }

  const q = pixel as Record<string, unknown> | undefined
  if (q) {
    if (typeof q.rows === 'number') inst.rows = q.rows
    if (typeof q.columns === 'number') inst.columns = q.columns
    if (typeof q.samplesPerPixel === 'number') inst.samplesPerPixel = q.samplesPerPixel
    if (typeof q.photometricInterpretation === 'string') {
      inst.photometricInterpretation = q.photometricInterpretation
    }
    if (typeof q.bitsAllocated === 'number') inst.bitsAllocated = q.bitsAllocated
    if (typeof q.bitsStored === 'number') inst.bitsStored = q.bitsStored
    if (typeof q.highBit === 'number') inst.highBit = q.highBit
    if (typeof q.pixelRepresentation === 'number') inst.pixelRepresentation = q.pixelRepresentation
  }

  // Solo con Rows/Columns e la posizione nello spazio la geometria è utilizzabile: dichiararla
  // acquisita senza sarebbe peggio che lasciarla mancante, perché il provider smetterebbe di
  // cedere il passo al loader.
  const completa = !!inst.rows && !!inst.columns && inst.imagePositionPatient?.length === 3
  if (era && completa) {
    inst.fromHeader = true
    return true
  }
  return false
}

/**
 * Provider di metadati basato sugli header letti in fase di scansione.
 * Permette di creare i volumi MPR senza dover pre-caricare i file interi
 * e garantisce la calibrazione delle misure (ImagerPixelSpacing per CR/DX).
 */
export function metadataProvider(type: string, imageId: string): unknown {
  const entry = byImageId.get(imageId)
  if (!entry) return undefined
  const { inst, series, study } = entry

  // CS-AGGANCIO(10): `metaData.get` si ferma al primo provider che non restituisce undefined; priorità 10001 (setup.ts) — verifica: `metaData.js` `get`
  // ATTENZIONE, è controintuitivo. `metaData.get` scorre i provider in ordine di priorità e si
  // ferma al **primo che non restituisce undefined**: i moduli non si fondono. Noi siamo
  // registrati a 10001, cioè prima del provider del loader. Se per un'istanza ricavata dal solo
  // DICOMDIR restituissimo un `imagePlaneModule` con `imagePositionPatient: undefined`,
  // spegneremmo il loader — che quella posizione ce l'ha davvero, perché ha in mano il file —
  // e la ricostruzione uscirebbe senza geometria. Quindi per un'istanza senza header si risponde
  // **solo** su ciò che il DICOMDIR garantisce, e undefined su tutto il resto (geometria,
  // formato dei pixel, finestra e rescale compresi: un rescale 0/1 inventato falserebbe le
  // unità Hounsfield di una TC).
  // La visualizzazione a stack funziona lo stesso: per l'immagine mostrata il file è stato
  // letto e il loader sa tutto. La geometria è per immagine o non è.
  if (inst.fromHeader === false && !MODULI_SENZA_HEADER.has(type)) return undefined

  switch (type) {
    case 'imagePlaneModule': {
      const spacing = inst.pixelSpacing ?? inst.imagerPixelSpacing
      const iop = inst.imageOrientationPatient
      return {
        frameOfReferenceUID: inst.frameOfReferenceUID,
        rows: inst.rows,
        columns: inst.columns,
        imageOrientationPatient: iop,
        rowCosines: iop ? iop.slice(0, 3) : undefined,
        columnCosines: iop ? iop.slice(3, 6) : undefined,
        imagePositionPatient: inst.imagePositionPatient,
        sliceThickness: inst.sliceThickness,
        sliceLocation: inst.sliceLocation,
        spacingBetweenSlices: inst.spacingBetweenSlices,
        pixelSpacing: spacing,
        rowPixelSpacing: spacing?.[0],
        columnPixelSpacing: spacing?.[1]
      }
    }
    case 'imagePixelModule':
      return {
        samplesPerPixel: inst.samplesPerPixel,
        photometricInterpretation: inst.photometricInterpretation,
        rows: inst.rows,
        columns: inst.columns,
        bitsAllocated: inst.bitsAllocated,
        bitsStored: inst.bitsStored,
        highBit: inst.highBit,
        pixelRepresentation: inst.pixelRepresentation
      }
    case 'generalSeriesModule':
      return {
        modality: series.modality,
        seriesInstanceUID: series.seriesInstanceUID,
        seriesNumber: series.seriesNumber,
        seriesDescription: series.seriesDescription,
        studyInstanceUID: series.studyInstanceUID
      }
    case 'generalStudyModule':
      return {
        studyInstanceUID: study.studyInstanceUID,
        studyDate: study.studyDate,
        studyDescription: study.studyDescription,
        accessionNumber: study.accessionNumber
      }
    case 'patientModule':
      return {
        patientName: study.patientName,
        patientId: study.patientId,
        patientBirthDate: study.patientBirthDate,
        patientSex: study.patientSex
      }
    case 'generalImageModule':
      return {
        sopInstanceUID: inst.sopInstanceUID,
        instanceNumber: inst.instanceNumber
      }
    case 'sopCommonModule':
      return {
        sopClassUID: inst.sopClassUID,
        sopInstanceUID: inst.sopInstanceUID
      }
    case 'voiLutModule':
      if (inst.windowCenter === undefined || inst.windowWidth === undefined) return undefined
      return {
        windowCenter: [inst.windowCenter],
        windowWidth: [inst.windowWidth]
      }
    case 'modalityLutModule':
      return {
        rescaleIntercept: inst.rescaleIntercept ?? 0,
        rescaleSlope: inst.rescaleSlope ?? 1,
        rescaleType: series.modality === 'CT' ? 'HU' : undefined
      }
    default:
      return undefined
  }
}
