import type { ProfonditaDisco } from '../../../shared/percorso-registro'
import type { LayoutKind, SeriesInfo, StudyInfo } from '../types'
import type { Ancora } from './allineamento-calcolo'

export type ToolKey =
  | 'scroll'
  | 'wwwc'
  | 'pan'
  | 'zoom'
  | 'length'
  | 'angle'
  | 'cobb'
  | 'probe'

/**
 * Payload dell'evento 'studies-updated': dice **cosa** è cambiato, così la sidebar aggiorna le
 * card interessate invece di ricostruire l'elenco (che farebbe ripartire da capo le anteprime
 * e perdere la posizione dello scorrimento a ogni lotto).
 */
export interface StudiesUpdate {
  newStudies: StudyInfo[]
  newSeries: SeriesInfo[]
  /** Serie che hanno ricevuto nuove istanze in questo aggiornamento (comprende quelle nuove) */
  touchedSeries: SeriesInfo[]
  /**
   * Studi già noti i cui campi (nascita, paziente, descrizione, data) sono stati completati da un
   * lotto di soli referti, che non tocca nessuna serie: la testata va ridisegnata lo stesso.
   * Assente dagli aggiornamenti che non vengono dall'indice.
   */
  touchedStudies?: StudyInfo[]
  /** Serie diventate complete perché la loro sorgente ha finito di essere scansionata */
  completedSeries: SeriesInfo[]
  /** Studi chiusi singolarmente; la sidebar toglie le loro card e nient'altro. */
  removedStudies?: StudyInfo[]
}

/** Una scansione in corso. Ce ne può essere più d'una: l'apertura è additiva. */
export interface ScanState {
  scanId: string
  dir: string
  /** File esaminati finora */
  scanned: number
  /** File candidati totali: null finché il cammino delle cartelle non è finito */
  total: number | null
  /** Istanze DICOM trovate finora */
  found: number
  unreadable: number
  /** performance.now() all'avvio: serve alla stima del tempo rimanente */
  startedAt: number
}

/**
 * Avanzamento della passata di serie (`viewer/series-loader.ts`). Null quando non ce n'è una:
 * la passata è una sola in tutta l'applicazione, perché la testina del lettore è una.
 */
export interface SeriesLoadState {
  seriesUID: string
  description: string
  loaded: number
  failed: number
  total: number
}

export interface AppState {
  studies: StudyInfo[]
  seriesByUID: Map<string, SeriesInfo>
  currentDir: string | null
  loadedDirs: string[]
  /**
   * Per ogni cartella scandita, i componenti fino alla cartella del disco, che il registro
   * maschera. Una cartella assente (scansione in corso) vale «non nota»: si maschera tutto.
   */
  profonditaDisco: Map<string, ProfonditaDisco | undefined>
  layout: LayoutKind
  previousLayout: Exclude<LayoutKind, 'mpr'>
  activeViewportId: string
  assignments: Map<string, string>
  /** Strumento sul tasto sinistro; null = nessuno (stato iniziale, senza immagini aperte) */
  activeTool: ToolKey | null
  syncEnabled: boolean
  /**
   * «Allinea qui»: l'ancora di ogni riquadro assegnato, per viewportId;
   * null = nessun allineamento. Implica `syncEnabled` e vale solo nei layout a stack.
   */
  allineamento: Map<string, Ancora> | null
  refLinesEnabled: boolean
  /**
   * Crosshair MPR visibili: è un interruttore di visualizzazione, non uno strumento del
   * sinistro. Acceso di default, perché senza le linee l'MPR non dice su quale punto stanno
   * i tre piani.
   */
  crosshairsEnabled: boolean
  mprSeriesUID: string | null
  /** Spessore del MIP applicato ai tre piani MPR; null = piano sottile */
  mipThicknessMm: number | null
  /**
   * Riquadro MPR in primo piano; null = tre piani. È solo
   * visualizzazione: il volume e i tre viewport restano vivi, le due celle non in primo piano
   * vanno fuori schermo con le misure che avevano. Azzerato a ogni ingresso e a ogni uscita
   * dall'MPR (`enterMpr`, `prepareMprExit`): non persiste fra sessioni.
   */
  mprFocusedViewportId: string | null
  /** Scansioni in corso, per scanId. Vuota = nessuna scansione attiva */
  scans: Map<string, ScanState>
  /** Passata di lettura di una serie in corso; null se nessuna */
  seriesLoad: SeriesLoadState | null
}

