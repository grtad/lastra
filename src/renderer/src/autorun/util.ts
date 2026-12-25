// Helper dell'autorun: funzioni pure o di sola lettura dello stato
// (sleep, esito, screenshot, eventi mouse sintetici, annotazioni costruite a mano, letture di
// camera, crosshair, MIP e sidebar). Nessuno stato proprio, nessun effetto all'importazione.
// Dipendenze ammesse: Cornerstone, viewer/* in sola lettura (engine, layout, tools, state).
import { tentativoInCorso } from '../viewer/tentativo-mpr'
import { cache, eventTarget, Enums as csEnums, type Types } from '@cornerstonejs/core'
import {
  annotation,
  utilities as csToolsUtils,
  CrosshairsTool,
  ToolGroupManager
} from '@cornerstonejs/tools'
import { getEngine, motoreDi } from '../viewer/engine'
import { MPR_IDS } from '../viewer/layout'
import { TG_MPR } from '../viewer/tools'
import { state } from '../viewer/state'

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// CS-AGGANCIO(20): annotazioni costruite a mano (`handles`, `textBox`, `cachedStats`) e `addAnnotation` — verifica: forma delle annotazioni di LengthTool/CobbAngleTool
export function addMeasurement(
  toolName: string,
  viewportId: string,
  canvasPoints: Array<[number, number]>,
  worldPoints?: Types.Point3[]
): void {
  const vp = getEngine().getViewport(viewportId) as Types.IStackViewport
  const camera = vp.getCamera()
  const points = worldPoints ?? canvasPoints.map((p) => vp.canvasToWorld(p as Types.Point2))
  const ann = {
    highlighted: false,
    invalidated: true,
    metadata: {
      toolName,
      viewPlaneNormal: camera.viewPlaneNormal,
      viewUp: camera.viewUp,
      FrameOfReferenceUID: vp.getFrameOfReferenceUID(),
      referencedImageId: vp.getCurrentImageId()
    },
    data: {
      handles: {
        points,
        activeHandleIndex: null,
        textBox: {
          hasMoved: false,
          worldPosition: [0, 0, 0],
          worldBoundingBox: {
            topLeft: [0, 0, 0],
            topRight: [0, 0, 0],
            bottomLeft: [0, 0, 0],
            bottomRight: [0, 0, 0]
          }
        }
      },
      label: '',
      cachedStats: {}
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  annotation.state.addAnnotation(ann as any, vp.element)
  csToolsUtils.triggerAnnotationRenderForViewportIds([motoreDi(viewportId)])
}

/**
 * Aspetta che la barra di stato soddisfi `prova`, fino a `ms`: il messaggio di fine MPR arriva dopo il ritorno di
 * `enterMpr` (1.4.1). Restituisce il testo che c'è alla fine, giusto o no: il giudizio resta al passo.
 */
export async function attendiBarra(prova: (testo: string) => boolean, ms = 10000): Promise<string> {
  const testo = (): string => document.getElementById('status-msg')?.textContent ?? ''
  const fine = performance.now() + ms
  while (!prova(testo()) && performance.now() < fine) await sleep(50)
  return testo()
}

/**
 * Aspetta il completamento del caricamento di un volume. Allo scadere del tempo **lo dichiara**
 * (riga `WAIT-VOLUME … (FALLITO)`, che il verificatore esterno riconosce) e risolve `false`:
 * prima risolveva in silenzio, e uno scenario che partiva con il volume a metà passava o falliva
 * per ragioni che nessun log diceva.
 */
export async function waitVolumeLoaded(volumeId: string, timeoutMs = 30000): Promise<boolean> {
  if (!(await volumeLetto(volumeId, timeoutMs))) return false
  // Letto non vuol dire arrivato: dalla 1.4.1 il volume va alla scheda a blocchi, e i tre piani si guardano alla fine.
  const fine = performance.now() + timeoutMs
  while (tentativoInCorso() && performance.now() < fine) await sleep(20)
  if (!tentativoInCorso()) return true
  console.log(`WAIT-VOLUME: timeout dopo ${timeoutMs} ms, il volume ${volumeId} non è arrivato alla scheda (FALLITO)`)
  return false
}

function volumeLetto(volumeId: string, timeoutMs: number): Promise<boolean> {
  // Un volume già completo in cache non emette più IMAGE_VOLUME_LOADING_COMPLETED: aspettarlo
  // era un'attesa piena di 30 s che nessuno vedeva (la prima esecuzione con il timeout dichiarato
  // l'ha mostrato su `scenarioMipEFinestra`, che rientra in MPR sulla stessa serie).
  if (cache.getVolume(volumeId)?.loadStatus?.loaded === true) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      eventTarget.removeEventListener(csEnums.Events.IMAGE_VOLUME_LOADING_COMPLETED, handler)
      console.log(`WAIT-VOLUME: timeout dopo ${timeoutMs} ms, il volume ${volumeId} non ha finito di caricare (FALLITO)`)
      resolve(false)
    }, timeoutMs)
    const handler = (evt: Event): void => {
      const detail = (evt as CustomEvent).detail as { volumeId?: string }
      if (!detail?.volumeId || detail.volumeId === volumeId) {
        clearTimeout(timer)
        eventTarget.removeEventListener(csEnums.Events.IMAGE_VOLUME_LOADING_COMPLETED, handler)
        resolve(true)
      }
    }
    eventTarget.addEventListener(csEnums.Events.IMAGE_VOLUME_LOADING_COMPLETED, handler)
  })
}

