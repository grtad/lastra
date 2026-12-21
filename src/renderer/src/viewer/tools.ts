import { eventTarget, utilities as csUtils } from '@cornerstonejs/core'
import {
  addTool,
  AngleTool,
  cancelActiveManipulations,
  CobbAngleTool,
  CrosshairsTool,
  Enums as csToolsEnums,
  LengthTool,
  PanTool,
  ProbeTool,
  ReferenceLinesTool,
  StackScrollTool,
  ToolGroupManager,
  WindowLevelTool,
  ZoomTool
} from '@cornerstonejs/tools'
import { utilities as csToolsUtils } from '@cornerstonejs/tools'
import type { Types } from '@cornerstonejs/tools'
import { LastraCrosshairsTool } from './crosshairs'
import { LastraStackScrollTool } from './stack-scroll'
import {
  annullaDisegniRimasti,
  azzeraStatoStrumenti,
  perOgniStrumento,
  rinnovaRicalcoliDifferiti,
  vincolaMisuraAlPianoDiNascita
} from './cs-compat'
import { getEngine, motoreDi } from './engine'
import { svuotaSospese } from './appartenenza'
import { provaChiusura, provaChiusuraStudio } from './sessione-stato'
import { emit, getSeries, setStatus, state, type ToolKey } from './state'
import { t } from '../../../shared/testi'

const { MouseBindings } = csToolsEnums

export const TG_STACK = 'tg-stack'
export const TG_MPR = 'tg-mpr'

export const TOOL_BY_KEY: Record<ToolKey, string> = {
  scroll: StackScrollTool.toolName,
  wwwc: WindowLevelTool.toolName,
  pan: PanTool.toolName,
  zoom: ZoomTool.toolName,
  length: LengthTool.toolName,
  angle: AngleTool.toolName,
  cobb: CobbAngleTool.toolName,
  probe: ProbeTool.toolName
}

// Colori delle reference line dei crosshair MPR (assiale/sagittale/coronale): sono i colori dei
// punti delle etichette di orientamento, quindi vivono in tokens.css (`--plane-*`, uguali nei
// due temi). Si leggono una volta sola, in setupTools, mai per chiamata: Cornerstone invoca
// getReferenceLineColor a ogni disegno.
const MPR_COLORS: Record<string, string> = {}

// Ripiego se la lettura del token torna vuota (CSS non caricato): gli stessi valori di tokens.css
const MPR_TOKEN_RIPIEGO: Record<string, { token: string; ripiego: string }> = {
  'mpr-axial': { token: '--plane-axial', ripiego: '#ffd23f' },
  'mpr-sagittal': { token: '--plane-sagittal', ripiego: '#ff5d5d' },
  'mpr-coronal': { token: '--plane-coronal', ripiego: '#5ad27a' }
}

function leggiColoriMpr(): void {
  const stile = getComputedStyle(document.documentElement)
  for (const [id, { token, ripiego }] of Object.entries(MPR_TOKEN_RIPIEGO)) {
    // getPropertyValue torna il valore del token con gli spazi attorno
    const letto = stile.getPropertyValue(token).trim()
    if (!letto) console.error(`Token ${token} vuoto: linee del crosshair sul ripiego ${ripiego}`)
    MPR_COLORS[id] = letto || ripiego
  }
}

function getGroup(id: string): Types.IToolGroup {
  const tg = ToolGroupManager.getToolGroup(id)
  if (!tg) throw new Error(`Tool group mancante: ${id}`) // fuori catalogo: errore interno
  return tg
}

/** Ascoltatore di ANNOTATION_ADDED: vedi CS-AGGANCIO(23) in cs-compat.ts. */
function onAnnotationAdded(evt: Event): void {
  vincolaMisuraAlPianoDiNascita((evt as CustomEvent).detail?.annotation)
}

