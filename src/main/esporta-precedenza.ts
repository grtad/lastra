/**
 * La precedenza della visualizzazione sull'esportazione: prima di ogni
 * file e di ogni ritentativo l'esportazione parte solo se le richieste `dicomfs://` in volo, gli
 * avvii di scansione e le scansioni in corso sono a zero da almeno 250 ms.
 *
 * Funzione **pura sui contatori iniettati** e sul tempo iniettato: nessun Electron, nessun `fs`.
 * Chi la chiama (il motore dell'esportazione) passa `richiesteInVolo` di `dicomfs.ts`,
 * `avviiInCorso` di `index.ts` e `scansioniInCorso()`.
 */

/**
 * I contatori del main che dicono «la visualizzazione sta lavorando», più l'istante dell'ultimo
 * rilascio di una richiesta `dicomfs://` (stesso orologio di `TempoPrecedenza.adesso`, ms monotoni;
 * `-Infinity` se non ce n'è mai stato). Il rilascio fa vedere anche una richiesta nata e finita fra
 * due campioni, o durante la copia del file precedente.
 */
export interface SegnaliPrecedenza {
  richiesteInVolo(): number
  avviiInCorso(): number
  scansioniInCorso(): number
  ultimoRilascioRichieste(): number
}

/** Il tempo, iniettabile: i test lo muovono a mano. `adesso` è monotono, come `performance.now()`. */
export interface TempoPrecedenza {
  adesso(): number
  attendi(ms: number): Promise<void>
}

export const QUIETE_PRECEDENZA_MS = 250
export const PASSO_PRECEDENZA_MS = 25

const TEMPO_REALE: TempoPrecedenza = {
  adesso: () => performance.now(),
  attendi: (ms) => new Promise<void>((r) => setTimeout(r, ms))
}

export interface OpzioniPrecedenza {
  tempo?: TempoPrecedenza
  quieteMs?: number
  passoMs?: number
  /**
   * Per la barra («in attesa delle letture delle immagini»): `true` alla prima volta che si deve
   * aspettare, `false` quando l'attesa finisce (via libera o annullamento) se era stata segnalata.
   * Se la via è libera subito, nessuna notifica.
   */
  inAttesa?: (attesa: boolean) => void
}

/**
 * Si parte solo se i contatori sono a zero **da almeno 250 ms**. Se lo sono da tempo la
 * condizione è già vera e si parte subito, senza attesa. «Da almeno 250 ms» vale per le richieste
 * `dicomfs://` dall'istante dell'ultimo rilascio (lo dà il contatore, quindi anche per quelle nate e
 * finite fra due campioni), e per avvii e scansioni dal primo campione a zero dopo l'ultimo campione
 * che li ha visti attivi (non hanno un istante di fine). Un contatore che risale durante l'attesa
 * fa ripartire la finestra. Il campionamento è a passi di `passoMs` (25 ms come `CANCEL_POLL_MS`).
 * `annullo` è controllato a ogni passo, prima del primo campione compreso: vale `'annullata'`.
 */
export async function attendiPrecedenza(
  segnali: SegnaliPrecedenza,
  annullo: () => boolean,
  opzioni: OpzioniPrecedenza = {}
): Promise<'libera' | 'annullata'> {
  const tempo = opzioni.tempo ?? TEMPO_REALE
  const quiete = opzioni.quieteMs ?? QUIETE_PRECEDENZA_MS
  const passo = opzioni.passoMs ?? PASSO_PRECEDENZA_MS
  let segnalata = false
  // Avvii e scansioni: da quando li abbiamo visti a zero dopo averli visti attivi.
  let altriDa = -Infinity
  let altriAttivi = false
  const aspetta = async (ms: number): Promise<void> => {
    if (!segnalata) {
      segnalata = true
      opzioni.inAttesa?.(true)
    }
    await tempo.attendi(ms)
  }
  try {
    for (;;) {
      if (annullo()) return 'annullata'
      const ora = tempo.adesso()
      if (segnali.richiesteInVolo() > 0) {
        await aspetta(passo)
        continue
      }
      if (segnali.avviiInCorso() > 0 || segnali.scansioniInCorso() > 0) {
        altriAttivi = true
        await aspetta(passo)
        continue
      }
      if (altriAttivi) {
        altriAttivi = false
        altriDa = ora
      }
      const inizio = Math.max(segnali.ultimoRilascioRichieste(), altriDa)
      const mancano = quiete - (ora - inizio)
      if (mancano <= 0) return 'libera'
      await aspetta(Math.min(passo, mancano))
    }
  } finally {
    if (segnalata) opzioni.inAttesa?.(false)
  }
}
