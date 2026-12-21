/**
 * Il lato renderer del protocollo di chiusura.
 * Le regole stanno in `shared/protocollo-chiusura.ts`, condivise con il main e provate da
 * `npm run test:protocollo`; qui ci sono lo stato della finestra, l'I/O e il tempo.
 *
 * - **Lettura dell'avvio, ripetibile.** La finestra propone la propria sessione (un UUID, lo stesso
 *   a ogni ritentativo) e impara dal main la generazione delle aperture.
 * - **Conferma di «Chiudi».** La richiesta porta sessione e operazione; una risposta vale come
 *   conferma solo se è dell'operazione corrente non conclusa (`rispostaChiudi`).
 *
 * In tutti e due i casi **ogni** risposta, quando arriva, passa dal filtro del protocollo: anche
 * quella di un tentativo che ha superato il tempo massimo (scartarla per tempo lascerebbe il
 * renderer appeso con un main che conferma sempre in ritardo).
 * Il tempo massimo serve solo a cadenzare i reinvii, e un rigetto aspetta il turno come un
 * silenzio (niente ritentativi a raffica). Il main revoca al più una volta per operazione e
 * registra la sessione in modo idempotente: i reinvii sono innocui.
 *
 * Orologio e IPC si passano come parametri: `scripts/test-protocollo-renderer.ts` li prova in
 * node con un tempo finto.
 */
import {
  imparaAvvio,
  nuovoStatoRenderer,
  richiestaChiudiCorrente,
  rispostaChiudi,
  type ManopoleProtocollo,
  type RichiestaChiudi,
  type StatoRendererChiusura
} from '../../../shared/protocollo-chiusura'

/** Tempo massimo per l'esito di una chiusura: il main risponde in millisecondi. */
export const TEMPO_ESITO_CHIUSURA_MS = 5000

/**
 * Durante la pubblicazione di un'esportazione il main trattiene la risposta a «Chiudi» fino a
 * `ATTESA_MASSIMA_MS` di `main/esporta-ciclo.ts` (30 s), e dopo i 5 s del protocollo l'avviso fisso diceva
 * «Chiusura non confermata» su una chiusura che stava solo aspettando. Finché l'attesa del main può ancora finire
 * l'avviso dice che si aspetta l'esportazione; oltre, il testo di sempre. Il tempo resta quello del renderer:
 * i reinvii sono la stessa operazione, e il main la applica al più una volta.
 */
export const ATTESA_PUBBLICAZIONE_MS = 35_000

/** Il testo dell'avviso fisso di un «Chiudi» non ancora confermato, dopo `trascorsoMs` dal primo invio. */
export function avvisoChiudiNonConfermato(
  inPubblicazione: boolean,
  trascorsoMs: number
): 'stato.chiusuraAttesaEsportazione' | 'stato.chiusuraNonConfermata' {
  return inPubblicazione && trascorsoMs < ATTESA_PUBBLICAZIONE_MS ? 'stato.chiusuraAttesaEsportazione' : 'stato.chiusuraNonConfermata'
}

/** Lo stato del protocollo di questa finestra. */
export const statoProtocollo = nuovoStatoRenderer()

/** Manopole dei passi rossi dell'autorun (controlli negativi); in produzione restano spente. */
export const manopoleProtocolloRenderer: ManopoleProtocollo = {}

/** Un timer da annullare. In produzione `setTimeout`; nel test un orologio finto. */
export type Pianifica = (fn: () => void, ms: number) => () => void

const pianificaVera: Pianifica = (fn, ms) => {
  const id = setTimeout(fn, ms)
  return () => clearTimeout(id)
}

export interface OpzioniProtocollo {
  pianifica?: Pianifica
  tempo?: number
}

/**
 * Un avviso diagnostico che non può fermare i reinvii: gira dentro il timer, prima della
 * pianificazione del turno dopo.
 */
function avvisa(f: ((n: number) => void) | undefined, n: number): void {
  try {
    f?.(n)
  } catch {
    // la diagnostica non decide niente
  }
}

/** Chiama `f`; un'eccezione sincrona diventa una promessa rigettata. */
function chiamata<T>(f: () => Promise<T>): Promise<T> {
  try {
    return f()
  } catch (e) {
    return Promise.reject(e)
  }
}

