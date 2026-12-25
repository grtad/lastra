/**
 * Tipi che attraversano l'IPC fra main, preload e renderer. Prima vivevano duplicati:
 * `RawInstance` era definita identica in `src/main/scanner.ts` e `src/renderer/src/types.ts`,
 * e `ScanBatch.records` nel preload era `unknown[]` (col cast `as RawInstance[]` lato
 * renderer) proprio perché il preload non poteva importare né l'una né l'altra copia senza
 * sceglierne una come sorgente di verità. Le due definizioni potevano divergere senza che
 * nessun errore di compilazione lo segnalasse. Qui c'è una sola definizione per ciascun tipo;
 * chi la usa importa da questo modulo invece di ridichiararla.
 *
 * Non tutto ciò che si chiama "ScanX" sta qui: `ScanCounters`, `ScanStats`, `ScanOptions` e il
 * `ScanResult` con `stats` restano in `src/main/scanner.ts` perché sono
 * interni alla scansione lato main (o, nel caso di `ScanResult`, portano `stats`, che è
 * diagnostica destinata al registro e non attraversa mai l'IPC). Anche lo `ScanProgress` senza
 * `scanId` usato da `ScanOptions.onProgress` resta in `scanner.ts`: è la forma prima che il
 * chiamante vi aggiunga lo `scanId`, non quella che viaggia sul canale.
 */
import type { ProfonditaDisco } from './percorso-registro'

/** Record grezzo di una singola istanza DICOM, estratto dai soli header (o dal DICOMDIR). */
export interface RawInstance {
  filePath: string
  sopClassUID?: string
  sopInstanceUID?: string
  studyInstanceUID?: string
  seriesInstanceUID?: string
  studyDate?: string
  studyDescription?: string
  accessionNumber?: string
  seriesDescription?: string
  seriesNumber?: number
  instanceNumber?: number
  modality?: string
  /** (0008,0008) nei suoi componenti: serve alla stima MPR per riconoscere i localizer. */
  imageType?: string[]
  patientName?: string
  patientId?: string
  patientBirthDate?: string
  patientSex?: string
  rows?: number
  columns?: number
  numberOfFrames?: number
  imagePositionPatient?: number[]
  imageOrientationPatient?: number[]
  pixelSpacing?: number[]
  imagerPixelSpacing?: number[]
  sliceThickness?: number
  sliceLocation?: number
  spacingBetweenSlices?: number
  frameOfReferenceUID?: string
  samplesPerPixel?: number
  photometricInterpretation?: string
  bitsAllocated?: number
  bitsStored?: number
  highBit?: number
  pixelRepresentation?: number
  windowCenter?: number
  windowWidth?: number
  rescaleIntercept?: number
  rescaleSlope?: number
  /**
   * Vero quando i tag qui sopra vengono davvero dall'header del file. I record ricavati dal
   * solo DICOMDIR lo mettono a **false**: il DICOMDIR non contiene Rows, Columns, PixelSpacing,
   * ImagePositionPatient né ImageOrientationPatient, e un record che li dichiarasse assenti
   * come se li avesse letti spegnerebbe il provider del loader (vedi `dicom/metadata.ts`).
   * Assente vale vero: ogni record prodotto dalla scansione degli header lo lascia così.
   */
  fromHeader?: boolean
  /**
   * Solo sui record del percorso DICOMDIR il cui header è stato letto davvero (campioni e serie
   * corte): il SOPInstanceUID che il DICOMDIR dichiara per quel file (0004,1511), accanto a quello
   * dell'header. Serve al main per capire se l'indice del disco è affidabile come fonte degli UID
   * attesi da `dicomfs://`.
   */
  sopInstanceUIDDicomdir?: string
}

/**
 * Un referto PDF incapsulato (SOP Class `1.2.840.10008.5.1.4.1.1.104.1`).
 * Non è un'immagine: non entra nelle serie né nelle pile, e viaggia **sullo stesso canale dei
 * lotti** (`ScanBatch.documenti`) perché la fine della scansione sta sull'ultimo lotto e un canale
 * a parte ripeterebbe il guasto dei lotti scartati (vedi `ScanBatch`). Gli altri oggetti senza pixel
 * (CDA `.104.2`, STL, SR, Presentation State) restano scartati e contati come prima.
 */
