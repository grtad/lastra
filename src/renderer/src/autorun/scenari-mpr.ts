// Scenari MPR dell'autorun: ingresso, crosshair, piano singolo, uscita
// dal pulsante di layout, finestra/MIP/reset/zoom (blocco 08, un solo scenario perché condivide
// `voiPrima`), MPR grezza e, dopo il piano singolo, la misura nata col mouse su un piano
// (MISURA-PIANO: gesto reale, la misura deve restare sul suo piano). Nessuno stato proprio,
// nessun effetto all'importazione.
import { cache, Enums as csEnums, utilities as csUtils, type Types } from '@cornerstonejs/core'
import {
  annotation,
  CrosshairsTool,
  SynchronizerManager,
  ToolGroupManager,
  utilities as csToolsUtils
} from '@cornerstonejs/tools'
import { getEngine } from '../viewer/engine'
import { MPR_IDS, setActiveViewport, setStackLayout } from '../viewer/layout'
import { enterMpr, exitMpr, resetMpr, setMipSlab, toggleMprFocus, volumeIdFor } from '../viewer/mpr'
import { applyPreset, toggleInvert } from '../viewer/presets'
import { setPrimaryTool, TG_MPR, TOOL_BY_KEY } from '../viewer/tools'
import { state } from '../viewer/state'
import { withSyncsPaused } from '../viewer/sync'
import { idAggiornatoriOverlay } from '../ui/overlays'
import {
  attendiBarra,
  sleep,
  esito,
  shot,
  waitVolumeLoaded,
  dragFrom,
  cameraDi,
  stessaCamera,
  stessaVista,
  lunghezzaLinee,
  celleMpr,
  celleVisibili,
  doppioClic,
  quartoDi,
  statoCrosshair,
  statoMip,
  vettoriVicini,
  statoFedelta
} from './util'
import {
  passoPianoSingoloZoom,
  passoPianoSingoloCicli,
  passoPianoSingoloObliquo,
  passoInterleaving,
  passoMotoreBloccato,
  passoCampoAssente,
  passoOracoloPan,
  passoOverlayESync,
  passoOverlayValori
} from './scenari-mpr-fluidita'

const LENGTH = TOOL_BY_KEY.length

/**
 * Presa del crosshair dal centro e dal braccio, con eventi mouse sintetici sull'assiale.
 * Il punto di partenza viene dalla proiezione di `toolCenter` sul canvas, non dal centro
 * dell'elemento: lo scostamento fra i due è nel log.
 */
export async function passoCrosshairCentro(): Promise<void> {
  const tool = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance(CrosshairsTool.toolName) as
    | CrosshairsTool
    | undefined
  if (!tool) {
    console.log('CROSSHAIR-CENTRO: tool assente nel gruppo MPR (FALLITO)')
    return
  }
  const engine = getEngine()
  const vpAx = engine.getViewport('mpr-axial')
  const vpSag = engine.getViewport('mpr-sagittal')
  const vpCor = engine.getViewport('mpr-coronal')
  const el = vpAx.element
  const rect = el.getBoundingClientRect()
  const fmt = (v: readonly number[]): string => v.map((x) => x.toFixed(2)).join(',')
  const sub = (a: readonly number[], b: readonly number[]): number[] => a.map((x, i) => x - b[i])
  const dot = (a: readonly number[], b: readonly number[]): number =>
    a.reduce((acc, x, i) => acc + x * b[i], 0)
  const norm = (a: readonly number[]): number => Math.hypot(...a)
  const focal = (vp: Types.IViewport): number[] => [...(vp.getCamera().focalPoint ?? [0, 0, 0])]
  const normale = (vp: Types.IViewport): number[] => [
    ...(vp.getCamera().viewPlaneNormal ?? [0, 0, 0])
  ]
  // Lettura di un gesto **diagonale** (40 px a destra e 40 in basso): spostamento di sagittale e
  // coronale scomposto lungo la rispettiva normale (e ortogonalmente), centro del tool e
  // annotazioni. La diagonale è ciò che distingue la presa centrale dal braccio: dal centro
  // devono muoversi entrambi i piani, dal braccio uno solo. Un gesto orizzontale non lo
  // direbbe, perché muoverebbe il solo sagittale in tutti e due i casi.
  const gesto = async (
    nome: string,
    x0: number,
    y0: number
  ): Promise<{ sag: number; sagOrto: number; cor: number; corOrto: number; centro: number; ann: number }> => {
    const centro0 = [...tool.toolCenter]
    const sag0 = focal(vpSag)
    const cor0 = focal(vpCor)
    await dragFrom(el, Math.round(x0), Math.round(y0), 40, 40)
    const scomponi = (vp: Types.IViewport, prima: number[]): [number, number] => {
      const d = sub(focal(vp), prima)
      const n = normale(vp)
      const lungo = dot(d, n)
      return [lungo, norm(sub(d, n.map((x) => x * lungo)))]
    }
    const [sag, sagOrto] = scomponi(vpSag, sag0)
    const [cor, corOrto] = scomponi(vpCor, cor0)
    const centro = norm(sub(tool.toolCenter, centro0))
    const ann = statoCrosshair().annotazioni
    console.log(
      `${nome}: sagittale ${sag.toFixed(2)} mm lungo la normale (ortogonale ${sagOrto.toFixed(3)}), ` +
        `coronale ${cor.toFixed(2)} mm lungo la normale (ortogonale ${corOrto.toFixed(3)}), ` +
        `centro ${centro.toFixed(2)} mm, annotazioni ${ann}/3`
    )
    return { sag, sagOrto, cor, corOrto, centro, ann }
  }

  // Centro: proiezione di toolCenter sul canvas dell'assiale, in coordinate client
  const cCanvas = vpAx.worldToCanvas(tool.toolCenter)
  const cx = rect.left + cCanvas[0]
  const cy = rect.top + cCanvas[1]
  const scostamento = Math.hypot(cCanvas[0] - rect.width / 2, cCanvas[1] - rect.height / 2)
  console.log(
    `CROSSHAIR-CENTRO: centro proiettato (${fmt(cCanvas)}) px, scostamento dal centro del canvas ` +
      `${scostamento.toFixed(1)} px, client (${Math.round(cx)},${Math.round(cy)})`
  )
  const c = await gesto('CROSSHAIR-CENTRO', cx, cy)
  const sagOk = Math.abs(c.sag) > 0.5 && c.sagOrto < 0.01
  const corOk = Math.abs(c.cor) > 0.5 && c.corOrto < 0.01
  console.log(
    `CROSSHAIR-CENTRO: sagittale mosso lungo la normale ${esito(sagOk)}, ` +
      `coronale mosso lungo la normale ${esito(corOk)}, centro cambiato ${esito(c.centro > 0.5)}, ` +
      `annotazioni ${esito(c.ann === 3)} (${esito(sagOk && corOk && c.centro > 0.5 && c.ann === 3)})`
  )
  await shot('04b-crosshair-centro')

  // Braccio: 60 px dal centro lungo la traccia del piano sagittale sull'assiale, che è la
  // direzione cross(normale assiale, normale sagittale) proiettata sul canvas. Le maniglie di
  // rotazione stanno a metà fra il buco e il bordo: la distanza dalla più vicina è nel log.
  const nAx = normale(vpAx)
  const nSag = normale(vpSag)
  const dir = [
    nAx[1] * nSag[2] - nAx[2] * nSag[1],
    nAx[2] * nSag[0] - nAx[0] * nSag[2],
    nAx[0] * nSag[1] - nAx[1] * nSag[0]
  ]
  const centroNuovo = [...tool.toolCenter]
  const c0 = vpAx.worldToCanvas(centroNuovo as Types.Point3)
  const c1 = vpAx.worldToCanvas(centroNuovo.map((x, i) => x + dir[i] * 10) as Types.Point3)
  const u = sub(c1, c0)
  const uLen = norm(u)
  const ux = u[0] / uLen
  const uy = u[1] / uLen
  const bx = c0[0] + 60 * ux
  const by = c0[1] + 60 * uy
  // CS-AGGANCIO(22): `rotationPoints` con forma runtime diversa dal .d.ts — verifica: `CrosshairsTool.js` `_computeRotationPoints`
  // A runtime rotationPoints è una tupla [mondo, viewport, canvasInizio, canvasFine] (il .d.ts
  // dice Point3[]): letta qui solo per misurare la distanza dalle maniglie.
  const annAx = (annotation.state.getAnnotations(CrosshairsTool.toolName, el) ?? []).find(
    (a) => (a.data as { viewportId?: string }).viewportId === 'mpr-axial'
  )
  const rotationPoints = ((annAx?.data.handles as { rotationPoints?: unknown[] } | undefined)
    ?.rotationPoints ?? []) as Array<[Types.Point3, unknown, Types.Point2, Types.Point2]>
  let maniglia = Infinity
  for (const rp of rotationPoints) {
    const h = vpAx.worldToCanvas(rp[0])
    maniglia = Math.min(maniglia, Math.hypot(h[0] - bx, h[1] - by))
  }
  console.log(
    `CROSSHAIR-BRACCIO: direzione canvas (${ux.toFixed(2)},${uy.toFixed(2)}), partenza ` +
      `(${bx.toFixed(1)},${by.toFixed(1)}) px, maniglia di rotazione più vicina ${maniglia.toFixed(1)} px`
  )
  const b = await gesto('CROSSHAIR-BRACCIO', rect.left + bx, rect.top + by)
  const bSagOk = Math.abs(b.sag) > 0.5 && b.sagOrto < 0.01
  const bCorFermo = Math.abs(b.cor) < 0.01 && b.corOrto < 0.01
  console.log(
    `CROSSHAIR-BRACCIO: sagittale mosso lungo la normale ${esito(bSagOk)}, ` +
      `coronale fermo ${esito(bCorFermo)}, maniglie evitate ${esito(maniglia > 9)}, ` +
      `annotazioni ${esito(b.ann === 3)} ` +
      `(${esito(bSagOk && bCorFermo && maniglia > 9 && b.ann === 3)})`
  )
}

