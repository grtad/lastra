/**
 * Adattatori a Cornerstone 5.19.6: le sei operazioni che esistono solo per aggirare un difetto o un
 * comportamento misurato della libreria (tre presenti dalla 5.8.2 e invariate, una, la 23, nata con
 * la 5.11.3, una, la 24, della 1.1.8, una, la 36, nata con la 5.19.6; tutte riesaminate sulla
 * 5.19.6; in fondo la 58 e la 59, della chiusura di uno studio; elenco completo con
 * `grep -rn CS-AGGANCIO src`). Nessuno stato: chi possiede il volume, i synchronizer o le
 * miniature resta nel proprio modulo e passa qui il solo oggetto.
 *
 * A ogni aggiornamento della libreria ogni adattatore si **riesamina** sorgente alla mano, non
 * si toglie a occhi chiusi: il difetto può essere stato corretto, o può essere cambiato.
 */
import { cache, Enums, getRenderingEngine, imageLoadPoolManager, type Types } from '@cornerstonejs/core'
import type { Synchronizer } from '@cornerstonejs/tools'
import {
  AngleTool,
  CobbAngleTool,
  cursors,
  LengthTool,
  state as csToolsState,
  SynchronizerManager,
  synchronizers,
  ToolGroupManager,
  utilities as csToolsUtils,
  ZoomTool
} from '@cornerstonejs/tools'
import { provaChiusura } from './sessione-dati'
import { provaChiusuraStudio } from './sessione-stato'

// CS-AGGANCIO(1): il loader wadouri restituisce `cancelFn: undefined` e `imageLoader.cancelLoadImage` lo chiama senza guardia — verifica: `wadouri/loadImage.js`, `imageLoader.js` `cancelLoadImage`
/**
 * Annulla una lettura di immagine in volo senza passare da `imageLoader.cancelLoadImage`: in
 * Cornerstone 5.19.6 (invariato dalla 5.8.2) chiama `cancelFn()` senza guardia, ma il loader
 * wadouri non la fornisce (`wadouri/loadImage.js`: il ramo ordinario,
 * `loadImageFromNaturalizedMetadata`, restituisce `{ promise }` senza `cancelFn`; quello legacy,
 * che Lastra non percorre, `cancelFn: undefined`), e con una miniatura in volo
 * `closeAll` sollevava un TypeError (emerso dal passo APERTURA-PERCORSO, che
 * chiude subito dopo un'apertura). Si replica il filtro sulla coda delle richieste e si chiama
 * `cancelFn` solo se esiste. Le letture wadouri già partite quindi **continuano** e tengono i loro posti.
 */
export function cancelImageLoadSafely(imageId: string): void {
  // CS-AGGANCIO(46): ogni richiesta in coda porta `type` (la categoria del pool), che i tipi di `filterRequests` non dichiarano — verifica: `core` `requestPool/requestPoolManager.js` `addRequest`, `filterRequests`
  // Solo le richieste `Thumbnail`. Sul ripiego CPU `setStack` accoda in `Interaction`
  // con lo stesso `additionalDetails.imageId`: tolta dalla coda, quella promessa resterebbe
  // pendente per sempre.
  imageLoadPoolManager.filterRequests((richiesta) => {
    const { type, additionalDetails } = richiesta as { type?: string; additionalDetails?: { imageId?: string } }
    if (additionalDetails?.imageId !== imageId) return true
    return !provaChiusura.filtroTutteLeCategorie && type !== Enums.RequestType.Thumbnail
  })
  const loadObject = cache.getImageLoadObject(imageId)
  if (typeof loadObject?.cancelFn === 'function') loadObject.cancelFn()
}

// CS-AGGANCIO(2): `Synchronizer.destroy()` salta un viewport su tre (`forEach`+`splice`); si distrugge dal manager e prima dei viewport — verifica: `Synchronizer.js` `destroy`/`removeSource`/`removeTarget`, `SynchronizerManager`
/**
 * Smonta davvero un synchronizer. Sorgenti e target si tolgono prima, iterando copie degli
 * array: `Synchronizer.destroy()` di Cornerstone 5.19.6 (invariato dalla 5.8.2) li percorre con
 * `forEach` mentre `removeSource`/`removeTarget` li accorciano con `splice`, e con tre viewport
 * il secondo viene saltato, con l'ascoltatore ancora sull'elemento. Si passa dal manager
 * (`destroySynchronizer`) e non dall'istanza, perché solo il manager lo toglie anche dal registro
 * globale.
 * Va chiamata **prima** di disabilitare i viewport: `destroy()` cerca l'elemento di ogni
 * viewport nel rendering engine e a viewport già disabilitato trova `null`.
 */
