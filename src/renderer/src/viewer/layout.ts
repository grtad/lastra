import { Enums, type Types } from '@cornerstonejs/core'
import { ToolGroupManager } from '@cornerstonejs/tools'
import { dimenticaIdMotore, ENGINE_ID, getEngine, motoreDi, nuovoIdMotore, riusaIdMotore } from './engine'
import { provaChiusuraStudio } from './sessione-stato'
import { emit, setStatus, state } from './state'
import { noteStackPosition, showSeriesInViewport } from './display'
import { attachOverlays, riallineaOverlay, smontaOverlay, smontaOverlayDi } from '../ui/overlays'
import type { LayoutKind } from '../types'
import { runUi } from '../ui/async'
import { aggiornaFoto } from './foto-pile'
import { destroySyncs, withSyncsPaused } from './sync'
import { prepareMprExit, sciogliVolumiIncompleti, toggleMprFocus } from './mpr'
import { fotogrammaInCoda, rifiutaVolumiInRitardo } from './cs-compat'
import { diagMpr, zoomDeiPiani } from './diagnostica-mpr'
import { creaCodaTransizioni, type InfoEsecuzione } from './coda-transizioni'
import { TG_STACK } from './tools'
import { creaMessaggioVuoto } from '../ui/stato-vuoto'
import { t } from '../../../shared/testi'

export const MPR_IDS = ['mpr-axial', 'mpr-sagittal', 'mpr-coronal'] as const

const STACK_LAYOUTS: Record<Exclude<LayoutKind, 'mpr'>, string[]> = {
  '1x1': ['vp-1'],
  '1x2': ['vp-1', 'vp-2'],
  '2x2': ['vp-1', 'vp-2', 'vp-3', 'vp-4']
}

const GRID: Record<LayoutKind, string> = {
  '1x1': '1fr / 1fr',
  '1x2': '1fr / 1fr 1fr',
  '2x2': '1fr 1fr / 1fr 1fr',
  mpr: '1fr / 1fr 1fr 1fr'
}

function container(): HTMLElement {
  return document.getElementById('viewports') as HTMLElement
}

function createCell(viewportId: string, orientationLabel?: string): HTMLElement {
  const cell = document.createElement('div')
  cell.className = 'cell'
  cell.dataset.viewportId = viewportId

  const vp = document.createElement('div')
  vp.className = 'vp'
  // Cornerstone gestisce gli eventi mouse; il menu contestuale disturberebbe lo zoom col destro
  vp.oncontextmenu = (e) => e.preventDefault()
  cell.appendChild(vp)

  const ticks = document.createElement('div')
  ticks.className = 'ticks'
  for (let i = 0; i < 4; i++) ticks.appendChild(document.createElement('span'))
  cell.appendChild(ticks)

  for (const corner of ['tl', 'tr', 'bl', 'br']) {
    const ov = document.createElement('div')
    ov.className = `ov ov-${corner}`
    cell.appendChild(ov)
  }

  if (orientationLabel) {
    const tag = document.createElement('div')
    // `axial`/`sagittal`/`coronal` danno il colore del pallino: il piano si ricava dall'id.
    tag.className = `orient-tag ${viewportId.replace(/^mpr-/, '')}`
    tag.textContent = orientationLabel
    cell.appendChild(tag)
  }

  const hint = document.createElement('div')
  hint.className = 'drop-hint'
  hint.textContent = t('riquadro.trascinaQui')
  cell.appendChild(hint)

  if (viewportId === 'vp-1') cell.appendChild(creaMessaggioVuoto())

  cell.addEventListener('mousedown', () => setActiveViewport(viewportId))
  // CS-AGGANCIO(5): `mouseDownListener.js` ferma con stopImmediatePropagation il secondo clic trascinato (> 3 px o > 400 ms) — verifica: `ignoreDoubleClick` in tools/eventListeners/mouse
  // Doppio clic in bubbling: Cornerstone ascolta il `dblclick` in cattura sul figlio `.vp` e
  // ferma con stopImmediatePropagation quello che considera un trascinamento (secondo clic
  // mosso oltre 3 px o oltre 400 ms): è il filtro che si vuole (un doppio clic mosso è un
  // trascinamento, non una richiesta di piano singolo), quindi qui arrivano solo i doppi clic fermi.
  // Solo in MPR: nei layout a stack il doppio clic non fa nulla.
  cell.addEventListener('dblclick', () => {
    if (state.layout === 'mpr') toggleMprFocus(viewportId)
  })
  cell.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('text/series-uid') || state.layout === 'mpr') return
    e.preventDefault()
    cell.classList.add('drop-target')
  })
  cell.addEventListener('dragleave', () => cell.classList.remove('drop-target'))
  cell.addEventListener('drop', (e) => {
    e.preventDefault()
    cell.classList.remove('drop-target')
    const uid = e.dataTransfer?.getData('text/series-uid')
    if (uid && state.layout !== 'mpr') {
      setActiveViewport(viewportId)
      // Il rigetto di showSeriesInViewport non aveva nessuno che lo raccogliesse: una serie
      // trascinata su un viewport e non apribile (file revocato, disco espulso) lasciava il
      // riquadro vuoto e la barra di stato muta.
      runUi(t('azione.aperturaSerie'), () => showSeriesInViewport(viewportId, uid))
    }
  })

  return cell
}