// ---- Piano singolo in MPR -----------------------------------------------------------------

/**
 * Piano singolo in MPR. Va eseguito con l'MPR aperta e i crosshair
 * accesi, e lascia i tre piani visibili per i passi a valle. Criteri geometrici, non solo
 * "nessun errore": le linee del crosshair sul piano visibile devono attraversare il riquadro
 * (con `display: none` sarebbero a lunghezza zero) e la camera non deve muoversi per il resize.
 */
export async function passoPianoSingolo(): Promise<void> {
  const vpOf = (id: string): HTMLDivElement =>
    document.querySelector(`.cell[data-viewport-id="${id}"] .vp`) as HTMLDivElement
  const stato = (): string => document.getElementById('status-msg')?.textContent ?? ''
  const misure = (): Map<string, { w: number; h: number }> =>
    new Map(celleMpr().map((c) => [c.dataset.viewportId ?? '?', { w: c.offsetWidth, h: c.offsetHeight }]))
  const stesseMisure = (a: Map<string, { w: number; h: number }>, ids: string[]): boolean =>
    ids.every((id) => {
      const prima = a.get(id)
      const dopo = misure().get(id)
      return !!prima && !!dopo && prima.w === dopo.w && prima.h === dopo.h && dopo.w > 0 && dopo.h > 0
    })
  const gridDi = (): string => (document.getElementById('viewports') as HTMLElement).style.gridTemplate
  const residui = (): number =>
    celleMpr().filter((c) => c.classList.contains('cell-offscreen') || c.style.width !== '' || c.style.height !== '')
      .length
  const conActor = (): number =>
    MPR_IDS.filter((id) => (getEngine().getViewport(id) as Types.IVolumeViewport).getActors().length > 0).length

  const camPrima = new Map(MPR_IDS.map((id) => [id, cameraDi(id)]))
  const zoomDi = (id: string): number => (getEngine().getViewport(id) as Types.IVolumeViewport).getZoom()
  const zoomPrima = new Map(MPR_IDS.map((id) => [id, zoomDi(id)]))
  const misurePrima = misure()
  const gridPrima = gridDi()

  // (a) doppio clic fermo sul sagittale → da solo
  const [sx, sy] = quartoDi(vpOf('mpr-sagittal'))
  doppioClic(vpOf('mpr-sagittal'), sx, sy)
  await sleep(500)
  const visibiliA = celleVisibili()
  const vpSag = getEngine().getViewport('mpr-sagittal') as Types.IVolumeViewport
  const elSag = vpSag.element
  const diagonale = Math.hypot(elSag.clientWidth, elSag.clientHeight)
  const linee = lunghezzaLinee(elSag.closest('.cell') as Element)
  // Ogni repere per almeno metà del lato che attraversa: un totale unico passerebbe con un
  // repere solo.
  const lineeOk =
    linee.orizzontale > elSag.clientWidth / 2 && linee.verticale > elSag.clientHeight / 2
  const lineeA = linee.totale
  const camSagA = cameraDi('mpr-sagittal')
  const dpr = window.devicePixelRatio || 1
  const canvasOk =
    Math.abs(vpSag.canvas.width / dpr - elSag.clientWidth) <= 1 &&
    Math.abs(vpSag.canvas.height / dpr - elSag.clientHeight) <= 1
  // Il piano si adatta alla cella grande, quindi la scala assoluta cambia (è lo scopo); restano
  // lo zoom **relativo**, il punto al centro e l'orientamento.
  const vistaSagA = stessaVista(camPrima.get('mpr-sagittal') as ReturnType<typeof cameraDi>, camSagA)
  const zoomSagA = Math.abs(zoomDi('mpr-sagittal') / (zoomPrima.get('mpr-sagittal') as number) - 1) <= 0.01
  const statoA = stato()
  const aOk =
    visibiliA.length === 1 &&
    visibiliA[0] === 'mpr-sagittal' &&
    stesseMisure(misurePrima, ['mpr-axial', 'mpr-coronal']) &&
    state.activeViewportId === 'mpr-sagittal' &&
    state.mprFocusedViewportId === 'mpr-sagittal' &&
    conActor() === 3 &&
    lineeA > diagonale / 2 &&
    lineeOk &&
    vistaSagA &&
    zoomSagA &&
    canvasOk &&
    gridDi() === '1fr / 1fr' &&
    statoA.includes('Piano sagittale in primo piano')
  console.log(
    `PIANO-SINGOLO-A: visibili [${visibiliA.join(',')}], celle nascoste a misura invariata ` +
      `${esito(stesseMisure(misurePrima, ['mpr-axial', 'mpr-coronal']))} ` +
      `(${[...misure()].map(([id, m]) => `${id} ${m.w}×${m.h}`).join('; ')}), ` +
      `attivo ${state.activeViewportId}, flag ${state.mprFocusedViewportId}, actor ${conActor()}/3, ` +
      `linee crosshair sul sagittale ${lineeA.toFixed(0)} px su diagonale ${diagonale.toFixed(0)} ` +
      `(orizzontale ${linee.orizzontale.toFixed(0)} su ${elSag.clientWidth}, verticale ` +
      `${linee.verticale.toFixed(0)} su ${elSag.clientHeight}) ${esito(lineeA > diagonale / 2 && lineeOk)}, ` +
      `camera sagittale: punto al centro, normale e viewUp invariati ${esito(vistaSagA)}, zoom relativo ` +
      `${(zoomPrima.get('mpr-sagittal') as number).toFixed(3)} → ${zoomDi('mpr-sagittal').toFixed(3)} ${esito(zoomSagA)} ` +
      `(la scala assoluta cambia di proposito: il piano si adatta alla cella grande), ` +
      `canvas ${vpSag.canvas.width}×${vpSag.canvas.height} su elemento ${elSag.clientWidth}×${elSag.clientHeight} ` +
      `(dpr ${dpr}) ${esito(canvasOk)}, griglia "${gridDi()}", barra "${statoA}" (${esito(aOk)})`
  )
  await shot('04c-mpr-piano-singolo')

  // (b) sostituzione diretta con il coronale (chiamata diretta: le altre celle sono fuori schermo)
  toggleMprFocus('mpr-coronal')
  await sleep(300)
  const visibiliB = celleVisibili()
  const cellCor = vpOf('mpr-coronal').closest('.cell') as HTMLElement
  const corPulita = !cellCor.classList.contains('cell-offscreen') && cellCor.style.width === '' && cellCor.style.height === ''
  const bOk =
    visibiliB.length === 1 &&
    visibiliB[0] === 'mpr-coronal' &&
    corPulita &&
    state.activeViewportId === 'mpr-coronal' &&
    state.mprFocusedViewportId === 'mpr-coronal'
  console.log(
    `PIANO-SINGOLO-B: visibili [${visibiliB.join(',')}], coronale senza residui ${esito(corPulita)}, ` +
      `attivo ${state.activeViewportId}, flag ${state.mprFocusedViewportId} (${esito(bOk)})`
  )

  // (c) doppio clic fermo sul coronale → tre piani, camere come prima di (a)
  const [cx, cy] = quartoDi(vpOf('mpr-coronal'))
  doppioClic(vpOf('mpr-coronal'), cx, cy)
  await sleep(500)
  const visibiliC = celleVisibili()
  const camereC = MPR_IDS.map((id) => stessaCamera(camPrima.get(id) as ReturnType<typeof cameraDi>, cameraDi(id)))
  const lineeC = MPR_IDS.map((id) => lunghezzaLinee(vpOf(id).closest('.cell') as Element).totale)
  const statoC = stato()
  const cOk =
    visibiliC.length === 3 &&
    state.mprFocusedViewportId === null &&
    gridDi() === gridPrima &&
    residui() === 0 &&
    camereC.every(Boolean) &&
    stesseMisure(misurePrima, [...MPR_IDS]) &&
    lineeC.every((l) => l > 0) &&
    statoC === 'Tre piani'
  console.log(
    `PIANO-SINGOLO-C: visibili [${visibiliC.join(',')}], flag ${state.mprFocusedViewportId}, ` +
      `griglia "${gridDi()}" ${esito(gridDi() === gridPrima)}, residui ${residui()}, ` +
      `misure tornate ${esito(stesseMisure(misurePrima, [...MPR_IDS]))}, camere invariate ` +
      `${MPR_IDS.map((id, i) => `${id} ${esito(camereC[i])}`).join(', ')}, ` +
      `linee ${lineeC.map((l) => l.toFixed(0)).join('/')} px, barra "${statoC}" (${esito(cOk)})`
  )

  // (d) doppio clic "sporco": secondo clic trascinato di 10 px prima del rilascio → il filtro
  // di Cornerstone lo ferma in cattura e il layout non cambia. Lo strumento del sinistro
  // passa a "scorri" per la durata del gesto: il mousedown differito che il filtro emette
  // arriva allo strumento primario, e con una misura lascerebbe un'annotazione orfana.
  const toolPrima = state.activeTool
  setPrimaryTool('scroll')
  const flagPrimaD = state.mprFocusedViewportId
  const [dx, dy] = quartoDi(vpOf('mpr-sagittal'))
  doppioClic(vpOf('mpr-sagittal'), dx, dy, 10)
  await sleep(300)
  const visibiliD = celleVisibili()
  const dOk = visibiliD.length === 3 && state.mprFocusedViewportId === flagPrimaD && residui() === 0
  console.log(
    `PIANO-SINGOLO-D: doppio clic con trascinamento di 10 px, visibili [${visibiliD.join(',')}], ` +
      `flag ${state.mprFocusedViewportId} (atteso ${flagPrimaD}) (${esito(dOk)})`
  )
  if (toolPrima) setPrimaryTool(toolPrima)
  await sleep(200)

  console.log(`PIANO-SINGOLO: a ${esito(aOk)}, b ${esito(bOk)}, c ${esito(cOk)}, d ${esito(dOk)} (${esito(aOk && bOk && cOk && dOk)})`)
}