export function destroySynchronizerFully(sync: Synchronizer): void {
  for (const vp of [...sync.getSourceViewports()]) sync.removeSource(vp)
  for (const vp of [...sync.getTargetViewports()]) sync.removeTarget(vp)
  SynchronizerManager.destroySynchronizer(sync.id)
}

// CS-AGGANCIO(15): `volume.loadStatus?.loaded` (tipizzato genericamente) prima di `cancelLoading()`; `volume.load()` accoda e ritorna — verifica: `ImageVolume.js` `loadStatus`, `cancelLoading`, `StreamingImageVolume.js` `load`
/**
 * Ferma il caricamento progressivo di un volume, se è ancora in corso. Un volume già completo
 * non ha nulla da annullare, e chiamare `cancelLoading()` lo marcherebbe come `cancelled`
 * lasciando in cache un volume buono che nessuno riuserebbe più.
 */
export function cancelVolumeLoadSafely(volume: Types.IImageVolume): void {
  if (volume.loadStatus?.loaded === true) return
  volume.cancelLoading()
}

/** Forma minima dell'annotazione che interessa a `vincolaMisuraAlPianoDiNascita`. */
interface MisuraConPiano {
  metadata?: {
    toolName?: string
    viewPlaneNormal?: ArrayLike<number>
    viewUp?: ArrayLike<number>
    planeRestriction?: {
      inPlaneVector1?: ArrayLike<number> | null
      inPlaneVector2?: ArrayLike<number> | null
    }
  }
}

// CS-AGGANCIO(23): con un solo punto `getViewReference({points})` azzera i due vettori del `planeRestriction` e `filterAnnotationsWithinSlice` allora accetta qualunque orientamento — verifica: `Viewport.js` `getViewReference`, `utilities/updatePlaneRestriction.js`, `tools/utilities/planar/filterAnnotationsWithinSlice.js`
/**
 * Ripristina il vincolo di piano di una misura appena nata col mouse (Length, Angle, CobbAngle).
 *
 * Che cosa fa la libreria (5.11.3, invariato nella 5.19.6). Questi strumenti creano l'annotazione in
 * `AnnotationDisplayTool.createAnnotation` (riga 85) con `viewport.getViewReference({ points:
 * [worldPos] })`, cioè con **un** punto. `Viewport.getViewReference` (righe 1020-1040) costruisce
 * un `planeRestriction` con `inPlaneVector1 = viewUp` e `inPlaneVector2 = viewUp × viewPlaneNormal`
 * (righe 1032-1033) e subito dopo chiama `updatePlaneRestriction(points, target, …)` (riga 1038):
 * con `points.length === 1` quella funzione rimette entrambi i vettori a `null`
 * (`utilities/updatePlaneRestriction.js`, righe 17-20). Dalla creazione la misura ha dunque un
 * `planeRestriction` senza vettori, e `filterAnnotationsWithinSlice` (`tools/utilities/planar/`,
 * righe 11-22) il vettore lo usa solo se c'è: senza, accetta il piano qualunque sia il suo
 * orientamento e guarda soltanto la distanza del **primo punto** dal piano (righe 57-68). In MPR
 * la misura tracciata sull'assiale compare allora, proiettata e con la sua etichetta numerica,
 * anche su sagittale e coronale ogni volta che quei piani passano per il primo punto. Misurato
 * sul fantoccio CT con un gesto reale: elementi SVG della misura 5 sull'assiale, 5 sul
 * sagittale, 5 sul coronale. Lo strumento Probe non è colpito: `ProbeTool` passa da
 * `createAnnotationForViewport` (`AnnotationTool.js` riga 22), che chiama `getViewReference()` senza
 * punti, e i due vettori restano quelli di partenza; per questo non è nella lista.
 *
 * Che cosa faceva la 5.8.2. Per un errore della libreria `Viewport.js` (riga 1013) passava
 * `target.planeRestriction` e non `target` a `updatePlaneRestriction`, che (riga 8: `reference.
 * planeRestriction ||= {…}`) apriva un `planeRestriction` annidato e azzerava i vettori di
 * quello: i due vettori esterni restavano `viewUp` e `viewUp × viewPlaneNormal` e vincolavano la
 * misura al piano in cui era nata (stesse misure: 5 sull'assiale, 0 su sagittale e coronale).
 * Il comportamento giusto, in Lastra, dipendeva dunque da un difetto, e la 5.11.3 lo ha corretto
 * togliendo anche il vincolo.
 *
 * Perché Lastra lo ripristina. Una misura è una proprietà del piano in cui è stata tracciata:
 * proiettata su un altro piano mostra un valore (una lunghezza, un angolo) che a quel piano non
 * appartiene, e a un medico farebbe leggere come misurato lì ciò che è stato misurato altrove.
 * Si rimettono gli stessi due vettori della 5.8.2, prelevati dai `viewUp` e `viewPlaneNormal` che
 * la libreria ha già messo nei metadati della misura.
 *
 * Quando: si chiama dall'ascoltatore di `ANNOTATION_ADDED` registrato in `setupTools`. L'evento
 * parte in modo sincrono dentro `addAnnotation` (`annotationState.js` righe 62-63), prima di ogni
 * disegno: `LengthTool.addNewAnnotation` (righe 45-49) lo fa prima di
 * `triggerAnnotationRenderForViewportIds` (riga 61), e così Angle e Cobb.
 *
 * Tocca solo un'annotazione di quei tre strumenti con `planeRestriction` a **due** vettori nulli
 * e con `viewUp` e `viewPlaneNormal` presenti; in ogni altro caso (annotazione già vincolata,
 * altro strumento, metadati mancanti) non fa nulla. Restituisce `true` se ha modificato.
 *
 * A ogni aggiornamento va riesaminata **sul sorgente**: il passo `MISURA-PIANO` dell'autorun
 * (gesto reale, tre riquadri) dice se il vincolo regge, non se l'adattatore serve ancora. Se la
 * libreria tornasse a lasciare i vettori in `getViewReference` con un punto, l'adattatore
 * diventerebbe un'operazione vuota e il passo resterebbe verde: lo si scopre solo rileggendo
 * `getViewReference` e `updatePlaneRestriction`, e allora si toglie, non si lascia per abitudine.
 */
