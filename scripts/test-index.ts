// Test puro dell'indice incrementale: record sintetici, nessun file DICOM e nessun Electron.
import assert from 'node:assert/strict'
import { addRecords, getStudies, markScanComplete, removeStudy, resetIndex } from '../src/renderer/src/dicom/index'
import { clearStudies, dimenticaSerie, lookup, metadataProvider, registerSeries } from '../src/renderer/src/dicom/metadata'
import { immaginiMpr, organize } from '../src/renderer/src/dicom/organize'
import { titoloPaziente } from '../src/renderer/src/ui/format'
import type { RawDocument, RawInstance, SeriesInfo, StudyInfo } from '../src/renderer/src/types'

type Caso = [nome: string, fn: () => void]

const casi: Caso[] = []
function test(nome: string, fn: () => void): void {
  casi.push([nome, fn])
}

const IOP_ASSIALE = [1, 0, 0, 0, 1, 0]

interface SerieSintetica {
  studyUID: string
  studyDate: string
  studyDescription: string
  patientName: string
  patientId: string
  seriesUID: string
  seriesNumber: number
  seriesDescription: string
  modality: string
  count: number
  step: number
  pixelSpacing: number[]
  numberOfFrames?: number
}

function creaSerie(config: SerieSintetica): RawInstance[] {
  const records: RawInstance[] = []
  for (let i = 0; i < config.count; i++) {
    records.push({
      filePath: `/dati/${config.seriesUID}/${String(i + 1).padStart(4, '0')}.dcm`,
      sopClassUID: '1.2.840.10008.5.1.4.1.1.2',
      sopInstanceUID: `${config.seriesUID}.sop.${i + 1}`,
      studyInstanceUID: config.studyUID,
      seriesInstanceUID: config.seriesUID,
      studyDate: config.studyDate,
      studyDescription: config.studyDescription,
      accessionNumber: `ACC-${config.studyUID}`,
      patientName: config.patientName,
      patientId: config.patientId,
      patientBirthDate: '19700101',
      patientSex: 'O',
      seriesDescription: config.seriesDescription,
      seriesNumber: config.seriesNumber,
      instanceNumber: i + 1,
      modality: config.modality,
      rows: 64,
      columns: 64,
      numberOfFrames: config.numberOfFrames,
      imagePositionPatient: [0, 0, i * config.step],
      imageOrientationPatient: [...IOP_ASSIALE],
      pixelSpacing: [...config.pixelSpacing],
      sliceThickness: config.step,
      spacingBetweenSlices: config.step,
      frameOfReferenceUID: `for-${config.studyUID}`,
      samplesPerPixel: 1,
      photometricInterpretation: 'MONOCHROME2',
      bitsAllocated: 16,
      bitsStored: 12,
      highBit: 11,
      pixelRepresentation: 0,
      windowCenter: 40,
      windowWidth: 400,
      rescaleIntercept: -1024,
      rescaleSlope: 1
    })
  }
  return records
}

const volumeRegolare = creaSerie({
  studyUID: 'study-new',
  studyDate: '20260824',
  studyDescription: 'Studio recente',
  patientName: 'ROSSI^MARIO',
  patientId: 'P-1',
  seriesUID: 'series-volume',
  seriesNumber: 20,
  seriesDescription: 'TC sottile',
  modality: 'CT',
  count: 20,
  step: 1,
  pixelSpacing: [0.7, 0.7]
})

const localizer = creaSerie({
  studyUID: 'study-new',
  studyDate: '20260824',
  studyDescription: 'Studio recente',
  patientName: 'ROSSI^MARIO',
  patientId: 'P-1',
  seriesUID: 'series-localizer',
  seriesNumber: 2,
  seriesDescription: 'Localizer',
  modality: 'CT',
  count: 3,
  step: 8,
  pixelSpacing: [0.8, 0.8]
})

const stratoSpesso = creaSerie({
  studyUID: 'study-old',
  studyDate: '20250115',
  studyDescription: 'Studio precedente',
  patientName: 'VERDI^ANNA',
  patientId: 'P-2',
  seriesUID: 'series-thick',
  seriesNumber: 4,
  seriesDescription: 'RM strato spesso',
  modality: 'MR',
  count: 14,
  step: 5,
  pixelSpacing: [0.6, 0.6]
})

const multiframe = creaSerie({
  studyUID: 'study-old',
  studyDate: '20250115',
  studyDescription: 'Studio precedente',
  patientName: 'VERDI^ANNA',
  patientId: 'P-2',
  seriesUID: 'series-multiframe',
  seriesNumber: 1,
  seriesDescription: 'Acquisizione multiframe',
  modality: 'US',
  count: 1,
  step: 1,
  pixelSpacing: [1, 1],
  numberOfFrames: 5
})

// Sotto il minimo di slice (8) anche a passo regolare: un localizer
// monoplanare "lungo", che il solo rapporto passo/pixel non basterebbe a escludere.
const serieCorta = creaSerie({
  studyUID: 'study-old',
  studyDate: '20250115',
  studyDescription: 'Studio precedente',
  patientName: 'VERDI^ANNA',
  patientId: 'P-2',
  seriesUID: 'series-short',
  seriesNumber: 5,
  seriesDescription: 'Sagittale corta',
  modality: 'MR',
  count: 7,
  step: 4,
  pixelSpacing: [0.6, 0.6]
})

// 8-11 slice a passo isotropo: si ricostruisce, ma con estensione minima lungo la normale
// (qualità grezza per conteggio, non per anisotropia).
const serieBreve = creaSerie({
  studyUID: 'study-old',
  studyDate: '20250115',
  studyDescription: 'Studio precedente',
  patientName: 'VERDI^ANNA',
  patientId: 'P-2',
  seriesUID: 'series-brief',
  seriesNumber: 6,
  seriesDescription: 'Volume breve',
  modality: 'CT',
  count: 10,
  step: 1,
  pixelSpacing: [0.7, 0.7]
})

// Oltre il tetto di 25:1 (12 mm su 0.4 mm = 30): fra un piano e l'altro ci sarebbe solo
// interpolazione, quindi rifiuto anche con 14 slice regolari.
const serieEstrema = creaSerie({
  studyUID: 'study-old',
  studyDate: '20250115',
  studyDescription: 'Studio precedente',
  patientName: 'VERDI^ANNA',
  patientId: 'P-2',
  seriesUID: 'series-extreme',
  seriesNumber: 7,
  seriesDescription: 'Strato estremo',
  modality: 'CT',
  count: 14,
  step: 12,
  pixelSpacing: [0.4, 0.4]
})

// Pila obliqua: stesso orientamento e passo regolare lungo la normale, ma ogni slice scorre
// di 0.5 mm in x (pixel 0.4 mm): il volume di Cornerstone non la rappresenta.
const serieObliqua = creaSerie({
  studyUID: 'study-old',
  studyDate: '20250115',
  studyDescription: 'Studio precedente',
  patientName: 'VERDI^ANNA',
  patientId: 'P-2',
  seriesUID: 'series-shear',
  seriesNumber: 8,
  seriesDescription: 'Pila obliqua',
  modality: 'CT',
  count: 20,
  step: 1,
  pixelSpacing: [0.4, 0.4]
}).map((rec, i) => ({ ...rec, imagePositionPatient: [i * 0.5, 0, i] }))

const records = [...stratoSpesso, ...volumeRegolare, ...multiframe, ...localizer]

