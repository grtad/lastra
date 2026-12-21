// Test della raccolta di «chiudi uno studio» (src/renderer/src/viewer/chiusura-calcolo.ts).
// Logica pura: gli studi si costruiscono con l'indice vero (così gli imageId portano la chiave di
// scansione come in produzione), i riquadri sono fotografie a mano.
import { OperazioniInVolo } from '../src/renderer/src/viewer/operazioni'
import { chiaveDiStatisticaChiusa, idBaseNormalizzato } from '../src/renderer/src/viewer/chiusura-calcolo'
import {
  decidiAppartenenza,
  dimenticaAnnotazione,
  proprietariDi,
  numeroVociSospese,
  registraProprietari,
  riprendiAnnotazione,
  sospendiAnnotazione,
  svuotaAppartenenza,
  svuotaSospese
} from '../src/renderer/src/viewer/appartenenza'
import assert from 'node:assert/strict'
import { addRecords, getStudies, markScanComplete, resetIndex } from '../src/renderer/src/dicom/index'
import { instancesFromRecord } from '../src/renderer/src/dicom/organize'
import {
  chiaveDiImageId,
  idBaseDi,
  raccogliChiusura,
  type FotoRiquadro
} from '../src/renderer/src/viewer/chiusura-calcolo'
import type { RawDocument, RawInstance, StudyInfo } from '../src/renderer/src/types'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
function test(nome: string, fn: () => void): void {
  casi.push([nome, fn])
}

/** Una serie sintetica: i record che l'indice si aspetta, con percorsi e SOP propri della serie. */
function serie(studyUID: string, seriesUID: string, count: number, extra: Partial<RawInstance> = {}): RawInstance[] {
  const records: RawInstance[] = []
  for (let i = 0; i < count; i++) {
    records.push({
      filePath: `/dati/${seriesUID}/${String(i + 1).padStart(4, '0')}.dcm`,
      sopClassUID: '1.2.840.10008.5.1.4.1.1.2',
      sopInstanceUID: `${seriesUID}.sop.${i + 1}`,
      studyInstanceUID: studyUID,
      seriesInstanceUID: seriesUID,
      studyDate: '20260824',
      studyDescription: `Studio ${studyUID}`,
      patientName: 'ROSSI^MARIO',
      patientId: `P-${studyUID}`,
      seriesNumber: 1,
      instanceNumber: i + 1,
      modality: 'CT',
      rows: 64,
      columns: 64,
      imagePositionPatient: [0, 0, i],
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      pixelSpacing: [0.7, 0.7],
      ...extra
    })
  }
  return records
}

function referto(studyUID: string, n: number): RawDocument {
  return {
    filePath: `/dati/referti/RF${n}`,
    sopClassUID: '1.2.840.10008.5.1.4.1.1.104.1',
    sopInstanceUID: `doc.${studyUID}.${n}`,
    studyInstanceUID: studyUID,
    studyDate: '20260824',
    studyDescription: `Studio ${studyUID}`,
    patientName: 'ROSSI^MARIO',
    patientId: `P-${studyUID}`,
    documentTitle: `Referto ${n}`
  }
}

function studio(uid: string): StudyInfo {
  const s = getStudies().find((x) => x.studyInstanceUID === uid)
  assert.ok(s, `studio ${uid} assente`)
  return s as StudyInfo
}

const ordinato = (v: readonly string[]): string[] => [...v].sort()
const nessunaCartella = new Map<string, string>()

// A: due serie (A1 da 3 immagini, A2 da 2). B: una serie da 3. C: una serie da 2.
const A1 = serie('A', 'serie-A1', 3)
const A2 = serie('A', 'serie-A2', 2)
const B1 = serie('B', 'serie-B1', 3)
const C1 = serie('C', 'serie-C1', 2)

function indiceUnaRadice(): void {
  resetIndex()
  addRecords([...A1, ...A2, ...B1], 'K1')
  markScanComplete('K1')
}