// ---- fine piano singolo ---------------------------------------------------------------------

// ---- Misura nata su un piano (CS-AGGANCIO(23)) --------------------------------------------

/**
 * MISURA-PIANO: una Length tracciata con un gesto reale sull'assiale e poi una sul sagittale, con
 * l'MPR aperta, devono restare disegnate solo sul piano di nascita anche quando gli altri due
 * piani passano per il loro primo punto (`CS-AGGANCIO(23)` in `viewer/cs-compat.ts`). Le misure di
 * `addMeasurement` sono costruite a mano e non passano da `getViewReference({points})`: solo un
 * gesto vero lo esercita. Conteggio per riquadro col metodo visibile/nascosto: gli elementi SVG
 * della cella con la misura visibile meno quelli con la misura nascosta (`setAnnotationVisibility`),
 * dopo un render. Misura ciò che l'utente vede, e non dipende né dal nome dei nodi SVG né dalla
 * funzione di filtro della libreria; il filtro (`filterAnnotationsForDisplay`) direbbe come decide
 * la libreria, non cosa viene disegnato.
 *
 * Lascia tutto com'era: le due misure tolte, le tre camere rimesse con `setCamera` dalle copie
 * di `getCamera`, strumento primario, riquadro attivo e centro del crosshair di prima (verificati
 * e riportati nella riga), nessuno screenshot. Va dopo il piano singolo, con i tre piani visibili.
 */
