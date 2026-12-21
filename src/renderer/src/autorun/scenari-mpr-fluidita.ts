// Scenari MPR del piano singolo e della fluidità (dalla 1.1.8):
// il difetto segnalato dall'utente — «se cambio ingrandimento a piano unico e torno ai tre piani
// gli altri si mostrano più piccoli, oppure il piano ingrandito tarda a tornare» — come sequenza
// vera (ingresso → zoom col destro → pan col centrale → ritorno) per ognuno dei tre piani, con e
// senza un fotogramma già in coda; venti andate e ritorni con scorrimento e MIP in mezzo; il
// conteggio degli aggiornamenti degli overlay e delle propagazioni a vuoto dello zoom/pan.
// Nessuno stato proprio, nessun effetto all'importazione.
//
// Il formato delle righe segue quello dell'autorun: la riga con il tag in maiuscolo porta solo
// esiti (è quella che il verificatore esterno confronta, e deve essere identica da un giro
// all'altro), i numeri stanno nella riga `numeri <TAG> …` accanto, che il verificatore non
// confronta.
import { utilities as csUtils, type Types } from '@cornerstonejs/core'
import { CrosshairsTool, SynchronizerManager, ToolGroupManager } from '@cornerstonejs/tools'
import { getEngine } from '../viewer/engine'
import { MPR_IDS, ridimensionaMpr, ultimaTransizioneMpr } from '../viewer/layout'
import { resetMpr, setMipSlab, toggleMprFocus } from '../viewer/mpr'
import { applyPreset } from '../viewer/presets'
import { provaOverlay } from '../ui/overlays'
import { setPrimaryTool, TG_MPR } from '../viewer/tools'
import { state } from '../viewer/state'
import { fotogrammaInCoda } from '../viewer/cs-compat'
import { sleep, esito, doppioClic, dragTasto, fotogramma, vettoriVicini, celleVisibili, forzaFotogrammaInCoda } from './util'

const NOMI: Record<string, string> = {
  'mpr-axial': 'assiale',
  'mpr-sagittal': 'sagittale',
  'mpr-coronal': 'coronale'
}

const vpDi = (id: string): Types.IVolumeViewport => getEngine().getViewport(id) as Types.IVolumeViewport

/** Uno scorrimento di `delta` slice come lo fa la rotella (`utilities.scroll`: evento di camera). */
const scorri = (id: string, delta: number): void => csUtils.scroll(vpDi(id) as unknown as Types.IViewport, { delta })

/** Lo stato di un piano che una transizione di layout non deve spostare, più la sua scala. */
interface Foto {
  zoom: number
  scala: number
  focal: number[]
  normale: number[]
  viewUp: number[]
  /** Centro del crosshair, a partire dal centro della cella, in metà altezze di cella. */
  centro: [number, number]
  /** Pan in pixel CSS rispetto al fit (`getPan()`): il synchronizer lo copia da un piano agli altri. */
  pan: [number, number]
  canvasOk: boolean
}

function centroCrosshair(): Types.Point3 {
  const tool = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance(CrosshairsTool.toolName) as
    | CrosshairsTool
    | undefined
  return [...(tool?.toolCenter ?? [0, 0, 0])] as Types.Point3
}

function foto(id: string): Foto {
  const vp = vpDi(id)
  const cam = vp.getCamera()
  const el = vp.element
  const dpr = window.devicePixelRatio || 1
  const c = vp.worldToCanvas(centroCrosshair())
  const meta = el.clientHeight / 2
  return {
    zoom: vp.getZoom(),
    scala: cam.parallelScale ?? NaN,
    focal: [...(cam.focalPoint ?? [NaN, NaN, NaN])],
    normale: [...(cam.viewPlaneNormal ?? [NaN, NaN, NaN])],
    viewUp: [...(cam.viewUp ?? [NaN, NaN, NaN])],
    centro: [(c[0] - el.clientWidth / 2) / meta, (c[1] - el.clientHeight / 2) / meta],
    pan: [vp.getPan()[0], vp.getPan()[1]],
    canvasOk:
      Math.abs(vp.canvas.width / dpr - el.clientWidth) <= 1 && Math.abs(vp.canvas.height / dpr - el.clientHeight) <= 1
  }
}

const fotoTre = (): Map<string, Foto> => new Map(MPR_IDS.map((id) => [id, foto(id)]))
const rel = (a: number, b: number): number => Math.abs(a / b - 1)
const f2 = (v: number): string => v.toFixed(2)
const f3 = (v: number): string => v.toFixed(3)

/**
 * Una transizione ha conservato la vista? Zoom relativo (non la scala assoluta), punto al centro
 * della vista e orientamento invariati, e il centro del crosshair dove deve stare: stessa
 * posizione anatomica rispetto al centro della vista, riscalata col rapporto delle scale
 * (`ox' = ox · scala / scala'`, in metà altezze di cella: vale anche se la cella cambia forma).
 */
function conservata(prima: Foto, dopo: Foto): { zoom: boolean; vista: boolean; centro: boolean } {
  const distanza = Math.hypot(...prima.focal.map((v, i) => v - dopo.focal[i]))
  const k = prima.scala / dopo.scala
  return {
    zoom: rel(dopo.zoom, prima.zoom) <= 0.01,
    vista:
      distanza <= 0.05 && vettoriVicini(prima.normale, dopo.normale) && vettoriVicini(prima.viewUp, dopo.viewUp),
    centro: Math.abs(dopo.centro[0] - prima.centro[0] * k) <= 0.02 && Math.abs(dopo.centro[1] - prima.centro[1] * k) <= 0.02
  }
}

/**
 * Punto del riquadro lontano almeno 40 px dalle due linee del crosshair (che passano dal centro
 * proiettato): un mousedown a meno di 6 px da una linea la afferrerebbe invece di fare il gesto.
 */
function puntoLibero(id: string): [number, number] {
  const vp = vpDi(id)
  const r = vp.element.getBoundingClientRect()
  const c = vp.worldToCanvas(centroCrosshair())
  for (const fx of [0.25, 0.75, 0.5, 0.1, 0.9]) {
    for (const fy of [0.25, 0.75, 0.5, 0.1, 0.9]) {
      const x = r.width * fx
      const y = r.height * fy
      if (Math.abs(x - c[0]) > 40 && Math.abs(y - c[1]) > 40) return [Math.round(r.left + x), Math.round(r.top + y)]
    }
  }
  return [Math.round(r.left + r.width / 4), Math.round(r.top + r.height / 4)]
}