export function vincolaMisuraAlPianoDiNascita(annotation: MisuraConPiano | null | undefined): boolean {
  const metadata = annotation?.metadata
  if (!metadata?.toolName) return false
  const strumentiDiMisura: readonly string[] = [LengthTool.toolName, AngleTool.toolName, CobbAngleTool.toolName]
  if (!strumentiDiMisura.includes(metadata.toolName)) return false
  const restriction = metadata.planeRestriction
  if (!restriction || restriction.inPlaneVector1 != null || restriction.inPlaneVector2 != null) return false
  const n = metadata.viewPlaneNormal
  const u = metadata.viewUp
  if (!n || !u) return false
  restriction.inPlaneVector1 = [u[0], u[1], u[2]]
  restriction.inPlaneVector2 = [
    u[1] * n[2] - u[2] * n[1],
    u[2] * n[0] - u[0] * n[2],
    u[0] * n[1] - u[1] * n[0]
  ]
  return true
}

// CS-AGGANCIO(24): `RenderingEngine._implementation._animationFrameSet` (campo protetto del motore vero, dietro l'involucro pubblico) dice se un fotogramma di rendering è già in coda; con quello vero `_resizeVTKViewports` esce dopo aver scritto `sWidth/sHeight`, senza ridimensionare né rifare il fit — verifica: `ContextPoolRenderingEngine.js` `_resizeVTKViewports` (il `return` dopo `if (this._animationFrameSet)`), `BaseRenderingEngine.js` `_render`/`_clearAnimationFrame`
/**
 * True se il motore di rendering ha già un fotogramma in coda. Lo legge dal campo protetto
 * `_animationFrameSet` del motore vero, che sta in `_implementation`: `RenderingEngine` (quello
 * che `getEngine()` restituisce) è un involucro che inoltra le chiamate a `ContextPoolRenderingEngine`
 * (`RenderingEngine.js`), e il campo sull'involucro non esiste — la prima versione di questa
 * funzione lo leggeva lì e dichiarava «non raggiunto» un ramo che il codice stava percorrendo
 * (verificato con il passo `PIANO-SINGOLO-PENDENTE`). La libreria non ha un'API per
 * saperlo, e il ramo che quel campo attiva
 * in `_resizeVTKViewports` (`ContextPoolRenderingEngine.js`, subito dopo la scrittura di
 * `sWidth`/`sHeight`) salta il ridimensionamento e il rifacimento del fit — cioè
 * `initialCamera`, il riferimento di `getZoom()` — lasciando il riferimento dello zoom a quello
 * della cella di prima. Il campo si legge **subito prima**
 * di `resize()`, nello stesso blocco sincrono: nessun altro codice può accodare un fotogramma
 * fra la lettura e la chiamata, quindi `false` garantisce che il ramo non si prenda.
 * Se il campo non esiste più o non è un booleano (aggiornamento della libreria) restituisce
 * `null`, cioè "non lo so", e chi chiama non finge di saperlo.
 */