function ventiLotti<T>(values: T[]): T[][] {
  const batches: T[][] = []
  for (let i = 0; i < 20; i++) {
    const start = Math.floor((i * values.length) / 20)
    const end = Math.floor(((i + 1) * values.length) / 20)
    batches.push(values.slice(start, end))
  }
  return batches
}

/** Mescolamento deterministico: rende il test ripetibile e distribuisce ogni serie tra i lotti. */
function mescola<T>(values: T[]): T[] {
  const result = [...values]
  let seed = 0x5eed1234
  for (let i = result.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = seed % (i + 1)
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

// sourceScanId non esiste nell'oracolo puro: è l'unica proprietà intenzionalmente aggiunta
// dall'indice. Tutto il resto, comprese istanze complete e `complete`, viene confrontato.
function senzaSourceScanId(studies: StudyInfo[]): unknown {
  return studies.map((study) => ({
    ...study,
    series: study.series.map((series) => {
      const { sourceScanId: _sourceScanId, ...oracleComparable } = series
      return oracleComparable
    })
  }))
}

function verificaEquivalenza(input: RawInstance[], batches: RawInstance[][], nomeScan: string): void {
  resetIndex()
  for (const batch of batches) addRecords(batch, nomeScan)
  const completate = markScanComplete(nomeScan)
  assert.equal(completate.length, 4, 'tutte le quattro serie devono diventare complete')
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(input, nomeScan))
}

test('equivalenza con organize: tutti i record in un lotto', () => {
  verificaEquivalenza(records, [records], 'scan-all')
})

test('equivalenza con organize: venti lotti', () => {
  verificaEquivalenza(records, ventiLotti(records), 'scan-20')
})

test('equivalenza con organize: venti lotti in ordine mescolato', () => {
  const mixed = mescola(records)
  verificaEquivalenza(mixed, ventiLotti(mixed), 'scan-mixed')
})

test('equivalenza dei fallback: UID, etichette e ordinamento per InstanceNumber', () => {
  const senzaGeometria: RawInstance[] = [3, 1, 2].map((instanceNumber) => ({
    filePath: `/dati/senza-uid/${instanceNumber}.dcm`,
    sopInstanceUID: `sop-senza-uid-${instanceNumber}`,
    instanceNumber
  }))
  resetIndex()
  addRecords(senzaGeometria.slice(0, 1), 'scan-fallback')
  addRecords(senzaGeometria.slice(1), 'scan-fallback')
  markScanComplete('scan-fallback')

  assert.deepEqual(senzaSourceScanId(getStudies()), organize(senzaGeometria, 'scan-fallback'))
  assert.deepEqual(
    getStudies()[0].series[0].instances.map((instance) => instance.instanceNumber),
    [1, 2, 3]
  )
})

test('identità stabile e imageIds sostituito senza mutare il vecchio array', () => {
  resetIndex()
  const firstChanges = addRecords([volumeRegolare[8], localizer[0]], 'scan-identity')
  const study = firstChanges.newStudies[0]
  const series = firstChanges.newSeries.find((item) => item.seriesInstanceUID === 'series-volume') as SeriesInfo
  const untouched = firstChanges.newSeries.find(
    (item) => item.seriesInstanceUID === 'series-localizer'
  ) as SeriesInfo
  const oldImageIds = series.imageIds
  const oldSnapshot = [...oldImageIds]
  const untouchedImageIds = untouched.imageIds

  addRecords([volumeRegolare[2], volumeRegolare[15]], 'scan-identity')
  const sameStudy = getStudies().find((item) => item.studyInstanceUID === 'study-new')
  const sameSeries = sameStudy?.series.find((item) => item.seriesInstanceUID === 'series-volume')
  assert.strictEqual(sameStudy, study, 'lo studio non deve essere sostituito')
  assert.strictEqual(sameSeries, series, 'la serie non deve essere sostituita')
  assert.notStrictEqual(series.imageIds, oldImageIds, 'la pila deve essere un array nuovo')
  assert.deepEqual(oldImageIds, oldSnapshot, 'l’array consegnato in precedenza non deve cambiare')
  assert.strictEqual(
    untouched.imageIds,
    untouchedImageIds,
    'una serie non toccata dal lotto non deve essere ricalcolata'
  )
})

test('MPR sospeso fino a markScanComplete e poi valutato davvero', () => {
  resetIndex()
  addRecords(volumeRegolare, 'scan-mpr')
  const series = getStudies()[0].series[0]
  assert.equal(series.complete, false)
  assert.equal(series.isVolumetric, false)
  assert.match(series.mprNote ?? '', /scansione in corso/i)

  assert.deepEqual(markScanComplete('scan-mpr'), [series])
  assert.equal(series.complete, true)
  assert.equal(series.isVolumetric, true)
  assert.equal(series.mprQuality, 'standard')
  assert.equal(series.mprNote, organize(volumeRegolare, 'scan-mpr')[0].series[0].mprNote)
})

test('deduplica SOPInstanceUID globale anche tra scansioni diverse', () => {
  resetIndex()
  addRecords(records, 'scan-originale')
  const beforeStudies = getStudies().length
  const beforeSeries = getStudies().reduce((sum, study) => sum + study.series.length, 0)
  const beforeInstances = getStudies().reduce(
    (sum, study) => sum + study.series.reduce((inner, series) => inner + series.instances.length, 0),
    0
  )

  // La prima sorgente si conclude: da qui in poi le sue serie sono complete e l'MPR è valutato.
  markScanComplete('scan-originale')
  const volumetrica = getStudies()
    .flatMap((study) => study.series)
    .find((series) => series.isVolumetric) as SeriesInfo
  assert.ok(volumetrica, 'serve una serie volumetrica per il controllo sull\'MPR')

  // Riapertura della stessa cartella: nessuna istanza nuova, ma la serie deve tornare parziale
  // finché la nuova sorgente non ha finito. Altrimenti, mentre lo scanner macina i duplicati
  // iniziali di una radice riaperta, si potrebbe entrare in MPR su un volume che sta per
  // cambiare.
  const duplicateChanges = addRecords(records, 'scan-duplicata')
  assert.deepEqual(duplicateChanges.newStudies, [])
  assert.deepEqual(duplicateChanges.newSeries, [])
  assert.ok(
    duplicateChanges.touchedSeries.includes(volumetrica),
    'la serie già nota deve risultare toccata dalla nuova sorgente'
  )
  assert.equal(volumetrica.complete, false, 'una sorgente in corso rende la serie parziale')
  assert.equal(volumetrica.isVolumetric, false, 'MPR sospeso finché la nuova sorgente non finisce')

  markScanComplete('scan-duplicata')
  assert.equal(volumetrica.complete, true)
  assert.equal(volumetrica.isVolumetric, true, 'a sorgente conclusa l\'MPR torna disponibile')

  assert.equal(getStudies().length, beforeStudies)
  assert.equal(getStudies().reduce((sum, study) => sum + study.series.length, 0), beforeSeries)
  assert.equal(
    getStudies().reduce(
      (sum, study) => sum + study.series.reduce((inner, series) => inner + series.instances.length, 0),
      0
    ),
    beforeInstances
  )
})

// Lo stesso percorso relativo in due aperture diverse (due CD con nomi di file generici nello stesso lettore)
// non deve mai dare lo stesso imageId, e un'istanza già vista conserva quello della prima apertura.
test('imageId legato all\'apertura: stesso percorso in due scansioni, duplicato che conserva la chiave', () => {
  resetIndex()
  const discoA = senzaUID('/Volumes/CD/DICOM', 'PAZIENTE^A', 'P-A', 2).map((r, i) => ({
    ...r,
    filePath: `/Volumes/CD/DICOM/I${i + 1}`,
    sopInstanceUID: `sop-A-${i + 1}`
  }))
  const discoB = discoA.map((r, i) => ({ ...r, patientId: 'P-B', patientName: 'PAZIENTE^B', sopInstanceUID: `sop-B-${i + 1}` }))
  addRecords(discoA, 'scan-disco-a')
  addRecords(discoB, 'scan-disco-b')
  const ids = getStudies().flatMap((s) => s.series.flatMap((serie) => serie.imageIds))
  assert.equal(ids.length, 4)
  assert.equal(new Set(ids).size, 4, 'stesso percorso, aperture diverse: imageId diversi')
  assert.ok(ids.some((id) => id.startsWith('wadouri:dicomfs://scan-disco-a/')))
  assert.ok(ids.some((id) => id.startsWith('wadouri:dicomfs://scan-disco-b/')))

  // Riapertura dello stesso disco A: nessuna istanza nuova, gli imageId restano quelli di prima.
  addRecords(discoA, 'scan-disco-a-riaperto')
  const dopo = getStudies().flatMap((s) => s.series.flatMap((serie) => serie.imageIds))
  assert.deepEqual([...dopo].sort(), [...ids].sort(), 'il duplicato conserva la chiave della prima apertura')
  assert.ok(!dopo.some((id) => id.includes('scan-disco-a-riaperto')))
})

test('registrazione metadata mirata alle sole nuove istanze', () => {
  resetIndex()
  clearStudies()
  addRecords(volumeRegolare.slice(0, 2), 'scan-metadata')
  const study = getStudies()[0]
  const series = study.series[0]
  const firstOnly = series.instances.slice(0, 1)
  registerSeries(study, series, firstOnly)

  assert.strictEqual(lookup(firstOnly[0].imageId)?.series, series)
  assert.equal(lookup(series.instances[1].imageId), undefined)
  clearStudies()
})

test('dimenticaSerie: toglie dal provider le sole voci indicate, gli altri studi restano risolvibili', () => {
  resetIndex()
  clearStudies()
  addRecords([...volumeRegolare, ...stratoSpesso], 'scan-dimentica')
  const nuovo = getStudies().find((s) => s.studyInstanceUID === 'study-new') as StudyInfo
  const vecchio = getStudies().find((s) => s.studyInstanceUID === 'study-old') as StudyInfo
  for (const s of [nuovo, vecchio]) for (const serie of s.series) registerSeries(s, serie)
  const serieNuovo = nuovo.series[0]
  const idNuovo = serieNuovo.imageIds[0]
  const idVecchio = vecchio.series[0].imageIds[0]
  assert.ok(lookup(idNuovo) && lookup(idVecchio))
  assert.equal((metadataProvider('generalSeriesModule', idNuovo) as { seriesInstanceUID: string }).seriesInstanceUID, 'series-volume')

  const tolte = dimenticaSerie([...serieNuovo.imageIds, 'wadouri:dicomfs://mai-visto/x'])
  assert.equal(tolte, serieNuovo.imageIds.length, 'conta le sole voci davvero presenti')
  for (const id of serieNuovo.imageIds) assert.equal(lookup(id), undefined, 'voce tolta')
  assert.equal(metadataProvider('generalSeriesModule', idNuovo), undefined, 'il provider non risponde più per l\'immagine tolta')
  assert.ok(lookup(idVecchio), 'l\'altro studio resta registrato')
  assert.equal((metadataProvider('generalSeriesModule', idVecchio) as { seriesInstanceUID: string }).seriesInstanceUID, 'series-thick')
  assert.equal(
    vecchio.series.reduce((n, serie) => n + serie.imageIds.filter((id) => lookup(id)).length, 0),
    vecchio.series.reduce((n, serie) => n + serie.imageIds.length, 0),
    'ogni immagine dell\'altro studio è ancora registrata'
  )
  assert.equal(dimenticaSerie(serieNuovo.imageIds), 0, 'ripetuta non toglie niente')
  clearStudies()
})

/** Una serie in cui il disco porta solo le immagini `presenti` (numerate da 1) di una TC da 1 mm. */
function serieConBuchi(uid: string, presenti: number[]): SeriesInfo {
  resetIndex()
  const intera = creaSerie({
    studyUID: 'study-buchi', studyDate: '20261120', studyDescription: 'Studio con buchi', patientName: 'PROVA^BUCHI', patientId: 'P-B',
    seriesUID: uid, seriesNumber: 1, seriesDescription: 'TC con buchi', modality: 'CT',
    count: Math.max(...presenti), step: 1, pixelSpacing: [0.7, 0.7]
  })
  addRecords(presenti.map((n) => intera[n - 1]), 'scan-buchi')
  markScanComplete('scan-buchi')
  return getStudies()[0].series[0]
}
const da = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i)

