/**
 * Il protocollo di chiusura, come macchina a stati pura: niente Electron, niente DOM, niente tempo.
 * Le stesse funzioni le chiamano il gestore di `dicom:close-all` e di `dicom:close-study` nel main e
 * la logica d'esito del renderer, e le esplora `scripts/test-protocollo-chiusura.ts` in tutti gli
 * ordini di arrivo fino a un limite fissato: il test prova il codice vero, non una copia.
 *
 * Le regole:
 *
 * - **Sessione del renderer.** All'avvio il main assegna una sessione nuova e la registra come
 *   corrente. Un comando di una sessione sostituita (una finestra ricaricata) si scarta al
 *   commit, senza effetti: il «Chiudi» rimasto fermo di una finestra vecchia non tocca le
 *   aperture della finestra nuova.
 * - **Insieme delle operazioni applicate.** Ogni «Chiudi» ha un'operazione (UUID). Il main revoca
 *   una sola volta per operazione e ricorda **tutte** quelle applicate nella sessione corrente: un
 *   tentativo vecchio rilasciato dopo un'altra chiusura risponde «già revocato» e non revoca.
 * - **Generazione delle aperture.** Avanza solo quando un «Chiudi» revoca davvero. Il renderer la
 *   impara all'avvio e da ogni conferma; una chiusura di studio che porta una generazione vecchia
 *   è «scaduta» (un «Chiudi» è passato in mezzo) e non nega niente.
 * - **Guardie al commit.** La chiusura di studio ripete al commit sessione, generazione e
 *   ammissione, nello stesso blocco sincrono della mutazione.
 * - **Filtro delle risposte.** Il renderer conta come conferma solo una risposta dell'operazione
 *   corrente non ancora conclusa; tutte le altre si scartano prima di toccare la generazione nota,
 *   la barra o il blocco.
 * - **Sblocco a due condizioni.** Conferma del main **e** smontaggio locale riuscito; se lo
 *   smontaggio è fallito resta la chiusura incompleta fino all'uscita.
 *
 * Le `ManopoleProtocollo` spengono una regola per volta: servono solo al test e ai passi rossi
 * dell'autorun, per vedere che ogni regola regge qualcosa.
 */

/** Spengono una regola per volta (solo prove). Assenti valgono falso. */
export interface ManopoleProtocollo {
  /** Il main non scarta i comandi di una sessione sostituita. */
  senzaSessione?: boolean
  /** Il main ricorda solo l'ultima operazione applicata. */
  senzaApplicate?: boolean
  /** Il renderer accetta come conferma anche la risposta di un'operazione già conclusa. */
  senzaFiltroRisposte?: boolean
  /** Al commit della chiusura di studio si ricontrolla solo la generazione. */
  senzaGuardieAlCommit?: boolean
  /** Il main ignora la generazione delle aperture nella chiusura di studio. */
  senzaGenerazione?: boolean
  /** Lo sblocco chiede la sola conferma del main, non lo smontaggio riuscito. */
  senzaTeardownNelloSblocco?: boolean
  /** La lettura dell'avvio non si ritenta: un primo fallimento lascia Lastra senza aperture. */
  senzaRiletturaAvvio?: boolean
}

// ---------------------------------------------------------------------------------------------
// Messaggi

/** Risposta di `dicom:generazione`, la lettura dell'avvio. */
export interface RispostaAvvio {
  generazione: number
  sessione: string
}

export interface RichiestaChiudi {
  sessione: string
  operazione: string
}

export type EsitoChiudi =
  | { esito: 'revocato'; operazione: string; generazione: number }
  | { esito: 'già revocato'; operazione: string; generazione: number } // fuori catalogo: valore del protocollo
  | { esito: 'sostituita' }

export interface RichiestaChiusuraStudio {
  sessione: string
  generazione: number
}

