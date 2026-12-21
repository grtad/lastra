/**
 * I tipi e le regole che l'esportazione condivide fra main, preload e renderer: i motivi
 * d'interruzione, gli eventi `export:progress`, le risposte di `export:start`, `export:stato`,
 * `export:cancel` e `export:mostra`, e la regola con cui il renderer decide che cosa scartare. Puro,
 * senza dipendenze da Node o Electron: viene incorporato nel bundle del preload e del renderer.
 *
 * Il main manda **codici, mai testi**: i testi li sceglie il renderer dal catalogo.
 */

/**
 * I motivi d'interruzione, come identificativi chiusi. Una stringa fuori da questo elenco non
 * entra mai nel registro: la riga porta `motivo-sconosciuto`.
 */
export const MOTIVI_INTERRUZIONE = [
  'disco-cambiato',
  'contenuto-cambiato',
  'supporto-perso',
  'destinazione-cambiata',
  'destinazione-non-valida',
  'studio-chiuso',
  'radice-revocata',
  'conflitto-identita',
  'identita-non-verificabile',
  'voce-inattesa',
  'studio-illeggibile',
  'annullata',
  'chiudi',
  'spazio-esaurito',
  'errore-scrittura',
  'verifica-fallita',
  'sessione-persa',
  'studio-gia-esportato',
  'percorso-troppo-lungo'
] as const

export type MotivoInterruzione = (typeof MOTIVI_INTERRUZIONE)[number]

export type FaseEsportazione =
  | 'riservata'
  | 'in-corso'
  | 'in-pubblicazione'
  | 'in-pulizia'
  | 'conclusa'
  | 'annullata'
  | 'interrotta'

export type EsitoPulizia = 'nessuna' | 'riuscita' | 'non-riuscita'

/** L'esito terminale come lo vede la barra: codici, mai testi. Nessun percorso. */
export interface EsitoEvento {
  tipo: 'conclusa' | 'annullata' | 'interrotta'
  motivo?: MotivoInterruzione
  /** `code` di `fs` o codice del verificatore. */
  codice?: string
  pulizia?: EsitoPulizia
  /** Il nome della cartella pubblicata, solo per `conclusa`. */
  nomeCartella?: string
}

/**
 * Un evento `export:progress`, senza l'id. `seq` cresce di uno a ogni evento, per
 * esportazione: chi riceve applica solo ciò che ha `seq` maggiore dell'ultimo applicato. L'ultimo
 * evento (`esito` presente) è il solo terminale.
 */
export interface EventoEsportazione {
  seq: number
  fase: FaseEsportazione
  fatti: number
  totale: number
  illeggibili: number
  nonRappresentabili: number
  /** In attesa che la visualizzazione finisca di leggere. */
  inAttesa: boolean
  /** Residui di esportazioni interrotte segnalati nella destinazione. */
  residui: number
  esito?: EsitoEvento
}

/** L'evento com'è sul canale: porta l'id dell'esportazione a cui appartiene (la fotografia di `export:stato` ha la stessa forma). */
export type EventoEsportazioneId = EventoEsportazione & { id: string }

/** Perché una richiesta non passa la validazione del main: tutta la richiesta cade, prima del dialogo. */
export type MotivoRifiutoRichiesta =
  | 'forma'
  | 'troppe'
  | 'coppia-ripetuta'
  | 'sop-ripetuto'
  | 'vuota'
  | 'chiave-sconosciuta'
  | 'fuori-radice'
  | 'radice-revocata'
  | 'studio-chiuso'
  | 'non-censito'
  | 'studio-diverso'
  | 'studio-ambiguo'

/** Perché l'ammissione risponde «occupato»: il renderer lo dice nel tooltip. */
export type MotivoOccupatoEsportazione = 'esportazione' | 'chiudi' | 'ingressi' | 'avvii' | 'scansioni'

/** Il corpo di `export:start`: la sessione e la generazione che il renderer conosce, lo studio e una voce per file. */
export interface RichiestaExportStart {
  sessione: string
  generazione: number
  /** La chiave dello studio (`shared/chiave-studio.ts`). */
  studio: string
  /** Una voce per file: (chiave dell'apertura, percorso) del file che il renderer mostra, più quelle dei referti scelti. */
  voci: Array<{ chiave: string; percorso: string }>
}

/**
 * La risposta di `export:start`. `riservata` porta l'id e arriva **prima del dialogo**: da quel
 * momento il main emette `export:progress` con quell'id, e il renderer chiede una volta
 * `export:stato(id)` per non perdere un evento arrivato prima di questa risposta.
 */
export type EsitoExportStart =
  | { esito: 'riservata'; id: string }
  | { esito: 'occupato'; motivo: MotivoOccupatoEsportazione }
  | { esito: 'scaduto' | 'sostituita' | 'invalida' }
  | { esito: 'rifiutata'; motivo: MotivoRifiutoRichiesta }

/**
 * Le regole con cui il renderer scarta ciò che arriva dal main: un evento o una fotografia di
 * un'altra esportazione (**id vecchio**), o con `seq` non maggiore dell'ultimo applicato (**evento
 * ripetuto o fotografia arretrata**, per esempio una risposta di `export:stato` in corso arrivata
 * dopo l'evento terminale). `idAtteso` è l'id della risposta di `export:start`: finché non si
 * conosce, ogni evento si scarta (e `export:stato(id)` lo recupera). Vero se va applicato.
 */
export function eventoDaApplicare(
  idAtteso: string | null,
  ultimoSeq: number,
  e: EventoEsportazioneId | null | undefined
): e is EventoEsportazioneId {
  if (!e || idAtteso === null) return false
  if (e.id !== idAtteso) return false
  return e.seq > ultimoSeq
}
