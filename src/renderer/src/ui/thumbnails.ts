/**
 * Coda delle miniature della sidebar (separata da `ui/sidebar.ts` senza cambiarne il
 * comportamento).
 *
 * Proprietario dello stato: questo modulo possiede la coda (`thumbnailQueue`), il contatore
 * delle letture attive, l'insieme degli imageId in volo, il contrassegno di generazione, la
 * mappa dei lavori pendenti per canvas e l'`IntersectionObserver`. La sidebar possiede le canvas
 * e le mappe del DOM (`studyCards`, `seriesElements`, `seriesParts`) e passa qui la sola canvas.
 *
 * Dipendenze ammesse: `@cornerstonejs/core` (`loadImageToCanvas`), `../viewer/cs-compat`,
 * `../viewer/state` in sola lettura (`state.scans`), i tipi. Nessuna importazione da
 * `./sidebar` né da `../app`.
 *
 * Nessun effetto all'importazione: l'observer si crea in `initThumbnails(listEl)`, chiamata una
 * volta in testa a `initSidebar()` prima che si registrino gli ascoltatori che possono accodare.
 */
import { cache, utilities as csUtils } from '@cornerstonejs/core'
import { cancelImageLoadSafely } from '../viewer/cs-compat'
import type { SeriesInfo } from '../types'
import { state } from '../viewer/state'

interface ThumbnailJob {
  canvas: HTMLCanvasElement
  imageId: string
  /** La scheda video è caduta mentre si disegnava: Cornerstone non lo concluderà mai, e il posto è già stato ridato. */
  perso?: boolean
}

const thumbnailQueue: ThumbnailJob[] = []
let activeThumbnailLoads = 0
// Gli imageId delle letture già partite. Svuotare la coda non ferma le letture in volo: quelle
// finivano dopo `cache.purgeCache()` di `closeAll`, rimettendo in cache le immagini del paziente
// appena chiuso e tenendo occupata la testina del lettore mentre l'utente ne apre un altro.
const inFlightThumbnailIds = new Set<string>()
/** I lavori partiti e non conclusi, per ritrovare quelli che una caduta della scheda video lascia appesi. */
const inVolo = new Set<ThumbnailJob>()
/** Vero dalla caduta della scheda video al motore nuovo: nessuna miniatura parte. */
let ferme = false
// Contrassegno di generazione: un lavoro partito prima di una chiusura non deve più toccare
// nulla al ritorno, nemmeno per riaccodarsi — la coda ripartirebbe da sola sul paziente chiuso.
let thumbnailGeneration = 0
// Il lavoro pendente o in volo per ciascuna canvas. Quando `ensureThumbnail` ripunta la canvas
// sulla slice centrale vera, accodano sia l'IntersectionObserver sia il `finally` del lavoro
// vecchio: la stessa coppia (canvas, imageId) finiva in coda due volte e il secondo passaggio
// rifaceva un lavoro già fatto.
const pendingThumbnails = new Map<HTMLCanvasElement, string>()

function releaseThumbnailJob(job: ThumbnailJob): void {
  if (pendingThumbnails.get(job.canvas) === job.imageId) pendingThumbnails.delete(job.canvas)
}

function thumbnailConcurrency(): number {
  // Sul CD la testina è la risorsa scarsa: durante una scansione lasciamo passare una sola
  // lettura completa per volta; a scansione finita possiamo riempire più rapidamente la UI.
  return state.scans.size > 0 ? 1 : 4
}