test('una radice e due studi: serie, id base, percorsi e chiavi sono di A; la radice resta a B', () => {
  indiceUnaRadice()
  const a = studio('A')
  const r = raccogliChiusura(a, getStudies(), [], new Map([['K1', '/cd']]))
  assert.deepEqual(ordinato(r.serieUID), ['serie-A1', 'serie-A2'])
  assert.equal(r.imageIds.length, 5)
  assert.equal(r.idBase.length, 5)
  assert.ok(r.idBase.every((id) => chiaveDiImageId(id) === 'K1' && !id.includes('?frame=')))
  assert.deepEqual(ordinato(r.percorsi), ordinato([...A1, ...A2].map((x) => x.filePath)))
  assert.ok(r.percorsi.every((p) => !p.includes('serie-B1')), 'nessun percorso di B')
  assert.deepEqual(r.chiavi, ['K1'])
  assert.deepEqual(r.chiaviLiberate, [], 'B usa ancora K1')
  assert.deepEqual(r.cartelleSenzaStudi, [], 'la radice serve ancora B')
  assert.deepEqual(r.riquadri, [])
})

test('una radice e due studi: chiuso l\'ultimo studio della radice, la radice e la chiave escono', () => {
  resetIndex()
  addRecords([...A1, ...B1], 'K1')
  markScanComplete('K1')
  const r = raccogliChiusura(studio('A'), [studio('A')], [], new Map([['K1', '/cd']]))
  assert.deepEqual(r.chiaviLiberate, ['K1'])
  assert.deepEqual(r.cartelleSenzaStudi, ['/cd'])
})

test('uno studio su due radici: esce la sola radice che nessun altro studio usa', () => {
  resetIndex()
  addRecords(A1, 'K1')
  addRecords(A2, 'K2')
  addRecords(B1, 'K1')
  markScanComplete('K1')
  markScanComplete('K2')
  const radici = new Map([
    ['K1', '/cd1'],
    ['K2', '/cd2']
  ])
  const r = raccogliChiusura(studio('A'), getStudies(), [], radici)
  assert.deepEqual(ordinato(r.chiavi), ['K1', 'K2'])
  assert.deepEqual(r.chiaviLiberate, ['K2'])
  assert.deepEqual(r.cartelleSenzaStudi, ['/cd2'], '/cd1 serve ancora B')
  assert.equal(r.serieUID.length, 2)
  // Chiuso B, A tiene K1 e K2: non esce niente.
  const rb = raccogliChiusura(studio('B'), getStudies(), [], radici)
  assert.deepEqual(rb.chiaviLiberate, [])
  assert.deepEqual(rb.cartelleSenzaStudi, [])
  // Con B su K2 invece che su K1: chiudere A libera K1 e la sua cartella, non K2.
  resetIndex()
  addRecords(A1, 'K1')
  addRecords(A2, 'K2')
  addRecords(B1, 'K2')
  const r2 = raccogliChiusura(studio('A'), getStudies(), [], radici)
  assert.deepEqual(r2.chiaviLiberate, ['K1'])
  assert.deepEqual(r2.cartelleSenzaStudi, ['/cd1'])
})

test('due chiavi sulla stessa cartella: la cartella esce solo quando nessuna chiave resta in uso', () => {
  resetIndex()
  addRecords(A1, 'K1')
  addRecords(B1, 'K2')
  const radici = new Map([
    ['K1', '/cd'],
    ['K2', '/cd']
  ])
  const r = raccogliChiusura(studio('A'), getStudies(), [], radici)
  assert.deepEqual(r.chiaviLiberate, ['K1'])
  assert.deepEqual(r.cartelleSenzaStudi, [], 'B legge ancora da /cd, sotto un\'altra chiave')
})

test('studio di soli referti: niente serie né id, i percorsi e le chiavi vengono dai referti', () => {
  resetIndex()
  addRecords(B1, 'K1', [])
  addRecords([], 'K2', [referto('SOLO', 1), referto('SOLO', 2)])
  const solo = studio('SOLO')
  assert.equal(solo.series.length, 0)
  const radici = new Map([
    ['K1', '/cd1'],
    ['K2', '/cd2']
  ])
  const r = raccogliChiusura(solo, getStudies(), [{ posto: 'vp-1', serie: 'serie-B1', immagine: B1Id(), pila: [B1Id()] }], radici)
  assert.deepEqual(r.serieUID, [])
  assert.deepEqual(r.imageIds, [])
  assert.deepEqual(r.idBase, [])
  assert.deepEqual(ordinato(r.percorsi), ['/dati/referti/RF1', '/dati/referti/RF2'])
  assert.deepEqual(r.chiavi, ['K2'])
  assert.deepEqual(r.chiaviLiberate, ['K2'])
  assert.deepEqual(r.cartelleSenzaStudi, ['/cd2'])
  assert.deepEqual(r.riquadri, [], 'nessun riquadro tocca uno studio di soli referti')
})