export const state: AppState = {
  studies: [],
  seriesByUID: new Map(),
  currentDir: null,
  loadedDirs: [],
  profonditaDisco: new Map(),
  layout: '1x1',
  previousLayout: '1x1',
  activeViewportId: 'vp-1',
  assignments: new Map(),
  activeTool: null,
  syncEnabled: false,
  allineamento: null,
  refLinesEnabled: true,
  crosshairsEnabled: true,
  mprSeriesUID: null,
  mipThicknessMm: null,
  mprFocusedViewportId: null,
  scans: new Map(),
  seriesLoad: null
}

export type AppEvent =
  /** Ricostruzione completa dell'elenco studi (apertura da zero, chiusura) */
  | 'studies-changed'
  /** Aggiornamento incrementale: payload con le serie nuove e quelle cresciute */
  | 'studies-updated'
  /** Avanzamento di una scansione (o sua fine): la sidebar e la barra di stato ci si agganciano */
  | 'scan-progress'
  /** Avanzamento della passata di lettura di una serie (o sua fine) */
  | 'series-load'
  /** L'ordine delle immagini di una serie è cambiato: le pile aperte vanno rifatte */
  | 'series-restacked'
  | 'layout-changed'
  | 'active-viewport-changed'
  | 'assignment-changed'
  | 'tool-changed'
  | 'sync-changed'
  /** «Allinea qui» acceso o spento (payload: true se acceso) */
  | 'align-changed'
  | 'reflines-changed'
  | 'crosshairs-changed'
  | 'mip-changed'
  /** Inizio o fine della ricerca del disco di "Apri CD": il pulsante si disattiva nel frattempo */
  | 'media-search'
  /** Un ingresso o un ingresso in MPR è partito o finito: la crocetta di chiusura di studio si riaccende o si spegne */
  | 'attivita-changed'
  /** Lo stato dell'esportazione è cambiato: riservata, avanzamento, esito; la barra, la card e gli ingressi si ridisegnano */
  | 'esportazione-changed'
  | 'status'
  /** Svuota il messaggio di stato senza sostituirlo: lo slot scende all'avanzamento o al suggerimento */
  | 'status-clear'

type Listener = (payload?: unknown) => void

const listeners = new Map<AppEvent, Set<Listener>>()

export function on(event: AppEvent, cb: Listener): void {
  if (!listeners.has(event)) listeners.set(event, new Set())
  ;(listeners.get(event) as Set<Listener>).add(cb)
}

export function emit(event: AppEvent, payload?: unknown): void {
  listeners.get(event)?.forEach((cb) => cb(payload))
}

/**
 * Un annuncio che non può interrompere chi lo fa. Ogni ascoltatore è protetto
 * da solo, così uno che solleva non toglie l'annuncio agli altri; nel registro va il solo nome
 * della classe d'errore e il punto, mai il messaggio (può portare un percorso o un nome).
 * Restituisce `false` se almeno un ascoltatore ha sollevato.
 */
export function emettiProtetto(event: AppEvent, payload?: unknown, punto: string = event): boolean {
  let tuttiBene = true
  listeners.get(event)?.forEach((cb) => {
    try {
      cb(payload)
    } catch (e) {
      tuttiBene = false
      const classe = e instanceof Error ? e.constructor.name : typeof e
      console.error(`annuncio ${event} fallito`, e)
      // fuori catalogo: riga del registro diagnostico
      if (typeof window !== 'undefined') void window.api?.diagMark(`annuncio fallito (${punto}): ${classe}`)
    }
  })
  return tuttiBene
}

/**
 * L'avviso fisso dello stato bloccato. Finché c'è, nessun altro messaggio lo copre e
 * `clearStatus` non lo toglie; un avviso fisso di grado più alto sostituisce quello più basso
 * (`chiusuraIncompleta`, 2, prevale su `chiusuraNonConfermata`, 1, che prevale su tutto il resto).
 */