async function doppioClicSu(id: string): Promise<void> {
  const [x, y] = puntoLibero(id)
  doppioClic(vpDi(id).element, x, y)
}

/** Un piano da solo, o di nuovo i tre: il gesto vero, il doppio clic sul riquadro. */
async function alterna(id: string, attesaMs = 750): Promise<void> {
  await doppioClicSu(id)
  await sleep(attesaMs)
}

/**
 * Riporta i tre piani al fit e a piano sottile, con l'MPR a tre piani e il crosshair al centro:
 * il punto di partenza di ogni variante. `resetMpr` riporta anche il crosshair al centro del
 * volume, quindi il «centro del crosshair» di ogni variante parte da lì.
 */
async function normalizza(): Promise<void> {
  resetMpr()
  await sleep(450)
}

const distanza = (a: number[], b: number[]): number => Math.hypot(...a.map((v, i) => v - b[i]))

/**
 * Il pan col centrale ha fatto davvero qualcosa? Tre cose distinte, perché ognuna può rompersi da
 * sola e il vecchio criterio (solo la crescita dello zoom) le lasciava passare tutte: (1) il punto
 * al centro del piano in primo piano si è spostato di almeno 1 mm; (2) lo stesso è successo agli
 * altri due piani, cioè il synchronizer ha propagato; (3) il pan in pixel dei target coincide con
 * quello della sorgente entro 1.5 px (la soglia della libreria è 1 px).
 */
function valutaPan(id: string, prima: Map<string, Foto>, dopo: Map<string, Foto>): { spostato: boolean; propagato: boolean; allineato: boolean } {
  const altri = MPR_IDS.filter((x) => x !== id)
  const sorgente = dopo.get(id) as Foto
  return {
    spostato: distanza((prima.get(id) as Foto).focal, sorgente.focal) >= 1,
    propagato: altri.every((x) => distanza((prima.get(x) as Foto).focal, (dopo.get(x) as Foto).focal) >= 0.5),
    allineato: altri.every(
      (x) => Math.abs((dopo.get(x) as Foto).pan[0] - sorgente.pan[0]) < 1.5 && Math.abs((dopo.get(x) as Foto).pan[1] - sorgente.pan[1]) < 1.5
    )
  }
}

interface EsitoVariante {
  ok: boolean
  riga: string
  numeri: string
  ramoInCoda: boolean
}

/**
 * Una variante del difetto dell'utente su un piano: (0) impara il fit della cella piccola e di
 * quella grande con un reset in ciascuna; (1) ingresso a piano singolo dal fit; (2) zoom col
 * destro; (3) pan col centrale; (4) ritorno ai tre piani. Con `pendente` il doppio clic di
 * ingresso arriva con un fotogramma già in coda (`renderViewports` subito prima), cioè nel ramo di
 * `_resizeVTKViewports` che esce dopo aver scritto le misure senza rifare il fit.
 */
async function variante(id: string, pendente: boolean): Promise<EsitoVariante> {
  const engine = getEngine()
  // (0) riferimenti: la scala del fit nella cella piccola e in quella grande (zoom relativo 1)
  await normalizza()
  const fitPiccola = foto(id).scala
  await alterna(id)
  await normalizza()
  const fitGrande = foto(id).scala
  await alterna(id)
  await normalizza()

  // (1) ingresso dal fit
  const pre = fotoTre()
  let ramoInCoda = false
  if (pendente) {
    engine.renderViewports([...MPR_IDS])
    ramoInCoda = fotogrammaInCoda(engine) === true
  }
  await alterna(id)
  const post1 = fotoTre()
  const ing = conservata(pre.get(id) as Foto, post1.get(id) as Foto)
  const adattato = rel(post1.get(id)?.scala ?? NaN, fitGrande) <= 0.005
  const altriFermi = MPR_IDS.filter((x) => x !== id).every((x) => {
    const c = conservata(pre.get(x) as Foto, post1.get(x) as Foto)
    return c.zoom && c.vista
  })
  const ingressoOk = ing.zoom && ing.vista && ing.centro && adattato && altriFermi

  // (2) zoom col destro, da un punto lontano dalle linee; (3) pan col centrale
  const el = vpDi(id).element
  const [x0, y0] = puntoLibero(id)
  await dragTasto(el, 2, x0, y0, 0, Math.round(el.clientHeight * 0.12))
  await sleep(300)
  const dopoZoom = fotoTre()
  const crescita = (dopoZoom.get(id)?.zoom ?? NaN) / (post1.get(id)?.zoom ?? NaN)
  const [x1, y1] = puntoLibero(id)
  await dragTasto(el, 4, x1, y1, 60, 40)
  await sleep(300)
  const pre2 = fotoTre()
  const pan = valutaPan(id, dopoZoom, pre2)
  const gestiOk = crescita > 1.3 && pan.spostato && pan.propagato && pan.allineato

  // (4) ritorno
  await alterna(id)
  const post2 = fotoTre()
  const zoomRitorno = MPR_IDS.map((x) => post2.get(x)?.zoom ?? NaN)
  const uguali = Math.max(...zoomRitorno) / Math.min(...zoomRitorno) <= 1.01
  const conserv = MPR_IDS.map((x) => conservata(pre2.get(x) as Foto, post2.get(x) as Foto))
  const ritornoOk =
    uguali && conserv.every((c) => c.zoom && c.vista && c.centro) && MPR_IDS.every((x) => post2.get(x)?.canvasOk === true)

  await normalizza()
  const ok = ingressoOk && gestiOk && ritornoOk && (!pendente || ramoInCoda)
  const riga =
    `${NOMI[id]}${pendente ? ` con fotogramma in coda ${ramoInCoda ? 'raggiunto' : 'NON raggiunto'}` : ''}: ` +
    `ingresso zoom conservato ${esito(ing.zoom)}, piano adattato alla cella ${esito(adattato)}, ` +
    `vista e crosshair ${esito(ing.vista && ing.centro)}, altri piani fermi ${esito(altriFermi)}; ` +
    `destro e pan: zoom cresciuto ${esito(crescita > 1.3)}, pan spostato ${esito(pan.spostato)}, propagato ${esito(pan.propagato)}, allineato ${esito(pan.allineato)}; ritorno tre zoom uguali ${esito(uguali)}, zoom conservato ` +
    `${esito(conserv.every((c) => c.zoom))}, vista e crosshair ${esito(conserv.every((c) => c.vista && c.centro))}, ` +
    `canvas ${esito(MPR_IDS.every((x) => post2.get(x)?.canvasOk === true))} (${esito(ok)})`
  const zs = (m: Map<string, Foto>): string => MPR_IDS.map((x) => f3(m.get(x)?.zoom ?? NaN)).join('/')
  const numeri =
    `fit piccola ${f3(fitPiccola)}, fit grande ${f3(fitGrande)}; ingresso: scala ${f3(post1.get(id)?.scala ?? NaN)} ` +
    `(atteso ${f3(fitGrande)}), zoom ${f3(pre.get(id)?.zoom ?? NaN)} → ${f3(post1.get(id)?.zoom ?? NaN)}; ` +
    `dopo il destro zoom ${zs(dopoZoom)} (×${f2(crescita)} sul piano), dopo il pan ${zs(pre2)} (pan sorgente ${pre2.get(id)?.pan.map(f2).join(',')} px, target ${MPR_IDS.filter((x) => x !== id).map((x) => pre2.get(x)?.pan.map(f2).join(',')).join(' e ')} px); ` +
    `ritorno zoom ${zs(post2)} (assiale/sagittale/coronale)`
  return { ok, riga, numeri, ramoInCoda }
}

