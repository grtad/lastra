// Test della passata di serie (src/renderer/src/viewer/series-loader.ts): chi aspetta
// si scioglie prima dell'annuncio, l'annuncio è protetto, `dimenticaSerie` ferma la passata
// delle serie chiuse con un riepilogo solo numerico e le toglie dalle serie complete.
// `@cornerstonejs/core` è sostituito da `scripts/mock-cs-core.ts` (script npm `test:passata`):
// qui il loader restituisce promesse che il test scioglie a mano.
import assert from 'node:assert/strict'
import { imageLoader, metaData } from '@cornerstonejs/core'
import { registerSeries } from '../src/renderer/src/dicom/metadata'
import { initDisplay, showSeriesInViewport } from '../src/renderer/src/viewer/display'
import { createEngine, getEngine } from '../src/renderer/src/viewer/engine'
import {
  dimenticaSerie,
  ensureSeriesLoaded,
  resetSeriesPasses,
  startSeriesPass,
  stopSeriesPass
} from '../src/renderer/src/viewer/series-loader'
import { on, state } from '../src/renderer/src/viewer/state'
import type { SeriesInfo, StudyInfo } from '../src/renderer/src/types'

const registro: string[] = []
;(globalThis as unknown as { window: unknown }).window = {
  api: { diagMark: async (t: string): Promise<void> => void registro.push(t) },
  addEventListener: (): void => undefined
}

// Il loader: ogni lettura resta appesa finché il test non la scioglie.
const inSospeso: Array<() => void> = []
;(imageLoader as unknown as { loadAndCacheImage: () => Promise<void> }).loadAndCacheImage = () =>
  new Promise<void>((r) => inSospeso.push(r))
const sciogliTutte = async (): Promise<void> => {
  while (inSospeso.length > 0) {
    inSospeso.shift()?.()
    await new Promise((r) => setTimeout(r, 0))
  }
}

const DESCRIZIONE = 'NOME_SENTINELLA_DELLA_SERIE'
function serie(uid: string, n: number): SeriesInfo {
  const imageIds = Array.from({ length: n }, (_, i) => `wadouri:dicomfs://K/${uid}-${i}.dcm`)
  const s = {
    seriesInstanceUID: uid,
    seriesDescription: DESCRIZIONE,
    modality: 'CT',
    studyInstanceUID: 'ST',
    // Istanze minime con geometria: `revalidateSeries`, a passata conclusa, le ordina.
    instances: imageIds.map((imageId, i) => ({
      imageId,
      instanceNumber: i + 1,
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      imagePositionPatient: [0, 0, i],
      rows: 2,
      columns: 2
    })),
    imageIds,
    isVolumetric: false,
    geometry: 'full'
  } as unknown as SeriesInfo
  state.seriesByUID.set(uid, s)
  return s
}

// Un ascoltatore che solleva quando l'interruttore è acceso, e uno che conta: dimostra che
// l'annuncio protetto arriva anche agli ascoltatori registrati dopo quello che solleva.
let solleva = false
let annunciRicevuti = 0
on('series-load', () => {
  if (solleva) throw new TypeError('messaggio con /percorso/del/paziente')
})
on('series-load', () => {
  annunciRicevuti++
})

type Caso = [name: string, fn: () => Promise<void>]
const casi: Caso[] = []
const test = (name: string, fn: () => Promise<void>): void => void casi.push([name, fn])

test('stopSeriesPass: chi aspetta si scioglie anche se un ascoltatore dell\'annuncio solleva', async () => {
  const s = serie('A', 3)
  const attesa = ensureSeriesLoaded(s.geometry === 'full' ? { ...s, geometry: 'sample' } as SeriesInfo : s)
  assert.notEqual(state.seriesLoad, null, 'la passata deve essere partita')
  solleva = true
  annunciRicevuti = 0
  registro.length = 0
  assert.doesNotThrow(() => stopSeriesPass())
  solleva = false
  const esito = await Promise.race([attesa, new Promise((r) => setTimeout(() => r('appesa'), 50))])
  assert.equal(esito, false, 'l\'attesa deve sciogliersi con false, non restare appesa')
  assert.equal(state.seriesLoad, null)
  assert.equal(annunciRicevuti, 1, 'l\'ascoltatore dopo quello che solleva deve ricevere l\'annuncio')
  const riga = registro.find((r) => r.startsWith('annuncio fallito'))
  assert.equal(riga, 'annuncio fallito (series-load): TypeError', 'solo la classe dell\'errore, mai il messaggio')
  await sciogliTutte()
})

