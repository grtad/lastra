// La tabella delle scorciatoie da tastiera e la sua parte pura: la
// corrispondenza evento → voce, con le guardie su modificatori e ripetizione. Un solo import
// runtime, il catalogo dei testi (nomi e tasti a parole si risolvono all'import),
// nessun DOM, nessuno stato: la provano `scripts/test-tastiera.ts` in Node e il dispatcher
// di `tastiera.ts` nel browser. Il `title` dei tasti, la colonna `kbd` del menu «Altro» e le righe
// del popover si leggono tutti da qui: una sola fonte.

import { t } from '../../../shared/testi'

/** Che cosa fa una voce. Un nome, mai una funzione: la tabella non sa nulla di Cornerstone. */
export type Comando =
  /** `click()` sul tasto gemello: stessa logica, stesso stato `hidden`/`disabled` */
  | { tipo: 'gemello'; id: string }
  /** `utilities.scroll` sul riquadro attivo, anche in MPR */
  | { tipo: 'scorri'; delta: number }
  /** Prima o ultima immagine, solo negli stack */
  | { tipo: 'estremo'; verso: 'inizio' | 'fine' }
  /** Canc: la gestisce `tastiera.ts` a parte, com'era in `annotations.ts` (vedi `trovaScorciatoia`) */
  | { tipo: 'elimina' }

export type Gruppo = 'Scorrimento' | 'Strumenti' | 'Vista' | 'Confronto e layout' | 'File' | 'Altro'

/** L'ordine in cui il popover mostra i gruppi. */
export const GRUPPI: readonly Gruppo[] = ['Scorrimento', 'Strumenti', 'Vista', 'Confronto e layout', 'File', 'Altro']

/** Il titolo di un gruppo nel popover: il gruppo è un identificativo, il titolo viene dal catalogo. */
export const TITOLO_GRUPPO: Readonly<Record<Gruppo, string>> = {
  Scorrimento: t('tasti.gruppo.scorrimento'),
  Strumenti: t('tasti.gruppo.strumenti'),
  Vista: t('tasti.gruppo.vista'),
  'Confronto e layout': t('tasti.gruppo.confronto'),
  File: t('tasti.gruppo.file'),
  Altro: t('tasti.gruppo.altro')
}

export interface Scorciatoia {
  /** Valore di `KeyboardEvent.key`, minuscolo per le lettere */
  tasto: string
  /** Richiede Ctrl (e nessun altro modificatore): solo Apri, Apri CD e screenshot */
  ctrl?: boolean
  comando: Comando
  /** L'auto-repeat è ammesso solo per frecce e PagSu/PagGiù */
  ripetibile?: boolean
  gruppo: Gruppo
  /** Il nome nel popover */
  etichetta: string
  /** Come si scrive il tasto, per il `title`, il menu e il popover */
  mostra: string
}

const gemello = (id: string): Comando => ({ tipo: 'gemello', id })