/**
 * PIANO-SINGOLO-ZOOM e PIANO-SINGOLO-PENDENTE: il difetto dell'utente per
 * ognuno dei tre piani, senza e con un fotogramma già in coda. Va con l'MPR aperta, a tre piani,
 * dopo il piano singolo. Lo strumento del sinistro passa a «scorri» per la durata dei doppi clic
 * (come in PIANO-SINGOLO-D): con una misura sul sinistro il primo clic comincerebbe un'annotazione.
 * Lascia i tre piani visibili, al fit, a piano sottile.
 */
export async function passoPianoSingoloZoom(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  try {
    for (const pendente of [false, true]) {
      const tag = pendente ? 'PIANO-SINGOLO-PENDENTE' : 'PIANO-SINGOLO-ZOOM'
      const esiti: EsitoVariante[] = []
      for (const id of MPR_IDS) {
        let r: EsitoVariante
        try {
          r = await variante(id, pendente)
        } catch (err) {
          r = { ok: false, riga: `${NOMI[id]}: errore ${String(err)} (FALLITO)`, numeri: '', ramoInCoda: false }
          await normalizza()
        }
        esiti.push(r)
        console.log(`${tag}: ${r.riga}`)
        console.log(`numeri ${tag} ${NOMI[id]}: ${r.numeri}`)
      }
      console.log(`${tag}: tre piani ${esito(esiti.every((e) => e.ok))}`)
    }
  } finally {
    if (strumento) setPrimaryTool(strumento)
  }
}

/**
 * PIANO-SINGOLO-CICLI: venti andate e ritorni, a rotazione sui tre piani, con uno scorrimento nel
 * piano in primo piano e il MIP 20 mm acceso e spento in mezzo. Zoom 1,5 di partenza (sui tre
 * piani, via synchronizer): nessuna deriva di zoom, normale, viewUp né punto al centro. Non è un
 * passo che il codice della 1.1.7 fallisca (senza un gesto di zoom nel mezzo la camera assoluta
 * torna da sola): protegge dalla deriva cumulativa del ripristino della 1.1.8.
 */
export async function passoPianoSingoloCicli(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  try {
    await normalizza()
    vpDi('mpr-axial').setZoom(1.5)
    vpDi('mpr-axial').render()
    await sleep(500)
    const inizio = fotoTre()
    for (let i = 0; i < 20; i++) {
      const id = MPR_IDS[i % MPR_IDS.length]
      setMipSlab(i % 2 === 0 ? 20 : null)
      await doppioClicSu(id)
      await sleep(250)
      // lo scorrimento si compensa prima del ritorno: il punto al centro della vista deve
      // tornare dov'era, e un residuo di slice lo farebbe credere una deriva
      scorri(id, 2)
      await sleep(100)
      scorri(id, -2)
      await sleep(100)
      await doppioClicSu(id)
      await sleep(250)
    }
    setMipSlab(null)
    await sleep(500)
    const fine = fotoTre()
    const conserv = MPR_IDS.map((x) => conservata(inizio.get(x) as Foto, fine.get(x) as Foto))
    const zoomFine = MPR_IDS.map((x) => fine.get(x)?.zoom ?? NaN)
    const uguali = Math.max(...zoomFine) / Math.min(...zoomFine) <= 1.01
    const layoutOk = state.mprFocusedViewportId === null && document.querySelectorAll('#viewports .cell-offscreen').length === 0
    const ok = uguali && conserv.every((c) => c.zoom && c.vista) && layoutOk
    console.log(
      `PIANO-SINGOLO-CICLI: 20 andate e ritorni con scorrimento e MIP 20 mm in mezzo: tre zoom uguali ${esito(uguali)}, ` +
        `zoom di partenza conservato ${esito(conserv.every((c) => c.zoom))}, normale, viewUp e centro della vista ` +
        `invariati ${esito(conserv.every((c) => c.vista))}, tre piani visibili e nessuna cella residua ${esito(layoutOk)} (${esito(ok)})`
    )
    console.log(
      `numeri PIANO-SINGOLO-CICLI: zoom prima ${MPR_IDS.map((x) => f3(inizio.get(x)?.zoom ?? NaN)).join('/')}, ` +
        `dopo ${zoomFine.map(f3).join('/')}; spostamento del punto al centro della vista ` +
        `${MPR_IDS.map((x) => f3(Math.hypot(...(inizio.get(x) as Foto).focal.map((v, i) => v - (fine.get(x) as Foto).focal[i])))).join('/')} mm`
    )
    await normalizza()
  } finally {
    if (strumento) setPrimaryTool(strumento)
  }
}