test('passo irregolare: il tratto continuo che copre la serie si ricostruisce, e le escluse si dichiarano', () => {
  // La forma di una serie di una TC reale: un tratto lungo e tre immagini staccate in coda.
  const coda = serieConBuchi('coda', [...da(1, 40), 44, 60, 90])
  assert.equal(coda.isVolumetric, true)
  assert.deepEqual(coda.mprTratto, { inizio: 0, quante: 40 })
  assert.equal(immaginiMpr(coda).length, 40)
  assert.deepEqual(immaginiMpr(coda), coda.imageIds.slice(0, 40))
  assert.match(coda.mprNote ?? '', /40 immagini su 43/)
  assert.equal(coda.imageIds.length, 43, 'la pila resta intera: si restringe solo l\'MPR')
  // Il tratto può stare in mezzo.
  const mezzo = serieConBuchi('mezzo', [1, 10, ...da(20, 50), 70])
  assert.deepEqual(mezzo.mprTratto, { inizio: 2, quante: 31 })
  assert.deepEqual(immaginiMpr(mezzo), mezzo.imageIds.slice(2, 33))
})

test('passo irregolare: senza un tratto di almeno 12 immagini e metà della serie si rifiuta, dicendo che ne mancano', () => {
  // Strati sparsi, con dentro un tratto regolare di 12 su 40: un pezzo scelto dal caso, non la serie.
  const sparse = serieConBuchi('sparse', [...da(1, 12), ...Array.from({ length: 28 }, (_, i) => 15 + i * 3 + (i % 2))])
  assert.equal(sparse.isVolumetric, false)
  assert.equal(sparse.mprTratto, undefined)
  assert.match(sparse.mprNote ?? '', /mancano immagini/)
  assert.match(sparse.mprNote ?? '', /40 presenti, numerate da 1 a 97/)
  // Un tratto che è metà serie ma di sole 10 immagini.
  assert.equal(serieConBuchi('corta', [...da(1, 10), 15, 22, 40]).isVolumetric, false)
})