// ---- Transizione di layout dell'MPR ---------------------------------------------------------------

/**
 * Stato di un piano prima di una transizione: la camera intera e lo zoom **relativo** (`getZoom()`:
 * rapporto fra la scala del fit della cella e la scala attuale). Il motore ridimensiona rimettendo la
 * camera **assoluta** di prima, ma rifà il fit sulla cella nuova: lo zoom relativo cambia da solo
 * (un piano a zoom 1 nella cella piccola passa a 0,33 in quella grande), e un gesto di zoom fatto lì
 * si propaga agli altri due piani come relativo. Si riscrive dunque lo zoom
 * relativo di prima: il piano si adatta alla cella nuova nella stessa proporzione, e il punto
 * anatomico al centro della vista resta al centro (il motore rimette il `focalPoint`).
 */
interface FotoPiano {
  camera: Types.ICamera
  zoom: number
}

/** Il fotogramma successivo del browser, con un ripiego a tempo se la finestra non ne produce. */
const prossimoFotogramma = (): Promise<void> =>
  new Promise((resolve) => {
    const ripiego = setTimeout(resolve, 100)
    requestAnimationFrame(() => {
      clearTimeout(ripiego)
      resolve()
    })
  })

const copia3 = (v: ArrayLike<number> | undefined): Types.Point3 =>
  [v?.[0] ?? NaN, v?.[1] ?? NaN, v?.[2] ?? NaN] as Types.Point3
const vicini3 = (a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined): boolean =>
  copia3(a).every((x, i) => Math.abs(x - copia3(b)[i]) <= 1e-6)

/** Foto dei piani MPR che hanno già il volume; con i volumi ancora da montare resta vuota. */
function fotografaMpr(): Map<string, FotoPiano> {
  const foto = new Map<string, FotoPiano>()
  const engine = getEngine()
  for (const id of MPR_IDS) {
    const vp = engine.getViewport(id) as Types.IVolumeViewport | undefined
    // CS-AGGANCIO(15): `getActors().length > 0` come "volume pronto" — senza actor non c'è fit né zoom da conservare
    if (!vp || vp.getActors().length === 0) continue
    const c = vp.getCamera()
    foto.set(id, {
      camera: {
        ...c,
        focalPoint: copia3(c.focalPoint),
        position: copia3(c.position),
        viewUp: copia3(c.viewUp),
        viewPlaneNormal: copia3(c.viewPlaneNormal)
      },
      zoom: vp.getZoom()
    })
  }
  return foto
}

