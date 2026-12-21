// Scenario ROTAZIONE dell'autorun: rotazione a 90° e specchio
// orizzontale negli stack. Un file solo, con la sola chiamata in `index.ts`. Il verso della rotazione
// non si deduce, si **misura**: un punto del mondo proiettato sul canvas prima e dopo, anche a
// immagine specchiata.
// Nessuno stato proprio, nessun effetto all'importazione.
import { getShouldUseCPURendering, setUseCPURendering, utilities as csUtils, type Types } from '@cornerstonejs/core'
import { annotation, LengthTool, utilities as csToolsUtils } from '@cornerstonejs/tools'
import { getEngine, motoreDi } from '../viewer/engine'
import { setActiveViewport, setStackLayout } from '../viewer/layout'
import { enterMpr, exitMpr, volumeIdFor } from '../viewer/mpr'
import { ruotaAttivo, specchiaAttivo, statoOrientamento } from '../viewer/orientamento'
import { showSeriesInViewport, refreshCompletedSeries } from '../viewer/display'
import { setPrimaryTool } from '../viewer/tools'
import { toggleSync } from '../viewer/sync'
import { state } from '../viewer/state'
import { sleep, esito, shot, addMeasurement, waitVolumeLoaded } from './util'

const TOL_PX = 1.5

type P2 = [number, number]

const vpDi = (id: string): Types.IStackViewport => getEngine().getViewport(id) as Types.IStackViewport
const r1 = (v: number): number => Math.round(v * 10) / 10 + 0
const fmt = (p: ArrayLike<number>): string => `(${r1(p[0])},${r1(p[1])})`
const dist = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0] - b[0], a[1] - b[1])
const cliccaSu = (id: string): void => (document.getElementById(id) as HTMLButtonElement).click()

/** Centro del canvas del riquadro, in coordinate canvas (CSS px). */
const centroDi = (vp: Types.IStackViewport): P2 => [vp.element.clientWidth / 2, vp.element.clientHeight / 2]

/** Dove va a finire `p` ruotato di 90° attorno a `c` sullo schermo (y verso il basso). */
const girato = (p: P2, c: P2, verso: 'destra' | 'sinistra'): P2 =>
  verso === 'destra' ? [c[0] - (p[1] - c[1]), c[1] + (p[0] - c[0])] : [c[0] + (p[1] - c[1]), c[1] - (p[0] - c[0])]

/**
 * Proiezione mondo ↔ canvas per gli oracoli di verso, specchio, reset e zoom/pan, in **unità del
 * canvas** (dove l'immagine è disegnata). Sul GPU è `worldToCanvas`/`canvasToWorld`, in pixel CSS.
 * Sul ripiego CPU le due funzioni passano da `calculateTransform` come il disegno (CS-AGGANCIO(29):
 * la matrice si ricalcola a ogni chiamata, e questo oracolo vi si appoggia), ma convertono i
 * risultati con il dpr (`deviceToCssPixels`) mentre il canvas CPU è dimensionato in pixel CSS: la
 * posizione disegnata è quindi `worldToCanvas × dpr`, e si moltiplica qui. Con dpr 1 le due cose
 * coincidono; con dpr ≠ 1 le annotazioni (che usano `worldToCanvas` così com'è) non stanno
 * sull'immagine: difetto preesistente di Cornerstone, misurato da `ROTAZIONE-CPU-MISURA`
 * (stesso aggancio 29).
 */
interface Proiettore {
  w: number
  h: number
  aCanvas: (m: Types.Point3) => P2
  daCanvas: (p: P2) => Types.Point3
}

const dprCorrente = (): number => window.devicePixelRatio || 1

function proiettore(vp: Types.IStackViewport): Proiettore {
  if (!getShouldUseCPURendering()) {
    return {
      w: vp.element.clientWidth,
      h: vp.element.clientHeight,
      aCanvas: (m) => vp.worldToCanvas(m) as P2,
      daCanvas: (p) => vp.canvasToWorld(p)
    }
  }
  const dpr = dprCorrente()
  return {
    w: vp.canvas.width,
    h: vp.canvas.height,
    aCanvas: (m) => {
      const p = vp.worldToCanvas(m)
      return [p[0] * dpr, p[1] * dpr]
    },
    daCanvas: (p) => vp.canvasToWorld([p[0] / dpr, p[1] / dpr])
  }
}

/**
 * La linea SVG disegnata di un'annotazione `Length`, o null se non c'è.
 * CS-AGGANCIO(31): `data-id` = uid + "-line" — verifica: `LengthTool.js` (`dataId`), `drawingSvg/drawLine.js`
 */
function lineaSvgDi(vp: Types.IStackViewport, uid: string | undefined): P2[] | null {
  const l = uid ? vp.element.querySelector(`line[data-id="${uid}-line"]`) : null
  if (!l) return null
  const n = (k: string): number => parseFloat(l.getAttribute(k) ?? 'NaN')
  return [[n('x1'), n('y1')], [n('x2'), n('y2')]]
}

/** Tasto "Reimposta" vero, non una chiamata a Cornerstone: lo stesso percorso dell'utente. */
async function reimposta(): Promise<void> {
  cliccaSu('btn-reset')
  await sleep(150)
}

/**
 * ROTAZIONE-VERSO su un riquadro già in primo piano: due punti del mondo scelti vicino al bordo
 * superiore, proiettati con `worldToCanvas` dopo ogni rotazione. "Destra" deve portare il bordo
 * superiore a destra del centro (senso orario per chi guarda), "sinistra" a sinistra, quattro
 * "destra" riportano al punto di partenza; i due punti insieme provano che è una rotazione e non
 * soltanto uno spostamento verso il lato giusto.
 */