test('passo irregolare a numerazione continua: si rifiuta senza dire che mancano immagini', () => {
  resetIndex()
  const r = creaSerie({
    studyUID: 'study-buchi', studyDate: '20261120', studyDescription: 'x', patientName: 'PROVA^BUCHI', patientId: 'P-B',
    seriesUID: 'continua', seriesNumber: 1, seriesDescription: 'x', modality: 'CT', count: 20, step: 1, pixelSpacing: [0.7, 0.7]
  })
  r.forEach((x, i) => (x.imagePositionPatient = [0, 0, i * 2 + (i % 2) * 0.7]))
  addRecords(r, 'scan-continua')
  markScanComplete('scan-continua')
  const s = getStudies()[0].series[0]
  assert.equal(s.isVolumetric, false)
  assert.doesNotMatch(s.mprNote ?? '', /mancano/)
  assert.match(s.mprNote ?? '', /distanti fra loro da 1\.3 a 2\.7 mm/)
})

test('passo irregolare: un tratto irregolare al suo interno non si ricostruisce', () => {
  // Contro la mediana della serie intera (1,00) le 22 immagini sembrano un tratto solo; contro la
  // propria (0,92) non lo sono. Il volume non deve contenere immagini che il giudizio ha escluso.
  resetIndex()
  const misti = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 || i === 19 ? 0.92 : 1))
  const gaps = [...misti.slice(0, 4), 1.08, ...misti.slice(4), ...Array.from({ length: 18 }, () => 5)]
  const r = creaSerie({
    studyUID: 'study-buchi', studyDate: '20261120', studyDescription: 'x', patientName: 'PROVA^BUCHI', patientId: 'P-B',
    seriesUID: 'annidato', seriesNumber: 1, seriesDescription: 'x', modality: 'CT', count: 40, step: 1, pixelSpacing: [0.7, 0.7]
  })
  let z = 0
  r.forEach((x, i) => {
    if (i > 0) z += gaps[i - 1]
    x.imagePositionPatient = [0, 0, z]
  })
  addRecords(r, 'scan-annidato')
  markScanComplete('scan-annidato')
  const s = getStudies()[0].series[0]
  assert.equal(s.isVolumetric, false)
  assert.equal(s.mprTratto, undefined)
  assert.match(s.mprNote ?? '', /distanza irregolare/)
})

test('serie regolare: nessun tratto, l\'MPR usa tutte le immagini', () => {
  const s = serieConBuchi('intera', da(1, 30))
  assert.equal(s.isVolumetric, true)
  assert.equal(s.mprTratto, undefined)
  assert.deepEqual(immaginiMpr(s), s.imageIds)
})

test('localizer, serie corta e multiframe esclusi dall’MPR; lo strato spesso è MPR grezzo', () => {
  resetIndex()
  addRecords([...records, ...serieCorta, ...serieBreve, ...serieEstrema, ...serieObliqua], 'scan-classification')
  markScanComplete('scan-classification')
  const byUID = new Map<string, SeriesInfo>()
  for (const study of getStudies()) {
    for (const series of study.series) byUID.set(series.seriesInstanceUID, series)
  }

  assert.equal(byUID.get('series-volume')?.isVolumetric, true)
  assert.equal(byUID.get('series-volume')?.mprQuality, 'standard')
  assert.equal(byUID.get('series-localizer')?.isVolumetric, false)
  assert.equal(byUID.get('series-localizer')?.mprQuality, undefined)
  // 14 slice a 5 mm su pixel da 0.6 mm (8.3:1): con la politica precedente era rifiutata, ora si
  // ricostruisce con l'avviso di bassa risoluzione.
  assert.equal(byUID.get('series-thick')?.isVolumetric, true)
  assert.equal(byUID.get('series-thick')?.mprQuality, 'coarse')
  assert.match(byUID.get('series-thick')?.mprNote ?? '', /bassa risoluzione/)
  assert.equal(byUID.get('series-short')?.isVolumetric, false)
  assert.match(byUID.get('series-short')?.mprNote ?? '', /sotto il minimo/)
  assert.equal(byUID.get('series-brief')?.isVolumetric, true)
  assert.equal(byUID.get('series-brief')?.mprQuality, 'coarse')
  assert.match(byUID.get('series-brief')?.mprNote ?? '', /poche slice/)
  assert.equal(byUID.get('series-extreme')?.isVolumetric, false)
  assert.match(byUID.get('series-extreme')?.mprNote ?? '', /oltre 25:1/)
  assert.equal(byUID.get('series-shear')?.isVolumetric, false)
  assert.match(byUID.get('series-shear')?.mprNote ?? '', /scorrono nel piano/)
  assert.equal(byUID.get('series-multiframe')?.isVolumetric, false)
  assert.equal(byUID.get('series-multiframe')?.instances.length, 5)
  assert.deepEqual(
    byUID.get('series-multiframe')?.imageIds.map((imageId) => new URL(imageId).searchParams.get('frame')),
    ['1', '2', '3', '4', '5']
  )
})

// Record privi di StudyInstanceUID e SeriesInstanceUID.
function senzaUID(cartella: string, patientName: string, patientId: string, count: number): RawInstance[] {
  const records: RawInstance[] = []
  for (let i = 0; i < count; i++) {
    records.push({
      filePath: `${cartella}/IM${String(i + 1).padStart(4, '0')}`,
      sopInstanceUID: `${cartella}.sop.${i + 1}`,
      studyDate: '20260901',
      patientName,
      patientId,
      seriesNumber: 1,
      instanceNumber: i + 1,
      modality: 'CT',
      rows: 64,
      columns: 64
    })
  }
  return records
}

test('record senza StudyInstanceUID: pazienti in cartelle diverse restano studi diversi', () => {
  const primo = senzaUID('/cd/PAZ1/DICOM', 'ROSSI^MARIO', 'P-1', 3)
  const secondo = senzaUID('/cd/PAZ2/DICOM', 'VERDI^ANNA', 'P-2', 3)
  const tutti = [...primo, ...secondo]

  resetIndex()
  addRecords(tutti.slice(0, 2), 'scan-senza-uid')
  addRecords(tutti.slice(2), 'scan-senza-uid')
  markScanComplete('scan-senza-uid')

  const studi = getStudies()
  assert.equal(studi.length, 2, 'due pazienti senza UID non devono fondersi in un solo studio')
  assert.deepEqual(
    [...studi.map((studio) => studio.patientId)].sort(),
    ['P-1', 'P-2'],
    'ogni studio deve conservare la propria anagrafica'
  )
  for (const studio of studi) {
    assert.equal(studio.uidMissing, true, 'lo studio nasce da una chiave sintetica')
    assert.match(studio.studyDescription, / \(UID mancante\)$/)
  }
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(tutti, 'scan-senza-uid'))
})

test('record senza StudyInstanceUID: stesso paziente nella stessa cartella resta un solo studio', () => {
  const soli = senzaUID('/cd/PAZ1/DICOM', 'ROSSI^MARIO', 'P-1', 4)
  resetIndex()
  addRecords(soli, 'scan-senza-uid-unico')
  markScanComplete('scan-senza-uid-unico')

  assert.equal(getStudies().length, 1)
  assert.equal(getStudies()[0].series.length, 1)
  assert.equal(getStudies()[0].series[0].instances.length, 4)
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(soli, 'scan-senza-uid-unico'))
})

// ---- Referti PDF incapsulati ----