export interface RawDocument {
  filePath: string
  /** Sempre `.104.1`: l'unico formato che entra. */
  sopClassUID: string
  sopInstanceUID?: string
  studyInstanceUID?: string
  seriesInstanceUID?: string
  studyDate?: string
  studyDescription?: string
  accessionNumber?: string
  patientName?: string
  patientId?: string
  patientBirthDate?: string
  patientSex?: string
  /** (0042,0010): lo scrive il masterizzatore di reparto, può essere il cognome. Mai nel registro. */
  documentTitle?: string
  /** (0008,0023) */
  contentDate?: string
  /** (0042,0012), atteso `application/pdf` */
  mimeType?: string
  /**
   * Falso quando il record viene dal solo DICOMDIR (il record `ENCAP DOC` porta titolo, MIME e
   * data e nessun file si apre), vero o assente quando viene dall'header letto. Come `RawInstance`.
   */
  fromHeader?: boolean
  /** Il SOPInstanceUID che il DICOMDIR dichiara (0004,1511), come `RawInstance`. */
  sopInstanceUIDDicomdir?: string
}

/**
 * Avanzamento della scansione. `total` è il numero di file candidati emersi dal cammino
 * delle cartelle e resta `null` finché quel cammino non è finito: prima non esiste
 * denominatore, e la barra di avanzamento deve restare indeterminata invece di inventarne uno.
 */
export interface ScanProgress {
  scanId: string
  scanned: number
  total: number | null
  found: number
  /** File e cartelle persi per errori di I/O persistenti (supporto ottico graffiato o lento) */
  unreadable: number
  done: boolean
}

/**
 * Gruppo di istanze consegnate mentre la scansione prosegue. L'ultimo messaggio di una
 * scansione porta con sé il riepilogo: la fine viaggia sullo stesso canale dei lotti perché
 * solo dentro un canale l'ordine di consegna è garantito. Farla arrivare dalla risposta della
 * `invoke` sembrava funzionare e invece ordina male: la risposta può precedere l'ultimo lotto,
 * che veniva quindi scartato come appartenente a una scansione già chiusa.
 */
export interface ScanBatch {
  scanId: string
  records: RawInstance[]
  /**
   * Referti PDF incapsulati trovati dallo stesso lotto. Assente quando il lotto non ne porta:
   * i messaggi dei lotti senza referti restano quelli di prima.
   */
  documenti?: RawDocument[]
  /**
   * Contatori al momento del flush. Viaggiano col lotto perché l'avanzamento arriva su un
   * altro canale e l'ordine fra canali non è garantito: la barra è arrivata a mostrare più
   * immagini che file letti.
   */
  progress?: { scanned: number; total: number | null; found: number; unreadable: number }
  /** Presente solo sull'ultimo messaggio della scansione */
  summary?: ScanSummary
}

/**
 * Esito finale della scansione: **solo contatori**. Le istanze sono già arrivate a lotti,
 * rispedirle qui raddoppierebbe serializzazione e memoria di picco.
 */
export interface ScanSummary {
  scanId: string
  scanned: number
  found: number
  unreadableFiles: number
  unreadableDirs: number
  /**
   * Referti PDF incapsulati consegnati: non sono immagini e non entrano in `found`. Serve
   * a dichiarare riuscita l'apertura di una cartella con soli referti. Assente dai riepiloghi
   * sintetici (scansione interrotta, annullata): lì vale zero.
   */
  documenti?: number
  /**
   * Referti elencati dal DICOMDIR e non trovati sul disco. Contatore a parte, fuori da
   * `unreadableFiles`: nessuna immagine è persa, quindi nessuna serie risulta incompleta; il
   * renderer lo dichiara come nota informativa.
   */
  documentiMancanti?: number
  cancelled: boolean
  /**
   * Presente solo se la scansione si è interrotta per un errore imprevisto. Il riepilogo viene
   * mandato lo stesso — è l'unica cosa che sblocca chi aspetta la fine — ma dice che i
   * contatori sono parziali, così il renderer dichiara il guasto invece di annunciare una
   * scansione conclusa con meno immagini del vero.
   */
  failed?: string
  /**
   * True se l'indice viene dal DICOMDIR invece che dall'apertura di ogni file del disco. Serve
   * alla barra di stato: quattro secondi e cinque minuti sono due esperienze così diverse che
   * chi guarda deve poter sapere quale delle due strade è stata presa, e perché.
   */
  usedDicomdir: boolean
  /**
   * True se il disco ha smesso di rispondere mentre lo si leggeva:
   * la verifica del DICOMDIR non è riuscita a leggere nessuna cartella dopo che il percorso
   * rapido aveva letto l'indice. Le istanze consegnate restano, ma non ci si può contare: il
   * renderer lo dice come evento a sé, non come "N elementi illeggibili".
   */
  mediaLost?: boolean
  /**
   * File non elencati dal DICOMDIR che potevano essere DICOM e che la verifica non ha aperto
   * perché troppi. Se maggiore di zero la
   * verifica è parziale: il renderer lo dice in barra di stato come informazione, senza marcare
   * le serie come incomplete, perché nulla di elencato è andato perso.
   */
  uncheckedFiles?: number
  /** Cartelle di primo livello di quei file, dalla più affollata; `(radice)` per la radice. */
  uncheckedFolders?: string[]
  /**
   * Componenti fra la radice aperta e la cartella del disco, che il registro maschera
   * (`shared/percorso-registro.ts`); assente se la scansione non ha trovato immagini.
   */
  profonditaDisco?: ProfonditaDisco
}

