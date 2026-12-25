// «Chiudi» chiude davvero. Ogni passo comincia e
// finisce ad app vuota. L'ordine degli eventi si impone con cancelli, non con attese a tempo:
// nel main la risposta di `dicomfs://` già decisa (`autorun:cancello`), qui il parser (un anello
// a 40.000 fra la cache scrivibile e il parser) e il decoder (`executeTask` avvolto). Ogni passo
// attesta che il suo cancello è stato attraversato: una prova che non ha trattenuto niente non vale.
//
// Le righe di esito (`CHIUSURA-DATI-…: … (OK|FALLITO)`) hanno testo fisso, perché il verificatore
// le confronta alla lettera; i numeri che cambiano da un giro all'altro (heap, chiavi) stanno in
// righe `misura …`, che il verificatore non legge. I passi `CHIUSURA-DATI-ROSSO-*` spengono un
// rimedio con `provaChiusura` e danno OK se il controllo corrispondente fallisce.
import {
  cache,
  Enums as csEnums,
  getShouldUseCPURendering,
  getWebWorkerManager,
  setUseCPURendering,
  ImageVolume,
  imageLoader,
  imageLoadPoolManager,
  metaData,
  utilities as csUtils,
  volumeTextureStore
} from '@cornerstonejs/core'
import { annotation, AngleTool, LengthTool, state as csToolsState, ToolGroupManager } from '@cornerstonejs/tools'
import { addAddProvider } from '@cornerstonejs/metadata/metaData'
import { closeAll, loadDirectory } from '../app'
import { statoMiniature } from '../ui/thumbnails'
import { showSeriesInViewport } from '../viewer/display'
import { getEngine } from '../viewer/engine'
import { MPR_IDS, setStackLayout } from '../viewer/layout'
import { enterMpr, exitMpr, volumeIdFor } from '../viewer/mpr'
import { interniCache, interniCacheData, inventarioMemorie, provaChiusura, type InventarioMemorie } from '../viewer/sessione-dati'
import { state } from '../viewer/state'
import { setPrimaryTool, TG_MPR, TG_STACK } from '../viewer/tools'
import { runUi } from '../ui/async'
import { t } from '../../../shared/testi'
import type { SeriesInfo } from '../types'
import type { Contesto } from './contesto'
import { creaBanco, type Esito } from './banco'
import { attendiBarra, biggestSeries, dragFrom, esito, sleep, waitVolumeLoaded } from './util'

const STUDIO_CHIUSO = 'Studio chiuso, memoria liberata'
const NAT = 'naturalized'
const cancello = (cmd: string, nome?: string): Promise<unknown> => window.api.autorunCancello(cmd, nome)
const inAttesaNelMain = async (): Promise<number> => ((await cancello('stato')) as { inAttesa: number }).inAttesa
interface Trattenuta {
  stato: number
  percorso: string
}
/** Le risposte ferme nel main, con stato HTTP e percorso: servono ad attribuire la prova alla lettura giusta. */
const trattenuteNelMain = async (): Promise<Trattenuta[]> => ((await cancello('stato')) as { trattenute: Trattenuta[] }).trattenute
/** Il percorso del file portato da un imageId di `dicomfs://`. */
export const percorsoDi = (imageId: string): string => decodeURIComponent((imageId.split('/')[3] ?? '').replace(/\?frame=\d+$/, ''))
const fermaNelMain = async (imageId: string, stato = 200): Promise<boolean> =>
  (await trattenuteNelMain()).some((x) => x.percorso === percorsoDi(imageId) && x.stato === stato)
/** Tutti i messaggi scritti in barra da ora a `ferma()`, quello presente compreso. */
export function registraBarra(): { ferma: () => string[] } {
  const el = document.getElementById('status-msg')
  const visti: string[] = [el?.textContent ?? '']
  const o = new MutationObserver(() => {
    const ora = el?.textContent ?? ''
    if (visti[visti.length - 1] !== ora) visti.push(ora)
  })
  if (el) o.observe(el, { childList: true, characterData: true, subtree: true })
  return {
    ferma: () => {
      o.disconnect()
      const ora = el?.textContent ?? ''
      if (visti[visti.length - 1] !== ora) visti.push(ora)
      return visti
    }
  }
}
interface Contatori {
  richieste: number
  stati: Record<string, number>
}
const contatori = (): Promise<Contatori> => cancello('contatori') as Promise<Contatori>
const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''
const chiaveDi = (imageId: string): string => imageId.split('/')[2] ?? ''
const idsDi = (uid: string): string[] => [...(state.seriesByUID.get(uid)?.imageIds ?? [])]
const tuttiGliId = (): string[] => [...state.seriesByUID.values()].flatMap((s) => s.imageIds)
const vuoto = (i: InventarioMemorie): boolean => i.vociCacheData === 0 && i.calibrate === 0 && i.immagini === 0 && i.volumi === 0

async function finche(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const t0 = performance.now()
  while (performance.now() - t0 < ms) {
    if (await cond()) return true
    await sleep(15)
  }
  return false
}

/** Esito di una promessa entro un tempo: `risolta`, `rigettata (status N)`, `rigettata (…)`, `pendente`. */
async function esitoEntro(p: Promise<unknown>, ms: number): Promise<string> {
  let stato = 'pendente'
  let nota = ''
  p.then(
    () => (stato = 'risolta'),
    (e: unknown) => {
      stato = 'rigettata'
      const x = ((e as { error?: unknown })?.error ?? e) as { status?: unknown; message?: unknown }
      nota = typeof x?.status === 'number' ? `status ${x.status}` : String(x?.message ?? e).slice(0, 80)
    }
  )
  await finche(() => stato !== 'pendente', ms)
  return nota ? `${stato} (${nota})` : stato
}

async function apri(dir: string): Promise<void> {
  await window.api.autorunAllow()
  await loadDirectory(dir)
}
/**
 * Le miniature hanno **finito**, non «non sono ancora partite»: le accoda un IntersectionObserver
 * dopo il disegno della sidebar, e una coda vuota subito dopo l'apertura vuol dire solo che non è
 * ancora successo (così le miniature attraversavano i cancelli dei passi `-RIENTRO` al posto della
 * lettura in prova). Il segnale è `data-thumb-ready` su ogni canvas.
 */
const miniatureFerme = (): Promise<boolean> =>
  finche(() => {
    const tele = [...document.querySelectorAll<HTMLCanvasElement>('#study-list canvas[data-image-id]')]
    const disegnate = tele.length > 0 && tele.every((c) => c.dataset.thumbReady === '1' || c.classList.contains('thumb-error'))
    return disegnate && statoMiniature().attive === 0 && statoMiniature().coda === 0
  }, 15000)
