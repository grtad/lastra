import { contextBridge, ipcRenderer, webUtils } from 'electron'
// `ScanProgress`, `ScanBatch`, `ScanSummary` e `CaptureRect` sono i tipi che attraversano l'IPC:
// prima vivevano solo qui (e `ScanBatch.records` era `unknown[]`, col cast lato renderer),
// ora in `shared/ipc.ts` insieme a `RawInstance` così main, preload e renderer condividono la
// stessa forma. Riesportati da qui perché `app.ts` del renderer li importa da `../../preload`.
export type { ScanProgress, ScanBatch, ScanSummary, CaptureRect } from '../shared/ipc'
export type { DocumentOpenResult, DocumentEvent } from '../shared/ipc'
import {
  IPC,
  type ScanProgress,
  type ScanBatch,
  type CaptureRect,
  type MediaAction,
  type DocumentOpenResult,
  type DocumentEvent,
  type MemorieAllaChiusura,
  type RichiestaCloseStudy,
  type TestiLegali,
  type DatiSegnalazione,
  type EsitoVersione
} from '../shared/ipc'
import type { RichiestaChiudi } from '../shared/protocollo-chiusura'
import type { EsitoExportStart, EventoEsportazioneId, RichiestaExportStart } from '../shared/esportazione'
export type { EsitoExportStart, EventoEsportazioneId, RichiestaExportStart } from '../shared/esportazione'
import { linguaDagliArgomenti } from '../shared/lingua'

const scelta = linguaDagliArgomenti(process.argv)

/**
 * Esito di "Apri CD". `replace` dice che l'utente, con studi già aperti, ha scelto "Chiudi e
 * apri il disco"; `busy` che una ricerca era già in corso.
 */
export type OpenMediaResult =
  | { status: 'found'; root: string; elapsedMs: number; replace: boolean; label: string; asked: boolean }
  | { status: 'none' }
  | { status: 'cancelled' }
  | { status: 'busy' }
  /** Un'esportazione è riservata, nessun disco si apre finché non finisce. */
  | { status: 'esportazione' }