test('studio di soli referti sulla stessa radice di un altro studio: la radice resta', () => {
  resetIndex()
  addRecords(B1, 'K1', [referto('SOLO', 1)])
  const r = raccogliChiusura(studio('SOLO'), getStudies(), [], new Map([['K1', '/cd']]))
  assert.deepEqual(r.chiavi, ['K1'])
  assert.deepEqual(r.chiaviLiberate, [])
  assert.deepEqual(r.cartelleSenzaStudi, [])
  // Un altro studio che esiste solo come referto sulla stessa radice tiene la radice allo stesso modo.
  resetIndex()
  addRecords([], 'K1', [referto('SOLO', 1), referto('ALTRO', 2)])
  const s = raccogliChiusura(studio('SOLO'), getStudies(), [], new Map([['K1', '/cd']]))
  assert.deepEqual(s.cartelleSenzaStudi, [], 'il referto dell\'altro studio tiene la radice')
})

test('studio di soli duplicati (a): istanze senza SOPInstanceUID riaperte, stesso percorso sotto due chiavi', () => {
  const senzaSop = serie('D', 'serie-D1', 3).map((r) => ({ ...r, sopInstanceUID: undefined }))
  resetIndex()
  addRecords(senzaSop, 'K1')
  addRecords(senzaSop, 'K2')
  const d = studio('D')
  assert.equal(d.series[0].instances.length, 6, 'senza SOP la riapertura raddoppia le istanze')
  const r = raccogliChiusura(d, getStudies(), [], new Map([['K1', '/cd'], ['K2', '/cd']]))
  assert.equal(r.imageIds.length, 6)
  assert.equal(r.idBase.length, 6, 'due chiavi, due id diversi per lo stesso file')
  assert.equal(r.percorsi.length, 3, 'ma il file è lo stesso: un percorso solo')
  assert.deepEqual(ordinato(r.chiavi), ['K1', 'K2'])
  assert.deepEqual(ordinato(r.chiaviLiberate), ['K1', 'K2'])
  assert.deepEqual(r.cartelleSenzaStudi, ['/cd'])
})

test('studio di soli duplicati (b): la seconda apertura scarta tutto, le istanze restano della prima', () => {
  resetIndex()
  addRecords(A1, 'K1')
  addRecords(A1, 'K2') // riapertura della stessa radice: tutti duplicati per SOP
  markScanComplete('K1')
  markScanComplete('K2')
  const a = studio('A')
  assert.equal(a.series[0].instances.length, 3)
  // K2 punta alla stessa cartella: esce con lei, anche se nessuna istanza la porta.
  const stessa = raccogliChiusura(a, getStudies(), [], new Map([['K1', '/cd'], ['K2', '/cd']]))
  assert.deepEqual(stessa.chiavi, ['K1'])
  assert.deepEqual(ordinato(stessa.chiaviLiberate), ['K1', 'K2'])
  assert.deepEqual(stessa.cartelleSenzaStudi, ['/cd'])
  // K2 punta a un'altra cartella (una copia del disco che ha dato solo duplicati): nessuna istanza
  // la porta, ma da lì non resta niente per nessuno studio aperto, quindi esce anche lei (la regola
  // applicata alla lettera).
  const copia = raccogliChiusura(a, getStudies(), [], new Map([['K1', '/cd'], ['K2', '/copia']]))
  assert.deepEqual(ordinato(copia.chiaviLiberate), ['K1', 'K2'])
  assert.deepEqual(ordinato(copia.cartelleSenzaStudi), ['/cd', '/copia'])
})