async function versoCaso(specchiata: boolean): Promise<{ testo: string; ok: boolean }> {
  const vp = vpDi(state.activeViewportId)
  await reimposta()
  if (specchiata) {
    cliccaSu('btn-flip-h')
    await sleep(150)
  }
  const pr = proiettore(vp)
  const { w, h } = pr
  const c: P2 = [w / 2, h / 2]
  const mondo = [pr.daCanvas([w / 2, h * 0.15]), pr.daCanvas([w * 0.3, h * 0.2])]
  const proietta = (): P2[] => mondo.map((m) => pr.aCanvas(m))
  const base = proietta()
  const angoli: number[] = []
  let ok = statoOrientamento().specchio === specchiata
  const controlla = (atteso: P2[]): number => {
    const scarto = Math.max(...proietta().map((p, i) => dist(p, atteso[i])))
    if (scarto > TOL_PX) ok = false
    return scarto
  }
  const passi: string[] = []

  // "destra" dal dritto
  ruotaAttivo('destra')
  await sleep(100)
  angoli.push(statoOrientamento().rotazione)
  const dopoDestra = proietta()
  const sDestra = controlla(base.map((p) => girato(p, c, 'destra')))
  // il bordo superiore (primo punto) va a destra del centro, quasi alla stessa altezza
  const aDestra = dopoDestra[0][0] > c[0] + 10 && Math.abs(dopoDestra[0][1] - c[1]) < 6
  if (!aDestra) ok = false
  passi.push(`destra: bordo alto ${fmt(base[0])} → ${fmt(dopoDestra[0])} (scarto ${r1(sDestra)} px, a destra del centro ${aDestra ? 'sì' : 'NO'})`)

  // "sinistra" subito dopo: torna in alto
  ruotaAttivo('sinistra')
  await sleep(100)
  angoli.push(statoOrientamento().rotazione)
  const sTorna = controlla(base)
  passi.push(`sinistra: ritorno in alto (scarto ${r1(sTorna)} px)`)

  // "sinistra" dal dritto
  ruotaAttivo('sinistra')
  await sleep(100)
  angoli.push(statoOrientamento().rotazione)
  const dopoSinistra = proietta()
  const sSinistra = controlla(base.map((p) => girato(p, c, 'sinistra')))
  const aSinistra = dopoSinistra[0][0] < c[0] - 10 && Math.abs(dopoSinistra[0][1] - c[1]) < 6
  if (!aSinistra) ok = false
  passi.push(`sinistra: bordo alto → ${fmt(dopoSinistra[0])} (scarto ${r1(sSinistra)} px, a sinistra del centro ${aSinistra ? 'sì' : 'NO'})`)
  ruotaAttivo('destra')
  await sleep(100)
  controlla(base)

  // quattro "destra" = partenza
  for (let i = 0; i < 4; i++) {
    ruotaAttivo('destra')
    await sleep(60)
    angoli.push(statoOrientamento().rotazione)
  }
  const s4 = controlla(base)
  const stato = statoOrientamento()
  if (stato.rotazione !== 0 || stato.specchio !== specchiata) ok = false
  passi.push(`4×destra: scarto ${r1(s4)} px, angoli ${angoli.slice(-4).join('/')}, stato finale ${stato.rotazione}° specchio ${stato.specchio ? 'sì' : 'no'}`)
  return { testo: `${specchiata ? 'specchiata' : 'dritta'} [${passi.join('; ')}]`, ok }
}

const st = (s: { rotazione: number; specchio: boolean }): string => `${s.rotazione}°/${s.specchio ? 'specchio' : 'dritta'}`

/**
 * "Reimposta" dai tasti veri: prima il riquadro è ruotato **e** specchiato (precondizione, o il
 * "tornato a zero" sarebbe vero a vuoto), dopo rotazione 0, specchio spento, tasto dello specchio
 * spento e i punti del mondo dove stavano all'inizio. I gradi letti dopo uno specchio non sono
 * quelli di prima (Cornerstone li misura dal viewUp iniziale riflesso: lo specchio li complementa),
 * per questo la precondizione dice "ruotato", non un angolo preciso.
 */
async function resetCaso(): Promise<{ testo: string; ok: boolean }> {
  const vp = vpDi(state.activeViewportId)
  await reimposta()
  const pr = proiettore(vp)
  const { w, h } = pr
  const mondo = [pr.daCanvas([w / 2, h * 0.15]), pr.daCanvas([w * 0.3, h * 0.2])]
  const base = mondo.map((m) => pr.aCanvas(m))
  cliccaSu('btn-rotate-right') // dai tasti veri: il tasto dello specchio si accende da sé
  cliccaSu('btn-flip-h')
  await sleep(100)
  const pre = statoOrientamento()
  const tastoPrima = document.getElementById('btn-flip-h')?.classList.contains('active') === true
  await reimposta()
  const dopo = statoOrientamento()
  const tastoDopo = document.getElementById('btn-flip-h')?.classList.contains('active') === true
  const scarto = Math.max(...mondo.map((m, i) => dist(pr.aCanvas(m), base[i])))
  const precondizione = pre.rotazione !== 0 && pre.specchio
  const ok = precondizione && dopo.rotazione === 0 && !dopo.specchio && tastoPrima && !tastoDopo && scarto <= TOL_PX
  return {
    testo:
      `precondizione ${st(pre)} (${precondizione ? 'ok' : 'NO'}), dopo Reimposta ${st(dopo)}, ` +
      `tasto specchio ${tastoPrima ? 'acceso' : 'spento'} → ${tastoDopo ? 'acceso' : 'spento'}, ` +
      `punti del mondo spostati di ${r1(scarto)} px`,
    ok
  }
}