/**
 * PIANO-SINGOLO-OBLIQUO: un piano reso obliquo (normale inclinata di 15°, come dopo una rotazione
 * dal crosshair) deve conservare normale, viewUp, punto al centro e zoom relativo in un'andata e
 * ritorno. Il reset da resize (`resetCameraForResize`) rifà il fit sull'orientamento di partenza
 * del piano (`resetOrientation`) e il motore poi rimette la camera di prima: la prova dice se
 * l'inclinazione sopravvive davvero, perché la foto di `layout.ts` la riscrive solo se la trova
 * spostata. Lascia i tre piani visibili e al fit (`resetMpr`).
 */
export async function passoPianoSingoloObliquo(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  try {
    await normalizza()
    const id = 'mpr-axial'
    const vp = vpDi(id)
    const cam = vp.getCamera()
    const n = copiaV(cam.viewPlaneNormal)
    const u = copiaV(cam.viewUp)
    const a = vettoriale(u, n)
    const t = (15 * Math.PI) / 180
    const ruota = (v: number[]): number[] => {
      const av = vettoriale(a, v)
      const ad = a.reduce((acc, x, i) => acc + x * v[i], 0)
      return v.map((x, i) => x * Math.cos(t) + av[i] * Math.sin(t) + a[i] * ad * (1 - Math.cos(t)))
    }
    const n2 = ruota(n)
    const u2 = ruota(u)
    const f = copiaV(cam.focalPoint)
    const d = Math.hypot(...copiaV(cam.position).map((x, i) => x - f[i]))
    vp.setCamera({
      viewPlaneNormal: n2 as Types.Point3,
      viewUp: u2 as Types.Point3,
      position: f.map((x, i) => x + d * n2[i]) as Types.Point3
    })
    vp.render()
    await sleep(500)
    const pre = foto(id)
    const inclinato = !vettoriVicini(pre.normale, n)
    await alterna(id)
    const dentro = foto(id)
    await alterna(id)
    const dopo = foto(id)
    const c1 = conservata(pre, dentro)
    const c2 = conservata(pre, dopo)
    const strettamente = vettoriVicini(pre.focal, dopo.focal) && rel(dopo.scala, pre.scala) <= 1e-6
    const ok = inclinato && c1.zoom && c1.vista && c2.zoom && c2.vista && strettamente && dopo.canvasOk
    console.log(
      `PIANO-SINGOLO-OBLIQUO: assiale con la normale inclinata di 15° (inclinazione applicata ${esito(inclinato)}): ` +
        `a piano singolo normale, viewUp, punto al centro e zoom invariati ${esito(c1.zoom && c1.vista)}, ` +
        `al ritorno ${esito(c2.zoom && c2.vista)} e camera di prima ${esito(strettamente)}, canvas ${esito(dopo.canvasOk)} (${esito(ok)})`
    )
    console.log(
      `numeri PIANO-SINGOLO-OBLIQUO: normale prima [${pre.normale.map(f3).join(', ')}], a piano singolo [${dentro.normale.map(f3).join(', ')}], ` +
        `al ritorno [${dopo.normale.map(f3).join(', ')}]; zoom ${f3(pre.zoom)} → ${f3(dentro.zoom)} → ${f3(dopo.zoom)}; scala ${f3(pre.scala)} → ${f3(dentro.scala)} → ${f3(dopo.scala)}`
    )
    await normalizza()
  } finally {
    if (strumento) setPrimaryTool(strumento)
  }
}

const copiaV = (v: ArrayLike<number> | undefined): number[] => [v?.[0] ?? NaN, v?.[1] ?? NaN, v?.[2] ?? NaN]
const vettoriale = (a: number[], b: number[]): number[] => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
]

// ---- Richieste concorrenti, motore bloccato, oracolo del pan -------------------------------------

const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''

/**
 * PIANO-SINGOLO-INTERLEAVING: un doppio clic chiede il piano singolo (o il ritorno ai
 * tre) con un fotogramma già in coda, e **prima del fotogramma** arriva una richiesta di
 * ridimensionamento (`ridimensionaMpr`, la stessa che fa partire il ResizeObserver). Il layout
 * voluto — flag, barra, celle visibili — non deve perdersi: il ridimensionamento non ha il potere
 * di cancellare un focus pendente. Prima della correzione la richiesta di resize rendeva obsoleta quella
 * di focus (stesso token) e applicava il solo resize: flag e barra dicevano «piano singolo», le
 * celle restavano tre.
 */
export async function passoInterleaving(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  try {
    const engine = getEngine()
    await normalizza()
    // (a) piano singolo, poi resize prima del fotogramma
    engine.renderViewports([...MPR_IDS])
    const codaA = fotogrammaInCoda(engine) === true
    const [xa, ya] = puntoLibero('mpr-sagittal')
    doppioClic(vpDi('mpr-sagittal').element, xa, ya)
    ridimensionaMpr()
    await sleep(900)
    const visibiliA = celleVisibili()
    const flagA = state.mprFocusedViewportId
    const fotoA = foto('mpr-sagittal')
    const barraA = barra()
    const aOk =
      codaA &&
      visibiliA.length === 1 &&
      visibiliA[0] === 'mpr-sagittal' &&
      flagA === 'mpr-sagittal' &&
      barraA.includes('Piano sagittale in primo piano') &&
      fotoA.canvasOk &&
      Math.abs(fotoA.zoom - 1) <= 0.01
    // (b) ritorno ai tre piani, poi resize prima del fotogramma. Il caso parte da un piano singolo
    // **vero** (flag e celle d'accordo), qualunque cosa abbia lasciato (a): senza, un (a) rosso
    // renderebbe (b) verde per costruzione.
    if (state.mprFocusedViewportId !== null) toggleMprFocus('mpr-sagittal')
    await sleep(600)
    await alterna('mpr-sagittal')
    const partenzaB = celleVisibili()
    engine.renderViewports([...MPR_IDS])
    const codaB = fotogrammaInCoda(engine) === true
    const [xb, yb] = puntoLibero('mpr-sagittal')
    doppioClic(vpDi('mpr-sagittal').element, xb, yb)
    ridimensionaMpr()
    await sleep(900)
    const visibiliB = celleVisibili()
    const tre = fotoTre()
    const barraB = barra()
    const bOk =
      partenzaB.length === 1 &&
      codaB &&
      visibiliB.length === 3 &&
      state.mprFocusedViewportId === null &&
      barraB === 'Tre piani' &&
      MPR_IDS.every((id) => tre.get(id)?.canvasOk === true && Math.abs((tre.get(id)?.zoom ?? NaN) - 1) <= 0.01)
    console.log(
      `PIANO-SINGOLO-INTERLEAVING: piano singolo con resize prima del fotogramma (fotogramma in coda ${codaA ? 'sì' : 'NO'}): ` +
        `celle visibili ${esito(visibiliA.length === 1 && visibiliA[0] === 'mpr-sagittal')}, flag ${esito(flagA === 'mpr-sagittal')}, ` +
        `barra ${esito(barraA.includes('Piano sagittale in primo piano'))}, canvas e zoom ${esito(fotoA.canvasOk && Math.abs(fotoA.zoom - 1) <= 0.01)} (${esito(aOk)}); ` +
        `ritorno ai tre piani con resize prima del fotogramma (fotogramma in coda ${codaB ? 'sì' : 'NO'}): celle visibili ${esito(visibiliB.length === 3)}, ` +
        `flag ${esito(state.mprFocusedViewportId === null)}, barra ${esito(barraB === 'Tre piani')}, canvas e zoom ${esito(MPR_IDS.every((id) => tre.get(id)?.canvasOk === true && Math.abs((tre.get(id)?.zoom ?? NaN) - 1) <= 0.01))} (${esito(bOk)}) (${esito(aOk && bOk)})`
    )
    console.log(
      `numeri PIANO-SINGOLO-INTERLEAVING: dopo (a) visibili [${visibiliA.join(',')}] flag ${flagA} barra "${barraA}" zoom ${f3(fotoA.zoom)}; dopo (b) visibili [${visibiliB.join(',')}] barra "${barraB}"`
    )
  } finally {
    if (strumento) setPrimaryTool(strumento)
    await normalizza()
  }
}