/**
 * Rimette zoom relativo e orientamento di prima, **dopo** un `resize()` che ha rifatto il fit.
 * Il motore ha già riscritto la camera di prima (`keepCamera`); qui si riporta a posto solo ciò
 * che il reset da resize può aver spostato (`resetOrientation`: sui piani ruotati dal crosshair
 * rifà il fit sull'orientamento di partenza) e poi lo zoom relativo.
 */
function ripristinaMpr(foto: Map<string, FotoPiano>): void {
  const engine = getEngine()
  for (const [id, f] of foto) {
    const vp = engine.getViewport(id) as Types.IVolumeViewport
    const c = vp.getCamera()
    if (
      !vicini3(c.focalPoint, f.camera.focalPoint) ||
      !vicini3(c.viewUp, f.camera.viewUp) ||
      !vicini3(c.viewPlaneNormal, f.camera.viewPlaneNormal)
    ) {
      vp.setCamera({ focalPoint: f.camera.focalPoint, position: f.camera.position, viewUp: f.camera.viewUp })
    }
    vp.setZoom(f.zoom)
  }
}

/**
 * Il layout **voluto** dell'MPR: il piano in primo piano chiesto per ultimo (`null`: i tre piani).
 * Sta fuori dalla coda delle richieste: ogni richiesta (un doppio clic, un ridimensionamento)
 * segnala soltanto «c'è da applicare», e la transizione che gira applica **questo** valore. Per
 * questo un ridimensionamento arrivato mentre un piano singolo aspetta il fotogramma non può
 * cancellarlo (con un token condiviso fra le richieste succedeva).
 */
let focusVoluto: string | null = null
/** Ciò che le celle mostrano **adesso**: serve a non rimisurare le celle nascoste a ogni resize. */
let focusNelDom: string | null = null
/** Il piano che era in primo piano l'ultima volta: nome della riga di registro al ritorno ai tre piani. */
let pianoPrecedente = '-'
/** Numero dell'ultima transizione applicata: una verifica del canvas di una precedente sa di essere superata. */
let sequenza = 0

/** Esito dell'ultima transizione applicata, per l'autorun (`PIANO-SINGOLO-CAMPO-ASSENTE`). */
export interface EsitoTransizione {
  garantito: boolean
  motivo: string | null
  tentativi: number
  tipo: 'focus' | 'resize'
}
let ultimaTransizione: EsitoTransizione | null = null
export const ultimaTransizioneMpr = (): EsitoTransizione | null => ultimaTransizione

/**
 * La coda delle richieste di transizione (`coda-transizioni.ts`, con la sua logica spiegata e
 * provata in memoria da `npm run test:coda`): aspetta che il motore non abbia un fotogramma in
 * coda (CS-AGGANCIO(24)) e poi esegue **una** transizione, qualunque numero di richieste sia
 * arrivato nel frattempo. Dopo 50 attese a fotogramma (circa 0,8 s) la richiesta resta pendente
 * senza toccare il DOM e l'attesa passa a tempo (mezzo secondo), finché il motore non riprende.
 */
const coda = creaCodaTransizioni(
  {
    inCoda: () => fotogrammaInCoda(getEngine()),
    attendi: (lento) => (lento ? new Promise<void>((r) => setTimeout(r, 500)) : prossimoFotogramma()),
    ora: () => performance.now()
  },
  eseguiTransizione,
  {
    limiteAvviso: 50,
    inAttesaMotore: ({ attesi }) =>
      diagMpr('MPR-FOCUS', { esito: 'in-attesa-motore', tentativi: attesi, piano: focusVoluto ?? '-' })
  }
)

/**
 * Le transizioni in attesa si fermano e lo stato dell'MPR si azzera: i viewport e le celle a cui si
 * riferivano stanno per sparire, e una sessione MPR nuova parte a tre piani. La chiama
 * `teardownViewports`, cioè qualunque strada porti fuori dall'MPR o a un altro layout.
 */