export async function passoMisuraPiano(): Promise<void> {
  const nome: Record<string, string> = { 'mpr-axial': 'assiale', 'mpr-sagittal': 'sagittale', 'mpr-coronal': 'coronale' }
  const nata: Record<string, string> = { 'mpr-axial': "sull'assiale", 'mpr-sagittal': 'sul sagittale', 'mpr-coronal': 'sul coronale' }
  const r4 = (v: number): number => Math.round(v * 1e4) / 1e4 + 0
  const vett = (v: ArrayLike<number> | null | undefined): string =>
    v ? `[${Array.from(v).map(r4).join(',')}]` : 'null'
  const engine = getEngine()
  const vps = (): Types.IVolumeViewport[] => MPR_IDS.map((id) => engine.getViewport(id) as Types.IVolumeViewport)
  const cella = (id: string): Element => document.querySelector(`.cell[data-viewport-id="${id}"]`) as Element
  const tool = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance(CrosshairsTool.toolName) as
    | CrosshairsTool
    | undefined
  if (!tool || state.layout !== 'mpr' || celleVisibili().length !== 3) {
    console.log('MISURA-PIANO: MPR a tre piani o crosshair assenti (FALLITO)')
    return
  }

  // Stato di prima, da riportare identico
  const toolPrima = state.activeTool
  const attivoPrima = state.activeViewportId
  const camPrima = vps().map((vp) => structuredClone(vp.getCamera()))
  const centroPrima = [...tool.toolCenter]
  const lengthDi = (): string[] =>
    (annotation.state.getAnnotations(LENGTH, vps()[0].element) ?? []).map((a) => a.annotationUID as string)
  const lengthPrima = lengthDi()

  // Le tre camere di prima, a synchronizer fermi (altrimenti lo zoom di una si propaga alle altre)
  const rimettiCamere = (): void =>
    withSyncsPaused(() =>
      vps().forEach((vp, i) => {
        vp.setCamera(camPrima[i])
        vp.render()
      })
    )
  const rendi = async (): Promise<void> => {
    csToolsUtils.triggerAnnotationRenderForViewportIds([...MPR_IDS])
    await sleep(450)
  }
  const cross = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ]
  const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

  // Una Length col gesto reale sul piano `nascita`; poi gli altri due piani per il suo primo punto
  const caso = async (nascita: (typeof MPR_IDS)[number]): Promise<{ testo: string; ok: boolean }> => {
    const iN = MPR_IDS.indexOf(nascita)
    const vpN = vps()[iN]
    const elN = vpN.element as HTMLDivElement
    const rect = elN.getBoundingClientRect()
    const nN = vpN.getCamera().viewPlaneNormal as number[]
    const centro = tool.toolCenter as Types.Point3
    const cc = vpN.worldToCanvas(centro)
    // Le due linee del crosshair sul riquadro: la traccia di ciascuno degli altri due piani
    const tracce = vps()
      .filter((_, i) => i !== iN)
      .map((vp) => {
        const d = cross(nN, vp.getCamera().viewPlaneNormal as number[])
        const c1 = vpN.worldToCanvas(centro.map((x, i) => x + d[i] * 10) as Types.Point3)
        const l = Math.hypot(c1[0] - cc[0], c1[1] - cc[1])
        return [(c1[0] - cc[0]) / l, (c1[1] - cc[1]) / l]
      })
    const lontano = (x: number, y: number): boolean =>
      Math.hypot(x - cc[0], y - cc[1]) >= 40 &&
      tracce.every((u) => Math.abs((x - cc[0]) * u[1] - (y - cc[1]) * u[0]) >= 40)
    const volume = cache.getVolume(vpN.getVolumeId())
    const dentro = (x: number, y: number): boolean => {
      if (!volume) return false
      const ijk = csUtils.transformWorldToIndex(volume.imageData, vpN.canvasToWorld([x, y]))
      return Number(volume.voxelManager?.getAtIJK(ijk[0], ijk[1], ijk[2])) > -500
    }
    // Gesto di 50 px a destra e 30 in basso, da un punto dentro l'anatomia e lontano dalle linee
    const [dx, dy] = [50, 30]
    const w = elN.clientWidth
    const h = elN.clientHeight
    const candidati: Array<[number, number]> = []
    for (let oy = -160; oy <= 160; oy += 20) for (let ox = -160; ox <= 160; ox += 20) candidati.push([w / 2 + ox, h / 2 + oy])
    candidati.sort((a, b) => Math.hypot(a[0] - w / 2, a[1] - h / 2) - Math.hypot(b[0] - w / 2, b[1] - h / 2))
    const partenza = candidati.find(([x, y]) =>
      [0, 0.25, 0.5, 0.75, 1].every((t) => {
        const px = x + dx * t
        const py = y + dy * t
        return px >= 10 && py >= 10 && px <= w - 10 && py <= h - 10 && lontano(px, py) && dentro(px, py)
      })
    )
    if (!partenza) return { testo: `Length ${nata[nascita]}: nessun punto adatto per il gesto`, ok: false }

    const prima = new Set((annotation.state.getAnnotations(LENGTH, elN) ?? []).map((a) => a.annotationUID))
    setPrimaryTool('length')
    await sleep(200)
    await dragFrom(elN, Math.round(rect.left + partenza[0]), Math.round(rect.top + partenza[1]), dx, dy)
    await sleep(300)
    const nuove = (annotation.state.getAnnotations(LENGTH, elN) ?? []).filter((a) => !prima.has(a.annotationUID))
    if (nuove.length !== 1) return { testo: `Length ${nata[nascita]}: create ${nuove.length} misure invece di 1`, ok: false }
    const ann = nuove[0]
    const uid = ann.annotationUID as string
    const vincolo = ann.metadata?.planeRestriction as
      | { inPlaneVector1?: ArrayLike<number> | null; inPlaneVector2?: ArrayLike<number> | null }
      | undefined
    const v1 = vincolo?.inPlaneVector1
    const v2 = vincolo?.inPlaneVector2

    // Gli altri due piani per il primo punto della misura, ognuno lungo la propria normale
    const p1 = ann.data.handles?.points?.[0] as number[]
    // Il gesto deve aver prodotto una misura vera: due punti finiti e distinti (un trascinamento
    // non arrivato lascerebbe una Length a lunghezza zero, disegnata lo stesso)
    const p2 = ann.data.handles?.points?.[1] as number[] | undefined
    const completa =
      !!p2 &&
      [...p1, ...p2].every((x) => Number.isFinite(x)) &&
      Math.hypot(p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]) > 1
    let perIlPunto = true
    // A synchronizer fermi: uno spostamento lungo la normale rimanda comunque zoom e pan al
    // gruppo, e il sagittale, che a questo punto ha lo zoom della cella grande, perderebbe il suo
    withSyncsPaused(() =>
      vps().forEach((vp, i) => {
        if (i === iN) return
        const cam = vp.getCamera()
        const n = cam.viewPlaneNormal as number[]
        const f = cam.focalPoint as number[]
        const pos = cam.position as number[]
        const d = dot([p1[0] - f[0], p1[1] - f[1], p1[2] - f[2]], n)
        vp.setCamera({
          focalPoint: [f[0] + n[0] * d, f[1] + n[1] * d, f[2] + n[2] * d] as Types.Point3,
          position: [pos[0] + n[0] * d, pos[1] + n[1] * d, pos[2] + n[2] * d] as Types.Point3
        })
        vp.render()
        const c2 = vp.getCamera()
        const resto = dot(
          [p1[0] - c2.focalPoint![0], p1[1] - c2.focalPoint![1], p1[2] - c2.focalPoint![2]],
          c2.viewPlaneNormal as number[]
        )
        if (Math.abs(resto) > 1e-3) perIlPunto = false
      })
    )
    await sleep(400)

    // Conteggio per riquadro: elementi SVG con la misura visibile meno quelli con la misura nascosta
    const conta = (): number[] => MPR_IDS.map((id) => cella(id).querySelectorAll('svg *').length)
    await rendi()
    const con = conta()
    annotation.visibility.setAnnotationVisibility(uid, false)
    await rendi()
    const senza = conta()
    annotation.visibility.setAnnotationVisibility(uid, true)
    const n = con.map((c, i) => c - senza[i])

    annotation.state.removeAnnotation(uid)
    rimettiCamere()
    await rendi()

    const altriZero = n.every((x, i) => i === iN || x === 0)
    const testo =
      `Length nata ${nata[nascita]} con vettori ${vett(v1)} e ${vett(v2)}, elementi SVG disegnati ` +
      MPR_IDS.map((id, i) => `${nome[id]} ${n[i]}`).join(', ')
    return { testo, ok: !!v1 && !!v2 && completa && perIlPunto && n[iN] > 0 && altriZero }
  }

  let esiti: Array<{ testo: string; ok: boolean }> = []
  let errore = ''
  try {
    esiti = [await caso('mpr-axial'), await caso('mpr-sagittal')]
  } catch (err) {
    errore = String(err)
  } finally {
    // Rimette tutto, anche dopo un errore: misure rimaste, camere, strumento, riquadro attivo
    for (const uid of lengthDi()) if (!lengthPrima.includes(uid)) annotation.state.removeAnnotation(uid)
    rimettiCamere()
    setPrimaryTool(toolPrima)
    if (state.activeViewportId !== attivoPrima) setActiveViewport(attivoPrima)
    await rendi()
  }
  await sleep(300)
  const camDopo = vps().map((vp) => structuredClone(vp.getCamera()))
  const comeCameraDi = (c: Types.ICamera): ReturnType<typeof cameraDi> => ({
    parallelScale: c.parallelScale ?? NaN,
    focalPoint: [...(c.focalPoint ?? [NaN, NaN, NaN])],
    normal: [...(c.viewPlaneNormal ?? [NaN, NaN, NaN])],
    viewUp: [...(c.viewUp ?? [NaN, NaN, NaN])]
  })
  const stessePos = (a: Types.ICamera, b: Types.ICamera): boolean =>
    !!a.position && !!b.position && vettoriVicini([...a.position], [...b.position])
  const ripristinate = MPR_IDS.every(
    (_, i) => stessaCamera(comeCameraDi(camPrima[i]), comeCameraDi(camDopo[i])) && stessePos(camPrima[i], camDopo[i])
  )
  const centroDopo = [...tool.toolCenter]
  const centroOk = centroDopo.every((v, i) => Math.abs(v - centroPrima[i]) <= 1e-3)
  const ch = statoCrosshair()
  const restoOk =
    ripristinate &&
    centroOk &&
    ch.annotazioni === 3 &&
    lengthDi().length === lengthPrima.length &&
    state.activeTool === toolPrima &&
    state.activeViewportId === attivoPrima
  const tutti = !errore && esiti.length === 2 && esiti.every((e) => e.ok) && restoOk
  console.log(
    `MISURA-PIANO: ${esiti.map((e) => e.testo).join('; ')}${errore ? `; errore ${errore}` : ''}; ` +
      `camere, centro del crosshair, strumento, riquadro attivo e misure ripristinati ${restoOk ? 'sì' : 'NO'} ` +
      `(${esito(tutti)})`
  )
}

