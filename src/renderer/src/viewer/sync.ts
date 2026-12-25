import { Enums, eventTarget, type Types } from '@cornerstonejs/core'
import { SynchronizerManager, synchronizers } from '@cornerstonejs/tools'
import { ENGINE_ID, getEngine, motoreDi, postoDelMotore } from './engine'
import { contatori } from './diagnostica-mpr'
import { destroySynchronizerFully, sincronizzaSeStessoFoR } from './cs-compat'
import { currentViewportIds, MPR_IDS } from './layout'
import { emit, setStatus, state } from './state'
import { ancoraValida, bersaglioDi, creaGuardiaEco, decisioneBersaglio, indiceMostrato } from './allineamento-calcolo'
import { t } from '../../../shared/testi'

type Synchronizer = ReturnType<typeof synchronizers.createStackImageSynchronizer>

/**
 * I synchronizer vivi, nell'ordine in cui si creano: serie (o, con «Allinea qui», quello
 * allineato), poi zoom/pan, oppure in MPR zoom/pan e finestra. È anche l'ordine in cui si
 * distruggono e si sospendono.
 */
let attivi: Synchronizer[] = []
const guardiaEco = creaGuardiaEco()
/** Le sottoscrizioni della guardia d'eco (errori di lettura, gesti dell'utente): si tolgono a ogni ricostruzione. */
let scollegaGuardia: Array<() => void> = []

// CS-AGGANCIO(34): l'immagine **mostrata** è `getCornerstoneImage()` (`csImage`, scritto da `successCallback` solo a immagine resa e non scavalcata), mentre `getCurrentImageIdIndex()` è scritto da `_setImageIdIndex` **prima** della lettura (e `getTargetImageIdIndex()` da `scroll`/`setImageIdIndex`, la rotella su un'immagine non in cache ne rimanda la richiesta di 40 ms); `STACK_VIEWPORT_SCROLL` parte solo da `scroll()` (rotella, tastiera), non da `setImageIdIndex`; su un errore di lettura `loadImages` (GPU) cattura il rifiuto e la promessa risolve lo stesso — verifica: `StackViewport.js` `_setImageIdIndex`/`successCallback`/`errorCallback`/`loadImages`/`scroll`/`setImageIdIndex`, `loaders/imageLoader.js` `handleImageLoadPromise`
/**
 * L'indice dell'immagine che il riquadro mostra davvero, o `null` se non ne ha ancora resa nessuna
 * della pila corrente: l'indice richiesto non basta.
 */
export function immagineMostrata(vp: Types.IStackViewport): number | null {
  const img = vp.getCornerstoneImage?.() as { imageId?: string } | undefined
  return indiceMostrato(vp.getImageIds(), img?.imageId)
}

/**
 * Chiede `voluto` al riquadro. `setImageIdIndex` esce senza fare nulla se l'indice richiesto è già
 * quello (lettura fallita, o ancora in corso): per ritentare si passa dall'immagine mostrata, già in
 * cache, e subito dopo da `voluto`; la lettura intermedia è scavalcata e non emette niente (CS-AGGANCIO(34)).
 */
export function richiediIndice(t: Types.IStackViewport, voluto: number, mostrato: number | null): Promise<unknown> {
  if (t.getCurrentImageIdIndex() === voluto && mostrato !== null) {
    void Promise.resolve(t.setImageIdIndex(mostrato)).catch(() => undefined)
  }
  return Promise.resolve(t.setImageIdIndex(voluto))
}

/** Solo per l'autorun (`ALLINEAMENTO-ECO-*`): arma e interroga la guardia senza passare da un vero errore di lettura. */
export const guardiaEcoPerProva = guardiaEco

