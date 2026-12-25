// Strumentazione dell'MPR per il registro diagnostico. Tre righe, mai una per
// evento: `MPR-AMBIENTE` all'ingresso, `MPR-FOCUS` a ogni transizione di layout (layout.ts) e
// `MPR-GESTO` a fine gesto. Servono a distinguere sul PC di chi usa Lastra un collo di bottiglia di
// **logica** (callback lunghi, molti eventi e scritture del DOM) da uno di **GPU** (callback
// brevi ma fotogrammi lenti), e quindi a decidere se servono ottimizzazioni che dipendono da GPU
// e driver (raster sospeso dei piani nascosti, qualità ridotta durante i gesti…). Vanno nel registro
// accanto all'eseguibile (`window.api.diagMark`, che le scrive col prefisso `UTENTE:`), e quel
// file si spedisce: **nessun campo porta dati del paziente** — niente nomi, identificativi,
// date, UID né descrizioni di serie. Solo numeri, versioni e il nome del renderer WebGL. Nel
// testo non compaiono barre ("/", `\`): la redazione dei percorsi del main ne farebbe segnaposto.
import { Enums, getConfiguration, getRenderingCapabilities, version as versioneCornerstone, cache, type Types } from '@cornerstonejs/core'
import { state } from './state'
import { volumeIdFor } from './mpr'
import { limiteTexture3D } from './scheda'
import { volumeSullaScheda } from './tentativo-mpr'

type Valore = string | number | boolean | null | undefined

/** Contatori di lavoro che altri moduli incrementano; il gesto ne legge la differenza fra inizio e fine. */
export const contatori = {
  /** Esecuzioni di `update()` degli overlay (anche a testo invariato). */
  overlayAggiornamenti: 0,
  /** Scritture vere nel DOM degli overlay (testi cambiati, nodi ricreati). */
  overlayScritture: 0,
  /** Propagazioni dello zoom/pan dal synchronizer ai target. */
  syncPropagazioni: 0,
  /** Eventi di camera che il synchronizer ha riconosciuto inutili (nulla da propagare). */
  syncSaltate: 0
}
/** Durate (ms) di ogni `update()` degli overlay, raccolte dal gesto in corso. */
const durateOverlay: number[] = []
export const registraDurataOverlay = (ms: number): void => {
  if (durateOverlay.length < 5000) durateOverlay.push(ms)
}