/**
 * Rettangolo da catturare con `capturePage`, in **pixel indipendenti dal dispositivo** (DIP):
 * sono le stesse unità di `getBoundingClientRect()` nel renderer e di `getContentBounds()` nel
 * main, ma non sono i pixel del PNG risultante — su un Windows al 125 % l'immagine esce più
 * grande del rettangolo. Electron pretende numeri interi: un rettangolo frazionario viene
 * troncato in modo non specificato, e la cattura scivolerebbe di mezzo pixel sul bordo delle
 * celle. L'arrotondamento e il ritaglio ai bordi della finestra li fa il renderer, che è l'unico
 * a sapere dove sta l'area dei viewport; il main li ricontrolla perché un rettangolo fuori dalla
 * finestra è un modo per farsi dare pixel che non sono nostri.
 */
export interface CaptureRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Risposta alla domanda di "Apri CD" con studi già aperti:
 * chiudere gli studi aperti e aprire il disco, o aggiungerlo al confronto. Il main la chiede con
 * un dialogo nativo; in autorun la fissa il passo di prova.
 */
export type MediaAction = 'chiudi' | 'aggiungi'

/**
 * Esito della richiesta di aprire un referto. `rifiutata` quando il main, che ricontrolla
 * chiave e contenimento come fa `dicomfs://`, non lo apre: il motivo è per la barra di stato.
 */
export type DocumentOpenResult = { esito: 'aperta' } | { esito: 'rifiutata'; motivo: string }

/**
 * Ciò che la finestra del referto racconta alla pagina principale. Mai titolo né percorso:
 * la barra di stato scrive solo il codice dell'errore.
 */
export type DocumentEvent = (
  /** `finestre`: solo in autorun, quante finestre ha l'applicazione (la principale compresa). */
  | { esito: 'aperta'; finestre?: number }
  | { esito: 'fallita'; codice: number | string }
  | { esito: 'chiusa'; motivo: string }
) & {
  /**
   * L'identificativo opaco della richiesta del renderer che ha aperto la finestra; la
   * sidebar scrive in barra solo gli eventi della richiesta corrente e non invalidata.
   */
  richiesta?: string
}

/**
 * Nomi dei canali IPC, in un posto solo. Prima erano stringhe ripetute a mano
 * in `main/index.ts` e in `preload/index.ts`, e un refuso si scopriva solo a runtime (la `invoke`
 * rigetta per gestore assente). Il modulo resta senza dipendenze da Node o Electron: il preload
 * lo incorpora nel proprio bundle CommonJS e gira nella sandbox di Chromium.
 */
/** I testi che «Informazioni» mostra, letti dai file degli zip; `null` se il file manca. */
export interface TestiLegali {
  licenza: string | null
  termini: string | null
  avvisi: string | null
}

/** Ciò che «Informazioni» mostra per le segnalazioni. `url` solo in autorun, dove la posta non si apre. */
export interface DatiSegnalazione {
  indirizzo: string
  dati: string
  url?: string
}