export function annullaTransizioniMpr(): void {
  coda.annulla()
  focusVoluto = null
  focusNelDom = null
  pianoPrecedente = '-'
}

/** La misura (`WxH`) della cella del piano indicato, o del contenitore se `null`. */
function misuraCella(id: string | null): string {
  const el = id ? document.querySelector<HTMLElement>(`.cell[data-viewport-id="${id}"]`) : container()
  return el ? `${el.offsetWidth}x${el.offsetHeight}` : '-'
}

/**
 * Applica la transizione, **tutta in modo sincrono** (la coda la chiama subito dopo aver letto che il
 * motore è libero, senza attese in mezzo): foto dei piani (se la garanzia c'è), DOM del layout
 * voluto, `resize(false, true)` a synchronizer sospesi (che altrimenti propagherebbero il reset di
 * un piano agli altri prima che il motore ne abbia salvato la camera), ripristino dello zoom
 * relativo, un solo `renderViewports`. Il contesto della riga di registro si cattura qui, non dopo:
 * la verifica del canvas che segue può finire quando il layout è già cambiato un'altra volta.
 *
 * Senza garanzia (`info.garantito` falso: il campo del motore è sparito) il DOM e il resize si fanno
 * lo stesso ma lo zoom **non** si riscrive: riscritto su un riferimento che il resize potrebbe non
 * aver rifatto sarebbe peggio di niente, ed è il comportamento della 1.1.7.
 */
function eseguiTransizione(info: InfoEsecuzione): void {
  try {
    const engine = getEngine()
    const seq = ++sequenza
    const focus = focusVoluto
    const tipo: 'focus' | 'resize' = focus !== focusNelDom ? 'focus' : 'resize'
    const piano = tipo === 'focus' ? (focus ?? pianoPrecedente) : '-'
    const idCella = tipo === 'focus' ? piano : null
    const ids = [...MPR_IDS]
    const foto = info.garantito ? fotografaMpr() : new Map<string, FotoPiano>()
    const cellaPrima = misuraCella(idCella)
    const t0 = performance.now()
    let t1 = t0
    withSyncsPaused(() => {
      applicaFocus(focus)
      focusNelDom = focus
      t1 = performance.now()
      engine.resize(false, true)
      ripristinaMpr(foto)
    })
    const t2 = performance.now()
    // Anche i viewport fuori schermo: hanno dimensioni reali e il crosshair del piano visibile
    // legge le loro camere, che devono essere aggiornate.
    engine.renderViewports(ids)
    riallineaOverlay(ids)
    if (focus !== null) pianoPrecedente = focus
    ultimaTransizione = { garantito: info.garantito, motivo: info.motivo, tentativi: info.attesi, tipo }
    void verificaCanvas(seq, info.generazione, {
      tipo,
      piano,
      verso: tipo === 'focus' ? (focus === null ? 'ritorno ai tre piani' : 'piano singolo') : '-', // fuori catalogo: registro MPR-*
      // «ramo del fotogramma in coda incontrato»: sì se il motore ne aveva uno all'arrivo della
      // richiesta e la transizione ha dovuto aspettarlo (la 1.1.7 lo prendeva senza saperlo)
      ramoInCoda: info.attesi > 0,
      tentativi: info.attesi,
      garantito: info.garantito,
      motivo: info.motivo ?? '-',
      cellaPrima,
      cellaDopo: misuraCella(idCella),
      durataDomMs: t1 - t0,
      durataResizeMs: t2 - t1,
      attesaMs: info.attesaMs,
      zoomPrima: zoomDeiPiani(MPR_IDS, (id) => foto.get(id)?.zoom ?? null),
      zoomDopo: zoomDeiPiani(MPR_IDS, (id) => (engine.getViewport(id) as Types.IVolumeViewport | undefined)?.getZoom?.() ?? null),
      t2
    })
  } catch (err) {
    console.error('Transizione MPR:', err)
    setStatus(t('mpr.pianoSingoloErrore', { messaggio: (err as Error).message }), 'warn')
  }
}

