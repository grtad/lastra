// «Chiudi un solo studio». Ogni passo comincia e finisce ad app vuota e chiama `closeStudy` dall'API,
// come la crocetta.
//
// Con una `closeStudy` **ingenua** (che toglie lo studio da indice e sidebar e nient'altro) i passi
// devono uscire `FALLITO` sui controlli attesi, e il verificatore lo controlla con `--rossi-attesi`;
// fra la chiusura ingenua e quella vera cambia solo il corpo di `closeStudy`.
//
// Formato delle righe d'esito, fisso perché il verificatore le confronta alla lettera:
// `TAG: <che cosa>[ — non superati: a; b][ — precondizioni mancate: p] (OK|FALLITO)`. Una
// precondizione mancata dice che il passo non ha provocato ciò che voleva provare: con quella riga
// un rosso non vale. I numeri che cambiano da un giro all'altro stanno nelle righe `misura …`.
import { cache, getShouldUseCPURendering, imageLoader, setUseCPURendering, utilities as csUtils, type Types } from '@cornerstonejs/core'
import { AngleTool, annotation, LengthTool, ReferenceLinesTool, state as csToolsState, SynchronizerManager, ToolGroupManager, utilities as csToolsUtils, ZoomTool } from '@cornerstonejs/tools'
import { chiusuraGlobaleInCorso, chiusuraStudioPossibile, closeAll, closeStudy, ingressoAmmesso, radiceInUso, loadDirectory, numeroIngressiInVolo, openMedia, openPath } from '../app'
import { showSeriesInViewport } from '../viewer/display'
import { getEngine, postoDelMotore } from '../viewer/engine'
import { MPR_IDS, setActiveViewport, setStackLayout } from '../viewer/layout'
import { enterMpr, exitMpr, ingressiMpr, volumeIdFor } from '../viewer/mpr'
import { setPrimaryTool, TG_MPR, TG_STACK, toggleCrosshairs, toggleReferenceLines } from '../viewer/tools'
import { numeroVociSospese, proprietariDi } from '../viewer/appartenenza'
import { contaMisure } from '../viewer/annotations'
import { cancelloConsegnaReferto, richiediReferto, rilasciaConsegnaReferto } from '../ui/sidebar'
import { inventarioPerId } from '../viewer/sessione-dati'
import { provaOperazioni } from '../viewer/operazioni'
import { manopoleProtocolloRenderer, preparaProtocollo, statoProtocollo, TEMPO_ESITO_CHIUSURA_MS } from '../viewer/protocollo'
import { avvisoFissoAttuale, clearStatus, on, setStatus, state } from '../viewer/state'
import { toggleAllineamento } from '../viewer/allineamento'
import { toggleSync } from '../viewer/sync'
import { statoMiniature } from '../ui/thumbnails'
import type { DocumentEvent } from '../../../preload'
import type { SeriesInfo, StudyInfo } from '../types'
import type { Contesto } from './contesto'
import { runUi } from '../ui/async'
import { datiCoperti } from '../ui/copertura'
import { exportViewportsArea } from '../viewer/screenshot'
import { t, tn } from '../../../shared/testi'
import { creaBanco, type Controlli, type Esito } from './banco'
import { controlloEsportaRicarica } from './scenari-esporta'
import { provaChiusura, provaChiusuraStudio } from '../viewer/sessione-stato'
import { armaCancelloParser, disarmaCancelliLocali, gestiTrattenuti, percorsoDi, registraBarra, rotella } from './scenari-chiusura-dati'
import { addMeasurement, cameraDi, dragFrom, dragTasto, fotogramma, shot, sleep, stessaCamera, waitVolumeLoaded } from './util'

// Il banco dei passi è in `banco.ts`: qui le precondizioni mancate stanno a parte dai `mancati`, e la
// riga d'esito le dice. Gli aiuti e la pulizia dei passi stanno più sotto, dove il banco li chiama.
const banco = creaBanco({
  precondizioniFraMancati: false,
  ripulisci: async () => {
    // Stato pulito per il passo successivo, qualunque cosa sia successa: un rosso non lascia
    // cancelli chiusi né studi aperti.
    disarmaCancelliLocali()
    rilasciaConsegnaReferto()
    await cancello('rilascia')
    await cancello('rilascia', 'scan-start')
    await cancello('rilascia', 'dicomfs-lettura')
    await cancello('rilascia', 'dicomfs-pezzo')
    await window.api.autorunManopola('sogliaStream', 0)
    await window.api.autorunManopola('scansioniDaFallire', 0)
    await window.api.autorunManopola('radiciDisco', null)
    await cancello('rilascia', 'apri-cd')
    await cancello('rilascia', 'close-study')
    await cancello('rilascia', 'close-study-dopo')
    await cancello('rilascia', 'close-all-prima')
    await cancello('rilascia', 'close-all-dopo')
    if (state.studies.length > 0 || state.layout !== '1x1' || state.scans.size > 0) await closeAll().catch(() => undefined)
    cache.purgeCache()
    ripristinaIngresso()
  },
  imposta: (nome, valore) => manopola(nome, valore),
  chiudiTuttoDopoRosso: true
})
const { chiudi: chiudiControlli, guasto, passo } = banco
export const filtraPassiChiusuraStudio = banco.filtra

// ---------------------------------------------------------------------------------------------
// Aiuti

async function finche(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const t0 = performance.now()
  while (performance.now() - t0 < ms) {
    if (await cond()) return true
    await sleep(15)
  }
  return false
}

const cancello = (cmd: string, nome?: string): Promise<unknown> => window.api.autorunCancello(cmd, nome)

/**
 * Le cartelle dell'autorun (`testdata`, `testdata2`) sono già autorizzate dal banco: si aprono come negli
 * scenari della chiusura dei dati.
 */
async function apri(dir: string): Promise<void> {
  await window.api.autorunAllow()
  await loadDirectory(dir)
}

const miniatureFerme = (): Promise<boolean> =>
  finche(() => {
    const tele = [...document.querySelectorAll<HTMLCanvasElement>('#study-list canvas[data-image-id]')]
    const disegnate = tele.length > 0 && tele.every((c) => c.dataset.thumbReady === '1' || c.classList.contains('thumb-error'))
    return disegnate && statoMiniature().attive === 0 && statoMiniature().coda === 0
  }, 15000)

/** Lo studio aperto da una cartella: quello le cui istanze stanno sotto `dir`. */
function studioDi(dir: string): StudyInfo | undefined {
  return state.studies.find((s) => s.series.some((se) => se.instances.some((i) => i.filePath.startsWith(dir + '/'))))
}

const idsDello = (studio: StudyInfo): string[] => studio.series.flatMap((s) => s.imageIds)
const volumiDello = (studio: StudyInfo): string[] => studio.series.map((s) => volumeIdFor(s.seriesInstanceUID))

/** Le voci dello studio nelle memorie: cache immagini, volumi, `CacheData` (il provider calibrato è un controllo a parte). */
function vociDello(ids: string[], volumi: string[]): { voci: number; calibrate: number } {
  const inv = inventarioPerId(ids, volumi)
  return { voci: inv.vociCacheData + inv.immagini + inv.volumi, calibrate: inv.calibrate }
}

/** `dicomfs://<chiave>/<percorso>` del file di un'istanza, senza query. */
function urlDi(imageId: string, filePath: string): string {
  const chiave = /^wadouri:dicomfs:\/\/([^/]+)\//.exec(imageId)?.[1] ?? ''
  return `dicomfs://${chiave}/${encodeURIComponent(filePath)}`
}
async function stato(url: string): Promise<number> {
  try {
    return (await fetch(url)).status
  } catch {
    return -1
  }
}
/** Lo stato HTTP del primo file dello studio. */
async function statoDelPrimo(studio: StudyInfo): Promise<number> {
  const inst = studio.series[0]?.instances[0]
  return inst ? stato(urlDi(inst.imageId, inst.filePath)) : -1
}

const lunghezze = (): string[] =>
  annotation.state
    .getAllAnnotations()
    .filter((a) => a.metadata?.toolName === LengthTool.toolName)
    .map((a) => a.annotationUID as string)

const stackVp = (id: string): Types.IStackViewport | undefined => getEngine().getViewport(id) as Types.IStackViewport | undefined

async function mostra(vpId: string, seriesUID: string): Promise<boolean> {
  await showSeriesInViewport(vpId, seriesUID)
  return finche(() => stackVp(vpId)?.getCornerstoneImage?.() !== undefined, 15000)
}

// Gli esiti del referto, da quando lo scenario parte.
const eventiReferto: DocumentEvent[] = []
let ascoltoReferto = false
function ascoltaReferto(): void {
  if (ascoltoReferto) return
  ascoltoReferto = true
  window.api.onDocumentEvent((e) => eventiReferto.push(e))
}
const contaReferto = (tipo: DocumentEvent['esito']): number => eventiReferto.filter((e) => e.esito === tipo).length

// I dati della coppia (`testdata-coppia`, `npm run make-testdata-chiusura`): X e Y
// sotto la stessa radice. Si aprono con `openPath`, come una cartella scelta dall'utente, e lo
// studio si sceglie per UID perché la cartella non lo distingue.
const UID_COPPIA = '1.2.826.0.1.3680043.9999.8'
const STUDIO_X = `${UID_COPPIA}.1.1`
const STUDIO_Y = `${UID_COPPIA}.2.1`
const coppiaDi = (dir: string): string => dir.replace(/testdata$/, 'testdata-coppia')
const studioPerUid = (uid: string): StudyInfo | undefined => state.studies.find((s) => s.studyInstanceUID === uid)
/** La serie dello studio i cui file stanno in `sottocartella` (relativa alla radice della coppia). */
const serieIn = (studio: StudyInfo, sottocartella: string): SeriesInfo | undefined =>
  studio.series.find((se) => se.instances.some((i) => i.filePath.includes(`/${sottocartella}/`)))

/**
 * Le chiavi d'apertura con la loro cartella, da `scan-progress`: la deduplica per SOP fa sì che
 * nessun imageId porti la chiave di una seconda apertura della stessa cartella, che va presa qui.
 */
const radiciDelleChiavi = new Map<string, string>()
let ascoltoChiavi = false
function ascoltaChiavi(): void {
  if (ascoltoChiavi) return
  ascoltoChiavi = true
  on('scan-progress', (id) => {
    const s = typeof id === 'string' ? state.scans.get(id) : undefined
    if (s) radiciDelleChiavi.set(id as string, s.dir)
  })
}
const chiaviDi = (radice: string): string[] => [...radiciDelleChiavi].filter(([, r]) => r === radice).map(([k]) => k)
/** Apre la coppia e restituisce la chiave nuova (quella di questa apertura). */
async function apriCoppia(coppia: string): Promise<string | undefined> {
  ascoltaChiavi()
  const prima = new Set(chiaviDi(coppia))
  await openPath(coppia)
  return chiaviDi(coppia).find((k) => !prima.has(k))
}
const urlFile = (chiave: string, assoluto: string): string => `dicomfs://${chiave}/${encodeURIComponent(assoluto)}`

/** Le righe in basso a sinistra del riquadro (numero d'immagine, badge dell'allineamento). */
async function righeBl(id: string): Promise<string[]> {
  await fotogramma()
  await fotogramma()
  await sleep(150)
  return [...document.querySelectorAll(`.cell[data-viewport-id="${id}"] .ov-bl > div`)].map((d) => d.textContent ?? '')
}
const indiceDi = (id: string): number => stackVp(id)?.getCurrentImageIdIndex() ?? -1
const tutteLeAnnotazioni = (): string[] => annotation.state.getAllAnnotations().map((a) => a.annotationUID as string)
/** Le sole misure (Length e Probe): le repere sono annotazioni anch'esse e vanno e vengono da sole. */
const misureLP = (): string[] =>
  annotation.state
    .getAllAnnotations()
    .filter((a) => a.metadata?.toolName === LengthTool.toolName || a.metadata?.toolName === 'Probe')
    .map((a) => a.annotationUID as string)
const elementoDi = (id: string): HTMLDivElement => (getEngine().getViewport(id) as unknown as { element: HTMLDivElement }).element
const centroDi = (el: HTMLElement): [number, number] => {
  const r = el.getBoundingClientRect()
  return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]
}
/** Un tasto premuto nel riquadro: Cornerstone ascolta `keydown` sull'elemento e `keyup` sul documento. */
async function premi(el: HTMLElement, key: string): Promise<void> {
  el.focus()
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await sleep(50)
  document.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }))
  await sleep(150)
}
interface StoricoInterno {
  canUndo: boolean
  canRedo: boolean
  redo(): void
  undo(): void
}
// CS-AGGANCIO(50): lo storico annulla/ripeti globale di Cornerstone
const storico = (): StoricoInterno => csUtils.HistoryMemo.DefaultHistoryMemo as unknown as StoricoInterno

// ---------------------------------------------------------------------------------------------
// Passi

/**
 * `-BASE`: `testdata` e `testdata2` in 1×2, una Length per riquadro, «Sincronizza» acceso, referto
 * di `testdata` aperto; chiude `testdata2`. Controlli attesi: 403 per lo studio chiuso, riquadro
 * vuoto, misure tolte, inventario a zero, finestra del referto chiusa.
 */