export function fotogrammaInCoda(engine: Types.IRenderingEngine): boolean | null {
  const impl = (engine as unknown as { _implementation?: { _animationFrameSet?: unknown } })._implementation
  const v = impl?._animationFrameSet
  return typeof v === 'boolean' ? v : null
}

// CS-AGGANCIO(36): dalla 5.19.1 il synchronizer di serie sincronizza anche fra FrameOfReference diversi; Lastra lo riporta a «solo FoR uguale» — verifica: `tools/synchronizers/callbacks/imageSliceSyncCallback.js`, `core/utilities/calculateViewportsSpatialRegistration.js`, `createImageSliceSynchronizer.js`
/**
 * Callback del synchronizer di serie degli stack («Sincronizza»): esce se sorgente e bersaglio
 * hanno FrameOfReference diversi e altrimenti **restituisce** il callback della libreria così com'è
 * (stessa `Promise`, stessa semantica a FoR uguale; due FoR entrambi assenti contano uguali).
 * Fino alla 5.18.x `calculateViewportsSpatialRegistration` cercava i metadati con una chiave
 * sbagliata e fra FoR diversi non registrava nulla; dalla 5.19.1 (#2825) li trova, e al primo
 * `STACK_NEW_IMAGE` calcola una traslazione fra l'immagine della sorgente già spostata e quella del
 * bersaglio ancora ferma: un'ancora implicita presa in un momento che l'utente non sceglie, tenuta
 * in una mappa globale per coppia di id di riquadro che sopravvive a cambi di serie, di layout e a
 * «Chiudi», senza alcun segno a schermo. Visto girare sulla 5.19.6 senza adattatore:
 * `ALLINEAMENTO-BASE` «muove» al secondo scorrimento, e con «Allinea qui» spento i riquadri
 * scorrono insieme con l'ancora vecchia (`ALLINEAMENTO-ECO-*` a 70 invece di 44). Fra FoR diversi
 * lo scorrimento insieme è «Allinea qui», con ancora esplicita e badge.
 */
export function sincronizzaSeStessoFoR(
  synchronizer: Synchronizer,
  sourceViewport: Types.IViewportId,
  targetViewport: Types.IViewportId
): Promise<void> | void {
  const engine = getRenderingEngine(targetViewport.renderingEngineId)
  const sorgente = engine?.getViewport(sourceViewport.viewportId)
  const bersaglio = engine?.getViewport(targetViewport.viewportId)
  if (!sorgente || !bersaglio) return
  if (sorgente.getFrameOfReferenceUID() !== bersaglio.getFrameOfReferenceUID()) return
  return synchronizers.imageSliceSyncCallback(synchronizer, sourceViewport, targetViewport)
}

/**
 * Ogni strumento dei gruppi dati che ha una voce in `toolOptions`: i gruppi nell'ordine in cui sono
 * passati (uno mancante si salta), gli strumenti in quello in cui hanno avuto una modalità (`addTool`
 * scrive solo l'istanza, la voce la scrive `setTool*`). `istanza` è `undefined` se il gruppo non la
 * ha più.
 */
export function perOgniStrumento(gruppi: readonly string[], fn: (istanza: unknown, nome: string) => void): void {
  for (const id of gruppi) {
    const tg = ToolGroupManager.getToolGroup(id)
    if (!tg) continue
    for (const nome of Object.keys(tg.toolOptions)) fn(tg.getToolInstance(nome), nome)
  }
}

/**
 * Le misure cominciate e non finite (un angolo con due punti su tre). Cornerstone le registra al primo clic e annullando
 * il gesto le dichiara concluse: chi conserva le misure deve toglierle da sé.
 */
