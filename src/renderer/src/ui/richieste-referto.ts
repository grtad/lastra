// La richiesta di referto corrente. Ogni richiesta ha un
// identificativo opaco, che il main riporta in ogni evento della finestra; in barra arriva solo
// l'esito della richiesta corrente e non invalidata. Modulo a sé perché lo usano la sidebar (che
// apre i referti) e `app.ts` (che invalida alla chiusura di uno studio e a «Chiudi»), e la sidebar
// importa già `app.ts`.

let corrente: string | null = null

/** Una richiesta nuova diventa la corrente; ne restituisce l'identificativo. */
export function nuovaRichiestaReferto(): string {
  corrente = crypto.randomUUID()
  return corrente
}

/** Vero se `richiesta` è ancora la richiesta corrente (non superata, non invalidata). */
export function richiestaCorrente(richiesta: string): boolean {
  return corrente === richiesta
}

/**
 * Nessun esito di una richiesta già partita arriva più in barra: la chiamano il blocco 1 della
 * chiusura di uno studio e l'apertura di «Chiudi».
 */
export function invalidaRichiesteReferto(): void {
  corrente = null
}

/** Per gli eventi della finestra: un evento senza identificativo (chiamata diretta del banco) passa. */
export function eventoDellaRichiestaCorrente(richiesta: string | undefined): boolean {
  return richiesta === undefined || richiesta === corrente
}