export const IPC = {
  openDirectory: 'dialog:open-directory',
  openDroppedPath: 'dialog:open-dropped-path',
  scanStart: 'dicom:scan-start',
  scanCancel: 'dicom:scan-cancel',
  scanBatch: 'dicom:scan-batch',
  scanProgress: 'dicom:scan-progress',
  openMedia: 'dicom:open-media',
  mediaStatus: 'dicom:media-status',
  mediaAction: 'dicom:media-action',
  closeAll: 'dicom:close-all',
  closeStudy: 'dicom:close-study',
  generazione: 'dicom:generazione',
  // Esportazione di uno studio (`shared/esportazione.ts`).
  exportStart: 'export:start',
  exportStato: 'export:stato',
  exportCorrente: 'export:corrente',
  exportCancel: 'export:cancel',
  exportMostra: 'export:mostra',
  exportProgress: 'export:progress',
  revokeRoot: 'dicom:revoke-root',
  captureRegion: 'image:capture-region',
  openDocument: 'referto:apri',
  documentEvent: 'referto:esito',
  diagMark: 'diag:mark',
  /** Comincia e chiude la misura della memoria del processo grafico durante un ingresso in MPR (1.4.1). */
  misuraGrafica: 'diag:misura-grafica',
  windowFullscreen: 'window:fullscreen',
  // «Informazioni» e segnalazioni. Nessuno porta un indirizzo o un percorso dal renderer.
  testiLegali: 'info:testi-legali',
  datiSegnalazione: 'info:dati-segnalazione',
  segnala: 'info:segnala',
  copiaSegnalazione: 'info:copia',
  apriRegistro: 'info:apri-registro',
  // Versioni nuove (1.4.1): nessun canale porta un indirizzo o un testo dal renderer.
  controllaVersione: 'versione:controlla',
  apriGuidaAggiornamento: 'versione:guida',
  scelteConservabili: 'versione:scelte-conservabili',
  autorunStart: 'autorun:start',
  autorunShot: 'autorun:shot',
  autorunPngSize: 'autorun:png-size',
  autorunAllow: 'autorun:allow',
  autorunMediaAction: 'autorun:media-action',
  autorunDisco: 'autorun:disco',
  autorunAlteraVolume: 'autorun:altera-volume',
  autorunCancello: 'autorun:cancello',
  autorunManopola: 'autorun:manopola',
  /** Termina il processo grafico, come farebbe un guasto della scheda. */
  autorunCaduta: 'autorun:caduta',
  autorunRegistro: 'autorun:registro',
  // Il disco dell'autorun per l'esportazione (destinazioni, ispezione, copie), solo sotto DVIEW_AUTORUN.
  autorunEsporta: 'autorun:esporta',
  autorunFase: 'autorun:fase',
  autorunTesti: 'autorun:testi',
  autorunRicarica: 'autorun:ricarica',
  autorunDone: 'autorun:done'
} as const

/** Com'è finito il controllo di versione. `novita` è una riga nella lingua dell'app, dal sito. */
export type EsitoVersione = { esito: 'nuova'; versione: string; novita?: string } | { esito: 'ultima' } | { esito: 'non-riuscito' }

/**
 * Chiusura di un solo studio. `studio` è la chiave di studio (`shared/chiave-studio.ts`),
 * `percorsi` i file che il renderer aveva collocato nello studio, `generazione` e `sessione` quelle
 * del protocollo di chiusura (`shared/protocollo-chiusura.ts`). Il main risponde con un
 * `EsitoChiusuraStudio` di quel modulo.
 */
export interface RichiestaCloseStudy {
  studio: string
  percorsi: string[]
  generazione: number
  sessione: string
}

/** Numero massimo di percorsi in una richiesta di chiusura di studio (validazione del payload). */
export const MAX_PERCORSI_CHIUSURA = 200_000

/** Tetto delle voci di `export:start`: una per file, stesso ordine di grandezza di una chiusura. */
export const MAX_VOCI_ESPORTAZIONE = MAX_PERCORSI_CHIUSURA

/**
 * Che cosa resta nelle memorie del renderer dopo lo svuotamento di «Chiudi»: solo
 * conteggi, per la riga `CHIUSURA memorie` del registro. Nessun dato del paziente.
 */
export interface MemorieAllaChiusura {
  naturalizzate: number
  byte: number
  calibrate: number
  volumi: number
  heapMB: number | null
}
