/**
 * Quale caricamento di referto è quello **corrente**.
 *
 * La finestra del referto è una e si riusa: ogni apertura avvia un caricamento nuovo, e gli eventi
 * di Chromium (`did-navigate` con lo stato HTTP, `did-fail-load`) arrivano senza dire a quale
 * richiesta appartengono. Un esito tardivo del referto A, consegnato quando B è già in corso (o è
 * già aperto in una finestra nuova), chiamava `fallita` sulla variabile globale e distruggeva B.
 *
 * Ogni caricamento prende una **generazione**, con la sua finestra e il suo URL. Un esito si accetta
 * solo se viene dalla finestra del caricamento corrente e, quando porta l'URL di una richiesta
 * `dicomfs://`, se è l'URL del caricamento corrente: l'URL è il solo modo che gli eventi hanno di
 * dire a quale richiesta appartengono. Due aperture dello stesso file hanno lo stesso URL e lo
 * stesso esito, quindi non si distinguono e non serve. Modulo puro, senza `electron`: lo prova
 * `scripts/test-dicomfs-guard.ts`.
 */

/**
 * Lo stesso URL anche se Chromium lo ha riscritto (maiuscole dell'host, esadecimale della codifica
 * del percorso, `%2F` e `%2f`): si confronta la forma canonica senza distinguere le maiuscole. Il
 * confronto largo è voluto: scartare per errore un esito vero costa un errore non dichiarato,
 * accettare uno tardivo per un file che differisce solo per le maiuscole non costa niente.
 */
export function stessoUrl(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return true
  try {
    return new URL(a).href.toLowerCase() === new URL(b).href.toLowerCase()
  } catch {
    return false
  }
}

export class CaricamentoCorrente<W> {
  private corrente: { generazione: number; finestra: W; url: string } | null = null
  private ultima = 0

  /** Avvia un caricamento: da qui in poi è il solo di cui si accettano gli esiti. */
  avvia(finestra: W, url: string): number {
    this.ultima++
    this.corrente = { generazione: this.ultima, finestra, url }
    return this.ultima
  }

  /** La finestra si chiude o il referto è stato abbandonato: nessun esito è più atteso. */
  annulla(): void {
    this.corrente = null
  }

  /** La generazione corrente, o null se nessun caricamento è atteso. */
  get generazione(): number | null {
    return this.corrente?.generazione ?? null
  }

  /**
   * Un esito di `finestra` si accetta? `url` è quello che l'evento porta, se lo porta. Un URL che
   * non è `dicomfs://` (la pagina d'errore di Chromium, per esempio) non identifica la richiesta e
   * non la scarta: scarta solo l'URL di **un'altra** richiesta.
   */
  consente(finestra: W, url?: string): boolean {
    const c = this.corrente
    if (c === null || c.finestra !== finestra) return false
    if (url === undefined || !url.startsWith('dicomfs:')) return true
    return stessoUrl(url, c.url)
  }
}