export type RifiutoChiusuraStudio =
  | { esito: 'occupato' }
  | { esito: 'scaduto' }
  | { esito: 'sostituita' }
  /** Payload malformato: forma, percorsi non assoluti, troppi (solo `dicom:close-study`). */
  | { esito: 'invalida' }

export type EsitoChiusuraStudio = { esito: 'chiuso'; aperture: number } | RifiutoChiusuraStudio

const FORMA_ID = /^[0-9a-z-]{1,64}$/

function idValido(v: unknown): v is string {
  return typeof v === 'string' && FORMA_ID.test(v)
}

function interoValido(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

/** Il payload di `dicom:close-all` dal renderer: se la forma è sbagliata, `null`. */
export function leggiRichiestaChiudi(v: unknown): RichiestaChiudi | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (!idValido(o.sessione) || !idValido(o.operazione)) return null
  return { sessione: o.sessione, operazione: o.operazione }
}

/** Il payload di `dicom:close-study` (sola parte del protocollo): se la forma è sbagliata, `null`. */
export function leggiRichiestaChiusuraStudio(v: unknown): RichiestaChiusuraStudio | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (!idValido(o.sessione) || !interoValido(o.generazione)) return null
  return { sessione: o.sessione, generazione: o.generazione }
}

// ---------------------------------------------------------------------------------------------
// Main

export interface StatoMainChiusura {
  /** La sessione del renderer registrata per ultima; `null` prima del primo avvio. */
  sessione: string | null
  /** Generazione delle aperture: avanza solo con una revoca vera di «Chiudi». */
  generazione: number
  /** Operazioni di «Chiudi» applicate nella sessione corrente → generazione dopo la loro revoca. */
  applicate: Map<string, number>
  /** L'ultima applicata (usata solo dalla manopola `senzaApplicate`). */
  ultima: { operazione: string; generazione: number } | null
}

export function nuovoStatoMain(): StatoMainChiusura {
  return { sessione: null, generazione: 0, applicate: new Map(), ultima: null }
}

/**
 * Una finestra del renderer si presenta (all'avvio, o dopo un ricaricamento): la sua sessione
 * diventa la corrente. Non revoca niente: le aperture di prima restano servite finché un «Chiudi»
 * non le toglie.
 *
 * La sessione la **propone il renderer** (un UUID suo, lo stesso a ogni ritentativo della lettura
 * dell'avvio), e il main la registra. Una sessione assegnata dal main non basterebbe: con la lettura
 * ripetibile due risposte possono arrivare in ordine inverso, e il renderer resterebbe con una
 * sessione già sostituita, a «sostituita» su ogni comando e bloccato per sempre al primo
 * «Chiudi». Con l'id proposto il ritentativo è idempotente (`test:protocollo` lo esplora).
 */
export function registraSessione(s: StatoMainChiusura, sessione: string): RispostaAvvio {
  if (s.sessione !== sessione) {
    s.sessione = sessione
    s.applicate = new Map()
    s.ultima = null
  }
  return { generazione: s.generazione, sessione }
}

/**
 * La decisione di `dicom:close-all`. Va chiamata nello **stesso blocco sincrono** della revoca:
 * se `revoca` è vero il chiamante svuota subito chiavi e radici, prima di qualunque `await`.
 */
export function decidiChiudi(
  s: StatoMainChiusura,
  r: RichiestaChiudi,
  m: ManopoleProtocollo = {}
): { revoca: boolean; risposta: EsitoChiudi } {
  if (!m.senzaSessione && r.sessione !== s.sessione) return { revoca: false, risposta: { esito: 'sostituita' } }
  const gia = m.senzaApplicate
    ? s.ultima?.operazione === r.operazione
      ? s.ultima.generazione
      : undefined
    : s.applicate.get(r.operazione)
  if (gia !== undefined) {
    return { revoca: false, risposta: { esito: 'già revocato', operazione: r.operazione, generazione: gia } } // fuori catalogo: valore del protocollo
  }
  s.generazione++
  s.applicate.set(r.operazione, s.generazione)
  s.ultima = { operazione: r.operazione, generazione: s.generazione }
  return { revoca: true, risposta: { esito: 'revocato', operazione: r.operazione, generazione: s.generazione } }
}