async function controlloBase(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const resta = studioDi(dir)
  const chiuso = studioDi(dir2)
  if (!resta || !chiuso) return guasto('due studi aperti')
  await setStackLayout('1x2')
  const vistoA = await mostra('vp-1', resta.series[0].seriesInstanceUID)
  const vistoB = await mostra('vp-2', chiuso.series[0].seriesInstanceUID)
  addMeasurement(LengthTool.toolName, 'vp-1', [[40, 40], [120, 90]])
  addMeasurement(LengthTool.toolName, 'vp-2', [[40, 40], [120, 90]])
  const misurePrima = lunghezze()
  const idsChiusoPrima = new Set(idsDello(chiuso))
  const misuraDelChiuso = misurePrima.find((uid) => idsChiusoPrima.has(annotation.state.getAnnotation(uid)?.metadata?.referencedImageId ?? ''))
  if (!state.syncEnabled) toggleSync()

  ascoltaReferto()
  const referto = resta.documenti[0]
  const aperte0 = contaReferto('aperta')
  const apertura = referto ? await window.api.openDocument(referto.chiave, referto.filePath) : null
  const refertoAperto = apertura?.esito === 'aperta' && (await finche(() => contaReferto('aperta') > aperte0, 8000))

  // Fotografia di ciò che deve restare.
  const lista = document.getElementById('study-list')
  // Per UID dello studio: i due studi di prova hanno lo stesso paziente (FANTOCCIO^TEST), e per nome
  // la ricerca trovava la card dello studio poi chiuso.
  const cardDello = (s: StudyInfo): Element | null =>
    [...(lista?.children ?? [])].find((c) => (c as HTMLElement).dataset.studyUid === s.studyInstanceUID) ?? null
  const cardPrima = cardDello(resta)
  const telePrima = cardPrima ? [...cardPrima.querySelectorAll<HTMLCanvasElement>('canvas[data-image-id]')] : []
  const prontePrima = telePrima.map((c) => c.dataset.thumbReady ?? '')
  const vp1 = stackVp('vp-1')
  const indicePrima = vp1?.getCurrentImageIdIndex()
  const voiPrima = JSON.stringify(vp1?.getProperties().voiRange)
  const cameraPrima = cameraDi('vp-1')
  const idsChiuso = idsDello(chiuso)
  const volumiChiuso = volumiDello(chiuso)
  const inventarioPrima = vociDello(idsChiuso, volumiChiuso)
  const idsResta = idsDello(resta)
  const calibrateRestaPrima = vociDello(idsResta, []).calibrate
  const chiusePrima = contaReferto('chiusa')

  const risultato = await closeStudy(chiuso)
  await sleep(300)

  const chiuseDopo = await finche(() => contaReferto('chiusa') > chiusePrima, 2000)
  const cardDopo = cardDello(resta)
  const teleDopo = cardDopo ? [...cardDopo.querySelectorAll<HTMLCanvasElement>('canvas[data-image-id]')] : []
  const cardIntatta =
    cardPrima !== null &&
    cardDopo === cardPrima &&
    teleDopo.length === telePrima.length &&
    teleDopo.every((c, i) => c === telePrima[i] && (c.dataset.thumbReady ?? '') === prontePrima[i])
  const vp2 = stackVp('vp-2')
  const riquadroVuoto = !state.assignments.has('vp-2') && (vp2?.getImageIds?.().length ?? 0) === 0
  const vp1Dopo = stackVp('vp-1')
  const vp1Invariato =
    vp1Dopo?.getCurrentImageIdIndex() === indicePrima &&
    JSON.stringify(vp1Dopo?.getProperties().voiRange) === voiPrima &&
    stessaCamera(cameraDi('vp-1'), cameraPrima)
  const misureDopo = lunghezze()
  const inventarioDopo = vociDello(idsChiuso, volumiChiuso)
  const calibrateRestaDopo = vociDello(idsResta, []).calibrate
  const statoChiuso = await statoDelPrimo(chiuso)
  const statoResta = await statoDelPrimo(resta)
  const focoVivo = document.activeElement === null || document.activeElement.isConnected
  await shot('22-studio-chiuso')

  return chiudiControlli(
    [
      ['due riquadri mostrati', vistoA && vistoB, 'pre'],
      ['una Length per riquadro', misurePrima.length === 2 && misuraDelChiuso !== undefined, 'pre'],
      ['referto aperto', refertoAperto, 'pre'],
      ['memorie dello studio da chiudere popolate', inventarioPrima.voci > 0, 'pre'],
      // Lo studio chiuso qui non ha voci calibrate: la pulizia si prova in `-RADICE`.
      ['provider calibrato con lo studio rimasto', calibrateRestaPrima > 0, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['403 per lo studio chiuso', statoChiuso === 403],
      ['200 per lo studio rimasto', statoResta === 200],
      ['riquadro dello studio chiuso vuoto', riquadroVuoto],
      ['riquadro rimasto invariato', vp1Invariato],
      ['misure dello studio chiuso tolte', misureDopo.length === 1 && misuraDelChiuso !== undefined && !misureDopo.includes(misuraDelChiuso)],
      ['inventario per id a zero', inventarioDopo.voci === 0],
      ['provider calibrato senza lo studio chiuso', inventarioDopo.calibrate === 0],
      ['provider calibrato dello studio rimasto invariato', calibrateRestaDopo === calibrateRestaPrima],
      ['card dello studio rimasto intatta', cardIntatta],
      ['chip senza la cartella chiusa', !state.loadedDirs.includes(dir2)],
      ['finestra del referto chiusa', chiuseDopo],
      ['fuoco su un elemento vivo', focoVivo]
    ],
    {
      statoChiuso, statoResta, inventarioPrima, inventarioDopo, calibrateResta: [calibrateRestaPrima, calibrateRestaDopo], misure: [misurePrima.length, misureDopo.length], risultato,
      card: { prima: cardPrima !== null, stessa: cardDopo === cardPrima, tele: [telePrima.length, teleDopo.length], pronte: [prontePrima.join(''), teleDopo.map((c) => c.dataset.thumbReady ?? '').join('')], stesseTele: teleDopo.filter((c, i) => c === telePrima[i]).length }
    }
  )
}

/** La serie volumetrica più grande dello studio: quella che entra in MPR. */
function volumetricaDi(studio: StudyInfo): string | undefined {
  return [...studio.series].filter((s) => s.isVolumetric).sort((a, b) => b.imageIds.length - a.imageIds.length)[0]?.seriesInstanceUID
}
/** Quali riquadri mostrano un'immagine fra questi id. */
const riquadriCon = (ids: Set<string>): string[] =>
  getEngine()
    .getViewports()
    .filter((vp) => {
      const s = vp as Types.IStackViewport
      return typeof s.getImageIds === 'function' && s.getImageIds().some((id) => ids.has(id))
    })
    .map((vp) => postoDelMotore(vp.id))

/** `-MPR-SUA`: MPR di una serie di X, poi chiude X. */
async function controlloMprSua(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const x = studioDi(dir)
  const y = studioDi(dir2)
  const uid = x && volumetricaDi(x)
  if (!x || !y || !uid) return guasto('due studi aperti, X con una serie volumetrica')
  setStackLayout('1x2')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  await mostra('vp-2', y.series[0].seriesInstanceUID)
  const serieMpr = state.seriesByUID.get(uid)
  const primaDiEntrare = { layout: state.layout, completa: serieMpr?.complete, geometria: serieMpr?.geometry }
  await enterMpr(uid)
  const volumeId = volumeIdFor(uid)
  const layoutEntrato = state.layout
  const caricato = state.layout === 'mpr' && (await waitVolumeLoaded(volumeId, 30000))
  const mprUidEntrato = state.mprSeriesUID === uid
  const idsX = new Set(idsDello(x))
  const risultato = await closeStudy(x)
  await sleep(300)
  return chiudiControlli(
    [
      // Letto prima della chiusura: dopo, `mprSeriesUID` è nullo per disegno.
      ['MPR di X entrata con il volume', caricato && mprUidEntrato, 'pre'],
      ['layout precedente', state.layout === '1x2'],
      ['mprSeriesUID nullo', state.mprSeriesUID === null],
      ['volume fuori dalla cache', cache.getVolume(volumeId) === undefined],
      ['synchronizer a zero', SynchronizerManager.getAllSynchronizers().length === 0 || !state.syncEnabled],
      ['X non rimostrato', riquadriCon(idsX).length === 0]
    ],
    { layout: state.layout, risultato, primaDiEntrare, layoutEntrato, caricato, mprUidEntrato }
  )
}

const centroCrosshair = (): number[] | undefined => {
  const istanza = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance('Crosshairs') as unknown as { toolCenter?: ArrayLike<number> } | undefined
  return istanza?.toolCenter ? Array.from(istanza.toolCenter) : undefined
}

/** `-MPR-ALTRUI`: MPR di Y con il crosshair spostato, X in un riquadro a stack del layout di prima; chiude X. */
async function controlloMprAltrui(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  const uid = y && volumetricaDi(y)
  if (!x || !y || !uid) return guasto('due studi aperti, Y con una serie volumetrica')
  setStackLayout('1x2')
  await mostra('vp-1', y.series[0].seriesInstanceUID)
  const xMostrato = await mostra('vp-2', x.series[0].seriesInstanceUID)
  await enterMpr(uid)
  const caricato = state.layout === 'mpr' && (await waitVolumeLoaded(volumeIdFor(uid), 30000))
  // Il centro del crosshair si sposta dal suo valore iniziale, come dopo un gesto dell'utente.
  const istanza = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance('Crosshairs') as unknown as
    | { toolCenter?: ArrayLike<number>; setToolCenter?: (c: number[], silenzioso?: boolean) => void }
    | undefined
  const c0 = centroCrosshair() ?? [0, 0, 0]
  istanza?.setToolCenter?.([c0[0] + 7, c0[1] - 5, c0[2] + 3])
  await sleep(200)
  const centroPrima = centroCrosshair()
  const camerePrima = MPR_IDS.map((id) => cameraDi(id))
  const risultato = await closeStudy(x)
  await sleep(300)
  const attori = MPR_IDS.filter((id) => (getEngine().getViewport(id)?.getActors().length ?? 0) > 0).length
  const centroDopo = centroCrosshair()
  return chiudiControlli(
    [
      ['X in un riquadro a stack prima dell\'MPR', xMostrato, 'pre'],
      ['MPR di Y entrata con il volume e il crosshair spostato', caricato && centroPrima !== undefined && JSON.stringify(centroPrima) !== JSON.stringify(c0), 'pre'],
      ['ancora MPR', state.layout === 'mpr' && state.mprSeriesUID === uid],
      ['attori 3 su 3', attori === 3],
      ['camere invariate', MPR_IDS.every((id, i) => stessaCamera(cameraDi(id), camerePrima[i]))],
      ['centro del crosshair invariato', JSON.stringify(centroDopo) === JSON.stringify(centroPrima)]
    ],
    { attori, risultato }
  )
}

const statoZoom = (): { pos: number[] | undefined; dir: number[] | undefined } => {
  const z = ToolGroupManager.getToolGroup(TG_STACK)?.getToolInstance(ZoomTool.toolName) as unknown as
    | { initialMousePosWorld?: ArrayLike<number>; dirVec?: ArrayLike<number> }
    | undefined
  return {
    pos: z?.initialMousePosWorld ? Array.from(z.initialMousePosWorld) : undefined,
    dir: z?.dirVec ? Array.from(z.dirVec) : undefined
  }
}
const azzerato = (v: number[] | undefined): boolean => v === undefined || v.every((x) => x === 0)

/**
 * `-MPR-USCITA`: MPR di X con il crosshair spostato e uno
 * zoom col destro sul piano assiale, ritorno a stack, poi X chiuso. Al gesto X non è più in MPR,
 * ma il gruppo MPR tiene ancora centro del crosshair e vettori dello zoom in coordinate di X.
 */
async function controlloMprUscita(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const x = studioDi(dir)
  const y = studioDi(dir2)
  const uid = x && volumetricaDi(x)
  if (!x || !y || !uid) return guasto('due studi aperti, X con una serie volumetrica')
  setStackLayout('1x2')
  await mostra('vp-2', y.series[0].seriesInstanceUID)
  await enterMpr(uid)
  const caricato = state.layout === 'mpr' && (await waitVolumeLoaded(volumeIdFor(uid), 30000))
  const istanza = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance('Crosshairs') as unknown as
    | { setToolCenter?: (c: number[], silenzioso?: boolean) => void }
    | undefined
  const c0 = centroCrosshair() ?? [0, 0, 0]
  istanza?.setToolCenter?.([c0[0] + 7, c0[1] - 5, c0[2] + 3])
  const elA = elementoDi('mpr-axial')
  await dragTasto(elA, 2, Math.round(elA.clientWidth * 0.3), Math.round(elA.clientHeight * 0.3), 0, Math.round(elA.clientHeight * 0.1))
  const zoomMpr = (): { pos: number[] | undefined; dir: number[] | undefined } => {
    const z = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance(ZoomTool.toolName) as unknown as
      | { initialMousePosWorld?: ArrayLike<number>; dirVec?: ArrayLike<number> }
      | undefined
    return { pos: z?.initialMousePosWorld ? Array.from(z.initialMousePosWorld) : undefined, dir: z?.dirVec ? Array.from(z.dirVec) : undefined }
  }
  const centroInMpr = centroCrosshair()
  const zoomInMpr = zoomMpr()
  exitMpr()
  await finche(() => state.layout !== 'mpr', 5000)
  const centroFuori = centroCrosshair()
  const risultato = await closeStudy(x)
  await sleep(300)
  const centroDopo = centroCrosshair()
  const zoomDopo = zoomMpr()
  return chiudiControlli(
    [
      ['MPR di X entrata, crosshair spostato e zoom trascinato (punto e direzione)', caricato && !azzerato(centroInMpr) && zoomInMpr.pos !== undefined && !azzerato(zoomInMpr.pos) && zoomInMpr.dir !== undefined && !azzerato(zoomInMpr.dir), 'pre'],
      ['uscita dall\'MPR prima della chiusura, crosshair ancora su X', state.layout !== 'mpr' && !azzerato(centroFuori), 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['centro del crosshair azzerato', azzerato(centroDopo)],
      ['Zoom del gruppo MPR azzerato', azzerato(zoomDopo.pos) && azzerato(zoomDopo.dir)]
    ],
    { centroDopo, zoomDopo, risultato }
  )
}

/** `-ZOOM`: zoom col destro su X, gesto finito; chiude X restando in stack. */
async function controlloZoom(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  setStackLayout('1x2')
  await mostra('vp-1', y.series[0].seriesInstanceUID)
  await mostra('vp-2', x.series[0].seriesInstanceUID)
  const elX = getEngine().getViewport('vp-2')?.element as HTMLElement
  await dragTasto(elX, 2, Math.round(elX.clientWidth * 0.3), Math.round(elX.clientHeight * 0.3), 0, Math.round(elX.clientHeight * 0.1))
  await sleep(300)
  const dopoGesto = statoZoom()
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopoChiusura = statoZoom()
  const elY = getEngine().getViewport('vp-1')?.element as HTMLElement
  await dragTasto(elY, 2, Math.round(elY.clientWidth * 0.6), Math.round(elY.clientHeight * 0.6), 0, Math.round(elY.clientHeight * 0.1))
  await sleep(300)
  const suY = statoZoom()
  return chiudiControlli(
    [
      ['gesto di zoom su X registrato nello strumento', !azzerato(dopoGesto.pos) && !azzerato(dopoGesto.dir), 'pre'],
      ['Zoom del gruppo stack azzerato', azzerato(dopoChiusura.pos) && azzerato(dopoChiusura.dir)],
      ['lo zoom su Y parte dal punto nuovo', !azzerato(suY.pos) && JSON.stringify(suY.pos) !== JSON.stringify(dopoGesto.pos)]
    ],
    { risultato }
  )
}

/** `-POI-CHIUDI`: dopo una chiusura di studio, «Chiudi». */
async function controlloPoiChiudi(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const resta = studioDi(dir)
  const chiuso = studioDi(dir2)
  if (!resta || !chiuso) return guasto('due studi aperti')
  await mostra('vp-1', resta.series[0].seriesInstanceUID)
  const tutti = [...idsDello(resta), ...idsDello(chiuso)]
  const volumi = [...volumiDello(resta), ...volumiDello(chiuso)]
  const prima = vociDello(tutti, volumi)
  const radiciPrima = radiceInUso(dir) && radiceInUso(dir2)
  await closeStudy(chiuso)
  // «Chiudi» azzera comunque le radici, quindi il rilascio si guarda anche prima di lui.
  const rilasciata = !radiceInUso(dir2) && radiceInUso(dir)
  await closeAll()
  await sleep(300)
  const libere = !radiceInUso(dir) && !radiceInUso(dir2)
  const card = document.querySelectorAll('#study-list .study-card').length
  const dopo = vociDello(tutti, volumi)
  return chiudiControlli(
    [
      ['memorie popolate prima', prima.voci > 0, 'pre'],
      ['le due cartelle in uso prima', radiciPrima, 'pre'],
      ['chiuso lo studio, la sua cartella non è più in uso e l\'altra sì', rilasciata],
      ['dopo «Chiudi» nessuna cartella in uso', libere],
      ['tutto 403', (await statoDelPrimo(resta)) === 403 && (await statoDelPrimo(chiuso)) === 403],
      ['sidebar vuota', state.studies.length === 0 && card === 0],
      ['inventario a zero', dopo.voci === 0 && dopo.calibrate === 0]
    ],
    { prima, dopo, card }
  )
}

const SOGLIA_HEAP_MB = 2
const CICLI = 10
const gc = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    ;(globalThis as { gc?: () => void }).gc?.()
    await sleep(60)
  }
}
const heapMB = (): number =>
  Math.round(((performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1048576) * 10) / 10

/** `-MEMORIA`: dieci cicli, `testdata` aperto e lo studio grande aperto e chiuso ogni volta. */
async function controlloMemoria(dir: string, dirBig: string): Promise<Esito> {
  await apri(dir)
  const righe: Array<{ voci: number; calibrate: number; heap: number; aperto: boolean }> = []
  for (let i = 1; i <= CICLI; i++) {
    await apri(dirBig)
    const grande = studioDi(dirBig)
    if (!grande) {
      righe.push({ voci: -1, calibrate: -1, heap: heapMB(), aperto: false })
      continue
    }
    await mostra('vp-1', volumetricaDi(grande) ?? grande.series[0].seriesInstanceUID)
    const ids = idsDello(grande)
    const volumi = volumiDello(grande)
    const popolato = vociDello(ids, volumi).voci > 0
    await closeStudy(grande)
    await sleep(200)
    await gc()
    const inv = vociDello(ids, volumi)
    righe.push({ ...inv, heap: heapMB(), aperto: popolato })
  }
  const crescita = Math.round((righe[righe.length - 1].heap - righe[1].heap) * 10) / 10
  return chiudiControlli(
    [
      ['gc disponibile (--expose-gc)', typeof (globalThis as { gc?: unknown }).gc === 'function', 'pre'],
      ['a ogni ciclo lo studio grande aperto e in memoria', righe.every((r) => r.aperto), 'pre'],
      ['voci dello studio grande a zero', righe.every((r) => r.voci === 0)],
      ['heap stabile dal ciclo 2 in poi', crescita <= SOGLIA_HEAP_MB]
    ],
    { crescitaMB: crescita, cicli: righe.map((r) => `${r.voci}/${r.calibrate}/${r.heap}`) }
  )
}

/** Esito di una promessa entro un tempo, senza lasciarla appesa nel passo. */
async function entroMs(p: Promise<unknown>, ms: number): Promise<boolean> {
  let fatto = false
  p.then(
    () => (fatto = true),
    () => (fatto = true)
  )
  return finche(() => fatto, ms)
}

/** `-CONTATORI`: «Chiudi» durante un ingresso in MPR e durante un'apertura trattenuti; poi ingressi nuovi. */
async function controlloContatori(dir: string, dir2: string): Promise<Esito> {
  // 1. «Chiudi» con un ingresso in MPR fermo alla lettura.
  await apri(dir)
  await miniatureFerme()
  const x = studioDi(dir)
  const uid = x && volumetricaDi(x)
  if (!uid) return guasto('studio con una serie volumetrica')
  await cancello('on')
  const ingresso = enterMpr(uid)
  const mprFermo = await finche(async () => ingressiMpr.size === 1 && ((await cancello('stato')) as { inAttesa: number }).inAttesa > 0, 15000)
  await closeAll()
  await cancello('rilascia')
  const mprFinito = await entroMs(ingresso, 20000)

  // 2. «Chiudi» con un'apertura ferma all'avvio della scansione.
  await window.api.autorunAllow()
  await cancello('on', 'scan-start')
  const apertura = openPath(dir)
  // `openPath` e il caricamento che chiama sono due ingressi annidati, ognuno con il suo id.
  const aperturaFerma = await finche(async () => numeroIngressiInVolo() > 0 && ((await cancello('stato', 'scan-start')) as { inAttesa: number }).inAttesa > 0, 15000)
  await closeAll()
  await cancello('rilascia', 'scan-start')
  const aperturaFinita = await entroMs(apertura, 20000)

  // 3. A riposo: due studi, nessun ingresso in volo, crocetta accesa.
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const studio = state.studies[0]
  const riposo = ingressiMpr.size === 0 && numeroIngressiInVolo() === 0 && chiusuraStudioPossibile(studio)

  // 4. Un ingresso nuovo trattenuto la spegne, il rilascio la riaccende.
  await cancello('on', 'scan-start')
  const nuovo = openPath(dir2)
  const spenta = await finche(async () => !chiusuraStudioPossibile(studio) && ((await cancello('stato', 'scan-start')) as { inAttesa: number }).inAttesa > 0, 15000)
  await cancello('rilascia', 'scan-start')
  await entroMs(nuovo, 20000)
  const riaccesa = await finche(() => chiusuraStudioPossibile(studio), 15000)
  return chiudiControlli(
    [
      ['ingresso in MPR fermo alla lettura', mprFermo, 'pre'],
      ['apertura ferma all\'avvio della scansione', aperturaFerma, 'pre'],
      ['ingressi trattenuti conclusi dopo il rilascio', mprFinito && aperturaFinita],
      ['a riposo nessun ingresso in volo e crocetta accesa', riposo],
      ['un ingresso nuovo trattenuto la spegne', spenta],
      ['il suo rilascio la riaccende', riaccesa]
    ],
    { mprIn: ingressiMpr.size, inVolo: numeroIngressiInVolo() }
  )
}

// --- Letture in volo -------------------------------------------------------------------------

interface Trattenuta {
  stato: number
  percorso: string
}
const trattenuteNelMain = async (nome = 'dicomfs'): Promise<Trattenuta[]> => ((await cancello('stato', nome)) as { trattenute: Trattenuta[] }).trattenute
const fermaNelMain = async (imageId: string, stato = 200): Promise<boolean> =>
  (await trattenuteNelMain()).some((x) => x.percorso === percorsoDi(imageId) && x.stato === stato)
const avvisiIn = (righe: string[]): string[] => righe.filter((r) => r !== '' && r !== righe[0])

/** Un id della serie che nessuna memoria ha ancora: la sua lettura passerà davvero dal main. */
function idMaiLetto(studio: StudyInfo, n = 0): string | undefined {
  const liberi = idsDello(studio).filter((id) => inventarioPerId([id]).vociCacheData === 0 && !cache.getImageLoadObject(id))
  return liberi[n]
}

/** Esito di una promessa entro un tempo: `risolta`, `rigettata (status N)`, `rigettata (…)`, `pendente`. */
async function esitoEntro(p: Promise<unknown>, ms: number): Promise<string> {
  let esitoP = 'pendente'
  let nota = ''
  p.then(
    () => (esitoP = 'risolta'),
    (e: unknown) => {
      esitoP = 'rigettata'
      const x = ((e as { error?: unknown })?.error ?? e) as { status?: unknown; message?: unknown }
      nota = typeof x?.status === 'number' ? `status ${x.status}` : String(x?.message ?? e).slice(0, 80)
    }
  )
  await finche(() => esitoP !== 'pendente', ms)
  return nota ? `${esitoP} (${nota})` : esitoP
}

/**
 * `-IN-VOLO`: due letture di X ferme nel main a 200 già deciso (la pila di un riquadro e una lettura
 * del loader); chiude X; memorie e loader **prima** del rilascio, poi rilascia.
 */
async function controlloInVolo(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  setStackLayout('1x2')
  await mostra('vp-1', y.series[0].seriesInstanceUID)
  const postiPrima = statoMiniature().attive
  const daLeggere = idMaiLetto(x, 1)
  const serieX = x.series.find((s) => s.imageIds.some((id) => inventarioPerId([id]).vociCacheData === 0)) ?? x.series[0]
  if (!daLeggere) return guasto('un\'immagine di X mai letta')
  const barraReg = registraBarra()
  // Le miniature hanno messo in cache la loro immagine: si svuota la cache delle immagini (i
  // metadati restano), così anche la prima immagine della pila passa dal main.
  cache.purgeCache()
  await cancello('on')
  void showSeriesInViewport('vp-2', serieX.seriesInstanceUID)
  const lettura = imageLoader.loadAndCacheImage(daLeggere)
  lettura.catch(() => undefined)
  const ferme = await finche(async () => {
    const t = await trattenuteNelMain()
    return (await fermaNelMain(daLeggere)) && t.filter((r) => idsDello(x).some((id) => percorsoDi(id) === r.percorso)).length >= 2
  }, 10000)
  const trattenute = (await trattenuteNelMain()).length
  const idsX = idsDello(x)
  const volumiX = volumiDello(x)
  const risultato = await closeStudy(x)
  const primaDelRilascio = vociDello(idsX, volumiX)
  await cancello('rilascia')
  const promessa = await esitoEntro(lettura, 5000)
  await sleep(500)
  const dopoIlRilascio = vociDello(idsX, volumiX)
  // Il messaggio di chiusura riuscita non è un avviso, e la prova non lo conta.
  const avvisi = avvisiIn(barraReg.ferma()).filter((r) => r !== tn('stato.unoStudioChiuso', state.studies.length))
  const posti = await finche(() => statoMiniature().attive === postiPrima, 5000)
  return chiudiControlli(
    [
      ['due letture di X ferme nel main, una del loader', ferme, 'pre'],
      ['cache senza X prima del rilascio', primaDelRilascio.voci === 0],
      ['cache senza X dopo il rilascio', dopoIlRilascio.voci === 0],
      ['loader rigetta X', promessa === 'rigettata (status 403)'],
      ['nessun avviso in barra', avvisi.length === 0],
      ['contatori delle miniature al valore di partenza', posti]
    ],
    { trattenute, primaDelRilascio, dopoIlRilascio, promessa, avvisi: avvisi.length, testiAvvisi: avvisi.map((a) => a.slice(0, 80)), risultato }
  )
}

/** `-RIENTRO`: naturalizzazione di X ferma al parser alla chiusura, con voci di X già nelle memorie. */
async function controlloRientro(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  const idsX = idsDello(x)
  const idsY = idsDello(y)
  const giaPresenti = inventarioPerId(idsX).vociCacheData
  const yPrima = inventarioPerId(idsY)
  const daLeggere = idMaiLetto(x, 2)
  if (!daLeggere) return guasto('un\'immagine di X mai letta')
  const parser = armaCancelloParser((q) => q === daLeggere)
  const lettura = imageLoader.loadAndCacheImage(daLeggere)
  lettura.catch(() => undefined)
  const fermo = await finche(() => parser.query().includes(daLeggere), 10000)
  const risultato = await closeStudy(x)
  disarmaCancelliLocali()
  await esitoEntro(lettura, 5000)
  await sleep(500)
  const dopo = inventarioPerId(idsX)
  const yDopo = inventarioPerId(idsY)
  return chiudiControlli(
    [
      ['voci di X già presenti nelle memorie', giaPresenti > 0, 'pre'],
      ['naturalizzazione di X ferma al parser', fermo, 'pre'],
      ['CacheData senza X', dopo.vociCacheData === 0],
      ['Y intatto', JSON.stringify(yDopo.cacheData) === JSON.stringify(yPrima.cacheData)]
    ],
    { giaPresenti, dopo: dopo.cacheData, yPrima: yPrima.cacheData, yDopo: yDopo.cacheData, risultato }
  )
}

/**
 * `-MINIATURE`, sui dati della coppia: i quattro posti delle miniature occupati da letture di X
 * (le serie `MINI_*` e le altre di X) ferme nel main, altre in coda; poi arriva `testdata` (Y),
 * con le sue miniature accodate dopo; chiude X; rilascia.
 */
async function controlloMiniature(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  await cancello('on')
  await openPath(coppia)
  const x = studioPerUid(STUDIO_X)
  const saturi = await finche(async () => statoMiniature().attive === 4 && (await trattenuteNelMain()).length >= 4, 15000)
  const ferme = await trattenuteNelMain()
  const tutteDiX = ferme.length >= 4 && ferme.every((r) => r.percorso.startsWith(`${coppia}/STUDIO_X/`))
  const inCoda = statoMiniature().coda
  // Da qui chi arriva passa: le miniature di Y non restano ferme.
  await cancello('sigilla')
  await apri(dir)
  const y = studioDi(dir)
  if (!x || !y) return guasto('due studi aperti')
  const yInCoda = statoMiniature().coda > 0
  const idsX = idsDello(x)
  const risultato = await closeStudy(x)
  await cancello('rilascia')
  const yArrivata = await finche(() => {
    const tele = [...document.querySelectorAll<HTMLCanvasElement>('#study-list canvas[data-image-id]')].filter((c) => idsDello(y).includes(c.dataset.imageId ?? ''))
    return tele.length > 0 && tele.every((c) => c.dataset.thumbReady === '1')
  }, 20000)
  const contatori = await finche(() => statoMiniature().attive === 0 && statoMiniature().coda === 0, 20000)
  await sleep(300)
  const immaginiX = inventarioPerId(idsX).immagini
  return chiudiControlli(
    [
      ['quattro posti saturati da letture di X ferme, altre in coda', saturi && tutteDiX && inCoda > 0, 'pre'],
      ['una miniatura di Y accodata dopo', yInCoda, 'pre'],
      ['contatori al valore atteso', contatori],
      ['la miniatura di Y arriva', yArrivata],
      ['nessuna immagine di X in cache dopo il rilascio', immaginiX === 0]
    ],
    { ferme: ferme.length, inCoda, immaginiX, risultato }
  )
}

/**
 * `-TRATTENUTA`, prima variante: riquadro su A (di X), poi B (di Y) con la prima immagine di B ferma
 * nel main; chiude X; prima del rilascio il riquadro è nuovo e non trattiene A; dopo, B arriva.
 * La seconda variante (lettura che fallisce) è `controlloTrattenutaFallita`, la terza (successo
 * tardivo) `controlloTrattenutaTardiva`.
 */
async function controlloTrattenuta(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  const vistoA = await mostra('vp-1', x.series[0].seriesInstanceUID)
  const vpPrima = getEngine().getViewport('vp-1')
  const idsX = new Set(idsDello(x))
  const idsY = new Set(idsDello(y))
  // Le miniature hanno messo in cache la loro immagine: si svuota, così la prima di B passa dal main.
  cache.purgeCache()
  await cancello('on')
  void showSeriesInViewport('vp-1', y.series[0].seriesInstanceUID)
  const bFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsY].some((id) => percorsoDi(id) === r.percorso)), 10000)
  const mostraA = idsX.has((getEngine().getViewport('vp-1') as Types.IStackViewport | undefined)?.getCornerstoneImage?.()?.imageId ?? '')
  const risultato = await closeStudy(x)
  await sleep(200)
  const vivi = getEngine().getViewports()
  const riquadroNuovo = !vivi.includes(vpPrima as Types.IViewport)
  const aTrattenuta = vivi.some((vp) => idsX.has((vp as Types.IStackViewport).getCornerstoneImage?.()?.imageId ?? ''))
  await cancello('rilascia')
  const bArrivata = await finche(
    () => getEngine().getViewports().some((vp) => idsY.has((vp as Types.IStackViewport).getCornerstoneImage?.()?.imageId ?? '')),
    10000
  )
  return chiudiControlli(
    [
      ['A mostrata e la prima immagine di B ferma nel main', vistoA && bFerma && mostraA, 'pre'],
      ['riquadro nuovo prima del rilascio', riquadroNuovo],
      ['A non trattenuta', !aTrattenuta],
      ['B arriva nel riquadro', bArrivata]
    ],
    { risultato }
  )
}

/**
 * `-REPERE-TRATTENUTA`: repere spente, X in due riquadri;
 * il primo chiede Y con la prima immagine ferma nel main e diventa la sorgente; si accendono le
 * repere, che Cornerstone calcola dall'immagine mostrata (ancora X) mentre la serie assegnata è Y.
 * Chiuso X, le repere nate in quella finestra se ne vanno come le misure nate nella stessa finestra.
 */
async function controlloRepereTrattenuta(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  if (state.refLinesEnabled) toggleReferenceLines()
  setStackLayout('1x2')
  const visti = (await mostra('vp-1', x.series[0].seriesInstanceUID)) && (await mostra('vp-2', x.series[0].seriesInstanceUID))
  const idsX = new Set(idsDello(x))
  const idsY = new Set(idsDello(y))
  cache.purgeCache()
  await cancello('on')
  void showSeriesInViewport('vp-1', y.series[0].seriesInstanceUID).catch(() => undefined)
  const yFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsY].some((id) => percorsoDi(id) === r.percorso)), 10000)
  const mostraX = idsX.has(stackVp('vp-1')?.getCornerstoneImage?.()?.imageId ?? '')
  setActiveViewport('vp-1')
  toggleReferenceLines()
  const accese = await finche(() => repere().length > 0, 5000)
  const nateNellaFinestra = repere()
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = repere()
  await cancello('rilascia')
  await sleep(300)
  return chiudiControlli(
    [
      ['X in due riquadri, il primo chiede Y con la prima immagine ferma e mostra ancora X', visti && yFerma && mostraX, 'pre'],
      ['repere accese con il primo riquadro sorgente', accese, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['repere nate sull\'immagine di X tolte', nateNellaFinestra.every((u) => !dopo.includes(u))]
    ],
    { nate: nateNellaFinestra.length, dopo: dopo.length, risultato }
  )
}

/**
 * `-TRATTENUTA`, seconda variante (il verso opposto): riquadro su Y, poi una serie di X con la prima
 * immagine ferma nel main; chiude X; rilascia. La lettura di X ora fallisce (403) e la `setStack`
 * partita sul riquadro vecchio, chiamata dal percorso vero (`runUi`), non scrive niente in barra.
 */
// Variante CPU: sul ripiego CPU `setStack` rigetta se la lettura è negata (CS-AGGANCIO(7)), e il
// rigetto resta in silenzio solo per la guardia d'identità del viewport: con la sessione
// invariata nessun'altra guardia lo ferma. Sul GPU il rigetto non arriva e la caduta
// dell'assegnazione basta da sola, quindi il rosso di `senzaIdentitaViewport` sta qui.
async function controlloTrattenutaFallita(dir: string, dir2: string, cpu = false): Promise<Esito> {
  if (!cpu) return trattenutaFallita(dir, dir2, false)
  // CS-AGGANCIO(30): stesso modo di `ROTAZIONE-CPU` e `PILA-CPU` per avere un viewport CPU vero
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    return await trattenutaFallita(dir, dir2, true)
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

async function trattenutaFallita(dir: string, dir2: string, cpu: boolean): Promise<Esito> {
  const cpuAttivo = getShouldUseCPURendering()
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  const vistoY = await mostra('vp-1', y.series[0].seriesInstanceUID)
  const idsX = new Set(idsDello(x))
  cache.purgeCache()
  await cancello('on')
  let pila: Promise<void> = Promise.resolve()
  runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', x.series[0].seriesInstanceUID)))
  const aFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsX].some((id) => percorsoDi(id) === r.percorso)), 10000)
  const risultato = await closeStudy(x)
  const barra = registraBarra()
  await cancello('rilascia')
  const esitoPila = await esitoEntro(pila, 5000)
  await sleep(500)
  const avvisi = avvisiIn(barra.ferma())
  return chiudiControlli(
    [
      ['Y mostrato e la prima immagine di X ferma nel main', vistoY && aFerma, 'pre'],
      ['ripiego CPU come chiesto', cpuAttivo === cpu, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['la pila vecchia si conclude senza rigettare', esitoPila === 'risolta'],
      ['nessun avviso dalla setStack vecchia', avvisi.length === 0]
    ],
    { cpu: cpuAttivo, risultato, esitoPila, avvisi: avvisi.map((a) => a.slice(0, 60)) }
  )
}

/**
 * `-TRATTENUTA-SUPERATA-CPU`: sul ripiego CPU una serie di
 * X trascinata nel riquadro con la prima immagine ferma, poi Y nello stesso riquadro, che arriva per
 * primo. Chiuso X, il riquadro mostra Y e **non** si ricrea: la guardia del viewport non scatta. Al
 * rilascio la `setStack` di X rigetta (id chiusi) e il rigetto non deve arrivare in barra.
 */
async function controlloTrattenutaSuperata(dir: string, dir2: string): Promise<Esito> {
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    const cpuAttivo = getShouldUseCPURendering()
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    const y = studioDi(dir)
    const x = studioDi(dir2)
    if (!x || !y) return guasto('due studi aperti')
    const idsX = new Set(idsDello(x))
    cache.purgeCache()
    await cancello('on')
    let pila: Promise<void> = Promise.resolve()
    runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', x.series[0].seriesInstanceUID)))
    const aFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsX].some((id) => percorsoDi(id) === r.percorso)), 10000)
    // Sigillato: la lettura di X resta ferma, quelle di Y passano.
    await cancello('sigilla')
    const vistoY = await mostra('vp-1', y.series[0].seriesInstanceUID)
    const vpPrima = stackVp('vp-1')
    const risultato = await closeStudy(x)
    const stessoRiquadro = stackVp('vp-1') === vpPrima
    const barra = registraBarra()
    await cancello('rilascia')
    const esitoPila = await esitoEntro(pila, 5000)
    await sleep(500)
    const avvisi = avvisiIn(barra.ferma())
    const immagine = stackVp('vp-1')?.getCornerstoneImage?.()?.imageId
    return chiudiControlli(
      [
        ['ripiego CPU', cpuAttivo, 'pre'],
        ['prima immagine di X ferma, poi Y mostrato nello stesso riquadro', aFerma && vistoY, 'pre'],
        ['closeStudy risponde chiuso', risultato === 'chiuso'],
        ['il riquadro di Y non si ricrea', stessoRiquadro, 'pre'],
        ['nessun avviso dalla setStack di X', avvisi.length === 0],
        ['il riquadro mostra ancora Y', immagine !== undefined && y.series[0].imageIds.includes(immagine)],
        // La pila di X deve concludersi nella finestra osservata, non restare in sospeso.
        ['la pila di X si conclude assorbita', esitoPila === 'risolta']
      ],
      { cpu: cpuAttivo, risultato, stessoRiquadro, esitoPila, avvisi: avvisi.map((a) => a.slice(0, 60)) }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

/** Un pixel al centro del canvas del riquadro, come stringa RGBA. */
function pixelAlCentro(posto: string): string {
  const vp = getEngine().getViewport(posto)
  const canvas = vp?.getCanvas?.() as HTMLCanvasElement | undefined
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return ''
  return Array.from(ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data).join(',')
}

/**
 * `-TRATTENUTA`, terza variante, il successo tardivo: riquadro su X, poi una serie di Y con la prima
 * immagine ferma; chiude X; nel riquadro nuovo un'altra serie di Y (imageId diversi) completa per
 * prima; poi si rilascia la vecchia, che completa sul riquadro smontato. Attore, indice, camera e un
 * pixel del riquadro nuovo non cambiano.
 */
async function controlloTrattenutaTardiva(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  const serieVecchia = y?.series.find((se) => se.imageIds.length > 0)
  const serieNuova = y?.series.find((se) => se !== serieVecchia && se.imageIds.length > 0 && !se.imageIds.some((id) => serieVecchia?.imageIds.includes(id)))
  if (!x || !y || !serieVecchia || !serieNuova) return guasto('due studi aperti, Y con due serie distinte')
  const vistoX = await mostra('vp-1', x.series[0].seriesInstanceUID)
  const idsVecchia = new Set(serieVecchia.imageIds)
  cache.purgeCache()
  await cancello('on')
  const vecchia = showSeriesInViewport('vp-1', serieVecchia.seriesInstanceUID)
  vecchia.catch(() => undefined)
  const ferma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsVecchia].some((id) => percorsoDi(id) === r.percorso)), 10000)
  // Sigillato prima della chiusura: la lettura vecchia resta ferma, e la serie che la chiusura
  // rimostra nel riquadro nuovo passa e si conclude prima della pila nuova.
  await cancello('sigilla')
  const risultato = await closeStudy(x)
  await sleep(500)
  const ordine: string[] = []
  const nuova = showSeriesInViewport('vp-1', serieNuova.seriesInstanceUID).then(() => ordine.push('nuova'))
  await nuova
  await sleep(300)
  await fotogramma()
  const vp = stackVp('vp-1')
  const foto = {
    attore: vp?.getDefaultActor?.()?.uid,
    indice: vp?.getCurrentImageIdIndex(),
    camera: cameraDi('vp-1'),
    pixel: pixelAlCentro('vp-1'),
    immagine: vp?.getCornerstoneImage?.()?.imageId
  }
  await cancello('rilascia')
  await esitoEntro(vecchia.then(() => ordine.push('vecchia')), 5000)
  await sleep(500)
  await fotogramma()
  const vpDopo = stackVp('vp-1')
  const dopo = {
    attore: vpDopo?.getDefaultActor?.()?.uid,
    indice: vpDopo?.getCurrentImageIdIndex(),
    camera: cameraDi('vp-1'),
    pixel: pixelAlCentro('vp-1'),
    immagine: vpDopo?.getCornerstoneImage?.()?.imageId
  }
  console.log(`CHIUDI-STUDIO-TRATTENUTA-TARDIVA completamenti: ${ordine.join(' poi ')}`)
  return chiudiControlli(
    [
      ['X mostrato e la prima immagine della serie vecchia di Y ferma', vistoX && ferma, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['completamenti nell\'ordine: prima la pila nuova, poi la vecchia', ordine.join(',') === 'nuova,vecchia'],
      ['riquadro nuovo con la serie nuova', foto.immagine !== undefined && serieNuova.imageIds.includes(foto.immagine), 'pre'],
      ['attore invariato', dopo.attore === foto.attore],
      ['indice invariato', dopo.indice === foto.indice && dopo.immagine === foto.immagine],
      ['camera invariata', stessaCamera(dopo.camera, foto.camera)],
      ['pixel invariato', foto.pixel !== '' && dopo.pixel === foto.pixel]
    ],
    { risultato, ordine, foto: { ...foto, camera: undefined }, dopo: { ...dopo, camera: undefined } }
  )
}

