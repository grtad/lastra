import { eventTarget, Enums } from '@cornerstonejs/core'
import { lookup } from '../dicom/metadata'
import { setStatus, state } from './state'
import { rifiutoGestito } from './rifiuti-dicomfs'
import { rigaImmagineNonLetta } from './esiti-lettura'
import { t } from '../../../shared/testi'

/**
 * Immagini che non si caricano: avviso in barra di stato, una volta per serie.
 *
 * Fino alla 1.1.4 un'immagine della pila che non arrivava lasciava il riquadro fermo sulla
 * precedente, o nero, senza una parola: il clic sulla sidebar chiama `showSeriesInViewport` con
 * `void`, e il rigetto non aveva nessuno che lo raccogliesse. È ciò che si è visto su un PC
 * Windows con un disco reale, senza poterlo spiegare. Si ascolta l'evento della libreria, che
 * copre tutte le vie di lettura (pila, passata di serie, miniature, volume MPR), invece di
 * rincorrere i chiamanti uno per uno.
 */

export const MSG_DISCO_CAMBIATO = t('lettura.discoCambiato')

/**
 * Stato HTTP di un errore di caricamento. In `@cornerstonejs/dicom-image-loader` 5.19.6 (invariato
 * dalla 5.8.2) il loader `wadouri` rifiuta con l'`XMLHttpRequest` stesso
 * (`internal/xhrRequest.js`: `reject(xhr)`), il ramo legacy `loadImageFromPromise` lo avvolge in
 * `{ error }` (quello ordinario, `loadImageFromNaturalizedMetadata`, può propagarlo nudo) e
 * la core lo mette nel campo `error` del dettaglio di `IMAGE_LOAD_FAILED`: si scende per
 * `error` finché si trova uno `status`. Lo stato 0 non conta (richiesta mai arrivata al protocollo).
 */
export function httpStatusOf(err: unknown): number | undefined {
  let cur: unknown = err
  for (let i = 0; i < 4 && cur !== null && typeof cur === 'object'; i++) {
    const status = (cur as { status?: unknown }).status
    if (typeof status === 'number' && status > 0) return status
    cur = (cur as { error?: unknown }).error
  }
  return undefined
}

/** Il motivo, detto come lo capisce chi guarda. Gli stati sono quelli di `dicomfs://` nel main. */
export function describeLoadError(status: number | undefined): string {
  switch (status) {
    case 409:
      return MSG_DISCO_CAMBIATO
    case 403:
      return t('lettura.errore403')
    case 404:
      return t('lettura.errore404')
    case 422:
      return t('lettura.errore422')
    case 500:
      return t('lettura.errore500')
    case undefined:
      return t('lettura.nonRiuscita')
    default:
      return t('referto.motivo.errore', { codice: status })
  }
}

/**
 * Coppie serie|categoria già segnalate dall'ultimo "Chiudi": una lettura fallita non deve
 * diventare una raffica. La categoria è lo stato HTTP: fino alla prima correzione la chiave era
 * la sola serie, e un 500 su una miniatura nascondeva il 409 arrivato dopo il cambio di disco:
 * proprio l'avviso che dice che cosa fare.
 */
const avvisate = new Set<string>()

/**
 * imageId già scritti nel registro come «fallita senza stato HTTP»: una riga per immagine, non
 * una per richiesta (`IMAGE_LOAD_FAILED` arriva a ogni chiamante dello stesso imageId, e
 * `IMAGE_LOAD_ERROR` subito dopo).
 */
const registrate = new Set<string>()

/**
 * Emerso da una prova su Windows: sui dischi con viewer `EXPRESS` un'immagine per serie arrivava e
 * non si decodificava, e il registro non diceva quale né perché. Per ogni immagine fallita **senza
 * stato HTTP** una riga con il percorso relativo alla radice e il testo dell'errore. Passa dal
 * canale degli avvisi (`diagMark`, riga «UTENTE: …»): il main redige i percorsi assoluti del testo,
 * e `testoErrore` toglie prima gli URL `dicomfs://`, che portano il percorso url-encoded e la
 * redazione non riconosce. Le radici sono quelle aperte o in scansione: la chiave
 * dell'apertura nell'imageId non basta a risalirvi dopo la fine della scansione.
 */