/**
 * PIANO-SINGOLO-MOTORE-BLOCCATO: il motore ha un fotogramma bloccato in coda (finestra
 * occlusa: RAF sospeso, `_animationFrameSet` che non torna falso). La richiesta resta **pendente
 * senza toccare il DOM** per quanto dura il blocco, e quando i fotogrammi riprendono si applica con
 * il fit rifatto. Prima della correzione, dopo 50 attese il layout si applicava lo stesso, senza fit: il
 * canvas si sistemava al fotogramma dopo e il riferimento dello zoom restava quello della cella piccola.
 */
export async function passoMotoreBloccato(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  try {
    // riferimento: la scala del fit della cella grande (zoom relativo 1)
    await normalizza()
    await alterna('mpr-sagittal')
    await normalizza()
    const fitGrande = foto('mpr-sagittal').scala
    await alterna('mpr-sagittal')
    await normalizza()

    const [x, y] = puntoLibero('mpr-sagittal')
    forzaFotogrammaInCoda(true)
    doppioClic(vpDi('mpr-sagittal').element, x, y)
    await sleep(2500)
    const visibiliDurante = celleVisibili()
    const flagDurante = state.mprFocusedViewportId
    forzaFotogrammaInCoda(false)
    getEngine().renderViewports([...MPR_IDS])
    await sleep(1500)
    const visibiliDopo = celleVisibili()
    const dopo = foto('mpr-sagittal')
    const dom = visibiliDurante.length === 3 && flagDurante === 'mpr-sagittal'
    const fit = rel(dopo.scala, fitGrande) <= 0.005 && Math.abs(dopo.zoom - 1) <= 0.01
    const applicato = visibiliDopo.length === 1 && visibiliDopo[0] === 'mpr-sagittal' && dopo.canvasOk
    const ok = dom && fit && applicato
    console.log(
      `PIANO-SINGOLO-MOTORE-BLOCCATO: durante il blocco (2.5 s, oltre le 50 attese) il DOM non è toccato e la richiesta resta ${esito(dom)}, ` +
        `alla ripresa il layout si applica ${esito(applicato)} con il fit rifatto sulla cella grande ${esito(fit)} (${esito(ok)})`
    )
    console.log(
      `numeri PIANO-SINGOLO-MOTORE-BLOCCATO: durante il blocco visibili [${visibiliDurante.join(',')}] flag ${flagDurante}; ` +
        `dopo la ripresa visibili [${visibiliDopo.join(',')}], scala ${f3(dopo.scala)} (fit grande ${f3(fitGrande)}), zoom ${f3(dopo.zoom)}, canvas ${esito(dopo.canvasOk)}`
    )
  } finally {
    forzaFotogrammaInCoda(false)
    if (strumento) setPrimaryTool(strumento)
    await sleep(300)
    await normalizza()
    if (state.mprFocusedViewportId !== null) await alterna(state.mprFocusedViewportId)
    await normalizza()
  }
}

/**
 * PIANO-SINGOLO-CAMPO-ASSENTE (comportamento con `null`): se un aggiornamento della
 * libreria toglie `_animationFrameSet`, `fotogrammaInCoda` restituisce `null` e Lastra non può
 * sapere se il ramo che salta il fit verrebbe preso. Comportamento prudente dichiarato: un
 * fotogramma di attesa, poi il layout si applica **senza garanzia** (`garantito=no`,
 * `motivo=campo-assente` nel registro) e **senza riscrivere lo zoom**, come la 1.1.7. Il campo
 * sparito si simula con `undefined`. Non è un passo che la logica precedente potesse fallire (non esponeva
 * l'esito: lì `null` diventava una garanzia, vedi la prova in memoria `npm run test:coda --vecchia`).
 */
export async function passoCampoAssente(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  try {
    await normalizza()
    const [x, y] = puntoLibero('mpr-sagittal')
    forzaFotogrammaInCoda(undefined)
    doppioClic(vpDi('mpr-sagittal').element, x, y)
    await sleep(900)
    const u = ultimaTransizioneMpr()
    const visibili = celleVisibili()
    const f = foto('mpr-sagittal')
    const ok =
      visibili.length === 1 &&
      visibili[0] === 'mpr-sagittal' &&
      f.canvasOk &&
      u?.garantito === false &&
      u?.motivo === 'campo-assente' &&
      u?.tipo === 'focus'
    console.log(
      `PIANO-SINGOLO-CAMPO-ASSENTE: con il campo del motore sparito il layout si applica lo stesso ${esito(visibili.length === 1 && visibili[0] === 'mpr-sagittal' && f.canvasOk)}, ` +
        `dichiarato non garantito per campo assente ${esito(u?.garantito === false && u?.motivo === 'campo-assente')} (${esito(ok)})`
    )
    console.log(
      `numeri PIANO-SINGOLO-CAMPO-ASSENTE: zoom relativo ${f3(f.zoom)} (non riscritto: nessuna garanzia sul riferimento), scala ${f3(f.scala)}, ` +
        `esito ${JSON.stringify(u)}`
    )
  } finally {
    forzaFotogrammaInCoda(false)
    if (strumento) setPrimaryTool(strumento)
    await sleep(300)
    if (state.mprFocusedViewportId !== null) await alterna(state.mprFocusedViewportId)
    await normalizza()
  }
}