test('stopSeriesPass: chi aspetta si scioglie prima della riga di registro, anche se il registro solleva', async () => {
  // L'annuncio è protetto, quindi l'ordine si vede solo con l'altra cosa che sta in mezzo: la
  // riga di registro della passata interrotta (una lettura fatta, perché la riga parta).
  const s = serie('R', 3)
  const attesa = ensureSeriesLoaded({ ...s, geometry: 'sample' } as SeriesInfo)
  inSospeso.shift()?.()
  await new Promise((r) => setTimeout(r, 0))
  const api = (globalThis as unknown as { window: { api: { diagMark: (t: string) => Promise<void> } } }).window.api
  const vera = api.diagMark
  api.diagMark = () => {
    throw new Error('registro rotto')
  }
  try {
    try {
      stopSeriesPass()
    } catch {
      // Può propagare: conta che chi aspetta non resti appeso.
    }
  } finally {
    api.diagMark = vera
  }
  const esito = await Promise.race([attesa, new Promise((r) => setTimeout(() => r('appesa'), 50))])
  assert.equal(esito, false, 'l\'attesa deve sciogliersi prima della riga di registro')
  await sciogliTutte()
})

test('dimenticaSerie ferma la passata di quella serie con un riepilogo solo numerico', async () => {
  serie('B', 4)
  startSeriesPass('B', 0)
  inSospeso.shift()?.()
  await new Promise((r) => setTimeout(r, 0))
  registro.length = 0
  dimenticaSerie(['B'])
  assert.equal(state.seriesLoad, null, 'la passata di B deve essersi fermata')
  assert.deepEqual(registro, ['passata di serie interrotta dalla chiusura dello studio: 1 lette, 0 fallite su 4'])
  assert.ok(!registro.some((r) => r.includes(DESCRIZIONE)), 'nessuna descrizione della serie nel registro')
  await sciogliTutte()
})

test('dimenticaSerie non ferma la passata di un\'altra serie', async () => {
  serie('C', 2)
  startSeriesPass('C', 0)
  dimenticaSerie(['B', 'Z'])
  assert.equal(state.seriesLoad?.seriesUID, 'C')
  stopSeriesPass()
  await sciogliTutte()
})

test('una serie dimenticata non risulta più letta per intero', async () => {
  const s = serie('D', 1)
  const prima = ensureSeriesLoaded({ ...s, geometry: 'sample' } as SeriesInfo)
  await sciogliTutte()
  assert.equal(await prima, true, 'la passata di D deve concludersi')
  // Letta per intero: la seconda richiesta non riparte.
  assert.equal(await ensureSeriesLoaded(s), true)
  assert.equal(state.seriesLoad, null, 'una serie completa non fa ripartire la passata')
  dimenticaSerie(['D'])
  void ensureSeriesLoaded(s)
  assert.equal(state.seriesLoad?.seriesUID, 'D', 'dimenticata, la serie va riletta')
  stopSeriesPass()
  await sciogliTutte()
})

// ── La serie che si riordina da sola ────────────────────────────────────────────────────────────
// Una TC numerata dalla testa ai piedi, indicizzata dal DICOMDIR: finché manca una sola geometria
// l'ordine è quello di InstanceNumber, all'ultima diventa quello per posizione, cioè il contrario.
// Il riordino arriva da dentro la passata e rifà la pila aperta: non deve fermare la passata che
// l'ha prodotto, o l'MPR che la aspetta risponde «Ricostruzione annullata» (è successo con una TC reale).
// Qui gira il vero `display.ts`, registrato sul vero `series-restacked`.
initDisplay()

