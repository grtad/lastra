import { Enums, eventTarget, type Types } from '@cornerstonejs/core'
import type { SeriesInfo } from '../types'
import { getEngine, postoDelMotore } from './engine'
import { resumeSeriesPasses, riallineaPassata, startSeriesPass, stopSeriesPass, suspendSeriesPasses } from './series-loader'
import { emit, getSeries, on, setStatus, state } from './state'
import { initLoadErrorWatch } from './load-errors'
import { azzeraOrientamento } from './orientamento'
import type { FotoPila } from './foto-pile'
import { idDellaSessione, numeroSessione, provaChiusura, provaChiusuraStudio } from './sessione-stato'
import { t } from '../../../shared/testi'

/**
 * Ferma la lettura anticipata su tutti i viewport a stack: si chiama all'avvio di una scansione,
 * perché una passata partita prima continuerebbe a tirare giù l'intera serie contendendo la
 * testina del lettore alla scansione appena cominciata.
 *
 * Il nome resta quello di prima perché resta lo stesso aggancio nel flusso di `app.ts`: è
 * cambiato solo chi viene chiamato. `stackPrefetch` di Cornerstone è sostituito dalla passata
 * ordinata di `series-loader.ts` (fino a cinque letture simultanee contro una)
 * e nessun percorso lo accende più: le `stackPrefetch.disable` di cautela sono state tolte
 * dopo la verifica sulla sorgente della libreria — senza lo stato creato da
 * `enable`, `disable` non entrava nel ramo che svuota la coda e non toccava nulla.
 */
export function suspendPrefetchAll(): void {
  suspendSeriesPasses()
}

/**
 * Riprende la passata sospesa. Va chiamata quando l'**ultima** scansione finisce: legarla al
 * completamento delle singole serie lasciava spento per sempre il prefetch di un viewport la cui
 * serie non era cresciuta — per esempio quella del primo studio in un confronto multi-studio,
 * dove basta aprire il secondo disco per perderlo.
 */
export function resumePrefetchAll(): void {
  if (state.scans.size > 0) return
  resumeSeriesPasses()
  // Se nel frattempo nessuna passata era in corso ma un viewport mostra una serie, la lettura
  // ordinata comincia adesso che il lettore è libero.
  if (state.seriesLoad === null) {
    const attivo = state.assignments.get(state.activeViewportId)
    if (attivo) startSeriesPass(attivo, currentIndexOf(state.activeViewportId))
  }
}

/** Indice dell'immagine mostrata nel viewport, o 0 se non è (ancora) una pila. */
function currentIndexOf(viewportId: string): number {
  try {
    const vp = getEngine().getViewport(viewportId) as Types.IStackViewport | undefined
    const i = vp?.getCurrentImageIdIndex?.()
    return typeof i === 'number' && i >= 0 ? i : 0
  } catch {
    return 0
  }
}

/**
 * L'utente è saltato a un'altra posizione della pila: la passata riparte da lì. La sua
 * posizione è più importante dell'ordine già cominciato — è l'immagine che sta aspettando.
 */
export function noteStackPosition(viewportId: string, index: number): void {
  if (state.scans.size > 0) return
  const seriesUID = state.assignments.get(viewportId)
  if (!seriesUID || viewportId !== state.activeViewportId) return
  if (state.seriesLoad?.seriesUID !== seriesUID) return
  startSeriesPass(seriesUID, index)
}