/**
 * Rotazione con zoom e pan già modificati: zoom e pan letti non cambiano, e "destra" seguita da
 * "sinistra" riporta un punto del mondo dov'era (la rotazione non deve trascinarlo via).
 */
async function zoomPanCaso(): Promise<{ testo: string; ok: boolean }> {
  const vp = vpDi(state.activeViewportId)
  await reimposta()
  vp.setZoom(2)
  vp.setPan([30, -20])
  vp.render()
  await sleep(200)
  const pr = proiettore(vp)
  const mondo = pr.daCanvas([pr.w * 0.4, pr.h * 0.35])
  const z0 = vp.getZoom()
  const pan0 = vp.getPan()
  const p0 = pr.aCanvas(mondo)
  ruotaAttivo('destra')
  await sleep(150)
  const z1 = vp.getZoom()
  const pan1 = vp.getPan()
  const p1 = pr.aCanvas(mondo)
  ruotaAttivo('sinistra')
  await sleep(150)
  const p2 = pr.aCanvas(mondo)
  const dz = Math.abs(z1 - z0)
  const dpan = dist(pan1, pan0)
  const ritorno = dist(p2, p0)
  const ok = dz < 0.005 && dpan < 1 && ritorno <= TOL_PX && Math.abs(z0 - 2) < 0.01
  return {
    testo:
      `zoom ${r1(z0 * 100) / 100} → ${r1(z1 * 100) / 100}, pan ${fmt(pan0)} → ${fmt(pan1)}, ` +
      `punto ${fmt(p0)} → ${fmt(p1)} dopo "destra", tornato a ${fmt(p2)} dopo "sinistra" (scarto ${r1(ritorno)} px)`,
    ok
  }
}

/**
 * Lo specchio è orizzontale **sullo schermo**: ogni punto passa da x a 2·cx − x, alla stessa
 * altezza, in tutte e quattro le orientazioni (0°, 90°, 180°, 270°): dove la rotazione è di 90°
 * o 270° un'inversione "dell'immagine" sarebbe invece verticale sullo schermo (è il difetto del
 * ripiego CPU senza la correzione di `specchiaAttivo`).
 */
async function specchioCaso(): Promise<{ testo: string; ok: boolean }> {
  const vp = vpDi(state.activeViewportId)
  const pr = proiettore(vp)
  const { w, h } = pr
  const c: P2 = [w / 2, h / 2]
  const riflesso = (p: P2): P2 => [2 * c[0] - p[0], p[1]]
  const passi: string[] = []
  let ok = true
  for (const quarti of [0, 1, 2, 3]) {
    await reimposta()
    for (let i = 0; i < quarti; i++) {
      ruotaAttivo('destra')
      await sleep(100)
    }
    const mondo = [pr.daCanvas([w * 0.3, h * 0.2]), pr.daCanvas([w * 0.55, h * 0.7])]
    const base = mondo.map((m) => pr.aCanvas(m))
    specchiaAttivo()
    await sleep(100)
    const acceso = statoOrientamento().specchio
    const dopo = mondo.map((m) => pr.aCanvas(m))
    const scarto = Math.max(...dopo.map((p, i) => dist(p, riflesso(base[i]))))
    specchiaAttivo()
    await sleep(100)
    const spento = !statoOrientamento().specchio
    const ritorno = Math.max(...mondo.map((m, i) => dist(pr.aCanvas(m), base[i])))
    if (!acceso || !spento || scarto > TOL_PX || ritorno > TOL_PX) ok = false
    passi.push(`${quarti * 90}°: ${fmt(base[0])} → ${fmt(dopo[0])} (scarto dal riflesso ${r1(scarto)} px, ritorno ${r1(ritorno)} px)`)
  }
  return { testo: `specchio [${passi.join('; ')}]`, ok }
}

/**
 * Una Length da 50 unità del mondo sulla serie data, ruotata a destra: la lunghezza letta non
 * cambia e i due estremi proiettati sono quelli di prima ruotati di 90° attorno al centro.
 */