export function setupTools(): void {
  leggiColoriMpr()
  // CS-AGGANCIO(23): ogni misura nata col mouse torna vincolata al piano di nascita, come nella 5.8.2 (spiegazione e verifica in cs-compat.ts). Una volta sola: stessa funzione, addEventListener non la duplica.
  eventTarget.addEventListener(csToolsEnums.Events.ANNOTATION_ADDED, onAnnotationAdded)

  for (const tool of [
    WindowLevelTool,
    PanTool,
    ZoomTool,
    // La sottoclasse eredita il toolName 'StackScroll' e si ferma sulle pile vuote.
    LastraStackScrollTool,
    LengthTool,
    AngleTool,
    CobbAngleTool,
    ProbeTool,
    // La sottoclasse eredita il toolName statico 'Crosshairs': chi registra o interroga per nome
    // (tgMpr.addTool, applyCrosshairs, prepareMprExit) prende lei senza saperlo.
    LastraCrosshairsTool,
    ReferenceLinesTool
  ]) {
    addTool(tool)
  }

  for (const id of [TG_STACK, TG_MPR]) {
    const tg = ToolGroupManager.createToolGroup(id)
    if (!tg) continue
    tg.addTool(WindowLevelTool.toolName)
    tg.addTool(PanTool.toolName)
    tg.addTool(ZoomTool.toolName)
    tg.addTool(StackScrollTool.toolName)
    tg.addTool(LengthTool.toolName)
    tg.addTool(AngleTool.toolName)
    tg.addTool(CobbAngleTool.toolName)
    tg.addTool(ProbeTool.toolName)

    // Binding fissi: rotella scorre, destro zoom, centrale pan.
    // Il tasto sinistro resta libero: lo strumento primario lo assegna setPrimaryTool(),
    // e finché non ci sono immagini aperte non ne è attivo nessuno.
    tg.setToolActive(StackScrollTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Wheel }]
    })
    tg.setToolActive(ZoomTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Secondary }]
    })
    tg.setToolActive(PanTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Auxiliary }]
    })
  }

  // CS-AGGANCIO(16): in Passive le linee sono afferrabili (isPointNearTool) ma il salto del centro (addNewAnnotation via mouseDownActivate) esiste solo in Active — verifica: `CrosshairsTool.js`, `ToolGroup.js` `setToolPassive`
  // Crosshair MPR: vive in modalità **Passive**, mai Active. In Passive le linee restano
  // afferrabili (isPointNearTool, 6 px) per trascinarle e ruotare i piani obliqui, ma il
  // "salto" del centro al clic in un punto qualsiasi (addNewAnnotation via mouseDownActivate)
  // esiste solo in Active: così il sinistro resta libero per lo scorrimento e le misure.
  // Le maniglie di spessore slab sono spente: il MIP si applica ai tre piani insieme dalla
  // barra strumenti, e una maniglia trascinata su un solo piano farebbe divergere in silenzio
  // lo spessore di quel piano dal segmento.
  // La presa dal centro, che sposta due piani insieme, sta nella sottoclasse in crosshairs.ts.
  const tgMpr = getGroup(TG_MPR)
  tgMpr.addTool(CrosshairsTool.toolName, {
    getReferenceLineColor: (viewportId: string) => MPR_COLORS[viewportId] ?? 'rgb(200,200,200)',
    getReferenceLineControllable: () => true,
    getReferenceLineDraggableRotatable: () => true,
    getReferenceLineSlabThicknessControlsOn: () => false,
    // Il punto al centro rende visibile la presa centrale di crosshairs.ts: di serie è spento.
    // Raggio in px del canvas, tetto 5.
    centerPoint: { enabled: true, size: 4 }
  })

  // Repere di livello nei layout a stack: tool di sola visualizzazione, nessun binding mouse.
  // In MPR il lavoro lo fanno già i crosshair (tg-mpr non lo riceve).
  const tgStack = getGroup(TG_STACK)
  tgStack.addTool(ReferenceLinesTool.toolName, { sourceViewportId: motoreDi(state.activeViewportId) })
  tgStack.setToolEnabled(ReferenceLinesTool.toolName)
}

// Evita di ripetere l'avviso sui sistemi di riferimento a ogni cambio viewport
let warnedDifferentFoR = false

/**
 * Aggiorna la sorgente delle repere di livello (il viewport attivo) e il loro stato.
 * Va richiamata quando cambiano viewport attivo, assegnazioni o layout.
 */
export function updateReferenceLines(): void {
  const tg = ToolGroupManager.getToolGroup(TG_STACK)
  if (!tg?.getToolInstance(ReferenceLinesTool.toolName)) return

  if (!state.refLinesEnabled || state.layout === 'mpr') {
    tg.setToolDisabled(ReferenceLinesTool.toolName)
    return
  }
  tg.setToolConfiguration(
    ReferenceLinesTool.toolName,
    // La repere vogliono l'id del motore, non il posto.
    { sourceViewportId: motoreDi(state.activeViewportId) },
    true
  )
  tg.setToolEnabled(ReferenceLinesTool.toolName)

  // Guardia UX: tra serie con FoR diversi (studi/acquisizioni diverse) le linee
  // non possono comparire; lo si dice una volta invece di lasciare il dubbio.
  const fors = new Set<string>()
  for (const uid of state.assignments.values()) {
    const foR = getSeries(uid)?.frameOfReferenceUID
    if (foR) fors.add(foR)
  }
  if (state.assignments.size >= 2 && fors.size > 1) {
    if (!warnedDifferentFoR) {
      setStatus(t('repere.forDiversi'), 'warn')
      warnedDifferentFoR = true
    }
  } else {
    warnedDifferentFoR = false
  }
}