// CS-AGGANCIO(68): `editData.newAnnotation` delle istanze di misura, vero solo dalla creazione alla fine del gesto — verifica: `tools` `tools/annotation/{Length,Angle,CobbAngle,Probe}Tool.js` (`addNewAnnotation`, `cancel`)
export function misureIncompiute(gruppi: readonly string[]): string[] {
  const uid: string[] = []
  perOgniStrumento(gruppi, (istanza) => {
    const e = (istanza as { editData?: { newAnnotation?: boolean; annotation?: { annotationUID?: string } } | null } | undefined)?.editData
    if (e?.newAnnotation === true && e.annotation?.annotationUID) uid.push(e.annotation.annotationUID)
  })
  return uid
}

/**
 * Un piano MPR smontato mentre `setVolumes` aspetta la lettura della finestra: al ritorno Cornerstone cerca il renderer
 * per nome, e i nomi dei tre piani non cambiano: svuoterebbe il piano nuovo e ci metterebbe il volume di prima. Da qui il
 * piano vecchio rifiuta, e l'ingresso superato finisce lì.
 */
// CS-AGGANCIO(69): `BaseVolumeViewport.setVolumes` chiama `_setVolumeActors` dopo le attese di `createVolumeActor`, e `Viewport.getRenderer` risolve il motore e il renderer per id — verifica: `core` `RenderingEngine/BaseVolumeViewport.js`, `Viewport.js`, `helpers/setDefaultVolumeVOI.js`
export function rifiutaVolumiInRitardo(vp: unknown): void {
  const piano = vp as { _setVolumeActors?: (attori: Array<{ uid: string }>) => void; _actors?: Map<string, unknown>; dispose?: () => void }
  if (typeof piano._setVolumeActors !== 'function') return
  piano._setVolumeActors = (attori) => {
    // Ognuno tiene la texture del volume finché qualcuno non lo lascia: lo fa `dispose`, su quelli del piano.
    piano._actors = new Map(attori.map((a) => [a.uid, a]))
    piano.dispose?.()
    piano._actors.clear()
    throw new Error('piano smontato') // fuori catalogo: errore interno, l'ingresso superato lo assorbe
  }
}

interface DisegnoInCorso {
  isDrawing?: boolean
  cancel?: (element: HTMLDivElement) => unknown
  _deactivateDraw?: (element: HTMLDivElement) => void
  _deactivateModify?: (element: HTMLDivElement) => void
}

/**
 * `cancelActiveManipulations` salta lo strumento la cui
 * misura non è interagibile nel riquadro, per esempio un angolo lasciato a due punti su X quando il
 * riquadro mostra ormai Y. Il disegno resta aperto (`isDrawing`, `editData`, ascoltatori
 * sull'elemento, stato globale del gesto) e la rotella e le misure nuove su Y restano ferme. Qui
 * si chiude ogni disegno rimasto: si tolgono gli ascoltatori da tutti gli elementi (l'elemento di
 * partenza non è registrato da nessuna parte) e si chiama `cancel`.
 */
// CS-AGGANCIO(58): `isDrawing`, `cancel(element)`, `_deactivateDraw(element)` e `_deactivateModify(element)` delle istanze di misura (`LengthTool.js`, `AngleTool.js`, `CobbAngleTool.js`, `ProbeTool.js`, che non ha `_deactivateDraw`); `cancel` agisce solo con `isDrawing` e toglie gli ascoltatori dal solo elemento che riceve
export function annullaDisegniRimasti(gruppi: readonly string[], elementi: readonly HTMLDivElement[]): void {
  perOgniStrumento(gruppi, (candidata) => {
    const istanza = candidata as DisegnoInCorso | undefined
    // Probe e Cobb alla pressione di una maniglia impostano
    // `editData` e gli ascoltatori, e `isDrawing` arriva solo al primo trascinamento: anche quello è un
    // gesto aperto. `cancel` lì non fa niente (agisce solo con `isDrawing`): lo spegne il ripiego sotto.
    const aperto = istanza?.isDrawing === true || ((istanza as { editData?: unknown } | undefined)?.editData ?? null) !== null
    if (!aperto || typeof istanza?.cancel !== 'function') return
    for (const el of elementi) {
      try {
        istanza._deactivateDraw?.(el)
        istanza._deactivateModify?.(el)
      } catch {
        // Un elemento già smontato non ha ascoltatori da togliere.
      }
    }
    try {
      if (elementi[0]) istanza.cancel(elementi[0])
    } catch (e) {
      console.error('disegno rimasto non annullato', e)
    }
    // `cancel` ripristina il cursore del solo elemento che riceve; il disegno l'aveva nascosto
    // (`hideElementCursor`) sull'elemento dov'era partito, magari un altro.
    if (!provaChiusuraStudio.senzaCursoreRipristinato) {
      for (const el of elementi) {
        if (el.style.cursor.startsWith('none')) cursors.elementCursor.resetElementCursor(el)
      }
    }
    // Se `cancel` non è arrivato in fondo (o non c'è un elemento), lo stato si spegne a mano, sempre: `cancel` azzera
    // `isDrawing` per primo e può sollevare subito dopo, e con `angleStartedNotYetCompleted` acceso lo strumento
    // rifiuta in silenzio ogni angolo nuovo fino al riavvio.
    const resto = istanza as unknown as Record<string, unknown>
    resto.isDrawing = false
    resto.editData = null
    if ('angleStartedNotYetCompleted' in resto) resto.angleStartedNotYetCompleted = false
    csToolsState.isInteractingWithTool = false
  })
}