/** Errori di lettura e gesti dell'utente disarmano la guardia; `ids` sono i riquadri allineati. */
function collegaGuardia(ids: string[]): void {
  const errore = (evt: Event): void => {
    const detail = (evt as CustomEvent<{ imageId?: string }>).detail
    if (detail && !Array.isArray(detail) && typeof detail.imageId === 'string') guardiaEco.caricamentoFallito(detail.imageId)
  }
  for (const nome of [Enums.Events.IMAGE_LOAD_FAILED, Enums.Events.IMAGE_LOAD_ERROR]) {
    eventTarget.addEventListener(nome, errore)
    scollegaGuardia.push(() => eventTarget.removeEventListener(nome, errore))
  }
  for (const id of ids) {
    const el = (getEngine().getViewport(id) as Types.IStackViewport | undefined)?.element
    if (!el) continue
    const gesto = (): void => guardiaEco.gestoUtente(id)
    el.addEventListener(Enums.Events.STACK_VIEWPORT_SCROLL, gesto)
    scollegaGuardia.push(() => el.removeEventListener(Enums.Events.STACK_VIEWPORT_SCROLL, gesto))
  }
}

/**
 * Smonta i synchronizer. Va chiamata **prima** di distruggere i viewport (lo fa
 * `teardownViewports`): `destroy()` toglie gli ascoltatori cercando l'elemento di ogni viewport
 * nel rendering engine, e a viewport già disabilitato trova `null`. Si passa dal manager
 * (`destroySynchronizer`) e non dall'istanza, perché solo il manager li toglie anche dal
 * registro globale: distruggerli dall'istanza li lasciava registrati a ogni cambio di layout.
 *
 * Sorgenti e target si tolgono prima, iterando copie degli array: `Synchronizer.destroy()` di
 * Cornerstone 5.19.6 (invariato dalla 5.8.2) li percorre con `forEach` mentre
 * `removeSource`/`removeTarget` li accorciano con `splice`, e con tre viewport il secondo viene
 * saltato, con l'ascoltatore ancora sull'elemento. Inerte nei cambi di layout (gli elementi
 * muoiono), reale nei `rebuildSync` su `assignment-changed` degli stack, dove un synchronizer
 * "distrutto" continuava a propagare.
 */
/**
 * Le echi attese dell'allineamento, dimenticate quando l'allineamento cade:
 * `toggleSync` spento ricostruisce ad allineamento ancora acceso, e la caduta che segue non ricostruisce.
 */
export function dimenticaEchi(): void {
  guardiaEco.azzera()
}

export function destroySyncs(conservaEco = false): void {
  for (const sync of attivi) destroySynchronizerFully(sync)
  attivi = []
  // Un'eco attesa da un synchronizer che non c'è più non va a consumare l'evento di un altro.
  for (const scollega of scollegaGuardia) scollega()
  scollegaGuardia = []
  if (!conservaEco) guardiaEco.azzera()
}

/**
 * Esegue `fn` con i synchronizer sospesi (`setEnabled(false)`, che fa uscire `onEvent` prima di
 * propagare). Serve al resize del motore: `_resizeVTKViewports` di Cornerstone 5.19.6
 * (invariato dalla 5.8.2) passa su tutti i viewport VTK con reset e ripristino di camera **uno
 * alla volta**, e ogni reset emette `CAMERA_MODIFIED`; con lo zoom/pan sincronizzato il reset del
 * primo piano arriverebbe agli altri prima che il motore ne abbia salvato la camera. Sospendere costa nulla e non lascia closure sugli elementi, a differenza di
 * `destroySyncs`+`rebuildSync` a ogni tick del ResizeObserver.
 */
// CS-AGGANCIO(3): `_resizeVTKViewports` resetta le camere una per volta emettendo CAMERA_MODIFIED — verifica: `RenderingEngine.js` `_resizeVTKViewports`
export function withSyncsPaused(fn: () => void): void {
  const live = [...attivi]
  for (const s of live) s.setEnabled(false)
  try {
    fn()
  } finally {
    for (const s of live) s.setEnabled(true)
  }
}