// ---- fine misura nata su un piano -----------------------------------------------------------

/**
 * CROSSHAIR-COLORE: per ognuno dei tre piani il colore che
 * `getReferenceLineColor` restituisce deve coincidere con il token `--plane-*` calcolato, e
 * l'assiale deve avere linee con lo stroke del sagittale e del coronale (sono le due che disegna).
 * I colori si confrontano normalizzati in `rgb(r, g, b)`: `getPropertyValue` torna l'esadecimale
 * con spazi attorno, Cornerstone scrive nello stroke la stringa come la riceve, e il confronto
 * deve fallire solo per un colore diverso, mai per la scrittura.
 */
function passoCrosshairColore(): void {
  const tool = ToolGroupManager.getToolGroup(TG_MPR)?.getToolInstance(CrosshairsTool.toolName) as
    | (CrosshairsTool & { configuration: { getReferenceLineColor?: (id: string) => string | undefined } })
    | undefined
  const leggi = tool?.configuration.getReferenceLineColor
  if (!tool || !leggi) {
    console.log('CROSSHAIR-COLORE: tool o getReferenceLineColor assenti nel gruppo MPR (FALLITO)')
    return
  }
  const comeRgb = (c: string | undefined): string => {
    const t = (c ?? '').trim().toLowerCase()
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(t)
    if (hex) {
      const h = hex[1].length === 3 ? [...hex[1]].map((x) => x + x).join('') : hex[1]
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
      return `rgb(${r}, ${g}, ${b})`
    }
    const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(t)
    return rgb ? `rgb(${rgb[1]}, ${rgb[2]}, ${rgb[3]})` : `illeggibile "${t}"`
  }
  const stile = getComputedStyle(document.documentElement)
  const piani = [
    { nome: 'assiale', id: 'mpr-axial', token: '--plane-axial' },
    { nome: 'sagittale', id: 'mpr-sagittal', token: '--plane-sagittal' },
    { nome: 'coronale', id: 'mpr-coronal', token: '--plane-coronal' }
  ]
  const colori: Record<string, string> = {}
  for (const p of piani) {
    const dalTool = comeRgb(leggi(p.id))
    const dalToken = comeRgb(stile.getPropertyValue(p.token))
    colori[p.id] = dalToken
    console.log(
      `CROSSHAIR-COLORE: ${p.nome} tool ${dalTool}, token ${dalToken} ` +
        `(${esito(dalTool === dalToken && !dalToken.startsWith('illeggibile'))})`
    )
  }
  // Nell'assiale Cornerstone disegna le linee degli altri due piani, ognuna nel colore del suo
  const stroke = [
    ...(document.querySelectorAll('.cell[data-viewport-id="mpr-axial"] svg line') as NodeListOf<SVGLineElement>)
  ].map((l) => comeRgb(l.getAttribute('stroke') ?? ''))
  const haSag = stroke.includes(colori['mpr-sagittal'])
  const haCor = stroke.includes(colori['mpr-coronal'])
  console.log(
    `CROSSHAIR-COLORE: linee SVG nell'assiale con il colore del sagittale ${haSag ? 'sì' : 'no'}, ` +
      `del coronale ${haCor ? 'sì' : 'no'} (${esito(haSag && haCor)})`
  )
}