/**
 * Il trascinamento comune ai tre sotto: `mousedown` sull'elemento, dieci `mousemove` sul `document` a
 * 20 ms l'uno, `mouseup` sul `document`, poi 200 ms di attesa. `buttons` è la maschera di
 * `MouseEvent.buttons` fino al rilascio, che la azzera.
 * CS-AGGANCIO(21): `mousedown` sull'elemento, `mousemove`/`mouseup` sul `document` — verifica: `mouseDownListener.js`
 * Cornerstone aggancia il mousedown all'elemento e mousemove/mouseup al document.
 */
async function trascina(
  element: HTMLElement,
  button: number,
  buttons: number,
  clientX0: number,
  clientY0: number,
  dx: number,
  dy: number
): Promise<void> {
  const opts = { bubbles: true, button, buttons }
  element.dispatchEvent(new MouseEvent('mousedown', { ...opts, clientX: clientX0, clientY: clientY0 }))
  for (let i = 1; i <= 10; i++) {
    document.dispatchEvent(
      new MouseEvent('mousemove', {
        ...opts,
        clientX: Math.round(clientX0 + (dx * i) / 10),
        clientY: Math.round(clientY0 + (dy * i) / 10)
      })
    )
    await sleep(20)
  }
  document.dispatchEvent(
    new MouseEvent('mouseup', {
      ...opts,
      buttons: 0,
      clientX: Math.round(clientX0 + dx),
      clientY: Math.round(clientY0 + dy)
    })
  )
  await sleep(200)
}

/** Trascinamento verticale col tasto sinistro dal centro dell'elemento del viewport. */
export async function dragVertical(element: HTMLElement, dy: number): Promise<void> {
  const rect = element.getBoundingClientRect()
  return trascina(element, 0, 1, Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2), 0, dy)
}

/**
 * Trascinamento col tasto sinistro da un punto dato in coordinate client: il punto di partenza
 * decide cosa si afferra (centro o braccio del crosshair). Stesso meccanismo di dragVertical.
 */
export async function dragFrom(
  element: HTMLElement,
  clientX0: number,
  clientY0: number,
  dx: number,
  dy: number
): Promise<void> {
  return trascina(element, 0, 1, clientX0, clientY0, dx, dy)
}