export const SCORCIATOIE: readonly Scorciatoia[] = [
  // Scorrimento: le frecce e le pagine ripetono, ←/→ no (cambiano serie, una lettura ciascuna)
  { tasto: 'ArrowDown', comando: { tipo: 'scorri', delta: 1 }, ripetibile: true, gruppo: 'Scorrimento', etichetta: t('tasti.immagineSuccessiva'), mostra: '↓' },
  { tasto: 'ArrowUp', comando: { tipo: 'scorri', delta: -1 }, ripetibile: true, gruppo: 'Scorrimento', etichetta: t('tasti.immaginePrecedente'), mostra: '↑' },
  { tasto: 'PageDown', comando: { tipo: 'scorri', delta: 10 }, ripetibile: true, gruppo: 'Scorrimento', etichetta: t('tasti.dieciAvanti'), mostra: t('tasto.pagGiu') },
  { tasto: 'PageUp', comando: { tipo: 'scorri', delta: -10 }, ripetibile: true, gruppo: 'Scorrimento', etichetta: t('tasti.dieciIndietro'), mostra: t('tasto.pagSu') },
  { tasto: 'Home', comando: { tipo: 'estremo', verso: 'inizio' }, gruppo: 'Scorrimento', etichetta: t('tasti.primaImmagine'), mostra: t('tasto.inizio') },
  { tasto: 'End', comando: { tipo: 'estremo', verso: 'fine' }, gruppo: 'Scorrimento', etichetta: t('tasti.ultimaImmagine'), mostra: t('tasto.fine') },
  { tasto: 'ArrowRight', comando: gemello('series-next'), gruppo: 'Scorrimento', etichetta: t('barra.serieSuccessiva'), mostra: '→' },
  { tasto: 'ArrowLeft', comando: gemello('series-prev'), gruppo: 'Scorrimento', etichetta: t('barra.seriePrecedente'), mostra: '←' },

  { tasto: 's', comando: gemello('tool-scroll'), gruppo: 'Strumenti', etichetta: t('tasti.scorri'), mostra: 'S' },
  { tasto: 'w', comando: gemello('tool-wwwc'), gruppo: 'Strumenti', etichetta: t('tasti.finestra'), mostra: 'W' },
  { tasto: 'p', comando: gemello('tool-pan'), gruppo: 'Strumenti', etichetta: t('strumento.sposta'), mostra: 'P' },
  { tasto: 'z', comando: gemello('tool-zoom'), gruppo: 'Strumenti', etichetta: t('strumento.zoom'), mostra: 'Z' },
  { tasto: 'd', comando: gemello('tool-length'), gruppo: 'Strumenti', etichetta: t('tasti.distanza'), mostra: 'D' },
  { tasto: 'a', comando: gemello('tool-angle'), gruppo: 'Strumenti', etichetta: t('tasti.angolo'), mostra: 'A' },
  { tasto: 'c', comando: gemello('tool-cobb'), gruppo: 'Strumenti', etichetta: t('tasti.cobb'), mostra: 'C' },
  { tasto: 'v', comando: gemello('tool-probe'), gruppo: 'Strumenti', etichetta: t('strumento.valorePixel'), mostra: 'V' },

  { tasto: 'i', comando: gemello('btn-invert'), gruppo: 'Vista', etichetta: t('comando.inverti'), mostra: 'I' },
  { tasto: 'r', comando: gemello('btn-reset'), gruppo: 'Vista', etichetta: t('comando.reimposta'), mostra: 'R' },
  { tasto: ',', comando: gemello('btn-rotate-left'), gruppo: 'Vista', etichetta: t('comando.ruotaSinistra'), mostra: ',' },
  { tasto: '.', comando: gemello('btn-rotate-right'), gruppo: 'Vista', etichetta: t('comando.ruotaDestra'), mostra: '.' },
  { tasto: 'h', comando: gemello('btn-flip-h'), gruppo: 'Vista', etichetta: t('comando.specchia'), mostra: 'H' },
  { tasto: '+', comando: gemello('zoom-in'), gruppo: 'Vista', etichetta: t('zoom.aumenta'), mostra: '+' },
  { tasto: '-', comando: gemello('zoom-out'), gruppo: 'Vista', etichetta: t('zoom.riduci'), mostra: '-' },

  { tasto: '1', comando: gemello('layout-1x1'), gruppo: 'Confronto e layout', etichetta: t('layout.uno'), mostra: '1' },
  { tasto: '2', comando: gemello('layout-1x2'), gruppo: 'Confronto e layout', etichetta: t('tasti.dueRiquadri'), mostra: '2' },
  { tasto: '4', comando: gemello('layout-2x2'), gruppo: 'Confronto e layout', etichetta: t('layout.griglia'), mostra: '4' },
  { tasto: 'm', comando: gemello('btn-mpr'), gruppo: 'Confronto e layout', etichetta: t('tasti.mpr'), mostra: 'M' },
  { tasto: 'n', comando: gemello('btn-sync'), gruppo: 'Confronto e layout', etichetta: t('comando.sincronizza'), mostra: 'N' },
  { tasto: '=', comando: gemello('btn-align'), gruppo: 'Confronto e layout', etichetta: t('comando.allinea'), mostra: '=' },
  { tasto: 'e', comando: gemello('btn-reflines'), gruppo: 'Confronto e layout', etichetta: t('comando.repere'), mostra: 'E' },
  { tasto: 'x', comando: gemello('btn-crosshairs'), gruppo: 'Confronto e layout', etichetta: t('comando.crosshair'), mostra: 'X' },

  { tasto: 'o', ctrl: true, comando: gemello('btn-open'), gruppo: 'File', etichetta: t('tasti.apriCartella'), mostra: 'Ctrl+O' },
  { tasto: 'd', ctrl: true, comando: gemello('btn-open-cd'), gruppo: 'File', etichetta: t('comando.apriCd'), mostra: 'Ctrl+D' },
  { tasto: 's', ctrl: true, comando: gemello('btn-shot'), gruppo: 'File', etichetta: t('comando.screenshot'), mostra: 'Ctrl+S' },

  { tasto: 'Delete', comando: { tipo: 'elimina' }, gruppo: 'Altro', etichetta: t('tasti.eliminaSelezionata'), mostra: t('tasto.canc') },
  // La voce del menu «Altro» non ha un tasto gemello nella barra: il gemello è la voce stessa
  { tasto: '?', comando: gemello('more-btn-shortcuts'), gruppo: 'Altro', etichetta: t('comando.scorciatoie'), mostra: '?' }
]