async function misuraCaso(serieUID: string, nome: string, nomeShot?: string): Promise<{ testo: string; ok: boolean }> {
  await showSeriesInViewport('vp-1', serieUID)
  setActiveViewport('vp-1')
  await sleep(300)
  const vp = vpDi('vp-1')
  await reimposta()
  setPrimaryTool('length')
  const w = vp.element.clientWidth
  const h = vp.element.clientHeight
  const a = vp.canvasToWorld([w * 0.4, h * 0.45])
  const b0 = vp.canvasToWorld([w * 0.6, h * 0.45])
  const dir = [b0[0] - a[0], b0[1] - a[1], b0[2] - a[2]]
  const lun = Math.hypot(dir[0], dir[1], dir[2])
  const p1 = a.map((v, i) => v + (dir[i] / lun) * 50) as Types.Point3
  const prima = new Set((annotation.state.getAnnotations(LengthTool.toolName, vp.element) ?? []).map((x) => x.annotationUID))
  addMeasurement(LengthTool.toolName, 'vp-1', [], [a, p1])
  await sleep(500)
  const mia = (annotation.state.getAnnotations(LengthTool.toolName, vp.element) ?? []).find(
    (x) => !prima.has(x.annotationUID)
  )
  const stat = (): { length: number; unit: string } => {
    const stats = Object.values((mia?.data as { cachedStats?: Record<string, { length?: number; unit?: string }> })?.cachedStats ?? {})
    return { length: stats[0]?.length ?? NaN, unit: stats[0]?.unit ?? '?' }
  }
  const estremi = (): P2[] => [vp.worldToCanvas(a) as P2, vp.worldToCanvas(p1) as P2]
  // La linea **disegnata** della sola annotazione mia: le statistiche possono restare in cache e i
  // punti del mondo non si muovono mai, ma l'SVG o c'è e sta al posto giusto o la misura a schermo
  // non segue l'immagine.
  const lineaSvg = (): P2[] | null => lineaSvgDi(vp, mia?.annotationUID)
  const c = centroDi(vp)
  const s0 = stat()
  const e0 = estremi()
  const svg0 = lineaSvg()
  ruotaAttivo('destra')
  await sleep(100)
  csToolsUtils.triggerAnnotationRenderForViewportIds([motoreDi('vp-1')])
  await sleep(500)
  const s1 = stat()
  const e1 = estremi()
  const svg1 = lineaSvg()
  const attesi = e0.map((p) => girato(p, c, 'destra'))
  const scartoEstremi = Math.max(...e1.map((p, i) => dist(p, attesi[i])))
  // SVG prima: dove la proiezione dice; SVG dopo: i due estremi ruotati. Linea assente = infinito.
  const scartoSvg0 = svg0 ? Math.max(...svg0.map((p, i) => dist(p, e0[i]))) : Infinity
  const scartoSvg1 = svg1 ? Math.max(...svg1.map((p, i) => dist(p, attesi[i]))) : Infinity
  const ok =
    !!mia && Number.isFinite(s0.length) && Math.abs(s0.length - 50) < 0.05 && Math.abs(s1.length - s0.length) < 0.01 && scartoEstremi <= TOL_PX &&
    scartoSvg0 <= TOL_PX && scartoSvg1 <= TOL_PX
  if (nomeShot) await shot(nomeShot)
  if (mia?.annotationUID) annotation.state.removeAnnotation(mia.annotationUID)
  csToolsUtils.triggerAnnotationRenderForViewportIds([motoreDi('vp-1')])
  await reimposta()
  return {
    testo:
      `${nome}: Length ${r1(s0.length)} ${s0.unit} prima, ${r1(s1.length)} ${s1.unit} dopo "destra", estremi ${fmt(e0[0])}-${fmt(e0[1])} → ` +
      `${fmt(e1[0])}-${fmt(e1[1])} (scarto dai ruotati ${r1(scartoEstremi)} px), ` +
      `linea SVG ${svg1 ? `${fmt(svg1[0])}-${fmt(svg1[1])}, scarto ${r1(scartoSvg1)} px (prima ${r1(scartoSvg0)} px)` : 'ASSENTE dopo la rotazione'}`,
    ok
  }
}

