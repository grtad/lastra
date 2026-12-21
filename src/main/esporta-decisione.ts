/**
 * L'ammissione di un'esportazione: la decisione che `export:start` prende
 * nello stesso blocco sincrono in cui riserva l'operazione. Pura, sullo stampo di
 * `ammettiChiusuraStudio` (`shared/protocollo-chiusura.ts`): niente Electron, niente tempo, lo
 * stato del main passato per valore.
 *
 * L'ordine dei controlli è quello del rifiuto più radicale al più transitorio: una richiesta che non
 * viene dalla finestra principale o ha una forma sbagliata è `invalida` (nessun'altra informazione
 * deve uscire da lì); una sessione diversa dalla corrente è `sostituita`; una generazione delle
 * aperture diversa è `scaduta` (un «Chiudi» è passato fra il gesto e l'ammissione); tutto il resto è
 * `occupato`, col motivo, perché il renderer sappia che cosa dire nel tooltip.
 */

export interface StatoAmmissioneEsportazione {
  /** La sessione del renderer registrata per ultima; `null` prima del primo avvio. */
  sessione: string | null
  /** Generazione delle aperture (avanza solo con una revoca vera di «Chiudi»). */
  generazione: number
  /** Id del `webContents` della finestra principale; `null` se non c'è. */
  finestra: number | null
  /** Un'esportazione è già riservata (fino al suo esito terminale). */
  esportazioneRiservata: boolean
  /** Un «Chiudi» è in corso nel main. */
  chiudiInCorso: boolean
  /** `ingressiInCorso`: gestori che possono finire in `allowedRoots.add` e non sono ancora usciti. */
  ingressiInCorso: number
  /** `avviiInCorso` di `index.ts`. */
  avviiInCorso: number
  /** `scansioniInCorso()` di `dicomfs.ts`. */
  scansioniInCorso: number
}

/** La richiesta di `export:start` come l'ammissione la vede: il mittente è quello dell'evento IPC. */
export interface RichiestaAmmissioneEsportazione {
  sessione: unknown
  generazione: unknown
  /** Id del `webContents` che ha mandato il messaggio. */
  mittente: unknown
}

export type MotivoOccupato = 'esportazione' | 'chiudi' | 'ingressi' | 'avvii' | 'scansioni'

export type EsitoAmmissioneEsportazione =
  | { esito: 'ammessa' }
  | { esito: 'occupato'; motivo: MotivoOccupato }
  | { esito: 'scaduto' }
  | { esito: 'sostituita' }
  | { esito: 'invalida' }

/**
 * Le manopole dei controlli negativi (le riusano i test del motore e l'autorun): ognuna spegne una
 * regola. Solo prove.
 */
export interface ManopoleAmmissioneEsportazione {
  /** Non si guarda il mittente: risponde chiunque. */
  senzaMittente?: boolean
  /** Non si guarda la sessione. */
  senzaSessione?: boolean
  /** Non si guarda la generazione delle aperture. */
  senzaGenerazione?: boolean
  /** Una riserva già presa non impedisce la seconda. */
  senzaRiserva?: boolean
  /** Non si guarda il «Chiudi» in corso. */
  senzaChiudi?: boolean
  /** Gli ingressi in corso non contano. */
  senzaIngressi?: boolean
  /** Né gli avvii né le scansioni in corso contano. */
  senzaAvviiScansioni?: boolean
}

const FORMA_ID = /^[0-9a-z-]{1,64}$/

function interoValido(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

export function ammettiEsportazione(
  stato: StatoAmmissioneEsportazione,
  richiesta: RichiestaAmmissioneEsportazione,
  m: ManopoleAmmissioneEsportazione = {}
): EsitoAmmissioneEsportazione {
  if (typeof richiesta !== 'object' || richiesta === null) return { esito: 'invalida' }
  const { sessione, generazione, mittente } = richiesta
  if (typeof sessione !== 'string' || !FORMA_ID.test(sessione) || !interoValido(generazione)) {
    return { esito: 'invalida' }
  }
  if (!m.senzaMittente && (stato.finestra === null || mittente !== stato.finestra)) return { esito: 'invalida' }
  if (!m.senzaSessione && sessione !== stato.sessione) return { esito: 'sostituita' }
  if (!m.senzaGenerazione && generazione !== stato.generazione) return { esito: 'scaduto' }
  if (!m.senzaRiserva && stato.esportazioneRiservata) return { esito: 'occupato', motivo: 'esportazione' }
  if (!m.senzaChiudi && stato.chiudiInCorso) return { esito: 'occupato', motivo: 'chiudi' }
  if (!m.senzaIngressi && stato.ingressiInCorso !== 0) return { esito: 'occupato', motivo: 'ingressi' }
  if (!m.senzaAvviiScansioni) {
    if (stato.avviiInCorso !== 0) return { esito: 'occupato', motivo: 'avvii' }
    if (stato.scansioniInCorso !== 0) return { esito: 'occupato', motivo: 'scansioni' }
  }
  return { esito: 'ammessa' }
}