/**
 * ORACOLO-PAN: controlli negativi dell'oracolo del pan di `variante`. Con il trascinamento
 * centrale che non muove nulla, o con i synchronizer spenti durante il pan, il vecchio criterio
 * (solo la crescita dello zoom) restava verde e tutte le fotografie successive diventavano il
 * riferimento del ritorno. Qui i due guasti si iniettano apposta e `valutaPan` deve vederli
 * separatamente.
 */
export async function passoOracoloPan(): Promise<void> {
  const strumento = state.activeTool
  setPrimaryTool('scroll')
  const id = 'mpr-sagittal'
  const esiti: Record<string, { v: ReturnType<typeof valutaPan>; vecchio: boolean }> = {}
  try {
    for (const guasto of ['sano', 'fermo', 'non-propagato'] as const) {
      await normalizza()
      await alterna(id)
      const el = vpDi(id).element
      const [x0, y0] = puntoLibero(id)
      const z0 = foto(id).zoom
      await dragTasto(el, 2, x0, y0, 0, Math.round(el.clientHeight * 0.12))
      await sleep(300)
      const prima = fotoTre()
      const [x1, y1] = puntoLibero(id)
      const sincronizzatori = SynchronizerManager.getAllSynchronizers()
      if (guasto === 'fermo') await dragTasto(el, 4, x1, y1, 0, 0)
      else {
        if (guasto === 'non-propagato') for (const sync of sincronizzatori) sync.setEnabled(false)
        try {
          await dragTasto(el, 4, x1, y1, 60, 40)
        } finally {
          for (const sync of sincronizzatori) sync.setEnabled(true)
        }
      }
      await sleep(300)
      const dopo = fotoTre()
      esiti[guasto] = { v: valutaPan(id, prima, dopo), vecchio: (prima.get(id)?.zoom ?? 0) / z0 > 1.3 }
      await alterna(id)
      await normalizza()
    }
  } finally {
    for (const sync of SynchronizerManager.getAllSynchronizers()) sync.setEnabled(true)
    if (strumento) setPrimaryTool(strumento)
  }
  const sano = esiti['sano'].v
  const fermo = esiti['fermo'].v
  const nonProp = esiti['non-propagato'].v
  const sanoOk = sano.spostato && sano.propagato && sano.allineato
  const fermoOk = !fermo.spostato
  const nonPropOk = nonProp.spostato && !nonProp.propagato && !nonProp.allineato
  const vecchioCieco = esiti['fermo'].vecchio && esiti['non-propagato'].vecchio
  console.log(
    `ORACOLO-PAN: pan sano riconosciuto ${esito(sanoOk)}, pan fermo (il trascinamento non muove) rilevato ${esito(fermoOk)}, ` +
      `pan non propagato (synchronizer spenti) rilevato ${esito(nonPropOk)}, il criterio vecchio (solo la crescita dello zoom) ` +
      `li lasciava passare entrambi ${vecchioCieco ? 'sì' : 'NO'} (${esito(sanoOk && fermoOk && nonPropOk)})`
  )
  console.log(
    `numeri ORACOLO-PAN: sano ${JSON.stringify(sano)}, fermo ${JSON.stringify(fermo)}, non propagato ${JSON.stringify(nonProp)}`
  )
}

// ---- Overlay incrementali e synchronizer a vuoto ------------------------------------------------

type Spia = { render: number; setZoom: number; setPan: number; ripristina: () => void }

/**
 * Conta le chiamate a `render`, `setZoom` e `setPan` di un viewport, che sono quelle del callback
 * del synchronizer zoom/pan (`zoomPanSyncCallback.js`: setZoom, setPan, render sul target a ogni
 * evento di camera della sorgente). Sostituisce i tre metodi con un'istanza che li conta e li
 * inoltra; `ripristina` rimette com'erano (proprietà propria o ereditata dal prototipo).
 */
function spia(id: string): Spia {
  const vp = vpDi(id) as unknown as Record<string, (...a: unknown[]) => unknown>
  const s: Spia = { render: 0, setZoom: 0, setPan: 0, ripristina: () => undefined }
  const originali = new Map<string, PropertyDescriptor | undefined>()
  for (const nome of ['render', 'setZoom', 'setPan'] as const) {
    originali.set(nome, Object.getOwnPropertyDescriptor(vp, nome))
    const inoltra = vp[nome].bind(vp)
    Object.defineProperty(vp, nome, {
      configurable: true,
      writable: true,
      value: (...a: unknown[]) => {
        s[nome]++
        return inoltra(...a)
      }
    })
  }
  s.ripristina = (): void => {
    for (const [nome, d] of originali) {
      if (d) Object.defineProperty(vp, nome, d)
      else delete vp[nome]
    }
  }
  return s
}

const angoloDi = (n: Node): string | null => {
  const el = n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement
  const ov = el?.closest('.ov')
  const cella = el?.closest('.cell') as HTMLElement | null
  const corner = [...(ov?.classList ?? [])].find((c) => c.startsWith('ov-') && c.length === 5)
  return ov && cella && corner ? `${cella.dataset.viewportId}:${corner.slice(3)}` : null
}

