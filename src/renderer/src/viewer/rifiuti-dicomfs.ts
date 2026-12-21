/**
 * Riconoscimento dei rifiuti `dicomfs://` già gestiti, fra le promesse che Cornerstone 5.11.3
 * (invariato dalla 5.8.2) lascia senza gestione. Modulo senza dipendenze perché
 * `scripts/test-dicomfs-guard.ts` lo prova in Node.
 *
 * wadouri non rigetta sempre con l'`XMLHttpRequest` nudo. Le forme sono due: il ramo ordinario del
 * loader lo propaga nudo, quello legacy (`loadImageFromPromise`) lo avvolge in `{ error: xhr }`. Il
 * riconoscitore le accetta entrambe, perché una promessa lasciata senza gestione può portare l'una o
 * l'altra. Si scende per `.error` come fa `httpStatusOf`.
 * Si riconosce l'XHR dalla forma (`status` numerico, `responseURL` testo) e non con
 * `instanceof`, che in Node non esiste e non serve.
 */
export interface XhrVista {
  status: number
  responseURL: string
}

export function trovaXhrDicomfs(reason: unknown): XhrVista | undefined {
  let cur: unknown = reason
  for (let i = 0; i < 4 && cur !== null && typeof cur === 'object'; i++) {
    const x = cur as { status?: unknown; responseURL?: unknown; error?: unknown }
    if (typeof x.status === 'number' && typeof x.responseURL === 'string') {
      return x.responseURL.startsWith('dicomfs://') ? { status: x.status, responseURL: x.responseURL } : undefined
    }
    cur = x.error
  }
  return undefined
}

/**
 * Da assorbire: 409, già detto all'utente da `load-errors.ts`; 403 di un'immagine che non
 * appartiene più a nessuna serie (sessione chiusa). `immagineNota` risponde per un imageId.
 */
export function rifiutoGestito(reason: unknown, immagineNota: (imageId: string) => boolean): boolean {
  const xhr = trovaXhrDicomfs(reason)
  if (!xhr) return false
  if (xhr.status === 409) return true
  if (xhr.status !== 403) return false
  const imageId = `wadouri:${xhr.responseURL}`
  return !immagineNota(imageId) && !immagineNota(`${imageId}?frame=1`)
}