const api = {
  /** La lingua dei testi e il formato delle date, scelti dal main; valori e non funzioni, perché il
   *  catalogo li legge mentre si valuta. */
  lingua: scelta.lingua,
  regione: scelta.regione,
  /** Percorso reale di un File trascinato, ricavato nel preload anche con sandbox attiva. */
  pathForDroppedFile: (file: File): string => webUtils.getPathForFile(file),
  openDroppedPath: (p: string): Promise<string> => ipcRenderer.invoke(IPC.openDroppedPath, p),
  openDirectory: (): Promise<string | null> => ipcRenderer.invoke(IPC.openDirectory),
  /**
   * Avvia la scansione di una cartella. Lo `scanId` lo genera il renderer, così può
   * registrare gli ascoltatori prima della chiamata e non perdere il primo lotto.
   * La promessa si risolve appena la scansione è avviata (o rigetta se la cartella non è
   * autorizzata): la **fine** arriva con il riepilogo sull'ultimo lotto, non da qui.
   */
  startScan: (dirPath: string, scanId: string): Promise<void> =>
    ipcRenderer.invoke(IPC.scanStart, dirPath, scanId),
  /** Ferma una scansione in corso: nessun altro lotto verrà consegnato. */
  cancelScan: (scanId: string): Promise<void> => ipcRenderer.invoke(IPC.scanCancel, scanId),
  onScanBatch: (cb: (b: ScanBatch) => void): void => {
    ipcRenderer.on(IPC.scanBatch, (_e, b: ScanBatch) => cb(b))
  },
  onScanProgress: (cb: (p: ScanProgress) => void): void => {
    ipcRenderer.on(IPC.scanProgress, (_e, p: ScanProgress) => cb(p))
  },
  /** `hasStudies`: se ci sono studi aperti il main chiede se chiuderli o aggiungere il disco. */
  openMedia: (hasStudies: boolean): Promise<OpenMediaResult> => ipcRenderer.invoke(IPC.openMedia, hasStudies),
  onMediaStatus: (cb: (msg: string) => void): void => {
    ipcRenderer.on(IPC.mediaStatus, (_e, msg: string) => cb(msg))
  },
  /** La scelta fra chiudere e aggiungere, chiesta dopo la ricerca se nel frattempo si sono aperti studi. */
  askMediaAction: (label: string): Promise<MediaAction | 'annulla'> => ipcRenderer.invoke(IPC.mediaAction, label),
  /**
   * «Chiudi» con il protocollo a sessione e operazione: `comando` porta sessione e operazione, e la
   * risposta dice se il main ha revocato (`revocato`, `già revocato`) o scartato (`sostituita`).
   * `keepRoot`: il disco appena trovato da "Apri CD", già autorizzato, sopravvive alla chiusura.
   */
  closeAll: (keepRoot: string | undefined, memorie: MemorieAllaChiusura | undefined, comando: RichiestaChiudi): Promise<unknown> =>
    ipcRenderer.invoke(IPC.closeAll, keepRoot, memorie, comando),
  /** Chiusura di un solo studio; la risposta è un `EsitoChiusuraStudio`. */
  closeStudy: (richiesta: RichiestaCloseStudy): Promise<unknown> => ipcRenderer.invoke(IPC.closeStudy, richiesta),
  /** Lettura dell'avvio, con la sessione proposta dal renderer. */
  generazione: (sessione: string): Promise<unknown> => ipcRenderer.invoke(IPC.generazione, sessione),
  /**
   * Esporta uno studio. La risposta è **immediata** e porta l'id alla riserva (prima del
   * dialogo): l'esito dell'operazione arriva da `onExportProgress`. Il rifiuto è un codice.
   */
  exportStart: (richiesta: RichiestaExportStart): Promise<EsitoExportStart> => ipcRenderer.invoke(IPC.exportStart, richiesta),
  /** La fotografia dell'esportazione `id` (con `seq`), o `null` se l'id non è quello corrente né l'ultimo terminale. */
  exportStato: (id: string): Promise<EventoEsportazioneId | null> => ipcRenderer.invoke(IPC.exportStato, id),
  /**
   * Alla nascita della pagina: l'esportazione in corso, o l'ultima il cui esito è arrivato mentre nessuna pagina la
   * conosceva (si ripete a ogni pagina nuova finché non parte un'esportazione nuova); `null` se non c'è niente da adottare. Da chiamare dopo `onExportProgress`.
   */
  exportCorrente: (): Promise<EventoEsportazioneId | null> => ipcRenderer.invoke(IPC.exportCorrente),
  /** «Annulla»: un id che non è quello dell'esportazione corrente è ignorato (`null`); la risposta arriva a esito terminale. */
  exportCancel: (id: string): Promise<EventoEsportazioneId | null> => ipcRenderer.invoke(IPC.exportCancel, id),
  /** «Mostra nella cartella»: il percorso lo conosce solo il main. `true` se l'id è dell'ultima esportazione conclusa. */
  exportMostra: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.exportMostra, id),
  onExportProgress: (cb: (e: EventoEsportazioneId) => void): void => {
    ipcRenderer.on(IPC.exportProgress, (_e, e: EventoEsportazioneId) => cb(e))
  },
  // Revoca di una sola cartella. `closeAll` revocava tutto, e usarlo per annullare un'apertura
  // arrivata tardi si portava via anche la cartella che l'utente aveva aperto nel frattempo.
  revokeRoot: (root: string): Promise<void> => ipcRenderer.invoke(IPC.revokeRoot, root),
  /**
   * Screenshot dell'area dei viewport: attraversa l'IPC il solo **rettangolo**, non i byte.
   * Il PNG nasce nel main con `capturePage` perché gli overlay d'angolo, le etichette di
   * orientamento e le cornici sono DOM e non stanno nel canvas WebGL: comporli a mano nel
   * renderer significava perderli. Ritorna il percorso salvato, o null se l'utente annulla.
   */
  captureViewports: (rect: CaptureRect, suggestedName: string): Promise<string | null> =>
    ipcRenderer.invoke(IPC.captureRegion, rect, suggestedName),
  /**
   * Apre un referto PDF incapsulato in una finestra propria. Il renderer manda l'intenzione
   * — la chiave dell'apertura e il percorso che ha ricevuto dallo scanner — e il main decide con
   * le sue guardie, come per lo screenshot. L'esito che torna dice solo se la finestra è partita;
   * l'apertura vera, il guasto e la chiusura arrivano da `onDocumentEvent`.
   */
  openDocument: (chiave: string, filePath: string, richiesta?: string): Promise<DocumentOpenResult> =>
    ipcRenderer.invoke(IPC.openDocument, chiave, filePath, richiesta),
  onDocumentEvent: (cb: (e: DocumentEvent) => void): void => {
    ipcRenderer.on(IPC.documentEvent, (_e, e: DocumentEvent) => cb(e))
  },
  onAutorun: (cb: (dirs: string) => void): void => {
    ipcRenderer.on(IPC.autorunStart, (_e, dirs: string) => cb(dirs))
  },
  // Schermo intero vero (F11/Esc, gestiti nel main): il renderer non decide, si limita a
  // mostrarlo in barra di stato.
  onFullscreen: (cb: (isFullscreen: boolean) => void): void => {
    ipcRenderer.on(IPC.windowFullscreen, (_e, isFullscreen: boolean) => cb(isFullscreen))
  },
  autorunShot: (name: string): Promise<string | null> => ipcRenderer.invoke(IPC.autorunShot, name),
  /** Solo per i test: dimensioni in pixel di un PNG scritto in DVIEW_SHOT_DIR (l'autorun
   *  vive nel renderer e non ha filesystem). */
  autorunPngSize: (name: string): Promise<{ width: number; height: number; bytes: number; vuoto: number | null } | null> =>
    ipcRenderer.invoke(IPC.autorunPngSize, name),
  autorunAllow: (): Promise<void> => ipcRenderer.invoke(IPC.autorunAllow),
  /** Solo per i test: risposta al dialogo di "Apri CD" (chiudi o aggiungi) per la richiesta successiva. */
  autorunMediaAction: (azione: MediaAction | 'annulla'): Promise<void> => ipcRenderer.invoke(IPC.autorunMediaAction, azione),
  /** Solo per i test: mette il disco A o B nel "lettore" di `testdata-disco/` (DISCO-CAMBIATO). */
  autorunDisco: (nome: 'A' | 'B'): Promise<string | null> => ipcRenderer.invoke(IPC.autorunDisco, nome),
  /** Solo per i test: simula un volume diverso sotto una chiave di apertura (409). */
  autorunAlteraVolume: (chiave: string): Promise<boolean> => ipcRenderer.invoke(IPC.autorunAlteraVolume, chiave),
  /** Solo per i test: cancelli e contatori di `dicomfs://` nel main (`on`, `sigilla`, `rilascia`, `stato`, `contatori`). */
  autorunCancello: (cmd: string, nome?: string): Promise<unknown> => ipcRenderer.invoke(IPC.autorunCancello, cmd, nome),
  /** Solo per i test: accende o spegne una manopola del main. */
  autorunManopola: (nome: string, valore: unknown): Promise<boolean> => ipcRenderer.invoke(IPC.autorunManopola, nome, valore),
  /** Solo per i test: il main termina il processo grafico. Falso se non c'è. */
  autorunCaduta: (): Promise<boolean> => ipcRenderer.invoke(IPC.autorunCaduta),
  autorunRegistro: (marca: string): Promise<string[] | null> => ipcRenderer.invoke(IPC.autorunRegistro, marca),
  /** Solo per i test: il disco dell'autorun per l'esportazione (`main/esporta-prova.ts`: `nuova`, `copia`, `elenco`, `python`…). */
  autorunEsporta: (cmd: string, ...args: unknown[]): Promise<unknown> => ipcRenderer.invoke(IPC.autorunEsporta, cmd, ...args),
  autorunDone: (): void => ipcRenderer.send(IPC.autorunDone),
  /**
   * Solo per i test: il campo `solo=` di DVIEW_AUTORUN, letto **prima** che la pagina
   * parta. Le prove in processo isolato armano così ciò che deve valere dalla prima lettura dell'avvio.
   */
  autorunSolo: (): string => (process.env.DVIEW_AUTORUN ?? '').split(';').find((c) => c.startsWith('solo='))?.slice(5) ?? '',
  /** Vero sotto `DVIEW_AUTORUN`, dove l'avviso del primo avvio non compare da sé. */
  inAutorun: (): boolean => !!process.env.DVIEW_AUTORUN,
  /** Solo per i test (`-RICARICA`): la fase della prova, tenuta dal main oltre il ricaricamento; ogni lettura la avanza. */
  autorunFase: (): Promise<number> => ipcRenderer.invoke(IPC.autorunFase),
  /** Licenza, termini aggiuntivi e avvisi di terzi, letti dal main. */
  testiLegali: (): Promise<TestiLegali> => ipcRenderer.invoke(IPC.testiLegali),
  /** Indirizzo e dati tecnici da mostrare. Non apre niente. */
  datiSegnalazione: (webgl2: boolean): Promise<DatiSegnalazione> => ipcRenderer.invoke(IPC.datiSegnalazione, webgl2),
  /** Apre il programma di posta con la mail preparata dal main, che è il solo a conoscerla. */
  segnala: (): Promise<void> => ipcRenderer.invoke(IPC.segnala),
  /** Negli appunti: l'indirizzo o i dati tecnici mostrati. Falso se non c'è niente da copiare. */
  copiaSegnalazione: (cosa: 'indirizzo' | 'dati'): Promise<boolean> => ipcRenderer.invoke(IPC.copiaSegnalazione, cosa),
  /** Apre la cartella del registro diagnostico. Falso se il registro non c'è o il sistema rifiuta. */
  apriRegistro: (): Promise<boolean> => ipcRenderer.invoke(IPC.apriRegistro),
  /** Chiede a lastra.cc se c'è una versione nuova, una volta per avvio. Da chiamare solo dopo il sì dell'utente. */
  controllaVersione: (): Promise<EsitoVersione> => ipcRenderer.invoke(IPC.controllaVersione),
  /** Apre nel browser la guida all'aggiornamento. Falso se il sistema rifiuta. */
  apriGuidaAggiornamento: (): Promise<boolean> => ipcRenderer.invoke(IPC.apriGuidaAggiornamento),
  /** Falso su una chiavetta in sola lettura: ciò che si sceglie non resta. */
  scelteConservabili: (): Promise<boolean> => ipcRenderer.invoke(IPC.scelteConservabili),
  /** Solo per i test: i testi del dialogo di «Apri CD» con studi aperti, nella lingua del main. */
  autorunTesti: (): Promise<string[]> => ipcRenderer.invoke(IPC.autorunTesti),
  /** Solo per i test (`-RICARICA`): il main ricarica la finestra. */
  autorunRicarica: (): Promise<void> => ipcRenderer.invoke(IPC.autorunRicarica),

  /** Annota sulla linea del tempo del registro un'azione dell'utente o una fase del renderer. */
  diagMark: (text: string): Promise<void> => ipcRenderer.invoke(IPC.diagMark, text),
  /** La memoria del processo grafico durante un ingresso in MPR: `null` comincia la misura, un esito la chiude. */
  misuraGrafica: (esito: string | null): Promise<void> => ipcRenderer.invoke(IPC.misuraGrafica, esito)
}

contextBridge.exposeInMainWorld('api', api)

export type Api = typeof api