/**
 * OVERLAY-CONTEGGIO: quali angoli degli overlay vengono toccati durante
 * uno zoom sincronizzato e durante uno scorrimento di 20 slice, e quante mutazioni DOM fanno.
 * Prima degli overlay incrementali ogni evento di camera ricostruiva i quattro angoli di ogni riquadro; dopo, lo zoom
 * deve toccare i soli angoli `br` (il testo dello zoom) e lo scorrimento nessuno (in MPR niente
 * cambia: né W/L, né indice, né zoom). I testi finali sono riportati per il confronto prima/dopo.
 *
 * SYNC-A-VUOTO: le chiamate che il synchronizer zoom/pan fa sui target. Durante uno scorrimento
 * dell'assiale (e oltre l'estremo del volume) e con il MIP ripetuto allo stesso spessore nulla è
 * cambiato nello zoom o nel pan, quindi non deve passare nulla; durante uno zoom i tre stati
 * devono tornare coerenti e la propagazione deve esserci (guardia contro la soppressione totale).
 */
export async function passoOverlayESync(): Promise<void> {
  await normalizza()
  const vpAx = vpDi('mpr-axial')
  const radice = document.getElementById('viewports') as HTMLElement
  // Il callback raccoglie: i record consegnati prima di un `takeRecords()` non si recuperano più.
  let registrate: MutationRecord[] = []
  const obs = new MutationObserver((recs) => registrate.push(...recs))
  obs.observe(radice, { subtree: true, childList: true, characterData: true })
  const raccogli = (): { angoli: Set<string>; mutazioni: number } => {
    const recs = [...registrate, ...obs.takeRecords()]
    registrate = []
    const angoli = new Set<string>()
    let n = 0
    for (const r of recs) {
      const a = angoloDi(r.target)
      if (a) {
        angoli.add(a)
        n++
      }
    }
    return { angoli, mutazioni: n }
  }
  raccogli()

  // zoom sincronizzato dall'assiale
  vpAx.setZoom(2)
  vpAx.render()
  await sleep(600)
  const zoom = raccogli()
  // scorrimento di 20 slice, un fotogramma per passo come con la rotella
  for (let i = 0; i < 20; i++) {
    scorri('mpr-axial', 1)
    await fotogramma()
  }
  await sleep(400)
  const scorsa = raccogli()
  obs.disconnect()

  const solo = (s: Set<string>, angolo: string): boolean => [...s].every((k) => k.endsWith(`:${angolo}`))
  const testi = MPR_IDS.map((id) => {
    const cella = document.querySelector(`.cell[data-viewport-id="${id}"]`)
    const t = (c: string): string => (cella?.querySelector(`.ov-${c}`)?.textContent ?? '').replace(/\s+/g, ' ').trim()
    return `${NOMI[id]}: tr "${t('tr')}", br "${t('br')}"`
  }).join(' | ')
  const zoomOk = solo(zoom.angoli, 'br') && zoom.angoli.size === 3
  const scorriOk = scorsa.angoli.size === 0
  console.log(
    `OVERLAY-CONTEGGIO: zoom sincronizzato tocca i soli angoli dello zoom nei tre riquadri ${esito(zoomOk)}, ` +
      `20 slice scorse non toccano nessun angolo ${esito(scorriOk)} (${esito(zoomOk && scorriOk)})`
  )
  console.log(
    `numeri OVERLAY-CONTEGGIO: zoom ${zoom.mutazioni} mutazioni su ${zoom.angoli.size} angoli [${[...zoom.angoli].sort().join(', ')}]; ` +
      `scorrimento ${scorsa.mutazioni} mutazioni su ${scorsa.angoli.size} angoli [${[...scorsa.angoli].sort().join(', ')}]; testi finali ${testi}`
  )

  // SYNC-A-VUOTO. Si riparte dal fit: le camere devono essere ferme.
  await normalizza()
  const sag = spia('mpr-sagittal')
  const cor = spia('mpr-coronal')
  const assia = spia('mpr-axial')
  const contaSuTarget = (): number => sag.render + sag.setZoom + sag.setPan + cor.render + cor.setZoom + cor.setPan
  try {
    // scorrimento di 20 slice avanti e 20 indietro, poi oltre l'estremo (nessun movimento)
    for (let i = 0; i < 20; i++) {
      scorri('mpr-axial', 1)
      await fotogramma()
    }
    for (let i = 0; i < 20; i++) {
      scorri('mpr-axial', -1)
      await fotogramma()
    }
    for (let i = 0; i < 100; i++) scorri('mpr-axial', 1)
    await sleep(300)
    const scorrimento = { render: sag.render + cor.render, setZoom: sag.setZoom + cor.setZoom, setPan: sag.setPan + cor.setPan }
    // MIP due volte allo stesso spessore: tutti i piani emettono CAMERA_MODIFIED (anche col
    // secondo, a camera identica) e ognuno è sorgente per gli altri due
    const prima = contaSuTarget() + assia.render + assia.setZoom + assia.setPan
    setMipSlab(20)
    await sleep(300)
    setMipSlab(20)
    await sleep(300)
    const mip = contaSuTarget() + assia.render + assia.setZoom + assia.setPan - prima
    setMipSlab(null)
    await sleep(300)
    // zoom: la propagazione c'è e i tre stati tornano coerenti
    const zPrima = { s: sag.setZoom, c: cor.setZoom }
    vpAx.setZoom(2.5)
    vpAx.render()
    await sleep(600)
    const propagato = sag.setZoom - zPrima.s >= 1 && cor.setZoom - zPrima.c >= 1
    const zs = MPR_IDS.map((id) => vpDi(id).getZoom())
    const coerenti = Math.max(...zs) / Math.min(...zs) <= 1.01 && Math.abs(zs[0] - 2.5) <= 0.05
    const scorrimentoOk = scorrimento.render === 0 && scorrimento.setZoom === 0 && scorrimento.setPan === 0
    const mipOk = mip === 0
    console.log(
      `SYNC-A-VUOTO: scorrimento senza propagazioni ${esito(scorrimentoOk)}, MIP ripetuto senza propagazioni ${esito(mipOk)}, ` +
        `zoom propagato ${esito(propagato)} e tre stati coerenti ${esito(coerenti)} (${esito(scorrimentoOk && mipOk && propagato && coerenti)})`
    )
    console.log(
      `numeri SYNC-A-VUOTO: scorrimento (40 slice + 100 oltre l'estremo) sui target render ${scorrimento.render}, setZoom ${scorrimento.setZoom}, ` +
        `setPan ${scorrimento.setPan}; MIP ripetuto, chiamate totali ${mip}; zoom 2.5: setZoom sui target ${sag.setZoom - zPrima.s}/${cor.setZoom - zPrima.c}, ` +
        `zoom dei tre piani ${zs.map(f3).join('/')}`
    )
  } finally {
    sag.ripristina()
    cor.ripristina()
    assia.ripristina()
    await normalizza()
  }
}

