/**
 * Le righe che l'esportazione scrive nel registro diagnostico: **solo
 * numeri, codici e motivi**. Niente destinazione, niente nome della cartella, niente percorsi, e di
 * un errore di `fs` solo il suo `code`. Funzioni pure che restituiscono la riga: chi scrive nel
 * registro le chiama e basta, e non ha modo di far passare un testo libero.
 *
 * Le righe esistenti del registro e del CSV non cambiano: queste sono nuove, con il prefisso
 * `ESPORTAZIONE`. Il file è di solo registro (testi in italiano, fuori dal catalogo dei testi
 * tradotti): niente è
 * visibile all'utente.
 */

import { MOTIVI_INTERRUZIONE, type MotivoInterruzione } from '../shared/esportazione'

// I motivi d'interruzione vivono in `shared/esportazione.ts` (il renderer li conosce per mapparli ai
// testi); qui restano riesportati per chi li importava da questo file.
export { MOTIVI_INTERRUZIONE, type MotivoInterruzione }

/** Un `code` di errore di `fs` (`ENOSPC`, `EIO`…): maiuscole, cifre e sottolineatura, corto. */
const FORMA_CODICE = /^[A-Z][A-Z0-9_]{0,23}$/

/** Un numero intero non negativo; qualunque altra cosa (NaN, negativo, stringa) vale zero. */
function intero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
}

/** Un numero con una cifra decimale (MB, secondi): mai un valore non numerico. */
function decimale(v: unknown): string {
  const n = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
  return (Math.round(n * 10) / 10).toFixed(1)
}

export function rigaEsportazioneAvviata(file: number, referti: number): string {
  return `ESPORTAZIONE avviata: ${intero(file)} file, ${intero(referti)} referti`
}

export interface RiepilogoRegistro {
  copiati: number
  illeggibili: number
  nonRappresentabili: number
  /** Megabyte scritti. */
  mb: number
  /** Secondi totali. */
  secondi: number
  /** Secondi passati ad aspettare la precedenza della visualizzazione. */
  attesePrecedenza: number
}

export function rigaEsportazioneConclusa(r: RiepilogoRegistro): string {
  return (
    `ESPORTAZIONE conclusa: ${intero(r.copiati)} copiati, ${intero(r.illeggibili)} illeggibili, ` +
    `${intero(r.nonRappresentabili)} non rappresentabili, ${decimale(r.mb)} MB in ${decimale(r.secondi)} s, ` +
    `attese per precedenza ${decimale(r.attesePrecedenza)} s`
  )
}

/** Il motivo (e, se c'è, il `code` di un errore di `fs`): mai altro testo. */
export function rigaEsportazioneInterrotta(motivo: MotivoInterruzione, codice?: string): string {
  const m = (MOTIVI_INTERRUZIONE as readonly string[]).includes(motivo) ? motivo : 'motivo-sconosciuto'
  const c = typeof codice === 'string' && FORMA_CODICE.test(codice) ? ` (${codice})` : ''
  return `ESPORTAZIONE interrotta: ${m}${c}`
}

export function rigaEsportazionePuliziaNonRiuscita(voci: number): string {
  return `ESPORTAZIONE pulizia non riuscita: ${intero(voci)} voci`
}

export function rigaEsportazioneResidui(residui: number): string {
  return `ESPORTAZIONE residui segnalati: ${intero(residui)}`
}