test('elenco della serie e istanze discordanti: si dimentica l\'unione, non l\'intersezione', () => {
  indiceUnaRadice()
  const a = studio('A')
  const completo = [...a.series[0].imageIds]
  const ultimo = completo[completo.length - 1]
  a.series[0].imageIds = completo.slice(0, -1) // l'elenco è rimasto indietro
  assert.ok(raccogliChiusura(a, getStudies(), [], nessunaCartella).imageIds.includes(ultimo), 'l\'istanza conta anche se manca nell\'elenco')
  a.series[0].imageIds = [...completo, 'wadouri:dicomfs://K1/extra'] // l'elenco ha un id in più
  assert.ok(raccogliChiusura(a, getStudies(), [], nessunaCartella).idBase.includes('wadouri:dicomfs://K1/extra'), 'l\'id dell\'elenco conta anche se manca fra le istanze')
  a.series[0].imageIds = completo
})

test('cartelle e chiavi estranee allo studio: escono se nessuno studio rimasto le usa, restano se le usa', () => {
  resetIndex()
  addRecords(A1, 'K1')
  addRecords(B1, 'K2')
  // K3 è una cartella caricata da cui non è nato nessuno studio (tutti duplicati); K4 un'altra chiave sulla cartella di B.
  const radici = new Map([
    ['K1', '/cdA'],
    ['K2', '/cdB'],
    ['K3', '/vuota'],
    ['K4', '/cdB']
  ])
  const r = raccogliChiusura(studio('A'), getStudies(), [], radici)
  // K4 sta sulla cartella di B ma nessuno studio la usa: la chiave esce, la cartella resta (la tiene K2).
  assert.deepEqual(ordinato(r.chiaviLiberate), ['K1', 'K3', 'K4'])
  assert.deepEqual(ordinato(r.cartelleSenzaStudi), ['/cdA', '/vuota'])
})

test('chiavi di cui la mappa delle radici non sa niente: nessuna cartella inventata', () => {
  indiceUnaRadice()
  const r = raccogliChiusura(studio('A'), [studio('A')], [], nessunaCartella)
  assert.deepEqual(r.chiaviLiberate, ['K1'])
  assert.deepEqual(r.cartelleSenzaStudi, [])
})

// ---- Riquadri: i tre criteri (assegnazione, immagine trattenuta, pila), per posto logico ----

function idDi(uid: string, i: number, frame?: number): string {
  const s = studio(uid.startsWith('serie-A') ? 'A' : uid.startsWith('serie-B') ? 'B' : 'C')
  const id = s.series.find((x) => x.seriesInstanceUID === uid)?.imageIds[i] as string
  return frame === undefined ? id : `${id}?frame=${frame}`
}
function B1Id(i = 0): string {
  return idDi('serie-B1', i)
}

function indiceRiquadri(): void {
  resetIndex()
  addRecords([...A1, ...A2, ...B1, ...C1], 'K1')
  markScanComplete('K1')
}

test('riquadri: assegnazione a una serie di X', () => {
  indiceRiquadri()
  const foto: FotoRiquadro[] = [
    { posto: 'vp-1', serie: 'serie-A1', immagine: idDi('serie-A1', 0), pila: [] },
    { posto: 'vp-2', serie: 'serie-B1', immagine: idDi('serie-B1', 0), pila: studio('B').series[0].imageIds },
    { posto: 'vp-3', pila: [] }
  ]
  const r = raccogliChiusura(studio('A'), getStudies(), foto, nessunaCartella)
  assert.deepEqual(r.riquadri, [{ posto: 'vp-1', motivi: ['assegnazione', 'immagine'], rimostra: null }])
})

test('riquadri: solo l\'assegnazione (serie di X ancora senza immagine né pila)', () => {
  indiceRiquadri()
  const r = raccogliChiusura(studio('A'), getStudies(), [{ posto: 'vp-1', serie: 'serie-A2', pila: [] }], nessunaCartella)
  assert.deepEqual(r.riquadri, [{ posto: 'vp-1', motivi: ['assegnazione'], rimostra: null }])
})

test('riquadro con immagine trattenuta: pila già di un altro studio, immagine presentata di X', () => {
  indiceRiquadri()
  const pilaB = studio('B').series[0].imageIds
  const foto: FotoRiquadro[] = [{ posto: 'vp-2', serie: 'serie-B1', immagine: idDi('serie-A1', 1), pila: pilaB }]
  const r = raccogliChiusura(studio('A'), getStudies(), foto, nessunaCartella)
  assert.deepEqual(r.riquadri, [{ posto: 'vp-2', motivi: ['immagine'], rimostra: 'serie-B1' }])
  // Chiudendo B, lo stesso riquadro non è suo per l'immagine, ma lo è per l'assegnazione e la pila.
  const rb = raccogliChiusura(studio('B'), getStudies(), foto, nessunaCartella)
  assert.deepEqual(rb.riquadri, [{ posto: 'vp-2', motivi: ['assegnazione', 'pila'], rimostra: null }])
})