/**
 * Callback dello zoom/pan sincronizzato dell'MPR. Fa ciò che fa
 * `zoomPanSyncCallback` di Cornerstone (zoom e pan della sorgente scritti sul target, poi render
 * del target) **ma solo se sorgente e target differiscono davvero**. La versione della libreria
 * scrive e ridisegna a ogni `CAMERA_MODIFIED`, e in MPR quell'evento parte anche per uno
 * scorrimento (la camera si sposta lungo la normale) e per un cambio di spessore del MIP, anche a
 * camera identica (`setSlabThickness` lo emette sempre): ogni volta due render dei target e due
 * chiamate a `setZoom`/`setPan` che non cambiano nulla (lo misura il
 * passo `SYNC-A-VUOTO`: 280 su 280 sui target in 140 scorrimenti). «Differiscono» ha la stessa
 * soglia che la libreria applica da sé: `setPan` non muove sotto il pixel, e `setZoom` esce se la
 * `parallelScale` è identica (qui una tolleranza relativa di 1e-7, rumore di virgola mobile).
 * Vista identica. Solo MPR: nei layout a stack il synchronizer di serie resta quello della libreria.
 */
function zoomPanSoloSeCambiato(
  _sync: unknown,
  sourceViewport: Types.IViewportId,
  targetViewport: Types.IViewportId
): void {
  const engine = getEngine()
  const s = engine.getViewport(sourceViewport.viewportId) as Types.IVolumeViewport | undefined
  const t = engine.getViewport(targetViewport.viewportId) as Types.IVolumeViewport | undefined
  if (!s || !t) return
  const zoom = s.getZoom()
  const pan = s.getPan()
  const panTarget = t.getPan()
  if (
    Math.abs(zoom / t.getZoom() - 1) <= 1e-7 &&
    Math.abs(pan[0] - panTarget[0]) < 1 &&
    Math.abs(pan[1] - panTarget[1]) < 1
  ) {
    contatori.syncSaltate++
    return
  }
  t.setZoom(zoom)
  t.setPan(pan)
  t.render()
  contatori.syncPropagazioni++
}

// CS-AGGANCIO(32): l'eco soppressa solo per la durata di `fireEvent` (una Promise la prolunga e scarta gli eventi della sorgente), `STACK_NEW_IMAGE` del bersaglio a lettura conclusa e mai per un'immagine scavalcata, quarto argomento del callback = lo stesso evento per ogni bersaglio — verifica: `Synchronizer.js` `fireEvent`/`_onEvent`, `StackViewport.js` `setImageIdIndex`/`_setImageIdIndex`/`successCallback`
/**
 * Callback dell'allineamento manuale.
 *
 * **Sincrono, di proposito**: il `Synchronizer` di Cornerstone 5.19.6 tiene `_ignoreFiredEvents`
 * vero finché una `Promise` restituita dal callback non si risolve, e in quel tempo **scarta** gli
 * eventi della sorgente (non li accoda): con una lettura da CD uno scorrimento veloce perderebbe
 * l'ultimo evento e i riquadri resterebbero disallineati. Quindi `setImageIdIndex` parte senza
 * essere restituito (con un `catch`: il rifiuto di un'immagine non leggibile arriva comunque a
 * chi ascolta `IMAGE_LOAD_ERROR`, e qui non deve diventare un rifiuto non raccolto).
 *
 * Con la soppressione finita prima dell'evento del bersaglio (`STACK_NEW_IMAGE` parte a lettura
 * conclusa) l'eco tornerebbe indietro: lo ferma la guardia d'eco (`allineamento-calcolo.ts`). La
 * sorgente resta dove l'ha messa l'utente.
 *
 * Ogni riquadro deve ancora mostrare la pila che ha ancorato: `showSeriesInViewport` scrive
 * `state.assignments` **prima** del `setStack` e annuncia `assignment-changed` dopo, e in mezzo lo
 * `STACK_NEW_IMAGE` (indice 0) della serie nuova arriverebbe qui con le ancore vecchie.
 */