/**
 * Passi 04, 04b, 04c: ingresso in MPR con il piano singolo chiesto durante il caricamento,
 * crosshair di default, colore delle linee, strumento del sinistro, presa dal centro e dal braccio, piano singolo.
 * `geoPrima` è letta prima di `enterMpr`: il prima/dopo dimostra la passata di lettura. Lascia
 * l'MPR aperta con i tre piani visibili.
 */
export async function scenarioMprIngresso(): Promise<void> {
  const volumetric = [...state.seriesByUID.values()].find((s) => s.isVolumetric)
  if (volumetric) {
    // Con l'indice dal DICOMDIR la geometria qui è **stimata**: enterMpr deve leggere la
    // serie (passata di lettura) e solo dopo dare un giudizio. Il prima/dopo lo dimostra.
    const geoPrima = volumetric.geometry
    const fedeltaStack = statoFedelta()
    // Ingresso controllato: il doppio clic è
    // solo DOM e può arrivare con il volume ancora in lettura. Si mette il sagittale in
    // primo piano appena esistono le celle e si verifica che, a ingresso completato, il
    // riquadro attivo sia quello e non l'assiale; poi si torna ai tre piani per i passi a
    // valle, che partono da lì.
    const ingresso = enterMpr(volumetric.seriesInstanceUID)
    let attese = 0
    while (!document.querySelector('.cell[data-viewport-id="mpr-sagittal"]') && attese++ < 200) await sleep(50)
    const celleDurante = !!document.querySelector('.cell[data-viewport-id="mpr-sagittal"]')
    if (celleDurante) toggleMprFocus('mpr-sagittal')
    const flagDurante = state.mprFocusedViewportId
    await ingresso
    const attivoDopo = state.activeViewportId
    const flagDopo = state.mprFocusedViewportId
    const ingressoOk =
      celleDurante && flagDurante === 'mpr-sagittal' && flagDopo === 'mpr-sagittal' && attivoDopo === 'mpr-sagittal'
    console.log(
      `PIANO-SINGOLO-INGRESSO: piano singolo durante il caricamento (celle ${celleDurante ? 'sì' : 'no'}, ` +
        `flag ${flagDurante}), a ingresso completato attivo ${attivoDopo}, flag ${flagDopo} (${esito(ingressoOk)})`
    )
    if (state.mprFocusedViewportId !== null) toggleMprFocus('mpr-sagittal')
    // Il volume ha finito di caricare a piano singolo: il sagittale è stato adattato alla
    // cella grande e al ritorno ai tre piani conserva quello zoom (le camere non si
    // toccano). È il comportamento voluto per l'utente, che ha "Reimposta"; qui si reimposta
    // perché i passi a valle e lo screenshot 04-mpr partano dallo stato di sempre. A volume arrivato, o «MPR attiva»
    // coprirebbe in barra il messaggio di «Reimposta».
    await attendiBarra((b) => b.startsWith('MPR attiva'), 20_000)
    resetMpr()
    await sleep(300)
    const geoDopo = volumetric.geometry
    const entrato = state.layout === 'mpr'
    console.log(
      `MPR-DOPO-PASSATA: geometria ${geoPrima} → ${geoDopo}, ingresso ${entrato ? 'sì' : 'NO'} ` +
        `(${geoDopo === 'full' && entrato ? 'OK' : 'FALLITO'})`
    )
    await waitVolumeLoaded(volumeIdFor(volumetric.seriesInstanceUID))
    await sleep(1000)
    // FEDELTA-SPENTA (dalla 1.3.5, CS-AGGANCIO 35): né sullo stack di prima né sui tre piani MPR
    // l'indicatore di fedeltà di Cornerstone deve esistere.
    const fedeltaMpr = statoFedelta()
    const fedeltaOk =
      fedeltaStack.riquadri > 0 && fedeltaMpr.riquadri >= 3 &&
      fedeltaStack.indicatori === 0 && fedeltaMpr.indicatori === 0 && !fedeltaMpr.stile
    console.log(
      `FEDELTA-SPENTA: stack ${fedeltaStack.indicatori}/${fedeltaStack.riquadri} riquadri con indicatore, ` +
        `MPR ${fedeltaMpr.indicatori}/${fedeltaMpr.riquadri}, foglio di stile in head ${fedeltaMpr.stile ? 'sì' : 'no'} ` +
        `(${esito(fedeltaOk)})`
    )
    // I crosshair devono esserci **senza** che nessuno li abbia chiesti (Passive, di
    // default), con un'annotazione per piano e le linee disegnate in ogni cella.
    const ch = statoCrosshair()
    console.log(
      `CROSSHAIR-DEFAULT: modo ${ch.modo}, annotazioni ${ch.annotazioni}/3, linee ${ch.linee} ` +
        `(${esito(ch.modo === 'Passive' && ch.annotazioni === 3 && ch.linee >= 6)})`
    )
    // Le linee del crosshair portano i colori dei punti delle etichette dei piani: il colore che il
    // tool restituisce per piano, il token di tokens.css e lo stroke delle linee disegnate.
    passoCrosshairColore()
    // Il sinistro non cambia entrando in MPR: resta lo strumento scelto dall'utente (qui il
    // Cobb del passo 03), mai il crosshair, che non è più uno strumento del sinistro.
    const attivo = ToolGroupManager.getToolGroup(TG_MPR)?.getActivePrimaryMouseButtonTool()
    const atteso = state.activeTool ? TOOL_BY_KEY[state.activeTool] : undefined
    console.log(
      `CROSSHAIR-SINISTRO: strumento primario in MPR "${attivo}", atteso "${atteso}" ` +
        `(${esito(attivo === atteso && attivo !== CrosshairsTool.toolName)})`
    )
    await shot('04-mpr')

    // 04b — presa dal centro (crosshairs.ts): trascinando dal centro dell'assiale si spostano
    // insieme sagittale e coronale, ognuno lungo la propria normale; qui il gesto è
    // orizzontale, quindi si muove il sagittale e il coronale deve restare fermo. Dal braccio
    // sagittale, come prima, si muove il solo sagittale.
    await passoCrosshairCentro()

    // 04c — piano singolo: doppio clic su un piano, sostituzione, ritorno ai tre, doppio
    // clic sporco. Lascia i tre piani visibili per l'uscita e i passi a valle.
    await passoPianoSingolo()

    // 04c-bis — il difetto dello zoom a piano singolo come sequenza vera
    // (ingresso, zoom, pan, ritorno) su ognuno dei tre piani, con e senza un fotogramma in
    // coda; venti andate e ritorni; conteggio degli aggiornamenti degli overlay e delle
    // propagazioni a vuoto del synchronizer. Senza screenshot, a tre piani visibili.
    await passoPianoSingoloZoom()
    await passoPianoSingoloCicli()
    await passoPianoSingoloObliquo()
    await passoInterleaving()
    await passoMotoreBloccato()
    await passoCampoAssente()
    await passoOracoloPan()
    await passoOverlayESync()
    await passoOverlayValori()

    // 04d — misura nata col mouse su un piano: resta sul suo piano (CS-AGGANCIO(23)). Senza
    // screenshot e a stato riportato identico, dopo l'ultimo screenshot dell'MPR a tre piani.
    await passoMisuraPiano()
  }
}