export function pumpThumbnailQueue(): void {
  if (ferme) return
  while (activeThumbnailLoads < thumbnailConcurrency() && thumbnailQueue.length > 0) {
    const job = thumbnailQueue.shift() as ThumbnailJob
    if (!job.canvas.isConnected) {
      releaseThumbnailJob(job)
      continue
    }
    // Quando una serie si completa, ensureThumbnail ripunta la canvas sulla slice centrale
    // vera: il lavoro accodato prima è ormai superato e disegnerebbe l'immagine sbagliata.
    if (job.canvas.dataset.imageId !== job.imageId) {
      releaseThumbnailJob(job)
      continue
    }

    activeThumbnailLoads++
    const generazione = thumbnailGeneration
    inFlightThumbnailIds.add(job.imageId)
    inVolo.add(job)
    // Promise.resolve intercetta anche un'eventuale eccezione sincrona del loader. Il finally
    // è intenzionale: una miniatura illeggibile non deve bloccare tutte quelle successive.
    void Promise.resolve()
      .then(() =>
        // CS-AGGANCIO(13): `loadImageToCanvas` con `thumbnail: true` scrive uno stile inline (solo `!important` lo batte, styles/sidebar.css .thumb); `imageAspect`; deduplicazione delle richieste in volo — verifica: `loadImageToCanvas.js`
        // `imageAspect`: la canvas esce 256 px di altezza e larghezza proporzionale all'immagine,
        // così il riquadro non mostra il letterbox nero di un quadrato forzato.
        csUtils.loadImageToCanvas({
          canvas: job.canvas,
          imageId: job.imageId,
          thumbnail: true,
          imageAspect: true
        })
      )
      .then(() => {
        if (generazione !== thumbnailGeneration) return
        // Segnale per l'autorun: da qui in poi la canvas porta lo stile inline di Cornerstone,
        // e misurarla prima passerebbe anche senza la regola CSS che lo contrasta.
        if (job.canvas.dataset.imageId === job.imageId) job.canvas.dataset.thumbReady = '1'
      })
      .catch(() => {
        // Dopo una chiusura l'errore è l'annullamento che abbiamo chiesto noi: segnarlo
        // dipingerebbe di rosso la miniatura di uno studio che non è nemmeno più sullo schermo.
        if (generazione !== thumbnailGeneration) return
        // L'errore di un lavoro già superato non riguarda la miniatura attuale.
        if (job.canvas.dataset.imageId === job.imageId) job.canvas.classList.add('thumb-error')
      })
      .finally(() => {
        if (job.perso) return
        inVolo.delete(job)
        activeThumbnailLoads--
        inFlightThumbnailIds.delete(job.imageId)
        // La coda è stata annullata mentre questa lettura era in volo: riaccodare o ridisegnare
        // qui farebbe ripartire da sola la lettura del disco del paziente appena chiuso. La
        // coda **nuova** va però comunque pompata: le letture wadouri non si annullano davvero
        // (`cancelFn` assente) e i loro quattro posti restavano occupati finché non finivano —
        // e a quel punto nessuno faceva ripartire le miniature dello studio aperto dopo il
        // "Chiudi".
        if (generazione === thumbnailGeneration) {
          releaseThumbnailJob(job)
          // A lettore libero girano quattro letture insieme: se la canvas è stata ripuntata
          // mentre questa era già in volo, l'ordine di arrivo decideva quale immagine restava
          // sullo schermo — e a vincere poteva essere proprio la prima slice quasi nera che la
          // riassegnazione doveva sostituire. Si ridisegna con l'imageId corrente.
          const corrente = job.canvas.dataset.imageId
          if (corrente !== undefined && corrente !== job.imageId && job.canvas.isConnected) {
            queueThumbnail(job.canvas, corrente)
          }
        }
        pumpThumbnailQueue()
      })
  }
}

function queueThumbnail(canvas: HTMLCanvasElement, imageId: string): void {
  // Osservatore e `finally` del lavoro superato accodano la stessa coppia (canvas, imageId):
  // Cornerstone deduplica le richieste in volo, quindi il CD non veniva letto due volte, ma la
  // seconda copia occupava comunque uno dei quattro posti della coda per un lavoro già fatto.
  if (pendingThumbnails.get(canvas) === imageId) return
  pendingThumbnails.set(canvas, imageId)
  thumbnailQueue.push({ canvas, imageId })
  pumpThumbnailQueue()
}

export function cancelPendingThumbnails(): void {
  if (ferme) ridaiPosti()
  thumbnailQueue.length = 0
  pendingThumbnails.clear()
  thumbnailGeneration++
  // Le letture già partite (fino a quattro) proseguivano oltre `closeAll`: reinserivano in
  // cache le immagini appena purgate e tenevano la testina sul disco del paziente chiuso.
  // Non si usa `imageLoader.cancelLoadImage`: vedi `cancelImageLoadSafely` (CS-AGGANCIO 1).
  for (const imageId of inFlightThumbnailIds) cancelImageLoadSafely(imageId)
  inFlightThumbnailIds.clear()
}

/**
 * Toglie i lavori di uno studio chiuso dalla coda e da `pendingThumbnails`. Le letture
 * già partite non si annullano (durano quanto l'I/O del disco, poi si liberano): il loader le rifiuta e
 * il loro `finally` libera il posto. Le canvas le sgancia la sidebar togliendo la card.
 */
