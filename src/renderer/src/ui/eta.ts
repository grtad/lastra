// Stima pura del tempo rimanente di una scansione e sua formattazione a grana grossa.
// Nessuna dipendenza da DOM, da viewer/state o da orologi di sistema: riceve numeri (compreso
// `now`, passato dal chiamante), restituisce numeri e stringhe. Così si testa da Node puro
// (scripts/test-eta.ts, simulando il tempo) senza avviare Electron.
// Dalla 1.3.6 le parole della stima vengono dal catalogo dei testi, anch'esso puro.

import { t } from '../../../shared/testi'

/**
 * Stato dello stimatore: il chiamante lo porta da un aggiornamento all'altro e lo scarta
 * quando la sessione di scansione finisce (mappa `scans` vuota) — il ritardo dei 3 s e la
 * media mobile non devono sopravvivere da una scansione alla successiva.
 */
export interface EtaState {
  /** performance.now() di quando è iniziata la sessione: base del ritardo dei 3 s. */
  readonly startedAt: number
  /** Ultimo campione cumulativo ricevuto, per calcolare il ritmo istantaneo del prossimo. */
  readonly lastT: number
  readonly lastScanned: number
  /**
   * Ritmo mediato (file al secondo), media mobile esponenziale a costante di tempo ~2 s
   * (non a passo fisso: i campioni arrivano a intervalli irregolari, scanditi da onProgress
   * del main, non da un timer). null finché non è ancora arrivato un secondo campione.
   */
  readonly rate: number | null
  /**
   * Ultima stima mostrata (ms) e istante in cui è stata fissata: governano sia il vincolo
   * "scende sempre, salvo scostamenti oltre il 25%" sia il limite di un aggiornamento al
   * secondo. null finché nessuna stima è ancora stata mostrata.
   */
  readonly shownMs: number | null
  readonly shownAt: number | null
}

/** Costante di tempo della media mobile esponenziale del ritmo: "un paio di secondi". */
const RATE_TAU_MS = 2000

/** Nessuna stima prima di questo tempo dall'inizio della sessione: le prime letture di un CD
 *  sono le più lente e darebbero un numero grottesco. */
const MIN_ELAPSED_MS = 3000

/** Nessuna stima sotto questa frazione di file esaminati: il campione è troppo piccolo. */
const MIN_FRACTION = 0.05

/** La stima mostrata cambia al massimo una volta al secondo, o il numero balla. */
const MIN_DISPLAY_INTERVAL_MS = 1000

/** Oltre questo scostamento relativo dalla stima mostrata, un valore anche più alto viene
 *  comunque accettato: è un rallentamento vero, non rumore di campionamento. */
const CORRECTION_THRESHOLD = 0.25

/** Nuova sessione di stima: da chiamare quando si passa da nessuna scansione attiva ad almeno
 *  una (mai a ogni campione, o il ritardo dei 3 s non scadrebbe mai). */
export function createEtaState(now: number): EtaState {
  return { startedAt: now, lastT: now, lastScanned: 0, rate: null, shownMs: null, shownAt: null }
}

export interface EtaUpdate {
  state: EtaState
  /** Stima corrente in ms da mostrare, o null se non ci sono ancora le condizioni. */
  etaMs: number | null
}

/**
 * Aggiorna lo stimatore con un nuovo campione cumulativo — la somma di `scanned`/`total` su
 * tutte le scansioni attive quando ce n'è più d'una (con più scansioni attive si somma il
 * lavoro residuo e si mostra una stima sola) — e restituisce la stima da mostrare insieme al
 * nuovo stato.
 */
export function updateEta(state: EtaState, now: number, scanned: number, total: number | null): EtaUpdate {
  // 1. Ritmo istantaneo dal campione precedente, incorporato nella media mobile esponenziale.
  const dt = now - state.lastT
  let rate = state.rate
  if (dt > 0) {
    const instant = ((scanned - state.lastScanned) / dt) * 1000
    // Un campione con scanned in calo (scansione additiva che ne perde una dalla somma perché
    // è appena finita ed è uscita dalla mappa `scans`) non è un rallentamento vero: si scarta
    // invece di sporcare la media con un ritmo negativo privo di senso.
    if (instant >= 0) {
      const alpha = 1 - Math.exp(-dt / RATE_TAU_MS)
      rate = rate === null ? instant : rate + alpha * (instant - rate)
    }
  }

  // 2. Cancello: niente stima finché il totale non è noto, non sono passati almeno 3 s dalla
  //    sessione, non è stato esaminato almeno il 5% dei file, e il ritmo non è ancora positivo.
  const elapsed = now - state.startedAt
  const fraction = total !== null && total > 0 ? scanned / total : 0
  const gateOpen =
    total !== null && elapsed >= MIN_ELAPSED_MS && fraction >= MIN_FRACTION && rate !== null && rate > 0
  const rawMs = gateOpen ? (Math.max(0, (total as number) - scanned) / (rate as number)) * 1000 : null

  // 3. La stima mostrata si aggiorna al massimo una volta al secondo, e quando è il momento lo
  //    fa solo se il nuovo valore è più basso oppure si scosta di oltre il 25% da quello
  //    corrente (correzione vera, non rumore).
  let shownMs = state.shownMs
  let shownAt = state.shownAt
  if (rawMs !== null) {
    if (shownMs === null) {
      shownMs = rawMs
      shownAt = now
    } else {
      const canUpdateNow = shownAt === null || now - shownAt >= MIN_DISPLAY_INTERVAL_MS
      if (canUpdateNow) {
        const deviation = Math.abs(rawMs - shownMs) / shownMs
        if (rawMs <= shownMs || deviation > CORRECTION_THRESHOLD) {
          shownMs = rawMs
          shownAt = now
        }
      }
    }
  }

  return {
    state: { startedAt: state.startedAt, lastT: now, lastScanned: scanned, rate, shownMs, shownAt },
    etaMs: shownMs
  }
}

/**
 * Formattazione a grana grossa: mai un numero di secondi esatto, che darebbe
 * un'impressione di precisione che lo stimatore — basato sul conteggio dei file, non dei byte
 * — non ha davvero.
 */
export function formatEta(ms: number): string {
  const seconds = ms / 1000
  if (seconds < 10) return t('eta.menoDi10s')
  // Arrotondando ai 10 s, da 55 in su verrebbe fuori "circa 60 s": oltre quella soglia si passa
  // ai minuti, che è come lo direbbe una persona.
  const rounded = Math.round(seconds / 10) * 10
  if (rounded < 60) return t('eta.circaSecondi', { s: rounded })
  const minutes = Math.max(1, Math.round(seconds / 60))
  return t('eta.circaMinuti', { min: minutes })
}
