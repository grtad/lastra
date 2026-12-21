// Stato minimo della sessione dei dati: il numero di sessione e le manopole dei
// controlli negativi. Sta in un modulo a parte, **senza importazioni di Cornerstone**, perché lo
// leggono `display.ts` e `tools.ts`: importarlo da `sessione-dati.ts` trascinerebbe il loader e i
// provider dei metadati in chi li usa (e in `npm run test:display`, che gira su un sostituto di
// `@cornerstonejs/core`). Il resto della sessione (chiavi vive, loader, anelli, svuotamento) è
// in `sessione-dati.ts`, che riesporta questi nomi.

/**
 * Manopole dei controlli negativi dell'autorun (`CHIUSURA-DATI-ROSSO-*`), sul modello di
 * `provaAllineamento`: ognuna spegne un rimedio di «Chiudi», e il passo dà OK se il controllo
 * corrispondente fallisce. Nessuno le tocca fuori dall'autorun.
 */
export const provaChiusura = {
  /** `CacheData` e provider calibrato non si svuotano a «Chiudi». */
  senzaSvuotamento: false,
  /** `vivo` non guarda le impronte degli id degli studi chiusi singolarmente. */
  senzaIdChiusi: false,
  /** `secondaryTypesByBaseType` non si ripristina dopo `clearCacheData()`. */
  senzaRipristino: false,
  /** Il loader avvolto lascia passare tutto, come la 1.3.6. */
  senzaGuardiaLoader: false,
  /** L'anello a 45.000 su `NATURALIZED` lascia scrivere. */
  senzaAnello: false,
  /** L'anello su `BASE_IMAGE_ID` scende nella catena. */
  senzaAnelloBase: false,
  /** Id di volume senza il numero di sessione. */
  senzaVolumi: false,
  /** Le voci pendenti restano nella cache dei volumi dopo «Chiudi». */
  senzaVocePendente: false,
  /** Lo storico annulla/ripeti non si azzera a «Chiudi». */
  senzaStorico: false,
  /** Il gesto di misura lasciato a metà non si annulla a «Chiudi». */
  senzaAnnullaGesto: false,
  /** Lo stato che gli strumenti tengono dello studio non si azzera a «Chiudi». */
  senzaStatoStrumenti: false,
  /** Le pile non guardano la sessione prima di propagare un rigetto. */
  senzaSessionePila: false,
  /** `enterMpr` non guarda la sessione. */
  senzaSessioneMpr: false,
  /** Il filtro della coda toglie per imageId in tutte le categorie, come la 1.3.6. */
  filtroTutteLeCategorie: false
}

/** Alzato a ogni «Chiudi»: entra nell'id dei volumi e lega `enterMpr` e le pile alla loro sessione. */
let sessione = 0

export function numeroSessione(): number {
  return sessione
}

/** Solo `chiudiSessioneDati`: nessun altro alza la sessione. */
export function avanzaSessione(): void {
  sessione++
}

/**
 * Le manopole dei controlli negativi della chiusura di **uno** studio
 * (passi `CHIUDI-STUDIO-ROSSO-*`). Ognuna spegne un rimedio; nessuno le tocca fuori dall'autorun.
 * `senzaIdChiusi` sta in `provaChiusura`, perché la guarda il loader avvolto.
 */
