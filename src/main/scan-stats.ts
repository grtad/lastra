/**
 * Contatori diagnostici della scansione: i tipi che alimentano il registro (`scan-report.ts`)
 * e le tre operazioni che li aggiornano. Nessuno stato di modulo: `newScanStats()` crea array e
 * mappe **nuovi** a ogni chiamata, e le altre funzioni lavorano sull'oggetto che ricevono.
 * Dipendenze ammesse: nessuna. Nessun effetto all'importazione.
 * (Estratto dalla parte alta di `scanner.ts`.)
 */
/**
 * Un campione del percorso DICOMDIR che non ha prodotto un'immagine (sui dischi con viewer `EXPRESS` e immagini
 * in `IMAGES\01` ogni serie perde un'immagine e il registro non diceva quale né perché). Niente dati del
 * paziente: percorso relativo alla radice, SOP Class del meta-gruppo (0002,0002) se leggibile, byte letti.
 */
export interface CampioneIllegibile {
  relPath: string
  esito: FileDiag['outcome']
  /** Assente se il file non arriva al meta-gruppo (troncato prima, errore di lettura, non Part10). */
  sopClass?: string
  bytesRead: number
  /** Codice dell'errore di I/O, solo per l'esito `errore`. */
  codice?: string
}

/** Esito del tentativo di usare il DICOMDIR: finisce nel registro, mai nella UI. */
export interface DicomdirOutcome {
  esito: 'usato' | 'illeggibile' | 'non-interpretabile' | 'nessuna-immagine'
  /** Conteggi (mai dati del paziente: vedi `describeIndex`) */
  descrizione?: string
  serie?: number
  fileReferenziati?: number
  fileAperti?: number
  nonImmagine?: number
  fuoriRadice?: number
  senzaPercorso?: number
  campioniFalliti?: number
  /** Uno per campione fallito, in ordine di lettura: il registro li elenca (con un tetto). */
  campioniIllegibili?: CampioneIllegibile[]
  /** Header letti il cui (0008,0018) non coincide con lo 0004,1511 del DICOMDIR. */
  uidDiscordanti?: number
  verificaFileSuDisco?: number
  verificaInEccesso?: number
  verificaMancanti?: number
  /** Referti PDF elencati e assenti: a parte da `verificaMancanti`, che conta le sole immagini. */
  verificaDocumentiMancanti?: number
  /**
   * File non elencati che la verifica **non** ha sondato perché stanno dove un DICOM di questo
   * disco non può stare: cartelle di primo livello senza file
   * elencati, `IHE_PDI`, nomi con estensione non DICOM. Né illeggibili né mancanti.
   */
  verificaEsclusi?: number
  /** Gli stessi, per cartella di primo livello: dice nel registro che cosa è stato saltato. */
  verificaEsclusiPerCartella?: Record<string, number>
  /**
   * File non elencati che potevano essere DICOM fuori dai posti dove un DICOM del disco sta: sondati se al
   * massimo `POSSIBILI_DICOM_DA_SONDARE`, altrimenti lasciati chiusi e dichiarati.
   */
  verificaPossibili?: number
  /** Quelli lasciati chiusi, per cartella di primo livello (vuoto se sono stati sondati). */
  verificaNonControllatiPerCartella?: Record<string, number>
  /**
   * Cartelle che il cammino di verifica non è riuscito a leggere quando il disco ha smesso di
   * rispondere: in quel caso il confronto non si fa e `verificaMancanti` resta assente.
   */
  verificaCartelleFallite?: number
}

/** Riga di dettaglio su un singolo file aperto: alimenta il CSV della diagnostica. */
export interface FileDiag {
  /** Percorso relativo alla radice della scansione: nel registro non entrano dati del paziente. */
  relPath: string
  size: number
  bytesRead: number
  probes: number
  part10: boolean
  outcome: 'dicom' | 'non-dicom' | 'corrotto' | 'errore' | 'troppo-piccolo' | 'documento'
  totalMs: number
  openMs: number
  readMs: number
  parseMs: number
  retries: number
}

/**
 * Contatori diagnostici dell'intera scansione. Servono a distinguere le tre ipotesi sul
 * costo di un CD: troppe aperture inutili, sonde che risalgono, oppure supporto lento.
 */
export interface ScanStats {
  dirsVisited: number
  /**
   * Cartelle la cui lettura è fallita per permessi o assenza (EACCES, ENOENT…): non sono
   * perdite e non entrano in `unreadableDirs`. Un tempo il registro stampava qui
   * **tutte** le cartelle fallite accanto a "cartelle visitate", e più sotto le sole perdite di
   * `unreadableDirs`: sul disco che aveva smesso di rispondere uscivano "0 visitate (1
   * illeggibili)" e "cartelle illeggibili 0", due numeri diversi per la stessa cartella.
   */
  dirsIgnored: number
  filesSeen: number
  filesSkippedByName: number
  skippedExtensions: Record<string, number>
  nonDicomExtensions: Record<string, number>
  dicomdirRelPath: string | null
  dicomdirBytes: number
  /** Null se il DICOMDIR non c'è; altrimenti che cosa se ne è fatto. */
  dicomdir: DicomdirOutcome | null
  bytesRead: number
  bytesReadNonDicom: number
  filesOpened: number
  /** Referti PDF incapsulati consegnati all'indice, da qualunque via: non sono immagini. */
  documenti: number
  probeEscalations2: number
  probeEscalations3: number
  retriesByCode: Record<string, number>
  fileDurations: number[]
  openMsTotal: number
  readMsTotal: number
  parseMsTotal: number
  slowest: FileDiag[]
  firstProbeBytes: number
  concurrency: number
}


export function newScanStats(firstProbeBytes: number, concurrency: number): ScanStats {
  return {
    dirsVisited: 0,
    dirsIgnored: 0,
    filesSeen: 0,
    filesSkippedByName: 0,
    skippedExtensions: {},
    nonDicomExtensions: {},
    dicomdirRelPath: null,
    dicomdirBytes: 0,
    dicomdir: null,
    bytesRead: 0,
    bytesReadNonDicom: 0,
    filesOpened: 0,
    documenti: 0,
    probeEscalations2: 0,
    probeEscalations3: 0,
    retriesByCode: {},
    fileDurations: [],
    openMsTotal: 0,
    readMsTotal: 0,
    parseMsTotal: 0,
    slowest: [],
    firstProbeBytes,
    concurrency
  }
}

export function bump(hist: Record<string, number>, key: string): void {
  hist[key] = (hist[key] ?? 0) + 1
}

/** Le venti letture più lente: è lì che si vede se il disco ha punti graffiati. */
export function keepSlowest(stats: ScanStats, d: FileDiag): void {
  if (stats.slowest.length < 20) {
    stats.slowest.push(d)
    stats.slowest.sort((a, b) => b.totalMs - a.totalMs)
    return
  }
  if (d.totalMs > stats.slowest[stats.slowest.length - 1].totalMs) {
    stats.slowest[stats.slowest.length - 1] = d
    stats.slowest.sort((a, b) => b.totalMs - a.totalMs)
  }
}