/**
 * Trascinamento con un tasto diverso dal sinistro, da un punto in coordinate client: `buttons` è
 * la maschera di `MouseEvent.buttons` (2 destro = zoom, 4 centrale = pan, come i binding fissi di
 * `setupTools`). Cornerstone legge `buttons` al mousedown e sposta all'evento successivo oltre la
 * soglia di 3 px, quindi i dieci passi di `dragFrom` bastano. Stesso meccanismo dei due sopra
 * (CS-AGGANCIO(21)).
 */
export async function dragTasto(
  element: HTMLElement,
  buttons: 2 | 4,
  clientX0: number,
  clientY0: number,
  dx: number,
  dy: number
): Promise<void> {
  return trascina(element, buttons === 2 ? 2 : 1, buttons, clientX0, clientY0, dx, dy)
}

/**
 * Simula un motore con un fotogramma **bloccato in coda** (finestra occlusa, RAF sospeso): scrive
 * `_animationFrameSet` sul motore vero. Con `true` il motore non accoda più fotogrammi (`_render`
 * esce se il campo è già vero) finché non si rimette `false`; con `undefined` simula un campo
 * sparito dopo un aggiornamento della libreria. CS-AGGANCIO(24): stesso campo di `fotogrammaInCoda`.
 */
export function forzaFotogrammaInCoda(valore: boolean | undefined): void {
  const impl = (getEngine() as unknown as { _implementation: { _animationFrameSet?: boolean } })._implementation
  impl._animationFrameSet = valore
}

/** Un fotogramma del browser: il callback gira dopo quelli registrati prima (anche quello del motore). */
export const fotogramma = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()))

/** Camera di un viewport ridotta ai valori che il resize non deve cambiare (zoom, pan, orientamento). */
export function cameraDi(id: string): { parallelScale: number; focalPoint: number[]; normal: number[]; viewUp: number[] } {
  const cam = getEngine().getViewport(id).getCamera()
  return {
    parallelScale: cam.parallelScale ?? NaN,
    focalPoint: [...(cam.focalPoint ?? [NaN, NaN, NaN])],
    normal: [...(cam.viewPlaneNormal ?? [NaN, NaN, NaN])],
    viewUp: [...(cam.viewUp ?? [NaN, NaN, NaN])]
  }
}

export function stessaCamera(a: ReturnType<typeof cameraDi>, b: ReturnType<typeof cameraDi>): boolean {
  return (
    vicini(a.parallelScale, b.parallelScale, 1e-6) &&
    vettoriVicini(a.focalPoint, b.focalPoint) &&
    vettoriVicini(a.normal, b.normal) &&
    vettoriVicini(a.viewUp, b.viewUp)
  )
}

/**
 * La vista conserva punto al centro e orientamento, ma **non** la scala: è ciò che deve restare
 * quando una transizione di layout adatta il piano a una cella di forma diversa.
 */
export function stessaVista(a: ReturnType<typeof cameraDi>, b: ReturnType<typeof cameraDi>): boolean {
  return vettoriVicini(a.focalPoint, b.focalPoint) && vettoriVicini(a.normal, b.normal) && vettoriVicini(a.viewUp, b.viewUp)
}

/**
 * Lunghezza complessiva dei segmenti SVG (le linee del crosshair) disegnati in una cella,
 * separata nei due reperi: i segmenti più orizzontali che verticali e viceversa. Un totale
 * unico passerebbe anche con un repere solo.
 */
export function lunghezzaLinee(cell: Element): { totale: number; orizzontale: number; verticale: number } {
  const r = { totale: 0, orizzontale: 0, verticale: 0 }
  for (const l of cell.querySelectorAll('svg line')) {
    const n = (k: string): number => parseFloat(l.getAttribute(k) ?? 'NaN')
    const dx = n('x2') - n('x1')
    const dy = n('y2') - n('y1')
    const d = Math.hypot(dx, dy)
    if (!Number.isFinite(d)) continue
    r.totale += d
    if (Math.abs(dx) >= Math.abs(dy)) r.orizzontale += d
    else r.verticale += d
  }
  return r
}