export const provaChiusuraStudio = {
  /** Niente oblio per id (cache, `CacheData`, provider calibrato). */
  senzaPuliziaPerId: false,
  /** Il provider calibrato non si svuota alla chiusura di uno studio. */
  senzaPuliziaCalibrate: false,
  /** Il provider calibrato si svuota ma non si rimettono le voci degli studi rimasti. */
  senzaRipristinoCalibrate: false,
  /** I riquadri da liberare si scelgono dalle sole assegnazioni. */
  senzaImmagineTrattenuta: false,
  /** Le continuazioni di `setStack` non confrontano l'oggetto viewport. */
  senzaIdentitaViewport: false,
  /** Il riquadro ricreato riusa l'id del motore di prima. */
  senzaIdMotoreNuovo: false,
  /** Lo storico annulla/ripeti non si azzera alla chiusura di uno studio. */
  senzaStorico: false,
  /** La misura si attribuisce dal solo predicato della libreria (niente mappa). */
  senzaAppartenenzaNascita: false,
  /** Alla nascita si guarda solo la pila richiesta, non l'immagine presentata. */
  senzaImmaginePresentata: false,
  /** Le repere si tolgono solo se il loro riquadro sorgente si libera. */
  senzaProprietarioRepere: false,
  /** Le repere si attribuiscono alla sola serie assegnata della sorgente. */
  senzaRepereMostrata: false,
  /** Fuori dall'MPR il gruppo MPR si azzera solo se l'MPR era di X. */
  senzaMprFuoriLayout: false,
  /** Il rigetto della pila di uno studio chiuso su un riquadro sopravvissuto sale fino alla barra. */
  senzaPilaChiusa: false,
  /** Alla chiusura si annullano solo i gesti con misure interagibili nel riquadro. */
  senzaGestiFuoriRiquadro: false,
  /** Un'annotazione annullata perde la voce, e al Ripeti rinasce dal riquadro. */
  senzaVociSospese: false,
  /** Le misure che restano tengono le statistiche lette sullo studio chiuso. */
  senzaStatisticheChiuse: false,
  /** Ogni annuncio di una misura già attribuita aggiunge proprietari. */
  senzaNascitaUnica: false,
  /** Annullato un disegno rimasto, il cursore resta nascosto sugli altri riquadri. */
  senzaCursoreRipristinato: false,
  /** Il ricalcolo differito delle misure tiene l'ultimo risultato. */
  senzaRicalcoliRinnovati: false,
  /** I proprietari delle repere si sostituiscono invece di accumularsi. */
  senzaProprietariAccumulati: false,
  /** Lo stato d'istanza di `Zoom` del gruppo stack non si azzera. */
  senzaZoomStack: false,
  /** Le repere si riagganciano solo su `assignment-changed`, non per ultime. */
  senzaRiaggancioFinale: false,
  /** L'esito di una chiusura di studio arrivato dopo un «Chiudi» non si scarta. */
  senzaGenerazioneEsito: false,
  /** Nessun tempo massimo sull'esito del main per una chiusura di studio. */
  senzaTempoMassimo: false,
  /** Gli studi ambigui si chiudono come gli altri. */
  senzaAmbiguo: false,
  /** `closeStudy` salta la guardia del renderer (lettori fermi). */
  senzaGuardiaUi: false,
  /** Gli ingressi restano ammessi durante una chiusura di studio. */
  senzaIngressiInChiusura: false,
  /** «Chiudi» non invalida le richieste di referto. */
  senzaInvalidaInChiudi: false,
  /** Il rigetto di `openDocument` arriva in barra senza filtro. */
  senzaTokenRigetto: false,
  /** L'allineamento non cade nemmeno se lo studio chiuso è ancorato. */
  senzaCadutaAllineamento: false,
  /** Si azzera anche lo stato d'istanza del gruppo MPR restando in MPR. */
  azzeraStrumentiMprSempre: false,
  /** Con l'avviso «non confermata» gli ingressi passano, niente stato bloccato. */
  senzaBlocco: false,
  /** Chiusura incompleta senza strato di copertura né azioni spente. */
  senzaCopertura: false,
  /** Non una manopola: un guasto, una volta, all'inizio di `teardownViewports` (`-CHIUSURA-INCOMPLETA`). */
  guastoTeardown: false,
  /** Il blocco scatta solo al tempo massimo; prima, durante «Chiudi», gli ingressi passano. */
  senzaBloccoImmediato: false,
  /** `rootInUse` non conta le radici delle card già consegnate (comportamento di prima). */
  senzaRadiciConsegnate: false,
  /** La chiusura di studio non lascia la radice contata (la radice resta presa). */
  senzaRilascioRadici: false
}

// Il giudizio «id della sessione corrente e non di uno
// studio chiuso» vive in `sessione-dati.ts`, che importa Cornerstone; `display.ts` lo legge da qui
// per restare costruibile in Node (`test:display`). Prima dell'installazione vale «vivo».
let giudizioId: (imageId: string) => boolean = () => true

export function impostaGiudizioId(f: (imageId: string) => boolean): void {
  giudizioId = f
}

export const idDellaSessione = (imageId: string): boolean => giudizioId(imageId)