function registraNonLetta(imageId: string, error: unknown): void {
  if (registrate.has(imageId)) return
  registrate.add(imageId)
  const radici = [...state.loadedDirs, ...[...state.scans.values()].map((scan) => scan.dir)]
  void window.api?.diagMark(rigaImmagineNonLetta(imageId, error, radici, (r) => state.profonditaDisco.get(r)))
}

function segnala(imageId: string | undefined, error: unknown): void {
  if (!imageId) return
  // Dopo "Chiudi" le letture ancora in volo falliscono con 403 e la serie non esiste più: non
  // c'è niente da dire a nessuno, e il messaggio coprirebbe quello della chiusura.
  const seriesUID = lookup(imageId)?.series.seriesInstanceUID
  if (!seriesUID) return
  const series = state.seriesByUID.get(seriesUID)
  if (!series) return
  const status = httpStatusOf(error)
  if (status === undefined) registraNonLetta(imageId, error)
  const chiave = `${seriesUID}|${status ?? '?'}`
  if (avvisate.has(chiave)) return
  avvisate.add(chiave)
  if (status === 409) {
    setStatus(MSG_DISCO_CAMBIATO, 'warn')
    return
  }
  setStatus(t('lettura.immaginiNonCaricate', { serie: series.seriesDescription, motivo: describeLoadError(status) }), 'warn')
}

export function initLoadErrorWatch(): void {
  initUnhandledLoadRejections()
  eventTarget.addEventListener(Enums.Events.IMAGE_LOAD_FAILED, (evt: Event) => {
    const detail = (evt as CustomEvent<{ imageId?: string; error?: unknown }>).detail
    segnala(detail?.imageId, detail?.error)
  })
  // Lo stesso guasto visto dal viewport a pila: di solito arriva dopo IMAGE_LOAD_FAILED e il
  // filtro per serie lo assorbe; resta per le vie che non passano dal caricatore della core.
  // `loadImages` lo emette con un array come dettaglio, senza imageId: lì non c'è nulla da fare.
  eventTarget.addEventListener(Enums.Events.IMAGE_LOAD_ERROR, (evt: Event) => {
    const detail = (evt as CustomEvent<{ imageId?: string; error?: unknown }>).detail
    if (detail && !Array.isArray(detail)) segnala(detail.imageId, detail.error)
  })
}

/**
 * In Cornerstone 5.11.3 (invariato dalla 5.8.2)
 * `loadAndCacheImage` restituisce la promessa del loader ma lascia senza gestione quella di
 * `putImageLoadObject`, che rilancia: ogni lettura rifiutata diventa un "Uncaught (in promise)
 * #<XMLHttpRequest>" in
 * console, errori veri compresi. Non si tocca la libreria: si assorbono le sole XHR `dicomfs://`
 * il cui esito è già stato gestito — 409, già detto all'utente qui sopra, e 403 di una sessione
 * chiusa (l'immagine non appartiene più a nessuna serie: dopo "Chiudi" la risposta arriva per
 * letture partite prima). Tutto il resto resta visibile.
 *
 * Dalla 5.19.3 (#3081) `putImageLoadObject` non rilancia più dentro la propria catena: letto nel
 * sorgente, questi rifiuti non dovrebbero più nascere. Non confermato da un log (l'ascoltatore li
 * assorbe senza scrivere): resta com'è finché una prova non lo dichiara inerte.
 */
export function initUnhandledLoadRejections(): void {
  window.addEventListener('unhandledrejection', (evt) => {
    if (rifiutoGestito(evt.reason, (imageId) => lookup(imageId) !== undefined)) evt.preventDefault()
  })
}

/**
 * Dimentica gli avvisi delle serie di uno studio chiuso e le righe delle sue immagini.
 * Un 403 tardivo di un suo id non arriva comunque in barra: `segnala` non trova più la serie.
 */
export function dimenticaAvvisi(seriesUIDs: Iterable<string>, imageIds: Iterable<string>): void {
  const uids = new Set(seriesUIDs)
  for (const chiave of [...avvisate]) if (uids.has(chiave.slice(0, chiave.lastIndexOf('|')))) avvisate.delete(chiave)
  for (const id of imageIds) registrate.delete(id)
}

/** "Chiudi": le serie della sessione nuova vanno segnalate da capo. */
export function resetLoadErrorWarnings(): void {
  avvisate.clear()
  registrate.clear()
}