export function celleMpr(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('#viewports .cell')]
}

export function celleVisibili(): string[] {
  return celleMpr()
    .filter((c) => !c.classList.contains('cell-offscreen'))
    .map((c) => c.dataset.viewportId ?? '?')
}

/**
 * Doppio clic sintetico sul `.vp` di una cella, con la sequenza che il browser produce davvero
 * (mousedown/mouseup, mousedown/mouseup, dblclick), tutto in bubbling. Con `spostamento` > 0
 * il secondo clic viene trascinato di tanti px prima del rilascio: è il "doppio clic sporco"
 * che il filtro di Cornerstone ferma in cattura. Uno spostamento **fra** i due clic a
 * tasto sollevato non basta: il `mousedown` successivo azzera `ignoreDoubleClick`
 * (`mouseDownListener.js:68`) e il dblclick passa.
 */
export function doppioClic(el: HTMLElement, x: number, y: number, spostamento = 0): void {
  const giu = { bubbles: true, button: 0, buttons: 1 }
  const su = { bubbles: true, button: 0, buttons: 0 }
  el.dispatchEvent(new MouseEvent('mousedown', { ...giu, clientX: x, clientY: y }))
  document.dispatchEvent(new MouseEvent('mouseup', { ...su, clientX: x, clientY: y }))
  el.dispatchEvent(new MouseEvent('mousedown', { ...giu, clientX: x, clientY: y, detail: 2 }))
  if (spostamento > 0) {
    el.dispatchEvent(new MouseEvent('mousemove', { ...giu, clientX: x + spostamento, clientY: y }))
  }
  document.dispatchEvent(
    new MouseEvent('mouseup', { ...su, clientX: x + spostamento, clientY: y, detail: 2 })
  )
  el.dispatchEvent(
    new MouseEvent('dblclick', { ...su, clientX: x + spostamento, clientY: y, detail: 2 })
  )
}

/** Punto a un quarto della cella: lontano dalla presa centrale e dalle linee del crosshair. */
export function quartoDi(el: HTMLElement): [number, number] {
  const r = el.getBoundingClientRect()
  return [Math.round(r.left + r.width / 4), Math.round(r.top + r.height / 4)]
}

export async function shot(name: string): Promise<void> {
  await sleep(150)
  // Doppio rAF: garantisce che un frame con lo stato DOM/GL corrente sia stato composto
  // prima della cattura (capturePage restituisce l'ultimo frame presentato)
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  await sleep(100)
  await window.api.autorunShot(name)
}

/** Stato del crosshair MPR: modo del tool nel gruppo e annotazioni/linee davvero disegnate. */
// CS-AGGANCIO(22): conteggio delle linee SVG del crosshair — verifica: `drawLine`/`drawHandles` in tools/drawingSvg
export function statoCrosshair(): { modo: string; annotazioni: number; linee: number } {
  const tg = ToolGroupManager.getToolGroup(TG_MPR)
  const modo = tg?.getToolOptions(CrosshairsTool.toolName)?.mode ?? 'assente'
  // Le annotazioni stanno per sistema di riferimento, non per viewport: interrogate da ogni
  // cella tornano tutte e tre ogni volta. Si contano per UID, una volta sola.
  const uids = new Set<string>()
  let linee = 0
  for (const id of MPR_IDS) {
    const cell = document.querySelector(`.cell[data-viewport-id="${id}"]`)
    const el = cell?.querySelector('.vp') as HTMLDivElement | null
    if (!el) continue
    for (const a of annotation.state.getAnnotations(CrosshairsTool.toolName, el) ?? []) {
      if (a.annotationUID) uids.add(a.annotationUID)
    }
    linee += cell?.querySelectorAll('svg line').length ?? 0
  }
  return { modo: String(modo), annotazioni: uids.size, linee }
}