/** I campi di `KeyboardEvent` che la corrispondenza legge: un oggetto semplice basta ai test. */
export interface EventoTasto {
  key: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey: boolean
  repeat: boolean
}

/**
 * La voce che l'evento invoca, o `null`. Le guardie:
 * - Alt e Meta rifiutati sempre (su Windows AltGr arriva come Ctrl+Alt: `[` e `]` non sono
 *   scorciatoie «nude»);
 * - Ctrl solo per le tre voci con `ctrl`, e per quelle nessun altro modificatore; senza `ctrl`
 *   nella voce, Ctrl premuto la esclude (Ctrl+C non sceglie Cobb);
 * - Shift rifiutato per lettere e tasti con nome (Shift+↓, Shift+Z), ammesso per cifre e
 *   punteggiatura, dove serve a produrre il carattere: `?` sulla tastiera italiana è Shift+`'`,
 *   `=` è Shift+0, `+` su tastiera americana è Shift+`=`. Si confronta `key`, non `code`;
 * - `repeat` rifiutato salvo per le voci `ripetibile`.
 * Canc (`elimina`) non passa di qui: ha le guardie di prima (vedi `tastiera.ts`).
 */
export function trovaScorciatoia(e: EventoTasto): Scorciatoia | null {
  if (e.altKey || e.metaKey) return null
  const chiave = e.key.length === 1 ? e.key.toLowerCase() : e.key
  const èLettera = chiave.length === 1 && chiave.toLowerCase() !== chiave.toUpperCase()
  const shiftNonAmmesso = e.shiftKey && (èLettera || chiave.length > 1)
  for (const s of SCORCIATOIE) {
    if (s.comando.tipo === 'elimina' || s.tasto !== chiave) continue
    if (Boolean(s.ctrl) !== e.ctrlKey) continue
    if (shiftNonAmmesso || (s.ctrl && e.shiftKey)) continue
    if (e.repeat && !s.ripetibile) continue
    return s
  }
  return null
}

/** Come si scrive il tasto di un gemello (`Z`, `Ctrl+O`, `?`), o `undefined` se non ne ha. */
export function mostraDi(gemelloId: string): string | undefined {
  return SCORCIATOIE.find((s) => s.comando.tipo === 'gemello' && s.comando.id === gemelloId)?.mostra
}

/**
 * Il `title` di un tasto con la sua scorciatoia: «Zoom (Z)». Se il testo ha già un seguito dopo
 * il nome («Scorri le immagini — trascina col sinistro») la lettera va prima del trattino, così
 * il suggerimento della barra di stato, che è il `title` del tasto attivo, comincia dal nome.
 */
export function titoloConTasto(titolo: string, gemelloId: string): string {
  const mostra = mostraDi(gemelloId)
  if (!mostra) return titolo
  const suffisso = ` (${mostra})`
  const i = titolo.indexOf(' — ')
  return i < 0 ? titolo + suffisso : titolo.slice(0, i) + suffisso + titolo.slice(i)
}