let avvisoFisso: { grado: 1 | 2; message: string } | null = null

export function impostaAvvisoFisso(grado: 1 | 2, message: string): void {
  if (avvisoFisso && avvisoFisso.grado > grado) return
  avvisoFisso = { grado, message }
  emit('status', { message, kind: 'warn' })
  // fuori catalogo: riga del registro diagnostico
  if (typeof window !== 'undefined') void window.api?.diagMark(`avviso fisso: ${message}`)
}

/** Toglie l'avviso fisso di quel grado, se è quello in barra. Restituisce se l'ha tolto. */
export function togliAvvisoFisso(grado: 1 | 2): boolean {
  if (avvisoFisso?.grado !== grado) return false
  avvisoFisso = null
  emit('status-clear')
  return true
}

export const avvisoFissoAttuale = (): string | null => avvisoFisso?.message ?? null

/** `davanti`: il messaggio resta in barra anche mentre una serie si sta leggendo (l'ingresso in MPR in corso). */
export function setStatus(message: string, kind: 'info' | 'warn' = 'info', davanti = false): void {
  if (avvisoFisso) {
    // Il messaggio non arriva in barra, ma un avviso finisce comunque nel registro.
    // fuori catalogo: riga del registro diagnostico
    if (kind === 'warn' && typeof window !== 'undefined') void window.api?.diagMark(`avviso coperto dall'avviso fisso: ${message}`)
    return
  }
  emit('status', { message, kind, davanti })
  // Ogni avviso finisce anche nel registro: su un PC di prova "…non sono state lette (disco
  // rovinato?)" e "Ricostruzione MPR non riuscita" sono comparsi sullo schermo e da nessun'altra
  // parte, e la diagnosi è partita senza di loro.
  if (kind === 'warn' && typeof window !== 'undefined') void window.api?.diagMark(`avviso: ${message}`)
}

/**
 * Un messaggio in barra che **non** entra nel registro. `setStatus` scrive ogni
 * avviso nel registro col testo intero, e un messaggio dell'esportazione può portare il nome della
 * cartella (il cognome del paziente) o un codice d'errore di una chiavetta: questo canale lo mostra
 * e basta. Con un avviso fisso in barra tace del tutto, anche senza la riga «avviso coperto»
 * (che porterebbe il testo nel registro).
 */
export function annunciaPrivato(message: string, kind: 'info' | 'warn' = 'info'): void {
  if (avvisoFisso) return
  emit('status', { message, kind })
}

/**
 * Toglie il messaggio di stato (anche un avviso rimasto da prima) senza metterne un altro. È ciò
 * che fa `loadDirectory` all'avvio di una scansione: la barra di avanzamento e il chip della
 * cartella dicono già che si sta leggendo, e un messaggio informativo la coprirebbe per 8 s (la
 * precedenza è messaggio > avanzamento > suggerimento).
 */
export function clearStatus(): void {
  if (avvisoFisso) return
  emit('status-clear')
}

export function getSeries(uid: string | undefined | null): SeriesInfo | undefined {
  return uid ? state.seriesByUID.get(uid) : undefined
}

export function activeSeries(): SeriesInfo | undefined {
  if (state.layout === 'mpr') return getSeries(state.mprSeriesUID)
  return getSeries(state.assignments.get(state.activeViewportId))
}

/**
 * Lo studio di una serie e la sua posizione (da 0) nell'elenco delle serie dello studio; l'indice
 * è -1 se lo studio non si trova o la serie non vi compare. Il numero `01` della sidebar e il
 * contatore `Serie n / N` della barra di stato partono da qui.
 */
export function posizioneSerie(series: SeriesInfo): { study: StudyInfo | undefined; index: number } {
  const study = state.studies.find((entry) => entry.studyInstanceUID === series.studyInstanceUID)
  const index = study ? study.series.findIndex((entry) => entry.seriesInstanceUID === series.seriesInstanceUID) : -1
  return { study, index }
}
