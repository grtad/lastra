// Coda delle transizioni di layout dell'MPR. Solo logica, senza Cornerstone né DOM: le dipendenze si iniettano
// (`DipendenzeCoda`), così `scripts/test-coda-transizioni.ts` prova in memoria gli interleaving che
// l'autorun non riesce a produrre con i tempi veri.
//
// Il problema che risolve. Una transizione (piano singolo, ritorno ai tre piani, ridimensionamento
// della finestra) deve cambiare le misure delle celle **quando il motore di rendering non ha un
// fotogramma in coda**: con un fotogramma in coda `_resizeVTKViewports` esce senza rifare il fit
// (CS-AGGANCIO(24)). In una versione precedente ogni richiesta aveva un token e la più recente rendeva
// obsolete le precedenti: un ridimensionamento arrivato mentre un piano singolo aspettava il
// fotogramma **cancellava** il piano singolo e applicava il solo resize (flag e barra dicevano «piano
// singolo», le celle restavano tre). Qui le richieste **non sono più oggetti**: sono un solo
// segnale «c'è qualcosa da applicare», e quando il motore è libero la transizione eseguita applica il
// **layout voluto più recente** — lo stato voluto sta fuori da questa coda (in `layout.ts`) e chi
// esegue lo rilegge. Una richiesta di resize e una di focus arrivate durante la stessa attesa
// diventano una sola esecuzione.
//
// Che cosa succede se il motore non si libera. Dopo `limiteAvviso` attese a fotogramma (50 in
// `layout.ts`, circa 0,8 s) la richiesta **resta pendente senza toccare il DOM**: l'attesa prosegue
// a tempo (`attendi(true)`, mezzo secondo) finché il campo non torna falso, e allora la transizione
// si applica per intero. Scelta fra le due strade possibili (conservare la richiesta o
// applicare e recuperare dopo): conservare lascia il sistema in uno stato solo e coerente (celle,
// fit e zoom sono quelli di prima, il flag e la barra dicono ciò che l'utente ha chiesto), mentre
// applicare subito e recuperare alla ripresa passa da uno stato intermedio con il canvas a una
// misura e il riferimento dello zoom a un'altra, e il recupero stesso avrebbe bisogno di rifare il
// fit con un'API che la libreria non offre per questo (`resize` esce se le misure coincidono già).
// Una finestra che non produce fotogrammi non mostra nulla comunque: non c'è un'immagine da tenere
// aggiornata mentre si aspetta. Il blocco si segnala una volta (`inAttesaMotore`).
//
// Se il campo non c'è più (`inCoda()` restituisce `null`: aggiornamento della libreria che lo ha
// tolto o rinominato) non si può sapere se il ramo salterebbe il fit. Comportamento prudente: si
// aspetta **un** fotogramma, poi si esegue dichiarando `garantito: false` e `motivo:
// 'campo-assente'`; chi esegue non riscrive lo zoom (uno zoom riscritto sul riferimento vecchio è
// peggio di nessuno: è il comportamento della 1.1.7, che non peggiora). `PIANO-SINGOLO-PENDENTE`
// dell'autorun si accorge della scomparsa del campo («ramo NON raggiunto»).
//
// Le generazioni. `annulla()` (il teardown dei viewport, cioè l'uscita dall'MPR o un cambio di
// layout) cambia generazione e azzera il pendente: una pompa vecchia che si risveglia vede la
// generazione cambiata ed esce **senza toccare niente e senza azzerare** il segnale di una sessione
// nuova, che ha la sua pompa.

export interface DipendenzeCoda {
  /** `fotogrammaInCoda(engine)`: vero, falso o `null` se il campo non esiste più. */
  inCoda(): boolean | null
  /** Aspetta: `lento` falso il fotogramma successivo, vero un'attesa a tempo (motore che non riprende). */
  attendi(lento: boolean): Promise<void>
  ora(): number
}

export interface InfoEsecuzione {
  /** Vero solo se `inCoda()` ha dato `false` subito prima dell'esecuzione, senza attese in mezzo. */
  garantito: boolean
  motivo: 'campo-assente' | null
  /** Attese a fotogramma fatte prima di poter eseguire. */
  attesi: number
  attesaMs: number
  generazione: number
}

export interface OpzioniCoda {
  /** Dopo quante attese a fotogramma la richiesta si dichiara «in attesa del motore» e l'attesa passa a tempo. */
  limiteAvviso: number
  /** Chiamata una sola volta per esecuzione, quando il limite è superato. */
  inAttesaMotore?: (info: { attesi: number; generazione: number }) => void
}

export interface CodaTransizioni {
  /** Segnala che c'è qualcosa da applicare; più richieste durante la stessa attesa fanno una sola esecuzione. */
  richiedi(): void
  /** Abbandona le richieste in attesa e cambia generazione (uscita dall'MPR). */
  annulla(): void
  generazione(): number
}

export function creaCodaTransizioni(
  deps: DipendenzeCoda,
  esegui: (info: InfoEsecuzione) => void,
  opzioni: OpzioniCoda
): CodaTransizioni {
  let generazione = 0
  let pendente = false
  /** La generazione che ha una pompa in giro (al più una per generazione). */
  let pompaDi: number | null = null

  async function pompa(gen: number): Promise<void> {
    try {
      while (pendente && gen === generazione) {
        const t0 = deps.ora()
        let attesi = 0
        let avvisato = false
        let stato = deps.inCoda()
        while (stato === true) {
          await deps.attendi(attesi >= opzioni.limiteAvviso)
          if (gen !== generazione) return
          attesi++
          if (attesi >= opzioni.limiteAvviso && !avvisato) {
            avvisato = true
            opzioni.inAttesaMotore?.({ attesi, generazione: gen })
          }
          stato = deps.inCoda()
        }
        if (stato === null) {
          // campo sparito: un fotogramma di prudenza, poi si procede senza garanzia
          await deps.attendi(false)
          if (gen !== generazione) return
        }
        // Da qui nessun `await` fino a `esegui`: una richiesta che arriva fra la lettura di
        // `inCoda()` e l'esecuzione non esiste (tutto sincrono), e quelle arrivate durante le attese
        // sono assorbite da questa esecuzione.
        pendente = false
        esegui({
          garantito: stato === false,
          motivo: stato === null ? 'campo-assente' : null,
          attesi,
          attesaMs: deps.ora() - t0,
          generazione: gen
        })
      }
    } finally {
      if (pompaDi === gen) pompaDi = null
    }
  }

  return {
    richiedi(): void {
      pendente = true
      if (pompaDi !== generazione) {
        pompaDi = generazione
        void pompa(generazione)
      }
    },
    annulla(): void {
      generazione++
      pendente = false
    },
    generazione: () => generazione
  }
}