class VpFinto {
  type = 'stackViewport'
  element = { closest: () => ({ classList: { add: () => undefined } }) }
  imageIds: string[] = []
  corrente = 0
  id = 'vp-1'
  async setStack(ids: string[], indice: number): Promise<string> {
    this.imageIds = ids
    this.corrente = indice
    return ids[indice]
  }
  getImageIds = (): string[] => this.imageIds
  getCurrentImageId = (): string => this.imageIds[this.corrente]
  getCurrentImageIdIndex = (): number => this.corrente
  getProperties = (): object => ({})
  setProperties = (): void => undefined
  getCamera = (): object => ({})
  setCamera = (): void => undefined
  setViewPresentation = (): void => undefined
  getRotation = (): number => 0
  render = (): void => undefined
}

/** Serie dal DICOMDIR: solo l'immagine `campione` ha l'header; la posizione scende col numero. */
function serieDalDicomdir(uid: string, n: number, campione: number): SeriesInfo {
  const s = serie(uid, n)
  s.geometry = 'sample'
  s.complete = true
  const z = new Map(s.instances.map((inst, i) => [inst.imageId, n - i]))
  for (const [i, inst] of s.instances.entries()) {
    inst.imagePositionPatient = i === campione ? [0, 0, n - i] : undefined
    inst.fromHeader = i === campione
  }
  registerSeries({ studyInstanceUID: 'ST' } as unknown as StudyInfo, s)
  ;(metaData as unknown as { get: unknown }).get = (tipo: string, id: string): unknown =>
    tipo === 'imagePlaneModule'
      ? { imagePositionPatient: [0, 0, z.get(id)], imageOrientationPatient: [1, 0, 0, 0, 1, 0], rows: 2, columns: 2 }
      : undefined
  return s
}

async function apriNelRiquadro(uid: string): Promise<VpFinto> {
  createEngine()
  const vp = new VpFinto()
  ;(getEngine() as unknown as { viewports: Map<string, unknown> }).viewports.set('vp-1', vp)
  state.assignments.clear()
  await showSeriesInViewport('vp-1', uid)
  return vp
}
const conLimite = (p: Promise<boolean>): Promise<unknown> =>
  Promise.race([p, new Promise((r) => setTimeout(() => r('appesa'), 50))])

// `campione` 0: il riordino arriva con l'ultima lettura. `campione` 4 (l'ultima della coda): arriva
// con la penultima, e resta un'immagine da leggere.
for (const campione of [0, 4]) {
  test(`riordino dall'interno della passata (campione ${campione}): la passata si conclude e chi aspetta riceve true`, async () => {
    const s = serieDalDicomdir(`RI${campione}`, 5, campione)
    const numerica = [...s.imageIds]
    const vp = await apriNelRiquadro(s.seriesInstanceUID)
    registro.length = 0
    const attesa = ensureSeriesLoaded(s)
    await sciogliTutte()
    assert.equal(await conLimite(attesa), true, 'chi aspetta la serie deve ricevere true')
    assert.deepEqual(s.imageIds, [...numerica].reverse(), 'la serie deve essersi riordinata per posizione')
    assert.deepEqual(vp.getImageIds(), s.imageIds, 'la pila mostrata segue il nuovo ordine')
    assert.equal(vp.getCurrentImageId(), numerica[0], 'l\'immagine a schermo resta la stessa')
    assert.deepEqual(registro, [`passata di serie conclusa: "${DESCRIZIONE}" 5 lette, 0 fallite su 5`])
    assert.equal(await conLimite(ensureSeriesLoaded(s)), true, 'la serie risulta letta per intero')
    assert.equal(state.seriesLoad, null, 'e non si rilegge')
  })
}

test('riordino: un\'interruzione vera scioglie ancora con false', async () => {
  const s = serieDalDicomdir('RV', 5, 0)
  serie('ALTRA', 2)
  await apriNelRiquadro('RV')
  const attesa = ensureSeriesLoaded(s)
  inSospeso.shift()?.()
  await new Promise((r) => setTimeout(r, 0))
  await showSeriesInViewport('vp-1', 'ALTRA')
  assert.equal(await conLimite(attesa), false)
  stopSeriesPass()
  await sciogliTutte()
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (e) {
    falliti++
    console.log(`FAIL ${nome}\n     ${(e as Error).message}`)
  } finally {
    resetSeriesPasses()
    solleva = false
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