function allineaBersaglio(
  _sync: unknown,
  sorgente: Types.IViewportId,
  bersaglio: Types.IViewportId,
  evento: Event
): void {
  const ancore = state.allineamento
  // Il synchronizer dà gli id del motore: ancore, assegnazioni e guardia sono per posto.
  const da = postoDelMotore(sorgente.viewportId)
  const a_ = postoDelMotore(bersaglio.viewportId)
  const a = ancore?.get(da)
  const b = ancore?.get(a_)
  if (!a || !b) return
  const engine = getEngine()
  const s = engine.getViewport(sorgente.viewportId) as Types.IStackViewport | undefined
  const t = engine.getViewport(bersaglio.viewportId) as Types.IStackViewport | undefined
  if (typeof s?.getImageIds !== 'function' || typeof t?.getImageIds !== 'function') return
  const nBersaglio = t.getImageIds().length
  if (
    !ancoraValida(a, state.assignments.get(da), s.getImageIds().length) ||
    !ancoraValida(b, state.assignments.get(a_), nBersaglio)
  ) {
    return
  }
  const dettaglio = (evento as CustomEvent<{ imageIdIndex?: number }>).detail
  const indice = typeof dettaglio?.imageIdIndex === 'number' ? dettaglio.imageIdIndex : s.getCurrentImageIdIndex()
  if (guardiaEco.eEco(evento, da, indice)) return
  const voluto = bersaglioDi(a, indice, b, nBersaglio)
  // Propaga solo se il bersaglio si sposta davvero (clamp agli estremi: resta fermo). «Già lì» si
  // decide sull'immagine **mostrata**, non sull'indice richiesto: una lettura fallita lo lascia su
  // `voluto` mentre il riquadro mostra ancora l'immagine vecchia.
  const mostrato = immagineMostrata(t)
  if (decisioneBersaglio(mostrato, t.getCurrentImageIdIndex(), voluto, guardiaEco.fallita(a_, voluto)) === 'niente') {
    contatori.syncSaltate++
    return
  }
  guardiaEco.imposta(a_, voluto, t.getImageIds()[voluto])
  contatori.syncPropagazioni++
  void richiediIndice(t, voluto, mostrato).catch(() => guardiaEco.annulla(a_, voluto))
}

/** Tiene traccia del synchronizer appena creato: `destroySyncs` e `withSyncsPaused` partono da qui. */
function registra(sync: Synchronizer): Synchronizer {
  attivi.push(sync)
  return sync
}

/** Ricostruisce i synchronizer sui viewport correnti (dopo cambi layout). */
/** Mentre `recupero.ts` rimette le pile: la prima tornata non deve seguire le altre, ognuna ha la sua posizione. */
let sospesi: string | null = null
/** Solo finché dura `disposizione`: chi la cambia ha riquadri nuovi, che non aspettano le pile di prima. */
export function sospendiSync(disposizione: string): void {
  sospesi = disposizione
}
export function riprendiSync(): void {
  if (sospesi === null) return
  sospesi = null
  rebuildSync()
}