/**
 * Il canvas dei piani visibili raggiunge la misura della cella al primo fotogramma disegnato: si
 * misura quanti ne servono, per il registro (`MPR-FOCUS`) e per la prova dell'autorun. Gira
 * **dopo** l'applicazione e non blocca la coda; il contesto della riga è quello catturato
 * all'applicazione. Se nel frattempo un'altra transizione si è applicata la riga lo dichiara
 * (`esito=superata`, senza affermazioni sul canvas); se l'MPR è stato chiuso non scrive niente.
 */
async function verificaCanvas(seq: number, gen: number, ctx: Record<string, string | number | boolean | null>): Promise<void> {
  const { t2, ...campi } = ctx
  let fotogrammi = 0
  let canvasOk = false
  let superata = false
  while (fotogrammi < 10 && !canvasOk) {
    await prossimoFotogramma()
    fotogrammi++
    if (gen !== coda.generazione()) return
    if (seq !== sequenza) {
      superata = true
      break
    }
    canvasOk = canvasDeiVisibiliOk()
  }
  diagMpr('MPR-FOCUS', {
    ...campi,
    esito: superata ? 'superata' : 'applicata',
    primoFotogrammaMs: canvasOk ? Number(campi.attesaMs) + performance.now() - Number(t2) : null,
    fotogrammi,
    canvasOk: superata ? null : canvasOk
  })
}

/** True se il canvas di ogni piano visibile ha la misura del suo elemento (alla scala del DPR). */
function canvasDeiVisibiliOk(): boolean {
  const dpr = window.devicePixelRatio || 1
  const celle = [...container().querySelectorAll<HTMLElement>('.cell:not(.cell-offscreen)')]
  return celle.every((c) => {
    const vp = getEngine().getViewport(c.dataset.viewportId ?? '') as Types.IViewport | undefined
    const el = vp?.element
    return !!vp && !!el && Math.abs(vp.canvas.width / dpr - el.clientWidth) <= 1 && Math.abs(vp.canvas.height / dpr - el.clientHeight) <= 1
  })
}

/**
 * Mostra una sola cella del layout corrente, o (null) le rimostra tutte. I viewport restano montati
 * e le celle nascoste vanno **fuori schermo con le dimensioni che avevano**, mai in `display:
 * none`: il CrosshairsTool disegna le linee del piano visibile con la diagonale e il centro degli
 * altri viewport, e a 0×0 le linee degenerano. Con le misure invariate il resize tocca il solo
 * piano in primo piano.
 * Il ResizeObserver osserva il contenitore, che non cambia: il resize va chiamato qui, e con i
 * synchronizer sospesi (`withSyncsPaused`, la stessa protezione di `watchResize`), perché il
 * resize di Cornerstone passa su tutti i viewport VTK con un reset+ripristino di camera che
 * emette CAMERA_MODIFIED (si sospendono invece di distruggerli e ricostruirli con
 * destroySyncs→rebuildSync, per poterlo fare anche a ogni tick del ResizeObserver senza
 * accumulare closure sugli elementi).
 * La cella che va in primo piano viene sempre ripulita (classe e misure inline): sostituendo
 * direttamente un piano con un altro, quello nuovo era fuori schermo un attimo prima.
 * Dalla 1.1.8 il cambio di misure è una **transizione** (`eseguiTransizione`) che conserva zoom
 * relativo e punto al centro dei tre piani, e non è più sincrona: questa funzione registra solo il
 * layout **voluto** e segnala la richiesta; il DOM si cambia quando il motore è libero, al più dopo
 * qualche fotogramma.
 */