const fmt = (v: Valore): string => {
  if (typeof v === 'number') return !Number.isFinite(v) ? '-' : Number.isInteger(v) ? String(v) : v.toFixed(2)
  if (typeof v === 'boolean') return v ? 'sì' : 'no'
  const t = String(v ?? '-')
  return /[\s"]/.test(t) ? `"${t.replace(/"/g, "'")}"` : t
}

/** Scrive una riga `TAG campo=valore …` nel registro, senza mai far fallire il chiamante. */
export function diagMpr(tag: string, campi: Record<string, Valore>): void {
  try {
    const testo = `${tag} ${Object.entries(campi)
      .map(([k, v]) => `${k}=${fmt(v)}`)
      .join(' ')}`
    void window.api?.diagMark(testo)
  } catch {
    // il registro non deve mai disturbare la visualizzazione
  }
}

/** Percentile per rango più vicino; `NaN` su un elenco vuoto. */
export function percentile(valori: readonly number[], p: number): number {
  if (valori.length === 0) return NaN
  const s = [...valori].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]
}

/** `a/s/c`-style compatto per i tre piani, ma senza barre: `assiale 1.00 sagittale 1.00 …`. */
export function zoomDeiPiani(ids: readonly string[], leggi: (id: string) => number | null): string {
  const nomi: Record<string, string> = { 'mpr-axial': 'ass', 'mpr-sagittal': 'sag', 'mpr-coronal': 'cor' }
  return ids
    .map((id) => {
      const z = leggi(id)
      return `${nomi[id] ?? id}:${z === null || !Number.isFinite(z) ? '-' : z.toFixed(2)}`
    })
    .join(',')
}

// ---- MPR-AMBIENTE -----------------------------------------------------------------------------

const BYTE_PER_VOXEL: Partial<Record<string, number>> = {
  Int8Array: 1,
  Uint8Array: 1,
  Uint8ClampedArray: 1,
  Int16Array: 2,
  Uint16Array: 2,
  Float32Array: 4
}

/**
 * Una riga all'ingresso in MPR, **prima** che il volume si carichi: se la scheda cade durante l'invio, il registro ha
 * già che cosa le si stava per mandare. Dimensioni e tipo dei voxel, poi dove gira il rendering. Versioni (dallo user agent e da
 * Cornerstone), renderer WebGL come lo dichiara il driver (contiene il nome della GPU e di ANGLE,
 * e dice se è software: SwiftShader, llvmpipe, Microsoft Basic Render), formati di texture
 * supportati (`getRenderingCapabilities`, già calcolati e in cache), pixel dello schermo e della
 * finestra, DPR. Niente che identifichi una persona; l'identità della macchina non entra (niente
 * nome host, utente, percorsi).
 */
export function registraAmbienteMpr(volume: Types.IImageVolume): void {
  try {
    const ua = navigator.userAgent
    const caps = getRenderingCapabilities()
    const cfg = getConfiguration()
    const [colonne, righe, strati] = volume.dimensions
    const byteVoxel = BYTE_PER_VOXEL[String(volume.dataType)] ?? 0
    diagMpr('MPR-AMBIENTE', {
      volume: `${colonne}x${righe}x${strati}`,
      voxel: volume.dataType,
      volumeMB: Math.round((colonne * righe * strati * byteVoxel) / 1024 ** 2),
      immagini: volume.imageIds.length,
      inMemoria: volume.imageIds.filter((id) => cache.isLoaded(id)).length,
      memoriaImmaginiMB: Math.round(cache.getCacheSize() / 1024 ** 2),
      electron: /Electron\/([\d.]+)/.exec(ua)?.[1],
      chromium: /Chrome\/([\d.]+)/.exec(ua)?.[1],
      cornerstone: versioneCornerstone,
      // Dalla 5.17.0 di Cornerstone `webgl2` non esiste più: `webgl` vuol dire «WebGL2 disponibile»
      // (non c'è più ripiego su WebGL1). La chiave del registro resta `webgl2` per continuità.
      webgl2: caps.webgl,
      renderer: caps.renderer,
      rasterizzatore: caps.softwareRasterizer ? 'software' : 'hardware',
      texturaMax: caps.maxTextureSize,
      limite3D: limiteTexture3D(),
      norm16: caps.norm16,
      norm16Lineare: caps.norm16Linear,
      float: caps.float,
      floatLineare: caps.floatLinear,
      halfFloat: caps.halfFloat,
      halfFloatLineare: caps.halfFloatLinear,
      modalita: cfg.rendering?.renderingEngineMode ?? '-',
      contesti: cfg.rendering?.webGlContextCount ?? '-',
      dpr: window.devicePixelRatio,
      schermo: `${screen.width}x${screen.height}`,
      finestra: `${window.innerWidth}x${window.innerHeight}`
    })
  } catch {
    // niente registro, niente problema
  }
}

// ---- MPR-GESTO --------------------------------------------------------------------------------

/** Un gesto finisce dopo questo silenzio di eventi di camera, VOI e render. */
const SILENZIO_MS = 250
const MAX_RIGHE_GESTO = 400

interface Gesto {
  /** Il contesto si cattura **all'inizio**: un gesto che finisce dopo un'uscita e un rientro in MPR non deve leggere la sessione nuova. */
  sessione: number
  piano: string
  mip: number
  volumeId: string
  tipo: string
  t0: number
  ultimo: number
  camera: number
  voi: number
  render: number
  overlay0: number
  scritture0: number
  sync0: number
  saltate0: number
  frame: number[]
  latenze: number[]
  raf: number
}

let gesto: Gesto | null = null
/** Numero della sessione MPR (un valore per `avviaGestiMpr`): gli eventi di elementi vecchi si ignorano. */
let sessione = 0
let chiusura: ReturnType<typeof setTimeout> | null = null
let righeGesto = 0
/** Tasto del mouse premuto ora (0: nessuno) e istante dell'ultima rotella: dicono che gesto è. */
let tastoPremuto = 0
let ultimaRotella = -Infinity
let ascoltaMouse = false
const inAttesaDiRender = new WeakMap<EventTarget, number>()

function tipoDelGesto(t: number): string {
  if (tastoPremuto === 2) return 'zoom'
  if (tastoPremuto === 4) return 'pan'
  if (tastoPremuto === 1) return `sinistro-${state.activeTool ?? 'nessuno'}`
  if (t - ultimaRotella < 400) return 'rotella'
  return 'altro'
}

function cicloFrame(g: Gesto, ultimo: number): void {
  g.raf = requestAnimationFrame((t) => {
    if (gesto !== g) return
    g.frame.push(t - ultimo)
    cicloFrame(g, t)
  })
}

function inizia(t: number): Gesto {
  durateOverlay.length = 0
  const g: Gesto = {
    sessione,
    piano: state.mprFocusedViewportId ?? 'tre',
    mip: state.mipThicknessMm ?? 0,
    volumeId: volumeIdFor(state.mprSeriesUID ?? ''),
    tipo: tipoDelGesto(t),
    t0: t,
    ultimo: t,
    camera: 0,
    voi: 0,
    render: 0,
    overlay0: contatori.overlayAggiornamenti,
    scritture0: contatori.overlayScritture,
    sync0: contatori.syncPropagazioni,
    saltate0: contatori.syncSaltate,
    frame: [],
    latenze: [],
    raf: 0
  }
  cicloFrame(g, t)
  return g
}

function chiudi(esito?: string): void {
  const g = gesto
  gesto = null
  if (chiusura) clearTimeout(chiusura)
  chiusura = null
  if (!g) return
  cancelAnimationFrame(g.raf)
  const eventi = g.camera + g.voi + g.render
  if (eventi < 2 || righeGesto >= MAX_RIGHE_GESTO) return
  righeGesto++
  diagMpr('MPR-GESTO', {
    tipo: g.tipo,
    piano: g.piano,
    mip: g.mip,
    // completo sulla scheda, non solo letto; lo stato è quello al momento della chiusura (si completa durante il gesto), ma del
    // volume del gesto, non di quello di una sessione successiva
    volumeCompleto: volumeSullaScheda(g.volumeId),
    ...(esito ? { esito } : {}),
    durataMs: g.ultimo - g.t0,
    eventiCamera: g.camera,
    eventiVoi: g.voi,
    render: g.render,
    overlayAggiornamenti: contatori.overlayAggiornamenti - g.overlay0,
    overlayScritture: contatori.overlayScritture - g.scritture0,
    syncPropagazioni: contatori.syncPropagazioni - g.sync0,
    syncSaltate: contatori.syncSaltate - g.saltate0,
    overlayMsP50: percentile(durateOverlay, 0.5),
    overlayMsP95: percentile(durateOverlay, 0.95),
    latenzaMsP50: percentile(g.latenze, 0.5),
    latenzaMsP95: percentile(g.latenze, 0.95),
    fotogrammaMsP50: percentile(g.frame, 0.5),
    fotogrammaMsP95: percentile(g.frame, 0.95)
  })
}

function evento(tipo: 'camera' | 'voi' | 'render', el: EventTarget, daSessione: number): void {
  if (daSessione !== sessione) return
  const t = performance.now()
  if (!gesto) gesto = inizia(t)
  gesto.ultimo = t
  if (tipo === 'camera') gesto.camera++
  else if (tipo === 'voi') gesto.voi++
  else gesto.render++
  // latenza: dal primo evento di camera o VOI senza un render in mezzo al render che lo segue
  if (tipo === 'render') {
    const t0 = inAttesaDiRender.get(el)
    if (t0 !== undefined) {
      gesto.latenze.push(t - t0)
      inAttesaDiRender.delete(el)
    }
  } else if (!inAttesaDiRender.has(el)) {
    inAttesaDiRender.set(el, t)
  }
  if (chiusura) clearTimeout(chiusura)
  chiusura = setTimeout(() => chiudi(), SILENZIO_MS)
}

/**
 * Chiude il gesto in corso scrivendolo con `esito=interrotto` (se ha almeno 2 eventi): l'uscita
 * dall'MPR (`prepareMprExit`) non deve lasciarlo aperto fino al timer, quando un rientro rapido
 * mescolerebbe eventi e contesto di due sessioni.
 */
export function interrompiGestoMpr(): void {
  sessione++
  chiudi('interrotto')
}

/**
 * Aggancia il conteggio dei gesti agli elementi dei viewport MPR appena montati. Gli elementi
 * muoiono con il layout e con loro gli ascoltatori: niente da togliere. Il mouse si osserva sul
 * `document` una volta sola, per sapere quale tasto è premuto quando un gesto comincia.
 */
export function avviaGestiMpr(elementi: readonly HTMLElement[]): void {
  if (!ascoltaMouse) {
    ascoltaMouse = true
    document.addEventListener('mousedown', (e) => (tastoPremuto = e.buttons), true)
    document.addEventListener('mouseup', () => (tastoPremuto = 0), true)
    document.addEventListener('wheel', () => (ultimaRotella = performance.now()), { capture: true, passive: true })
  }
  // un rientro in MPR senza uscita passata da `prepareMprExit` non ha un gesto precedente da leggere
  if (gesto) chiudi('interrotto')
  const mia = ++sessione
  for (const el of elementi) {
    el.addEventListener(Enums.Events.CAMERA_MODIFIED, () => evento('camera', el, mia))
    el.addEventListener(Enums.Events.VOI_MODIFIED, () => evento('voi', el, mia))
    el.addEventListener(Enums.Events.IMAGE_RENDERED, () => evento('render', el, mia))
  }
}