/**
 * L'ingresso di `dicom:close-study`, prima di fissare le aperture bersaglio: `null` se si
 * procede, altrimenti il rifiuto da rispondere senza effetti. `ammessa` è `chiusuraAmmessa()` del
 * main (nessun avvio di scansione né scansione in corso).
 */
export function ammettiChiusuraStudio(
  s: StatoMainChiusura,
  r: RichiestaChiusuraStudio,
  ammessa: boolean,
  m: ManopoleProtocollo = {}
): RifiutoChiusuraStudio | null {
  if (!m.senzaSessione && r.sessione !== s.sessione) return { esito: 'sostituita' }
  if (!m.senzaGenerazione && r.generazione !== s.generazione) return { esito: 'scaduto' }
  if (!ammessa) return { esito: 'occupato' }
  return null
}

/**
 * Il commit di `dicom:close-study`: le stesse guardie, ripetute nello stesso blocco sincrono della
 * mutazione. `null` se le negazioni si applicano (alle sole aperture fissate all'ingresso e ancora
 * registrate).
 */
export function confermaChiusuraStudio(
  s: StatoMainChiusura,
  r: RichiestaChiusuraStudio,
  ammessa: boolean,
  m: ManopoleProtocollo = {}
): RifiutoChiusuraStudio | null {
  if (m.senzaGuardieAlCommit) {
    return !m.senzaGenerazione && r.generazione !== s.generazione ? { esito: 'scaduto' } : null
  }
  return ammettiChiusuraStudio(s, r, ammessa, m)
}

// ---------------------------------------------------------------------------------------------
// Renderer

export interface StatoRendererChiusura {
  /** La sessione assegnata dal main all'avvio; `null` finché la lettura non riesce. */
  sessione: string | null
  /** La generazione delle aperture che il renderer conosce. */
  generazioneNota: number | null
  /** Il «Chiudi» corrente: uno solo alla volta. */
  corrente: { operazione: string; conclusa: boolean } | null
  /** Lo smontaggio locale del «Chiudi» corrente è arrivato in fondo. */
  teardownRiuscito: boolean
  /** Ingressi interdetti: dall'inizio di «Chiudi» alla conferma con smontaggio riuscito. */
  bloccato: boolean
  /** Conferma arrivata ma smontaggio fallito: lo stato resta fino all'uscita. */
  incompleta: boolean
}

export function nuovoStatoRenderer(): StatoRendererChiusura {
  return {
    sessione: null,
    generazioneNota: null,
    corrente: null,
    teardownRiuscito: false,
    bloccato: false,
    incompleta: false
  }
}

/**
 * La risposta della lettura dell'avvio per la sessione `proposta`. Falso se la forma non è valida
 * o la risposta è di un'altra sessione (si ritenta). Una seconda risposta per la stessa sessione,
 * arrivata dopo, non cambia niente: la generazione nota la aggiornano solo le conferme.
 */
export function imparaAvvio(s: StatoRendererChiusura, proposta: string, r: unknown): boolean {
  if (typeof r !== 'object' || r === null) return false
  const o = r as Record<string, unknown>
  if (!idValido(o.sessione) || !interoValido(o.generazione) || o.sessione !== proposta) return false
  if (s.sessione === proposta) return true
  s.sessione = o.sessione
  s.generazioneNota = o.generazione
  return true
}

/** Gli ingressi (aperture) sono ammessi dal protocollo: avvio imparato e nessun blocco. */
export function ingressiAmmessi(s: StatoRendererChiusura): boolean {
  return !s.bloccato && !s.incompleta && s.sessione !== null && s.generazioneNota !== null
}

/** Un «Chiudi» è in corso (un secondo non parte). */
export function chiudiInCorso(s: StatoRendererChiusura): boolean {
  return s.corrente !== null && !s.corrente.conclusa
}