// --- Accesso, misure e repere -----------------------------------------------------------------

/** Le chiavi (host di `dicomfs://`) dello studio, ognuna con un suo file. */
function filePerChiave(studio: StudyInfo): Map<string, string> {
  const m = new Map<string, string>()
  for (const se of studio.series)
    for (const i of se.instances) {
      const k = /^wadouri:dicomfs:\/\/([^/]+)\//.exec(i.imageId)?.[1]
      if (k && !m.has(k)) m.set(k, urlDi(i.imageId, i.filePath))
    }
  return m
}

/** `-DUE-RADICI`: `openPath` di `testdata/CT_TESTA`, poi `testdata`, poi `testdata2`; chiude lo studio di `testdata`. */
async function controlloDueRadici(dir: string, dir2: string): Promise<Esito> {
  const sotto = `${dir}/CT_TESTA`
  await openPath(sotto)
  await openPath(dir)
  await openPath(dir2)
  await miniatureFerme()
  const x = studioDi(dir)
  const y = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  const chiavi = filePerChiave(x)
  const cartellePrima = [...state.loadedDirs]
  const prima = await Promise.all([...chiavi.values()].map(stato))
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = await Promise.all([...chiavi.values()].map(stato))
  return chiudiControlli(
    [
      ['lo studio aperto da due chiavi, servito', chiavi.size === 2 && prima.every((v) => v === 200), 'pre'],
      ['le due cartelle nel chip', cartellePrima.includes(sotto) && cartellePrima.includes(dir), 'pre'],
      ['403 sotto le due chiavi', dopo.every((v) => v === 403)],
      ['cartelle fuori dal chip', !state.loadedDirs.includes(sotto) && !state.loadedDirs.includes(dir)],
      ['l\'altro studio 200', (await statoDelPrimo(y)) === 200]
    ],
    { chiavi: chiavi.size, prima, dopo, risultato }
  )
}

/**
 * `-MISURE-DIVERGENZA`: riquadro su X, poi Y con la prima immagine ferma nel main; una Length presa
 * mentre il riquadro mostra ancora X; chiude X (prima variante) o Y (seconda); rilascia.
 */
async function controlloDivergenza(dir: string, dir2: string, chiudeX: boolean): Promise<{ controlli: Controlli; misura: unknown }> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return { controlli: [['due studi aperti', false, 'pre']], misura: null }
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  const idsX = new Set(idsDello(x))
  const idsY = new Set(idsDello(y))
  cache.purgeCache()
  await cancello('on')
  void showSeriesInViewport('vp-1', y.series[0].seriesInstanceUID)
  const bFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsY].some((id) => percorsoDi(id) === r.percorso)), 10000)
  const vp = stackVp('vp-1')
  const mostraX = idsX.has(vp?.getCornerstoneImage?.()?.imageId ?? '')
  const prima = new Set(lunghezze())
  addMeasurement(LengthTool.toolName, 'vp-1', [[50, 50], [110, 100]])
  const nuova = lunghezze().find((u) => !prima.has(u))
  const proprietari = nuova ? [...(proprietariDi(nuova) ?? [])] : []
  const attribuitaAEntrambi = proprietari.includes(x) && proprietari.includes(y)
  const risultato = await closeStudy(chiudeX ? x : y)
  await cancello('rilascia')
  await sleep(500)
  const tolta = nuova !== undefined && !lunghezze().includes(nuova)
  return {
    controlli: [
      [`${chiudeX ? 'prima' : 'seconda'} variante: Length presa con X a schermo e Y richiesta`, bFerma && mostraX && nuova !== undefined, 'pre'],
      [`${chiudeX ? 'prima' : 'seconda'} variante: la mappa la attribuisce a X e a Y`, attribuitaAEntrambi, 'pre'],
      [chiudeX ? 'Length tolta chiudendo X' : 'Length tolta chiudendo Y', tolta]
    ],
    misura: { proprietari: proprietari.length, risultato }
  }
}
async function controlloMisureDivergenza(dir: string, dir2: string): Promise<Esito> {
  const a = await controlloDivergenza(dir, dir2, true)
  await closeAll()
  cache.purgeCache()
  const b = await controlloDivergenza(dir, dir2, false)
  return chiudiControlli([...a.controlli, ...b.controlli], { x: a.misura, y: b.misura })
}

const repere = (): string[] =>
  annotation.state
    .getAllAnnotations()
    .filter((a) => a.metadata?.toolName === ReferenceLinesTool.toolName)
    .map((a) => a.annotationUID as string)

/**
 * `-REPERE-MPR`. Prima variante: repere con X sorgente in stack, ingresso in MPR su Y, chiude X.
 * Seconda: repere con X sorgente, poi sorgente Y con un terzo riquadro superstite, chiude X.
 */
async function controlloRepereMpr(dir: string, dir2: string): Promise<Esito> {
  // Prima variante
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  let x = studioDi(dir)
  let y = studioDi(dir2)
  const uidY = y && volumetricaDi(y)
  if (!x || !y || !uidY) return guasto('due studi aperti, Y con una serie volumetrica')
  setStackLayout('1x2')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  await mostra('vp-2', x.series[1]?.seriesInstanceUID ?? x.series[0].seriesInstanceUID)
  setActiveViewport('vp-1')
  if (!state.refLinesEnabled) toggleReferenceLines()
  const repereX1 = await finche(() => repere().length > 0, 5000)
  const uid1 = repere()[0]
  await enterMpr(uidY)
  const mpr = state.layout === 'mpr' && (await waitVolumeLoaded(volumeIdFor(uidY), 30000))
  const camere = MPR_IDS.map((id) => cameraDi(id))
  await closeStudy(x)
  await sleep(300)
  const tolte1 = uid1 !== undefined && !repere().includes(uid1)
  const mprInvariato = state.layout === 'mpr' && MPR_IDS.every((id, i) => stessaCamera(cameraDi(id), camere[i]))
  await closeAll()
  cache.purgeCache()

  // Seconda variante
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  x = studioDi(dir)
  y = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti nella seconda variante')
  setStackLayout('2x2')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  await mostra('vp-2', y.series[0].seriesInstanceUID)
  await mostra('vp-3', y.series[1]?.seriesInstanceUID ?? y.series[0].seriesInstanceUID)
  setActiveViewport('vp-1')
  if (!state.refLinesEnabled) toggleReferenceLines()
  const repereX2 = await finche(() => repere().length > 0, 5000)
  const uid2 = repere()[0]
  setActiveViewport('vp-2')
  await sleep(300)
  await closeStudy(x)
  await sleep(500)
  const tolte2 = uid2 !== undefined && !repere().includes(uid2)
  const repereY = repere().length > 0
  if (state.refLinesEnabled) toggleReferenceLines()
  return chiudiControlli(
    [
      ['repere con X sorgente, poi MPR di Y', repereX1 && mpr, 'pre'],
      ['repere con X sorgente nella seconda variante', repereX2, 'pre'],
      ['repere di X tolte', tolte1 && tolte2],
      ['MPR di Y invariato', mprInvariato],
      ['repere di Y senza altri gesti', repereY]
    ],
    { tolte1, tolte2 }
  )
}

/**
 * `-REFERTO-ESITO`, prima variante: l'esito del referto di X trattenuto alla consegna alla barra;
 * chiude X; chiede il referto di Y, che arriva; poi rilascia l'esito vecchio. La seconda variante
 * (`openDocument` di X che rigetta dopo la chiusura) è `controlloRefertoRigetto`.
 */
async function controlloRefertoEsito(dir: string, dir2: string): Promise<Esito> {
  ascoltaReferto()
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  const docX = x?.documenti[0]
  const docY = y?.documenti[0]
  if (!x || !y || !docX || !docY) return guasto('due studi con un referto ciascuno')
  cancelloConsegnaReferto.attivo = true
  const aperte0 = contaReferto('aperta')
  richiediReferto(docX)
  const xFermo = await finche(() => contaReferto('aperta') > aperte0 && cancelloConsegnaReferto.attese.length === 1, 8000)
  // Da qui chi arriva passa: l'esito di Y va in barra subito.
  cancelloConsegnaReferto.attivo = false
  const risultato = await closeStudy(x)
  const aperte1 = contaReferto('aperta')
  richiediReferto(docY)
  const yArrivato = await finche(() => contaReferto('aperta') > aperte1, 8000)
  const barraY = document.getElementById('status-msg')?.textContent ?? ''
  // La barra si svuota: un esito di X consegnato dopo la riscriverebbe.
  clearStatus()
  const rilasciati = rilasciaConsegnaReferto()
  await sleep(500)
  const barraDopo = document.getElementById('status-msg')?.textContent ?? ''
  return chiudiControlli(
    [
      ['esito di X fermo alla consegna', xFermo && rilasciati === 1, 'pre'],
      ['il referto di Y arriva in barra', yArrivato && barraY !== ''],
      ['nessun esito di X scritto', barraDopo === '']
    ],
    { risultato }
  )
}

/**
 * `-REFERTO-ESITO`, seconda variante: `openDocument` di X fermo nel main, X chiuso, poi la
 * richiesta **rigetta**. Il rigetto passa da `runUi`, che scriverebbe in barra: l'identificativo
 * della richiesta, invalidato dalla chiusura, lo deve fermare.
 */