// CS-AGGANCIO(4): il CrosshairsTool disegna le linee con la diagonale degli altri viewport, a 0×0 degenerano — verifica: `CrosshairsTool.js` `getDisplayedCanvasSize`/`canvasToWorld`
export function focusCell(focused: string | null): void {
  focusVoluto = focused
  coda.richiedi()
}

/**
 * Il solo cambio di DOM del piano singolo: classi, misure inline e griglia. Niente resize.
 * Con lo stesso piano già in primo piano non fa niente: un ridimensionamento della finestra non deve
 * rimisurare le celle nascoste, che tengono le misure di prima.
 */
function applicaFocus(focused: string | null): void {
  if (focused !== null && focused === focusNelDom) return
  const root = container()
  const cells = [...root.querySelectorAll<HTMLElement>('.cell')]
  if (focused !== null) {
    // Misure prese **prima** di toccare la griglia, tutte insieme (box-sizing: border-box,
    // quindi offsetWidth/Height rimessi come width/height danno la stessa misura).
    const sizes = new Map(cells.map((c) => [c, { w: c.offsetWidth, h: c.offsetHeight }]))
    for (const cell of cells) {
      if (cell.dataset.viewportId === focused) {
        cell.classList.remove('cell-offscreen')
        cell.style.width = ''
        cell.style.height = ''
        continue
      }
      const s = sizes.get(cell) as { w: number; h: number }
      cell.style.width = `${s.w}px`
      cell.style.height = `${s.h}px`
      cell.classList.add('cell-offscreen')
    }
    root.style.gridTemplate = '1fr / 1fr'
  } else {
    for (const cell of cells) {
      cell.classList.remove('cell-offscreen')
      cell.style.width = ''
      cell.style.height = ''
    }
    root.style.gridTemplate = GRID[state.layout]
  }
}

/** Spegne tutti i viewport correnti e li rimuove dai tool group. */
export function teardownViewports(): void {
  // Solo autorun (`-CHIUSURA-INCOMPLETA`): guasto all'inizio, prima che il DOM si svuoti.
  // Un colpo solo: il ritorno all'1×1 dopo la conferma riesce.
  if (provaChiusuraStudio.guastoTeardown) {
    provaChiusuraStudio.guastoTeardown = false
    throw new Error('guasto iniettato dalla prova') // fuori catalogo: solo per i test
  }
  // Una transizione in attesa non deve toccare le celle del layout che sta per nascere, e gli
  // aggiornamenti degli overlay in attesa e i loro riferimenti alle celle vanno via con loro.
  aggiornaFoto()
  annullaTransizioniMpr()
  smontaOverlay()
  // Prima i synchronizer, poi i viewport: smontarli dopo cerca elementi che non ci sono più.
  destroySyncs()
  // Qualunque strada porti via dall'MPR — pulsante di layout, chiusura, exitMpr — passa di
  // qui: il volume in caricamento, il crosshair e il MIP vanno chiusi **prima** che i viewport
  // spariscano, non ricostruiti a posteriori da chi si ricorda di farlo.
  const daMpr = state.layout === 'mpr'
  if (daMpr) prepareMprExit()
  const engine = getEngine()
  for (const vp of engine.getViewports()) {
    ToolGroupManager.getToolGroupForViewport(vp.id, ENGINE_ID)?.removeViewports(ENGINE_ID, vp.id)
    if (daMpr) rifiutaVolumiInRitardo(vp)
    engine.disableElement(vp.id)
    dimenticaIdMotore(vp.id)
  }
  if (daMpr) sciogliVolumiIncompleti()
  for (const stacca of staccaPosizione.values()) stacca.abort()
  staccaPosizione.clear()
  container().innerHTML = ''
}