test('riquadri: immagine con ?frame=N di un multiframe di X, confrontata sull\'id base', () => {
  resetIndex()
  addRecords(serie('M', 'serie-M', 1, { numberOfFrames: 4 }), 'K1')
  addRecords(B1, 'K1')
  const m = studio('M')
  assert.equal(m.series[0].imageIds.length, 4)
  const foto: FotoRiquadro[] = [
    { posto: 'vp-1', serie: 'serie-B1', immagine: m.series[0].imageIds[2], pila: studio('B').series[0].imageIds }
  ]
  const r = raccogliChiusura(m, getStudies(), foto, nessunaCartella)
  assert.deepEqual(r.riquadri, [{ posto: 'vp-1', motivi: ['immagine'], rimostra: 'serie-B1' }])
  assert.equal(r.imageIds.length, 4)
  assert.equal(r.idBase.length, 1, 'un file solo, quattro frame')
  assert.equal(idBaseDi(m.series[0].imageIds[2]), r.idBase[0])
  // Una fotografia con l'id senza frame, o con un frame diverso dal presentato, è lo stesso file.
  const senzaFrame = raccogliChiusura(m, getStudies(), [{ posto: 'vp-1', immagine: r.idBase[0], pila: [] }], nessunaCartella)
  assert.deepEqual(senzaFrame.riquadri.map((q) => q.motivi), [['immagine']])
  // La pila di uno stack multiframe è fatta di id con `?frame=N`: anche lì conta l'id base.
  const pilaFrame = raccogliChiusura(m, getStudies(), [{ posto: 'vp-2', serie: 'serie-B1', pila: m.series[0].imageIds }], nessunaCartella)
  assert.deepEqual(pilaFrame.riquadri, [{ posto: 'vp-2', motivi: ['pila'], rimostra: 'serie-B1' }])
})

test('riquadri: una pila che contiene un id di X, anche se serie e immagine sono altrove', () => {
  indiceRiquadri()
  const pilaMista = [...studio('B').series[0].imageIds.slice(0, 2), idDi('serie-A2', 0)]
  const foto: FotoRiquadro[] = [{ posto: 'vp-4', serie: 'serie-C1', immagine: idDi('serie-C1', 0), pila: pilaMista }]
  const r = raccogliChiusura(studio('A'), getStudies(), foto, nessunaCartella)
  assert.deepEqual(r.riquadri, [{ posto: 'vp-4', motivi: ['pila'], rimostra: 'serie-C1' }])
})

test('riquadri: i posti logici tornano tali e quali, anche non contigui e con id del motore diversi', () => {
  indiceRiquadri()
  // Dopo un rimontaggio il motore chiama il riquadro `vp-2·g2`: qui non entra, il posto resta `vp-2`.
  const foto: FotoRiquadro[] = [
    { posto: 'vp-3', serie: 'serie-A1', pila: [] },
    { posto: 'vp-1', serie: 'serie-C1', immagine: idDi('serie-C1', 0), pila: studio('C').series[0].imageIds },
    { posto: 'vp-2', pila: [idDi('serie-A2', 1)] }
  ]
  const r = raccogliChiusura(studio('A'), getStudies(), foto, nessunaCartella)
  assert.deepEqual(r.riquadri.map((q) => q.posto), ['vp-3', 'vp-2'], 'nell\'ordine in cui arrivano, senza inventare i vp mancanti')
  assert.deepEqual(r.riquadri.map((q) => q.motivi), [['assegnazione'], ['pila']])
})

test('riquadri: nessuna fotografia tocca X, nessun riquadro da liberare', () => {
  indiceRiquadri()
  const foto: FotoRiquadro[] = [
    { posto: 'vp-1', serie: 'serie-B1', immagine: idDi('serie-B1', 1), pila: studio('B').series[0].imageIds },
    { posto: 'vp-2', serie: 'serie-C1', pila: [] }
  ]
  assert.deepEqual(raccogliChiusura(studio('A'), getStudies(), foto, nessunaCartella).riquadri, [])
})