async function controlloRefertoRigetto(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const x = studioDi(dir2)
  const docX = x?.documenti[0]
  if (!x || !docX) return guasto('X con un referto')
  await cancello('on', 'open-document')
  richiediReferto(docX)
  const fermo = await inAttesaAl('open-document')
  const risultato = await closeStudy(x)
  clearStatus()
  const barra = registraBarra()
  const rifiutate = (await cancello('rifiuta', 'open-document')) as number
  await sleep(500)
  const visti = barra.ferma().filter((m) => m !== '')
  return chiudiControlli(
    [
      ['openDocument di X fermo nel main e poi rigettato', fermo && rifiutate === 1, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['nessun esito di X scritto dal rigetto', visti.length === 0]
    ],
    { risultato, rifiutate, barra: visti.map((m) => m.slice(0, 60)) }
  )
}

/** `-ULTIMO`: un solo studio con il referto aperto e un suo esito fermo alla consegna; chiude l'ultimo studio; rilascia. */
async function controlloUltimo(dir: string): Promise<Esito> {
  ascoltaReferto()
  await apri(dir)
  await miniatureFerme()
  const x = studioDi(dir)
  const doc = x?.documenti[0]
  if (!x || !doc) return guasto('uno studio con un referto')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  cancelloConsegnaReferto.attivo = true
  const aperte0 = contaReferto('aperta')
  richiediReferto(doc)
  const fermo = await finche(() => contaReferto('aperta') > aperte0 && cancelloConsegnaReferto.attese.length === 1, 8000)
  const allaPartenza = { aperte: contaReferto('aperta') - aperte0, attese: cancelloConsegnaReferto.attese.length, eventi: eventiReferto.slice(-3).map((e) => e.esito) }
  const chiusePrima = contaReferto('chiusa')
  const risultato = await closeStudy(x)
  await sleep(300)
  const barraPrima = document.getElementById('status-msg')?.textContent ?? ''
  const rilasciati = rilasciaConsegnaReferto()
  await sleep(500)
  const barraDopo = document.getElementById('status-msg')?.textContent ?? ''
  const statoChiudi =
    state.studies.length === 0 &&
    state.loadedDirs.length === 0 &&
    (await statoDelPrimo(x)) === 403 &&
    contaReferto('chiusa') > chiusePrima &&
    state.layout === '1x1' &&
    vociDello(idsDello(x), volumiDello(x)).voci === 0
  return chiudiControlli(
    [
      ['esito del referto fermo alla consegna', fermo && rilasciati === 1, 'pre'],
      ['stato di «Chiudi»', statoChiudi],
      ['nessuna scrittura in barra dall\'esito rilasciato', barraDopo === barraPrima]
    ],
    { risultato, allaPartenza, rilasciati }
  )
}

// ---------------------------------------------------------------------------------------------
// Esecuzione

// ---------------------------------------------------------------------------------------------
// Passi sui dati della coppia

/**
 * `-RADICE`: la coppia aperta una volta, XL e YB in 1×2; prima della chiusura ogni file della prova
 * è servito (il file tollerante di X per primo, così il main ha visto `S2` come SOP di X); chiude X.
 */
async function controlloRadice(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  const chiave = await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  if (!x || !y || !chiave) return guasto('X e Y aperti dalla coppia, chiave nota')
  const xl = serieIn(x, 'STUDIO_X/TC_LUNGA')
  const yb = serieIn(y, 'STUDIO_Y/TC_BREVE')
  setStackLayout('1x2')
  const visti = !!xl && !!yb && (await mostra('vp-1', xl.seriesInstanceUID)) && (await mostra('vp-2', yb.seriesInstanceUID))
  const f = (rel: string): string => urlFile(chiave, `${coppia}/${rel}`)
  // L'ordine conta: il file tollerante prima della copia di `S2`.
  const urls: Array<[string, string]> = [
    ['tollerante', f('STUDIO_X/TC_LUNGA/ct_009.dcm')],
    ['x', f('STUDIO_X/TC_LUNGA/ct_001.dcm')],
    ['copiaX', f('COPIE/ct_003_copia.dcm')],
    ['copiaS2', f('STUDIO_Y/ALTRO_PERCORSO/ct_012_s2.dcm')],
    ['senzaSop', f('STUDIO_X/TC_LUNGA/ct_012.dcm')],
    ['nonCensito', f('ALTRO/NONCENSITO.jpg')],
    ['refertoX', f('STUDIO_X/REFERTO/referto_x.dcm')],
    ['y', f('STUDIO_Y/TC_BREVE/ct_001.dcm')]
  ]
  const prima: Record<string, number> = {}
  for (const [k, u] of urls) prima[k] = await stato(u)
  const calibrate = (s: StudyInfo): number => vociDello(idsDello(s), []).calibrate
  const calPrima = [calibrate(x), calibrate(y)]
  const risultato = await closeStudy(x)
  await sleep(300)
  const calDopo = [calibrate(x), calibrate(y)]
  const dopo: Record<string, number> = {}
  for (const [k, u] of urls) dopo[k] = await stato(u)
  ascoltaReferto()
  const refX = x.documenti[0]
  const aperturaX = refX ? await window.api.openDocument(refX.chiave, refX.filePath) : null
  const refY = y.documenti[0]
  const aperte0 = contaReferto('aperta')
  const apertura = refY ? await window.api.openDocument(refY.chiave, refY.filePath) : null
  const refertoY = apertura?.esito === 'aperta' && (await finche(() => contaReferto('aperta') > aperte0, 8000))
  return chiudiControlli(
    [
      ['XL e YB mostrati', visti, 'pre'],
      ['ogni file della prova servito prima della chiusura, il tollerante per primo', Object.values(prima).every((v) => v === 200), 'pre'],
      // Y qui non ha voci calibrate: il ripristino si prova in `-BASE`, dove lo studio rimasto le ha.
      ['provider calibrato con X', calPrima[0] > 0, 'pre'],
      ['provider calibrato senza X', calDopo[0] === 0],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['X 403', dopo.x === 403],
      ['Y 200 con la stessa chiave', dopo.y === 200],
      ['copia di X 403', dopo.copiaX === 403],
      ['copia di S2 sotto Y 403', dopo.copiaS2 === 403],
      ['file senza SOP 403', dopo.senzaSop === 403],
      ['file non censito 403', dopo.nonCensito === 403],
      ['referto di X 403', dopo.refertoX === 403],
      ['finestra del referto di X rifiutata', refX !== undefined && aperturaX?.esito === 'rifiutata'],
      ['referto di Y si apre', refertoY],
      ['cartella ancora nel chip', state.loadedDirs.includes(coppia)]
    ],
    { prima, dopo, risultato, calibrate: { prima: calPrima, dopo: calDopo } }
  )
}

/** `-DUE-APERTURE`: la coppia aperta due volte (due chiavi; la copia di X censita anche nella seconda); chiude X. */
async function controlloDueAperture(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  const k1 = await apriCoppia(coppia)
  const k2 = await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  if (!x || !y || !k1 || !k2) return guasto('X e Y aperti, due chiavi note')
  const copia = `${coppia}/COPIE/ct_003_copia.dcm`
  const fileY = `${coppia}/STUDIO_Y/TC_BREVE/ct_001.dcm`
  const prima = [await stato(urlFile(k1, copia)), await stato(urlFile(k2, copia))]
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = [await stato(urlFile(k1, copia)), await stato(urlFile(k2, copia))]
  const yDopo = [await stato(urlFile(k1, fileY)), await stato(urlFile(k2, fileY))]
  return chiudiControlli(
    [
      ['due chiavi distinte', k1 !== k2, 'pre'],
      ['copia di X 200 sotto le due chiavi', prima.every((v) => v === 200), 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['copia di X 403 sotto la prima chiave', dopo[0] === 403],
      ['copia di X 403 sotto la seconda chiave', dopo[1] === 403],
      ['Y 200 sotto le due chiavi', yDopo.every((v) => v === 200)]
    ],
    { prima, dopo, yDopo, risultato }
  )
}

/** `-RIAPERTURA`: la coppia aperta, X chiuso, la coppia riaperta: X torna con la chiave nuova, la vecchia resta negata. */
async function controlloRiapertura(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  const k1 = await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  if (!x || !y || !k1) return guasto('X e Y aperti, chiave nota')
  const fileX = `${coppia}/STUDIO_X/TC_LUNGA/ct_001.dcm`
  const fileY = `${coppia}/STUDIO_Y/TC_BREVE/ct_001.dcm`
  const xPrima = await stato(urlFile(k1, fileX))
  const contaY = (): [number, number] => {
    const ys = state.studies.filter((s) => s.studyInstanceUID === STUDIO_Y)
    return [ys.length, ys.reduce((n, s) => n + s.series.reduce((m, se) => m + se.instances.length, 0), 0)]
  }
  const yPrima = contaY()
  const risultato = await closeStudy(x)
  await sleep(300)
  const k2 = await apriCoppia(coppia)
  await miniatureFerme()
  const x2 = studioPerUid(STUDIO_X)
  const chiaveX2 = x2 ? /^wadouri:dicomfs:\/\/([^/]+)\//.exec(x2.series[0]?.imageIds[0] ?? '')?.[1] : undefined
  const vecchia = await stato(urlFile(k1, fileX))
  const nuova = x2 ? await statoDelPrimo(x2) : -1
  const yStato = await stato(urlFile(k1, fileY))
  const yDopo = contaY()
  return chiudiControlli(
    [
      ['X servito prima della chiusura', xPrima === 200, 'pre'],
      ['seconda apertura con una chiave sua', k2 !== undefined && k2 !== k1, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['vecchia chiave di X 403', vecchia === 403],
      ['nuova chiave di X 200', x2 !== undefined && chiaveX2 === k2 && nuova === 200],
      ['Y 200', yStato === 200],
      ['Y non raddoppia', yDopo[0] === 1 && yDopo[1] === yPrima[1]]
    ],
    { vecchia, nuova, chiaveNuova: chiaveX2 === k2, yPrima, yDopo, risultato }
  )
}

/**
 * `-ALLINEA`: A (`testdata`) e B (`testdata2`) in 2×2, «Allinea qui» **prima** di assegnare C (X della
 * coppia) al terzo riquadro; chiude C, poi B.
 */
async function controlloAllinea(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await apriCoppia(coppiaDi(dir))
  await miniatureFerme()
  const a = studioDi(dir)
  const b = studioDi(dir2)
  const c = studioPerUid(STUDIO_X)
  const uidA = a && volumetricaDi(a)
  const uidB = b && volumetricaDi(b)
  const xb = c && serieIn(c, 'STUDIO_X/TC_BREVE')
  if (!a || !b || !c || !uidA || !uidB || !xb) return guasto('tre studi aperti, A e B con una serie volumetrica')
  if (state.syncEnabled) toggleSync()
  setStackLayout('2x2')
  await mostra('vp-1', uidA)
  await mostra('vp-2', uidB)
  // Lontano dagli estremi, perché lo scorrimento di prova non finisca contro un bordo.
  csUtils.scroll(stackVp('vp-1') as unknown as Types.IViewport, { delta: 40 - indiceDi('vp-1') })
  csUtils.scroll(stackVp('vp-2') as unknown as Types.IViewport, { delta: 4 - indiceDi('vp-2') })
  await sleep(500)
  toggleAllineamento()
  const accesoPrima = state.allineamento?.size === 2
  await mostra('vp-3', xb.seriesInstanceUID)
  await sleep(200)
  const accesoConC = state.allineamento?.size === 2
  const rC = await closeStudy(c)
  await sleep(300)
  const bl1 = await righeBl('vp-1')
  const bl2 = await righeBl('vp-2')
  const badge = bl1[1] === 'ALLINEATO' && bl2[1] === 'ALLINEATO'
  const i2 = indiceDi('vp-2')
  csUtils.scroll(stackVp('vp-1') as unknown as Types.IViewport, { delta: 8 })
  const scorrono = await finche(() => indiceDi('vp-2') !== i2, 3000)
  const vp1 = stackVp('vp-1')
  const vp2 = stackVp('vp-2')
  const z2 = vp2?.getZoom() ?? 0
  vp1?.setZoom((vp1?.getZoom() ?? 1) * 1.25)
  vp1?.render()
  const zoom = await finche(() => Math.abs((stackVp('vp-2')?.getZoom() ?? 0) / z2 - 1) > 0.05, 3000)
  const rB = await closeStudy(b)
  await sleep(300)
  const caduto = state.allineamento === null
  return chiudiControlli(
    [
      ['«Allinea qui» acceso su A e B', accesoPrima, 'pre'],
      ['allineamento acceso con C nel terzo riquadro', accesoConC, 'pre'],
      ['closeStudy risponde chiuso', rC === 'chiuso' && rB === 'chiuso'],
      ['badge ALLINEATO dopo la chiusura di C', badge],
      ['A e B scorrono insieme dopo la chiusura di C', scorrono],
      ['lo zoom si propaga dopo la chiusura di C', zoom],
      ['allineamento caduto dopo la chiusura di B', caduto]
    ],
    { bl1, bl2, i2, dopo: indiceDi('vp-2'), rC, rB }
  )
}

/**
 * `-MISURE`: X (A) e Y (B) della coppia, stesso FrameOfReference. Una misura in B; un Probe sul
 * sagittale in MPR di A; repere con A sorgente; in A due Length tracciate davvero, la seconda
 * annullata con `z` (l'ultimo gesto: un gesto dopo svuoterebbe il «ripeti»); chiude A; `y` in B.
 * Il contatore che decide la conferma della crocetta vede le misure di A.
 */
async function controlloMisure(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const xb = x && serieIn(x, 'STUDIO_X/TC_BREVE')
  const yb = y && serieIn(y, 'STUDIO_Y/TC_BREVE')
  if (!x || !y || !xb || !yb) return guasto('X e Y aperti con le serie brevi')
  const stessoFor = xb.frameOfReferenceUID !== undefined && xb.frameOfReferenceUID === yb.frameOfReferenceUID
  setStackLayout('1x2')
  await mostra('vp-1', xb.seriesInstanceUID)
  await mostra('vp-2', yb.seriesInstanceUID)
  // La misura di B, sintetica: non passa dallo storico.
  const prima0 = new Set(misureLP())
  addMeasurement(LengthTool.toolName, 'vp-2', [[40, 40], [120, 90]])
  const misuraB = misureLP().find((u) => !prima0.has(u))
  // Il Probe sul sagittale in MPR di A.
  await enterMpr(xb.seriesInstanceUID)
  const mpr = state.layout === 'mpr' && (await waitVolumeLoaded(volumeIdFor(xb.seriesInstanceUID), 30000))
  const prima1 = new Set(misureLP())
  if (mpr) addMeasurement('Probe', 'mpr-sagittal', [[80, 80]])
  const probe = misureLP().find((u) => !prima1.has(u))
  const probeDiA = probe !== undefined && [...(proprietariDi(probe) ?? [])].includes(x)
  exitMpr()
  await finche(() => state.layout === '1x2', 5000)
  await mostra('vp-1', xb.seriesInstanceUID)
  // Repere con A sorgente.
  setActiveViewport('vp-1')
  if (!state.refLinesEnabled) toggleReferenceLines()
  await finche(() => repere().length > 0, 5000)
  const repereA = repere()[0]
  // Le due Length di A, tracciate davvero; la seconda annullata con `z`.
  setPrimaryTool('length')
  const el = elementoDi('vp-1')
  const [cx, cy] = centroDi(el)
  const prima2 = new Set(lunghezze())
  await dragFrom(el, cx - 60, cy - 30, 120, 0)
  const l1 = lunghezze().find((u) => !prima2.has(u))
  await dragFrom(el, cx - 60, cy + 30, 120, 0)
  const l2 = lunghezze().find((u) => !prima2.has(u) && u !== l1)
  await premi(el, 'z')
  const annullata = l2 !== undefined && !tutteLeAnnotazioni().includes(l2)
  const ripetibile = storico().canRedo
  const uidA = [l1, probe, repereA]
  // Il contatore che decide la conferma della crocetta conta le misure di A con il predicato che le toglie: la
  // Length rimasta e il Probe del sagittale, non la Length annullata né la misura di B.
  const confermaA = contaMisure(x)
  const confermaB = contaMisure(y)
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = tutteLeAnnotazioni()
  const misureDopo = misureLP().length
  await premi(elementoDi('vp-2'), 'y')
  await sleep(200)
  const dopoTasto = misureLP().length
  // Anche senza passare dal tasto (come CHIUSURA-DATI-STORICO): niente di A deve poter tornare.
  storico().redo()
  await sleep(200)
  const dopoY = misureLP()
  const dopoMisure = misureLP().length
  return chiudiControlli(
    [
      ['X e Y con lo stesso FrameOfReference', stessoFor, 'pre'],
      ['misura in B', misuraB !== undefined, 'pre'],
      ['Probe sul sagittale in MPR di A, attribuito ad A', mpr && probeDiA, 'pre'],
      ['repere con A sorgente', repereA !== undefined, 'pre'],
      ['due Length di A tracciate, la seconda annullata con z e ripetibile', l1 !== undefined && annullata && ripetibile, 'pre'],
      ['il contatore della conferma vede le misure di A', confermaA === 2 && confermaB === 1],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['UID di A tolti', uidA.every((u) => u !== undefined && !dopo.includes(u))],
      ['misura di B rimasta', misuraB !== undefined && dopo.includes(misuraB)],
      ['y non reinserisce A', dopoMisure <= misureDopo && (l2 === undefined || !dopoY.includes(l2))]
    ],
    { misure: [prima0.size, misureDopo, dopoTasto, dopoMisure], conferma: [confermaA, confermaB], risultato }
  )
}

/**
 * `-STORICO-PROPRIETARIO`: una misura annullata e ripetuta
 * mentre il riquadro mostra un altro studio. Ripeti reinserisce la **stessa** annotazione, con i
 * metadati dello studio di nascita, e `ANNOTATION_ADDED` arriva dal riquadro che ora mostra l'altro.
 * Nei due versi: Lx nata su X, ripetuta con Y nel riquadro; Ly nata su Y, ripetuta con X nel
 * riquadro. Chiuso X, Lx se ne va e Ly resta.
 */
async function controlloStoricoProprietario(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const xb = x && serieIn(x, 'STUDIO_X/TC_BREVE')
  const yb = y && serieIn(y, 'STUDIO_Y/TC_BREVE')
  if (!x || !y || !xb || !yb) return guasto('X e Y aperti con le serie brevi')
  setStackLayout('1x1')
  setPrimaryTool('length')
  const el = elementoDi('vp-1')
  const [cx, cy] = centroDi(el)
  // Dopo un Ripeti il primo trascinamento non traccia (la misura ripetuta resta selezionata): si
  // tracciano prima tutte e due, si annullano tutte e due, si ripetono in ordine inverso.
  await mostra('vp-1', yb.seriesInstanceUID)
  const prima = new Set(lunghezze())
  await dragFrom(el, cx - 60, cy + 30, 120, 0)
  const ly = lunghezze().find((u) => !prima.has(u))
  await mostra('vp-1', xb.seriesInstanceUID)
  await dragFrom(el, cx - 60, cy - 30, 120, 0)
  const lx = lunghezze().find((u) => !prima.has(u) && u !== ly)
  // Annulla dallo storico, come Ripeti più sotto: il tasto `z` annulla un gesto per volta solo nel
  // riquadro a fuoco, e qui conta lo storico, non il tasto.
  storico().undo()
  storico().undo()
  await sleep(200)
  const annullate = lx !== undefined && ly !== undefined && !tutteLeAnnotazioni().includes(lx) && !tutteLeAnnotazioni().includes(ly)
  // Ly ripetuta con X nel riquadro, Lx con Y.
  storico().redo()
  await sleep(200)
  const yRipetuta = ly !== undefined && tutteLeAnnotazioni().includes(ly)
  await mostra('vp-1', yb.seriesInstanceUID)
  storico().redo()
  await sleep(200)
  const xRipetuta = lx !== undefined && tutteLeAnnotazioni().includes(lx)
  const proprietariLx = lx ? [...(proprietariDi(lx) ?? [])] : []
  const proprietariLy = ly ? [...(proprietariDi(ly) ?? [])] : []
  // Y nel riquadro alla chiusura: il riquadro resta, la chiusura non lo libera.
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = tutteLeAnnotazioni()
  return chiudiControlli(
    [
      ['Ly tracciata su Y e Lx su X, annullate tutte e due', annullate, 'pre'],
      ['Ly ripetuta con X nel riquadro, Lx con Y', yRipetuta && xRipetuta, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['Lx tolta chiudendo X', lx !== undefined && !dopo.includes(lx)],
      ['Ly rimasta chiudendo X', ly !== undefined && dopo.includes(ly)],
      ['nessuna voce messa da parte dopo la chiusura', numeroVociSospese() === 0]
    ],
    {
      proprietariLx: proprietariLx.map((s) => (s === x ? 'X' : s === y ? 'Y' : '?')),
      proprietariLy: proprietariLy.map((s) => (s === x ? 'X' : s === y ? 'Y' : '?')),
      risultato
    }
  )
}

/**
 * `-RIPETI-RIMONTATO`: una Length tracciata su Y in 1×1,
 * annullata; il layout passa a 1×2 (riquadri rimontati) con Y e X, che hanno lo stesso
 * FrameOfReference; Ripeti. Senza il riquadro d'origine Cornerstone annuncia la misura una volta per
 * riquadro compatibile: la misura resta di Y sola, e chiudere X non la toglie.
 */
async function controlloRipetiRimontato(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const xb = x && serieIn(x, 'STUDIO_X/TC_BREVE')
  const yb = y && serieIn(y, 'STUDIO_Y/TC_BREVE')
  if (!x || !y || !xb || !yb) return guasto('X e Y aperti con le serie brevi')
  setStackLayout('1x1')
  await mostra('vp-1', yb.seriesInstanceUID)
  setPrimaryTool('length')
  const elPrima = elementoDi('vp-1')
  const [cx, cy] = centroDi(elPrima)
  const prima = new Set(lunghezze())
  await dragFrom(elPrima, cx - 60, cy, 120, 0)
  const ly = lunghezze().find((u) => !prima.has(u))
  storico().undo()
  await sleep(200)
  const annullata = ly !== undefined && !tutteLeAnnotazioni().includes(ly)
  setStackLayout('1x2')
  await mostra('vp-1', yb.seriesInstanceUID)
  await mostra('vp-2', xb.seriesInstanceUID)
  const rimontato = elementoDi('vp-1') !== elPrima
  const stessoFor = xb.frameOfReferenceUID !== undefined && xb.frameOfReferenceUID === yb.frameOfReferenceUID
  storico().redo()
  await sleep(200)
  const ripetuta = ly !== undefined && tutteLeAnnotazioni().includes(ly)
  const proprietari = ly ? [...(proprietariDi(ly) ?? [])] : []
  const risultato = await closeStudy(x)
  await sleep(300)
  return chiudiControlli(
    [
      ['Ly tracciata su Y e annullata, riquadri rimontati, X e Y con lo stesso FrameOfReference', annullata && rimontato && stessoFor, 'pre'],
      ['Ly ripetuta', ripetuta, 'pre'],
      ['Ly di Y sola dopo Ripeti', proprietari.length === 1 && proprietari[0] === y],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['Ly rimasta chiudendo X', ly !== undefined && tutteLeAnnotazioni().includes(ly)]
    ],
    { proprietari: proprietari.map((s) => (s === x ? 'X' : s === y ? 'Y' : '?')), risultato }
  )
}

/**
 * `-CURSORE-ALTRUI`: in 1×2 un angolo di X lasciato a due punti nel
 * secondo riquadro, che nasconde lì il cursore; poi Y mostrato in quel riquadro (FrameOfReference
 * diverso) e X chiuso. Il disegno si annulla sul primo elemento, ma il cursore deve tornare visibile
 * anche sul secondo.
 */
async function controlloCursoreAltrui(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  setStackLayout('1x2')
  await mostra('vp-1', y.series[0].seriesInstanceUID)
  await mostra('vp-2', x.series[0].seriesInstanceUID)
  const el2 = elementoDi('vp-2')
  const [cx, cy] = centroDi(el2)
  setPrimaryTool('angle')
  await dragFrom(el2, cx - 80, cy, 100, 0)
  const nascosto = el2.style.cursor.startsWith('none')
  await mostra('vp-2', y.series[0].seriesInstanceUID)
  const forDiversi = x.series[0].frameOfReferenceUID !== y.series[0].frameOfReferenceUID
  const risultato = await closeStudy(x)
  await sleep(200)
  const cursoreDopo = elementoDi('vp-2').style.cursor
  setPrimaryTool('scroll')
  return chiudiControlli(
    [
      ['angolo di X a due punti nel secondo riquadro, cursore nascosto lì', nascosto, 'pre'],
      ['X e Y con FrameOfReference diversi', forDiversi, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['cursore di nuovo visibile sul secondo riquadro', !cursoreDopo.startsWith('none')]
    ],
    { risultato, cursoreNascosto: cursoreDopo.startsWith('none') }
  )
}

/**
 * `-GESTO-ALTRUI`: un angolo lasciato a due punti su X, poi
 * Y mostrato nello stesso riquadro, poi X chiuso. `cancelActiveManipulations` annulla solo gli
 * strumenti con misure interagibili nel riquadro, e l'angolo di X sul riquadro di Y non lo è: il
 * gesto deve chiudersi lo stesso, nel blocco sincrono della chiusura.
 */
async function controlloGestoAltrui(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  setStackLayout('1x1')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  const el = elementoDi('vp-1')
  const [cx, cy] = centroDi(el)
  setPrimaryTool('angle')
  await dragFrom(el, cx - 80, cy, 100, 0)
  const aMeta = csToolsState.isInteractingWithTool === true && gestiTrattenuti().length > 0
  await mostra('vp-1', y.series[0].seriesInstanceUID)
  const ancoraAMeta = csToolsState.isInteractingWithTool === true && gestiTrattenuti().length > 0
  const forDiversi = x.series[0].frameOfReferenceUID !== y.series[0].frameOfReferenceUID
  const chiusura = closeStudy(x)
  const gestoNelBloccoSincrono = csToolsState.isInteractingWithTool
  const trattenutiDopo = gestiTrattenuti()
  const risultato = await chiusura
  await sleep(300)
  setPrimaryTool('scroll')
  const el2 = elementoDi('vp-1')
  const [x2, y2] = centroDi(el2)
  const rotellaDopo = await rotella(el2)
  setPrimaryTool('length')
  const lunghezzePrima = annotation.state.getAllAnnotations().filter((a) => a.metadata?.toolName === LengthTool.toolName).length
  await dragFrom(el2, x2 - 60, y2 + 40, 120, 0)
  const lunghezze = annotation.state.getAllAnnotations().filter((a) => a.metadata?.toolName === LengthTool.toolName).length
  const angoli = annotation.state.getAllAnnotations().filter((a) => a.metadata?.toolName === AngleTool.toolName).length
  const gestoAllaFine = csToolsState.isInteractingWithTool
  setPrimaryTool('scroll')
  return chiudiControlli(
    [
      ['angolo di X a due punti, gesto aperto', aMeta, 'pre'],
      ['Y mostrato nel riquadro con l\'angolo di X ancora a metà', ancoraAMeta, 'pre'],
      // Con FrameOfReference diversi l'angolo di X non è interagibile sul riquadro di Y: è il caso che
      // `cancelActiveManipulations` salta.
      ['X e Y con FrameOfReference diversi', forDiversi, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['gesto spento nel blocco sincrono della chiusura', gestoNelBloccoSincrono === false],
      ['nessuno strumento trattiene il gesto di X', trattenutiDopo.length === 0],
      ['la rotella scorre Y', rotellaDopo],
      ['una misura nuova si traccia su Y, nessun angolo', lunghezze === lunghezzePrima + 1 && angoli === 0],
      ['nessun gesto aperto alla fine', gestoAllaFine === false]
    ],
    { forDiversi, aMeta, ancoraAMeta, gestoNelBloccoSincrono, trattenutiDopo, risultato, rotellaDopo, lunghezze, angoli, gestoAllaFine }
  )
}

/** I ricalcoli differiti di Length, Angle e Cobb nei due gruppi, per identità. */
const ricalcoliDifferiti = (): unknown[] =>
  [TG_STACK, TG_MPR].flatMap((g) =>
    ['Length', 'Angle', 'CobbAngle'].map(
      (n) => (ToolGroupManager.getToolGroup(g)?.getToolInstance(n) as unknown as { _throttledCalculateCachedStats?: unknown } | undefined)?._throttledCalculateCachedStats
    )
  )
const tuttiRinnovati = (prima: unknown[], dopo: unknown[]): boolean =>
  prima.length === 6 && prima.every((r, i) => r !== undefined && dopo[i] !== undefined && dopo[i] !== r)

/**
 * `-RICALCOLO-CHIUDI` (il ricalcolo differito, su «Chiudi»): con il solo X aperto,
 * una Length tracciata e allungata col mouse; la crocetta dell'ultimo studio diventa «Chiudi», che
 * rinnova anch'esso i sei ricalcoli differiti.
 */
async function controlloRicalcoloChiudi(dir: string): Promise<Esito> {
  await apri(dir)
  await miniatureFerme()
  const x = studioDi(dir)
  if (!x || state.studies.length !== 1) return guasto('un solo studio aperto')
  const serie = [...x.series].sort((a, b) => b.imageIds.length - a.imageIds.length)[0]
  setStackLayout('1x1')
  await mostra('vp-1', serie.seriesInstanceUID)
  setPrimaryTool('length')
  const el = elementoDi('vp-1')
  const [cx, cy] = centroDi(el)
  const prima = new Set(lunghezze())
  await dragFrom(el, cx - 40, cy, 80, 0)
  const lx = lunghezze().find((u) => !prima.has(u))
  await sleep(300)
  await dragFrom(el, cx + 40, cy, 30, 0)
  await sleep(400)
  const ricalcoli = ricalcoliDifferiti()
  const risultato = await closeStudy(x)
  await sleep(300)
  return chiudiControlli(
    [
      ['Length tracciata e allungata sul solo studio aperto', lx !== undefined, 'pre'],
      ['la crocetta dell\'ultimo studio diventa «Chiudi»', risultato === 'diventataChiudi'],
      ['i sei ricalcoli differiti rinnovati', tuttiRinnovati(ricalcoli, ricalcoliDifferiti())]
    ],
    { risultato }
  )
}

/**
 * `-RICALCOLO-DIFFERITO`: una Length di X tracciata col
 * mouse e poi allungata trascinandone un estremo si ricalcola per la via differita della libreria
 * (`renderAnnotation` con la misura invalidata), che ricorda l'ultimo `cachedStats` restituito, con
 * la chiave dell'immagine di X. Chiuso X, il ricalcolo non ricorda niente di X, e una Length di Y
 * nell'altro riquadro, allungata allo stesso modo, si ricalcola ancora.
 */
async function controlloRicalcoloDifferito(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const xb = x && serieIn(x, 'STUDIO_X/TC_BREVE')
  const yb = y && serieIn(y, 'STUDIO_Y/TC_BREVE')
  if (!x || !y || !xb || !yb) return guasto('X e Y aperti con le serie brevi')
  setStackLayout('1x2')
  await mostra('vp-1', xb.seriesInstanceUID)
  await mostra('vp-2', yb.seriesInstanceUID)
  setPrimaryTool('length')
  const el1 = elementoDi('vp-1')
  const el2 = elementoDi('vp-2')
  const [c1x, c1y] = centroDi(el1)
  const [c2x, c2y] = centroDi(el2)
  const prima = new Set(lunghezze())
  await dragFrom(el2, c2x - 40, c2y, 80, 0)
  const ly = lunghezze().find((u) => !prima.has(u))
  await dragFrom(el1, c1x - 40, c1y, 80, 0)
  const lx = lunghezze().find((u) => !prima.has(u) && u !== ly)
  await sleep(300)
  // L'estremo destro di Lx, trascinato: la misura si invalida e il disegno passa dal ricalcolo differito.
  await dragFrom(el1, c1x + 40, c1y, 30, 0)
  await sleep(400)
  type Ricalcolo = { flush?: () => unknown }
  const ricorda = (): string[] => {
    const istanza = ToolGroupManager.getToolGroup(TG_STACK)?.getToolInstance('Length') as unknown as { _throttledCalculateCachedStats?: Ricalcolo } | undefined
    const r = istanza?._throttledCalculateCachedStats?.flush?.()
    return r && typeof r === 'object' ? Object.keys(r as object) : []
  }
  const diX = (k: string): boolean => k.startsWith('imageId:') && xb.imageIds.includes(k.slice('imageId:'.length))
  const lunghezzaDi = (uid: string | undefined): number | undefined => {
    const stats = (annotation.state.getAnnotation(uid ?? '')?.data as { cachedStats?: Record<string, { length?: number }> } | undefined)?.cachedStats
    const valori = Object.values(stats ?? {}).map((v) => v?.length).filter((v): v is number => typeof v === 'number')
    return valori[0]
  }
  const primaDellaChiusura = ricorda()
  const ricalcoli = ricalcoliDifferiti()
  const risultato = await closeStudy(x)
  const rinnovati = tuttiRinnovati(ricalcoli, ricalcoliDifferiti())
  await sleep(300)
  const dopo = ricorda()
  const lyPrima = lunghezzaDi(ly)
  const el2Dopo = elementoDi('vp-2')
  const [d2x, d2y] = centroDi(el2Dopo)
  await dragFrom(el2Dopo, d2x + 40, d2y, 30, 0)
  await sleep(400)
  const lyDopo = lunghezzaDi(ly)
  return chiudiControlli(
    [
      ['Lx e Ly tracciate col mouse, il ricalcolo differito ricorda Lx', lx !== undefined && ly !== undefined && primaDellaChiusura.some(diX), 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['il ricalcolo differito non ricorda niente di X', !dopo.some(diX)],
      ['i sei ricalcoli differiti rinnovati (Length, Angle, Cobb nei due gruppi)', rinnovati],
      ['Ly allungata dopo la chiusura si ricalcola', lyPrima !== undefined && lyDopo !== undefined && lyDopo > lyPrima]
    ],
    { lx: lx !== undefined, ly: ly !== undefined, prima: primaDellaChiusura.length, dopo: dopo.length, lyPrima, lyDopo, risultato }
  )
}

/**
 * `-PROBE-ALTRUI`: una misura di Y che Cornerstone ha
 * misurato anche su un'immagine o un volume di X tiene in `data.cachedStats` una voce per ognuno,
 * con chiave `imageId:<id di X>` o `volumeId:<volume di X>` e il valore letto (`ProbeTool.js`,
 * `_calculateCachedStats`; `BaseTool.getTargetId`). Nel banco il Probe sintetico non riceve
 * statistiche calcolate (non passa da `renderAnnotation`) e il Probe a clic nell'MPR non è nato: le
 * voci si scrivono a mano in un Probe di Y, nella forma della libreria. Meccanismo simulato.
 * Chiuso X, il Probe di Y resta e le voci di X no.
 */
async function controlloProbeAltrui(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const xb = x && serieIn(x, 'STUDIO_X/TC_BREVE')
  const yb = y && serieIn(y, 'STUDIO_Y/TC_BREVE')
  if (!x || !y || !xb || !yb) return guasto('X e Y aperti con le serie brevi')
  setStackLayout('1x1')
  await mostra('vp-1', yb.seriesInstanceUID)
  const prima = new Set(misureLP())
  addMeasurement('Probe', 'vp-1', [[80, 80]])
  const probe = misureLP().find((u) => !prima.has(u))
  const ann = annotation.state.getAnnotation(probe ?? '')
  const stats = (ann?.data as { cachedStats?: Record<string, unknown> } | undefined)?.cachedStats
  const chiaveImmagine = `imageId:${xb.imageIds[0]}`
  const chiaveVolume = `volumeId:${volumeIdFor(xb.seriesInstanceUID)}?sliceIndex=1&viewPlaneNormal=1,0,0`
  const chiaveY = `imageId:${yb.imageIds[0]}`
  if (stats) {
    stats[chiaveImmagine] = { Modality: 'CT', index: [1, 1, 0], value: 123 }
    stats[chiaveVolume] = { Modality: 'CT', index: [1, 1, 1], value: 456 }
    stats[chiaveY] = { Modality: 'CT', index: [1, 1, 0], value: 789 }
  }
  const proprietari = probe ? [...(proprietariDi(probe) ?? [])] : []
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = Object.keys((annotation.state.getAnnotation(probe ?? '')?.data as { cachedStats?: Record<string, unknown> } | undefined)?.cachedStats ?? {})
  return chiudiControlli(
    [
      ['Probe di Y con due voci di X e una di Y nelle statistiche', stats !== undefined && proprietari.length === 1 && proprietari[0] === y, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['il Probe di Y resta', probe !== undefined && tutteLeAnnotazioni().includes(probe)],
      ['nessuna voce di X nelle statistiche', !dopo.includes(chiaveImmagine) && !dopo.includes(chiaveVolume)],
      ['la voce di Y resta', dopo.includes(chiaveY)]
    ],
    { voci: dopo.length, risultato }
  )
}

/**
 * `-REGISTRO` (le righe nuove del registro contano, non nominano): sentinelle in tre punti, poi le righe
 * del registro scritte dal passo.
 * (1) la passata di XL (descrizione con `SENTINELLA-SERIE`) in corso, con le letture ferme nel main;
 * (2) una lettura di `ct_006_SENTINELLA-REGISTRO.dcm` ferma all'apertura del file, cioè dopo il primo
 * controllo; (3) lo stesso file a stream aperto (soglia dello stream abbassata dalla manopola
 * `sogliaStream`), fermo fra il primo pezzo e il secondo. Chiude X, poi un file di X chiesto da capo
 * (403 al primo controllo); rilascia; «Chiudi», la cui riga porta i conteggi della sessione. Si
 * leggono le righe scritte dalla chiusura in poi.
 */
async function controlloRegistro(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  const chiave = await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const xl = x && serieIn(x, 'STUDIO_X/TC_LUNGA')
  if (!x || !xl || !chiave) return guasto('X aperto dalla coppia con la serie lunga, chiave nota')
  const sentinella = `${coppia}/STUDIO_X/TC_LUNGA/ct_006_SENTINELLA-REGISTRO.dcm`
  const ferma = async (nome: string): Promise<boolean> =>
    (await trattenuteNelMain(nome)).some((r) => r.percorso.includes('SENTINELLA-REGISTRO'))

  // (1) La passata di XL in corso. Parte solo dopo la prima immagine della pila: si ferma quella,
  // si rilascia e si riaccende il cancello prima che la passata chieda le sue (l'IPC è ordinato e
  // la passata parte dopo decodifica e `setStack`), poi si aspetta una sua lettura ferma. Fermare la
  // sola prima immagine non basta: alla chiusura nessuna passata sarebbe in corso.
  cache.purgeCache()
  await cancello('on')
  const apertura = showSeriesInViewport('vp-1', xl.seriesInstanceUID)
  const tcLunga = async (): Promise<number> => (await trattenuteNelMain()).filter((r) => r.percorso.includes('/STUDIO_X/TC_LUNGA/')).length
  const primaFerma = await finche(async () => (await tcLunga()) > 0, 10000)
  await cancello('rilascia')
  await cancello('on')
  await apertura
  const passataFerma =
    primaFerma &&
    (await finche(async () => state.seriesLoad?.seriesUID === xl.seriesInstanceUID && (await tcLunga()) > 0, 10000))
  await cancello('sigilla')
  // (2) La lettura della sentinella ferma all'apertura del file.
  await cancello('on', 'dicomfs-lettura')
  const lettura = stato(urlFile(chiave, sentinella))
  const letturaFerma = await finche(() => ferma('dicomfs-lettura'), 10000)
  await cancello('sigilla', 'dicomfs-lettura')
  // (3) Lo stesso file a stream aperto.
  await window.api.autorunManopola('sogliaStream', 1024)
  await cancello('on', 'dicomfs-pezzo')
  const flusso = fetch(urlFile(chiave, sentinella)).then(
    (r) => r.arrayBuffer().then(() => r.status, () => -2),
    () => -1
  )
  const streamAperto = await finche(() => ferma('dicomfs-pezzo'), 10000)
  await cancello('sigilla', 'dicomfs-pezzo')
  await window.api.autorunManopola('sogliaStream', 0)

  // Le righe che contano sono quelle dalla chiusura in poi: l'apertura della serie scrive già la sua
  // descrizione (riga «serie aperta», più vecchia: la regola del passo riguarda le righe nuove).
  const marca = `marca del passo CHIUDI-STUDIO-REGISTRO ${crypto.randomUUID()}`
  await window.api.diagMark(marca)
  const risultato = await closeStudy(x)
  await sleep(300)
  const daCapo = await statoDelPrimo(x)
  await cancello('rilascia')
  await cancello('rilascia', 'dicomfs-lettura')
  await cancello('rilascia', 'dicomfs-pezzo')
  const esiti = [await lettura, await flusso]
  await sleep(500)
  await closeAll()
  const righe = (await window.api.autorunRegistro(marca)) ?? null
  const r = righe ?? []
  const chiusure = r.filter((l) => /CHIUSURA di uno studio: \d+ aperture, \d+ file negati, \d+ SOP negati/.test(l)).length
  const conteggi = [...r].reverse().map((l) => /DICOMFS 403 studio chiuso: al primo controllo (\d+), dopo un'attesa (\d+), a stream aperto (\d+)/.exec(l)).find((m) => m)
  const tre = conteggi ? conteggi.slice(1, 4).map(Number) : []
  const passata = r.some((l) => /passata di serie interrotta dalla chiusura dello studio: \d+ lette, \d+ fallite su \d+/.test(l))
  const sentinelle = r.filter((l) => l.includes('SENTINELLA')).length
  const datiDiProva = r.filter((l) => [UID_COPPIA, 'COPPIA-X', 'COPPIA-Y', 'PROVA^'].some((d) => l.includes(d))).length
  return chiudiControlli(
    [
      ['marca del passo trovata nel registro', righe !== null, 'pre'],
      ['passata di XL in corso, descrizione con la sentinella', passataFerma && (xl.seriesDescription ?? '').includes('SENTINELLA-SERIE'), 'pre'],
      ['lettura della sentinella ferma dopo il primo controllo', letturaFerma, 'pre'],
      ['stream della sentinella aperto alla chiusura', streamAperto, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['righe di chiusura presenti', chiusure === 1],
      ['conteggi dei tre casi di 403 presenti', tre.length === 3 && tre.every((n) => n > 0)],
      ['riepilogo numerico della passata presente', passata],
      ['sentinelle assenti', sentinelle === 0],
      ['UID e nomi di prova assenti', datiDiProva === 0]
    ],
    { righe: r.length, chiusure, tre, passata, sentinelle, datiDiProva, daCapo, esiti, risultato }
  )
}

/**
 * `-REVOCA-PARZIALE`: «Apri CD» su R (la coppia) ferma in ricerca; `openPath` della stessa R,
 * con la scansione che fallisce dopo aver consegnato le card dei due studi; al ritorno della ricerca
 * la domanda è annullata. R non va revocata, perché le card consegnate ne vengono; poi si chiude X.
 * La prima metà deve restare verde.
 */
async function controlloRevocaParziale(dir: string): Promise<Esito> {
  const coppia = coppiaDi(dir)
  const marca = `marca del passo CHIUDI-STUDIO-REVOCA-PARZIALE ${crypto.randomUUID()}`
  await window.api.diagMark(marca)
  await window.api.autorunManopola('radiciDisco', coppia)
  await window.api.autorunManopola('scansioniDaFallire', 1)
  await window.api.autorunMediaAction('annulla')
  await cancello('on', 'apri-cd')
  const ricerca = openMedia()
  const inRicerca = await finche(async () => ((await cancello('stato', 'apri-cd')) as { inAttesa: number }).inAttesa > 0, 10000)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const fallitaConLeCard = x !== undefined && y !== undefined && !state.loadedDirs.includes(coppia)
  await cancello('rilascia', 'apri-cd')
  await ricerca
  await sleep(300)
  const righe = (await window.api.autorunRegistro(marca)) ?? []
  const annullata = righe.some((l) => l.includes('APRI CD con studi aperti durante la ricerca: scelta "annulla"'))
  if (!x || !y) return guasto('card dei due studi consegnate')
  const prima = [await statoDelPrimo(x), await statoDelPrimo(y)]
  const risultato = await closeStudy(x)
  await sleep(300)
  const dopo = [await statoDelPrimo(x), await statoDelPrimo(y)]
  return chiudiControlli(
    [
      ['«Apri CD» su R ferma in ricerca', inRicerca, 'pre'],
      ['scansione di R fallita dopo le card dei due studi', fallitaConLeCard, 'pre'],
      ['domanda al ritorno della ricerca annullata', annullata, 'pre'],
      ['R non revocata: file dei due studi 200', prima.every((v) => v === 200)],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['lo studio chiuso 403', dopo[0] === 403],
      ["l'altro 200", dopo[1] === 200]
    ],
    { prima, dopo, risultato }
  )
}

/**
 * Lo stato dell'interfaccia all'ingresso dello scenario (strumento del sinistro, «Sincronizza»,
 * repere, riquadro attivo): ogni passo e lo scenario intero lo rimettono com'era, perché lo
 * scenario progressivo che segue e gli screenshot dei passi vecchi non vedano differenze.
 */
let ingresso: { strumento: typeof state.activeTool; sync: boolean; repere: boolean; riquadro: string } | null = null
function ripristinaIngresso(): void {
  if (!ingresso) return
  if (state.activeTool !== ingresso.strumento) setPrimaryTool(ingresso.strumento)
  if (state.syncEnabled !== ingresso.sync) toggleSync()
  if (state.refLinesEnabled !== ingresso.repere) toggleReferenceLines()
  if (state.activeViewportId !== ingresso.riquadro) setActiveViewport(ingresso.riquadro)
}

// ---------------------------------------------------------------------------------------------
// Prove in processo isolato: ognuna in un lancio a sé, con `solo=chiusura-isolata/<NOME>`
// e, per il suo rosso, `solo=chiusura-isolata/<NOME>/<manopola>`. Lasciano Lastra in uno stato da
// cui non si torna (bloccata, o con la finestra ricaricata): niente pulizia a fine passo, il
// processo lo termina il banco con `autorunDone`.

/**
 * `-CHIUSURA-INCOMPLETA`: guasto all'inizio di `teardownViewports` durante «Chiudi», con il main
 * che conferma. Strato presente e opaco sopra i pixel di X rimasti, screenshot e tasti rifiutati,
 * avviso che prevale, ingressi rifiutati e Lastra bloccata anche dopo la conferma.
 */
async function controlloChiusuraIncompleta(dir: string): Promise<Esito> {
  ascoltaReferto()
  await apri(dir)
  await miniatureFerme()
  const x = studioDi(dir)
  if (!x) return guasto('uno studio aperto')
  const serie = [...x.series].sort((a, b) => b.imageIds.length - a.imageIds.length)[0]
  const visto = (await mostra('vp-1', serie.seriesInstanceUID)) && serie.imageIds.length > 1
  // Il guasto colpisce il solo smontaggio di «Chiudi» (un colpo), prima che il DOM si svuoti. La
  // risposta del main resta ferma dopo la revoca: in quella finestra i pixel di X sono ancora a
  // schermo e lo strato li deve coprire. `eseguiChiudi` rilancia poi l'errore (nell'uso lo scrive
  // `runUi`), e il rigetto è la prova che il guasto è avvenuto.
  provaChiusuraStudio.guastoTeardown = true
  await cancello('on', 'close-all-dopo')
  let rigetto = ''
  const chiusura = closeAll().catch((e: unknown) => {
    rigetto = String(e)
  })
  const ferma = await inAttesaAl('close-all-dopo')
  provaChiusuraStudio.guastoTeardown = false
  const pixelSotto = document.querySelector('#viewports .cell.has-image') !== null && (stackVp('vp-1')?.getImageIds?.().length ?? 0) > 0
  const strato = document.getElementById('copertura')
  const sopra = (id: string): boolean => {
    const r = document.getElementById(id)?.getBoundingClientRect()
    if (!r || !strato) return false
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return el !== null && strato.contains(el)
  }
  const stile = strato ? getComputedStyle(strato) : null
  const opaco = stile !== null && stile.opacity === '1' && stile.backgroundColor.startsWith('rgb(')
  const coperto = sopra('viewports') && sopra('sidebar') && sopra('toolbar') && opaco
  const scatto = await exportViewportsArea('prova-chiusura-incompleta')
  // Si confronta l'immagine mostrata, non l'indice: la passata riordina la serie e l'indice della
  // stessa immagine può cambiare da sé.
  const immaginePrima = stackVp('vp-1')?.getCurrentImageId()
  const tasto = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
  document.body.dispatchEvent(tasto)
  await sleep(300)
  const immagineDopo = stackVp('vp-1')?.getCurrentImageId()
  const incompleta = t('stato.chiusuraIncompleta')
  const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''
  setStatus('messaggio di prova', 'info') // fuori catalogo: solo per i test
  const sopraMessaggio = barra() === incompleta
  const chiusuraStudio = await closeStudy(x).catch(() => 'rigetto')
  await sleep(300)
  const sopraChiusura = barra() === incompleta
  const aperte = contaReferto('aperta')
  if (x.documenti[0]) richiediReferto(x.documenti[0])
  await sleep(1500)
  const refertoRifiutato = contaReferto('aperta') === aperte
  await cancello('rilascia', 'close-all-dopo')
  await chiusura
  await sleep(300)
  const confermata = statoProtocollo.corrente?.conclusa === true
  const ancoraCoperto = document.getElementById('copertura') !== null && datiCoperti()
  return chiudiControlli(
    [
      ['X mostrato, serie con più immagini', visto, 'pre'],
      ['«Chiudi» rigetta col guasto iniettato', rigetto.includes('guasto iniettato'), 'pre'],
      ['risposta del main ferma dopo la revoca', ferma, 'pre'],
      ['conferma del main arrivata dopo il rilascio', confermata, 'pre'],
      ['pixel di X ancora a schermo sotto lo strato', pixelSotto, 'pre'],
      ['strato opaco sopra visore, barra laterale e barra degli strumenti', coperto],
      ['screenshot via API rifiutato', scatto === null],
      ['tasti fermati: lo scorrimento non muove l\'immagine', immaginePrima !== undefined && immagineDopo === immaginePrima],
      ['avviso di chiusura incompleta sopra ogni altro messaggio', sopraMessaggio && sopraChiusura],
      ['referto rifiutato', refertoRifiutato],
      ['Lastra resta bloccata e coperta dopo la conferma', !ingressoAmmesso() && ancoraCoperto]
    ],
    { confermata, pixelSotto, coperto, opaco, scatto, tastoFermato: tasto.defaultPrevented, stessaImmagine: immagineDopo === immaginePrima, chiusuraStudio, barra: barra().slice(0, 60) }
  )
}

/**
 * `-AVVIO`: la prima lettura dell'avvio rigettata dal main (armato dall'ambiente), la seconda
 * riesce. Lo scenario parte ad app pronta, **prima** della lettura riuscita: avviso in barra e
 * ingresso rifiutato, poi, a lettura riuscita, prima apertura e prima chiusura di studio.
 */
async function controlloAvvio(dir: string, dir2: string): Promise<Esito> {
  const primaDellaLettura = statoProtocollo.sessione === null
  const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''
  // L'avviso del nuovo tentativo dura quanto la seconda lettura (millisecondi): si registra la barra.
  const registro = registraBarra()
  await window.api.autorunAllow()
  await openPath(dir)
  const rifiutato = state.studies.length === 0
  const avvisoAttesa = barra() === t('stato.avvioInAttesa') || barra() === t('stato.avvioRiprovo')
  const pronta = await Promise.race([preparaProtocollo().then(() => true), sleep(TEMPO_ROSSO_MS).then(() => false)])
  await sleep(200)
  const avvisoRiprovo = registro.ferma().includes(t('stato.avvioRiprovo'))
  let aperti = 0
  let chiusura = ''
  if (pronta) {
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    aperti = state.studies.length
    const x = studioDi(dir2)
    if (x) chiusura = await closeStudy(x)
  }
  return chiudiControlli(
    [
      ['scenario partito prima della lettura riuscita', primaDellaLettura, 'pre'],
      ['ingresso rifiutato prima della lettura riuscita', rifiutato],
      ['avviso d\'attesa in barra', avvisoAttesa],
      ['avviso di nuovo tentativo dopo il primo fallimento', avvisoRiprovo],
      ['seconda lettura riuscita entro il termine del banco', pronta],
      ['barra libera dopo la lettura riuscita', pronta && barra() !== t('stato.avvioRiprovo')],
      ['prima apertura riuscita', aperti >= 2],
      ['prima chiusura di studio riuscita', chiusura === 'chiuso']
    ],
    { primaDellaLettura, rifiutato, pronta, aperti, chiusura, termine: TEMPO_ROSSO_MS }
  )
}

/**
 * `-RICARICA`, in due fasi tenute dal main. Fase 0: «Chiudi» A
 * fermo prima della revoca, poi il main ricarica la finestra (la pagina muore qui). Fase 1, nella
 * finestra nuova: X e Y aperti col referto di Y, rilascio di A, che risponde `sostituita` e non
 * revoca; X e Y restano serviti fino a «Chiudi» B, che revoca davvero e sblocca.
 */
const MARCA_RICARICA = 'marca del passo CHIUDI-STUDIO-RICARICA'
async function controlloRicarica(dir: string, dir2: string): Promise<Esito> {
  if ((await window.api.autorunFase()) === 0) {
    await apri(dir)
    await miniatureFerme()
    await window.api.diagMark(MARCA_RICARICA)
    await cancello('on', 'close-all-prima')
    void closeAll()
    await inAttesaAl('close-all-prima')
    await window.api.autorunRicarica()
    // La pagina sta per sparire: niente esito da questa fase.
    return new Promise<Esito>(() => undefined)
  }
  ascoltaReferto()
  const aFermo = ((await cancello('stato', 'close-all-prima')) as { inAttesa: number }).inAttesa === 1
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const x = studioDi(dir2)
  const y = studioDi(dir)
  const refY = y?.documenti[0]
  if (!x || !y || !refY) return guasto('X e Y aperti nella finestra nuova, Y con un referto')
  const aperte = contaReferto('aperta')
  richiediReferto(refY)
  const refertoY = await finche(() => contaReferto('aperta') > aperte, 8000)
  const prima = [await statoDelPrimo(x), await statoDelPrimo(y)]
  await cancello('rilascia', 'close-all-prima')
  await sleep(800)
  const righeA = (await window.api.autorunRegistro(MARCA_RICARICA)) ?? []
  const dopoA = [await statoDelPrimo(x), await statoDelPrimo(y)]
  const chiuse = contaReferto('chiusa')
  const marcaB = `marca del passo CHIUDI-STUDIO-RICARICA B ${crypto.randomUUID()}`
  await window.api.diagMark(marcaB)
  await closeAll()
  const righeB = (await window.api.autorunRegistro(marcaB)) ?? []
  const dopoB = [await statoDelPrimo(x), await statoDelPrimo(y)]
  const refertoChiuso = await finche(() => contaReferto('chiusa') > chiuse, 3000)
  const sbloccato = ingressoAmmesso() && avvisoFissoAttuale() === null
  return chiudiControlli(
    [
      ['«Chiudi» A fermo prima della revoca oltre il ricaricamento', aFermo, 'pre'],
      ['X e Y serviti nella finestra nuova, referto di Y aperto', prima.every((v) => v === 200) && refertoY, 'pre'],
      ['A scartato come comando di una finestra sostituita', righeA.some((l) => l.includes('comando di una finestra sostituita'))],
      // `righeA` è letto prima della marca di B: sono le sole righe da A in poi.
      ['A non revoca', contaRighe(righeA, REVOCA) === 0],
      ['X e Y 200 fino a B', dopoA.every((v) => v === 200)],
      ['B revoca davvero', contaRighe(righeB, REVOCA) === 1 && dopoB.every((v) => v === 403)],
      ['referto di Y chiuso da B', refertoChiuso],
      ['Lastra sbloccata solo dopo B', sbloccato]
    ],
    { aFermo, prima, dopoA, dopoB, righeA: righeA.length, revocheB: contaRighe(righeB, REVOCA) }
  )
}

interface ProvaIsolata {
  cheCosa: string
  f: (ctx: Contesto) => Promise<Esito>
  /** manopola → [nome del rosso, controlli che devono fallire] */
  rossi: Record<string, [string, string[]]>
}

const PROVE_ISOLATE: Record<string, ProvaIsolata> = {
  'CHIUSURA-INCOMPLETA': {
    cheCosa: 'guasto dello smontaggio a «Chiudi» confermato dal main: dati coperti, azioni spente, Lastra bloccata fino all\'uscita',
    f: (ctx) => controlloChiusuraIncompleta(ctx.dir),
    rossi: {
      senzaCopertura: ['COPERTURA', ['strato opaco sopra', 'screenshot via API rifiutato']],
      senzaTeardownNelloSblocco: ['TEARDOWN-NELLO-SBLOCCO', ['Lastra resta bloccata e coperta dopo la conferma']]
    }
  },
  AVVIO: {
    cheCosa: 'prima lettura dell\'avvio rigettata, la seconda riesce: avviso e ingressi rifiutati fino alla lettura, poi apertura e chiusura di studio',
    f: (ctx) => controlloAvvio(ctx.dir, ctx.dir2 ?? ''),
    rossi: { senzaRiletturaAvvio: ['RILETTURA-AVVIO', ['seconda lettura riuscita']] }
  },
  RICARICA: {
    cheCosa: '«Chiudi» A fermo, finestra ricaricata, X e Y aperti, A rilasciato: A sostituita senza revoca, B revoca e sblocca',
    f: (ctx) => controlloRicarica(ctx.dir, ctx.dir2 ?? ''),
    rossi: { senzaSessione: ['SESSIONE', ['X e Y 200 fino a B']] }
  },
  // Lo scenario sta con l'esportazione.
  'ESPORTA-RICARICA': {
    cheCosa: 'pagina ricaricata a copia trattenuta e a rename trattenuto: adottata a ingressi spenti, poi «sessione persa» e «conclusa»',
    f: (ctx) => controlloEsportaRicarica(ctx),
    rossi: {}
  }
}

/** `solo=chiusura-isolata/<NOME>[/<manopola>]`: una prova in processo isolato, o il suo rosso. */
export async function scenarioIsolato(ctx: Contesto, spec: string): Promise<void> {
  const [nome, nomeManopola] = spec.split('/')
  const prova = PROVE_ISOLATE[nome]
  if (!prova) {
    console.log(`CHIUDI-STUDIO-${nome}: prova isolata sconosciuta (FALLITO)`)
    return
  }
  // Ogni lancio lascia una schermata finale (il verificatore ne vuole almeno una; in
  // `-CHIUSURA-INCOMPLETA` mostra lo strato su tutta la finestra).
  const schermata = `iso-${nome}${nomeManopola ? `-${nomeManopola}` : ''}`
  if (!nomeManopola) {
    await passo(`CHIUDI-STUDIO-${nome}`, prova.cheCosa, () => prova.f(ctx))
    return shot(schermata)
  }
  const rosso = prova.rossi[nomeManopola]
  if (!rosso) {
    console.log(`CHIUDI-STUDIO-ROSSO-${nome}: manopola ${nomeManopola} senza rosso dichiarato (FALLITO)`)
    return
  }
  const [nomeRosso, attesi] = rosso
  await banco.rosso({ tag: `CHIUDI-STUDIO-ROSSO-${nomeRosso}`, nomeManopola, attesi, f: () => prova.f(ctx), processoIsolato: true })
  await shot(schermata)
}

export async function scenarioChiusuraStudio(ctx: Contesto): Promise<void> {
  const { dir, dir2, dirBig } = ctx
  if (!dir2) {
    console.log('CHIUDI-STUDIO: saltato (nessuna seconda cartella in DVIEW_AUTORUN)')
    return
  }
  ingresso = { strumento: state.activeTool, sync: state.syncEnabled, repere: state.refLinesEnabled, riquadro: state.activeViewportId }
  try {
    await passiChiusuraStudio(dir, dir2, dirBig)
  } finally {
    ripristinaIngresso()
    ingresso = null
  }
}

/** Una chiusura rifiutata non tocca niente: stessi studi, X ancora servito, nessuna chiusura in corso. */
async function rifiutaSenzaMutare(x: StudyInfo): Promise<{ possibile: boolean; esito: string; intatto: boolean; stato: number[] }> {
  const possibile = chiusuraStudioPossibile(x)
  const studiPrima = state.studies.length
  // La risposta del main prima e dopo, non un 200 presunto: lo studio senza UID di
  // `testdata-ambiguo` può avere un'altra risposta già prima.
  const prima = await statoDelPrimo(x)
  const esito = await closeStudy(x)
  const dopo = await statoDelPrimo(x)
  const intatto = state.studies.length === studiPrima && state.studies.includes(x) && dopo === prima
  return { possibile, esito, intatto, stato: [prima, dopo] }
}

/**
 * `-SPENTA-API`: tre ingressi trattenuti, uno alla volta: una scansione ferma allo `stat`
 * (`loadDirectory`), un `openPath` fermo allo stesso punto, un ingresso in MPR fermo alla lettura. In
 * ognuno `chiusuraStudioPossibile` è falsa e `closeStudy` via API rifiuta senza mutare; vera al rilascio.
 */
async function controlloSpentaApi(dir: string, dir2: string, dirBig: string): Promise<Esito> {
  await apri(dir)
  await miniatureFerme()
  const x = studioDi(dir)
  const uid = x && volumetricaDi(x)
  if (!x || !uid) return guasto('uno studio aperto con una serie volumetrica')
  const attesa = async (nome?: string): Promise<boolean> =>
    finche(async () => ((await cancello('stato', nome)) as { inAttesa: number }).inAttesa > 0, 15000)

  // 1. Scansione ferma allo `stat`.
  await window.api.autorunAllow()
  await cancello('on', 'scan-start')
  const scansione = loadDirectory(dir2)
  const fermo1 = await attesa('scan-start')
  const r1 = await rifiutaSenzaMutare(x)
  await cancello('rilascia', 'scan-start')
  await entroMs(scansione, 20000)
  const vera1 = await finche(() => chiusuraStudioPossibile(x), 15000)

  // 2. `openPath` in volo, fermo allo stesso punto.
  await window.api.autorunAllow()
  await cancello('on', 'scan-start')
  const apertura = openPath(dirBig)
  const fermo2 = await attesa('scan-start')
  const r2 = await rifiutaSenzaMutare(x)
  await cancello('rilascia', 'scan-start')
  await entroMs(apertura, 60000)
  const vera2 = await finche(() => chiusuraStudioPossibile(x), 60000)

  // 3. Ingresso in MPR fermo alla lettura.
  cache.purgeCache()
  await cancello('on')
  const ingresso = enterMpr(uid)
  const fermo3 = await finche(async () => ingressiMpr.size === 1 && (await attesa()), 15000)
  // Sigillato: la lettura dell'MPR resta ferma, la verifica di X (una `fetch`) passa.
  await cancello('sigilla')
  const r3 = await rifiutaSenzaMutare(x)
  await cancello('rilascia')
  await entroMs(ingresso, 30000)
  const vera3 = await finche(() => chiusuraStudioPossibile(x), 15000)

  return chiudiControlli(
    [
      ['tre ingressi fermi al cancello', fermo1 && fermo2 && fermo3, 'pre'],
      ['chiusura impossibile durante la scansione ferma', !r1.possibile],
      ['closeStudy rifiuta senza mutare durante la scansione ferma', r1.esito === 'rifiutato' && r1.intatto],
      ['chiusura impossibile con openPath in volo', !r2.possibile],
      ['closeStudy rifiuta senza mutare con openPath in volo', r2.esito === 'rifiutato' && r2.intatto],
      ['chiusura impossibile durante l\'ingresso in MPR', !r3.possibile],
      ['closeStudy rifiuta senza mutare durante l\'ingresso in MPR', r3.esito === 'rifiutato' && r3.intatto],
      ['chiusura di nuovo possibile a ogni rilascio', vera1 && vera2 && vera3]
    ],
    { r1, r2, r3, vere: [vera1, vera2, vera3] }
  )
}

/**
 * `-RIFIUTO`: la guardia del renderer saltata (`senzaGuardiaUi`), una scansione ferma allo `stat`;
 * `closeStudy` arriva al main, che risponde `occupato`. Il renderer ripiega su «Chiudi»: nessuno
 * studio, tutte le chiavi 403, avviso in barra, riga del rifiuto nel registro.
 */
async function controlloRifiuto(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  const prima = [await statoDelPrimo(x), await statoDelPrimo(y)]
  await window.api.autorunAllow()
  await cancello('on', 'scan-start')
  const scansione = loadDirectory(dir)
  const ferma = await finche(async () => ((await cancello('stato', 'scan-start')) as { inAttesa: number }).inAttesa > 0, 15000)
  const marca = `marca del passo CHIUDI-STUDIO-RIFIUTO ${crypto.randomUUID()}`
  await window.api.diagMark(marca)
  const barra = registraBarra()
  provaChiusuraStudio.senzaGuardiaUi = true
  let risultato: string
  try {
    risultato = await closeStudy(x)
  } finally {
    provaChiusuraStudio.senzaGuardiaUi = false
  }
  await cancello('rilascia', 'scan-start')
  await entroMs(scansione, 20000)
  await sleep(300)
  const messaggi = barra.ferma()
  const dopo = [await statoDelPrimo(x), await statoDelPrimo(y)]
  const righe = (await window.api.autorunRegistro(marca)) ?? []
  const rifiuto = righe.some((l) => l.includes('CHIUSURA di uno studio rifiutata: lettore in moto'))
  const avviso = messaggi.includes(t('stato.chiusuraDiventataChiudi'))
  return chiudiControlli(
    [
      ['X e Y serviti, scansione ferma allo stat', prima.every((v) => v === 200) && ferma, 'pre'],
      ['closeStudy ripiega su «Chiudi»', risultato === 'diventataChiudi'],
      ['nessuno studio aperto', state.studies.length === 0],
      ['tutte le chiavi 403', dopo.every((v) => v === 403)],
      ['avviso in barra', avviso],
      ['riga del rifiuto nel registro', rifiuto]
    ],
    { prima, dopo, risultato, studi: state.studies.length, messaggi: messaggi.map((m) => m.slice(0, 60)), righe: righe.length }
  )
}

/**
 * `-ESITO-STESSA-GEN`: `closeStudy` di X sospeso al cancello del main dopo il fissaggio dei
 * bersagli; un `openPath` di X durante la sospensione è rifiutato in silenzio (chiusura di studio in
 * corso, nessuna chiave nuova); rilasciato, la chiusura conclude e la riapertura di X riesce con una
 * chiave nuova servita.
 */
async function controlloStessaGen(dir: string, dir2: string): Promise<Esito> {
  ascoltaChiavi()
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const x = studioDi(dir2)
  if (!x) return guasto('studio X aperto')
  await cancello('on', 'close-study')
  const chiusura = closeStudy(x)
  const sospesa = await finche(async () => ((await cancello('stato', 'close-study')) as { inAttesa: number }).inAttesa > 0, 15000)
  const chiaviPrima = chiaviDi(dir2).length
  const barra = registraBarra()
  await window.api.autorunAllow()
  const tentativo = openPath(dir2)
  const tentativoFinito = await entroMs(tentativo, 10000)
  const messaggiDurante = barra.ferma()
  const chiaviDurante = chiaviDi(dir2).length
  await cancello('rilascia', 'close-study')
  const risultato = await chiusura
  await window.api.autorunAllow()
  await openPath(dir2)
  await miniatureFerme()
  const nuove = chiaviDi(dir2).slice(chiaviPrima)
  const xNuovo = studioDi(dir2)
  const statoNuovo = xNuovo ? await statoDelPrimo(xNuovo) : -1
  return chiudiControlli(
    [
      ['closeStudy sospeso dopo il fissaggio dei bersagli', sospesa, 'pre'],
      ['openPath di X concluso durante la sospensione', tentativoFinito],
      ['nessuna chiave nuova durante la sospensione', chiaviDurante === chiaviPrima],
      ['rifiuto in silenzio', messaggiDurante.length <= 1],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['riapertura di X con una chiave nuova servita', nuove.length === 1 && statoNuovo === 200]
    ],
    { chiaviPrima, chiaviDurante, nuove: nuove.length, statoNuovo, risultato, messaggi: messaggiDurante.length }
  )
}

// Variante 3 di `-ESITO`: un ascoltatore di `studies-updated` che solleva mentre è armato.
let eccezioneArmata = false
let ascoltoEccezione = false
function armaEccezione(): void {
  if (!ascoltoEccezione) {
    ascoltoEccezione = true
    on('studies-updated', () => {
      if (eccezioneArmata) throw new TypeError('SENTINELLA-ECCEZIONE iniettata dalla prova')
    })
  }
  eccezioneArmata = true
}

const inAttesaAl = async (nome: string): Promise<boolean> =>
  finche(async () => ((await cancello('stato', nome)) as { inAttesa: number }).inAttesa > 0, 15000)

/** Due studi aperti, X = `dir2`, Y = `dir`. */
async function dueStudi(dir: string, dir2: string): Promise<{ x: StudyInfo; y: StudyInfo } | null> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const x = studioDi(dir2)
  const y = studioDi(dir)
  return x && y ? { x, y } : null
}

/**
 * Il rosso di `senzaTempoMassimo`: `closeStudy` fermo nel main prima della mutazione. Col
 * tempo massimo la chiusura si conclude da sé (diventa «Chiudi», `-ESITO` 1); senza, allo scadere
 * del **termine del banco** (`TEMPO_ROSSO_MS`, più lungo del tempo massimo) è ancora appesa, ed è
 * il rosso cercato. Poi il cancello si rilascia, così il rosso non lascia l'autorun fermo.
 */
const TEMPO_ROSSO_MS = TEMPO_ESITO_CHIUSURA_MS * 2 + 2000
async function controlloTempoMassimo(dir: string, dir2: string): Promise<Esito> {
  const d = await dueStudi(dir, dir2)
  if (!d) return guasto('due studi aperti')
  await cancello('on', 'close-study')
  const chiusura = closeStudy(d.x)
  const fermo = await inAttesaAl('close-study')
  const alTermine = await Promise.race([chiusura.then(() => 'conclusa'), sleep(TEMPO_ROSSO_MS).then(() => 'appesa')])
  await cancello('rilascia', 'close-study')
  const dopo = await esitoEntro(chiusura, 10000)
  return chiudiControlli(
    [
      ['closeStudy fermo nel main', fermo, 'pre'],
      ['chiusura conclusa entro il termine del banco', alTermine === 'conclusa'],
      ['chiusura conclusa dopo il rilascio', dopo === 'risolta']
    ],
    { alTermine, dopo, termine: TEMPO_ROSSO_MS }
  )
}

/** Stato di «Chiudi»: nessuno studio, X e Y 403. */
async function statoDiChiudi(x: StudyInfo, y: StudyInfo): Promise<boolean> {
  return state.studies.length === 0 && (await statoDelPrimo(x)) === 403 && (await statoDelPrimo(y)) === 403
}

/**
 * `-ESITO`: sei varianti con i cancelli di `dicom:close-study` (prima e dopo la mutazione) e di
 * `dicom:close-all` (prima della revoca). Ogni variante parte da app vuota e lascia i cancelli
 * aperti; i controlli portano il numero della variante.
 */
async function controlloEsito(dir: string, dir2: string, varianti: number[] = [1, 2, 3, 4, 5, 6]): Promise<Esito> {
  ascoltaReferto()
  ascoltaChiavi()
  const controlli: Array<[string, boolean, 'pre'?]> = []
  const misura: Record<string, unknown> = {}
  const pulisci = async (): Promise<void> => {
    for (const c of ['close-study', 'close-study-dopo', 'close-all-prima', 'close-all-dopo', 'open-document']) await cancello('rilascia', c)
    await sleep(200)
    if (state.studies.length > 0) await closeAll()
  }
  const avviso = (m: string[]): boolean => m.includes(t('stato.chiusuraDiventataChiudi'))
  let d: { x: StudyInfo; y: StudyInfo } | null
  let barra: { ferma: () => string[] }
  let m: string[]

  if (varianti.includes(1)) {
    // (1) Fermo prima della mutazione fino al tempo massimo: diventa «Chiudi».
    d = await dueStudi(dir, dir2)
    if (!d) return guasto('due studi aperti (1)')
    await cancello('on', 'close-study')
    barra = registraBarra()
    const r1 = await closeStudy(d.x)
    m = barra.ferma()
    controlli.push(['(1) closeStudy fermo nel main', (await inAttesaAl('close-study')), 'pre'])
    controlli.push(['(1) stato di «Chiudi» dopo il tempo massimo', r1 === 'diventataChiudi' && (await statoDiChiudi(d.x, d.y))])
    controlli.push(['(1) avviso in barra', avviso(m)])
    misura.v1 = { r1, studi: state.studies.length }
    await pulisci()
  }

  if (varianti.includes(2)) {
    // (2) Mutazione fatta e risposta persa.
    d = await dueStudi(dir, dir2)
    if (!d) return guasto('due studi aperti (2)')
    await cancello('on', 'close-study-dopo')
    barra = registraBarra()
    const r2 = await closeStudy(d.x)
    m = barra.ferma()
    controlli.push(['(2) risposta trattenuta dopo la mutazione', (await inAttesaAl('close-study-dopo')), 'pre'])
    controlli.push(['(2) stato di «Chiudi»', r2 === 'diventataChiudi' && (await statoDiChiudi(d.x, d.y))])
    controlli.push(['(2) avviso in barra', avviso(m)])
    misura.v2 = { r2 }
    await pulisci()
  }

  if (varianti.includes(3)) {
    // (3) Eccezione in un ascoltatore durante l'oblio: chiusura completa, registro con la sola classe.
    d = await dueStudi(dir, dir2)
    if (!d) return guasto('due studi aperti (3)')
    const marca3 = `marca del passo CHIUDI-STUDIO-ESITO 3 ${crypto.randomUUID()}`
    await window.api.diagMark(marca3)
    armaEccezione()
    let r3: string
    try {
      r3 = await closeStudy(d.x)
    } finally {
      eccezioneArmata = false
    }
    const righe3 = (await window.api.autorunRegistro(marca3)) ?? []
    controlli.push(['(3) chiusura completa', r3 === 'chiuso' && (await statoDelPrimo(d.x)) === 403 && (await statoDelPrimo(d.y)) === 200])
    controlli.push(['(3) registro con la classe dell\'errore', righe3.some((l) => l.includes('annuncio fallito') && l.includes('TypeError'))])
    controlli.push(['(3) registro senza il testo dell\'errore', !righe3.some((l) => l.includes('SENTINELLA'))])
    misura.v3 = { r3, righe: righe3.length }
    await pulisci()
  }

  if (varianti.includes(4)) {
    // (4) Esito trattenuto, «Chiudi», apertura di Z, poi esito vecchio rilasciato.
    d = await dueStudi(dir, dir2)
    if (!d) return guasto('due studi aperti (4)')
    await cancello('on', 'close-study-dopo')
    const chiusura4 = closeStudy(d.x)
    const fermo4 = await inAttesaAl('close-study-dopo')
    await closeAll()
    await apri(dir)
    await miniatureFerme()
    const z4 = studioDi(dir)
    barra = registraBarra()
    await cancello('rilascia', 'close-study-dopo')
    const r4 = await chiusura4
    await sleep(300)
    m = barra.ferma()
    controlli.push(['(4) esito trattenuto e Z aperto', fermo4 && !!z4, 'pre'])
    controlli.push(['(4) esito vecchio scartato', r4 === 'scartato'])
    controlli.push(['(4) Z intatto', !!z4 && state.studies.includes(z4) && (await statoDelPrimo(z4)) === 200])
    controlli.push(['(4) nessuna scrittura in barra dall\'esito vecchio', m.length <= 1])
    misura.v4 = { r4, messaggi: m.length }
    await pulisci()
  }

  if (varianti.includes(5)) {
    // (5) close-study e close-all fermi prima della mutazione: stato bloccato fino al rilascio.
    d = await dueStudi(dir, dir2)
    if (!d) return guasto('due studi aperti (5)')
    const marca5 = `marca del passo CHIUDI-STUDIO-ESITO 5 ${crypto.randomUUID()}`
    await window.api.diagMark(marca5)
    await cancello('on', 'close-study')
    await cancello('on', 'close-all-prima')
    const chiusura5 = closeStudy(d.x)
    const bloccato = await finche(() => avvisoFissoAttuale() === t('stato.chiusuraNonConfermata'), 20000)
    const studiPrima5 = state.studies.length
    await window.api.autorunAllow()
    const ingresso5 = openPath(dir)
    await entroMs(ingresso5, 5000)
    const ingressoRifiutato = state.studies.length === studiPrima5
    const barraFissa = document.getElementById('status-msg')?.textContent === t('stato.chiusuraNonConfermata')
    // Un secondo ritentativo: il primo è scattato con l'avviso, il turno dopo cade 5 s più tardi.
    await sleep(6500)
    const righe5 = (await window.api.autorunRegistro(marca5)) ?? []
    const ritentativi = righe5.filter((l) => l.includes('non confermato dal main (tentativo')).length
    await cancello('rilascia', 'close-all-prima')
    const r5 = await chiusura5
    const sbloccato = await finche(() => avvisoFissoAttuale() === null && ingressoAmmesso(), 15000)
    const tutte403 = (await statoDelPrimo(d.x)) === 403 && (await statoDelPrimo(d.y)) === 403
    await apri(dir)
    await miniatureFerme()
    const ingressoDopo = state.studies.length === 1
    const righe5b = (await window.api.autorunRegistro(marca5)) ?? []
    controlli.push(['(5) avviso fisso dopo il tempo massimo', bloccato])
    controlli.push(['(5) ingresso rifiutato durante il blocco', ingressoRifiutato])
    controlli.push(['(5) avviso ancora fisso dopo l\'ingresso', barraFissa])
    controlli.push(['(5) ritentativi nel registro', ritentativi >= 2])
    controlli.push(['(5) al rilascio tutte le chiavi 403', tutte403 && r5 === 'diventataChiudi'])
    controlli.push(['(5) sbloccato, conferma nel registro', sbloccato && righe5b.some((l) => /CHIUSURA confermata dopo \d+ tentativi/.test(l))])
    controlli.push(['(5) un ingresso riesce dopo lo sblocco', ingressoDopo])
    misura.v5 = { r5, ritentativi, studiPrima5 }
    await pulisci()
  }

  if (varianti.includes(6)) {
    // (6) close-study fermo prima della mutazione; recupero con «Chiudi» confermato; riapertura di X e
    // Z, referto di X aperto; poi il rilascio della vecchia invocazione: il main risponde `scaduto`.
    d = await dueStudi(dir, dir2)
    if (!d) return guasto('due studi aperti (6)')
    const marca6 = `marca del passo CHIUDI-STUDIO-ESITO 6 ${crypto.randomUUID()}`
    await window.api.diagMark(marca6)
    await cancello('on', 'close-study')
    const r6 = await closeStudy(d.x)
    await apri(dir2)
    await apri(dir)
    await miniatureFerme()
    const x6 = studioDi(dir2)
    const z6 = studioDi(dir)
    const docX = x6?.documenti[0]
    const aperte6 = contaReferto('aperta')
    if (docX) richiediReferto(docX)
    const refertoAperto = await finche(() => contaReferto('aperta') > aperte6, 8000)
    const chiuse6 = contaReferto('chiusa')
    barra = registraBarra()
    await cancello('rilascia', 'close-study')
    await sleep(500)
    m = barra.ferma()
    const righe6 = (await window.api.autorunRegistro(marca6)) ?? []
    controlli.push(['(6) recupero con «Chiudi», X e Z riaperti, referto di X aperto', r6 === 'diventataChiudi' && !!x6 && !!z6 && refertoAperto, 'pre'])
    controlli.push(['(6) il main risponde scaduto', righe6.some((l) => l.includes('CHIUSURA di uno studio rifiutata: un «Chiudi» è passato in mezzo'))])
    controlli.push(['(6) chiave nuova di X e Z serviti', !!x6 && !!z6 && (await statoDelPrimo(x6)) === 200 && (await statoDelPrimo(z6)) === 200])
    controlli.push(['(6) finestra del referto ancora aperta', contaReferto('chiusa') === chiuse6])
    controlli.push(['(6) nessuna scrittura in barra', m.length <= 1])
    misura.v6 = { r6, messaggi: m.length }
  }

  return chiudiControlli(controlli, misura)
}

const REVOCA = 'CHIUSURA studi: accesso revocato a tutte le cartelle'
const contaRighe = (righe: string[], testo: string): number => righe.filter((l) => l.includes(testo)).length

/**
 * `-ESITO-CHIUDI`, solo «Chiudi». (7) risposta trattenuta dopo la revoca e un
 * `openPath` tentato prima del tempo massimo: rifiutato, nessuna chiave nuova, sblocco alla conferma.
 * (8) «Chiudi» A col primo tentativo fermo prima della revoca e il ritentativo che revoca; chiusura B
 * completa; Z aperto col referto; rilascio del tentativo vecchio di A: `già revocato`, niente cambia.
 * Poi una seconda pressione di «Chiudi» con uno in corso non fa niente.
 */
async function controlloEsitoChiudi(dir: string, dir2: string, soloSette = false): Promise<Esito> {
  ascoltaReferto()
  ascoltaChiavi()
  const controlli: Array<[string, boolean, 'pre'?]> = []

  // (7)
  const d = await dueStudi(dir, dir2)
  if (!d) return guasto('due studi aperti (7)')
  await cancello('on', 'close-all-dopo')
  const chiudi7 = closeAll()
  const trattenuta = await inAttesaAl('close-all-dopo')
  const chiaviPrima = chiaviDi(dir).length
  await window.api.autorunAllow()
  const tentativo = openPath(dir)
  await entroMs(tentativo, 3000)
  const rifiutato = state.studies.length === 0 && chiaviDi(dir).length === chiaviPrima
  const bloccatoPrima = !ingressoAmmesso()
  await cancello('rilascia', 'close-all-dopo')
  await chiudi7
  const sbloccato7 = ingressoAmmesso() && avvisoFissoAttuale() === null
  controlli.push(['(7) risposta trattenuta dopo la revoca', trattenuta, 'pre'])
  controlli.push(['(7) openPath di Z rifiutato, nessuna chiave nuova', rifiutato && bloccatoPrima])
  controlli.push(['(7) sblocco alla conferma', sbloccato7])
  if (soloSette) return chiudiControlli(controlli, { rifiutato, bloccatoPrima, studi: state.studies.length })

  // (8)
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const marca = `marca del passo CHIUDI-STUDIO-ESITO-CHIUDI 8 ${crypto.randomUUID()}`
  await window.api.diagMark(marca)
  await cancello('on', 'close-all-prima')
  const chiudiA = closeAll()
  const primoFermo = await inAttesaAl('close-all-prima')
  // Sigillato: il primo tentativo resta fermo, il ritentativo (5 s dopo) passa e revoca.
  await cancello('sigilla', 'close-all-prima')
  await chiudiA
  await apri(dir2)
  await miniatureFerme()
  await closeAll()
  await apri(dir)
  await miniatureFerme()
  const z = studioDi(dir)
  const docZ = z?.documenti[0]
  const aperte = contaReferto('aperta')
  if (docZ) richiediReferto(docZ)
  const refertoZ = await finche(() => contaReferto('aperta') > aperte, 8000)
  const chiuse = contaReferto('chiusa')
  const generazionePrima = statoProtocollo.generazioneNota
  await cancello('rilascia', 'close-all-prima')
  await sleep(500)
  const righe = (await window.api.autorunRegistro(marca)) ?? []
  controlli.push(['(8) primo tentativo di A fermo, Z aperto col referto', primoFermo && !!z && refertoZ, 'pre'])
  controlli.push(['(8) il tentativo vecchio di A non revoca', contaRighe(righe, 'tentativo ripetuto di un «Chiudi» già applicato') >= 1])
  controlli.push(['(8) generazione nota invariata', statoProtocollo.generazioneNota === generazionePrima])
  controlli.push(['(8) Z servito e referto di Z aperto', !!z && (await statoDelPrimo(z)) === 200 && contaReferto('chiusa') === chiuse])
  controlli.push(['(8) una revoca per A e una per B', contaRighe(righe, REVOCA) === 2])

  // Seconda pressione con un «Chiudi» in corso: stessa promessa, una sola revoca.
  const marca2 = `marca del passo CHIUDI-STUDIO-ESITO-CHIUDI doppia ${crypto.randomUUID()}`
  await window.api.diagMark(marca2)
  const p1 = closeAll()
  const p2 = closeAll()
  await p1
  const righe2 = (await window.api.autorunRegistro(marca2)) ?? []
  controlli.push(['seconda pressione senza effetto', p1 === p2 && contaRighe(righe2, REVOCA) === 1])

  return chiudiControlli(controlli, { revoche8: contaRighe(righe, REVOCA), revocheDoppia: contaRighe(righe2, REVOCA), generazionePrima, generazioneDopo: statoProtocollo.generazioneNota })
}

/**
 * `-ESITO-RISPOSTA-VECCHIA` (10): la risposta del primo tentativo di A trattenuta dopo la revoca; il
 * ritentativo conferma e sblocca; chiusura B completa; Z aperto; «Chiudi» C fermo prima della revoca;
 * consegna della risposta vecchia di A: scartata (C resta bloccato, generazione nota e barra
 * invariate); al rilascio di C, Z 403 e sblocco.
 */
async function controlloRispostaVecchia(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  await cancello('on', 'close-all-dopo')
  const chiudiA = closeAll()
  const fermaA = await inAttesaAl('close-all-dopo')
  await cancello('sigilla', 'close-all-dopo')
  await chiudiA
  await apri(dir2)
  await miniatureFerme()
  await closeAll()
  await apri(dir)
  await miniatureFerme()
  const z = studioDi(dir)
  await cancello('on', 'close-all-prima')
  const chiudiC = closeAll()
  const fermoC = await inAttesaAl('close-all-prima')
  const generazionePrima = statoProtocollo.generazioneNota
  const barra = registraBarra()
  await cancello('rilascia', 'close-all-dopo')
  await sleep(500)
  const messaggi = barra.ferma()
  const cAncoraBloccato = !ingressoAmmesso() && chiusuraGlobaleInCorso()
  const generazioneInvariata = statoProtocollo.generazioneNota === generazionePrima
  await cancello('rilascia', 'close-all-prima')
  await chiudiC
  const zNegato = !!z && (await statoDelPrimo(z)) === 403
  return chiudiControlli(
    [
      ['risposta di A trattenuta, Z aperto, C fermo prima della revoca', fermaA && !!z && fermoC, 'pre'],
      ['C resta bloccato dopo la risposta vecchia', cAncoraBloccato],
      ['generazione nota invariata', generazioneInvariata],
      ['barra invariata', messaggi.length <= 1],
      ['al rilascio di C, Z 403 e sblocco', zNegato && ingressoAmmesso()]
    ],
    { generazionePrima, generazioneDopo: statoProtocollo.generazioneNota, messaggi: messaggi.length }
  )
}

// ---------------------------------------------------------------------------------------------
// Passi del tasto vero: la crocetta sulla testata della card, premuta con `focus()` e `click()`
// come gli altri tasti dell'autorun.

/** La crocetta della card di uno studio, o `null` se la card non c'è. */
const crocettaDi = (studio: StudyInfo): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>(`#study-list .study-card[data-study-uid="${CSS.escape(studio.studyInstanceUID)}"] .study-close`)
const spenta = (b: HTMLButtonElement | null, motivo: 'sidebar.chiudiStudio.attendi' | 'sidebar.chiudiStudio.ambiguo'): boolean =>
  b !== null && b.getAttribute('aria-disabled') === 'true' && b.title === t(motivo)
const accesa = (b: HTMLButtonElement | null): boolean =>
  b !== null && !b.hasAttribute('aria-disabled') && b.title === t('sidebar.chiudiStudio.titolo')
const confermaAperta = (): HTMLElement | null => document.querySelector<HTMLElement>('#study-list .confirm-studio')
/** La chiusura avviata dal tasto è finita: `n` studi e nessuna chiusura in corso. */
const chiusuraFinita = (n: number): Promise<boolean> =>
  finche(() => state.studies.length === n && (n === 0 || chiusuraStudioPossibile(state.studies[0])), 10000)

/**
 * `-BASE-TASTO`: la crocetta vera. (1) Studio senza misure: chiude subito, senza conferma.
 * (2) Studio con due misure, l'altro con una: la conferma conta le due, Esc la chiude e rende il
 * fuoco alla crocetta; di nuovo, «Chiudi lo studio» chiude, e il fuoco va sulla crocetta della card
 * rimasta, che torna accesa. (3) L'ultimo studio, con la sua misura: conferma, poi «Chiudi», e il
 * fuoco va su «Apri».
 */
async function controlloBaseTasto(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const resta0 = studioDi(dir)
  const chiuso0 = studioDi(dir2)
  if (!resta0 || !chiuso0) return guasto('due studi aperti')

  // 1. Senza misure: nessuna conferma.
  const croce0 = crocettaDi(chiuso0)
  const accese0 = accesa(croce0) && accesa(crocettaDi(resta0))
  croce0?.focus()
  croce0?.click()
  const senzaConferma = confermaAperta() === null
  const chiuso1 = await chiusuraFinita(1)
  const fuoco1 = document.activeElement === crocettaDi(resta0)

  // 2. Con misure: conferma, Esc, conferma, chiusura.
  await apri(dir2)
  await miniatureFerme()
  const resta = studioDi(dir)
  const chiuso = studioDi(dir2)
  if (!resta || !chiuso) return guasto('lo studio chiuso riaperto')
  await setStackLayout('1x2')
  const vistoA = await mostra('vp-1', resta.series[0].seriesInstanceUID)
  const vistoB = await mostra('vp-2', chiuso.series[0].seriesInstanceUID)
  addMeasurement(LengthTool.toolName, 'vp-1', [[40, 40], [120, 90]])
  addMeasurement(LengthTool.toolName, 'vp-2', [[40, 40], [120, 90]])
  addMeasurement(LengthTool.toolName, 'vp-2', [[60, 120], [140, 160]])
  const misureChiuso = contaMisure(chiuso)
  const croce = crocettaDi(chiuso)
  const croceResta = crocettaDi(resta)
  croce?.focus()
  croce?.click()
  const box = confermaAperta()
  const domanda = box?.querySelector('strong')?.textContent ?? ''
  const spiegazione = box?.querySelector('p')?.textContent ?? ''
  const testiGiusti = domanda === t('sidebar.chiudiStudio.domanda') && spiegazione === t('sidebar.chiudiStudio.testo')
  const fuocoAnnulla = box !== null && document.activeElement === box.querySelector('.btn:not(.btn-danger)')
  ;(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await sleep(50)
  const escChiude = confermaAperta() === null && document.activeElement === croce && state.studies.length === 2
  croce?.click()
  confermaAperta()?.querySelector<HTMLButtonElement>('.btn-danger')?.click()
  const chiuso2 = await chiusuraFinita(1)
  await sleep(300)
  const fuoco2 = croceResta !== null && document.activeElement === croceResta
  const restaAccesa = await finche(() => accesa(croceResta), 3000)
  const misureResta = contaMisure(resta)
  const statoChiuso = await statoDelPrimo(chiuso)
  const barra = document.getElementById('status-msg')?.textContent ?? ''

  // 3. L'ultimo studio, con la sua misura: conferma, poi «Chiudi».
  croceResta?.focus()
  croceResta?.click()
  const domanda3 = confermaAperta()?.querySelector('strong')?.textContent ?? ''
  const spiegazione3 = confermaAperta()?.querySelector('p')?.textContent ?? ''
  confermaAperta()?.querySelector<HTMLButtonElement>('.btn-danger')?.click()
  const vuoto = await chiusuraFinita(0)
  await sleep(300)
  const fuoco3 = document.activeElement === document.getElementById('btn-open')
  const statoResta = await statoDelPrimo(resta)

  return chiudiControlli(
    [
      ['due crocette accese', accese0, 'pre'],
      ['due riquadri mostrati', vistoA && vistoB, 'pre'],
      ['due misure nello studio da chiudere', misureChiuso === 2, 'pre'],
      ['senza misure nessuna conferma', senzaConferma],
      ['senza misure chiuso dalla crocetta', chiuso1],
      ['fuoco sulla crocetta della card rimasta', fuoco1 && fuoco2],
      ['la conferma con la domanda e la spiegazione di uno studio fra altri', testiGiusti],
      ['fuoco su Annulla alla conferma', fuocoAnnulla],
      ['Esc chiude la conferma e rende il fuoco', escChiude],
      ['chiuso dalla conferma', chiuso2 && statoChiuso === 403],
      ['barra: studio chiuso', barra === tn('stato.unoStudioChiuso', 1)],
      ['crocetta rimasta accesa', restaAccesa],
      ['misura dello studio rimasto intatta', misureResta === 1],
      ['ultimo studio: conferma con la sua misura e la spiegazione dell\'ultimo', domanda3 === t('sidebar.chiudiStudio.domanda') && spiegazione3 === t('sidebar.chiudiStudio.testoUltimo')],
      ['ultimo studio chiuso con «Chiudi»', vuoto && statoResta === 403],
      ['fuoco su «Apri» dopo l\'ultimo studio', fuoco3]
    ],
    { misureChiuso, misureResta, statoChiuso, statoResta, domanda, spiegazione, domanda3, spiegazione3, barra, fuoco: [fuoco1, fuoco2, fuoco3], attivo: document.activeElement?.id ?? document.activeElement?.className ?? null }
  )
}

/** Una crocetta spenta premuta non fa niente: stessi studi, X ancora servito, nessuna conferma. */
async function premiSpenta(x: StudyInfo): Promise<{ spenta: boolean; intatto: boolean; titolo: string; diagnosi: Record<string, unknown> }> {
  const b = crocettaDi(x)
  const titolo = b?.title ?? ''
  const prima = await statoDelPrimo(x)
  const studiPrima = state.studies.length
  // Lo stato si guarda nell'istante del clic: l'ingresso trattenuto può concludersi subito dopo, e
  // allora la crocetta si riaccende come deve (senza questo, a scala 1 il passo falliva 2 volte su 6).
  const spentaAlClic = spenta(b, 'sidebar.chiudiStudio.attendi')
  b?.focus()
  b?.click()
  await sleep(100)
  const dopo = await statoDelPrimo(x)
  const intatto = confermaAperta() === null && state.studies.length === studiPrima && state.studies.includes(x) && dopo === prima
  const viva = crocettaDi(x)
  return {
    spenta: spentaAlClic,
    intatto,
    titolo,
    diagnosi: {
      stessoTasto: viva === b,
      spentaDopo: spenta(viva, 'sidebar.chiudiStudio.attendi'),
      possibileDopo: chiusuraStudioPossibile(x),
      ingressiMprDopo: ingressiMpr.size
    }
  }
}

/**
 * `-SPENTA-TASTO`: i tre ingressi trattenuti di `-SPENTA-API`, guardati sulla crocetta: spenta
 * con il motivo nel tooltip in ognuno, premuta non fa niente, accesa al rilascio.
 */
async function controlloSpentaTasto(dir: string, dir2: string, dirBig: string): Promise<Esito> {
  await apri(dir)
  await miniatureFerme()
  const x = studioDi(dir)
  const uid = x && volumetricaDi(x)
  if (!x || !uid) return guasto('uno studio aperto con una serie volumetrica')
  const accesaPrima = accesa(crocettaDi(x))
  const attesa = async (nome?: string): Promise<boolean> =>
    finche(async () => ((await cancello('stato', nome)) as { inAttesa: number }).inAttesa > 0, 15000)
  const riaccesa = (): Promise<boolean> => finche(() => accesa(crocettaDi(x)), 60000)

  // 1. Scansione ferma allo `stat`.
  await window.api.autorunAllow()
  await cancello('on', 'scan-start')
  const scansione = loadDirectory(dir2)
  const fermo1 = await attesa('scan-start')
  const r1 = await premiSpenta(x)
  await cancello('rilascia', 'scan-start')
  await entroMs(scansione, 20000)
  const vera1 = await riaccesa()

  // 2. `openPath` in volo, fermo allo stesso punto.
  await window.api.autorunAllow()
  await cancello('on', 'scan-start')
  const apertura = openPath(dirBig)
  const fermo2 = await attesa('scan-start')
  const r2 = await premiSpenta(x)
  await cancello('rilascia', 'scan-start')
  await entroMs(apertura, 60000)
  const vera2 = await riaccesa()

  // 3. Ingresso in MPR fermo alla lettura.
  cache.purgeCache()
  await cancello('on')
  const ingresso = enterMpr(uid)
  const fermo3 = await finche(async () => ingressiMpr.size === 1 && (await attesa()), 15000)
  await cancello('sigilla')
  const r3 = await premiSpenta(x)
  await cancello('rilascia')
  await entroMs(ingresso, 30000)
  const vera3 = await riaccesa()

  return chiudiControlli(
    [
      ['crocetta accesa all\'inizio', accesaPrima, 'pre'],
      ['tre ingressi fermi al cancello', fermo1 && fermo2 && fermo3, 'pre'],
      ['crocetta spenta col motivo durante la scansione ferma', r1.spenta],
      ['crocetta spenta col motivo con openPath in volo', r2.spenta],
      ['crocetta spenta col motivo durante l\'ingresso in MPR', r3.spenta],
      ['crocetta spenta premuta non muta niente', r1.intatto && r2.intatto && r3.intatto],
      ['crocetta di nuovo accesa a ogni rilascio', vera1 && vera2 && vera3]
    ],
    { r1, r2, r3, vere: [vera1, vera2, vera3] }
  )
}

/** `-AMBIGUO-TASTO`: `testdata-ambiguo`, le tre crocette spente con il motivo; premute, niente. */
async function controlloAmbiguoTasto(dir: string): Promise<Esito> {
  const cartella = dir.replace(/testdata$/, 'testdata-ambiguo')
  await openPath(cartella)
  await miniatureFerme()
  const studi = [...state.studies]
  const ambigui = studi.filter((s) => s.ambiguo === true)
  const spente = ambigui.map((s) => spenta(crocettaDi(s), 'sidebar.chiudiStudio.ambiguo'))
  for (const s of ambigui) {
    const b = crocettaDi(s)
    b?.focus()
    b?.click()
  }
  await sleep(300)
  const intatti = confermaAperta() === null && state.studies.length === 3 && ambigui.every((s) => state.studies.includes(s))
  return chiudiControlli(
    [
      ['tre studi aperti, tutti ambigui', studi.length === 3 && ambigui.length === 3, 'pre'],
      ['crocetta spenta col motivo su ognuno', spente.length === 3 && spente.every(Boolean)],
      ['crocette spente premute non chiudono niente', intatti]
    ],
    { studi: studi.length, ambigui: ambigui.length, spente, titoli: ambigui.map((s) => crocettaDi(s)?.title ?? null) }
  )
}

/** `-AMBIGUO-API`: `testdata-ambiguo`, due studi con una serie in comune e uno senza StudyInstanceUID. */
async function controlloAmbiguoApi(dir: string): Promise<Esito> {
  const cartella = dir.replace(/testdata$/, 'testdata-ambiguo')
  await openPath(cartella)
  await miniatureFerme()
  const studi = [...state.studies]
  const ambigui = studi.filter((s) => s.ambiguo === true)
  const esiti: Array<{ possibile: boolean; esito: string; intatto: boolean; stato: number[] }> = []
  for (const s of ambigui) esiti.push(await rifiutaSenzaMutare(s))
  return chiudiControlli(
    [
      ['tre studi aperti, tutti ambigui', studi.length === 3 && ambigui.length === 3, 'pre'],
      ['chiusura impossibile su ognuno', esiti.length === 3 && esiti.every((e) => !e.possibile)],
      ['closeStudy rifiuta senza mutare su ognuno', esiti.length === 3 && esiti.every((e) => e.esito === 'rifiutato' && e.intatto)]
    ],
    { studi: studi.length, ambigui: ambigui.length, esiti }
  )
}

// ---------------------------------------------------------------------------------------------
// Controlli negativi: una manopola spegne un rimedio, il passo che lo riguarda deve fallire
// proprio nei controlli attesi, con le precondizioni soddisfatte.

/**
 * Accende o spegne una manopola, dovunque stia: renderer (chiusura di uno studio o chiusura dei dati),
 * protocollo, main.
 */
async function manopola(nome: string, valore: boolean): Promise<void> {
  if (nome in provaChiusuraStudio) (provaChiusuraStudio as Record<string, boolean>)[nome] = valore
  else if (nome in provaChiusura) (provaChiusura as unknown as Record<string, boolean>)[nome] = valore
  else if (nome in provaOperazioni) (provaOperazioni as Record<string, boolean>)[nome] = valore
  else if (['senzaFiltroRisposte', 'senzaTeardownNelloSblocco', 'senzaRiletturaAvvio'].includes(nome)) (manopoleProtocolloRenderer as Record<string, boolean>)[nome] = valore
  else if (!(await window.api.autorunManopola(nome, valore))) throw new Error(`manopola sconosciuta: ${nome}`)
}

/**
 * `ammesse`: precondizioni che la manopola stessa spegne (la mappa dell'appartenenza delle misure è il
 * meccanismo che `senzaAppartenenzaNascita` toglie); la riga d'esito le dichiara.
 */
const rossoStudio = (nome: string, nomeManopola: string, attesi: string[], f: () => Promise<Esito>, tempoMassimo?: number, ammesse: string[] = []): Promise<void> =>
  banco.rosso({ tag: `CHIUDI-STUDIO-ROSSO-${nome}`, nomeManopola, attesi, f, tempoMassimo, ammesse })

/** I rossi che usano i passi così come sono. */
async function rossiChiusuraStudio(dir: string, dir2: string): Promise<void> {
  await rossoStudio('PULIZIA-ID', 'senzaPuliziaPerId', ['inventario per id a zero'], () => controlloBase(dir, dir2))
  await rossoStudio('ID-CHIUSI', 'senzaIdChiusi', ['cache senza X dopo il rilascio'], () => controlloInVolo(dir, dir2))
  await rossoStudio('IMMAGINE-TRATTENUTA', 'senzaImmagineTrattenuta', ['A non trattenuta'], () => controlloTrattenuta(dir, dir2))
  await rossoStudio('IDENTITA-VIEWPORT', 'senzaIdentitaViewport', ['nessun avviso dalla setStack vecchia'], () => controlloTrattenutaFallita(dir, dir2, true))
  // «invariat» copre attore, indice, camera e pixel: basta che uno cambi.
  await rossoStudio('ID-MOTORE-NUOVO', 'senzaIdMotoreNuovo', ['invariat'], () => controlloTrattenutaTardiva(dir, dir2))
  await rossoStudio('TOKEN-RIGETTO', 'senzaTokenRigetto', ['nessun esito di X scritto dal rigetto'], () => controlloRefertoRigetto(dir, dir2))
  await rossoStudio('TEMPO-MASSIMO', 'senzaTempoMassimo', ['chiusura conclusa entro il termine del banco'], () => controlloTempoMassimo(dir, dir2))
  await rossoStudio('BLOCCO-IMMEDIATO', 'senzaBloccoImmediato', ['(7) openPath di Z rifiutato'], () => controlloEsitoChiudi(dir, dir2, true))
  await rossoStudio('MOTIVO', 'senzaMotivo', ['sentinelle assenti'], () => controlloRegistro(dir))
  await rossoStudio('OPERAZIONI-IDENTIFICATE', 'senzaOperazioniIdentificate', ['a riposo nessun ingresso in volo e crocetta accesa'], () => controlloContatori(dir, dir2))
  await rossoStudio('RADICI-CONSEGNATE', 'senzaRadiciConsegnate', ['R non revocata'], () => controlloRevocaParziale(dir))
  await rossoStudio('RILASCIO-RADICI', 'senzaRilascioRadici', ['la sua cartella non è più in uso'], () => controlloPoiChiudi(dir, dir2))
  await rossoStudio('PULIZIA-CALIBRATE', 'senzaPuliziaCalibrate', ['provider calibrato senza X'], () => controlloRadice(dir))
  await rossoStudio('RIPRISTINO-CALIBRATE', 'senzaRipristinoCalibrate', ['provider calibrato dello studio rimasto invariato'], () => controlloBase(dir, dir2))
  await rossoStudio('STORICO', 'senzaStorico', ['y non reinserisce A'], () => controlloMisure(dir))
  await rossoStudio('APPARTENENZA-NASCITA', 'senzaAppartenenzaNascita', ['Length tolta chiudendo'], () => controlloMisureDivergenza(dir, dir2), undefined, ['la mappa la attribuisce a X e a Y'])
  await rossoStudio('IMMAGINE-PRESENTATA', 'senzaImmaginePresentata', ['Length tolta chiudendo'], () => controlloMisureDivergenza(dir, dir2), undefined, ['la mappa la attribuisce a X e a Y'])
  await rossoStudio('RICALCOLI-RINNOVATI', 'senzaRicalcoliRinnovati', ['il ricalcolo differito non ricorda niente di X', 'i sei ricalcoli differiti rinnovati (Length, Angle, Cobb nei due gruppi)'], () => controlloRicalcoloDifferito(dir))
  await rossoStudio('RICALCOLI-CHIUDI', 'senzaRicalcoliRinnovati', ['i sei ricalcoli differiti rinnovati'], () => controlloRicalcoloChiudi(dir))
  await rossoStudio('STATISTICHE-CHIUSE', 'senzaStatisticheChiuse', ['nessuna voce di X nelle statistiche'], () => controlloProbeAltrui(dir))
  await rossoStudio('CURSORE-RIPRISTINATO', 'senzaCursoreRipristinato', ['cursore di nuovo visibile sul secondo riquadro'], () => controlloCursoreAltrui(dir, dir2))
  await rossoStudio('NASCITA-UNICA', 'senzaNascitaUnica', ['Ly di Y sola dopo Ripeti', 'Ly rimasta chiudendo X'], () => controlloRipetiRimontato(dir))
  await rossoStudio('VOCI-SOSPESE', 'senzaVociSospese', ['Lx tolta chiudendo X', 'Ly rimasta chiudendo X'], () => controlloStoricoProprietario(dir))
  await rossoStudio('GESTI-FUORI-RIQUADRO', 'senzaGestiFuoriRiquadro', ['gesto spento nel blocco sincrono della chiusura', 'nessuno strumento trattiene il gesto di X'], () => controlloGestoAltrui(dir, dir2))
  await rossoStudio('PILA-CHIUSA', 'senzaPilaChiusa', ['nessun avviso dalla setStack di X'], () => controlloTrattenutaSuperata(dir, dir2))
  await rossoStudio('MPR-FUORI-LAYOUT', 'senzaMprFuoriLayout', ['centro del crosshair azzerato', 'Zoom del gruppo MPR azzerato'], () => controlloMprUscita(dir, dir2))
  await rossoStudio('REPERE-MOSTRATA', 'senzaRepereMostrata', ['repere nate sull\'immagine di X tolte'], () => controlloRepereTrattenuta(dir, dir2))
  await rossoStudio('PROPRIETARIO-REPERE', 'senzaProprietarioRepere', ['repere di X tolte'], () => controlloRepereMpr(dir, dir2))
  await rossoStudio('PROPRIETARI-ACCUMULATI', 'senzaProprietariAccumulati', ['repere di X tolte'], () => controlloRepereMpr(dir, dir2))
  await rossoStudio('RIAGGANCIO-FINALE', 'senzaRiaggancioFinale', ['repere di Y senza altri gesti'], () => controlloRepereMpr(dir, dir2))
  await rossoStudio('ZOOM-STACK', 'senzaZoomStack', ['Zoom del gruppo stack azzerato'], () => controlloZoom(dir, dir2))
  await rossoStudio('CADUTA-ALLINEAMENTO', 'senzaCadutaAllineamento', ['allineamento caduto dopo la chiusura di B'], () => controlloAllinea(dir, dir2))
  await rossoStudio('MPR-SEMPRE', 'azzeraStrumentiMprSempre', ['centro del crosshair invariato'], () => controlloMprAltrui(dir, dir2))
  await rossoStudio('AMBIGUO', 'senzaAmbiguo', ['chiusura impossibile su ognuno'], () => controlloAmbiguoApi(dir))
  await rossoStudio('AMBIGUO-TASTO', 'senzaAmbiguo', ['crocetta spenta col motivo su ognuno', 'crocette spente premute non chiudono niente'], () => controlloAmbiguoTasto(dir))
  await rossoStudio('INGRESSI-IN-CHIUSURA', 'senzaIngressiInChiusura', ['nessuna chiave nuova durante la sospensione'], () => controlloStessaGen(dir, dir2))
  await rossoStudio('INVALIDA-IN-CHIUDI', 'senzaInvalidaInChiudi', ['nessuna scrittura in barra dall\'esito rilasciato'], () => controlloUltimo(dir))
  await rossoStudio('GENERAZIONE-ESITO', 'senzaGenerazioneEsito', ['(4) esito vecchio scartato'], () => controlloEsito(dir, dir2, [4]))
  await rossoStudio('BLOCCO', 'senzaBlocco', ['(5) ingresso rifiutato durante il blocco'], () => controlloEsito(dir, dir2, [5]))
  await rossoStudio('GENERAZIONE', 'senzaGenerazione', ['(6) chiave nuova di X e Z serviti'], () => controlloEsito(dir, dir2, [6]))
  await rossoStudio('APPLICATE', 'senzaApplicate', ['(8) il tentativo vecchio di A non revoca'], () => controlloEsitoChiudi(dir, dir2), 120_000)
  await rossoStudio('APPARTENENZA', 'senzaAppartenenza', ['X 403'], () => controlloRadice(dir))
  await rossoStudio('SOP-SERVITI', 'senzaSopServiti', ['copia di S2 sotto Y 403'], () => controlloRadice(dir))
  // `senzaFiltroRisposte` e `senzaSopGlobale` non hanno un rosso qui: nell'app la risposta vecchia
  // arriva al ciclo già concluso della sua operazione, e le copie di X sono censite in ogni
  // apertura. Il loro rosso sta nelle prove unitarie del protocollo (`test:protocollo`).
}

/**
 * `-PROBE-SENTINELLA`: come `-PROBE-ALTRUI`, ma sotto la chiave
 * dell'immagine di **Y** c'è un valore sentinella, come se il Probe di Y fosse stato mosso mentre il
 * riquadro presentava ancora X (il valore letto sui pixel di X finisce sotto la chiave di Y). Alla
 * chiusura di X ogni Probe rimasto perde le statistiche e le rifà dai pixel presentati: la sentinella
 * non deve sopravvivere.
 */
async function controlloProbeSentinella(dir: string): Promise<Esito> {
  const SENTINELLA = 987654
  const coppia = coppiaDi(dir)
  await apriCoppia(coppia)
  await miniatureFerme()
  const x = studioPerUid(STUDIO_X)
  const y = studioPerUid(STUDIO_Y)
  const yb = y && serieIn(y, 'STUDIO_Y/TC_BREVE')
  if (!x || !y || !yb) return guasto('X e Y aperti con la serie breve di Y')
  setStackLayout('1x1')
  await mostra('vp-1', yb.seriesInstanceUID)
  // Cornerstone calcola le statistiche del Probe solo disegnandolo, e disegna solo gli strumenti non spenti.
  setPrimaryTool('probe')
  const prima = new Set(misureLP())
  const telaY = stackVp('vp-1')?.element
  const centroY: [number, number] = telaY ? [Math.round(telaY.clientWidth / 2), Math.round(telaY.clientHeight / 2)] : [80, 80]
  addMeasurement('Probe', 'vp-1', [centroY])
  const probe = misureLP().find((u) => !prima.has(u))
  const statsDi = (): Record<string, { value?: unknown }> | undefined =>
    (annotation.state.getAnnotation(probe ?? '')?.data as { cachedStats?: Record<string, { value?: unknown }> } | undefined)?.cachedStats
  // La chiave è quella che Cornerstone scrive al disegno per l'immagine mostrata (di Y).
  const chiaveDiY = (): string | undefined => Object.keys(statsDi() ?? {}).find((k) => k.includes(yb.imageIds[0]))
  const elY = stackVp('vp-1')?.element
  if (elY) csToolsUtils.triggerAnnotationRender(elY)
  stackVp('vp-1')?.render()
  await finche(() => {
    const k = chiaveDiY()
    return k !== undefined && typeof statsDi()?.[k]?.value === 'number'
  }, 3000)
  const chiaveY = chiaveDiY() ?? `imageId:${yb.imageIds[0]}`
  const stats = statsDi()
  const valoreVero = stats?.[chiaveY]?.value
  if (stats) stats[chiaveY] = { ...(stats[chiaveY] ?? {}), value: SENTINELLA }
  const risultato = await closeStudy(x)
  const elDopo = stackVp('vp-1')?.element
  if (elDopo) csToolsUtils.triggerAnnotationRender(elDopo)
  stackVp('vp-1')?.render()
  await sleep(400)
  const dopo = statsDi()?.[chiaveY]?.value
  setPrimaryTool('scroll')
  return chiudiControlli(
    [
      ['Probe di Y con il valore letto e la sentinella sotto la chiave di Y', probe !== undefined && typeof valoreVero === 'number' && statsDi()?.[chiaveY] !== undefined, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['il Probe di Y resta', probe !== undefined && tutteLeAnnotazioni().includes(probe)],
      ['la sentinella non resta', dopo !== SENTINELLA],
      ['la voce di Y, se c\'è, è il valore letto sui pixel di Y', dopo === undefined || dopo === valoreVero]
    ],
    { valoreVero, dopo, voce: JSON.stringify(statsDi()?.[chiaveY] ?? null).slice(0, 200), risultato }
  )
}

/**
 * `-MPR-ALTRUI-ZOOM`: zoom col destro nell'MPR di X, uscita,
 * poi l'MPR di Y col crosshair **spento**; chiuso X, il gruppo MPR non tiene più né lo zoom né il centro
 * del crosshair di X. I controlli vogliono i valori del costruttore, non `undefined`.
 */
async function controlloMprAltruiZoom(dir: string, dir2: string): Promise<Esito> {
  const crosshairPrima = state.crosshairsEnabled
  try {
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    const x = studioDi(dir)
    const y = studioDi(dir2)
    const ux = x && volumetricaDi(x)
    const uy = y && volumetricaDi(y)
    if (!x || !y || !ux || !uy) return guasto('due studi aperti, ognuno con una serie volumetrica')
    setStackLayout('1x1')
    await mostra('vp-1', y.series[0].seriesInstanceUID)
    if (!state.crosshairsEnabled) toggleCrosshairs()
    await enterMpr(ux)
    const caricatoX = state.layout === 'mpr' && (await waitVolumeLoaded(volumeIdFor(ux), 30000))
    const istanza = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance('Crosshairs') as unknown as
      | { setToolCenter?: (c: number[], silenzioso?: boolean) => void }
      | undefined
    const c0 = centroCrosshair() ?? [0, 0, 0]
    istanza?.setToolCenter?.([c0[0] + 7, c0[1] - 5, c0[2] + 3])
    const elA = elementoDi('mpr-axial')
    await dragTasto(elA, 2, Math.round(elA.clientWidth * 0.3), Math.round(elA.clientHeight * 0.3), 0, Math.round(elA.clientHeight * 0.1))
    const zoomMpr = (): { pos: number[] | undefined; dir: number[] | undefined } => {
      const z = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance(ZoomTool.toolName) as unknown as
        | { initialMousePosWorld?: ArrayLike<number>; dirVec?: ArrayLike<number> }
        | undefined
      return { pos: z?.initialMousePosWorld ? Array.from(z.initialMousePosWorld) : undefined, dir: z?.dirVec ? Array.from(z.dirVec) : undefined }
    }
    const zoomInX = zoomMpr()
    exitMpr()
    await finche(() => state.layout !== 'mpr', 5000)
    toggleCrosshairs() // spento
    await enterMpr(uy)
    const caricatoY = state.layout === 'mpr' && state.mprSeriesUID === uy && (await waitVolumeLoaded(volumeIdFor(uy), 30000))
    const centroInY = centroCrosshair()
    const zoomInY = zoomMpr()
    const risultato = await closeStudy(x)
    await sleep(300)
    const zero = (v: number[] | undefined): boolean => v !== undefined && v.length === 3 && v.every((n) => n === 0)
    const centroDopo = centroCrosshair()
    const zoomDopo = zoomMpr()
    return chiudiControlli(
      [
        ['MPR di X entrata, crosshair spostato e zoom trascinato', caricatoX && zoomInX.pos !== undefined && !zero(zoomInX.pos), 'pre'],
        ['MPR di Y col crosshair spento, zoom e centro di X ancora nel gruppo', caricatoY && !state.crosshairsEnabled && !zero(centroInY) && !zero(zoomInY.pos), 'pre'],
        ['closeStudy risponde chiuso', risultato === 'chiuso'],
        ['ancora nell\'MPR di Y', state.layout === 'mpr' && state.mprSeriesUID === uy],
        ['Zoom del gruppo MPR al costruttore', zero(zoomDopo.pos) && zero(zoomDopo.dir)],
        ['centro del crosshair spento al costruttore', zero(centroDopo)]
      ],
      { centroDopo, zoomDopo, risultato }
    )
  } finally {
    if (state.crosshairsEnabled !== crosshairPrima) toggleCrosshairs()
  }
}

/**
 * `-MANIGLIA-PREMUTA`: un Probe di X con la maniglia premuta e
 * non trascinata (il Probe ha `editData` e gli ascoltatori, `isDrawing` arriva solo al primo
 * trascinamento), Y mostrato nel riquadro, chiuso X: nessuno strumento trattiene il gesto.
 */
async function controlloManigliaPremuta(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const y = studioDi(dir)
  const x = studioDi(dir2)
  if (!x || !y) return guasto('due studi aperti')
  setStackLayout('1x1')
  await mostra('vp-1', x.series[0].seriesInstanceUID)
  setPrimaryTool('probe')
  const prima = new Set(misureLP())
  addMeasurement('Probe', 'vp-1', [[90, 90]])
  const probe = misureLP().find((u) => !prima.has(u))
  await sleep(300)
  const vp = stackVp('vp-1')
  const el = elementoDi('vp-1')
  const punto = annotation.state.getAnnotation(probe ?? '')?.data?.handles?.points?.[0] as Types.Point3 | undefined
  const tela = punto && vp ? vp.worldToCanvas(punto) : undefined
  const r = el.getBoundingClientRect()
  if (tela) {
    const [cx, cy] = [Math.round(r.left + tela[0]), Math.round(r.top + tela[1])]
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: cx, clientY: cy }))
  }
  // Cornerstone trattiene la pressione per riconoscere un doppio clic (`mouseDownListener`, ~400 ms).
  await sleep(700)
  const istanza = ToolGroupManager.getToolGroup(TG_STACK)?.getToolInstance('Probe') as unknown as { editData?: { newAnnotation?: boolean } | null; isDrawing?: boolean } | undefined
  const statoPressione = { editData: !!istanza?.editData, nuova: istanza?.editData?.newAnnotation === true, isDrawing: istanza?.isDrawing === true, tela }
  const premuta = !!istanza?.editData && !istanza.editData.newAnnotation && !istanza.isDrawing
  await mostra('vp-1', y.series[0].seriesInstanceUID)
  const risultato = await closeStudy(x)
  await sleep(300)
  const trattenutiDopo = gestiTrattenuti()
  const gestoDopo = csToolsState.isInteractingWithTool
  document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, buttons: 0 }))
  setPrimaryTool('scroll')
  await sleep(150)
  const el2 = elementoDi('vp-1')
  const rotellaDopo = await rotella(el2)
  return chiudiControlli(
    [
      ['maniglia del Probe di X premuta e non trascinata (editData senza isDrawing)', probe !== undefined && premuta, 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['nessuno strumento trattiene il gesto di X', trattenutiDopo.length === 0],
      ['nessun gesto aperto', gestoDopo === false],
      ['la rotella scorre Y', rotellaDopo]
    ],
    { premuta, statoPressione, trattenutiDopo, gestoDopo, risultato, rotellaDopo }
  )
}

/**
 * `-BASE-SYNC`: la chiusura di base, due studi
 * in 1×2 con «Sincronizza» acceso, chiuso il secondo: nessun annuncio fallito (gli errori che
 * `emettiProtetto` inghiotte arrivano in console come «annuncio … fallito») e ogni synchronizer registrato
 * punta a riquadri vivi del motore.
 */
async function controlloBaseSync(dir: string, dir2: string): Promise<Esito> {
  const syncPrima = state.syncEnabled
  const falliti: string[] = []
  const errore = console.error
  console.error = (...args: unknown[]): void => {
    if (typeof args[0] === 'string' && args[0].startsWith('annuncio ') && args[0].endsWith(' fallito')) falliti.push(args[0])
    errore.apply(console, args)
  }
  try {
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    const resta = studioDi(dir)
    const chiuso = studioDi(dir2)
    if (!resta || !chiuso) return guasto('due studi aperti')
    setStackLayout('1x2')
    const vistoA = await mostra('vp-1', resta.series[0].seriesInstanceUID)
    const vistoB = await mostra('vp-2', chiuso.series[0].seriesInstanceUID)
    if (!state.syncEnabled) toggleSync()
    const sincronizzatiPrima = SynchronizerManager.getAllSynchronizers().length
    const risultato = await closeStudy(chiuso)
    await sleep(300)
    const engine = getEngine()
    const morti: string[] = []
    for (const sync of SynchronizerManager.getAllSynchronizers()) {
      const s = sync as unknown as { getSourceViewports(): Types.IViewportId[]; getTargetViewports(): Types.IViewportId[] }
      for (const v of [...s.getSourceViewports(), ...s.getTargetViewports()]) {
        if (!engine.getViewport(v.viewportId)) morti.push(v.viewportId)
      }
    }
    return chiudiControlli(
      [
        ['due riquadri mostrati con «Sincronizza» acceso', vistoA && vistoB && state.syncEnabled && sincronizzatiPrima > 0, 'pre'],
        ['closeStudy risponde chiuso', risultato === 'chiuso'],
        ['nessun annuncio fallito', falliti.length === 0],
        ['synchronizer solo su riquadri vivi', morti.length === 0]
      ],
      { falliti, morti, sincronizzatiPrima, risultato }
    )
  } finally {
    console.error = errore
    if (state.syncEnabled !== syncPrima) toggleSync()
  }
}

/**
 * `-PROFONDITA`: la profondità del disco si tiene per radice, e la
 * radice è un percorso che può portare il nome del paziente. Chiuso l'unico studio di una cartella, la
 * cartella esce dal chip e deve uscire anche da `state.profonditaDisco`; quella dello studio rimasto resta.
 */
async function controlloProfondita(dir: string, dir2: string): Promise<Esito> {
  await apri(dir)
  await apri(dir2)
  await miniatureFerme()
  const resta = studioDi(dir)
  const chiuso = studioDi(dir2)
  if (!resta || !chiuso) return guasto('due studi aperti')
  const prima = [...state.profonditaDisco.keys()]
  const risultato = await closeStudy(chiuso)
  await sleep(300)
  const dopo = [...state.profonditaDisco.keys()]
  return chiudiControlli(
    [
      ['profondità delle due cartelle note', prima.includes(dir) && prima.includes(dir2), 'pre'],
      ['closeStudy risponde chiuso', risultato === 'chiuso'],
      ['cartella chiusa fuori dal chip', !state.loadedDirs.includes(dir2)],
      ['profondità della cartella chiusa dimenticata', !dopo.includes(dir2)],
      ['profondità della cartella rimasta tenuta', dopo.includes(dir)]
    ],
    { prima: prima.length, dopo: dopo.length, risultato }
  )
}

/**
 * `-TARDIVA-CPU`: l'impalcatura di `-TRATTENUTA-SUPERATA-CPU`
 * senza chiudere niente. Sul ripiego CPU la prima immagine di X resta ferma nel main, Y arriva per primo
 * nello stesso riquadro, poi X si rilascia: Cornerstone accetta l'immagine di X per indice. Il riquadro
 * deve tornare a mostrare Y.
 */
async function controlloTardivaCpu(dir: string, dir2: string): Promise<Esito> {
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    const cpuAttivo = getShouldUseCPURendering()
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    const y = studioDi(dir)
    const x = studioDi(dir2)
    if (!x || !y) return guasto('due studi aperti')
    const idsX = new Set(idsDello(x))
    cache.purgeCache()
    await cancello('on')
    let pila: Promise<void> = Promise.resolve()
    runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', x.series[0].seriesInstanceUID)))
    const aFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsX].some((id) => percorsoDi(id) === r.percorso)), 10000)
    await cancello('sigilla')
    const vistoY = await mostra('vp-1', y.series[0].seriesInstanceUID)
    const primaDelRilascio = stackVp('vp-1')?.getCornerstoneImage?.()?.imageId
    await cancello('rilascia')
    const esitoPila = await esitoEntro(pila, 5000)
    await sleep(800)
    const immagine = stackVp('vp-1')?.getCornerstoneImage?.()?.imageId
    return chiudiControlli(
      [
        ['ripiego CPU', cpuAttivo, 'pre'],
        ['prima immagine di X ferma, poi Y mostrato nello stesso riquadro', aFerma && vistoY && primaDelRilascio !== undefined && y.series[0].imageIds.includes(primaDelRilascio), 'pre'],
        ['la pila di X si conclude', esitoPila === 'risolta'],
        ['l\'assegnazione resta Y', state.assignments.get('vp-1') === y.series[0].seriesInstanceUID],
        ['il riquadro mostra Y, non l\'immagine tardiva di X', immagine !== undefined && y.series[0].imageIds.includes(immagine)]
      ],
      { cpu: cpuAttivo, esitoPila, immagineDiY: immagine !== undefined && y.series[0].imageIds.includes(immagine), immagineDiX: immagine !== undefined && idsX.has(immagine) }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

/**
 * `-ATTESA-ALTRUI-CPU`: l'impalcatura di `-TARDIVA-CPU`, ma Y si scorre
 * prima che la prima immagine di X arrivi. Arrivata a indice cambiato, Cornerstone non conclude la `setStack`
 * di X, e gli scorrimenti di Y non sono immagini di X: l'attesa della pila di X, col suo ascoltatore sul
 * riquadro e gli id di X nella chiusura, deve concludersi lo stesso, perché la pila del riquadro non è più la sua.
 */
async function controlloAttesaAltruiCpu(dir: string, dir2: string): Promise<Esito> {
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    const cpuAttivo = getShouldUseCPURendering()
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    const x = studioDi(dir2)
    const y = studioDi(dir)
    const serieY = y && [...y.series].sort((a, b) => b.imageIds.length - a.imageIds.length)[0]
    if (!x || !y || !serieY || serieY.imageIds.length < 5) return guasto('due studi, Y con una serie di almeno cinque immagini')
    const idsX = new Set(idsDello(x))
    cache.purgeCache()
    await cancello('on')
    let pila: Promise<void> = Promise.resolve()
    runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', x.series[0].seriesInstanceUID)))
    const aFerma = await finche(async () => (await trattenuteNelMain()).some((r) => [...idsX].some((id) => percorsoDi(id) === r.percorso)), 10000)
    await cancello('sigilla')
    const vistoY = await mostra('vp-1', serieY.seriesInstanceUID)
    const vp = stackVp('vp-1')
    const scorsa = vp ? vp.setImageIdIndex(3).then(() => true, () => false) : Promise.resolve(false)
    const arrivata = await finche(() => vp?.getCornerstoneImage?.()?.imageId === serieY.imageIds[3], 10000)
    await scorsa
    await cancello('rilascia')
    const esitoPila = await esitoEntro(pila, 5000)
    await sleep(300)
    const immagine = stackVp('vp-1')?.getCornerstoneImage?.()?.imageId
    return chiudiControlli(
      [
        ['ripiego CPU', cpuAttivo, 'pre'],
        ['prima immagine di X ferma, Y mostrato e scorso all\'immagine 4', aFerma && vistoY && arrivata, 'pre'],
        ['l\'attesa della pila di X si conclude', esitoPila === 'risolta'],
        ['l\'assegnazione resta Y', state.assignments.get('vp-1') === serieY.seriesInstanceUID],
        ['il riquadro resta su Y all\'immagine 4', immagine === serieY.imageIds[3]]
      ],
      { cpu: cpuAttivo, esitoPila, indice: stackVp('vp-1')?.getCurrentImageIdIndex(), immagineDiX: immagine !== undefined && idsX.has(immagine) }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

/**
 * `-ATTESA-ILLEGGIBILE-CPU`: sul ripiego CPU la prima immagine resta ferma, l'utente
 * scorre all'immagine 4, ferma anch'essa (come una fetta illeggibile: nessun `STACK_NEW_IMAGE`). Si rilascia la
 * sola prima: Cornerstone la scarta a indice cambiato e `setStack` non si conclude. L'attesa della pila deve
 * concludersi con l'immagine 4 ancora ferma, invece di restare appesa al riquadro.
 */
async function controlloAttesaIlleggibileCpu(dir: string): Promise<Esito> {
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    const cpuAttivo = getShouldUseCPURendering()
    await apri(dir)
    await miniatureFerme()
    const x = studioDi(dir)
    const serie = x && [...x.series].sort((a, b) => b.imageIds.length - a.imageIds.length)[0]
    if (!x || !serie || serie.imageIds.length < 5) return guasto('uno studio con una serie di almeno cinque immagini')
    cache.purgeCache()
    await cancello('on')
    let pila: Promise<void> = Promise.resolve()
    runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', serie.seriesInstanceUID)))
    const ferma = (id: string): Promise<boolean> => finche(async () => (await trattenuteNelMain()).some((r) => r.percorso === percorsoDi(id)), 10000)
    const primaFerma = await ferma(serie.imageIds[0])
    const vp = stackVp('vp-1')
    void vp?.setImageIdIndex(3).catch(() => undefined)
    const quartaFerma = await ferma(serie.imageIds[3])
    await cancello(`rilascia:${percorsoDi(serie.imageIds[0])}`)
    const esitoPila = await esitoEntro(pila, 3000)
    const quartaAncoraFerma = (await trattenuteNelMain()).some((r) => r.percorso === percorsoDi(serie.imageIds[3]))
    await cancello('rilascia')
    await sleep(300)
    return chiudiControlli(
      [
        ['ripiego CPU', cpuAttivo, 'pre'],
        ['prima immagine e immagine 4 ferme, poi la sola prima rilasciata', primaFerma && quartaFerma, 'pre'],
        ['l\'attesa della pila si conclude con l\'immagine 4 ancora ferma', esitoPila === 'risolta' && quartaAncoraFerma]
      ],
      { cpu: cpuAttivo, esitoPila, quartaAncoraFerma }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

/**
 * `-RIAPPLICA-SCORSO-CPU`: sul ripiego CPU Z è a schermo; si chiede X (prima immagine
 * ferma), poi Y nello stesso riquadro, e Y si scorre all'immagine 4 prima che una sua immagine arrivi. Arrivata la
 * prima di X, Cornerstone la scarta: a schermo c'è ancora Z, che non è di X. Lo scorrimento di Y non va perso:
 * il riquadro deve finire su Y all'immagine 4.
 */
async function controlloRiapplicaScorsoCpu(dir: string, dir2: string): Promise<Esito> {
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    const cpuAttivo = getShouldUseCPURendering()
    await apri(dir)
    await apri(dir2)
    await miniatureFerme()
    const y0 = studioDi(dir)
    const x = studioDi(dir2)
    const ordinate = y0 ? [...y0.series].sort((a, b) => b.imageIds.length - a.imageIds.length) : []
    const serieY = ordinate[0]
    const serieZ = ordinate.at(-1)
    if (!x || !serieY || !serieZ || serieY === serieZ || serieY.imageIds.length < 5) return guasto('due studi, Y con una serie di almeno cinque immagini e un\'altra serie Z')
    const vistoZ = await mostra('vp-1', serieZ.seriesInstanceUID)
    cache.purgeCache()
    await cancello('on')
    const ferma = (id: string): Promise<boolean> => finche(async () => (await trattenuteNelMain()).some((r) => r.percorso === percorsoDi(id)), 10000)
    const primaX = x.series[0].imageIds[0]
    runUi(t('azione.aperturaSerie'), () => showSeriesInViewport('vp-1', x.series[0].seriesInstanceUID))
    const xFerma = await ferma(primaX)
    runUi(t('azione.aperturaSerie'), () => showSeriesInViewport('vp-1', serieY.seriesInstanceUID))
    const yFerma = await ferma(serieY.imageIds[0])
    const vp = stackVp('vp-1')
    void vp?.setImageIdIndex(3).catch(() => undefined)
    // La coda «interazione» ha due posti, occupati dalle prime di X e di Y: la quarta di Y aspetta nel renderer.
    const quartaFerma = await finche(() => stackVp('vp-1')?.getCurrentImageIdIndex() === 3, 3000)
    await cancello(`rilascia:${percorsoDi(primaX)}`)
    await sleep(600)
    await cancello('rilascia')
    await finche(() => stackVp('vp-1')?.getCornerstoneImage?.()?.imageId !== undefined && serieY.imageIds.includes(stackVp('vp-1')?.getCornerstoneImage?.()?.imageId ?? ''), 5000)
    await sleep(500)
    const indice = stackVp('vp-1')?.getCurrentImageIdIndex()
    const immagine = stackVp('vp-1')?.getCornerstoneImage?.()?.imageId
    return chiudiControlli(
      [
        ['ripiego CPU', cpuAttivo, 'pre'],
        ['Z a schermo, prime di X e di Y ferme, Y scorsa all\'immagine 4', vistoZ && xFerma && yFerma && quartaFerma, 'pre'],
        ['l\'assegnazione è Y', state.assignments.get('vp-1') === serieY.seriesInstanceUID],
        ['il riquadro resta su Y all\'immagine 4', indice === 3 && immagine === serieY.imageIds[3]]
      ],
      { cpu: cpuAttivo, indice, immagineDiY: immagine !== undefined && serieY.imageIds.includes(immagine), pre: { vistoZ, xFerma, yFerma, quartaFerma } }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

/**
 * `-SCORRI-CPU`: sul ripiego CPU la prima immagine di una serie resta ferma nel main e
 * l'utente scorre prima che arrivi; poi la prima si rilascia. Cornerstone non conclude più la `setStack`
 * (l'indice è cambiato): l'apertura deve concludersi lo stesso e annunciare l'assegnazione.
 */
let annunciAssegnazione = 0
let ascoltoAssegnazioni = false
/** Il bus di Lastra non ha `off`: un ascoltatore solo, registrato una volta, che conta. */
function ascoltaAssegnazioni(): void {
  if (ascoltoAssegnazioni) return
  on('assignment-changed', () => void annunciAssegnazione++)
  ascoltoAssegnazioni = true
}

async function controlloScorriCpu(dir: string): Promise<Esito> {
  setUseCPURendering(true, false)
  ascoltaAssegnazioni()
  try {
    setStackLayout('1x1')
    const cpuAttivo = getShouldUseCPURendering()
    await apri(dir)
    await miniatureFerme()
    const x = studioDi(dir)
    const serie = x && [...x.series].sort((a, b) => b.imageIds.length - a.imageIds.length)[0]
    if (!x || !serie || serie.imageIds.length < 5) return guasto('uno studio con una serie di almeno cinque immagini')
    cache.purgeCache()
    await cancello('on')
    annunciAssegnazione = 0
    let pila: Promise<void> = Promise.resolve()
    runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', serie.seriesInstanceUID)))
    const prima = serie.imageIds[0]
    const aFerma = await finche(async () => (await trattenuteNelMain()).some((r) => percorsoDi(prima) === r.percorso), 10000)
    await cancello('sigilla')
    const vp = stackVp('vp-1')
    const scorsa = vp ? vp.setImageIdIndex(3).then(() => true, () => false) : Promise.resolve(false)
    const arrivata = await finche(() => vp?.getCornerstoneImage?.()?.imageId === serie.imageIds[3], 10000)
    await scorsa
    await cancello('rilascia')
    const esitoPila = await esitoEntro(pila, 5000)
    await sleep(300)
    const annunci = annunciAssegnazione
    return chiudiControlli(
      [
        ['ripiego CPU', cpuAttivo, 'pre'],
        ['prima immagine ferma, scorrimento all\'immagine 4 arrivato a schermo', aFerma && arrivata, 'pre'],
        ['l\'apertura si conclude', esitoPila === 'risolta'],
        ['assegnazione annunciata', annunci === 1],
        ['il riquadro resta sull\'immagine 4', vp?.getCurrentImageIdIndex() === 3]
      ],
      { cpu: cpuAttivo, esitoPila, annunci, indice: vp?.getCurrentImageIdIndex() }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

async function passiChiusuraStudio(dir: string, dir2: string, dirBig: string | undefined): Promise<void> {
  await passo(
    'CHIUDI-STUDIO-BASE',
    'due studi in 1×2 con misure, sync e referto; chiuso il secondo, il primo resta com\'era',
    () => controlloBase(dir, dir2)
  )
  await passo('CHIUDI-STUDIO-IN-VOLO', 'letture di X ferme nel main alla chiusura: niente di X rientra, il loader rigetta', () => controlloInVolo(dir, dir2))
  await passo('CHIUDI-STUDIO-RIENTRO', 'naturalizzazione di X ferma al parser alla chiusura: CacheData senza X, Y intatto', () => controlloRientro(dir, dir2))
  await passo('CHIUDI-STUDIO-TRATTENUTA', 'riquadro passato da X a Y con la prima immagine di Y ferma: il riquadro non trattiene X', () => controlloTrattenuta(dir, dir2))
  await passo('CHIUDI-STUDIO-REPERE-TRATTENUTA', 'repere accese mentre il riquadro chiede Y e mostra ancora X: chiuso X, se ne vanno', () => controlloRepereTrattenuta(dir, dir2))
  await passo('CHIUDI-STUDIO-TRATTENUTA-NEGATA', 'riquadro passato da Y a X con la prima immagine di X ferma: chiuso X, la pila vecchia non scrive avvisi', () => controlloTrattenutaFallita(dir, dir2))
  await passo('CHIUDI-STUDIO-TRATTENUTA-NEGATA-CPU', 'la stessa sul ripiego CPU, dove la setStack vecchia rigetta: nessun avviso', () => controlloTrattenutaFallita(dir, dir2, true))
  await passo('CHIUDI-STUDIO-TRATTENUTA-SUPERATA-CPU', 'sul ripiego CPU la pila di X superata da Y nello stesso riquadro, chiuso X: il rigetto non arriva in barra', () => controlloTrattenutaSuperata(dir, dir2))
  await passo('CHIUDI-STUDIO-TRATTENUTA-TARDIVA', 'successo tardivo della pila vecchia dopo quella nuova: il riquadro nuovo non cambia', () => controlloTrattenutaTardiva(dir, dir2))
  await passo('CHIUDI-STUDIO-MINIATURE', 'posti delle miniature saturati da X alla chiusura: si liberano e Y arriva', () => controlloMiniature(dir))
  await passo('CHIUDI-STUDIO-RADICE', 'coppia aperta una volta, chiuso X: ogni file di X negato sotto la chiave comune, Y servito', () => controlloRadice(dir))
  await passo('CHIUDI-STUDIO-DUE-APERTURE', 'coppia aperta due volte, chiuso X: la copia di X negata sotto entrambe le chiavi', () => controlloDueAperture(dir))
  await passo('CHIUDI-STUDIO-RIAPERTURA', 'coppia riaperta dopo la chiusura di X: vecchia chiave negata, X di nuovo servito, Y non raddoppia', () => controlloRiapertura(dir))
  await passo('CHIUDI-STUDIO-ALLINEA', '«Allinea qui» su A e B, C nel terzo riquadro: chiuso C l\'allineamento resta, chiuso B cade', () => controlloAllinea(dir, dir2))
  await passo('CHIUDI-STUDIO-MISURE', 'misure, Probe in MPR, repere e storico di A: chiuso A se ne vanno, la misura di B resta, y non riporta A', () => controlloMisure(dir))
  await passo('CHIUDI-STUDIO-STORICO-PROPRIETARIO', 'misura annullata e ripetuta con l\'altro studio nel riquadro: chiuso X, se ne va quella nata su X e resta quella nata su Y', () => controlloStoricoProprietario(dir))
  await passo('CHIUDI-STUDIO-RIPETI-RIMONTATO', 'Length di Y annullata, riquadri rimontati con X accanto, Ripeti: resta di Y e chiudere X non la toglie', () => controlloRipetiRimontato(dir))
  await passo('CHIUDI-STUDIO-GESTO-ALTRUI', 'angolo a metà su X, Y mostrato nel riquadro, chiuso X: gesto spento, la rotella scorre Y', () => controlloGestoAltrui(dir, dir2))
  await passo('CHIUDI-STUDIO-CURSORE-ALTRUI', 'angolo di X a metà nel secondo riquadro, Y mostrato lì, chiuso X: il cursore torna visibile', () => controlloCursoreAltrui(dir, dir2))
  await passo('CHIUDI-STUDIO-RICALCOLO-DIFFERITO', 'Length di X allungata col mouse: chiuso X, il ricalcolo differito non ricorda niente di X e una Length di Y si ricalcola ancora', () => controlloRicalcoloDifferito(dir))
  await passo('CHIUDI-STUDIO-RICALCOLO-CHIUDI', 'Length allungata sul solo studio aperto: la crocetta diventa «Chiudi», che rinnova i ricalcoli differiti', () => controlloRicalcoloChiudi(dir))
  await passo('CHIUDI-STUDIO-PROBE-ALTRUI', 'Probe di Y con statistiche lette su X: chiuso X, il Probe resta senza le voci di X', () => controlloProbeAltrui(dir))
  await passo('CHIUDI-STUDIO-DUE-RADICI', 'uno studio aperto da due cartelle annidate: chiuso, entrambe le chiavi negate', () => controlloDueRadici(dir, dir2))
  await passo('CHIUDI-STUDIO-MISURE-DIVERGENZA', 'Length presa nella finestra in cui il riquadro mostra X e chiede Y: se ne va chiudendo l\'uno o l\'altro', () => controlloMisureDivergenza(dir, dir2))
  await passo('CHIUDI-STUDIO-REPERE-MPR', 'repere con lo studio chiuso come sorgente: tolte, MPR e repere dell\'altro studio intatti', () => controlloRepereMpr(dir, dir2))
  if (dirBig) {
    await passo('CHIUDI-STUDIO-SPENTA-API', 'scansione, openPath e ingresso in MPR trattenuti: chiusura impossibile, closeStudy rifiuta senza mutare', () => controlloSpentaApi(dir, dir2, dirBig))
  } else {
    console.log('CHIUDI-STUDIO-SPENTA-API: saltato (nessuno studio grande in DVIEW_AUTORUN)')
  }
  await passo('CHIUDI-STUDIO-AMBIGUO-API', 'studi ambigui: chiusura impossibile, closeStudy rifiuta senza mutare', () => controlloAmbiguoApi(dir))
  await passo('CHIUDI-STUDIO-RIFIUTO', 'guardia del renderer aggirata, scansione ferma: il main risponde occupato e la chiusura diventa «Chiudi»', () => controlloRifiuto(dir, dir2))
  await passo('CHIUDI-STUDIO-ESITO', 'sei varianti coi cancelli del main: tempo massimo, risposta persa, eccezione, esito vecchio, stato bloccato, invocazione scaduta', () => controlloEsito(dir, dir2), 240_000)
  await passo('CHIUDI-STUDIO-TEMPO-MASSIMO', 'closeStudy fermo nel main: la chiusura si conclude entro il termine del banco, il controllo del suo rosso', () => controlloTempoMassimo(dir, dir2))
  await passo('CHIUDI-STUDIO-ESITO-STESSA-GEN', 'closeStudy sospeso nel main, openPath di X durante la sospensione: rifiutato in silenzio, poi la riapertura riesce', () => controlloStessaGen(dir, dir2))
  await passo('CHIUDI-STUDIO-ESITO-CHIUDI', '«Chiudi» con la risposta trattenuta dopo la revoca e col primo tentativo fermo prima: blocco subito, una revoca per operazione', () => controlloEsitoChiudi(dir, dir2), 120_000)
  await passo('CHIUDI-STUDIO-ESITO-RISPOSTA-VECCHIA', 'la risposta tardiva di un «Chiudi» concluso non sblocca quello corrente', () => controlloRispostaVecchia(dir, dir2), 120_000)
  await passo('CHIUDI-STUDIO-REFERTO-ESITO', 'esito del referto di X fermo alla consegna, X chiuso, referto di Y: in barra solo Y', () => controlloRefertoEsito(dir, dir2))
  await passo('CHIUDI-STUDIO-REFERTO-RIGETTO', 'openDocument di X fermo nel main, X chiuso, poi rigetta: in barra niente', () => controlloRefertoRigetto(dir, dir2))
  await passo('CHIUDI-STUDIO-ULTIMO', 'chiusura dell\'ultimo studio con un esito del referto fermo: diventa «Chiudi»', () => controlloUltimo(dir))
  await passo('CHIUDI-STUDIO-REGISTRO', 'sentinelle nel percorso, nello stream e nella descrizione: righe di chiusura e conteggi presenti, nessun dato di prova', () => controlloRegistro(dir))
  await passo('CHIUDI-STUDIO-REVOCA-PARZIALE', '«Apri CD» annullata dopo una scansione di R fallita a metà: R resta servita, chiuso uno studio l\'altro resta', () => controlloRevocaParziale(dir))
  await passo('CHIUDI-STUDIO-MPR-SUA', 'MPR di una serie dello studio chiuso: si torna al layout di prima, volume via', () => controlloMprSua(dir, dir2))
  await passo('CHIUDI-STUDIO-MPR-ALTRUI', 'MPR di un altro studio: resta com\'era, crosshair compreso', () => controlloMprAltrui(dir, dir2))
  await passo('CHIUDI-STUDIO-MPR-USCITA', 'MPR di X lasciata prima della chiusura: centro del crosshair e zoom dell\'MPR tornano al costruttore', () => controlloMprUscita(dir, dir2))
  await passo('CHIUDI-STUDIO-ZOOM', 'zoom col destro sullo studio chiuso: lo strumento torna al costruttore', () => controlloZoom(dir, dir2))
  await passo('CHIUDI-STUDIO-POI-CHIUDI', 'chiusura di uno studio, poi «Chiudi»: tutto 403, sidebar e memorie vuote', () => controlloPoiChiudi(dir, dir2))
  await passo('CHIUDI-STUDIO-CONTATORI', '«Chiudi» con ingressi trattenuti, poi ingressi nuovi: la crocetta segue gli ingressi in volo', () => controlloContatori(dir, dir2))
  // La crocetta vera.
  await passo('CHIUDI-STUDIO-BASE-TASTO', 'crocetta premuta: senza misure chiude subito, con misure conferma, Esc, fuoco sulla crocetta vicina e poi su «Apri»', () => controlloBaseTasto(dir, dir2))
  if (dirBig) {
    await passo('CHIUDI-STUDIO-SPENTA-TASTO', 'scansione, openPath e ingresso in MPR trattenuti: crocetta spenta col motivo, premuta non fa niente, accesa al rilascio', () => controlloSpentaTasto(dir, dir2, dirBig))
  } else {
    console.log('CHIUDI-STUDIO-SPENTA-TASTO: saltato (nessuno studio grande in DVIEW_AUTORUN)')
  }
  await passo('CHIUDI-STUDIO-AMBIGUO-TASTO', 'studi ambigui: crocette spente col motivo, premute non chiudono niente', () => controlloAmbiguoTasto(dir))
  await rossiChiusuraStudio(dir, dir2)
  if (dirBig) {
    await passo('CHIUDI-STUDIO-MEMORIA', `${CICLI} cicli con lo studio grande aperto e chiuso: voci a zero, heap stabile`, () => controlloMemoria(dir, dirBig), 900_000)
  } else {
    console.log('CHIUDI-STUDIO-MEMORIA: saltato (nessuno studio grande in DVIEW_AUTORUN)')
  }
  // Passi aggiunti dopo, in coda perché le righe d'esito di prima restino le stesse e nello stesso ordine.
  await passo('CHIUDI-STUDIO-TARDIVA-CPU', 'ripiego CPU, prima immagine di X ferma, Y nel riquadro, poi X rilasciata: il riquadro mostra Y', () => controlloTardivaCpu(dir, dir2))
  await passo('CHIUDI-STUDIO-SCORRI-CPU', 'ripiego CPU, prima immagine ferma e uno scorrimento prima del suo arrivo: l\'apertura si conclude', () => controlloScorriCpu(dir))
  await passo('CHIUDI-STUDIO-PROBE-SENTINELLA', 'Probe di Y con un valore sentinella sotto la chiave di Y: chiuso X, la sentinella non resta', () => controlloProbeSentinella(dir))
  await passo('CHIUDI-STUDIO-MPR-ALTRUI-ZOOM', 'zoom nell\'MPR di X, poi MPR di Y col crosshair spento: chiuso X, zoom e centro tornano al costruttore', () => controlloMprAltruiZoom(dir, dir2))
  await passo('CHIUDI-STUDIO-MANIGLIA-PREMUTA', 'maniglia del Probe di X premuta e non trascinata, Y nel riquadro: chiuso X, nessun gesto trattenuto', () => controlloManigliaPremuta(dir, dir2))
  await passo('CHIUDI-STUDIO-BASE-SYNC', 'due studi in 1×2 con «Sincronizza», chiuso il secondo: nessun annuncio fallito, synchronizer su riquadri vivi', () => controlloBaseSync(dir, dir2))
  await passo('CHIUDI-STUDIO-ATTESA-ALTRUI-CPU', 'ripiego CPU, prima immagine di X ferma, Y nel riquadro e scorso, poi X rilasciata: l\'attesa della pila di X si conclude', () => controlloAttesaAltruiCpu(dir, dir2))
  await passo('CHIUDI-STUDIO-ATTESA-ILLEGGIBILE-CPU', 'ripiego CPU, prima immagine e immagine 4 ferme, rilasciata la sola prima: l\'attesa della pila si conclude', () => controlloAttesaIlleggibileCpu(dir))
  await passo('CHIUDI-STUDIO-RIAPPLICA-SCORSO-CPU', 'ripiego CPU, Z a schermo, X chiesta e ferma, Y chiesta e scorsa, poi arriva X: il riquadro resta su Y all\'immagine 4', () => controlloRiapplicaScorsoCpu(dir, dir2))
  await passo('CHIUDI-STUDIO-PROFONDITA', 'chiuso l\'unico studio di una cartella: la sua profondità del disco esce dalla memoria con lei', () => controlloProfondita(dir, dir2))
}