export async function scenarioRotazione(): Promise<void> {
  const serie = [...state.seriesByUID.values()]
  const cr = serie.find((s) => s.modality === 'CR')
  const ct = serie.find((s) => s.isVolumetric && s.imageIds.length > 10)
  if (!cr || !ct) {
    console.log(`ROTAZIONE: FALLITO (servono CR e CT volumetrica, trovati ${cr ? 'CR' : 'no CR'}, ${ct ? 'CT' : 'no CT'})`)
    return
  }
  const strumentoPrima = state.activeTool
  if (state.syncEnabled) toggleSync()
  setStackLayout('1x1')
  await showSeriesInViewport('vp-1', cr.seriesInstanceUID)
  setActiveViewport('vp-1')
  await sleep(500)
  const vp = vpDi('vp-1')

  // --- ROTAZIONE-VERSO, a immagine dritta e specchiata ------------------------------------
  const dritta = await versoCaso(false)
  const specchiata = await versoCaso(true)
  const specchio = await specchioCaso()
  console.log(
    `ROTAZIONE-VERSO: ${dritta.testo} | ${specchiata.testo} | ${specchio.testo} ` +
      `(${esito(dritta.ok && specchiata.ok && specchio.ok)})`
  )

  // --- ROTAZIONE-MISURA: una Length da 50 unità segue l'immagine ---------------------------
  // Due casi: la CT, calibrata, dà 50.0 mm; il CR del fantoccio non ha PixelSpacing e l'etichetta
  // dice px (le misure non sono calibrate, e lo dice la barra). Lo screenshot è quello del CR.
  const misuraCt = await misuraCaso(ct.seriesInstanceUID, 'CT')
  const misuraCr = await misuraCaso(cr.seriesInstanceUID, 'CR', '19-rotazione')
  console.log(`ROTAZIONE-MISURA: ${misuraCt.testo} | ${misuraCr.testo} (${esito(misuraCt.ok && misuraCr.ok)})`)

  // --- ROTAZIONE-RESET: Reimposta, completamento progressivo, scorrimento -----------------------
  const reset = await resetCaso()

  // completamento progressivo: la pila cambia sotto il viewport (qui rovesciata), l'immagine
  // mostrata e l'orientamento devono restare, e con loro la posizione di un punto del mondo
  await showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  await reimposta()
  await vp.setImageIdIndex(10)
  ruotaAttivo('destra')
  specchiaAttivo()
  await sleep(100)
  const mondo3 = vp.canvasToWorld([vp.element.clientWidth * 0.3, vp.element.clientHeight * 0.2])
  const prima3 = statoOrientamento()
  const pos3 = vp.worldToCanvas(mondo3) as P2
  const idPrima = vp.getCurrentImageId()
  await refreshCompletedSeries([{ ...ct, imageIds: [...ct.imageIds].reverse() }])
  await sleep(200)
  const dopo3 = statoOrientamento()
  const scarto3 = dist(vp.worldToCanvas(mondo3) as P2, pos3)
  const stessaImmagine = vp.getCurrentImageId() === idPrima
  const progOk = prima3.rotazione !== 0 && prima3.specchio && st(prima3) === st(dopo3) && stessaImmagine && scarto3 <= TOL_PX
  // scorrere la pila (stessa strada di ogni immagine nuova) non tocca rotazione e specchio
  csUtils.scroll(vp, { delta: 3 })
  await sleep(300)
  const dopoScroll = statoOrientamento()
  const scartoScroll = dist(vp.worldToCanvas(mondo3) as P2, pos3)
  const scrollOk = st(dopoScroll) === st(prima3) && scartoScroll <= TOL_PX
  console.log(
    `ROTAZIONE-RESET: ${reset.testo}; ` +
      `completamento della serie ${st(prima3)} → ${st(dopo3)}, stessa immagine ${stessaImmagine ? 'sì' : 'no'}, ` +
      `punto del mondo spostato di ${r1(scarto3)} px; scorrimento di 3 immagini ${st(dopoScroll)}, ` +
      `punto spostato di ${r1(scartoScroll)} px (${esito(reset.ok && progOk && scrollOk)})`
  )

  // --- ROTAZIONE-CAMBIO-SERIE: una serie nuova parte dritta e senza specchio ----------------------
  await showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  await reimposta()
  cliccaSu('btn-rotate-right')
  cliccaSu('btn-flip-h')
  await sleep(100)
  const serie0 = statoOrientamento()
  const tasto0 = document.getElementById('btn-flip-h')?.classList.contains('active') === true
  await showSeriesInViewport('vp-1', cr.seriesInstanceUID)
  await sleep(300)
  const serie1 = statoOrientamento()
  const tasto1 = document.getElementById('btn-flip-h')?.classList.contains('active') === true
  const partenzaOk = serie0.rotazione !== 0 && serie0.specchio && tasto0
  const serieOk = partenzaOk && serie1.rotazione === 0 && !serie1.specchio && !tasto1
  console.log(
    `ROTAZIONE-CAMBIO-SERIE: partenza ${st(serie0)} (${partenzaOk ? 'ruotata e specchiata' : 'NON ruotata e specchiata: prova nulla'}), ` +
      `tasto specchio ${tasto0 ? 'acceso' : 'spento'} → ${tasto1 ? 'acceso' : 'spento'}, dopo il cambio serie ${st(serie1)} (${esito(serieOk)})`
  )
  await reimposta()
  await showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  await reimposta()

  // --- ROTAZIONE-CAMBIO-SERIE-REFRESH: la serie si completa mentre si apre
  // L'apertura della CT e un `refreshCompletedSeries` della **stessa** CT (qui con la pila
  // rovesciata, come se la scansione l'avesse fatta crescere) partono senza attendere l'uno
  // l'altro: il refresh prende il token di pila mentre l'apertura aspetta `setStack`. L'apertura
  // non è stata scavalcata da un'altra serie e deve comunque azzerare l'orientamento della CR
  // ruotata che aveva sotto. L'ordine di fine dei due `setStack` lo decide il motore: la prova
  // vera dell'interleaving è `npm run test:display`, qui si controlla la sequenza sul motore vero.
  await showSeriesInViewport('vp-1', cr.seriesInstanceUID)
  await reimposta()
  cliccaSu('btn-rotate-right')
  cliccaSu('btn-flip-h')
  await sleep(100)
  const rif0 = statoOrientamento()
  const apertura = showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  const refresh = refreshCompletedSeries([{ ...ct, imageIds: [...ct.imageIds].reverse() }])
  await Promise.all([apertura, refresh])
  await sleep(300)
  const rif1 = statoOrientamento()
  const rifTasto = document.getElementById('btn-flip-h')?.classList.contains('active') === true
  const rifPartenzaOk = rif0.rotazione !== 0 && rif0.specchio
  const rifOk = rifPartenzaOk && rif1.rotazione === 0 && !rif1.specchio && !rifTasto && state.assignments.get('vp-1') === ct.seriesInstanceUID
  console.log(
    `ROTAZIONE-CAMBIO-SERIE-REFRESH: partenza ${st(rif0)} (${rifPartenzaOk ? 'ruotata e specchiata' : 'NON ruotata e specchiata: prova nulla'}), ` +
      `apertura e completamento della stessa serie in volo insieme, dopo ${st(rif1)}, tasto specchio ${rifTasto ? 'acceso' : 'spento'}, ` +
      `assegnazione ${state.assignments.get('vp-1') === ct.seriesInstanceUID ? 'alla CT' : 'ALTRA'} (${esito(rifOk)})`
  )
  await showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  await reimposta()

  // --- ROTAZIONE-ZOOMPAN: zoom e pan già modificati sopravvivono alla rotazione --------------
  const zp = await zoomPanCaso()
  console.log(`ROTAZIONE-ZOOMPAN: ${zp.testo} (${esito(zp.ok)})`)
  await reimposta()

  // --- ROTAZIONE-SYNC: 1×2 sincronizzato, ogni riquadro ruota per conto suo ------------------
  setStackLayout('1x2')
  await showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  await showSeriesInViewport('vp-2', ct.seriesInstanceUID)
  setActiveViewport('vp-1')
  if (!state.syncEnabled) toggleSync()
  await sleep(300)
  const v1 = vpDi('vp-1')
  const v2 = vpDi('vp-2')
  const rotDi = (id: string): number => statoOrientamento(id).rotazione
  const zoomDi = (vpx: Types.IStackViewport): number => Math.round(vpx.getZoom() * 1000) / 1000
  const panDi = (vpx: Types.IStackViewport): P2 => {
    const p = vpx.getPan()
    return [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]
  }
  let okSync = true
  const righe: string[] = []

  ruotaAttivo('destra')
  await sleep(200)
  const r1a = [rotDi('vp-1'), rotDi('vp-2')]
  if (r1a[0] !== 90 || r1a[1] !== 0) okSync = false
  righe.push(`ruota vp-1 a destra → vp-1 ${r1a[0]}°, vp-2 ${r1a[1]}°`)

  // scorrimento su vp-1: deve propagarsi all'indice (altrimenti la sincronia non c'è e la prova non dice niente)
  const i2prima = v2.getCurrentImageIdIndex()
  csUtils.scroll(v1, { delta: 5 })
  await sleep(400)
  const i2dopo = v2.getCurrentImageIdIndex()
  const r2a = [rotDi('vp-1'), rotDi('vp-2')]
  const scorreSync = i2dopo !== i2prima
  if (!scorreSync || r2a[0] !== 90 || r2a[1] !== 0) okSync = false
  righe.push(`scorrimento vp-1 (indice vp-2 ${i2prima} → ${i2dopo}, sincronia ${scorreSync ? 'attiva' : 'ASSENTE'}) → ${r2a[0]}°/${r2a[1]}°`)

  // zoom su vp-1: lo zoom si propaga, la rotazione no
  v1.setZoom(2)
  await sleep(300)
  const z = [zoomDi(v1), zoomDi(v2)]
  const r3a = [rotDi('vp-1'), rotDi('vp-2')]
  if (Math.abs(z[0] - 2) > 0.01 || Math.abs(z[1] - 2) > 0.01 || r3a[0] !== 90 || r3a[1] !== 0) okSync = false
  righe.push(`zoom vp-1 → zoom ${z[0]}/${z[1]}, rotazioni ${r3a[0]}°/${r3a[1]}°`)

  // pan su vp-1 ruotato: registrato com'è, con il numero di `getPan` e lo spostamento visto sullo schermo
  const mondoC = v1.canvasToWorld(centroDi(v1))
  const sched = (): P2[] => [v1.worldToCanvas(mondoC) as P2, v2.worldToCanvas(mondoC) as P2]
  const pan0 = [panDi(v1), panDi(v2)]
  const sch0 = sched()
  v1.setPan([pan0[0][0] + 40, pan0[0][1]])
  v1.render()
  await sleep(300)
  const pan1 = [panDi(v1), panDi(v2)]
  const sch1 = sched()
  const mosso1 = sch1.map((p, i) => [p[0] - sch0[i][0], p[1] - sch0[i][1]])
  const r4a = [rotDi('vp-1'), rotDi('vp-2')]
  if (r4a[0] !== 90 || r4a[1] !== 0) okSync = false
  righe.push(`pan vp-1 (ruotato) +40 px in x: vp-1 ${fmt(pan0[0])} → ${fmt(pan1[0])}, vp-2 ${fmt(pan0[1])} → ${fmt(pan1[1])}, punto dell'immagine spostato sullo schermo di ${fmt(mosso1[0])} in vp-1 e ${fmt(mosso1[1])} in vp-2`)

  // il viceversa: ruota vp-2 a sinistra, zoom e pan su vp-2
  setActiveViewport('vp-2')
  ruotaAttivo('sinistra')
  await sleep(200)
  v2.setZoom(1.5)
  await sleep(300)
  const z2 = [zoomDi(v1), zoomDi(v2)]
  const r5a = [rotDi('vp-1'), rotDi('vp-2')]
  if (Math.abs(z2[0] - 1.5) > 0.01 || Math.abs(z2[1] - 1.5) > 0.01 || r5a[0] !== 90 || r5a[1] !== 270) okSync = false
  righe.push(`ruota vp-2 a sinistra e zoom vp-2 → zoom ${z2[0]}/${z2[1]}, rotazioni ${r5a[0]}°/${r5a[1]}°`)
  const pan2 = [panDi(v1), panDi(v2)]
  const sch2 = sched()
  v2.setPan([pan2[1][0], pan2[1][1] + 30])
  v2.render()
  await sleep(300)
  const pan3 = [panDi(v1), panDi(v2)]
  const mosso3 = sched().map((p, i) => [p[0] - sch2[i][0], p[1] - sch2[i][1]])
  const r6a = [rotDi('vp-1'), rotDi('vp-2')]
  if (r6a[0] !== 90 || r6a[1] !== 270) okSync = false
  righe.push(`pan vp-2 (ruotato) +30 px in y: vp-1 ${fmt(pan2[0])} → ${fmt(pan3[0])}, vp-2 ${fmt(pan2[1])} → ${fmt(pan3[1])}, punto spostato sullo schermo di ${fmt(mosso3[0])} in vp-1 e ${fmt(mosso3[1])} in vp-2`)
  console.log(`ROTAZIONE-SYNC: ${righe.join('; ')} (${esito(okSync)})`)

  // --- ROTAZIONE-CPU: il ripiego senza WebGL, con gli stessi oracoli ----------------------------
  toggleSync()
  setActiveViewport('vp-1')
  await scenarioCpu(ct.seriesInstanceUID)

  // --- ROTAZIONE-MPR: tasti non visibili, funzioni che rifiutano ----------------------------
  setStackLayout('1x1')
  await showSeriesInViewport('vp-1', ct.seriesInstanceUID)
  const tasti = ['btn-rotate-left', 'btn-rotate-right', 'btn-flip-h'].map(
    (id) => document.getElementById(id) as HTMLButtonElement
  )
  // Dalla 1.2.0 l'autorun gira a 1680 px, cioè in modalità compatta: il gruppo secondario è
  // nascosto e i tre tasti si raggiungono dal menu «Altro», le cui voci copiano `hidden` dal tasto
  // gemello. "Visibile" vale quindi per il tasto in barra o, a barra compatta, per la sua voce.
  const inBarra = (t: HTMLElement): boolean => getComputedStyle(t).display !== 'none' && t.getBoundingClientRect().width > 0
  const altro = document.getElementById('btn-more')
  const visibile = (t: HTMLElement): boolean => inBarra(t) || (altro !== null && inBarra(altro) && !t.hidden)
  const visibiliFuori = tasti.every(visibile)
  await enterMpr(ct.seriesInstanceUID)
  await waitVolumeLoaded(volumeIdFor(ct.seriesInstanceUID))
  await sleep(500)
  const nascosti = tasti.every((t) => !visibile(t))
  const spenti = tasti.every((t) => t.disabled)
  const camere = (): string => JSON.stringify(['mpr-axial', 'mpr-sagittal', 'mpr-coronal'].map((id) => getEngine().getViewport(id).getCamera()))
  const camPrima = camere()
  const rifiuta = [ruotaAttivo('destra'), ruotaAttivo('sinistra'), specchiaAttivo()]
  await sleep(200)
  const invariato = camere() === camPrima
  const okMpr = visibiliFuori && nascosti && spenti && rifiuta.every((r) => r === false) && invariato
  console.log(
    `ROTAZIONE-MPR: tasti visibili fuori dall'MPR ${visibiliFuori ? 'sì' : 'NO'}, in MPR nascosti ${nascosti ? 'sì' : 'NO'} e disabilitati ` +
      `${spenti ? 'sì' : 'NO'}, funzioni rifiutate ${rifiuta.map((r) => (r ? 'no' : 'sì')).join('/')}, ` +
      `camere dei tre piani invariate ${invariato ? 'sì' : 'NO'} (${esito(okMpr)})`
  )

  // --- uscita: stato di prima (1×1, la CR nel primo riquadro, nessuna sincronia) ------------
  exitMpr()
  await sleep(400)
  setStackLayout('1x1')
  await showSeriesInViewport('vp-1', cr.seriesInstanceUID)
  setActiveViewport('vp-1')
  if (strumentoPrima) setPrimaryTool(strumentoPrima)
  await sleep(300)
}