/**
 * Uscita dall'MPR dal pulsante di layout, a piano singolo (MPR-USCITA-LAYOUT, PIANO-SINGOLO-E).
 * `syncPrima` copia il registro dei synchronizer prima di `setStackLayout('1x2')`: sono le istanze
 * che dopo devono risultare svuotate.
 */
export async function scenarioMprUscita(): Promise<void> {
  // Uscita dall'MPR dal pulsante di layout, senza exitMpr: deve chiudere tutto lo stesso
  // (crosshair Disabled, synchronizer tolti anche dal registro globale, MIP azzerato).
  // Le istanze (zoom/pan e VOI) si prendono prima, copiando il registro: il manager le toglie
  // comunque, ma `Synchronizer.destroy()` da solo lascerebbe un viewport su tre a bordo
  // (vedi destroySyncs), e il conteggio a zero non lo direbbe.
  // L'uscita avviene **con un piano in primo piano**: nessuna
  // uscita deve lasciare il flag acceso né celle fuori schermo, e con i tre piani già
  // visibili il controllo (e) non morderebbe. Va prima della lettura dei synchronizer,
  // perché la massimizzazione li ricostruisce.
  if (state.layout === 'mpr') {
    toggleMprFocus('mpr-axial')
    await sleep(300)
  }
  const syncPrima = [...SynchronizerManager.getAllSynchronizers()]
  // Precondizione: "svuotato" ha senso solo se prima erano pieni, con i tre MPR_IDS esatti
  // sia come sorgenti sia come target.
  const idsDi = (v: Array<{ viewportId: string }>): string => v.map((x) => x.viewportId).sort().join(',')
  const attesi = [...MPR_IDS].sort().join(',')
  const collegati = syncPrima.filter(
    (s) => idsDi(s.getSourceViewports()) === attesi && idsDi(s.getTargetViewports()) === attesi
  ).length
  // Un gesto aperto al momento dell'uscita: uno zoom e subito il cambio
  // di layout. `prepareMprExit` lo chiude con `esito=interrotto` nel registro invece di lasciarlo
  // al timer, quando un rientro rapido mescolerebbe eventi e contesto di due sessioni.
  {
    const vpAx = getEngine().getViewport('mpr-axial') as Types.IVolumeViewport
    vpAx.setZoom(vpAx.getZoom() * 1.2)
    vpAx.render()
  }
  setStackLayout('1x2')
  // Dopo il teardown gli aggiornatori degli overlay sono solo quelli del layout nuovo.
  {
    const ids = idAggiornatoriOverlay()
    console.log(
      `OVERLAY-SMONTAGGIO: aggiornatori dopo l'uscita dall'MPR [${ids.join(',')}] (atteso [vp-1,vp-2], nessun riquadro MPR trattenuto) ` +
        `(${esito(ids.join(',') === 'vp-1,vp-2')})`
    )
  }
  {
    const modo = ToolGroupManager.getToolGroup(TG_MPR)?.getToolOptions(CrosshairsTool.toolName)?.mode
    const registrati = SynchronizerManager.getAllSynchronizers().length
    const svuotati = syncPrima.filter(
      (s) => s.getSourceViewports().length === 0 && s.getTargetViewports().length === 0
    ).length
    console.log(
      `MPR-USCITA-LAYOUT: crosshair ${modo}, synchronizer registrati ${registrati}, ` +
        `collegati prima ai tre piani ${collegati}/${syncPrima.length}, ` +
        `svuotati ${svuotati}/${syncPrima.length} (attesi 2), MIP ${state.mipThicknessMm} ` +
        `(${esito(
          modo === 'Disabled' &&
            registrati === 0 &&
            syncPrima.length === 2 &&
            collegati === syncPrima.length &&
            svuotati === syncPrima.length &&
            state.mipThicknessMm === null
        )})`
    )
    // (e) del piano singolo: l'uscita a piano singolo azzera il flag e non
    // lascia celle fuori schermo né misure inline nel layout a stack.
    const residuiUscita = [...document.querySelectorAll<HTMLElement>('#viewports .cell')].filter(
      (c) => c.classList.contains('cell-offscreen') || c.style.width !== '' || c.style.height !== ''
    ).length
    const grigliaUscita = (document.getElementById('viewports') as HTMLElement).style.gridTemplate
    console.log(
      `PIANO-SINGOLO-E: uscita da piano singolo, flag ${state.mprFocusedViewportId}, celle residue ` +
        `${residuiUscita}, griglia "${grigliaUscita}" (${esito(
          state.mprFocusedViewportId === null && residuiUscita === 0 && grigliaUscita === '1fr / 1fr 1fr'
        )})`
    )
  }
}

/**
 * Passi 08 e 17, un solo scenario perché condividono `voiPrima`: finestra trascinata col
 * WindowLevel sull'assiale (WL-SYNC), preset, inversione, MIP 20 mm sui tre piani, reset che deve
 * riportare il VOI letto prima del trascinamento (WL-RESET) e togliere il MIP (MIP-RESET), zoom
 * sincronizzato (ZOOM-SYNC).
 */