export function rebuildSync(): void {
  // Se l'allineamento sopravvive alla ricostruzione (è cambiato un riquadro non ancorato, o se n'è
  // liberato uno), le echi attese restano. Le voci sono per posto e
  // scadono da sole (`SCADENZA_ECO_MS`); le invalidazioni di `allineamento.ts` girano prima di qui,
  // quindi un allineamento caduto è già `null`. Senza, l'eco di un riquadro ancorato arrivata dopo la
  // ricostruzione era presa per uno scorrimento vero e la sorgente andava avanti di un passo.
  destroySyncs(state.allineamento !== null && state.layout !== 'mpr')
  if (sospesi === state.layout) return
  sospesi = null
  if (state.layout === 'mpr') {
    // In MPR zoom e pan sono uniformi sui tre piani, sempre: è una proprietà della
    // ricostruzione, non un'opzione (il pulsante "Sincronizza" è disabilitato). Lo scorrimento
    // non ha bisogno di sincronia: le linee del crosshair seguono da sole le camere. Non si usa
    // createCameraPositionSynchronizer, che allineerebbe le camere di piani ortogonali.
    const zoomPanSync = registra(
      SynchronizerManager.createSynchronizer(`sync-mpr-zoom-${Date.now()}`, Enums.Events.CAMERA_MODIFIED, zoomPanSoloSeCambiato)
    )
    // CS-AGGANCIO(2): `syncColormap: false` non evita la registrazione di COLORMAP_MODIFIED — verifica: `createVOISynchronizer` in tools/synchronizers
    // La finestra è uniforme per lo stesso motivo: il WindowLevelTool agisce sul solo viewport
    // sotto il mouse, mentre la tendina dei preset cicla già i tre piani in applyPreset (e
    // toggleInvert fa lo stesso: restano espliciti). `syncColormap: false` impedisce la copia
    // della colormap ma non la registrazione dell'evento ausiliario COLORMAP_MODIFIED, che
    // createVOISynchronizer aggiunge sempre: Lastra non usa colormap, quindi è inerte.
    const voiSync = registra(
      synchronizers.createVOISynchronizer(`sync-mpr-voi-${Date.now()}`, {
        syncInvertState: true,
        syncColormap: false
      })
    )
    for (const id of MPR_IDS) {
      const ref = { renderingEngineId: ENGINE_ID, viewportId: id }
      zoomPanSync.add(ref)
      voiSync.add(ref)
    }
    return
  }
  if (!state.syncEnabled) return
  const ids = currentViewportIds().filter((id) => state.assignments.has(id))
  if (ids.length < 2) return

  // Con l'allineamento attivo il synchronizer di serie è sostituito da quello allineato, sui soli
  // riquadri ancorati e solo se ognuno mostra ancora la serie che ha ancorato;
  // lo zoom e lo spostamento restano quelli di serie su tutti i riquadri assegnati.
  const ancore = state.allineamento
  const ancorati = ancore ? [...ancore.keys()].filter((id) => ids.includes(id)) : []
  const allineato =
    ancore !== null &&
    ancorati.length >= 2 &&
    ancorati.length === ancore.size &&
    ancorati.every((id) => state.assignments.get(id) === ancore.get(id)?.seriesUID)
  let serieSync: Synchronizer
  if (allineato) {
    serieSync = registra(
      SynchronizerManager.createSynchronizer(`sync-align-${Date.now()}`, Enums.Events.STACK_NEW_IMAGE, allineaBersaglio)
    )
  } else {
    // CS-AGGANCIO(36): stesso evento e stesse opzioni di `createStackImageSynchronizer`, con il
    // callback che non sincronizza fra FrameOfReference diversi (dalla 5.19.1 la libreria lo fa).
    serieSync = registra(
      SynchronizerManager.createSynchronizer(
        `sync-stack-${Date.now()}`,
        Enums.Events.STACK_NEW_IMAGE,
        sincronizzaSeStessoFoR,
        { auxiliaryEvents: [{ name: 'VOLUME_NEW_IMAGE' }] }
      )
    )
  }
  const zoomPanSync = registra(synchronizers.createZoomPanSynchronizer(`sync-zoom-${Date.now()}`))
  if (allineato) collegaGuardia(ancorati)
  for (const id of ids) {
    const ref = { renderingEngineId: ENGINE_ID, viewportId: motoreDi(id) }
    if (!allineato || ancorati.includes(id)) serieSync.add(ref)
    zoomPanSync.add(ref)
  }
}

export function toggleSync(): void {
  state.syncEnabled = !state.syncEnabled
  rebuildSync()
  emit('sync-changed', state.syncEnabled)
  setStatus(state.syncEnabled ? t('sync.attiva') : t('sync.disattivata'))
}
