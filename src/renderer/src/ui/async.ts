import { setStatus } from '../viewer/state'
import { describeLoadError, httpStatusOf } from '../viewer/load-errors'

/**
 * Esegue un'azione asincrona lanciata da un gesto dell'utente e ne raccoglie il rigetto.
 *
 * I gestori di click erano scritti come `void apriCartella()`: una promessa rigettata non ha
 * nessuno che l'ascolti, quindi un'apertura fallita — cartella revocata, disco espulso a metà,
 * eccezione imprevista nel main — non lasciava traccia da nessuna parte. L'utente vedeva il
 * pulsante rispondere e poi più niente: barra di stato ferma sull'ultimo messaggio, nessun
 * errore, nessun modo di capire se stesse ancora lavorando. Il registro non ne sapeva nulla
 * perché `unhandledrejection` non è agganciato.
 *
 * L'etichetta è quella dell'azione vista dall'utente ("Apertura della cartella"), non il nome
 * della funzione: in barra di stato deve leggersi come una frase.
 */
export function runUi(label: string, fn: () => Promise<void>): void {
  fn().catch((err: unknown) => {
    // Un'immagine non caricata rigetta con `{ error: XMLHttpRequest }`, non con un Error: senza
    // questo ramo la barra diceva "[object Object]". Con lo stato HTTP si dice il motivo.
    const status = httpStatusOf(err)
    const erroreDiCaricamento = status !== undefined || (typeof err === 'object' && err !== null && 'error' in err)
    const message = err instanceof Error ? err.message : erroreDiCaricamento ? describeLoadError(status) : String(err)
    setStatus(`${label}: ${message}`, 'warn')
    console.error(`${label}:`, err)
  })
}