/** True se le due pile sono la stessa cosa: stessa lunghezza e stessi imageId nello stesso posto. */
function samePila(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

/**
 * Un numero per viewport, incrementato da chiunque stia per chiamare `setStack` su di lui.
 *
 * Il ricontrollo di `state.assignments` dopo l'attesa impedisce di *annunciare* l'assegnazione
 * sbagliata, ma non impedisce a una `setStack` obsoleta di **toccare il viewport**: quando è
 * partita era ancora quella giusta. Sul percorso GPU Cornerstone scarta di norma la risposta
 * tardiva; sul fallback senza WebGL la 5.19.6 (come già la 5.11.3, la 5.8.2 e la 5.6.3) confronta
 * l'indice invece dell'imageId e non scarta da sé la risposta tardiva, quindi due clic ravvicinati
 * in sidebar potevano lasciare a schermo l'immagine della serie abbandonata sotto un'assegnazione
 * che diceva l'altra. Il token dice quale richiesta è l'ultima arrivata; chi si accorge di non
 * esserlo più rimette la pila della vincente invece di limitarsi a uscire.
 */
const stackTokens = new Map<string, number>()

function nextStackToken(viewportId: string): number {
  const token = (stackTokens.get(viewportId) ?? 0) + 1
  stackTokens.set(viewportId, token)
  return token
}

/**
 * La **generazione dell'assegnazione**, distinta dai token di pila: la incrementa solo
 * `showSeriesInViewport` (un'apertura nuova), mai `refreshCompletedSeries` (un aggiornamento della
 * stessa serie). I token di pila dicono chi ha scritto per ultimo la pila; questa dice a quale
 * apertura appartiene l'orientamento mostrato. Serve alla regola «una serie aperta parte dritta» con il
 * completamento progressivo: se mentre l'apertura attende `setStack` la stessa serie cresce e un
 * refresh le prende il token, l'apertura non è stata scavalcata da un'altra serie e va comunque
 * finalizzata; viceversa un refresh su una serie **già** aperta deve conservare l'orientamento.
 *
 * Per viewport, l'ultima apertura cominciata: la voce c'è solo finché è pendente.
 */
const aperture = new Map<string, number>()
/**
 * Non torna mai indietro, nemmeno quando una voce di `aperture` viene cancellata: un'apertura
 * vecchia ancora in attesa non deve mai avere il numero di una nuova.
 */
let ultimaApertura = 0

function nextApertura(viewportId: string): number {
  const generazione = ++ultimaApertura
  aperture.set(viewportId, generazione)
  return generazione
}

/** Vero finché l'ultima apertura del viewport non ha azzerato l'orientamento: la camera mostrata è ancora della serie precedente. */
export function aperturaPendente(viewportId: string): boolean {
  return aperture.has(viewportId)
}

/** Chiude l'apertura `generazione`, ma solo se è ancora l'ultima: una più recente resta pendente. */
function chiudiApertura(viewportId: string, generazione: number): void {
  if (aperture.get(viewportId) === generazione) aperture.delete(viewportId)
}

/**
 * `setStack` legata alla sessione dei dati. Sul ripiego CPU
 * `setStack` passa dal pool e **rigetta** se la lettura fallisce: una pila in apertura quando
 * arriva «Chiudi» riceve il 403 della sessione chiusa (il filtro della coda di `cancelImageLoadSafely`
 * toglie solo le miniature e lascia arrivare al loader le richieste `Interaction`), e il rigetto
 * salirebbe fino a `runUi`, che lo scrive in barra sopra «Studio chiuso» o sopra il messaggio dello
 * studio successivo. La sessione si fotografa **prima**
 * dell'attesa: se nel frattempo è cambiata il rigetto si assorbe e il chiamante esce (`false`);
 * un errore della sessione corrente resta visibile com'era.
 */
// CS-AGGANCIO(7): stesso divario fra i due percorsi di `setStack` — sul CPU il rigetto della prima immagine si propaga, sul GPU no
//
// Anche il **viewport** si fotografa. Un riquadro ricreato da `liberaRiquadro` ha un
// oggetto nuovo con un id del motore nuovo, e la `setStack` partita sul vecchio, riuscita o
// rigettata, non riguarda più niente di ciò che si vede: si scarta in silenzio (`'viewport'`), e chi
// chiama passa al riquadro successivo invece di fermarsi come per una sessione chiusa.
async function impilaNellaSessione(
  vp: Types.IStackViewport,
  imageIds: string[],
  indice: number
): Promise<'ok' | 'sessione' | 'viewport'> {
  const sessione = numeroSessione()
  // Solo a sessione invariata: a «Chiudi» anche i riquadri sono ricreati, ma quel caso è della guardia
  // di sessione, e le due guardie non devono coprirsi (il rosso di `senzaSessionePila`).
  const smontato = (): boolean =>
    !provaChiusuraStudio.senzaIdentitaViewport && numeroSessione() === sessione && getEngine().getViewport(vp.id) !== vp
  try {
    await attesaDellaPila(vp, imageIds, indice)
  } catch (err) {
    if (!provaChiusura.senzaSessionePila && numeroSessione() !== sessione) return 'sessione'
    if (smontato()) return 'viewport'
    // La pila di uno studio chiuso nel frattempo, su un
    // riquadro **sopravvissuto** (mostra già un altro studio, quindi non è stato ricreato). Il
    // rigetto è il 403 degli id chiusi e non riguarda niente di ciò che si vede. Il riquadro
    // ricreato resta della guardia d'identità qui sopra: le due non si coprono.
    const sopravvissuto = getEngine().getViewport(vp.id) === vp
    if (!provaChiusuraStudio.senzaPilaChiusa && sopravvissuto && imageIds.length > 0 && !idDellaSessione(imageIds[Math.min(Math.max(indice, 0), imageIds.length - 1)])) return 'viewport'
    throw err
  }
  return smontato() ? 'viewport' : 'ok'
}

/** Vero sul ripiego senza WebGL: `useCPURendering` è un campo pubblico dello `StackViewport`, non nei tipi. */
function suRipiegoCpu(vp: Types.IStackViewport): boolean {
  return (vp as unknown as { useCPURendering?: boolean }).useCPURendering === true
}

/**
 * L'attesa di `setStack`. Sul ripiego CPU la promessa si conclude solo se, quando
 * arriva la prima immagine, l'indice corrente è ancora quello chiesto: se l'utente ha già scorso
 * (`successCallback` esce senza risolvere né rigettare) l'attesa non finirebbe mai, e l'apertura con
 * lei: niente `assignment-changed`, niente passata. Lì vince anche il primo `STACK_NEW_IMAGE` di
 * un'immagine **di questa pila a un altro indice**, cioè l'immagine dello scorrimento arrivata a
 * schermo. L'evento dell'indice chiesto non conta: per quello si aspetta `setStack`, come prima. Sul
 * GPU `setStack` si conclude sempre e niente cambia. Il ramo che perde non lascia un rigetto non
 * raccolto, e gli ascoltatori si tolgono in ogni caso. Vince anche l'arrivo della prima immagine quando la
 * pila del riquadro non è più questa e `setStack` non si è conclusa (passo `CHIUDI-STUDIO-ATTESA-ALTRUI-CPU`).
 */
// CS-AGGANCIO(7): sul ripiego CPU `setStack` non si conclude se l'indice cambia prima della prima immagine — verifica: `StackViewport.js` `_loadAndDisplayImageCPU` (`successCallback`)
function attesaDellaPila(vp: Types.IStackViewport, imageIds: string[], indice: number): Promise<unknown> {
  const caricata = vp.setStack(imageIds, indice)
  if (!suRipiegoCpu(vp)) return caricata
  caricata.catch(() => undefined)
  let stacca = (): void => undefined
  const scorsa = new Promise<void>((risolvi) => {
    const ascolta = (evento: Event): void => {
      const d = (evento as CustomEvent<{ imageId?: string; imageIdIndex?: number }>).detail
      if (d?.imageIdIndex !== indice && typeof d?.imageId === 'string' && imageIds.includes(d.imageId)) risolvi()
    }
    // Un'altra pila ha preso il riquadro, e l'utente l'ha scorsa prima che la
    // prima immagine di questa arrivasse. Arrivata, `successCallback` esce a indice cambiato: `setStack` non si
    // conclude più e nessuna immagine di questa pila andrà a schermo, quindi l'attesa (con i suoi id e
    // l'ascoltatore) resterebbe appesa al riquadro. `IMAGE_LOADED` corre su un'altra catena di promesse:
    // si lascia finire il giro dei microtask, e se `setStack` si è conclusa (immagine tardiva accettata a indice
    // uguale, `-TARDIVA-CPU`) la gara è già vinta da lei.
    // La condizione è quella con cui `successCallback` scarta l'immagine (indice corrente diverso, anche dopo uno
    // scorrimento verso una fetta che non arriva: `-ATTESA-ILLEGGIBILE-CPU`), letta dopo il giro dei microtask.
    const caricataLei = (evento: Event): void => {
      const id = (evento as CustomEvent<{ image?: { imageId?: string } }>).detail?.image?.imageId
      if (id !== imageIds[indice]) return
      setTimeout(() => {
        if (vp.getImageIds() !== imageIds || vp.getCurrentImageIdIndex() !== indice) risolvi()
      }, 0)
    }
    vp.element.addEventListener(Enums.Events.STACK_NEW_IMAGE, ascolta)
    eventTarget.addEventListener(Enums.Events.IMAGE_LOADED, caricataLei)
    stacca = () => {
      vp.element.removeEventListener(Enums.Events.STACK_NEW_IMAGE, ascolta)
      eventTarget.removeEventListener(Enums.Events.IMAGE_LOADED, caricataLei)
    }
  })
  return Promise.race([caricata, scorsa]).finally(() => stacca())
}

/**
 * Rimette nel viewport la pila della richiesta vincente, cioè quella dichiarata da
 * `state.assignments`. Non incrementa il token e non si richiama: se anche questa `setStack`
 * finisse fuori tempo, la richiesta che l'ha scavalcata farà lo stesso controllo per sé — una
 * catena di riapplicazioni sarebbe un anello senza fine su un utente che continua a cliccare.
 */
// CS-AGGANCIO(7): risposta tardiva di `setStack` scartata sul percorso GPU ma non sul ripiego CPU — verifica: `StackViewport.js` `setStack`/`_setImageIdIndex` sui due percorsi
async function riapplicaPilaVincente(
  vp: Types.IStackViewport,
  engine: ReturnType<typeof getEngine>,
  abbandonata?: string[]
): Promise<void> {
  if (engine.getViewport(vp.id) !== vp) return
  const vincente = getSeries(state.assignments.get(postoDelMotore(vp.id)))
  // `imageIds` è ricreato come array nuovo a ogni crescita della serie: il confronto è sul
  // contenuto, l'identità non direbbe niente.
  if (!vincente) return
  // La pila sola non basta. `setStack` scrive `imageIds` subito, e sul ripiego CPU
  // l'immagine della pila abbandonata, arrivata per ultima allo stesso indice, è accettata: la pila
  // dice la vincente, lo schermo la perdente. Si decide anche sull'immagine **mostrata**, come
  // `immagineMostrata` di `sync.ts`, ma solo sul ripiego CPU: sul GPU la risposta tardiva è scartata,
  // e un'immagine estranea a schermo è soltanto quella di prima, finché la lettura della vincente
  // non arriva (un `setStack` in più lì sarebbe una lettura inutile). Nessuna immagine a schermo vuol
  // dire che la lettura della vincente è ancora in corso.
  const mostrata = suRipiegoCpu(vp) ? (vp.getCornerstoneImage?.() as { imageId?: string } | undefined)?.imageId : undefined
  // Un'immagine a schermo che non è della pila abbandonata (quella di prima, finché la vincente non arriva) non va
  // corretta: rifare la vincente da 0 cancellerebbe lo scorrimento già chiesto (`-RIAPPLICA-SCORSO-CPU`).
  const schermoGiusto =
    mostrata === undefined || vincente.imageIds.includes(mostrata) || (abbandonata !== undefined && !abbandonata.includes(mostrata))
  if (samePila(vincente.imageIds, vp.getImageIds()) && schermoGiusto) return
  if ((await impilaNellaSessione(vp, vincente.imageIds, 0)) !== 'ok') return
  if (engine.getViewport(vp.id) !== vp) return
  vp.render()
}

/**
 * Rifà le pile già aperte quando le immagini di una serie sono cambiate: perché la scansione ne
 * ha trovate altre, o perché la passata di lettura ne ha cambiato l'ordine (la geometria arriva
 * dopo, e con essa l'ordinamento per posizione nello spazio). In entrambi i casi l'immagine
 * visualizzata, la finestra e la camera vanno conservate: chi guarda non deve accorgersene.
 */
export async function refreshCompletedSeries(completed: SeriesInfo[]): Promise<void> {
  const completedByUID = new Map(completed.map((series) => [series.seriesInstanceUID, series]))
  if (completedByUID.size === 0) return

  const engine = getEngine()
  for (const viewport of engine.getViewports()) {
    // I viewport volume hanno proprietà diverse (e possono restituire null): qui setStack è
    // pertinente soltanto ai viewport stack.
    if (viewport.type !== Enums.ViewportType.STACK) continue
    // Un precedente setStack può aver lasciato tempo all'utente di ricostruire il layout.
    if (engine.getViewport(viewport.id) !== viewport) continue

    const vp = viewport as Types.IStackViewport
    // Il motore dà il suo id (nuovo a ogni rimontaggio del riquadro): le mappe di Lastra sono per posto.
    const posto = postoDelMotore(vp.id)
    const seriesUID = state.assignments.get(posto)
    const series = seriesUID ? completedByUID.get(seriesUID) : undefined
    // Il confronto è sull'array intero e non sulla sola lunghezza: un riordino ha la stessa
    // lunghezza di prima e sarebbe passato inosservato, lasciando la pila mostrata e l'indice
    // della sidebar a raccontare due cose diverse.
    if (!series || samePila(series.imageIds, vp.getImageIds())) continue

    const currentImageId = vp.getCurrentImageId()
    const currentIndex = vp.getCurrentImageIdIndex()
    // Se l'apertura di questa serie non ha ancora finito, camera e finestra mostrate sono quelle
    // della serie precedente (rotazione compresa): non vanno riportate sulla pila nuova, ci pensa
    // l'apertura a finalizzarla (una serie aperta parte dritta). Con l'apertura finita, invece, si conservano.
    const eraPendente = aperturaPendente(posto)
    // CS-AGGANCIO(8): `setStack` azzera VOI/invert/camera, da salvare prima e riapplicare dopo — verifica: `StackViewport.js` `setStack` (resetProperties/resetCamera interni)
    const properties = vp.getProperties()
    const camera = vp.getCamera()
    const newImageIds = [...series.imageIds]
    const matchingIndex = newImageIds.indexOf(currentImageId)
    // In condizioni normali l'imageId resta presente; il ripiego evita comunque un indice
    // fuori pila se una sorgente anomala lo avesse sostituito.
    const nextIndex =
      matchingIndex >= 0 ? matchingIndex : Math.min(Math.max(currentIndex, 0), newImageIds.length - 1)

    // La pila cambia sotto i piedi della passata. Se è solo riordinata la passata prosegue sul
    // nuovo ordine (è lei stessa a provocare il riordino); se è cresciuta si ferma.
    if (!riallineaPassata(series.seriesInstanceUID, newImageIds, nextIndex)) stopSeriesPass()
    const myToken = nextStackToken(posto)
    // Una pila della sessione chiusa: con lei sono chiuse anche le altre di questo giro.
    const impilata = await impilaNellaSessione(vp, newImageIds, nextIndex)
    if (impilata === 'sessione') return
    if (impilata === 'viewport') continue

    // Il completamento di una serie e un clic dell'utente possono incrociarsi sullo stesso
    // viewport: se il clic è arrivato dopo, questa setStack gli ha appena scritto sopra la
    // pila vecchia e va disfatta, non solo abbandonata.
    if (stackTokens.get(posto) !== myToken) {
      await riapplicaPilaVincente(vp, engine)
      continue
    }

    // Durante il caricamento l'utente può cambiare serie o layout: non applicare alla nuova
    // immagine finestra, flip o camera appartenenti alla precedente.
    if (state.assignments.get(posto) !== seriesUID || engine.getViewport(vp.id) !== vp) continue

    if (!eraPendente) {
      vp.setProperties(properties)
      vp.setCamera(camera)
    }
    vp.render()
    // Una passata fermata non riparte qui ma in resumePrefetchAll(), che copre anche i viewport la
    // cui serie non è cresciuta.
  }
}

/**
 * Mostra una serie in un viewport stack, partendo dalla prima immagine. Con `foto` la rimette com'era prima di una
 * caduta della scheda video (`recupero.ts`): stessa immagine, finestra, zoom e orientamento, senza ripetere gli avvisi.
 */
export async function showSeriesInViewport(viewportId: string, seriesUID: string, foto?: FotoPila): Promise<void> {
  const series = getSeries(seriesUID)
  if (!series) return
  const engine = getEngine()
  const vp = engine.getViewport(viewportId) as Types.IStackViewport | undefined
  if (!vp) return

  state.assignments.set(viewportId, seriesUID)
  const ritrovata = foto?.seriesUID === seriesUID ? series.imageIds.indexOf(foto.imageId) : -1
  const ripresa = ritrovata >= 0 ? foto : undefined
  const indice = Math.max(0, ritrovata)
  // Diagnostica: aprire una serie mentre il disco viene ancora letto è il momento in cui la
  // testina è più contesa, ed è la cosa che il registro deve poter spiegare.
  if (!ripresa) void window.api.diagMark(
    `serie aperta: n° ${series.seriesNumber ?? '?'} "${series.seriesDescription}" ` +
      `(${series.imageIds.length} immagini, scansioni attive: ${state.scans.size})`
  )
  // Si apre sulla prima immagine, non sulla centrale (che resta la copertina della sidebar):
  // lo scorrimento deve cominciare dall'inizio della serie, come su ogni altro visualizzatore.
  // Sul lettore ottico è anche l'indice giusto per il prefetch, che riempie a partire
  // dall'immagine corrente: dalla prima procede nell'ordine in cui i file stanno sul disco.
  // Il cambio serie annulla la passata precedente: le sue letture appartengono a un'altra pila.
  stopSeriesPass()
  const miaApertura = nextApertura(viewportId)
  const myToken = nextStackToken(viewportId)
  // Ogni uscita chiude l'apertura nel `finally`, che finisce prima di `vp.render()` e di
  // `assignment-changed`. Un'apertura rigettata non deve restare pendente: i refresh successivi
  // smetterebbero di riportare la camera sulle pile di questo viewport.
  try {
    // «Chiudi» è arrivato durante l'attesa, o il riquadro è stato ricreato dalla chiusura di uno
    // studio: niente da finalizzare e niente da dire in barra.
    if ((await impilaNellaSessione(vp, series.imageIds, indice)) !== 'ok') return

    // Se nel frattempo è partita un'altra richiesta sullo stesso viewport, questa ha appena
    // scritto la pila di una serie che l'utente ha già abbandonato: uscire e basta lascerebbe
    // quella pila a schermo sul fallback senza WebGL. Se però la richiesta arrivata dopo è un
    // `refreshCompletedSeries` della **stessa** serie (la scansione l'ha fatta crescere mentre
    // questa apertura aspettava), l'apertura non è stata abbandonata: va finalizzata, o la serie
    // resterebbe con l'orientamento della precedente e senza `assignment-changed`.
    if (stackTokens.get(viewportId) !== myToken) {
      // Anche la riapplicazione è un `setStack` che può rigettare: l'apertura non resta pendente.
      await riapplicaPilaVincente(vp, engine, series.imageIds)
      if (aperture.get(viewportId) !== miaApertura) return
    }

    // Su un CD `setStack` può metterci secondi, e due clic ravvicinati in sidebar mettono due
    // caricamenti in volo sullo stesso viewport: se il primo si conclude per ultimo, senza questa
    // guardia annuncia sé stesso come assegnazione corrente e lo stato finisce per dichiarare una
    // serie diversa da quella visibile — con overlay, evidenziazione e repere tutti sbagliati.
    // È lo stesso controllo che refreshCompletedSeries fa dopo il suo setStack, e qui vale anche
    // per la passata di lettura: farla partire su una pila già sostituita significherebbe tenere
    // occupata la testina per la serie che l'utente ha appena abbandonato.
    if (state.assignments.get(viewportId) !== seriesUID || engine.getViewport(viewportId) !== vp) return

    // Una serie nuova parte dritta. `setStack` azzera lo specchio ma non la
    // rotazione: Cornerstone salva la presentazione (rotazione, zoom, pan) e la rimette anche a
    // pila nuova (CS-AGGANCIO(27), vedi `azzeraOrientamento`). Qui e non in `refreshCompletedSeries`,
    // che deve conservare l'orientamento delle serie già aperte (e salta il ripristino della camera
    // mentre un'apertura non ha finito).
    if (ripresa) {
      // Solo se l'immagine è arrivata: `setStack` non rigetta quando la lettura fallisce, e la camera di prima su un
      // riquadro vuoto resterebbe nella presentazione, rimpicciolendo la serie alla riapertura.
      if ((vp.getCornerstoneImage() as { imageId?: string } | undefined)?.imageId === ripresa.imageId) {
        vp.setProperties(ripresa.proprieta)
        vp.setCamera(ripresa.camera)
      }
    } else azzeraOrientamento(vp)
  } finally {
    chiudiApertura(viewportId, miaApertura)
  }
  vp.render()
  vp.element.closest('.cell')?.classList.add('has-image')

  // Sul lettore ottico ogni lettura contende la testina alla scansione, anche se la serie aperta
  // proviene da una sorgente già conclusa: la passata comincia solo a lettore libero.
  if (state.scans.size === 0) startSeriesPass(seriesUID, indice)

  if (ripresa) {
    // La barra è di chi ha rimesso la serie.
  } else if (!series.effectivePixelSpacing) {
    setStatus(t('misure.nonCalibrate', { serie: series.seriesDescription }), 'warn')
  } else if (series.detectorCalibration) {
    setStatus(t('misure.calibrazioneDetettore'), 'warn')
  }

  emit('assignment-changed', viewportId)
}

/**
 * Aggancia i viewport agli eventi che cambiano le pile sotto di loro. Chiamata una volta
 * all'avvio: l'alternativa sarebbe che `series-loader.ts` importasse questo modulo, che a sua
 * volta lo importa già — un anello di dipendenze per una riga sola.
 */
export function initDisplay(): void {
  // Un'immagine che non si carica non deve più tacere: avviso in barra, una volta per serie.
  initLoadErrorWatch()
  on('series-restacked', (payload) => {
    const series = getSeries(payload as string)
    if (series) void refreshCompletedSeries([series])
  })
}