/** Un referto PDF dello studio `studyUID`, con i campi che l'indice legge. */
function referto(studyUID: string | undefined, indice: number, extra: Partial<RawDocument> = {}): RawDocument {
  return {
    filePath: `/dati/referti/RF${String(indice).padStart(4, '0')}`,
    sopClassUID: '1.2.840.10008.5.1.4.1.1.104.1',
    sopInstanceUID: `doc.sop.${indice}`,
    studyInstanceUID: studyUID,
    seriesInstanceUID: 'doc.series',
    studyDate: studyUID === 'study-old' ? '20250115' : '20260824',
    studyDescription: studyUID === 'study-old' ? 'Studio precedente' : 'Studio recente',
    patientName: studyUID === 'study-old' ? 'VERDI^ANNA' : 'ROSSI^MARIO',
    patientId: studyUID === 'study-old' ? 'P-2' : 'P-1',
    patientBirthDate: '19700101',
    patientSex: 'O',
    documentTitle: `Referto ${indice}`,
    contentDate: `2026090${indice}`,
    ...extra
  }
}

const refertoNuovo1 = referto('study-new', 1)
const refertoNuovo2 = referto('study-new', 2)
const refertoVecchio = referto('study-old', 3, { fromHeader: false })
// Uno studio che esiste **solo** come referto: nessuna immagine, nessuna serie.
const refertoSolo = referto('study-solo', 4, {
  studyDate: '20240101',
  studyDescription: 'Solo referto',
  patientName: 'BIANCHI^LUCA',
  patientId: 'P-3'
})
const tuttiIReferti = [refertoNuovo1, refertoNuovo2, refertoVecchio, refertoSolo]

function verificaEquivalenzaDocumenti(
  input: RawInstance[],
  batches: Array<{ records: RawInstance[]; documenti: RawDocument[] }>,
  nomeScan: string
): void {
  resetIndex()
  for (const b of batches) addRecords(b.records, nomeScan, b.documenti)
  markScanComplete(nomeScan)
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(input, nomeScan, tuttiIReferti))
}

test('referti: equivalenza con organize, referti dopo le immagini di tutti', () => {
  verificaEquivalenzaDocumenti(
    records,
    [
      { records, documenti: [] },
      { records: [], documenti: tuttiIReferti }
    ],
    'scan-doc-dopo'
  )
  const nuovo = getStudies().find((s) => s.studyInstanceUID === 'study-new') as StudyInfo
  assert.deepEqual(nuovo.documenti.map((d) => d.sopInstanceUID), ['doc.sop.1', 'doc.sop.2'])
  assert.ok(nuovo.documenti.every((d) => d.chiave === 'scan-doc-dopo'), 'la chiave è quella della scansione')
})

test('referti: equivalenza con organize, referti prima delle immagini del loro studio', () => {
  verificaEquivalenzaDocumenti(
    records,
    [
      { records: [], documenti: tuttiIReferti },
      { records, documenti: [] }
    ],
    'scan-doc-prima'
  )
  const nuovo = getStudies().find((s) => s.studyInstanceUID === 'study-new') as StudyInfo
  assert.equal(nuovo.series.length, 2, 'le immagini arrivate dopo trovano lo studio già creato dal referto')
  assert.equal(nuovo.documenti.length, 2)
})

test('referti: equivalenza con organize, venti lotti mescolati con i referti sparsi fra i lotti', () => {
  const mixed = mescola(records)
  const lotti = ventiLotti(mixed).map((r, i) => ({
    records: r,
    // ogni quinto lotto porta un referto, in ordine inverso di arrivo
    documenti: i % 5 === 0 ? [tuttiIReferti[3 - i / 5]] : []
  }))
  verificaEquivalenzaDocumenti(mixed, lotti, 'scan-doc-sparsi')
})

test('referti: uno studio che esiste solo come referto compare, senza serie', () => {
  resetIndex()
  const { newStudies, newSeries, touchedSeries } = addRecords([], 'scan-solo', [refertoSolo])
  assert.equal(newStudies.length, 1)
  assert.equal(newStudies[0].studyInstanceUID, 'study-solo')
  assert.equal(newStudies[0].series.length, 0)
  assert.equal(newStudies[0].documenti.length, 1)
  assert.equal(newStudies[0].patientName, 'BIANCHI LUCA')
  assert.equal(newStudies[0].studyDescription, 'Solo referto')
  assert.deepEqual(newSeries, [])
  assert.deepEqual(touchedSeries, [])
  assert.equal(getStudies()[0], newStudies[0])
})

test('referti: duplicato per SOPInstanceUID, la prima apertura vince; lo studio non si rifà', () => {
  resetIndex()
  addRecords(records, 'scan-a', [refertoNuovo1])
  const studio = getStudies().find((s) => s.studyInstanceUID === 'study-new') as StudyInfo
  const primo = studio.documenti[0]
  const riaperto = addRecords([], 'scan-b', [{ ...refertoNuovo1, documentTitle: 'cambiato' }])
  assert.deepEqual(riaperto.newStudies, [])
  assert.equal(studio.documenti.length, 1, 'stesso SOPInstanceUID: un solo referto')
  assert.equal(studio.documenti[0], primo, 'e lo stesso oggetto')
  assert.equal(studio.documenti[0].chiave, 'scan-a', 'con la chiave della prima apertura')
  assert.equal(studio.documenti[0].documentTitle, 'Referto 1')
  // lo stesso nello stesso lotto
  resetIndex()
  addRecords(records, 'scan-c', [refertoNuovo1, refertoNuovo1])
  assert.equal(getStudies().find((s) => s.studyInstanceUID === 'study-new')?.documenti.length, 1)
})

test('referti senza SOPInstanceUID: lo stesso percorso riaperto non si raddoppia, percorsi diversi sì', () => {
  const senzaUid = (i: number): RawDocument => referto('study-new', i, { sopInstanceUID: undefined })
  resetIndex()
  addRecords(records, 'scan-a', [senzaUid(1)])
  addRecords([], 'scan-b', [senzaUid(1)])
  const studio = getStudies().find((s) => s.studyInstanceUID === 'study-new') as StudyInfo
  assert.equal(studio.documenti.length, 1, 'stesso percorso: duplicato')
  addRecords([], 'scan-b', [senzaUid(2)])
  assert.equal(studio.documenti.length, 2, 'un altro percorso è un altro referto')
})

test('referti in uno studio senza StudyInstanceUID: stessa chiave di ripiego delle immagini', () => {
  const immagini = senzaUID('/cd/PAZ1/DICOM', 'ROSSI^MARIO', 'P-1', 3)
  const stessoStudio = referto(undefined, 5, {
    filePath: '/cd/PAZ1/DICOM/RF0001',
    patientName: 'ROSSI^MARIO',
    patientId: 'P-1',
    studyDate: '20260901',
    sopInstanceUID: 'doc.sop.senza-uid',
    // come le immagini di `senzaUID`: l'oracolo non completa i campi mancanti (l'indice sì, vedi sotto)
    patientBirthDate: undefined,
    patientSex: undefined,
    studyDescription: undefined
  })
  const altraCartella = referto(undefined, 6, {
    filePath: '/cd/PAZ2/DICOM/RF0001',
    patientName: 'VERDI^ANNA',
    patientId: 'P-2',
    studyDate: '20260901',
    sopInstanceUID: 'doc.sop.senza-uid-2',
    patientBirthDate: undefined,
    patientSex: undefined,
    studyDescription: undefined
  })
  resetIndex()
  addRecords(immagini, 'scan-senza-uid-doc', [stessoStudio, altraCartella])
  markScanComplete('scan-senza-uid-doc')
  const studi = getStudies()
  assert.equal(studi.length, 2, 'il referto di un altro paziente/cartella è un altro studio')
  const conImmagini = studi.find((s) => s.series.length === 1) as StudyInfo
  assert.equal(conImmagini.documenti.length, 1, 'il referto della stessa cartella sta con le sue immagini')
  assert.equal(conImmagini.documenti[0].sopInstanceUID, 'doc.sop.senza-uid')
  assert.equal(conImmagini.uidMissing, true)
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(immagini, 'scan-senza-uid-doc', [stessoStudio, altraCartella]))
})