test('istanze costruite a mano (instancesFromRecord): l\'id base toglie solo il frame finale', () => {
  const [i1, i2] = instancesFromRecord({ ...serie('Z', 'serie-Z', 1)[0], numberOfFrames: 2 }, 'K9')
  assert.equal(idBaseDi(i1.imageId), idBaseDi(i2.imageId))
  assert.equal(chiaveDiImageId(i1.imageId), 'K9')
  assert.equal(chiaveDiImageId('wadouri:file/senza-chiave'), undefined)
  // Un percorso con `?` nel nome è codificato (`%3F`): non si scambia per un frame.
  assert.equal(idBaseDi('wadouri:dicomfs://K9/a%3Fframe%3D2'), 'wadouri:dicomfs://K9/a%3Fframe%3D2')
})

test('chiavi delle memorie: le due forme, con e senza frame, danno lo stesso id base', () => {
  const id = 'wadouri:dicomfs://K9/%2Fa%2Fmf.dcm'
  const atteso = idBaseNormalizzato(id)
  for (const k of [id, `${id}?frame=2`, 'dicomfs://K9/%2Fa%2Fmf.dcm', 'dicomfs://K9/%2Fa%2Fmf.dcm?frame=8']) {
    assert.equal(idBaseNormalizzato(k), atteso, k)
  }
  assert.notEqual(idBaseNormalizzato('wadouri:dicomfs://K9/%2Fa%2Fmf2.dcm'), atteso, 'la sorella resta distinta')
  assert.notEqual(idBaseNormalizzato('wadouri:dicomfs://K8/%2Fa%2Fmf.dcm'), atteso, 'stesso file da un\'altra chiave resta distinto')
})

// Operazioni in volo per identità (viewer/operazioni.ts).
test('operazioni: entra ed esce nella stessa generazione', () => {
  let avvisi = 0
  const o = new OperazioniInVolo(() => avvisi++)
  const a = o.entra()
  const b = o.entra()
  assert.equal(o.size, 2)
  o.esce(a)
  assert.equal(o.size, 1)
  o.esce(a)
  assert.equal(o.size, 1, 'uscire due volte non toglie l\'operazione di un altro')
  o.esce(b)
  assert.equal(o.size, 0)
  assert.equal(avvisi, 4, 'un avviso per ogni variazione vera, nessuno per l\'uscita ripetuta')
  o.svuota()
  assert.equal(avvisi, 4, 'svuotare un insieme vuoto non avvisa')
})

test('operazioni: il finally vecchio dopo «Chiudi» non tocca l\'ingresso nuovo', () => {
  const o = new OperazioniInVolo()
  const vecchia = o.entra()
  o.svuota() // «Chiudi»
  assert.equal(o.size, 0, '«Chiudi» svuota: la crocetta non resta spenta per un ingresso abbandonato')
  const nuova = o.entra()
  o.esce(vecchia)
  assert.equal(o.size, 1, 'l\'ingresso nuovo resta in volo')
  o.esce(nuova)
  assert.equal(o.size, 0, 'e non scende sotto zero')
  o.esce(vecchia)
  assert.equal(o.size, 0)
})

test('operazioni: ogni ingresso ha un id nuovo, anche dopo lo svuotamento', () => {
  const o = new OperazioniInVolo()
  const a = o.entra()
  o.svuota()
  const b = o.entra()
  assert.notEqual(a.id, b.id)
  o.esce(a)
  assert.equal(o.size, 1, 'a era già stata svuotata, non porta via b')
})

// ---------------------------------------------------------------------------------------------
// Appartenenza delle annotazioni
const stX = { studyInstanceUID: 'X' } as StudyInfo
const stY = { studyInstanceUID: 'Y' } as StudyInfo
const ripiegoMai = (): boolean => false
const ripiegoSempre = (): boolean => true

test('appartenenza: con la voce decide la mappa, non il ripiego', () => {
  svuotaAppartenenza()
  registraProprietari('a1', [stX])
  assert.equal(decidiAppartenenza({ annotationUID: 'a1' }, stX, ripiegoMai), true)
  assert.equal(decidiAppartenenza({ annotationUID: 'a1' }, stY, ripiegoSempre), false)
})