/**
 * L'ascoltatore di `STACK_NEW_IMAGE` di ogni riquadro a stack montato, per posto: si stacca quando
 * il riquadro si smonta. L'elemento vecchio riceve ancora l'evento da una
 * `setStack` completata dopo lo smontaggio, e l'ascoltatore lo scriveva come posizione del posto,
 * che intanto mostra un'altra pila.
 * CS-AGGANCIO(55): l'evento parte dall'elemento del viewport smontato anche con l'id del motore nuovo.
 */
const staccaPosizione = new Map<string, AbortController>()

/**
 * Monta il riquadro a stack del posto `posto` sull'elemento `element` (già nel DOM): id del motore
 * nuovo, gruppo degli strumenti, overlay, ascoltatore della posizione. È il montaggio di un
 * riquadro di `setStackLayout`, e quello di `liberaRiquadro`.
 */
function montaRiquadroStack(posto: string, element: HTMLDivElement, idMotoreDaRiusare?: string): void {
  const idMotore = idMotoreDaRiusare !== undefined ? riusaIdMotore(posto, idMotoreDaRiusare) : nuovoIdMotore(posto)
  getEngine().enableElement({
    viewportId: idMotore,
    type: Enums.ViewportType.STACK,
    element,
    defaultOptions: { background: [0, 0, 0] as Types.Point3 }
  })
  ToolGroupManager.getToolGroup(TG_STACK)?.addViewport(idMotore, ENGINE_ID)
  attachOverlays(posto)
  // La passata di lettura segue chi guarda: se l'utente salta a metà pila, riparte da lì
  // invece di continuare l'ordine cominciato (vedi `viewer/series-loader.ts`).
  const stacca = new AbortController()
  staccaPosizione.get(posto)?.abort()
  staccaPosizione.set(posto, stacca)
  element.addEventListener(
    Enums.Events.STACK_NEW_IMAGE,
    (evt) => {
      const detail = (evt as CustomEvent<{ imageIdIndex?: number }>).detail
      if (typeof detail?.imageIdIndex === 'number') noteStackPosition(posto, detail.imageIdIndex)
    },
    { signal: stacca.signal }
  )
}

/** Costruisce le celle e restituisce gli elementi cornerstone per viewportId. */
export function buildCells(
  ids: readonly string[],
  layout: LayoutKind,
  orientationLabels?: Record<string, string>
): Map<string, HTMLDivElement> {
  const root = container()
  root.style.gridTemplate = GRID[layout]
  // Due attributi per il CSS: il layout (in MPR i dati scendono sotto il tag del piano) e se i
  // riquadri sono più d'uno (solo allora il riquadro attivo ha la cornice).
  root.dataset.layout = layout
  root.toggleAttribute('data-multi', ids.length > 1)
  const map = new Map<string, HTMLDivElement>()
  for (const id of ids) {
    const cell = createCell(id, orientationLabels?.[id])
    root.appendChild(cell)
    map.set(id, cell.querySelector('.vp') as HTMLDivElement)
  }
  return map
}

/** Imposta un layout a stack (1x1, 1x2, 2x2) ripristinando le serie già assegnate. */
export function setStackLayout(kind: Exclude<LayoutKind, 'mpr'>): void {
  montaPile(kind, (vpId, seriesUID) => runUi(t('azione.ripristinoSerie'), () => showSeriesInViewport(vpId, seriesUID)))
}

/** Il montaggio di `setStackLayout`; `mostra` rimette la serie in ogni riquadro che ne aveva una. */
export function montaPile(kind: Exclude<LayoutKind, 'mpr'>, mostra: (vpId: string, seriesUID: string) => void): void {
  teardownViewports()
  state.layout = kind
  state.previousLayout = kind
  state.mprSeriesUID = null

  const ids = STACK_LAYOUTS[kind]
  const elements = buildCells(ids, kind)
  for (const id of ids) montaRiquadroStack(id, elements.get(id) as HTMLDivElement)

  // Mantiene le assegnazioni dei viewport ancora presenti
  for (const [vpId, seriesUID] of [...state.assignments]) {
    if (ids.includes(vpId)) mostra(vpId, seriesUID)
    else state.assignments.delete(vpId)
  }

  if (!ids.includes(state.activeViewportId)) state.activeViewportId = ids[0]
  setActiveViewport(state.activeViewportId)
  emit('layout-changed', kind)
}