test('referti: due scansioni della stessa cartella — gli studi non si duplicano e i referti restano uno', () => {
  resetIndex()
  addRecords(records, 'scan-1', [refertoNuovo1, refertoVecchio])
  markScanComplete('scan-1')
  addRecords(records, 'scan-2', [refertoNuovo1, refertoVecchio])
  markScanComplete('scan-2')
  assert.equal(getStudies().length, 2)
  assert.deepEqual(getStudies().map((s) => s.documenti.length).sort(), [1, 1])
  assert.ok(getStudies().flatMap((s) => s.documenti).every((d) => d.chiave === 'scan-1'))
})

test('referti: i dati del paziente mancanti si completano come per le immagini, un dato già mostrato non cambia', () => {
  resetIndex()
  // Il referto dal solo DICOMDIR può non avere la data di nascita; il campione di header la porta dopo.
  addRecords([], 'scan-d', [referto('study-new', 1, { patientBirthDate: undefined })])
  assert.equal(getStudies()[0].patientBirthDate, undefined)
  addRecords(records, 'scan-d')
  assert.equal(getStudies()[0].patientBirthDate, '19700101', 'la nascita arriva dalle immagini')
  assert.equal(getStudies()[0].patientName, 'ROSSI MARIO')
})

test('1.3.16, V3: il nome com\'è scritto nel file resta accanto a quello leggibile, e va nel tooltip', () => {
  resetIndex()
  addRecords(records, 'scan-v3')
  const studio = getStudies()[0]
  assert.equal(studio.patientName, 'ROSSI MARIO', 'il nome leggibile non cambia')
  assert.equal(studio.patientNameRaw, 'ROSSI^MARIO')
  assert.equal(titoloPaziente(studio), 'ROSSI^MARIO')
  // Riempimento tardivo: il referto dal solo DICOMDIR senza nome, poi le immagini col nome.
  resetIndex()
  addRecords([], 'scan-v3b', [referto('study-new', 1, { patientName: undefined })])
  assert.equal(getStudies()[0].patientNameRaw, undefined)
  addRecords(records, 'scan-v3b')
  assert.equal(getStudies()[0].patientNameRaw, 'ROSSI^MARIO', 'il grezzo arriva con il nome')
  // Un nome senza `^` né spazi doppi non ha tooltip; uno studio senza nome nemmeno.
  assert.equal(titoloPaziente({ patientName: 'ROSSI MARIO', patientNameRaw: 'ROSSI MARIO' } as StudyInfo), undefined)
  assert.equal(titoloPaziente({ patientName: 'Paziente sconosciuto' } as StudyInfo), undefined)
  // L'oracolo: `organize()` dà lo stesso campo.
  const viaOrganize = organize(records).find((st) => st.studyInstanceUID === studio.studyInstanceUID)
  assert.equal(viaOrganize?.patientNameRaw, 'ROSSI^MARIO')
})

test('referti: uno studio completato da un lotto di soli referti arriva come touchedStudies (testata da aggiornare)', () => {
  // Un lotto di soli referti non tocca serie né crea studi, e la sidebar non aveva modo di sapere che la
  // testata dello studio (nascita, età, paziente, descrizione) era cambiata. `touchedStudies` dice quali studi
  // sono stati completati.
  resetIndex()
  const immaginiSenzaNascita = records
    .filter((r) => r.studyInstanceUID === 'study-new')
    .map((r) => ({ ...r, patientBirthDate: undefined, patientSex: undefined }))
  const primo = addRecords(immaginiSenzaNascita, 'scan-img')
  assert.equal(primo.newStudies.length, 1)
  assert.equal(primo.touchedStudies.length, 0, 'lo studio nuovo è in newStudies, non anche qui')
  const studio = getStudies()[0]
  assert.equal(studio.patientBirthDate, undefined)

  const soloReferto = addRecords([], 'scan-doc', [referto('study-new', 1)])
  assert.deepEqual(soloReferto.touchedSeries, [])
  assert.deepEqual(soloReferto.newStudies, [])
  assert.deepEqual(soloReferto.touchedStudies, [studio], 'lo studio completato dal documento arriva alla sidebar')
  assert.equal(studio.patientBirthDate, '19700101')
  assert.equal(studio.patientSex, 'O')

  // Un secondo referto che non completa più nulla non rimette lo studio fra i toccati.
  const ancora = addRecords([], 'scan-doc', [referto('study-new', 2)])
  assert.deepEqual(ancora.touchedStudies, [], 'nessun campo nuovo: niente da ridisegnare')
  assert.equal(studio.documenti.length, 2)

  // Un referto di uno studio sconosciuto crea lo studio e basta.
  const nuovo = addRecords([], 'scan-doc', [refertoSolo])
  assert.equal(nuovo.newStudies.length, 1)
  assert.deepEqual(nuovo.touchedStudies, [])
})

test('PixelSpacing non valido: la serie non è volumetrica e lo dichiara', () => {
  const spacingRotto = creaSerie({
    studyUID: 'study-spacing',
    studyDate: '20260902',
    studyDescription: 'Studio con spacing rotto',
    patientName: 'BIANCHI^LUCA',
    patientId: 'P-3',
    seriesUID: 'series-spacing',
    seriesNumber: 7,
    seriesDescription: 'TC con PixelSpacing a zero',
    modality: 'CT',
    count: 20,
    step: 1,
    pixelSpacing: [0, 0.5]
  })

  resetIndex()
  addRecords(spacingRotto, 'scan-spacing')
  markScanComplete('scan-spacing')

  const series = getStudies()[0].series[0]
  assert.equal(series.isVolumetric, false, 'uno spacing a zero non può dare un MPR')
  assert.equal(series.mprNote, 'PixelSpacing non valido')
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(spacingRotto, 'scan-spacing'))
})

/**
 * Serie come la consegna il percorso DICOMDIR: il primo record è il campione letto davvero, gli
 * altri vengono dal solo indice e non hanno geometria (`fromHeader: false`).
 */
function serieDaDicomdir(uid: string, count: number, campione: Partial<RawInstance>): RawInstance[] {
  const base = creaSerie({
    studyUID: 'study-dicomdir',
    studyDate: '20260925',
    studyDescription: 'RM dal DICOMDIR',
    patientName: 'VERDI^ANNA',
    patientId: 'P-9',
    seriesUID: uid,
    seriesNumber: 5,
    seriesDescription: 'RM lombare',
    modality: 'MR',
    count,
    step: 6,
    pixelSpacing: [1.428571, 1.428571]
  })
  return base.map((rec, i) => {
    if (i === 0) return { ...rec, ...campione }
    const {
      rows: _r, columns: _c, imagePositionPatient: _p, imageOrientationPatient: _o,
      pixelSpacing: _s, sliceThickness: _t, spacingBetweenSlices: _b, frameOfReferenceUID: _f,
      ...resto
    } = rec
    return { ...resto, fromHeader: false }
  })
}