/** Attiva/disattiva le repere di livello dalla toolbar. */
export function toggleReferenceLines(): void {
  state.refLinesEnabled = !state.refLinesEnabled
  updateReferenceLines()
  emit('reflines-changed', state.refLinesEnabled)
  setStatus(
    state.refLinesEnabled
      ? t('repere.attive')
      : t('repere.disattivate')
  )
}

/**
 * CS-AGGANCIO(16): le annotazioni nascono in `onSetToolPassive` leggendo le camere (dopo i volumi, disabilitato prima del teardown) — verifica: `CrosshairsTool.js` `onSetToolPassive`/`onSetToolDisabled`
 * Applica lo stato dei crosshair al gruppo MPR: Passive quando l'MPR è attiva e l'interruttore
 * è acceso, Disabled altrimenti (smonta ascoltatori e annotazioni). Va chiamata **dopo** che i
 * volumi sono sui viewport: le annotazioni nascono in `onSetToolPassive` leggendo le camere,
 * e senza volume non c'è nessun centro da calcolare.
 */
export function applyCrosshairs(): void {
  const tg = ToolGroupManager.getToolGroup(TG_MPR)
  if (!tg?.getToolInstance(CrosshairsTool.toolName)) return
  if (state.layout === 'mpr' && state.crosshairsEnabled) {
    tg.setToolPassive(CrosshairsTool.toolName)
  } else {
    tg.setToolDisabled(CrosshairsTool.toolName)
  }
}

/** Accende/spegne i crosshair MPR dalla toolbar. */
export function toggleCrosshairs(): void {
  state.crosshairsEnabled = !state.crosshairsEnabled
  applyCrosshairs()
  emit('crosshairs-changed', state.crosshairsEnabled)
  setStatus(
    state.crosshairsEnabled
      ? t('crosshair.attivi')
      : t('crosshair.nascosti')
  )
}

/** Strumento assegnato al sinistro appena si aprono le immagini. */
export const DEFAULT_TOOL: ToolKey = 'scroll'

/**
 * Assegna lo strumento al tasto sinistro su entrambi i tool group.
 * `null` lascia il sinistro senza strumento: è lo stato iniziale, quando non c'è
 * ancora nessuna immagine su cui agire. Rotella, destro e centrale non cambiano mai.
 */
export function setPrimaryTool(key: ToolKey | null): void {
  const primary = { bindings: [{ mouseButton: MouseBindings.Primary }] }

  for (const id of [TG_STACK, TG_MPR]) {
    const tg = getGroup(id)
    // CS-AGGANCIO(16): `setToolPassive` toglie il binding primario e conserva la rotella dello StackScroll — verifica: `ToolGroup.js` `setToolPassive`/`_setToolMode`
    // Si toglie il binding primario a chiunque ce l'abbia, non al solo state.activeTool:
    // fidarsi dello stato può lasciare due strumenti legati al sinistro. setToolPassive()
    // rimuove il solo binding primario: la rotella dello StackScroll resta attiva.
    for (let i = 0; i < 4; i++) {
      const active = tg.getActivePrimaryMouseButtonTool()
      if (!active) break
      tg.setToolPassive(active)
    }

    if (!key) continue
    // Lo stesso strumento sui due gruppi: in MPR il crosshair non è uno strumento del
    // sinistro ma un interruttore (vedi applyCrosshairs), quindi non c'è ramo speciale.
    tg.setToolActive(TOOL_BY_KEY[key], primary)
  }

  state.activeTool = key
  emit('tool-changed', key)
}

/**
 * «Chiudi»: le misure del paziente chiuso non vivono solo
 * nel gestore delle annotazioni. Va chiamata **prima** di `teardownViewports()`, nel blocco
 * sincrono di `closeAll`, finché gli elementi sono ancora abilitati.
 *
 * 1. Un gesto lasciato a metà (un angolo con due punti su tre) resta nell'istanza dello
 *    strumento: `editData` con la misura, `isDrawing`, gli ascoltatori sull'elemento e lo stato
 *    globale `isInteractingWithTool`, che fa ignorare rotella e clic al dispatcher. Oggi quello
 *    stato lo riazzera per caso `applyCrosshairs` al ritorno all'1×1; qui si annulla il gesto
 *    apposta, e si libera il memo che lo strumento tiene per l'annulla.
 * 2. Lo storico annulla/ripeti è globale e ogni voce tiene la misura e il suo elemento: senza
 *    azzerarlo `y` reinserisce nello studio successivo una misura del paziente precedente.
 */