test('appartenenza: senza voce decide il ripiego', () => {
  svuotaAppartenenza()
  assert.equal(decidiAppartenenza({ annotationUID: 'a2' }, stX, ripiegoSempre), true)
  assert.equal(decidiAppartenenza({ annotationUID: 'a2' }, stX, ripiegoMai), false)
  assert.equal(decidiAppartenenza({}, stX, ripiegoSempre), true)
})

test('appartenenza: due studi alla nascita, la misura è di entrambi', () => {
  svuotaAppartenenza()
  registraProprietari('a3', [stY, stX])
  assert.equal(decidiAppartenenza({ annotationUID: 'a3' }, stX, ripiegoMai), true)
  assert.equal(decidiAppartenenza({ annotationUID: 'a3' }, stY, ripiegoMai), true)
})

test('appartenenza: i proprietari si accumulano (repere con la sorgente passata da X a Y)', () => {
  svuotaAppartenenza()
  registraProprietari('r1', [stX])
  registraProprietari('r1', [stY])
  assert.deepEqual([...(proprietariDi('r1') ?? [])], [stX, stY])
})

test('appartenenza: nessuno studio noto non crea una voce vuota (resta il ripiego)', () => {
  svuotaAppartenenza()
  registraProprietari('a4', [undefined, null])
  assert.equal(proprietariDi('a4'), undefined)
  assert.equal(decidiAppartenenza({ annotationUID: 'a4' }, stX, ripiegoSempre), true)
})

test('appartenenza: la voce se ne va con l\'annotazione e con lo svuotamento', () => {
  svuotaAppartenenza()
  registraProprietari('a5', [stX])
  registraProprietari('a6', [stX])
  dimenticaAnnotazione('a5')
  assert.equal(proprietariDi('a5'), undefined)
  assert.notEqual(proprietariDi('a6'), undefined)
  svuotaAppartenenza()
  assert.equal(proprietariDi('a6'), undefined)
})

test('appartenenza: annullata e ripetuta, la misura riprende i proprietari di prima (rilievo 1.1)', () => {
  svuotaAppartenenza()
  registraProprietari('a7', [stX])
  sospendiAnnotazione('a7')
  assert.equal(proprietariDi('a7'), undefined)
  assert.equal(riprendiAnnotazione('a7'), true)
  assert.deepEqual([...(proprietariDi('a7') ?? [])], [stX])
  assert.equal(numeroVociSospese(), 0)
  assert.equal(riprendiAnnotazione('a8'), false)
})

test('appartenenza: le voci messe da parte se ne vanno con lo storico e con lo svuotamento', () => {
  svuotaAppartenenza()
  registraProprietari('a9', [stX])
  sospendiAnnotazione('a9')
  svuotaSospese()
  assert.equal(riprendiAnnotazione('a9'), false)
  registraProprietari('a10', [stX])
  sospendiAnnotazione('a10')
  svuotaAppartenenza()
  assert.equal(numeroVociSospese(), 0)
})

test('statistiche: si riconoscono le voci delle immagini e dei volumi chiusi (rilievo 1.2)', () => {
  const imm = new Set(['wadouri:x/1', 'wadouri:x/2'])
  const vol = new Set(['lastra-vol:X1'])
  assert.equal(chiaveDiStatisticaChiusa('imageId:wadouri:x/1', imm, vol), true)
  assert.equal(chiaveDiStatisticaChiusa('imageId:wadouri:y/1', imm, vol), false)
  assert.equal(chiaveDiStatisticaChiusa('volumeId:lastra-vol:X1?sliceIndex=4&viewPlaneNormal=1,0,0', imm, vol), true)
  assert.equal(chiaveDiStatisticaChiusa('volumeId:lastra-vol:X1', imm, vol), true)
  assert.equal(chiaveDiStatisticaChiusa('volumeId:lastra-vol:X10?sliceIndex=4', imm, vol), false)
  assert.equal(chiaveDiStatisticaChiusa('volumeId:lastra-vol:Y1?sliceIndex=4', imm, vol), false)
  assert.equal(chiaveDiStatisticaChiusa('wadouri:x/1', imm, vol), false)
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
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