test('stima da DICOMDIR (S5c): SpacingBetweenSlices a zero non nasconde lo spessore', () => {
  // Le RM Exprivia di un disco reale: SliceThickness "6.000000" e SpacingBetweenSlices
  // "0.000000". Con `??` lo zero vinceva e la stima diceva "passo sconosciuto".
  const records = serieDaDicomdir('series-exprivia', 20, { spacingBetweenSlices: 0, sliceThickness: 6 })
  resetIndex()
  addRecords(records, 'scan-exprivia')
  markScanComplete('scan-exprivia')
  const series = getStudies()[0].series[0]
  assert.equal(series.geometry, 'sample')
  assert.equal(series.isVolumetric, true, `stima attesa positiva, nota: ${series.mprNote}`)
  assert.ok(series.mprNote?.includes('passo dichiarato 6.0 mm'), series.mprNote)
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(records, 'scan-exprivia'))
})

test('stima da DICOMDIR (S5b): un campione LOCALIZER dice "no" senza lettura', () => {
  // Il marcatore c'è: il rifiuto è sicuro. Maiuscole come le scrive il disco Exprivia.
  const localizer = serieDaDicomdir('series-localizer', 15, { imageType: ['Localizer'] })
  // Il marcatore manca: vale il ragionamento di sempre, e la stima resta positiva.
  const senzaMarcatore = serieDaDicomdir('series-senza-marcatore', 15, {
    imageType: ['ORIGINAL', 'PRIMARY', 'M', 'NORM']
  }).map((r) => ({ ...r, seriesInstanceUID: 'series-senza-marcatore', seriesNumber: 6 }))
  const records = [...localizer, ...senzaMarcatore]
  resetIndex()
  addRecords(records, 'scan-localizer')
  markScanComplete('scan-localizer')
  const [loc, altra] = getStudies()[0].series
  assert.equal(loc.isVolumetric, false)
  assert.ok(loc.mprNote?.includes('localizer'), loc.mprNote)
  assert.equal(altra.isVolumetric, true, `senza marcatore la stima non cambia: ${altra.mprNote}`)
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(records, 'scan-localizer'))
})

// ---- removeStudy: l'indice senza lo studio è quello che organize() darebbe ----

interface GruppoStudio {
  records: RawInstance[]
  documenti: RawDocument[]
}
const gruppoNew: GruppoStudio = { records: [...volumeRegolare, ...localizer], documenti: [refertoNuovo1, refertoNuovo2] }
const gruppoOld: GruppoStudio = { records: [...stratoSpesso, ...multiframe], documenti: [refertoVecchio] }

/** Il gruppo in venti lotti, i referti sparsi fra i lotti. */
function inLotti(g: GruppoStudio): GruppoStudio[] {
  const lotti = ventiLotti(g.records).map((records) => ({ records, documenti: [] as RawDocument[] }))
  g.documenti.forEach((d, i) => lotti[(i * 7) % lotti.length].documenti.push(d))
  return lotti
}

function carica(lotti: GruppoStudio[], scan: string): void {
  for (const l of lotti) addRecords(l.records, scan, l.documenti)
}

function studioDi(uid: string): StudyInfo {
  const s = getStudies().find((x) => x.studyInstanceUID === uid)
  assert.ok(s, `studio ${uid} assente`)
  return s as StudyInfo
}

const modiDiArrivo: Array<[nome: string, lotti: (g: GruppoStudio[]) => GruppoStudio[]]> = [
  ['un lotto', (gs) => [{ records: gs.flatMap((g) => g.records), documenti: gs.flatMap((g) => g.documenti) }]],
  ['venti lotti, uno studio dopo l\'altro', (gs) => gs.flatMap((g) => inLotti(g))],
  [
    'venti lotti mescolati',
    (gs) => {
      const tutti = { records: mescola(gs.flatMap((g) => g.records)), documenti: gs.flatMap((g) => g.documenti) }
      return inLotti(tutti)
    }
  ]
]

for (const [modo, aLotti] of modiDiArrivo) {
  test(`removeStudy, oracolo: A e B (${modo}), tolgo A = organize(B); riaggiungo A = organize(A+B)`, () => {
    const scan = `scan-rimuovi-${modo}`
    resetIndex()
    carica(aLotti([gruppoNew, gruppoOld]), scan)
    markScanComplete(scan)
    const A = studioDi('study-new')
    const B = studioDi('study-old')

    assert.equal(removeStudy(A), true)
    assert.equal(getStudies().length, 1)
    assert.equal(getStudies()[0], B, 'lo studio rimasto conserva la sua identità')
    assert.deepEqual(senzaSourceScanId(getStudies()), organize(gruppoOld.records, scan, gruppoOld.documenti))

    // Riapertura: A ritorna intero (il SOP di ogni istanza e referto è uscito da `seen`), B intatto.
    carica(aLotti([gruppoNew]), scan)
    markScanComplete(scan)
    assert.equal(getStudies().find((s) => s.studyInstanceUID === 'study-old'), B)
    assert.deepEqual(
      senzaSourceScanId(getStudies()),
      organize([...gruppoNew.records, ...gruppoOld.records], scan, [...gruppoNew.documenti, ...gruppoOld.documenti])
    )
  })
}

test('removeStudy: il SOP di ogni istanza E di ogni referto esce da seen, ciascuno per conto suo', () => {
  resetIndex()
  carica([{ records: [...gruppoNew.records, ...gruppoOld.records], documenti: [...gruppoNew.documenti, ...gruppoOld.documenti] }], 'scan-seen')
  markScanComplete('scan-seen')
  removeStudy(studioDi('study-new'))

  // Prima le sole immagini: tutte nuove, nessuna scartata come duplicato.
  const immagini = addRecords(gruppoNew.records, 'scan-seen-2')
  assert.equal(immagini.newStudies.length, 1, 'lo studio rinasce dalle immagini')
  assert.equal(immagini.newSeries.length, 2, 'le due serie rinascono: nessuna istanza scartata come duplicata')
  assert.equal(
    studioDi('study-new').series.reduce((n, s) => n + s.instances.length, 0),
    gruppoNew.records.length
  )
  // Poi i soli referti: non scartati come duplicati.
  addRecords([], 'scan-seen-2', gruppoNew.documenti)
  assert.equal(studioDi('study-new').documenti.length, 2, 'i referti dello studio rinascono')
})

test('removeStudy durante una scansione: le serie tolte non si completano e non restano in sospeso', () => {
  resetIndex()
  addRecords([...gruppoNew.records, ...gruppoOld.records], 'scan-pendente', [...gruppoNew.documenti, ...gruppoOld.documenti])
  assert.equal(removeStudy(studioDi('study-new')), true)
  const completate = markScanComplete('scan-pendente')
  assert.deepEqual(
    completate.map((s) => s.seriesInstanceUID).sort(),
    ['series-multiframe', 'series-thick'],
    'solo le serie dello studio rimasto'
  )
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(gruppoOld.records, 'scan-pendente', gruppoOld.documenti))
})

test('removeStudy: va per oggetto, non per chiave (una riapertura dà un oggetto nuovo)', () => {
  resetIndex()
  addRecords(gruppoNew.records, 'scan-oggetto')
  markScanComplete('scan-oggetto')
  const vecchio = studioDi('study-new')
  assert.equal(removeStudy(vecchio), true)
  assert.equal(removeStudy(vecchio), false, 'già tolto')

  addRecords(gruppoNew.records, 'scan-oggetto-2')
  markScanComplete('scan-oggetto-2')
  const nuovo = studioDi('study-new')
  assert.notEqual(nuovo, vecchio)
  assert.equal(removeStudy(vecchio), false, 'l\'oggetto vecchio non porta via quello nuovo')
  assert.equal(getStudies().length, 1)
  assert.equal(getStudies()[0], nuovo)
  // L'indice conosce ancora lo studio nuovo: un record sullo stesso studio non ne crea un altro.
  const altro = addRecords([{ ...gruppoNew.records[0], sopInstanceUID: 'sop-nuovo', filePath: '/dati/extra.dcm' }], 'scan-oggetto-2')
  assert.deepEqual(altro.newStudies, [])
})