// CS-AGGANCIO(50): `DefaultHistoryMemo` è lo storico globale di annulla/ripeti e il setter `size` è l'unico modo pubblico di svuotarlo (rifà l'anello e azzera posizione e contatori); le voci le crea `createAnnotationMemo` a ogni misura e `z`/`y` sono azioni di `LengthTool` — verifica: `core` `utilities/historyMemo/index.js`, `tools` `tools/base/AnnotationTool.js`, `tools/base/BaseTool.js` (`undo`, `redo`, `doneEditMemo`), `tools/annotation/LengthTool.js`
// CS-AGGANCIO(51): `cancelActiveManipulations(element)` chiama `cancel` sugli strumenti con misure nell'elemento, e `cancel` agisce solo con `isDrawing`; `doneEditMemo()` azzera `memo` dell'istanza — verifica: `tools` `store/cancelActiveManipulations.js`, `tools/annotation/AngleTool.js` (`_endCallback`, `cancel`), `eventDispatchers/mouseEventHandlers/mouseWheel.js`
export function chiudiGestiEStorico(): void {
  if (!provaChiusura.senzaAnnullaGesto) annullaGesti()
  // 3. Le istanze degli strumenti vivono quanto l'app e tengono stato dello studio anche senza
  //    gesti aperti (lo verifica il passo `CHIUSURA-DATI-STRUMENTI`):
  //    `ReferenceLines` la propria linea in `editData` (angoli del riquadro e
  //    `FrameOfReferenceUID`, che riusava nello studio successivo aggiornando i soli punti),
  //    `Zoom` il punto dell'ultimo trascinamento, il crosshair il centro. Tornano ai valori del
  //    costruttore. Gli altri strumenti dei due gruppi, guardati con lo stesso passo, non tengono nulla.
  if (!provaChiusura.senzaStatoStrumenti) azzeraStatoStrumenti([TG_STACK, TG_MPR])
  if (!provaChiusura.senzaStorico) azzeraStorico()
  // Anche «Chiudi» rinnova il ricalcolo differito delle misure.
  if (!provaChiusuraStudio.senzaRicalcoliRinnovati) rinnovaRicalcoliDifferiti([TG_STACK, TG_MPR])
}

// La funzione di «Chiudi» è spezzata in tre parti riusabili. «Chiudi» le chiama tutte; la
// chiusura di uno studio chiama i gesti e lo storico sempre, lo stato degli strumenti per gruppo
// (lo stack sempre, l'MPR solo se il layout esce dall'MPR, perché il centro del crosshair dell'MPR
// di un altro studio deve restare dov'è).

/** 1. Gesti di misura a metà, in ogni riquadro, e il memo d'annulla di ogni istanza. */
export function annullaGesti(): void {
  for (const vp of getEngine().getViewports()) {
    try {
      // Una chiamata annulla un solo strumento: si ripete finché ce n'è uno in corso.
      for (let i = 0; i < 8 && cancelActiveManipulations(vp.element) !== undefined; i++);
    } catch {
      // Un elemento già smontato non ha gesti da annullare.
    }
  }
  if (!provaChiusuraStudio.senzaGestiFuoriRiquadro) {
    annullaDisegniRimasti(
      [TG_STACK, TG_MPR],
      getEngine()
        .getViewports()
        .map((vp) => vp.element as HTMLDivElement)
    )
  }
  perOgniStrumento([TG_STACK, TG_MPR], (istanza) => {
    ;(istanza as { doneEditMemo?: () => void } | undefined)?.doneEditMemo?.()
  })
}

/** 2. Lo storico annulla/ripeti, globale: si azzera tutto (Cornerstone non ha uno storico per studio). */
export function azzeraStorico(): void {
  const storico = csUtils.HistoryMemo.DefaultHistoryMemo
  storico.size = storico.size
  // Con lo storico se ne vanno le voci delle annotazioni che potevano tornare.
  svuotaSospese()
}

/**
 * Le repere dopo la chiusura di uno studio. Lo stato d'istanza di `ReferenceLines` torna
 * al costruttore (l'annotazione dello studio chiuso è già tolta) e lo strumento si riconfigura sulla
 * sorgente corrente senza spostare camere né cambiare il riquadro attivo: l'annotazione rinasce
 * pulita al prossimo disegno. Va chiamata **per ultima** nel blocco 2 della chiusura.
 */
export function riagganciaRepere(): void {
  const tg = ToolGroupManager.getToolGroup(TG_STACK)
  const istanza = tg?.getToolInstance(ReferenceLinesTool.toolName) as unknown as Record<string, unknown> | undefined
  if (istanza) istanza.editData = null
  updateReferenceLines()
  csToolsUtils.triggerAnnotationRenderForViewportIds(
    getEngine()
      .getViewports()
      .map((vp) => vp.id)
  )
}
