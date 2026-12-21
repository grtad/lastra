// Il cablaggio dell'esportazione: il controllo di `esporta-controllo.ts` con le dipendenze
// vere, `window.api`, il protocollo di chiusura, la barra senza registro e l'evento che
// ridisegna pannello, barra e ingressi. Non importa `app.ts` (che importa questo modulo per
// `esportazioneRiservata`), così non nascono cicli; la sola guardia che decide se si può partire sta
// in `esportazionePossibile` di `app.ts`.

import { creaControlloEsportazione } from './esporta-controllo'
import { statoProtocollo } from './protocollo'
import { annunciaPrivato, emit } from './state'

export const esportazione = creaControlloEsportazione({
  api: {
    exportStart: (r) => window.api.exportStart(r),
    exportStato: (id) => window.api.exportStato(id),
    exportCorrente: () => window.api.exportCorrente(),
    exportCancel: (id) => window.api.exportCancel(id),
    exportMostra: (id) => window.api.exportMostra(id)
  },
  protocollo: () => ({ sessione: statoProtocollo.sessione, generazione: statoProtocollo.generazioneNota }),
  annuncia: annunciaPrivato,
  cambiato: () => emit('esportazione-changed')
})

/** Un'esportazione è riservata o sta partendo: gli ingressi della finestra restano spenti. */
export const esportazioneRiservata = (): boolean => esportazione.riservata()

/**
 * Riceve gli eventi `export:progress` del main; da chiamare una volta, a fine `boot()`. Poi adotta ciò che il main ha già
 * in corso: dopo un ricaricamento la pagina nuova non sa di un'esportazione riservata né di un esito arrivato mentre
 * non c'era, e senza questo gli ingressi resterebbero accesi e l'avviso della pulizia perso. Gli eventi si
 * registrano **prima** della domanda, così niente passa fra le due.
 */
export function initEsportazione(): void {
  window.api.onExportProgress((e) => esportazione.ricevi(e))
  void esportazione.adotta()
}