/** Blend mode e spessore slab dei tre viewport MPR, per i controlli sul MIP a tre piani. */
export function statoMip(): { mip: number; slab: number[] } {
  let mip = 0
  const slab: number[] = []
  for (const id of MPR_IDS) {
    const vp = getEngine().getViewport(id) as Types.IVolumeViewport | undefined
    if (!vp) continue
    if (vp.getBlendMode() === csEnums.BlendModes.MAXIMUM_INTENSITY_BLEND) mip++
    slab.push(Math.round(vp.getSlabThickness() * 10) / 10)
  }
  return { mip, slab }
}

export function totalImages(): number {
  return [...state.seriesByUID.values()].reduce((n, s) => n + s.imageIds.length, 0)
}

export function biggestSeries(studyIndex: number): string | undefined {
  const study = state.studies[studyIndex]
  return study?.series.reduce((a, b) => (b.imageIds.length > a.imageIds.length ? b : a))
    .seriesInstanceUID
}

export const vicini = (a: number, b: number, tol = 1e-6): boolean => Math.abs(a - b) <= tol

export function vettoriVicini(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false
  return a.every((v, i) => vicini(v, b[i], 1e-6))
}

export const esito = (ok: boolean): string => (ok ? 'OK' : 'FALLITO')

/**
 * Indicatore di fedeltà di Cornerstone (dalla 5.17.0; CS-AGGANCIO 35, spento in `setup.ts`):
 * quanti riquadri `.vp` ci sono, quanti portano un `.fi-root` e se in `head` c'è il suo foglio
 * di stile. Con l'aggancio attivo devono essere zero e falso.
 */
export function statoFedelta(): { riquadri: number; indicatori: number; stile: boolean } {
  const riquadri = document.querySelectorAll('.vp')
  return {
    riquadri: riquadri.length,
    indicatori: document.querySelectorAll('.vp .fi-root').length,
    stile: !!document.head.querySelector('style[data-fidelity-indicator]')
  }
}

/**
 * Quanto chiede la barra superiore, piena, compatta e stretta, a prescindere dalla finestra (1.4.0): la soglia della
 * modalità compatta è un numero scritto a mano, come quella stretta, e un tasto o una parola in più la rendono falsa. La regola
 * `@media` si accende e si spegne per la durata della misura, senza un fotogramma.
 */
export function larghezzeBarra(): { testo: string; sta: boolean } {
  const regole = [...document.styleSheets].flatMap((f) => [...f.cssRules]).filter((r) => r instanceof CSSMediaRule)
  const con = (selettore: string): CSSMediaRule | undefined => regole.find((r) => [...r.cssRules].some((x) => x.cssText.startsWith(selettore)))
  const regola = con('.tb-group.secondary')
  const regolaStretta = con('#btn-more .tool-label')
  const barra = document.getElementById('topbar')
  if (!regola || !regolaStretta || !barra) return { testo: 'regole della barra non trovate', sta: false }
  const originale = regola.media.mediaText
  const originaleStretta = regolaStretta.media.mediaText
  const stile = barra.getAttribute('style')
  barra.style.position = 'absolute'
  barra.style.width = 'max-content'
  const misura = (media: string, mediaStretta: string): number => {
    regola.media.mediaText = media
    regolaStretta.media.mediaText = mediaStretta
    return Math.ceil(barra.getBoundingClientRect().width)
  }
  const piena = misura('not all', 'not all')
  const compatta = misura('all', 'not all')
  const stretta = misura('all', 'all')
  regola.media.mediaText = originale
  regolaStretta.media.mediaText = originaleStretta
  if (stile === null) barra.removeAttribute('style')
  else barra.setAttribute('style', stile)
  const px = (media: string): number => Number(/(\d+)px/.exec(media)?.[1])
  const [soglia, sogliaStretta] = [px(originale), px(originaleStretta)]
  return {
    testo: `piena ${piena} px sopra ${soglia}, compatta ${compatta} px sopra ${sogliaStretta}, stretta ${stretta} px`,
    sta: piena <= soglia + 1 && compatta <= sogliaStretta + 1 && stretta <= 1280
  }
}