const passataFinita = (): Promise<boolean> => finche(() => state.seriesLoad === null, 30000)
const gcDisponibile = (): boolean => typeof (globalThis as { gc?: unknown }).gc === 'function'
const gc = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    ;(globalThis as { gc?: () => void }).gc?.()
    await sleep(60)
  }
}
const heapMB = (): number =>
  Math.round(((performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1048576) * 10) / 10

/** Rigetti che nessuno ha raccolto durante `f` (quelli assorbiti da `load-errors` non contano). */
async function contandoRigetti<T>(f: () => Promise<T>): Promise<{ valore: T; nonGestiti: number }> {
  let nonGestiti = 0
  const h = (e: PromiseRejectionEvent): void => {
    if (!e.defaultPrevented) nonGestiti++
  }
  window.addEventListener('unhandledrejection', h)
  try {
    const valore = await f()
    await sleep(100)
    return { valore, nonGestiti }
  } finally {
    window.removeEventListener('unhandledrejection', h)
  }
}

// ---------------------------------------------------------------------------------------------
// Cancelli nel renderer: installati una volta, passanti finché nessuno li arma.

interface CancelloLocale {
  attesa: Promise<void>
  rilascia: () => void
  entrati: number
  /** Le query (imageId) trattenute dal cancello del parser, in ordine d'ingresso. */
  query: string[]
  /** Quali chiamate trattenere; di serie tutte. Il parser passa la query. */
  quali: (query?: string) => boolean
}
function nuovoCancello(quali: (query?: string) => boolean = () => true): CancelloLocale {
  let rilascia!: () => void
  const attesa = new Promise<void>((r) => (rilascia = r))
  return { attesa, rilascia, entrati: 0, query: [], quali }
}
let cancelloParser: CancelloLocale | null = null
let cancelloDecoder: CancelloLocale | null = null
let cancelliInstallati = false
/** Con `true` un provider a priorità 20.000 toglie `voiLutModule`: serve a `-MEMORIA-VOI`. */
let senzaFinestra = false

/**
 * Il cancello del parser per lo scenario della chiusura di uno studio. Lo stesso anello a
 * 40.000 di questo file; `disarmaCancelliLocali` lo libera alla fine del passo.
 */
export function armaCancelloParser(quali: (query?: string) => boolean): { entrati: () => number; query: () => string[]; rilascia: () => void } {
  installaCancelli()
  const c = nuovoCancello(quali)
  cancelloParser = c
  return { entrati: () => c.entrati, query: () => [...c.query], rilascia: () => c.rilascia() }
}
export function disarmaCancelliLocali(): void {
  cancelloParser?.rilascia()
  cancelloParser = null
  cancelloDecoder?.rilascia()
  cancelloDecoder = null
}

function installaCancelli(): void {
  if (cancelliInstallati) return
  cancelliInstallati = true
  // CS-AGGANCIO(39): il parser dei Part10 sta a priorità 30.000 nella catena `addAddProvider(NATURALIZED)`, la cache scrivibile a 50.000: un anello a 40.000 lo trattiene — verifica: `@cornerstonejs/metadata` `utilities/metadataProvider/cacheData.js` `addWritableCacheForType`
  addAddProvider(
    NAT,
    (next, query, data, options) => {
      const c = cancelloParser
      if (!c || !c.quali(String(query))) return next(query, data, options)
      c.entrati++
      c.query.push(String(query))
      return c.attesa.then(() => next(query, data, options))
    },
    { priority: 40_000 }
  )
  // CS-AGGANCIO(47): la decodifica passa da `getWebWorkerManager().executeTask`, che qui si avvolge per trattenerla — verifica: `core` `webWorkerManager/webWorkerManager.js`, `dicom-image-loader` `imageLoader/decodeImageFrame.js`
  const wm = getWebWorkerManager() as unknown as { executeTask: (...a: unknown[]) => Promise<unknown> }
  const originale = wm.executeTask.bind(wm)
  wm.executeTask = async (...a: unknown[]): Promise<unknown> => {
    const c = cancelloDecoder
    if (c && c.quali()) {
      c.entrati++
      await c.attesa
    }
    return originale(...a)
  }
  metaData.addProvider((tipo: string) => (senzaFinestra && tipo === 'voiLutModule' ? {} : undefined), 20_000)
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-CACHE: dopo «Chiudi» le memorie sono vuote e un imageId chiuso non si
// ottiene più senza il main.

const MODULI = [
  'naturalized',
  'instance',
  'imagePlaneModule',
  'imagePixelModule',
  'generalSeriesModule',
  'generalStudyModule',
  'patientModule',
  'voiLutModule',
  'calibratedPixelSpacing',
  'compressedFrameData'
]
function moduliLeggibili(id: string): string[] {
  const letti: string[] = []
  for (const m of MODULI) {
    let v: unknown
    try {
      v = m === 'compressedFrameData' ? (metaData as unknown as { getTyped: (t: string, q: string, o: unknown) => unknown }).getTyped(m, id, { frameIndex: 0 }) : metaData.get(m, id)
    } catch {
      v = undefined
    }
    if (v !== undefined && v !== null) letti.push(m)
  }
  return letti
}
const secondari = (): number => [...interniCacheData().secondaryTypesByBaseType.values()].reduce((n, s) => n + s.size, 0)

async function controlloCache(dir: string): Promise<Esito> {
  await apri(dir)
  await miniatureFerme()
  const uid = biggestSeries(0) as string
  await showSeriesInViewport('vp-1', uid)
  await passataFinita()
  await enterMpr(uid)
  const mpr = state.layout === 'mpr'
  if (mpr) {
    await waitVolumeLoaded(volumeIdFor(uid), 20000)
    exitMpr()
    await sleep(200)
  }
  const tutti = tuttiGliId()
  const ids = idsDi(uid)
  const prima = inventarioMemorie(tutti)
  const secondariPrima = secondari()

  const chiusura = closeAll()
  const subito = inventarioMemorie(tutti)
  await chiusura
  const dopo = inventarioMemorie(tutti)

  // Letture di prova con un imageId chiuso, base e `?frame=1`: nessuna deve dare qualcosa, e
  // nessuna deve lasciare una voce (nemmeno `baseImageId`, che è il percorso del file).
  const c0 = await contatori()
  const letti = [...moduliLeggibili(ids[0]), ...moduliLeggibili(`${ids[0]}?frame=1`)]
  const { valore: ricariche, nonGestiti } = await contandoRigetti(async () => [
    await esitoEntro(imageLoader.loadImage(ids[0]), 5000),
    await esitoEntro(imageLoader.loadAndCacheImage(ids[ids.length - 1]), 5000)
  ])
  const c1 = await contatori()
  const dopoLetture = inventarioMemorie(tutti)
  const secondariDopo = secondari()

  // Riapertura: chiave nuova, tutto si rilegge dal main, e la cache dei metadati lavora come prima.
  const c2 = await contatori()
  await apri(dir)
  await miniatureFerme()
  const uid2 = biggestSeries(0) as string
  await showSeriesInViewport('vp-1', uid2)
  await passataFinita()
  const c3 = await contatori()
  const ids2 = idsDi(uid2)
  const riaperta = inventarioMemorie(tuttiGliId())
  const immagineMostrata = !!(getEngine().getViewport('vp-1') as unknown as { getCornerstoneImage?: () => unknown })?.getCornerstoneImage?.()
  const richieste = c3.richieste - c2.richieste
  const ok200 = (c3.stati['200'] ?? 0) - (c2.stati['200'] ?? 0)
  await closeAll()
  const finale = inventarioMemorie(tuttiGliId())

  return chiudi(
    [
      ['studio letto (cache piena prima di «Chiudi»)', prima.naturalizzate >= ids.length && prima.calibrate > 0, 'pre'],
      ['MPR entrata', mpr, 'pre'],
      ['memorie vuote alla fine del blocco sincrono', vuoto(subito)],
      ['memorie vuote dopo «Chiudi»', vuoto(dopo)],
      ['nessun metadato leggibile per un id chiuso', letti.length === 0],
      ['loadImage rigettata 403', ricariche[0] === 'rigettata (status 403)'],
      ['loadAndCacheImage rigettata 403', ricariche[1] === 'rigettata (status 403)'],
      ['nessuna richiesta ammessa dal main', c1.richieste === c0.richieste],
      ['nessun rigetto non gestito', nonGestiti === 0],
      ['memorie vuote dopo le letture di prova', vuoto(dopoLetture)],
      ['secondaryTypesByBaseType invariato', secondariPrima > 0 && secondariDopo === secondariPrima],
      ['riapertura con chiave nuova', chiaveDi(ids2[0]) !== chiaveDi(ids[0])],
      ['riapertura letta dal main', richieste >= ids2.length && ok200 === richieste],
      ['riapertura mostrata', immagineMostrata],
      ['frameImageIds popolato alla riapertura', (riaperta.cacheData.frameImageIds ?? 0) > 0],
      ['memorie vuote alla fine', vuoto(finale)]
    ],
    { prima, subito, dopo, letti, ricariche, dopoLetture, secondari: [secondariPrima, secondariDopo], riaperta, richieste, ok200 }
  )
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-RIENTRO (niente rientra dopo «Chiudi»): tre finestre con il loader chiamato direttamente.

/** Un imageId della serie più grande che nessuno ha ancora letto (né miniatura né pila). */
function idMaiLetto(n: number): string {
  const nat = interniCacheData().mapCacheData.get(NAT)
  const liberi = idsDi(biggestSeries(0) as string).filter((x) => !nat?.has(x) && !cache.getImageLoadObject(x))
  return liberi[n]
}

type Finestra = 'risposta' | 'parser' | 'decoder'

async function controlloRientro(dir: string, finestra: Finestra): Promise<Esito> {
  installaCancelli()
  await apri(dir)
  await miniatureFerme()
  const tutti = tuttiGliId()
  const id = idMaiLetto(finestra === 'risposta' ? 1 : finestra === 'parser' ? 2 : 3)
  let entrato = false
  let soloQuesta = false
  let attraversamenti: string[] = []
  let rilascia: () => Promise<void> | void
  if (finestra === 'risposta') {
    await cancello('on')
    rilascia = async () => void (await cancello('rilascia'))
  } else {
    const c = nuovoCancello()
    if (finestra === 'parser') cancelloParser = c
    else cancelloDecoder = c
    rilascia = () => {
      cancelloParser = null
      cancelloDecoder = null
      c.rilascia()
    }
  }
  const { valore, nonGestiti } = await contandoRigetti(async () => {
    const p = imageLoader.loadAndCacheImage(id)
    p.catch(() => undefined)
    // La prova vale solo se a essere ferma è **questa** lettura: nel main la risposta 200 di questo
    // file, al parser la query di questo imageId; al decoder, che non vede l'id, una sola
    // decodifica in tutto (le miniature sono ferme e nessuna pila è aperta).
    entrato = await finche(async () => {
      if (finestra === 'risposta') return fermaNelMain(id, 200)
      if (finestra === 'parser') return cancelloParser!.query.includes(id)
      return cancelloDecoder!.entrati > 0
    }, 5000)
    attraversamenti =
      finestra === 'risposta'
        ? (await trattenuteNelMain()).map((x) => `${x.stato} ${x.percorso === percorsoDi(id) ? 'lettura in prova' : 'altra lettura'}`)
        : finestra === 'parser'
          ? cancelloParser!.query.map((q) => (q === id ? 'lettura in prova' : 'altra lettura'))
          : [`${cancelloDecoder!.entrati} decodifiche`]
    soloQuesta = finestra === 'decoder' ? cancelloDecoder!.entrati === 1 : attraversamenti.length === 1
    await closeAll()
    const aCancelloChiuso = inventarioMemorie(tutti)
    const barraChiusa = barra()
    await rilascia()
    const promessa = await esitoEntro(p, 5000)
    await sleep(300)
    // Letto dalle mappe prima di qualunque `metaData.get`: una lettura diagnostica scriverebbe.
    const dopoIlRilascio = inventarioMemorie(tutti)
    return { aCancelloChiuso, barraChiusa, promessa, dopoIlRilascio, barraDopo: barra() }
  })
  cache.purgeCache()
  return chiudi(
    [
      ['cancello attraversato dalla lettura in prova, e solo da lei', entrato && soloQuesta, 'pre'],
      ['memorie vuote a cancello chiuso', vuoto(valore.aCancelloChiuso)],
      ['memorie vuote dopo il rilascio, per ogni tipo', vuoto(valore.dopoIlRilascio)],
      ['promessa in volo rigettata 403', valore.promessa === 'rigettata (status 403)'],
      ['nessun rigetto non gestito', nonGestiti === 0],
      ['barra su «Studio chiuso»', valore.barraChiusa === STUDIO_CHIUSO && valore.barraDopo === STUDIO_CHIUSO]
    ],
    { finestra, entrato, soloQuesta, attraversamenti, ...valore, nonGestiti }
  )
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-BARRA (niente di visibile, niente che rientra): il percorso del prodotto, con
// miniature, pila e passata ferme sulle letture del main.

async function controlloBarra(dir: string): Promise<Esito> {
  installaCancelli()
  // Primo tempo: miniature e prima immagine della pila ferme nel main, riconosciute per file.
  await cancello('on')
  const primo = await contandoRigetti(async () => {
    await apri(dir)
    const tutti = tuttiGliId()
    const uid = biggestSeries(0) as string
    const primaImmagine = idsDi(uid)[0]
    const pila = showSeriesInViewport('vp-1', uid)
    pila.catch(() => undefined)
    const pilaFerma = await finche(() => fermaNelMain(primaImmagine), 5000)
    const miniature = statoMiniature().inVolo
    let miniatureFerme = 0
    for (const id of miniature) if (await fermaNelMain(id)) miniatureFerme++
    const barraMessaggi = registraBarra()
    await closeAll()
    const aCancelloChiuso = inventarioMemorie(tutti)
    const rilasciate = (await cancello('rilascia')) as number
    await finche(() => statoMiniature().attive === 0, 5000)
    const esitoPila = await esitoEntro(pila, 5000)
    await sleep(500)
    const dopoIlRilascio = inventarioMemorie(tutti)
    return { pilaFerma, miniatureInVolo: miniature.length, miniatureFerme, aCancelloChiuso, rilasciate, esitoPila, dopoIlRilascio, messaggi: barraMessaggi.ferma(), miniatureDopo: statoMiniature().attive }
  })
  cache.purgeCache()

  // Secondo tempo: la passata. Parte solo dopo la prima immagine, quindi qui il main non trattiene
  // nulla: si ferma al parser una lettura della serie che non è né la prima immagine né una miniatura.
  const secondo = await contandoRigetti(async () => {
    await apri(dir)
    await miniatureFerme()
    const tutti = tuttiGliId()
    const uid = biggestSeries(0) as string
    const dellaSerie = new Set(idsDi(uid).slice(1))
    const c = nuovoCancello((q) => q !== undefined && dellaSerie.has(q) && interniCacheData().mapCacheData.get(NAT)?.has(q) !== true)
    cancelloParser = c
    await showSeriesInViewport('vp-1', uid)
    const passataFerma = await finche(() => c.entrati > 0 && state.seriesLoad !== null, 5000)
    const lettura = c.query[0] ?? ''
    const barraMessaggi = registraBarra()
    await closeAll()
    const aCancelloChiuso = inventarioMemorie(tutti)
    cancelloParser = null
    c.rilascia()
    await sleep(800)
    const dopoIlRilascio = inventarioMemorie(tutti)
    return { passataFerma, letturaDellaSerie: dellaSerie.has(lettura), aCancelloChiuso, dopoIlRilascio, messaggi: barraMessaggi.ferma(), passataDopo: state.seriesLoad === null }
  })
  cache.purgeCache()
  const soloChiuso = (m: string[]): boolean => m.length > 0 && m.every((x) => x === STUDIO_CHIUSO)
  return chiudi(
    [
      ['prima immagine della pila ferma nel main (risposta 200 del suo file)', primo.valore.pilaFerma, 'pre'],
      ['almeno una miniatura ferma nel main (risposta 200 del suo file)', primo.valore.miniatureFerme >= 1, 'pre'],
      ['una lettura della passata ferma al parser', secondo.valore.passataFerma && secondo.valore.letturaDellaSerie, 'pre'],
      ['pila e miniature: memorie vuote a cancello chiuso', vuoto(primo.valore.aCancelloChiuso)],
      ['pila e miniature: memorie vuote dopo il rilascio, per ogni tipo', vuoto(primo.valore.dopoIlRilascio)],
      ['pila e miniature: in barra solo «Studio chiuso» da «Chiudi» in poi', soloChiuso(primo.valore.messaggi.slice(1))],
      ['la pila in volo si conclude', primo.valore.esitoPila !== 'pendente'],
      ['posti delle miniature a zero', primo.valore.miniatureDopo === 0],
      ['passata: memorie vuote a cancello chiuso', vuoto(secondo.valore.aCancelloChiuso)],
      ['passata: memorie vuote dopo il rilascio, per ogni tipo', vuoto(secondo.valore.dopoIlRilascio)],
      ['passata: in barra solo «Studio chiuso» da «Chiudi» in poi', soloChiuso(secondo.valore.messaggi.slice(1))],
      ['passata ferma dopo «Chiudi»', secondo.valore.passataDopo],
      ['nessun rigetto non gestito', primo.nonGestiti === 0 && secondo.nonGestiti === 0]
    ],
    { pilaEMiniature: { ...primo.valore, nonGestiti: primo.nonGestiti }, passata: { ...secondo.valore, nonGestiti: secondo.nonGestiti } }
  )
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-VOLUME (memorie vuote, niente che rientra): (a) «Chiudi» appena il layout è MPR, a serie già letta;
// (b) creazione del volume ferma sulle letture, «Chiudi», riapertura dello stesso studio.

async function controlloVolumeA(dir: string): Promise<Esito> {
  await apri(dir)
  await miniatureFerme()
  const uid = biggestSeries(0) as string
  await showSeriesInViewport('vp-1', uid)
  await passataFinita()
  const tutti = tuttiGliId()
  const ingresso = enterMpr(uid)
  ingresso.catch(() => undefined)
  let giri = 0
  while (state.layout !== 'mpr' && giri < 20000) {
    await Promise.resolve()
    giri++
    if (giri % 500 === 0) await sleep(0)
  }
  const pendenteAlChiudi = interniCache()._volumeCache.size === 1 && cache.getVolume(volumeIdFor(uid)) === undefined
  const layoutAlChiudi = state.layout
  // La mappa si legge **nel blocco sincrono** di `closeAll`, prima che l'IPC lasci tempo alla
  // creazione di concludersi: dopo l'attesa una voce assente potrebbe essere un volume già
  // pubblicato e tolto, non una voce pendente cancellata.
  const chiusura = closeAll()
  const vociNelBloccoSincrono = interniCache()._volumeCache.size
  const ingressoAncoraPendente = (await esitoEntro(ingresso, 0)) === 'pendente'
  await chiusura
  const subito = inventarioMemorie(tutti)
  const barraSubito = barra()
  const esitoIngresso = await esitoEntro(ingresso, 10000)
  await sleep(500)
  const dopo = inventarioMemorie(tutti)
  const esitoFinale = { barra: barra(), layout: state.layout }
  cache.purgeCache()
  return chiudi(
    [
      ['«Chiudi» arrivato a volume in creazione', layoutAlChiudi === 'mpr' && pendenteAlChiudi && ingressoAncoraPendente, 'pre'],
      ['voce pendente tolta nel blocco sincrono di «Chiudi»', vociNelBloccoSincrono === 0],
      ['nessun load object subito dopo «Chiudi»', subito.volumi === 0],
      ['barra su «Studio chiuso» subito dopo', barraSubito === STUDIO_CHIUSO],
      ['il vecchio ingresso si conclude', esitoIngresso !== 'pendente'],
      ['nessun volume in cache a creazione conclusa', dopo.volumi === 0],
      ['memorie vuote a creazione conclusa', vuoto(dopo)],
      ['barra ancora su «Studio chiuso»', esitoFinale.barra === STUDIO_CHIUSO],
      ['layout 1×1', esitoFinale.layout === '1x1']
    ],
    { giri, layoutAlChiudi, pendenteAlChiudi, ingressoAncoraPendente, vociNelBloccoSincrono, subito, barraSubito, esitoIngresso, dopo, esitoFinale }
  )
}

const serieVolumetricaPiena = (): string | undefined => {
  let scelta: SeriesInfo | undefined
  for (const s of state.seriesByUID.values()) {
    if (!s.isVolumetric || s.geometry !== 'full' || !s.complete) continue
    if (!scelta || s.imageIds.length > scelta.imageIds.length) scelta = s
  }
  return scelta?.seriesInstanceUID
}

async function controlloVolumeB(dir2: string): Promise<Esito> {
  // Il cancello è acceso prima dell'apertura: anche le miniature restano ferme, così nessuna
  // immagine della serie è stata letta quando si entra in MPR.
  await cancello('on')
  await apri(dir2)
  const uid = serieVolumetricaPiena()
  if (!uid) {
    await cancello('rilascia')
    await closeAll()
    return chiudi([['serie volumetrica con geometria piena', false]], {})
  }
  const descrizione = state.seriesByUID.get(uid)?.seriesDescription ?? ''
  const chiaveVecchia = chiaveDi(idsDi(uid)[0])
  const tutti = tuttiGliId()
  const primo = enterMpr(uid)
  primo.catch(() => undefined)
  await finche(() => state.layout === 'mpr', 3000)
  const fermo = await finche(async () => interniCache()._volumeCache.size === 1 && (await inAttesaNelMain()) >= 3, 5000)
  const vecchio = [...interniCache()._volumeCache.values()][0]
  const primoPendente = (await esitoEntro(primo, 50)) === 'pendente'

  await closeAll()
  const subito = inventarioMemorie(tutti)
  const barraSubito = barra()

  // Riapertura dello stesso studio con le letture vecchie ancora ferme: chi arriva ora passa.
  await cancello('sigilla')
  await apri(dir2)
  const chiaveNuova = chiaveDi(idsDi(uid)[0])
  const ereditato = [...interniCache()._volumeCache.values()].includes(vecchio)
  const secondo = enterMpr(uid)
  secondo.catch(() => undefined)
  const esitoSecondoPrima = await esitoEntro(secondo, 8000)
  const layoutPrima = state.layout

  // Ora si rilasciano le letture della sessione chiusa: il primo ingresso arriva al suo esito.
  const rilasciate = (await cancello('rilascia')) as number
  const esitoPrimo = await esitoEntro(primo, 8000)
  const esitoSecondo = await esitoEntro(secondo, 8000)
  await sleep(800)
  const layoutDopo = state.layout
  const barraDopo = await attendiBarra((b) => b.startsWith('MPR attiva'), 5000)
  const volumi = [...interniCache()._volumeCache.values()] as Array<{ volume?: { imageIds?: string[] } }>
  const chiavi = volumi.map((v) => chiaveDi(v.volume?.imageIds?.[0] ?? ''))
  let attori = ''
  try {
    attori = MPR_IDS.map((i) => (getEngine().getViewport(i) as unknown as { getActors?: () => unknown[] })?.getActors?.().length ?? 0).join('/')
  } catch {
    attori = 'n/d'
  }
  await closeAll()
  const finale = inventarioMemorie(tutti)
  return chiudi(
    [
      ['creazione ferma sulle letture prima di «Chiudi»', fermo && primoPendente && rilasciate >= 3, 'pre'],
      ['nessun load object subito dopo «Chiudi», a cancello chiuso', subito.volumi === 0],
      ['barra su «Studio chiuso» subito dopo', barraSubito === STUDIO_CHIUSO],
      ['riapertura con chiave nuova', chiaveNuova !== chiaveVecchia],
      ['il secondo ingresso non riceve il load object vecchio', !ereditato],
      ['il secondo ingresso entra senza aspettare le letture vecchie', esitoSecondoPrima === 'risolta' && layoutPrima === 'mpr'],
      ['il primo ingresso si conclude', esitoPrimo !== 'pendente'],
      ['il primo ingresso non tocca il layout', layoutDopo === 'mpr' && esitoSecondo === 'risolta'],
      ['il primo ingresso non scrive in barra', barraDopo === `MPR attiva su "${descrizione}"`],
      ['un solo volume, con la chiave nuova', chiavi.length === 1 && chiavi[0] === chiaveNuova],
      ['attori montati sui tre piani', attori === '1/1/1'],
      ['memorie vuote alla fine', vuoto(finale)]
    ],
    { fermo, primoPendente, subito, barraSubito, ereditato, esitoSecondoPrima, layoutPrima, rilasciate, esitoPrimo, esitoSecondo, layoutDopo, barraDopo, chiavi: chiavi.map((c) => (c === chiaveNuova ? 'nuova' : c === chiaveVecchia ? 'vecchia' : c)), attori, finale }
  )
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-CODA (niente rientra): a livello di pool, perché l'autorun gira sul GPU, dove `setStack` non
// passa dal pool. Una richiesta `Interaction` accodata per lo stesso imageId di una miniatura in
// volo non deve sparire con il filtro di «Chiudi».

async function controlloCoda(dir: string): Promise<Esito> {
  const tipo = csEnums.RequestType.Interaction
  const limite = imageLoadPoolManager.getMaxSimultaneousRequests(tipo)
  await cancello('on')
  await apri(dir)
  const ferma = await finche(async () => statoMiniature().inVolo.length >= 1 && (await inAttesaNelMain()) >= 1, 5000)
  const imageId = statoMiniature().inVolo[0]
  let eseguita = false
  let accodata = false
  try {
    imageLoadPoolManager.setMaxSimultaneousRequests(tipo, 0)
    imageLoadPoolManager.addRequest(
      async () => {
        eseguita = true
      },
      tipo,
      { imageId },
      -5
    )
    accodata = !eseguita
    await closeAll()
  } finally {
    // Comunque vada: un limite rimasto a zero fermerebbe ogni pila dei passi successivi.
    imageLoadPoolManager.setMaxSimultaneousRequests(tipo, limite)
  }
  // CS-AGGANCIO(48): `startGrabbing` non è nei tipi; rialzato il limite, la coda riparte solo se qualcuno la pompa — verifica: `core` `requestPool/requestPoolManager.js` `startGrabbing`, `setMaxSimultaneousRequests`
  ;(imageLoadPoolManager as unknown as { startGrabbing: () => void }).startGrabbing()
  const rilasciate = (await cancello('rilascia')) as number
  await finche(() => eseguita, 3000)
  await finche(() => statoMiniature().attive === 0, 5000)
  const miniature = statoMiniature().attive
  cache.purgeCache()
  return chiudi(
    [
      ['miniatura in volo e richiesta accodata prima di «Chiudi»', ferma && accodata && rilasciate >= 1, 'pre'],
      ['la richiesta Interaction viene eseguita', eseguita],
      ['posti delle miniature a zero', miniature === 0]
    ],
    { ferma, accodata, rilasciate, eseguita, miniature, limite }
  )
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-MEMORIA (la memoria non cresce da un paziente all'altro): dieci cicli
// apri / pila / passata / MPR / «Chiudi».

/**
 * Crescita ammessa dell'heap dal ciclo 2 al ciclo 10, dopo `gc`: misurata sotto 1 MB, mentre un solo ciclo
 * che non svuota ne vale una decina.
 */
const SOGLIA_HEAP_MB = 2
const CICLI = 10

async function controlloMemoria(dir: string, cicli = CICLI): Promise<Esito> {
  const righe: Array<{ ciclo: number; heap: number; inv: InventarioMemorie; lavoro: boolean }> = []
  for (let i = 1; i <= cicli; i++) {
    await apri(dir)
    const miniature = await miniatureFerme()
    const uid = biggestSeries(0) as string
    await showSeriesInViewport('vp-1', uid)
    const passata = await passataFinita()
    // Il ciclo conta solo se ha fatto il lavoro che deve poi sparire: serie letta per intero,
    // MPR entrata davvero, volume caricato.
    const letta = (interniCacheData().mapCacheData.get(NAT)?.size ?? 0) >= idsDi(uid).length
    await enterMpr(uid)
    const mpr = state.layout === 'mpr'
    const volume = mpr && (await waitVolumeLoaded(volumeIdFor(uid), 20000))
    const tutti = tuttiGliId()
    await closeAll()
    await gc()
    righe.push({ ciclo: i, heap: heapMB(), inv: inventarioMemorie(tutti), lavoro: miniature && passata && letta && mpr && volume })
  }
  const crescita = Math.round((righe[righe.length - 1].heap - righe[1].heap) * 10) / 10
  return chiudi(
    [
      ['gc disponibile (--expose-gc)', gcDisponibile(), 'pre'],
      ['a ogni ciclo serie letta per intero, MPR entrata, volume caricato', righe.every((r) => r.lavoro), 'pre'],
      ['memorie vuote a ogni ciclo', righe.every((r) => vuoto(r.inv))],
      ['heap stabile dal ciclo 2 in poi', crescita <= SOGLIA_HEAP_MB]
    ],
    {
      crescitaMB: crescita,
      sogliaMB: SOGLIA_HEAP_MB,
      cicli: righe.map((r) => `${r.ciclo}: heap ${r.heap} MB, naturalizzate ${r.inv.naturalizzate} (${r.inv.byteCacheData} byte), calibrate ${r.inv.calibrate}, volumi ${r.inv.volumi}, immagini ${r.inv.immagini}`)
    }
  )
}

// ---------------------------------------------------------------------------------------------
// CHIUSURA-DATI-MEMORIA-VOI (misura, non garanzia): quanto pesa l'attore VTK trattenuto quando
// «Chiudi» arriva durante la decodifica della slice centrale di una serie senza finestra.

async function misuraMemoriaVoi(dir2: string): Promise<Esito> {
  installaCancelli()
  let byteVolume = 0
  const giro = async (conVoiAssente: boolean): Promise<{ heap: number[]; texture: number[]; entrati: number; ids: string[]; esiti: string[] }> => {
    const heap: number[] = []
    // Byte delle texture di volume ancora nello store dopo «Chiudi»: conteggio esatto della libreria.
    const texture: number[] = []
    const ids: string[] = []
    const esiti: string[] = []
    let entrati = 0
    for (let i = 0; i < CICLI; i++) {
      await apri(dir2)
      await miniatureFerme()
      const uid = serieVolumetricaPiena() as string
      const vid = volumeIdFor(uid)
      ids.push(vid)
      if (conVoiAssente) {
        senzaFinestra = true
        // Trattiene le decodifiche che partono a volume già creato: fra queste c'è la rilettura
        // della slice centrale per la finestra iniziale (`setDefaultVolumeVOI`).
        const c = nuovoCancello(() => cache.getVolume(vid) !== undefined)
        cancelloDecoder = c
        const ingresso = enterMpr(uid)
        ingresso.catch(() => undefined)
        if (await finche(() => c.entrati > 0, 8000)) entrati++
        await closeAll()
        cancelloDecoder = null
        c.rilascia()
        esiti.push(await esitoEntro(ingresso, 8000))
        senzaFinestra = false
      } else {
        await enterMpr(uid)
        if (state.layout === 'mpr') await waitVolumeLoaded(vid, 20000)
        // Il termine di paragone della misura: quanto pesa il volume intero (pixel delle sue immagini)
        byteVolume = inventarioMemorie().byteImmagini
        await closeAll()
      }
      await sleep(300)
      await gc()
      heap.push(heapMB())
      texture.push(ImageVolume.textureBytesUsed)
    }
    return { heap, texture, entrati, ids, esiti }
  }
  // Terzo termine di paragone: gli stessi cicli senza MPR, per dire quanta della crescita
  // residua dell'heap viene dall'MPR e quanta dal solo apri/chiudi.
  const senzaMpr: number[] = []
  for (let i = 0; i < CICLI; i++) {
    await apri(dir2)
    await miniatureFerme()
    await closeAll()
    await sleep(300)
    await gc()
    senzaMpr.push(heapMB())
  }
  const controllo = await giro(false)
  const voi = await giro(true)
  // Quanti attori sono rimasti trattenuti: al cambio del budget delle texture ogni attore
  // trattenuto ripubblica un set per il suo volume.
  const budget = ImageVolume.textureBudget
  // CS-AGGANCIO(49): attori trattenuti e byte di texture si leggono da `ImageVolume.textureBytesUsed`, `setTextureBudget` (evento `VOLUME_TEXTURE_LIMITS_CHANGED`) e `volumeTextureStore.setsOfVolume` — verifica: `core` `RenderingEngine/helpers/legacyActorTextureSet.js`, `cache/volumeTextureStore.js`, `cache/classes/ImageVolume.js`
  ImageVolume.setTextureBudget(1_000_000)
  ImageVolume.setTextureBudget(64_000_000)
  const trattenuti = (lista: string[]): number => new Set(lista.filter((v) => volumeTextureStore.setsOfVolume(v).length > 0)).size
  const misura = {
    volumeMB: Math.round((byteVolume / 1048576) * 10) / 10,
    senzaMpr: { heapMB: senzaMpr, crescitaMB: Math.round((senzaMpr[CICLI - 1] - senzaMpr[1]) * 10) / 10 },
    controllo: { heapMB: controllo.heap, textureByte: controllo.texture, crescitaMB: Math.round((controllo.heap[CICLI - 1] - controllo.heap[1]) * 10) / 10, volumiConSetRipubblicato: trattenuti(controllo.ids) },
    voiAssente: { heapMB: voi.heap, textureByte: voi.texture, crescitaMB: Math.round((voi.heap[CICLI - 1] - voi.heap[1]) * 10) / 10, cancelliEntrati: voi.entrati, ingressi: voi.esiti, volumiConSetRipubblicato: trattenuti(voi.ids) }
  }
  ImageVolume.setTextureBudget(budget)
  ;(ImageVolume as unknown as { clearTextureSets?: () => void }).clearTextureSets?.()
  await gc()
  return chiudi([['decodifica centrale trattenuta a ogni ciclo', voi.entrati === CICLI]], { ...misura, heapDopoPuliziaMB: heapMB() })
}

// ---------------------------------------------------------------------------------------------

// CHIUSURA-DATI-STORICO: lo storico annulla/ripeti di
// Cornerstone è globale e tiene le misure. Una misura tracciata davvero e annullata con `z` non
// deve poter tornare con `y` nello studio aperto dopo «Chiudi».

interface StoricoInterno {
  canUndo: boolean
  canRedo: boolean
  size: number
  ring: unknown[]
  undo(): void
  redo(): void
}
// CS-AGGANCIO(50): `ring` (le voci dello storico) non è nei tipi
const storico = (): StoricoInterno => csUtils.HistoryMemo.DefaultHistoryMemo as unknown as StoricoInterno
const vociStorico = (): number => storico().ring.filter((x) => x !== undefined && x !== null).length
/** Le sole misure: fra le annotazioni ci sono anche le linee di riferimento, che non lo sono. */
const misureDi = (strumento: string): number => annotation.state.getAllAnnotations().filter((a) => a.metadata?.toolName === strumento).length
const misure = (): number => misureDi(LengthTool.toolName) + misureDi(AngleTool.toolName)
interface IstanzaStrumento {
  editData?: unknown
  memo?: unknown
  isDrawing?: boolean
  angleStartedNotYetCompleted?: boolean
}
/** Gli strumenti di misura che tengono ancora un gesto: la misura in `editData`, il memo, il disegno aperto. */
export function gestiTrattenuti(): string[] {
  const trattenuti: string[] = []
  for (const id of [TG_STACK, TG_MPR]) {
    const tg = ToolGroupManager.getToolGroup(id)
    // Le sole misure: lo stato degli altri strumenti lo guarda `-STRUMENTI`.
    for (const nome of [LengthTool.toolName, AngleTool.toolName, 'CobbAngle', 'Probe']) {
      const s = tg?.getToolInstance(nome) as unknown as IstanzaStrumento | undefined
      if (!s) continue
      if (s.editData || s.memo || s.isDrawing || s.angleStartedNotYetCompleted) trattenuti.push(`${id}/${nome}`)
    }
  }
  return trattenuti
}
/** Tre scatti di rotella nel riquadro; il verso lo decide il segno, e il primo dei due che sposta la pila basta. */
export async function rotella(el: HTMLElement): Promise<boolean> {
  const vp = getEngine().getViewport('vp-1') as unknown as { getCurrentImageIdIndex(): number }
  const [x, y] = centroDi(el)
  const prima = vp.getCurrentImageIdIndex()
  for (const deltaY of [-100, 100]) {
    for (let i = 0; i < 3; i++) {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true }))
      await sleep(150)
    }
    if (vp.getCurrentImageIdIndex() !== prima) return true
  }
  return false
}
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
async function mostraPrimaSerie(dir: string): Promise<string> {
  await apri(dir)
  await miniatureFerme()
  const uid = biggestSeries(0) as string
  await showSeriesInViewport('vp-1', uid)
  await passataFinita()
  return uid
}

async function controlloStorico(dir: string, dir2: string): Promise<Esito> {
  // Partenza pulita: i passi di prima possono aver lasciato voci.
  storico().size = storico().size
  await mostraPrimaSerie(dir)
  setPrimaryTool('length')
  const el = elementoDi('vp-1')
  const [cx, cy] = centroDi(el)
  await dragFrom(el, cx - 60, cy, 120, 0)
  const tracciate = misure()
  const annullabile = storico().canUndo
  await premi(el, 'z')
  const viaTasto = misure() === 0
  if (!viaTasto) storico().undo()
  const dopoZ = misure()
  const ripetibile = storico().canRedo

  await closeAll()
  const dopoChiudi = { canUndo: storico().canUndo, canRedo: storico().canRedo, voci: vociStorico() }

  await mostraPrimaSerie(dir2)
  setPrimaryTool('length')
  const el2 = elementoDi('vp-1')
  await premi(el2, 'y')
  const dopoY = misure()
  // Anche senza passare dal tasto: niente deve poter tornare.
  storico().redo()
  await sleep(100)
  const dopoRipeti = misure()
  await closeAll()
  return chiudi(
    [
      ['misura tracciata davvero, annullata con il tasto z, ripetibile prima di «Chiudi»', tracciate === 1 && annullabile && viaTasto && dopoZ === 0 && ripetibile, 'pre'],
      ['storico vuoto dopo «Chiudi»', !dopoChiudi.canUndo && !dopoChiudi.canRedo && dopoChiudi.voci === 0],
      ['y sullo studio successivo non reinserisce la misura', dopoY === 0 && dopoRipeti === 0]
    ],
    { tracciate, annullabile, viaTasto, dopoZ, ripetibile, dopoChiudi, dopoY, dopoRipeti }
  )
}

// CHIUSURA-DATI-GESTO: un angolo lasciato a metà (due punti su
// tre) tiene aperto il gesto nello stato globale degli strumenti; dopo «Chiudi» lo studio
// successivo deve avere rotella e misure che funzionano.

async function controlloGesto(dir: string, dir2: string): Promise<Esito> {
  await mostraPrimaSerie(dir)
  const el = elementoDi('vp-1')
  const [cx, cy] = centroDi(el)
  const rotellaPrima = await rotella(el)
  setPrimaryTool('angle')
  await dragFrom(el, cx - 80, cy, 100, 0)
  const aMeta = csToolsState.isInteractingWithTool === true
  const incomplete = misureDi(AngleTool.toolName)
  // Con il gesto aperto il dispatcher ignora la rotella: è il guasto che non deve passare allo studio successivo.
  const rotellaAMeta = await rotella(el)
  const trattenutiPrima = gestiTrattenuti()

  // Il blocco sincrono di «Chiudi»: lo stato globale del gesto va spento qui, non dal ritorno all'1×1.
  const chiusura = closeAll()
  const gestoNelBloccoSincrono = csToolsState.isInteractingWithTool
  const trattenutiDopo = gestiTrattenuti()
  await chiusura

  await mostraPrimaSerie(dir2)
  setPrimaryTool('scroll')
  const el2 = elementoDi('vp-1')
  const [x2, y2] = centroDi(el2)
  const rotellaDopo = await rotella(el2)
  setPrimaryTool('length')
  await dragFrom(el2, x2 - 60, y2, 120, 0)
  const lunghezze = misureDi(LengthTool.toolName)
  const angoli = misureDi(AngleTool.toolName)
  const gestoAllaFine = csToolsState.isInteractingWithTool
  await closeAll()
  return chiudi(
    [
      ['angolo a metà, gesto aperto e rotella ignorata prima di «Chiudi»', rotellaPrima && aMeta && incomplete === 1 && !rotellaAMeta && trattenutiPrima.length > 0, 'pre'],
      ['gesto spento nel blocco sincrono di «Chiudi»', gestoNelBloccoSincrono === false],
      ['nessuno strumento trattiene il gesto del paziente chiuso', trattenutiDopo.length === 0],
      ['sullo studio successivo la rotella scorre', rotellaDopo],
      ['sullo studio successivo una misura nuova si traccia, e resta la sola', lunghezze === 1 && angoli === 0],
      ['nessun gesto aperto alla fine', gestoAllaFine === false]
    ],
    { rotellaPrima, aMeta, incomplete, rotellaAMeta, trattenutiPrima, gestoNelBloccoSincrono, trattenutiDopo, rotellaDopo, lunghezze, angoli, gestoAllaFine }
  )
}

// CHIUSURA-DATI-STRUMENTI: le istanze degli strumenti
// vivono quanto l'app e tengono stato fuori dal gestore delle annotazioni. `ReferenceLines` tiene
// in `editData.annotation` il `FrameOfReferenceUID` e gli angoli del riquadro dello studio
// chiuso; il passo guarda **tutti** gli strumenti dei due gruppi, dopo «Chiudi» da pila e da MPR.

/** Tetti della scansione: se uno viene toccato il risultato non vale e il passo fallisce («scansione incompleta»). */
const PROFONDITA_MASSIMA = 12
const OGGETTI_MASSIMI = 50_000
const SCANSIONE_INCOMPLETA = 'scansione incompleta'

/**
 * Che cosa un'istanza di strumento tiene dello studio, cercato in **tutto** ciò che l'istanza
 * raggiunge (campi propri, mappe e insiemi con le loro chiavi, array, array tipizzati):
 * - `editData` e `memo` non vuoti;
 * - punti: un array tipizzato con un valore diverso da zero (i `vec3` di gl-matrix sono
 *   `Float32Array`), o un array di 2-4 numeri non tutti zero;
 * - stringhe con un'impronta dello studio (UID, chiave di apertura);
 * - elementi del DOM staccati e viewport che il motore non ha più.
 * `configuration` si scandisce come il resto, **tranne i punti**: lì gli array di numeri sono
 * impostazioni fissate all'avvio (colori, soglie), che nessuno studio scrive. Motore e gruppi di
 * strumenti non si attraversano: sono gli stessi oggetti per tutta la vita dell'app; nei viewport
 * vivi e negli elementi collegati non si scende (appartengono allo studio aperto, non allo strumento).
 */
function statoStrumenti(impronte: string[]): string[] {
  const trovati = new Set<string>()
  const engine = getEngine()
  for (const id of [TG_STACK, TG_MPR]) {
    const tg = ToolGroupManager.getToolGroup(id)
    for (const nome of Object.keys(tg?.toolOptions ?? {})) {
      const istanza = tg?.getToolInstance(nome) as unknown as Record<string, unknown> | undefined
      if (!istanza) continue
      const qui = `${id}/${nome}`
      if (istanza.editData) trovati.add(`${qui}.editData`)
      if (istanza.memo) trovati.add(`${qui}.memo`)
      const visti = new Set<unknown>()
      const scendi = (v: unknown, dove: string, livello: number, inConfigurazione: boolean): void => {
        if (typeof v === 'string') {
          if (impronte.some((i) => i && v.includes(i))) trovati.add(`${qui}.${dove} (impronta)`)
          return
        }
        if (v === null || typeof v !== 'object' || visti.has(v)) return
        if (ArrayBuffer.isView(v)) {
          const numeri = v as unknown as ArrayLike<number>
          if (!inConfigurazione && Array.prototype.some.call(numeri, (x: number) => x !== 0)) trovati.add(`${qui}.${dove} (punti, array tipizzato)`)
          return
        }
        if (v instanceof Node) {
          if (!v.isConnected) trovati.add(`${qui}.${dove} (elemento staccato)`)
          return
        }
        const tipo = (v as object).constructor?.name ?? ''
        if (/RenderingEngine|ToolGroup/.test(tipo)) return
        if (/Viewport/.test(tipo)) {
          const vid = (v as { id?: string }).id
          if (!vid || engine.getViewport(vid) !== v) trovati.add(`${qui}.${dove} (viewport smontato)`)
          return
        }
        if (livello > PROFONDITA_MASSIMA || visti.size >= OGGETTI_MASSIMI) {
          trovati.add(SCANSIONE_INCOMPLETA)
          return
        }
        visti.add(v)
        if (Array.isArray(v)) {
          if (!inConfigurazione && v.length >= 2 && v.length <= 4 && v.every((x) => typeof x === 'number') && v.some((x) => x !== 0)) trovati.add(`${qui}.${dove} (punti)`)
          v.forEach((x, n) => scendi(x, `${dove}[${n}]`, livello + 1, inConfigurazione))
          return
        }
        if (v instanceof Map) {
          let n = 0
          for (const [k, x] of v) {
            scendi(k, `${dove}<chiave ${n}>`, livello + 1, inConfigurazione)
            scendi(x, `${dove}<valore ${n}>`, livello + 1, inConfigurazione)
            n++
          }
          return
        }
        if (v instanceof Set) {
          let n = 0
          for (const x of v) scendi(x, `${dove}<${n++}>`, livello + 1, inConfigurazione)
          return
        }
        for (const [k, x] of Object.entries(v as object)) scendi(x, `${dove}.${k}`, livello + 1, inConfigurazione)
      }
      for (const [k, x] of Object.entries(istanza)) scendi(x, k, 1, k === 'configuration')
    }
  }
  return [...trovati]
}

async function controlloStrumenti(dir: string, dir2: string): Promise<Esito> {
  const impronteDi = (uid: string): string[] => {
    const serie = state.seriesByUID.get(uid)
    const chiave = chiaveDi(idsDi(uid)[0])
    return [serie?.frameOfReferenceUID ?? '', uid, chiave].filter((x) => x.length > 0)
  }
  // Da pila: repere di livello accese (lo sono di serie) e uno zoom trascinato.
  const uid = await mostraPrimaSerie(dir)
  const impronte = impronteDi(uid)
  const el = elementoDi('vp-1')
  // Fuori centro: dal centro esatto del riquadro, che con certe altezze della finestra cade sul
  // centro dell'immagine, lo zoom trascinato ha direzione nulla e il passo perde la sua precondizione.
  const [cx, cy] = centroDi(el)
  const { width: w, height: h } = el.getBoundingClientRect()
  setPrimaryTool('zoom')
  await dragFrom(el, cx + w / 4, cy + h / 4, 0, 40)
  setPrimaryTool('scroll')
  const primaPila = statoStrumenti(impronte)
  const chiusuraPila = closeAll()
  const bloccoPila = statoStrumenti(impronte)
  await chiusuraPila
  const dopoPila = statoStrumenti(impronte)

  // Da MPR: il crosshair ha un centro in coordinate del paziente.
  const uid2 = await mostraPrimaSerie(dir2)
  const impronte2 = impronteDi(uid2)
  await enterMpr(uid2)
  const mpr = state.layout === 'mpr' && (await waitVolumeLoaded(volumeIdFor(uid2), 20000))
  await sleep(300)
  const primaMpr = statoStrumenti(impronte2)
  const chiusuraMpr = closeAll()
  const bloccoMpr = statoStrumenti(impronte2)
  await chiusuraMpr
  const dopoMpr = statoStrumenti(impronte2)

  // Uno studio diverso dal primo: le repere devono ripartire da zero, non dalla linea vecchia
  // (che l'istanza riusa aggiornando i soli punti, con il FrameOfReference di allora).
  await mostraPrimaSerie(dir2)
  const reperi = ToolGroupManager.getToolGroup(TG_STACK)?.getToolInstance('ReferenceLines') as unknown as
    | { editData?: { annotation?: { metadata?: { FrameOfReferenceUID?: string } } } }
    | undefined
  const forLetto = reperi?.editData?.annotation?.metadata?.FrameOfReferenceUID
  const forAtteso = state.seriesByUID.get(biggestSeries(0) as string)?.frameOfReferenceUID
  // Mai un UID nel log: solo a chi appartiene.
  const forNuovo = forLetto === undefined ? 'assente' : forLetto === forAtteso ? 'dello studio aperto' : 'di un altro studio'
  await closeAll()
  return chiudi(
    [
      ['prima di «Chiudi» le repere tengono una linea, lo zoom un punto, il crosshair un centro, e l\'MPR è entrata', primaPila.some((x) => x.endsWith('ReferenceLines.editData')) && primaPila.some((x) => x.includes('Zoom.initialMousePosWorld')) && primaPila.some((x) => x.includes('Zoom.dirVec')) && primaMpr.some((x) => x.includes('Crosshairs.toolCenter')) && mpr === true && impronte.length === 3 && impronte2.length === 3, 'pre'],
      ['da pila: nessuno strumento tiene stato dello studio chiuso, già nel blocco sincrono', bloccoPila.length === 0 && dopoPila.length === 0],
      ['da MPR: nessuno strumento tiene stato dello studio chiuso, già nel blocco sincrono', bloccoMpr.length === 0 && dopoMpr.length === 0],
      ['sullo studio successivo le repere portano il suo FrameOfReference', forNuovo === 'dello studio aperto'],
      ['scansione degli strumenti completa (nessun tetto toccato)', ![primaPila, bloccoPila, dopoPila, primaMpr, bloccoMpr, dopoMpr].some((l) => l.includes(SCANSIONE_INCOMPLETA))]
    ],
    { primaPila, bloccoPila, dopoPila, mpr, primaMpr, bloccoMpr, dopoMpr, forNuovo }
  )
}

// CHIUSURA-DATI-PILA-CPU (nessun cambiamento visibile): sul ripiego CPU `setStack` passa dal
// pool e **rigetta** se la lettura fallisce. Una serie in apertura al momento di «Chiudi» riceve
// il 403 della sessione chiusa: non deve arrivare in barra come avviso.

async function controlloPilaCpu(dir: string): Promise<Esito> {
  // CS-AGGANCIO(30): stesso modo di `ROTAZIONE-CPU` per avere un viewport CPU vero
  setUseCPURendering(true, false)
  try {
    setStackLayout('1x1')
    await apri(dir)
    await miniatureFerme()
    const cpu = getShouldUseCPURendering()
    const uid = biggestSeries(0) as string
    const primaImmagine = idsDi(uid)[0]
    await cancello('on')
    let pila: Promise<void> = Promise.resolve()
    // Il percorso vero del trascinamento: `runUi` raccoglie il rigetto e lo scrive in barra.
    runUi(t('azione.aperturaSerie'), () => (pila = showSeriesInViewport('vp-1', uid)))
    const ferma = await finche(() => fermaNelMain(primaImmagine), 5000)
    const messaggi = registraBarra()
    await closeAll()
    const rilasciate = (await cancello('rilascia')) as number
    const esitoPila = await esitoEntro(pila, 5000)
    await sleep(500)
    const visti = messaggi.ferma()
    return chiudi(
      [
        ['ripiego CPU attivo e prima immagine della pila ferma nel main', cpu && ferma && rilasciate >= 1, 'pre'],
        ['la pila della sessione chiusa si conclude senza rigettare', esitoPila === 'risolta'],
        ['in barra solo «Studio chiuso» da «Chiudi» in poi', visti.slice(1).length > 0 && visti.slice(1).every((x) => x === STUDIO_CHIUSO)]
      ],
      { cpu, ferma, rilasciate, esitoPila, messaggi: visti }
    )
  } finally {
    await cancello('rilascia')
    if (state.studies.length > 0) await closeAll().catch(() => undefined)
    setUseCPURendering(false, false)
    setStackLayout('1x1')
  }
}

// ---------------------------------------------------------------------------------------------

// Il banco dei passi è in `banco.ts`. Qui le precondizioni mancate stanno anche fra i `mancati`: l'esito
// guarda solo `mancati` e la riga d'esito non ha il segmento «precondizioni mancate».
type Manopola = keyof typeof provaChiusura
const banco = creaBanco({
  precondizioniFraMancati: true,
  ripulisci: async () => {
    // Stato pulito per il passo successivo, qualunque cosa sia successa.
    cancelloParser?.rilascia()
    cancelloParser = null
    cancelloDecoder?.rilascia()
    cancelloDecoder = null
    senzaFinestra = false
    await cancello('rilascia')
    if (state.studies.length > 0 || state.layout !== '1x1' || state.scans.size > 0) await closeAll().catch(() => undefined)
    cache.purgeCache()
  },
  imposta: (manopola, valore) => {
    provaChiusura[manopola as Manopola] = valore
  },
  chiudiTuttoDopoRosso: true,
  misuraRosso: () => ({ postiMiniature: statoMiniature().attive })
})
const { chiudi, passo } = banco
/** Uso di lavoro: `solo=chiusura-dati/STORICO|GESTO` esegue i soli passi il cui tag corrisponde. */
export const filtraPassi = banco.filtra

const rosso = (nome: string, manopola: Manopola, attesi: string | string[], f: () => Promise<Esito>): Promise<void> =>
  banco.rosso({ tag: `CHIUSURA-DATI-ROSSO-${nome}`, nomeManopola: manopola, attesi: Array.isArray(attesi) ? attesi : [attesi], f })

// Le altre quattro memorie con stato di Cornerstone: non hanno un
// enumeratore, quindi si contano le scritture avvolgendone i metodi dall'inizio dell'autorun.
const scrittureAltriProvider: Record<string, number> = {}
let autoprovaContatori = false

const METODI_ATTESI = 5
let metodiAgganciati = 0

export function installaContatoriAltriProvider(): void {
  const avvolgi = (nome: string, oggetto: unknown, metodi: string[]): void => {
    const o = oggetto as Record<string, (...a: unknown[]) => unknown>
    scrittureAltriProvider[nome] = 0
    for (const m of metodi) {
      const originale = o[m]
      if (typeof originale !== 'function') continue
      const contato = (...a: unknown[]): unknown => {
        scrittureAltriProvider[nome]++
        return originale.apply(o, a)
      }
      o[m] = contato
      // Un metodo assente, o una proprietà che non si lascia sostituire, darebbe «zero scritture» per sempre.
      if (o[m] === contato) metodiAgganciati++
    }
  }
  avvolgi('generic', csUtils.genericMetadataProvider, ['addRaw'])
  avvolgi('imageRetrieve', csUtils.imageRetrieveMetadataProvider, ['add', 'restore'])
  avvolgi('genericViewportDisplaySet', csUtils.genericViewportDisplaySetMetadataProvider, ['add'])
  avvolgi('spatialRegistration', csUtils.spatialRegistrationMetadataProvider, ['add'])
  // Autoprova: un contatore che non si muove quando si scrive direbbe «zero scritture» per sempre.
  // Il provider di registrazione spaziale non ha né `remove` né `clear`: resta fuori dall'autoprova
  // delle scritture, e per lui vale il conteggio dei metodi agganciati (`add` sostituito davvero).
  const generico = csUtils.genericMetadataProvider as unknown as { addRaw(id: string, p: unknown): void; clear(): void }
  const riquadri = csUtils.genericViewportDisplaySetMetadataProvider as unknown as { add(id: string, d: unknown): void; remove(id: string): void }
  const recupero = csUtils.imageRetrieveMetadataProvider as unknown as { add(k: string, p: unknown): void; clear(): void; clone(): Map<unknown, unknown> }
  const vuotoPrima = recupero.clone().size === 0
  generico.addRaw('autorun-prova', { type: 'prova', metadata: 1 })
  generico.clear()
  riquadri.add('autorun-prova', {})
  riquadri.remove('autorun-prova')
  if (vuotoPrima) {
    recupero.add('autorun-prova', {})
    recupero.clear()
  }
  autoprovaContatori =
    metodiAgganciati === METODI_ATTESI &&
    scrittureAltriProvider.generic === 1 &&
    scrittureAltriProvider.genericViewportDisplaySet === 1 &&
    (!vuotoPrima || scrittureAltriProvider.imageRetrieve === 1)
  for (const k of Object.keys(scrittureAltriProvider)) scrittureAltriProvider[k] = 0
}

/** In coda all'autorun: nessuna delle quattro deve aver ricevuto una scrittura in tutto il giro. */
export function passoAltriProvider(): void {
  const totale = Object.values(scrittureAltriProvider).reduce((n, x) => n + x, 0)
  const configurazioni = (csUtils.imageRetrieveMetadataProvider as unknown as { clone(): Map<unknown, unknown> }).clone().size
  console.log(`misura CHIUSURA-DATI-ALTRI-PROVIDER: ${JSON.stringify({ scritture: scrittureAltriProvider, configurazioni, metodiAgganciati, autoprova: autoprovaContatori })}`)
  console.log(
    `CHIUSURA-DATI-ALTRI-PROVIDER: le altre quattro memorie con stato non ricevono scritture in tutto il giro (${esito(autoprovaContatori && totale === 0 && configurazioni === 0)})`
  )
}

export async function scenarioChiusuraDati(ctx: Contesto): Promise<void> {
  const { dir, dir2 } = ctx
  if (!dir2) {
    console.log('CHIUSURA-DATI: saltato (nessuna seconda cartella in DVIEW_AUTORUN)')
    return
  }
  console.log(`misura CHIUSURA-DATI gc=${typeof (globalThis as { gc?: unknown }).gc} gpu=${!getShouldUseCPURendering()}`)

  await passo('CHIUSURA-DATI-CACHE', 'dopo «Chiudi» memorie vuote, un imageId chiuso non si ottiene senza il main, riapertura letta per intero', () => controlloCache(dir))
  await passo('CHIUSURA-DATI-RIENTRO-RISPOSTA', 'risposta 200 consegnata dopo «Chiudi»: niente rientra, promessa rigettata 403', () => controlloRientro(dir, 'risposta'))
  await passo('CHIUSURA-DATI-RIENTRO-PARSER', 'parser concluso dopo «Chiudi»: niente rientra, promessa rigettata 403', () => controlloRientro(dir, 'parser'))
  await passo('CHIUSURA-DATI-RIENTRO-DECODER', 'decoder concluso dopo «Chiudi»: niente rientra, promessa rigettata 403', () => controlloRientro(dir, 'decoder'))
  await passo('CHIUSURA-DATI-BARRA', 'miniature, pila e passata ferme a «Chiudi»: barra su «Studio chiuso», niente rientra', () => controlloBarra(dir))
  await passo('CHIUSURA-DATI-VOLUME-A', '«Chiudi» a volume in creazione: nessun volume resta, barra su «Studio chiuso»', () => controlloVolumeA(dir))
  await passo('CHIUSURA-DATI-VOLUME-B', 'stesso studio riaperto con la creazione vecchia ancora ferma: MPR nuova con la chiave nuova', () => controlloVolumeB(dir2))
  await passo('CHIUSURA-DATI-PILA-CPU', 'ripiego CPU: la pila in apertura a «Chiudi» non rigetta e non scrive avvisi', () => controlloPilaCpu(dir))
  await passo('CHIUSURA-DATI-STORICO', 'misura tracciata, annullata con z, «Chiudi», altro studio, y: non torna', () => controlloStorico(dir, dir2))
  await passo('CHIUSURA-DATI-STRUMENTI', 'dopo «Chiudi», da pila e da MPR, nessuno strumento tiene stato dello studio chiuso', () => controlloStrumenti(dir, dir2))
  await passo('CHIUSURA-DATI-GESTO', 'angolo a metà, «Chiudi»: sullo studio successivo rotella e misure funzionano', () => controlloGesto(dir, dir2))
  await passo('CHIUSURA-DATI-CODA', 'il filtro di «Chiudi» toglie solo le miniature: la richiesta Interaction resta', () => controlloCoda(dir))
  await passo('CHIUSURA-DATI-MEMORIA', `${CICLI} cicli apri/chiudi: memorie vuote e heap stabile`, () => controlloMemoria(dir))
  await passo('CHIUSURA-DATI-MEMORIA-VOI', `misura dell'attore trattenuto su ${CICLI} cicli con la finestra assente`, () => misuraMemoriaVoi(dir2))
}

/**
 * Controlli negativi: un rimedio spento per volta. Vanno **in coda a tutto l'autorun**, dopo il
 * progressivo: a rimedio spento il guasto è vero e può lasciare il segno (posti delle miniature
 * occupati per sempre da letture che non si concludono), e nessun passo d'altri deve trovarlo.
 */
export async function controlliNegativiChiusuraDati(ctx: Contesto): Promise<void> {
  const { dir, dir2 } = ctx
  if (!dir2) return
  await rosso('SVUOTAMENTO', 'senzaSvuotamento', 'memorie vuote dopo «Chiudi»', () => controlloCache(dir))
  await rosso('RIPRISTINO', 'senzaRipristino', 'secondaryTypesByBaseType invariato', () => controlloCache(dir))
  await rosso('ANELLO', 'senzaAnello', 'memorie vuote dopo il rilascio', () => controlloRientro(dir, 'parser'))
  await rosso('ANELLO-BASE', 'senzaAnelloBase', 'memorie vuote dopo le letture di prova', () => controlloCache(dir))
  await rosso('VOLUMI', 'senzaVolumi', 'un solo volume, con la chiave nuova', () => controlloVolumeB(dir2))
  await rosso('VOCE-PENDENTE', 'senzaVocePendente', 'voce pendente tolta nel blocco sincrono di «Chiudi»', () => controlloVolumeA(dir))
  await rosso('PILA-CPU', 'senzaSessionePila', 'la pila della sessione chiusa si conclude senza rigettare', () => controlloPilaCpu(dir))
  await rosso('STORICO', 'senzaStorico', ['storico vuoto dopo «Chiudi»', 'y sullo studio successivo non reinserisce la misura'], () => controlloStorico(dir, dir2))
  await rosso('STRUMENTI', 'senzaStatoStrumenti', ['da pila: nessuno strumento tiene stato dello studio chiuso', 'da MPR: nessuno strumento tiene stato dello studio chiuso', 'sullo studio successivo le repere portano il suo FrameOfReference'], () => controlloStrumenti(dir, dir2))
  await rosso('GESTO', 'senzaAnnullaGesto', ['gesto spento nel blocco sincrono di «Chiudi»', 'nessuno strumento trattiene il gesto del paziente chiuso'], () => controlloGesto(dir, dir2))
  await rosso('SESSIONE-MPR', 'senzaSessioneMpr', 'il primo ingresso non', () => controlloVolumeB(dir2))
  await rosso('FILTRO-CODA', 'filtroTutteLeCategorie', 'la richiesta Interaction viene eseguita', () => controlloCoda(dir))
  await rosso('MEMORIA', 'senzaSvuotamento', ['memorie vuote a ogni ciclo', 'heap stabile dal ciclo 2 in poi'], () => controlloMemoria(dir, 3))
  // Per ultimo: senza la guardia tre posti delle miniature restano occupati per sempre (misurato:
  // l'immagine arriva al disegno a metadati svuotati, `buildMetadata` fallisce dentro il callback
  // di `loadImageToCanvas` e la sua promessa non si conclude), e ogni apertura dopo li aspetta.
  await rosso('GUARDIA-LOADER', 'senzaGuardiaLoader', 'promessa in volo rigettata 403', () => controlloRientro(dir, 'decoder'))
}