test('removeStudy: uno studio che esiste solo come referto, e uno senza StudyInstanceUID', () => {
  const primo = senzaUID('/cd/PAZ1/DICOM', 'ROSSI^MARIO', 'P-1', 3)
  const secondo = senzaUID('/cd/PAZ2/DICOM', 'VERDI^ANNA', 'P-2', 3)
  resetIndex()
  addRecords([...primo, ...secondo, ...gruppoOld.records], 'scan-solo', [refertoSolo])
  markScanComplete('scan-solo')

  assert.equal(removeStudy(studioDi('study-solo')), true)
  const paz1 = getStudies().find((s) => s.patientId === 'P-1') as StudyInfo
  assert.equal(removeStudy(paz1), true)
  assert.deepEqual(
    senzaSourceScanId(getStudies()),
    organize([...secondo, ...gruppoOld.records], 'scan-solo')
  )
  // Riapertura dei due: ricompaiono, anche lo studio senza UID.
  addRecords(primo, 'scan-solo', [refertoSolo])
  markScanComplete('scan-solo')
  // I due studi senza UID hanno la stessa data: a parità l'ordine è quello d'arrivo (come per
  // `organize()` sull'input), quindi si confronta per paziente.
  const perPaziente = (studi: unknown): unknown =>
    [...(studi as StudyInfo[])].sort((a, b) => a.patientId.localeCompare(b.patientId))
  assert.deepEqual(
    perPaziente(senzaSourceScanId(getStudies())),
    perPaziente(organize([...primo, ...secondo, ...gruppoOld.records], 'scan-solo', [refertoSolo]))
  )
})

// ---- Studi ambigui: marcati da addRecords e da organize() ----

// Due studi che dichiarano la stessa SeriesInstanceUID: l'istanza resta nella serie del primo
// arrivato. SOP e percorsi cambiano, altrimenti la deduplica scarterebbe il secondo.
const condivisaX = creaSerie({
  studyUID: 'study-x',
  studyDate: '20260301',
  studyDescription: 'Studio X',
  patientName: 'NERI^PAOLO',
  patientId: 'P-X',
  seriesUID: 'series-condivisa',
  seriesNumber: 1,
  seriesDescription: 'Serie condivisa',
  modality: 'CT',
  count: 3,
  step: 1,
  pixelSpacing: [0.7, 0.7]
})
const condivisaY = creaSerie({
  studyUID: 'study-y',
  studyDate: '20260302',
  studyDescription: 'Studio Y',
  patientName: 'NERI^PAOLO',
  patientId: 'P-X',
  seriesUID: 'series-condivisa',
  seriesNumber: 1,
  seriesDescription: 'Serie condivisa',
  modality: 'CT',
  count: 3,
  step: 1,
  pixelSpacing: [0.7, 0.7]
}).map((r, i) => ({ ...r, sopInstanceUID: `y.${r.sopInstanceUID}`, filePath: `/dati/y/${i}.dcm` }))

function verificaAmbigui(input: RawInstance[], batches: RawInstance[][], primo: string, secondo: string, scan: string): void {
  resetIndex()
  for (const batch of batches) addRecords(batch, scan)
  markScanComplete(scan)
  assert.equal(studioDi(primo).ambiguo, true, `${primo} ambiguo`)
  assert.equal(studioDi(secondo).ambiguo, true, `${secondo} ambiguo: entrambi gli studi si marcano`)
  assert.equal(studioDi('study-new').ambiguo, undefined, 'uno studio estraneo non è ambiguo')
  assert.equal(studioDi(primo).series.length, 1, 'la serie condivisa sta nello studio del primo arrivato')
  assert.equal(studioDi(secondo).series.length, 0, 'e il secondo resta con una card senza serie')
  assert.deepEqual(senzaSourceScanId(getStudies()), organize(input, scan))
}

test('studi ambigui: serie condivisa fra due studi, ordine X poi Y', () => {
  const input = [...volumeRegolare, ...condivisaX, ...condivisaY]
  verificaAmbigui(input, [input], 'study-x', 'study-y', 'scan-amb-xy')
  verificaAmbigui(input, input.map((r) => [r]), 'study-x', 'study-y', 'scan-amb-xy-1')
})

test('studi ambigui: serie condivisa fra due studi, ordine Y poi X', () => {
  const input = [...volumeRegolare, ...condivisaY, ...condivisaX]
  verificaAmbigui(input, [input], 'study-y', 'study-x', 'scan-amb-yx')
  verificaAmbigui(input, input.map((r) => [r]), 'study-y', 'study-x', 'scan-amb-yx-1')
})

test('studi ambigui: il secondo studio arriva da un\'altra scansione, a serie già conclusa', () => {
  resetIndex()
  addRecords(condivisaX, 'scan-amb-1')
  markScanComplete('scan-amb-1')
  assert.equal(studioDi('study-x').ambiguo, undefined, 'da solo non è ambiguo')
  addRecords(condivisaY, 'scan-amb-2')
  markScanComplete('scan-amb-2')
  assert.equal(studioDi('study-x').ambiguo, true)
  assert.equal(studioDi('study-y').ambiguo, true)
})

test('studi ambigui: studi regolari, anche a lotti e mescolati, non si marcano mai', () => {
  resetIndex()
  const mixed = mescola(records)
  for (const batch of ventiLotti(mixed)) addRecords(batch, 'scan-regolari')
  markScanComplete('scan-regolari')
  for (const studio of getStudies()) assert.equal(studio.ambiguo, undefined, studio.studyInstanceUID)
})

test('studi ambigui: lo studio senza StudyInstanceUID è ambiguo, anche se nasce da un referto', () => {
  const immagini = senzaUID('/cd/PAZ1/DICOM', 'ROSSI^MARIO', 'P-1', 3)
  const refertoSenzaUid = referto(undefined, 7, {
    filePath: '/cd/PAZ9/DICOM/RF0001',
    patientName: 'VERDI^ANNA',
    patientId: 'P-9',
    studyDate: '20260901',
    sopInstanceUID: 'doc.sop.senza-uid-9',
    patientBirthDate: undefined,
    patientSex: undefined,
    studyDescription: undefined
  })
  resetIndex()
  addRecords([...immagini, ...gruppoOld.records], 'scan-amb-senza-uid', [refertoSenzaUid])
  markScanComplete('scan-amb-senza-uid')
  const senza = getStudies().filter((s) => s.uidMissing)
  assert.equal(senza.length, 2)
  for (const studio of senza) assert.equal(studio.ambiguo, true, 'ambiguo perché senza UID')
  assert.equal(studioDi('study-old').ambiguo, undefined)
  assert.deepEqual(
    senzaSourceScanId(getStudies()),
    organize([...immagini, ...gruppoOld.records], 'scan-amb-senza-uid', [refertoSenzaUid])
  )
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (error) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(error as Error).stack ?? (error as Error).message}`)
  }
}

resetIndex()
clearStudies()
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