/**
 * Ricrea **il solo** riquadro a stack del posto `posto`, lasciando intatti gli altri
 * (immagine, finestra, camera, orientamento). Il viewport vecchio esce dal
 * gruppo e si disabilita, la cella si sostituisce con una nuova nello stesso punto della griglia, e
 * il riquadro si rimonta con un **id del motore nuovo** (una `setStack`
 * vecchia che riesce dopo trova un id che non esiste più). L'assegnazione del posto si toglie; chi
 * chiama rimostra una serie superstite con `showSeriesInViewport`. Nessun evento: lo annuncia chi
 * chiama, a riquadri tutti ricreati.
 */
export function liberaRiquadro(posto: string): void {
  if (state.layout === 'mpr') return
  const vecchia = container().querySelector<HTMLElement>(`.cell[data-viewport-id="${posto}"]`)
  if (!vecchia) return
  const engine = getEngine()
  const idVecchio = motoreDi(posto)
  smontaOverlayDi(posto)
  staccaPosizione.get(posto)?.abort()
  staccaPosizione.delete(posto)
  if (engine.getViewport(idVecchio)) {
    ToolGroupManager.getToolGroupForViewport(idVecchio, ENGINE_ID)?.removeViewports(ENGINE_ID, idVecchio)
    engine.disableElement(idVecchio)
  }
  if (!provaChiusuraStudio.senzaIdMotoreNuovo) dimenticaIdMotore(idVecchio)
  state.assignments.delete(posto)
  const nuova = createCell(posto)
  nuova.classList.toggle('active', posto === state.activeViewportId)
  vecchia.replaceWith(nuova)
  montaRiquadroStack(
    posto,
    nuova.querySelector('.vp') as HTMLDivElement,
    provaChiusuraStudio.senzaIdMotoreNuovo ? idVecchio : undefined
  )
}

export function setActiveViewport(viewportId: string): void {
  state.activeViewportId = viewportId
  for (const cell of container().querySelectorAll('.cell')) {
    cell.classList.toggle('active', (cell as HTMLElement).dataset.viewportId === viewportId)
  }
  emit('active-viewport-changed', viewportId)
}

/** Gli id di un layout a stack, nell'ordine in cui compaiono. */
export function stackViewportIds(kind: Exclude<LayoutKind, 'mpr'>): string[] {
  return STACK_LAYOUTS[kind]
}

export function currentViewportIds(): string[] {
  return state.layout === 'mpr' ? [...MPR_IDS] : stackViewportIds(state.layout)
}

/**
 * Richiesta di ridimensionamento dell'MPR (la stessa che il ResizeObserver fa partire): esportata
 * perché l'autorun possa produrre l'interleaving con un piano singolo pendente senza dipendere
 * dai tempi di un ResizeObserver vero.
 */
export function ridimensionaMpr(): void {
  coda.richiedi()
}

/** Aggancia il ridimensionamento della finestra al motore di rendering. */
export function watchResize(): void {
  let raf = 0
  const obs = new ResizeObserver(() => {
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(() => {
      try {
        // In MPR il ridimensionamento della finestra è la stessa transizione del piano singolo:
        // stesso difetto dello zoom relativo, stesso ramo del fotogramma in coda. Nei layout a stack resta
        // il resize di sempre, a synchronizer sospesi.
        if (state.layout === 'mpr') {
          ridimensionaMpr()
          return
        }
        withSyncsPaused(() => getEngine().resize(true, true))
      } catch {
        // engine non ancora pronto
      }
    })
  })
  obs.observe(container())
}