// ---- Valori degli overlay ----------------------------------------------------------------------

const righeOverlay = (id: string, angolo: string): string[] =>
  [...document.querySelectorAll(`.cell[data-viewport-id="${id}"] .ov-${angolo} > div`)].map((d) => d.textContent ?? '')

/**
 * Ciò che gli overlay dei piani indicati devono mostrare **adesso**, letto dai viewport e dallo
 * stato (non da un valore scritto a mano nell'esito): lo zoom del riquadro, W/L del suo VOI e il
 * badge MIP se lo spessore è acceso. Restituisce l'elenco dei difetti, vuoto se tutto torna.
 */
function difettiOverlay(ids: readonly string[]): string[] {
  const difetti: string[] = []
  for (const id of ids) {
    const vp = vpDi(id)
    const tr = righeOverlay(id, 'tr')
    const r = vp.getProperties()?.voiRange
    if (r) {
      const wl = csUtils.windowLevel.toWindowLevel(r.lower, r.upper)
      const atteso = `W ${Math.round(wl.windowWidth)}  L ${Math.round(wl.windowCenter)}`
      if (!tr.includes(atteso)) difetti.push(`${NOMI[id]}: W/L atteso "${atteso}", letto [${tr.join(' | ')}]`)
    }
    const mip = state.mipThicknessMm
    if (mip ? !tr.includes(`MIP ${mip} mm`) : tr.some((t) => t.startsWith('MIP '))) {
      difetti.push(`${NOMI[id]}: MIP atteso ${mip ?? 'spento'}, letto [${tr.join(' | ')}]`)
    }
    const zoomAtteso = `${Math.round(vp.getZoom() * 100)}%`
    const br = righeOverlay(id, 'br')
    if (br[0] !== zoomAtteso) difetti.push(`${NOMI[id]}: zoom atteso ${zoomAtteso}, letto "${br[0] ?? ''}"`)
  }
  return difetti
}

/** Piano singolo → W/L (preset osso) e MIP 20 mm mentre due celle sono nascoste → ritorno ai tre piani. */
async function nascondiModificaMostra(): Promise<{ durante: string[]; dopo: string[] }> {
  toggleMprFocus('mpr-sagittal')
  await sleep(700)
  applyPreset('bone')
  setMipSlab(20)
  await sleep(700)
  const durante = difettiOverlay(['mpr-sagittal'])
  toggleMprFocus('mpr-sagittal')
  await sleep(800)
  const dopo = difettiOverlay([...MPR_IDS])
  return { durante, dopo }
}

/**
 * OVERLAY-VALORI: non solo **quante** mutazioni, ma che i testi siano **giusti**: zoom,
 * W/L e MIP letti dai viewport e confrontati con il DOM dopo lo zoom, dopo lo scorrimento e dopo il
 * percorso nascondi → modifica W/L e MIP → mostra. Controlli negativi: un overlay che scrive un
 * valore sbagliato e un overlay fermo devono essere visti; il riallineamento disattivato da solo si
 * registra (informativo: al ritorno anche il render dei piani riaccende l'aggiornamento).
 */
export async function passoOverlayValori(): Promise<void> {
  await normalizza()
  const vpAx = vpDi('mpr-axial')
  vpAx.setZoom(2)
  vpAx.render()
  await sleep(700)
  const dopoZoom = difettiOverlay(MPR_IDS)
  for (let i = 0; i < 20; i++) {
    scorri('mpr-axial', 1)
    await fotogramma()
  }
  await sleep(400)
  const dopoScorrimento = difettiOverlay(MPR_IDS)
  await normalizza()
  const percorso = await nascondiModificaMostra()
  await normalizza()

  // negativo 1: un overlay che scrive un valore sbagliato
  const br = document.querySelector('.cell[data-viewport-id="mpr-axial"] .ov-br > div') as HTMLElement
  const originale = br.textContent ?? ''
  br.textContent = '123%'
  const sbagliato = difettiOverlay(['mpr-axial'])
  br.textContent = originale

  // negativo 2: overlay fermo durante nascondi → modifica → mostra
  provaOverlay.fermo = true
  const fermo = await nascondiModificaMostra()
  provaOverlay.fermo = false
  await normalizza()
  const ripresa = difettiOverlay(MPR_IDS)

  // informativo: solo il riallineamento disattivato
  provaOverlay.senzaRiallineamento = true
  const senzaRiallinea = await nascondiModificaMostra()
  provaOverlay.senzaRiallineamento = false
  await normalizza()

  const ok =
    dopoZoom.length === 0 &&
    dopoScorrimento.length === 0 &&
    percorso.durante.length === 0 &&
    percorso.dopo.length === 0 &&
    sbagliato.length > 0 &&
    (fermo.durante.length > 0 || fermo.dopo.length > 0) &&
    ripresa.length === 0
  console.log(
    `OVERLAY-VALORI: zoom, W/L e MIP corretti dopo lo zoom ${esito(dopoZoom.length === 0)}, dopo 20 slice ${esito(dopoScorrimento.length === 0)}, ` +
      `nascondi → modifica W/L e MIP → mostra: piano visibile ${esito(percorso.durante.length === 0)} e tre piani al ritorno ${esito(percorso.dopo.length === 0)}; ` +
      `controlli negativi: valore sbagliato rilevato ${esito(sbagliato.length > 0)}, overlay fermo rilevato ${esito(fermo.durante.length > 0 || fermo.dopo.length > 0)}, ` +
      `ripresa dopo il guasto ${esito(ripresa.length === 0)} (${esito(ok)})`
  )
  console.log(
    `numeri OVERLAY-VALORI: difetti dopo zoom ${dopoZoom.length}, dopo scorrimento ${dopoScorrimento.length}, percorso ${percorso.durante.length}/${percorso.dopo.length}; ` +
      `valore sbagliato ${sbagliato.length} [${sbagliato.join('; ')}]; fermo ${fermo.durante.length}/${fermo.dopo.length}; ` +
      `solo riallineamento disattivato ${senzaRiallinea.durante.length}/${senzaRiallinea.dopo.length} (informativo)`
  )
}