export function annullaMiniature(imageIds: Iterable<string>): void {
  if (ferme) ridaiPosti()
  const ids = new Set(imageIds)
  for (let i = thumbnailQueue.length - 1; i >= 0; i--) if (ids.has(thumbnailQueue[i].imageId)) thumbnailQueue.splice(i, 1)
  for (const [canvas, id] of [...pendingThumbnails]) if (ids.has(id)) pendingThumbnails.delete(canvas)
  pumpThumbnailQueue()
}

export function sospendiMiniature(): void {
  ferme = true
}

/**
 * Un lavoro la cui immagine è già in memoria era arrivato al disegno sul motore caduto, e non finirà: il suo posto si ridà.
 * Uno che sta ancora leggendo finirà da sé. Va chiamata prima che una chiusura svuoti la memoria, o non si distinguono più.
 */
function ridaiPosti(): void {
  for (const job of [...inVolo]) {
    if (!cache.isLoaded(job.imageId)) continue
    job.perso = true
    inVolo.delete(job)
    activeThumbnailLoads--
    inFlightThumbnailIds.delete(job.imageId)
    releaseThumbnailJob(job)
    // Se aspettava ancora il suo turno, non deve disegnare insieme al lavoro nuovo: Cornerstone ne perderebbe uno.
    cancelImageLoadSafely(job.imageId)
  }
}

/**
 * Le miniature dopo una caduta della scheda video, a motore nuovo (`viewer/recupero.ts`). Le miniature si rifanno tutte, quando si vedono: anche quelle già disegnate possono
 * essere diventate vuote, perché il browser tiene le tele sulla scheda.
 */
export function riprendiMiniature(): void {
  ferme = false
  ridaiPosti()
  for (const canvas of (thumbObserver.root as HTMLElement).querySelectorAll<HTMLCanvasElement>('canvas.thumb')) {
    if (!canvas.dataset.imageId) continue
    delete canvas.dataset.thumbReady
    thumbObserver.unobserve(canvas)
    thumbObserver.observe(canvas)
  }
  pumpThumbnailQueue()
}

// Creato da `initThumbnails`, non all'importazione: prima della separazione da `sidebar.ts` nasceva con il modulo, con
// `root: document.getElementById('study-list')`; ora riceve lo stesso elemento da `initSidebar`.
let thumbObserver!: IntersectionObserver

export function initThumbnails(listEl: HTMLElement): void {
  thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const canvas = entry.target as HTMLCanvasElement
        thumbObserver.unobserve(canvas)
        const imageId = canvas.dataset.imageId
        if (!imageId) continue
        // Il lazy loading decide *quando* accodare la miniatura; la coda decide quante letture
        // possono procedere contemporaneamente senza contendere il lettore alla scansione.
        queueThumbnail(canvas, imageId)
      }
    },
    { root: listEl, rootMargin: '200px' }
  )
}

/** Sgancia una canvas dall'observer (la sidebar lo fa per tutte prima di svuotare la lista). */
export function unobserveThumbnail(canvas: HTMLCanvasElement): void {
  thumbObserver.unobserve(canvas)
}

export function ensureThumbnail(canvas: HTMLCanvasElement, series: SeriesInfo): void {
  if (series.imageIds.length === 0) return

  const midId = series.imageIds[Math.floor(series.imageIds.length / 2)]
  const attuale = canvas.dataset.imageId
  // L'imageId viene fissato al primo lotto utile e non si ricalcola a ogni crescita: rileggerlo
  // costerebbe un'immagine intera dal CD per ogni lotto. Ma al primo lotto la serie ha spesso
  // due o tre immagini, quindi quel "centro" è in realtà una delle prime slice — su una TC del
  // cranio un riquadro quasi nero. Si riassegna perciò **una volta sola**, quando la serie è
  // completa e il centro vero è un'altra immagine.
  if (attuale && (canvas.dataset.thumbFinale === '1' || !series.complete)) return
  if (attuale === midId) {
    if (series.complete) canvas.dataset.thumbFinale = '1'
    return
  }

  if (attuale) thumbObserver.unobserve(canvas)
  canvas.dataset.imageId = midId
  // L'attributo significa "questa immagine è stata disegnata": cambiando immagine torna falso
  // finché il nuovo rendering non lo riscrive.
  delete canvas.dataset.thumbReady
  if (series.complete) canvas.dataset.thumbFinale = '1'
  thumbObserver.observe(canvas)
}

/** Sola diagnostica (autorun): posti occupati, coda e letture in volo. */
export function statoMiniature(): { attive: number; coda: number; inVolo: string[] } {
  return { attive: activeThumbnailLoads, coda: thumbnailQueue.length, inVolo: [...inFlightThumbnailIds] }
}