/**
 * La lettura dell'avvio per la sessione `proposta`, ripetuta ogni `tempo` finché una risposta non
 * la fa imparare. `suFallimento` riceve il numero del tentativo rimasto senza esito.
 */
export function leggiAvvio(
  stato: StatoRendererChiusura,
  proposta: string,
  chiedi: (proposta: string) => Promise<unknown>,
  suFallimento?: (tentativo: number) => void,
  o: OpzioniProtocollo = {}
): Promise<void> {
  const pianifica = o.pianifica ?? pianificaVera
  const tempo = o.tempo ?? TEMPO_ESITO_CHIUSURA_MS
  return new Promise<void>((risolvi) => {
    let tentativi = 0
    let annulla: (() => void) | null = null
    const imparata = (): boolean => stato.sessione === proposta
    const prova = (): void => {
      if (imparata()) return risolvi()
      tentativi++
      chiamata(() => chiedi(proposta)).then(
        (r) => {
          if (imparaAvvio(stato, proposta, r)) {
            annulla?.()
            risolvi()
          }
        },
        () => undefined // il turno lo dà il timer
      )
      annulla = pianifica(() => {
        if (imparata()) return risolvi()
        avvisa(suFallimento, tentativi)
        if (manopoleProtocolloRenderer.senzaRiletturaAvvio) return
        prova()
      }, tempo)
    }
    prova()
  })
}

/**
 * Manda il «Chiudi» corrente e aspetta la conferma, rimandando la **stessa** operazione ogni
 * `tempo` finché una risposta non la conferma o l'operazione non è più quella corrente.
 * `suTentativoFallito` riceve il numero del tentativo rimasto senza conferma (per l'avviso fisso
 * dello stato bloccato). Risolve con il numero di invii fatti.
 */
export function confermaChiudi(
  stato: StatoRendererChiusura,
  invia: (comando: RichiestaChiudi) => Promise<unknown>,
  suTentativoFallito?: (tentativo: number) => void,
  o: OpzioniProtocollo = {}
): Promise<number> {
  const pianifica = o.pianifica ?? pianificaVera
  const tempo = o.tempo ?? TEMPO_ESITO_CHIUSURA_MS
  const operazione = richiestaChiudiCorrente(stato)?.operazione
  return new Promise<number>((risolvi) => {
    let invii = 0
    let finito = false
    let annulla: (() => void) | null = null
    const fine = (): void => {
      if (finito) return
      finito = true
      annulla?.()
      risolvi(invii)
    }
    const mia = (): boolean =>
      operazione !== undefined && stato.corrente?.operazione === operazione && !stato.corrente.conclusa
    const manda = (): void => {
      if (finito) return
      const comando = richiestaChiudiCorrente(stato)
      if (!mia() || comando === null) return fine()
      invii++
      chiamata(() => invia(comando)).then(
        (r) => {
          if (finito) return
          // Il filtro decide: una risposta di un'altra operazione, o già conclusa, si scarta.
          rispostaChiudi(stato, r, manopoleProtocolloRenderer)
          if (!mia()) fine()
        },
        () => undefined // il turno lo dà il timer
      )
      annulla = pianifica(() => {
        if (finito) return
        if (!mia()) return fine()
        avvisa(suTentativoFallito, invii)
        manda()
      }, tempo)
    }
    manda()
  })
}

let sessioneProposta: string | null = null
let preparazione: Promise<void> | null = null

/**
 * La lettura dell'avvio di questa finestra: una sola alla volta, chi chiama mentre è in corso
 * riceve la stessa promessa. La sessione proposta è la stessa a ogni ritentativo.
 */
export function preparaProtocollo(suFallimento?: (tentativo: number) => void): Promise<void> {
  if (statoProtocollo.sessione !== null) return Promise.resolve()
  if (preparazione) return preparazione
  sessioneProposta ??= crypto.randomUUID()
  const proposta = sessioneProposta
  preparazione = leggiAvvio(statoProtocollo, proposta, (p) => window.api.generazione(p), suFallimento).finally(() => {
    preparazione = null
  })
  return preparazione
}