/**
 * La misura **disegnata** sul ripiego CPU che **segue** la rotazione: una `Length` nata a
 * orientamento 0°, poi ruotata di 90° per volta fino a tornare a 0° (quattro orientazioni), a
 * immagine dritta e specchiata. Due controlli distinti, a ogni mossa:
 * 1. **a qualunque dpr**, la linea SVG c'è, ha coordinate finite e coincide con la proiezione
 *    **pubblica** (`worldToCanvas` così com'è) che i tool usano per disegnarla: se non coincide,
 *    l'annotazione non segue la rotazione e il passo dà `FALLITO`;
 * 2. lo scarto dall'immagine (`Proiettore`, la posizione disegnata). Con dpr 1 le due proiezioni
 *    coincidono e vale lo stesso `FALLITO`. Con dpr ≠ 1 non coincidono per un difetto preesistente
 *    di Cornerstone sul CPU, indipendente dalla rotazione (le annotazioni usano `worldToCanvas`, che
 *    divide per il dpr, su un canvas in pixel CSS): lo scarto è un limite noto e si registra a parte.
 */
async function misuraCpuCaso(): Promise<{
  dpr: number
  casi: number
  scartoTool: number
  scartoImmagine: number
  ok: boolean
}> {
  const vp = vpDi(state.activeViewportId)
  const dpr = dprCorrente()
  setPrimaryTool('length')
  let scartoTool = 0
  let scartoImmagine = 0
  let casi = 0
  for (const specchiata of [false, true]) {
    await reimposta()
    if (specchiata) cliccaSu('btn-flip-h')
    await sleep(150)
    const pr = proiettore(vp)
    const a = pr.daCanvas([pr.w * 0.4, pr.h * 0.45])
    const b = pr.daCanvas([pr.w * 0.62, pr.h * 0.52])
    const prima = new Set((annotation.state.getAnnotations(LengthTool.toolName, vp.element) ?? []).map((x) => x.annotationUID))
    addMeasurement(LengthTool.toolName, state.activeViewportId, [], [a, b])
    await sleep(400)
    const mia = (annotation.state.getAnnotations(LengthTool.toolName, vp.element) ?? []).find((x) => !prima.has(x.annotationUID))
    for (let quarti = 0; quarti < 4; quarti++) {
      if (quarti > 0) {
        ruotaAttivo('destra')
        // Nessun render forzato delle annotazioni: devono seguire da sole, sull'evento di camera.
        await sleep(500)
      }
      const svg = lineaSvgDi(vp, mia?.annotationUID)
      const finita = !!svg && svg.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
      const pubblica = [vp.worldToCanvas(a) as P2, vp.worldToCanvas(b) as P2]
      const immagine = [pr.aCanvas(a), pr.aCanvas(b)]
      scartoTool = Math.max(scartoTool, finita ? Math.max(...svg!.map((p, i) => dist(p, pubblica[i]))) : Infinity)
      scartoImmagine = Math.max(scartoImmagine, finita ? Math.max(...svg!.map((p, i) => dist(p, immagine[i]))) : Infinity)
      casi++
    }
    if (mia?.annotationUID) annotation.state.removeAnnotation(mia.annotationUID)
    csToolsUtils.triggerAnnotationRenderForViewportIds([motoreDi(state.activeViewportId)])
  }
  await reimposta()
  const ok = scartoTool <= TOL_PX && (dpr !== 1 || scartoImmagine <= TOL_PX)
  return { dpr, casi, scartoTool, scartoImmagine, ok }
}