/**
 * Inizio di «Chiudi»: blocco degli ingressi come prima cosa e operazione nuova. Falso, senza
 * effetti, se un «Chiudi» è già in corso o la sessione non è ancora nota (va letta prima).
 */
export function iniziaChiudi(s: StatoRendererChiusura, operazione: string): boolean {
  if (chiudiInCorso(s) || s.sessione === null) return false
  s.bloccato = true
  s.corrente = { operazione, conclusa: false }
  s.teardownRiuscito = false
  return true
}

/** Esito dello smontaggio locale del «Chiudi» corrente. */
export function esitoSmontaggio(s: StatoRendererChiusura, riuscito: boolean): void {
  s.teardownRiuscito = riuscito
}

/**
 * Una parte del lavoro locale fallita **dopo** l'invio (il ritorno all'1×1, che si fa dopo la
 * risposta del main): lo smontaggio non è riuscito, e se la conferma è già arrivata la chiusura
 * diventa incompleta. Aggiunge solo blocco, mai sblocco.
 */
export function smontaggioFallitoDopo(s: StatoRendererChiusura): void {
  s.teardownRiuscito = false
  if (s.corrente?.conclusa) s.incompleta = true
}

/** La richiesta da (ri)mandare per il «Chiudi» corrente, se ce n'è uno non concluso. */
export function richiestaChiudiCorrente(s: StatoRendererChiusura): RichiestaChiudi | null {
  if (!chiudiInCorso(s) || s.sessione === null || s.corrente === null) return null
  return { sessione: s.sessione, operazione: s.corrente.operazione }
}

/**
 * Una risposta di `dicom:close-all`. Conta come conferma solo se è `revocato` o `già revocato`
 * **e** appartiene all'operazione corrente non conclusa; ogni altra si scarta senza toccare niente.
 * Alla conferma la generazione della risposta diventa quella nota e il «Chiudi» si conclude; lo
 * sblocco chiede anche lo smontaggio riuscito.
 */
export function rispostaChiudi(
  s: StatoRendererChiusura,
  r: unknown,
  m: ManopoleProtocollo = {}
): 'conferma' | 'scarta' {
  if (typeof r !== 'object' || r === null) return 'scarta'
  const o = r as Record<string, unknown>
  if (o.esito !== 'revocato' && o.esito !== 'già revocato') return 'scarta' // fuori catalogo: valore del protocollo
  if (!idValido(o.operazione) || !interoValido(o.generazione)) return 'scarta'
  if (!m.senzaFiltroRisposte) {
    if (!chiudiInCorso(s) || s.corrente === null || s.corrente.operazione !== o.operazione) return 'scarta'
  } else if (s.corrente === null) {
    return 'scarta'
  }
  s.generazioneNota = o.generazione
  s.corrente.conclusa = true
  if (s.teardownRiuscito || m.senzaTeardownNelloSblocco) {
    s.bloccato = false
  } else {
    s.incompleta = true
  }
  return 'conferma'
}

/**
 * L'esito di una chiusura di studio nel renderer. Prima di tutto la generazione del
 * renderer: se un «Chiudi» è passato fra gesto ed esito, l'esito si scarta senza scrivere niente.
 * Altrimenti `chiuso` è la conferma, e ogni altra cosa (rifiuto, forma inattesa, eccezione, tempo
 * scaduto, che il chiamante passa come `undefined`) diventa «Chiudi».
 */
export function valutaEsitoStudio(
  generazioneAlGesto: number,
  generazioneOra: number,
  esito: unknown
): 'scarta' | 'chiuso' | 'ripiega' {
  if (generazioneAlGesto !== generazioneOra) return 'scarta'
  if (typeof esito === 'object' && esito !== null && (esito as Record<string, unknown>).esito === 'chiuso') {
    return 'chiuso'
  }
  return 'ripiega'
}