export async function scenarioMipEFinestra(): Promise<void> {
  // 08 — MIP a slab sui tre piani MPR insieme, poi il reset che deve toglierlo davvero
  const volumetric2 = [...state.seriesByUID.values()].find((s) => s.isVolumetric && s.imageIds.length > 10)
  if (volumetric2) {
    await enterMpr(volumetric2.seriesInstanceUID)
    await waitVolumeLoaded(volumeIdFor(volumetric2.seriesInstanceUID))
    await sleep(600)

    // 08a — la finestra è una proprietà della ricostruzione: trascinata col WindowLevel
    // sull'assiale (dy muove il centro) deve arrivare uguale su sagittale e coronale, e
    // restare uguale dopo preset, inversione e reset.
    type Voi = { lower: number; upper: number; invert: boolean }
    const letturaVoi = (): Voi[] =>
      MPR_IDS.map((id) => {
        const p = (getEngine().getViewport(id) as Types.IVolumeViewport).getProperties()
        return {
          lower: p?.voiRange?.lower ?? NaN,
          upper: p?.voiRange?.upper ?? NaN,
          invert: p?.invert ?? false
        }
      })
    const voiUniformi = (v: Voi[]): boolean =>
      v.length === 3 &&
      v.every(
        (x) =>
          Math.abs(x.lower - v[0].lower) <= 1 &&
          Math.abs(x.upper - v[0].upper) <= 1 &&
          x.invert === v[0].invert
      )
    const voiTesto = (v: Voi[]): string =>
      v.map((x) => `${Math.round(x.lower)}..${Math.round(x.upper)}${x.invert ? ' inv' : ''}`).join(' | ')
    const toolPrima = state.activeTool
    setPrimaryTool('wwwc')
    const voiPrima = letturaVoi()
    // Si parte da un quarto della cella, non dal centro: lì c'è la presa centrale del
    // crosshair (crosshairs.ts), e sulle due linee la loro prossimità a 6 px. Un mousedown
    // catturato dal crosshair sposterebbe i piani invece di finestrare.
    const elAx = getEngine().getViewport('mpr-axial').element
    const rAx = elAx.getBoundingClientRect()
    await dragFrom(elAx, Math.round(rAx.left + rAx.width / 4), Math.round(rAx.top + rAx.height / 4), 0, 150)
    const voiDopo = letturaVoi()
    const cambiato =
      Math.abs(voiDopo[0].lower - voiPrima[0].lower) > 1 || Math.abs(voiDopo[0].upper - voiPrima[0].upper) > 1
    console.log(
      `WL-SYNC: prima ${voiTesto(voiPrima)}, dopo il trascinamento ${voiTesto(voiDopo)}, ` +
        `cambiato ${cambiato ? 'sì' : 'no'} (${esito(cambiato && voiUniformi(voiDopo))})`
    )
    setPrimaryTool(toolPrima)
    applyPreset('bone')
    const voiPreset = letturaVoi()
    console.log(`WL-PRESET: ${voiTesto(voiPreset)} (${esito(voiUniformi(voiPreset))})`)
    toggleInvert()
    const voiInvert = letturaVoi()
    console.log(
      `WL-INVERT: ${voiTesto(voiInvert)} (${esito(voiUniformi(voiInvert) && voiInvert.every((x) => x.invert))})`
    )
    toggleInvert()
    setMipSlab(20)
    await sleep(800)
    const conMip = statoMip()
    const badge = [...document.querySelectorAll('.cell[data-viewport-id^="mpr-"] .ov-tr')].filter((el) =>
      el.textContent?.includes('MIP 20 mm')
    ).length
    console.log(
      `MIP-TRE-PIANI: blend ${conMip.mip}/3, slab ${conMip.slab.join('/')}, badge ${badge}/3, ` +
        `stato ${state.mipThicknessMm} (${esito(
          conMip.mip === 3 && conMip.slab.every((t) => t === 20) && badge === 3 && state.mipThicknessMm === 20
        )})`
    )
    await shot('08-mip-slab')

    // Il reset in MPR deve riportare COMPOSITE su tutti e tre: resetProperties() da solo
    // lascia il blend in MIP (è il difetto che ha motivato resetMpr).
    resetMpr()
    await sleep(500)
    // Uniformi non basta: tre piani rimasti sul preset osso sarebbero uniformi. Il reset deve
    // riportare il VOI di default letto prima del trascinamento.
    const voiReset = letturaVoi()
    const tornato = voiReset.every(
      (x, i) => Math.abs(x.lower - voiPrima[i].lower) <= 1 && Math.abs(x.upper - voiPrima[i].upper) <= 1
    )
    console.log(
      `WL-RESET: ${voiTesto(voiReset)}, tornato al default ${voiTesto(voiPrima)} ${esito(tornato)} ` +
        `(${esito(voiUniformi(voiReset) && voiReset.every((x) => !x.invert) && tornato)})`
    )
    const dopoReset = statoMip()
    const badgeDopo = [...document.querySelectorAll('.cell[data-viewport-id^="mpr-"] .ov-tr')].filter((el) =>
      el.textContent?.includes('MIP')
    ).length
    console.log(
      `MIP-RESET: blend MIP ${dopoReset.mip}/3, slab ${dopoReset.slab.join('/')}, badge ${badgeDopo}, ` +
        `stato ${state.mipThicknessMm} (${esito(
          dopoReset.mip === 0 && dopoReset.slab.every((t) => t < 1) && badgeDopo === 0 && state.mipThicknessMm === null
        )})`
    )

    // 17 — zoom sull'assiale che si riflette su sagittale e coronale, senza ciclo di eventi
    const vpAx = getEngine().getViewport('mpr-axial') as Types.IVolumeViewport
    let cameraEventi = 0
    const conta = (): void => {
      cameraEventi++
    }
    for (const id of MPR_IDS) {
      getEngine().getViewport(id).element.addEventListener(csEnums.Events.CAMERA_MODIFIED, conta)
    }
    vpAx.setZoom(2)
    vpAx.render()
    await sleep(800)
    for (const id of MPR_IDS) {
      getEngine().getViewport(id).element.removeEventListener(csEnums.Events.CAMERA_MODIFIED, conta)
    }
    const zoomDi = (id: string): number =>
      Math.round((getEngine().getViewport(id) as Types.IVolumeViewport).getZoom() * 100) / 100
    const zs = zoomDi('mpr-sagittal')
    const zc = zoomDi('mpr-coronal')
    const zoomOk = Math.abs(zs - 2) < 0.1 && Math.abs(zc - 2) < 0.1
    console.log(
      `ZOOM-SYNC: assiale ${zoomDi('mpr-axial')} sagittale ${zs} coronale ${zc}, ` +
        `${cameraEventi} CAMERA_MODIFIED in 800 ms (${esito(zoomOk && cameraEventi < 30)})`
    )
    await shot('17-mpr-zoom-sync')
  }
}

/**
 * Ingresso in MPR su una serie **grezza** (`mprQuality: 'coarse'`): badge attenuato in sidebar,
 * ingresso riuscito, avviso nella barra di stato e overlay persistente nei tre riquadri, uscita
 * dal pulsante che riporta al layout di prima. Senza una serie grezza fra quelle caricate il
 * passo lo dice e non fallisce: i dataset sintetici generati da una versione vecchia di
 * `npm run make-testdata` non la portano.
 */
export async function passoMprGrezza(): Promise<void> {
  const grezza = [...state.seriesByUID.values()].find((s) => s.isVolumetric && s.complete && s.mprQuality === 'coarse')
  if (!grezza) {
    console.log('MPR-GREZZA: nessuna serie grezza fra quelle caricate (saltato: rigenerare testdata)')
    return
  }
  const badge = document.querySelector<HTMLElement>(
    `.series-item[data-series-uid="${grezza.seriesInstanceUID}"] .badge-mpr`
  )
  const badgeOk = badge?.classList.contains('badge-mpr-grezza') === true && badge.textContent === 'MPR'
  const layoutPrima = state.layout
  await enterMpr(grezza.seriesInstanceUID)
  const entrato = state.layout === 'mpr' && state.mprSeriesUID === grezza.seriesInstanceUID
  if (entrato) await waitVolumeLoaded(volumeIdFor(grezza.seriesInstanceUID))
  await sleep(600)
  const stato = document.getElementById('status-msg')
  const statoOk = (stato?.textContent ?? '').includes('bassa risoluzione') && stato?.classList.contains('warn') === true
  const overlay = [...document.querySelectorAll('.cell[data-viewport-id^="mpr-"] .ov-tr')].filter((el) =>
    el.textContent?.includes('BASSA RISOLUZIONE')
  ).length
  await shot('10a-mpr-grezza')
  exitMpr()
  await sleep(400)
  const uscito = state.layout === layoutPrima && state.mprSeriesUID === null
  console.log(
    `MPR-GREZZA: "${grezza.seriesDescription}" (${grezza.imageIds.length} img, ${grezza.mprNote}): badge ${
      badgeOk ? 'attenuato' : 'NO'
    }, ingresso ${entrato ? 'sì' : 'NO'}, stato ${statoOk ? 'avvisa' : 'NO'}, overlay ${overlay}/3, ` +
      `uscita ${uscito ? 'ok' : 'NO'} (${esito(badgeOk && entrato && statoOk && overlay === 3 && uscito)})`
  )
}