/**
 * Gli oracoli di verso, specchio, reset e zoom/pan sul ripiego CPU (senza WebGL). Il ripiego si
 * forza con `setUseCPURendering(true, false)` **prima** di ricostruire il layout: i viewport
 * nuovi nascono CPU (il costruttore legge `getShouldUseCPURendering`), quelli vecchi si
 * buttano. Si rimette il GPU alla fine e si ricostruisce di nuovo, comunque vada.
 */
async function scenarioCpu(ctUID: string): Promise<void> {
  // CS-AGGANCIO(30): `setUseCPURendering(true, false)` e un layout ricostruito danno viewport CPU, il costruttore legge `getShouldUseCPURendering` — verifica: `init.js`, `StackViewport.js` costruttore
  setUseCPURendering(true, false)
  const risultati: Array<{ nome: string; testo: string; ok: boolean }> = []
  let cpuAttivo = false
  let misura = { dpr: 1, casi: 0, scartoTool: NaN, scartoImmagine: NaN, ok: false }
  try {
    setStackLayout('1x1')
    await showSeriesInViewport('vp-1', ctUID)
    setActiveViewport('vp-1')
    await sleep(500)
    cpuAttivo = getShouldUseCPURendering()
    const verso0 = await versoCaso(false)
    const verso1 = await versoCaso(true)
    risultati.push({ nome: 'verso dritta', ...verso0 }, { nome: 'verso specchiata', ...verso1 })
    risultati.push({ nome: 'specchio', ...(await specchioCaso()) })
    const reset = await resetCaso()
    risultati.push({ nome: 'reset', ...reset })
    const zp = await zoomPanCaso()
    risultati.push({ nome: 'zoom e pan', ...zp })
    await reimposta()
    misura = await misuraCpuCaso()
  } finally {
    setUseCPURendering(false, false)
    setStackLayout('1x1')
    await showSeriesInViewport('vp-1', ctUID)
    setActiveViewport('vp-1')
    await sleep(300)
  }
  const gpuRipreso = !getShouldUseCPURendering()
  const ok = cpuAttivo && gpuRipreso && risultati.every((r) => r.ok)
  console.log(
    `ROTAZIONE-CPU: ripiego CPU attivo ${cpuAttivo ? 'sì' : 'NO'}, GPU ripreso ${gpuRipreso ? 'sì' : 'NO'}; ` +
      risultati.map((r) => `${r.nome} ${r.ok ? 'ok' : 'NO'} [${r.testo}]`).join('; ') +
      ` (${esito(ok)})`
  )
  // La misura disegnata. Prima riga: la linea SVG segue la proiezione pubblica dei tool, a qualunque
  // dpr (FALLITO se no; a dpr 1 anche la coincidenza con l'immagine). Seconda riga: lo scarto dall'immagine,
  // limite noto di Cornerstone a dpr ≠ 1, mai FALLITO.
  const px = (v: number): string => (Number.isFinite(v) ? `${r1(v)} px` : 'linea SVG assente o non finita')
  console.log(
    `ROTAZIONE-CPU-MISURA: dpr ${misura.dpr}, ${misura.casi} casi (4 orientazioni × dritta/specchiata), ` +
      `scarto massimo della linea SVG dalla proiezione pubblica dei tool ${px(misura.scartoTool)}` +
      `${misura.dpr === 1 ? `, dall'immagine ${px(misura.scartoImmagine)}` : ''} (${esito(misura.ok && misura.casi === 8)})`
  )
  console.log(
    misura.dpr === 1
      ? `ROTAZIONE-CPU-DPR: dpr 1, nessun limite noto da registrare (scarto dall'immagine ${px(misura.scartoImmagine)}, il giudizio è di ROTAZIONE-CPU-MISURA)`
      : `ROTAZIONE-CPU-DPR: dpr ${misura.dpr}, scarto massimo della linea SVG dall'immagine ${px(misura.scartoImmagine)}: limite noto preesistente di Cornerstone sul CPU a dpr ≠ 1 (le annotazioni dividono per il dpr su un canvas in pixel CSS), non dipende dalla rotazione e non è verificato qui`
  )
}
