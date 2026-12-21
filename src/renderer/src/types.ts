// `RawInstance` viaggia sull'IPC dal main al renderer: prima era ridichiarata identica qui e in
// `main/scanner.ts`, e poteva divergere fra le due copie senza che nessun errore di
// compilazione lo segnalasse. Una sola definizione in `shared/ipc.ts`, riesportata qui così i
// moduli del renderer continuano a importarla da `./types` senza cambiare un solo import.
export type { RawInstance, RawDocument } from '../../shared/ipc'
import type { RawDocument, RawInstance } from '../../shared/ipc'

export interface InstanceInfo extends RawInstance {
  /** imageId cornerstone del frame (i multiframe generano un'istanza per frame) */
  imageId: string
  frameNumber?: number
}

/**
 * Un referto PDF incapsulato dello studio. Non è una serie: non ha
 * miniatura, non si trascina e non entra nei riquadri; la sidebar lo mostra come chip sotto lo
 * studio e il clic lo apre in una finestra propria.
 */
export interface DocumentInfo extends RawDocument {
  /** Chiave dell'apertura che ha prodotto il referto: l'host dell'URL `dicomfs://`, come per le immagini. */
  chiave: string
}

export interface SeriesInfo {
  seriesInstanceUID: string
  seriesNumber?: number
  seriesDescription: string
  modality: string
  studyInstanceUID: string
  instances: InstanceInfo[]
  imageIds: string[]
  isVolumetric: boolean
  /**
   * Qualità attesa della ricostruzione, solo con `isVolumetric` vero. È un asse
   * diverso da `geometry`, che dice quanto il giudizio è **certo**; questo dice quanto sarà
   * **buono**. `standard` — campionamento lungo la normale confrontabile con quello nel piano
   * e slice a sufficienza; `coarse` — strato spesso rispetto al pixel o poche slice: l'MPR si
   * fa, ma i piani ricostruiti escono grezzi lungo la normale e l'utente va avvisato.
   */
  mprQuality?: 'standard' | 'coarse'
  /**
   * Presente solo se l'MPR usa **una parte** della serie: il tratto continuo più lungo, quando sul
   * disco mancano delle immagini e altre sono rimaste staccate (succede su dischi reali). Indici in
   * `imageIds`. La pila resta intera; chi costruisce il volume passa da `immaginiMpr`.
   */
  mprTratto?: { inizio: number; quante: number }
  /** Perché la serie è (o non è) ricostruibile in MPR: mostrato nel tooltip della serie */
  mprNote?: string
  /**
   * Da dove viene la geometria delle istanze.
   * `full`  — tutte le istanze hanno l'header letto: `isVolumetric` è un giudizio, non una stima;
   * `sample`— solo l'istanza di campione della serie (percorso DICOMDIR): `isVolumetric` è
   *           una **stima** e va dichiarata come tale, perché il passo fra le slice non si
   *           conosce e la regolarità nemmeno;
   * `none`  — nessuna istanza ha l'header: nessun giudizio possibile.
   */
  geometry: 'none' | 'sample' | 'full'
  /** Sistema di riferimento spaziale: le repere di livello valgono solo a parità di FoR */
  frameOfReferenceUID?: string
  /** Spaziatura pixel effettiva [riga, colonna] usata per le misure (PixelSpacing o ImagerPixelSpacing) */
  effectivePixelSpacing?: number[]
  /** True se la calibrazione viene dal detettore (ImagerPixelSpacing): possibile ingrandimento */
  detectorCalibration: boolean
  /** Scansione che ha prodotto la serie; serve a sapere quando la serie è finita */
  sourceScanId?: string
  /**
   * True se la scansione che ha prodotto la serie ha perso file o cartelle per errori di
   * lettura: la serie può essere monca senza che la geometria lo riveli (togliendo la prima o
   * l'ultima slice il passo resta regolare), quindi l'MPR va usato sapendolo.
   */
  sourceLossy?: boolean
  /**
   * True quando la scansione della sorgente è conclusa: solo allora la serie è tutta qui.
   * Finché è false l'MPR resta bloccato e `isVolumetric` è forzato a false: su una serie
   * parziale il numero di slice e la regolarità del passo non sono giudicabili.
   */
  complete: boolean
}

export interface StudyInfo {
  studyInstanceUID: string
  studyDate?: string
  studyDescription: string
  accessionNumber?: string
  patientName: string
  /**
   * Il nome com'è scritto nel file (`ROSSI^MARIO`), quando c'è. `patientName` resta quello
   * leggibile, che usano i confronti fra pazienti; il grezzo va solo nel tooltip della card, mai nel registro.
   */
  patientNameRaw?: string
  patientId: string
  patientBirthDate?: string
  patientSex?: string
  /**
   * True quando lo studio non nasce da uno StudyInstanceUID ma da una chiave sintetica
   * (paziente + data + cartella): i suoi record ne erano privi. Serve a non spacciare per
   * dichiarato dal disco un raggruppamento che abbiamo dedotto noi.
   */
  uidMissing?: true
  /**
   * True quando Lastra non sa dire con certezza a quale studio appartenga ogni immagine: lo
   * studio non ha StudyInstanceUID, oppure una sua istanza è finita nella serie di un altro studio,
   * o una sua serie contiene istanze dichiarate sotto un altro studio. Marca **entrambi** gli studi
   * e non torna falso: la crocetta di quello studio è spenta
   * e resta «Chiudi».
   */
  ambiguo?: true
  series: SeriesInfo[]
  /**
   * Referti PDF incapsulati dello studio, ordinati per data del contenuto. Sempre presente, anche
   * vuoto: la sidebar non deve distinguere `undefined`.
   */
  documenti: DocumentInfo[]
}

export type LayoutKind = '1x1' | '1x2' | '2x2' | 'mpr'