// CS-AGGANCIO(59): `LengthTool`, `AngleTool` e `CobbAngleTool` ricalcolano le statistiche con
// `_throttledCalculateCachedStats = throttle(this._calculateCachedStats, 100 | 100 | 25, { trailing: true })`
// creato nel costruttore; il `debounce` sotto il `throttle` tiene in `result` l'ultimo `cachedStats`
// restituito (chiavi `imageId:`/`volumeId:` e valori) e `cancel()` non lo azzera — verifica: `tools`
// `utilities/debounce.js`, `utilities/throttle.js`, `tools/annotation/{Length,Angle,CobbAngle}Tool.js`
const ATTESE_DEL_RICALCOLO: Readonly<Record<string, number>> = { Length: 100, Angle: 100, CobbAngle: 25 }

interface RicalcoloDifferito {
  _calculateCachedStats?: (...args: unknown[]) => unknown
  _throttledCalculateCachedStats?: { cancel?: () => void; flush?: () => unknown }
}

/**
 * Il ricalcolo differito delle misure ricorda l'ultimo
 * risultato, con le statistiche di una misura che magari era di X. Alla chiusura di uno studio
 * ogni istanza riceve un ricalcolo nuovo, con la stessa attesa del costruttore.
 */
export function rinnovaRicalcoliDifferiti(gruppi: readonly string[]): void {
  for (const id of gruppi) {
    const tg = ToolGroupManager.getToolGroup(id)
    if (!tg) continue
    // Per nome e non per `toolOptions`: uno strumento mai messo in una modalità ha l'istanza ma non la voce, e il suo ricalcolo si rinnova lo stesso.
    for (const [nome, attesa] of Object.entries(ATTESE_DEL_RICALCOLO)) {
      const istanza = tg.getToolInstance(nome) as unknown as RicalcoloDifferito | undefined
      if (!istanza || typeof istanza._calculateCachedStats !== 'function') continue
      istanza._throttledCalculateCachedStats?.cancel?.()
      istanza._throttledCalculateCachedStats = csToolsUtils.throttle(istanza._calculateCachedStats, attesa, { trailing: true }) as RicalcoloDifferito['_throttledCalculateCachedStats']
    }
  }
}

/**
 * 3. Lo stato d'istanza degli strumenti dei gruppi dati torna al costruttore. `soloZoom` limita la
 * pulizia ai campi di `Zoom` (la chiusura di uno studio restando in stack: le repere le rifà
 * `riagganciaRepere`, che deve trovare `editData` già vuoto).
 */
export function azzeraStatoStrumenti(gruppi: readonly string[], soloZoom = false, soloStrumento?: string): void {
  perOgniStrumento(gruppi, (candidata, nome) => {
    if (soloZoom && nome !== ZoomTool.toolName) return
    if (soloStrumento !== undefined && nome !== soloStrumento) return
    const istanza = candidata as Record<string, unknown> | undefined
    if (!istanza) return
    if (istanza.editData) istanza.editData = null
    // Anche gli array tipizzati: dopo un trascinamento `dirVec` è un `vec3` di gl-matrix, cioè un `Float32Array`.
    for (const campo of ['initialMousePosWorld', 'dirVec', 'toolCenter']) {
      const v = istanza[campo]
      if (Array.isArray(v) || ArrayBuffer.isView(v)) istanza[campo] = [0, 0, 0]
    }
  })
}
