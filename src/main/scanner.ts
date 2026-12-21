import { promises as fs } from 'node:fs'
import path from 'node:path'
import { estensionePerRegistro, extensionOf, isNeverDicom, isNotDicomOnMedia, looksLikeDicomName } from './file-names'
import { describeIndex, parseDicomdir } from './dicomdir'
import { isInside } from './path-guard'
import {
  BoundedAsyncQueue,
  chiavePercorso,
  confrontoInsensibile,
  findDicomdir,
  isMediaFailure,
  PATH_QUEUE_CAPACITY,
  POSSIBILI_DICOM_DA_SONDARE,
  RecordBatcher,
  ScanCancelledError,
  withIoRetry
} from './scan-support'
import { annotaProfondita, percorsoMascherato, type ProfonditaDisco } from '../shared/percorso-registro'
import {
  hasEssentials,
  isNonImageSopClass,
  MIN_FILE_BYTES,
  parseHeader,
  PDF_SOP_CLASS,
  PROBE_STEPS,
  type FileTiming,
  type HeaderResult
} from './scan-probe'
import {
  bump,
  keepSlowest as keepSlowestIn,
  newScanStats,
  type CampioneIllegibile,
  type FileDiag,
  type ScanStats
} from './scan-stats'

// Il file è stato diviso in quattro — `scan-probe.ts` (header e sonde),
// `scan-support.ts` (I/O, coda, batcher), `scan-stats.ts` (contatori) — e qui restano
// `scanDirectory` con le sue chiusure e i contratti. Tutto ciò che era esportato da qui resta
// riesportato: `scripts/test-scan.ts` e `main/index.ts` importano ancora da `./scanner`.
export { DEFAULT_FIRST_PROBE_BYTES } from './scan-probe'
export { withIoRetry } from './scan-support'
export type { DicomdirOutcome, FileDiag, ScanStats } from './scan-stats'

// `RawInstance` viaggia sull'IPC fino al renderer: prima era ridichiarata identica qui e in
// `renderer/src/types.ts`, e poteva divergere fra le due copie senza che nessun errore di
// compilazione lo segnalasse. Una sola definizione in `shared/ipc.ts`; riesportata da qui
// perché `scripts/test-scan.ts` e altri moduli del main la importano da `./scanner`.
export type { RawInstance, RawDocument } from '../shared/ipc'
import type { RawDocument, RawInstance } from '../shared/ipc'

export interface ScanProgress {
  scanned: number
  total: number | null
  found: number
  /** File e cartelle persi per errori di I/O persistenti (supporto ottico graffiato o lento) */
  unreadable: number
  done: boolean
}

/** I contatori nudi, senza `done`: quelli che accompagnano un lotto. */
export interface ScanCounters {
  scanned: number
  total: number | null
  found: number
  unreadable: number
}

export interface ScanOptions {
  onProgress: (p: ScanProgress) => void
  /**
   * I contatori viaggiano **insieme** al lotto perché avanzamento e istanze arrivano al
   * renderer su due canali diversi, e fra canali diversi l'ordine di consegna non è garantito:
   * con i soli eventi di avanzamento (uno ogni 50 file) la barra è arrivata a dichiarare
   * "600 file letti, 624 immagini", cioè più immagini che file.
   *
   * `documenti` (terzo argomento) c'è solo se il lotto porta referti PDF incapsulati: non
   * sono istanze e non entrano in `found`, ma escono con lo stesso flush e sullo stesso canale.
   */
  onBatch: (records: RawInstance[], progress: ScanCounters, documenti?: RawDocument[]) => void
  isCancelled: () => boolean
  /**
   * Riga per il registro diagnostico. Con il DICOMDIR nella radice è consegnata mentre il file viene
   * letto; nella scansione completa a fine cammino, col percorso mascherato fino alla cartella del disco,
   * che si conosce solo allora.
   */
  onFileDiag?: (d: FileDiag) => void
  /** La cartella del disco, appena si conosce: subito col DICOMDIR nella radice, a fine scansione senza. */
  onCartellaDisco?: (profonditaDisco: ProfonditaDisco | undefined) => void
}

/** Esito della scansione: le istanze sono già uscite a lotti e qui restano solo i contatori. */
export interface ScanResult {
  scanned: number
  found: number
  unreadableFiles: number
  unreadableDirs: number
  /** Referti PDF incapsulati consegnati all'indice: non sono immagini e non entrano in `found`. */
  documenti: number
  /**
   * Referti elencati dal DICOMDIR e assenti sul disco. Contatore a parte, **fuori** da
   * `unreadableFiles`: non è una perdita di immagini, e con i file illeggibili faceva marcare
   * `sourceLossy` ogni serie del disco (avviso MPR «incompleta» su un disco con tutte le immagini).
   * Si dichiara lo stesso, come nota informativa.
   */
  documentiMancanti: number
  cancelled: boolean
  /** True se l'indice viene dal DICOMDIR invece che dall'apertura di ogni file. */
  usedDicomdir: boolean
  /**
   * True se il disco ha smesso di rispondere dopo che il percorso rapido lo aveva letto: vedi
   * `verifica`. Le istanze già consegnate restano; i "mancanti" non si contano.
   */
  mediaLost: boolean
  /**
   * File non elencati dal DICOMDIR che potevano essere DICOM e che la verifica non ha aperto
   * perché oltre `POSSIBILI_DICOM_DA_SONDARE`:
   * la verifica è parziale e va detto. Zero se è stata completa o se non c'era un DICOMDIR.
   */
  uncheckedFiles: number
  /** Cartelle di primo livello di quei file, dalla più affollata; `(radice)` per la radice. */
  uncheckedFolders: string[]
  /**
   * Componenti fra la radice aperta e la cartella del disco: 0 con il DICOMDIR nella
   * radice, altrimenti per ogni ramo la profondità della cartella più alta che contiene immagini o referti;
   * `undefined` se non ne contiene. Serve al registro: quei componenti li ha scelti l'utente o il PC,
   * e possono essere il nome del paziente (`percorsoMascherato` di `shared/percorso-registro.ts`).
   */
  profonditaDisco?: ProfonditaDisco
  /** Contatori diagnostici: restano nel main (il registro), non viaggiano verso il renderer. */
  stats: ScanStats
}

// Quattro e non sedici. Una prova sui CD reali ha misurato lo stesso tempo totale
// — 311,7 s contro 318,2 s, il 2% — e la mediana della **singola** lettura scesa da 4047 ms a
// 900 ms. Non serve alla scansione, serve a chi apre un'immagine mentre la scansione è in
// corso: con sedici worker la sua richiesta si accodava dietro quindici ricerche della testina.
// Nota onesta: la prova a freddo replicata a 1, 2, 4, 8 e 16 worker non è stata fatta; quattro è
// una scelta prudenziale sostenuta da una misura, non un ottimo dimostrato.
const CONCURRENCY = 4
/** Worker di serie, esportati perché il registro dichiari il valore effettivo dello scanner. */
export const DEFAULT_CONCURRENCY = CONCURRENCY
// Una serie fino a dodici immagini si legge per intero invece che a campione: su un disco dove le
// immagini di una serie sono contigue costa quanto leggerne una (il tempo è il cammino della
// testina, non i byte), e porta a casa la calibrazione delle CR/DX a una o due immagini e i criteri
// veri per escludere localizer e scout dall'MPR. Era 8: i localizer a tre piani da 9-12 immagini
// dei CD reali — 10 sul disco Siemens, senza marcatore LOCALIZER in ImageType — uscivano con la
// stima "MPR?" dal solo campione e venivano rifiutati solo all'ingresso, dopo la lettura: una
// promessa falsa. A dodici il giudizio è quello vero fin dalla sidebar, per un paio di aperture in
// più a serie.
const SMALL_SERIES_FULL_READ = 12

/** Scansiona ricorsivamente una cartella e consegna le istanze mentre vengono trovate. */
export async function scanDirectory(root: string, opts: ScanOptions): Promise<ScanResult> {
  let scanned = 0
  let found = 0
  let unreadableFiles = 0
  let unreadableDirs = 0
  let documentiMancanti = 0
  let mediaLost = false
  let uncheckedFiles = 0
  let uncheckedFolders: string[] = []
  let total: number | null = null

  const stats = newScanStats(PROBE_STEPS[0], CONCURRENCY)
  const relTo = (full: string): string => path.relative(root, full) || path.basename(full)
  const keepSlowest = (d: FileDiag): void => keepSlowestIn(stats, d)

  // I percorsi del registro si mascherano fino alla cartella del disco. Con il
  // DICOMDIR nella radice la si conosce subito (0); nella scansione completa solo a cammino finito,
  // quindi le righe per file si trattengono e si consegnano mascherate alla fine.
  let profonditaDisco: ProfonditaDisco | undefined
  const rami = new Map<string, number>()
  let profonditaNota = false
  const righeInSospeso: FileDiag[] = []
  const annotaCartellaDisco = (full: string): void => {
    if (profonditaNota) return
    annotaProfondita(rami, relTo(full))
    profonditaDisco = rami
  }
  const consegnaRiga = (d: FileDiag): void => {
    if (!opts.onFileDiag) return
    if (profonditaNota) opts.onFileDiag({ ...d, relPath: percorsoMascherato(d.relPath, profonditaDisco) })
    else righeInSospeso.push(d)
  }

  const counters = (): ScanCounters => ({
    scanned,
    total,
    found,
    unreadable: unreadableFiles + unreadableDirs
  })
  const batcher = new RecordBatcher(opts.onBatch, opts.isCancelled, counters)

  const emitProgress = (done: boolean): void => {
    opts.onProgress({ ...counters(), done })
  }

  /** Consegna un record all'indice del renderer. Unico punto in cui `found` cresce. */
  const consegna = (rec: RawInstance): void => {
    found++
    annotaCartellaDisco(rec.filePath)
    batcher.add(rec)
  }

  /** Consegna un referto PDF: stesso lotto, stesso canale, ma non è un'immagine e `found` non cresce. */
  const consegnaDocumento = (doc: RawDocument): void => {
    stats.documenti++
    annotaCartellaDisco(doc.filePath)
    batcher.addDocument(doc)
  }

  // ── Cammino delle cartelle ────────────────────────────────────────────────────────────────
  /** Esito di un cammino: i candidati incontrati e le cartelle che non si sono lasciate leggere. */
  interface EsitoCammino {
    candidati: number
    /** Tutte le cartelle fallite, di qualunque causa (permessi e assenza compresi). */
    cartelleFallite: number
    /**
     * Cartelle fallite per un guasto del supporto: sono perdite, decide il chiamante se contarle.
     * Si ricordano una per una per sapere se stavano sopra i file elencati (è il criterio del disco
     * perso, vedi `verifica`).
     */
    elencoPerse: string[]
    /** La radice stessa non si è lasciata leggere, per qualunque motivo. */
    radiceFallita: boolean
  }

  /**
   * Percorre l'albero **senza aprire alcun file** e consegna i percorsi candidati. Lo usano sia
   * la scansione completa (che li mette in coda ai worker) sia la verifica del percorso rapido
   * (che confronta l'elenco con quello del DICOMDIR): un solo posto in cui è scritto che cosa
   * conta come candidato, così le due vie non possono divergere su quali file esistono.
   *
   * Le cartelle perse non finiscono più qui dentro in `unreadableDirs`: le somma il chiamante. La
   * verifica deve poter decidere che non sono perdite ma il disco che ha smesso di rispondere.
   * Visitate e fallite si contano invece in ogni cammino: un tempo la verifica non le contava, e il
   * registro del disco perso diceva "0 cartelle visitate" per un cammino che la radice l'aveva
   * tentata.
   */
  async function walk(onFile: (filePath: string) => Promise<boolean> | boolean): Promise<EsitoCammino> {
    const esito: EsitoCammino = {
      candidati: 0,
      cartelleFallite: 0,
      elencoPerse: [],
      radiceFallita: false
    }
    const stack = [root]
    while (stack.length > 0 && !opts.isCancelled()) {
      const dir = stack.pop() as string
      stats.dirsVisited++
      let entries
      try {
        entries = await withIoRetry(
          () => fs.readdir(dir, { withFileTypes: true }),
          opts.isCancelled,
          (code) => bump(stats.retriesByCode, `readdir:${code}`)
        )
      } catch (err) {
        if (err instanceof ScanCancelledError) throw err
        esito.cartelleFallite++
        if (dir === root) esito.radiceFallita = true
        // Una cartella illeggibile su un CD equivale a una serie intera persa: va segnalata.
        if (isMediaFailure(err, dir)) {
          esito.elencoPerse.push(dir)
        } else stats.dirsIgnored++
        continue
      }
      for (const entry of entries) {
        if (opts.isCancelled()) return esito
        if (entry.name.startsWith('.')) continue
        const full = path.join(dir, entry.name)
        // Lo stack conserva volutamente il DFS/LIFO precedente: cambiare ordine su un CD
        // cambia anche gli spostamenti della testina e quale serie appare per prima.
        if (entry.isDirectory()) stack.push(full)
        else if (entry.isFile()) {
          stats.filesSeen++
          // Il DICOMDIR non è un'immagine: è l'indice, e chi doveva leggerlo l'ha già fatto.
          if (entry.name.toUpperCase() === 'DICOMDIR') continue
          // Il filtro per nome evita di aprire, uno alla volta e a colpi di ricerca della
          // testina, gli eseguibili e i documenti del viewer di corredo dei CD di reparto.
          if (isNeverDicom(entry.name)) {
            stats.filesSkippedByName++
            bump(stats.skippedExtensions, extensionOf(entry.name))
            continue
          }
          esito.candidati++
          if (!(await onFile(full))) return esito
        }
      }
    }
    return esito
  }

  // ── Lettura di un singolo file ────────────────────────────────────────────────────────────
  /** Ciò che `processFile` riporta ai chiamanti: l'immagine, o il referto, o niente di entrambi. */
  interface EsitoFile {
    rec: RawInstance | null
    /** Un Encapsulated PDF: non è un'immagine, lo consegna il chiamante che sa farne uso. */
    doc?: RawDocument
    cancelled: boolean
    diag?: Omit<CampioneIllegibile, 'relPath'>
  }

  /**
   * Apre un file, ne legge l'header a sonde crescenti e ne aggiorna contatori e diagnostica.
   * **Non** consegna il record: lo restituisce. La scansione completa lo passa subito
   * all'indice; il percorso DICOMDIR lo usa invece per completare i record che ha già in mano
   * (un solo file per serie porta descrizione e geometria a tutta la serie).
   */
  async function processFile(filePath: string): Promise<EsitoFile> {
    let esito: HeaderResult = { rec: null, corrupt: false }
    const timing: FileTiming = {
      openMs: 0,
      readMs: 0,
      parseMs: 0,
      bytesRead: 0,
      probes: 0,
      part10: false
    }
    const t0 = Date.now()
    let size = 0
    let retries = 0
    let failed = false
    let codice: string | undefined
    let tooSmall = false
    try {
      esito = await withIoRetry(
        async () => {
          const stat = await fs.stat(filePath)
          size = stat.size
          if (stat.size < MIN_FILE_BYTES) {
            tooSmall = true
            return { rec: null, corrupt: false }
          }
          tooSmall = false
          return parseHeader(filePath, stat.size, opts.isCancelled, PROBE_STEPS, timing)
        },
        opts.isCancelled,
        (code) => {
          retries++
          bump(stats.retriesByCode, code)
        }
      )
    } catch (err) {
      if (err instanceof ScanCancelledError) return { rec: null, cancelled: true }
      codice = (err as NodeJS.ErrnoException).code
      // Errore di I/O persistente: il file c'è ma non si riesce a leggerlo. Non è un file
      // "non DICOM" da ignorare in silenzio — potrebbe essere un'immagine dello studio.
      if (isMediaFailure(err, filePath)) unreadableFiles++
      failed = true
    }
    if (opts.isCancelled()) return { rec: null, cancelled: true }

    const isDicom = !!esito.rec && hasEssentials(esito.rec)
    // Un referto PDF è un file che serviva, non un'apertura inutile.
    const isDocumento = esito.doc !== undefined
    const outcome: FileDiag['outcome'] = failed
      ? 'errore'
      : tooSmall
        ? 'troppo-piccolo'
        : isDicom
          ? 'dicom'
          : isDocumento
            ? 'documento'
            : esito.corrupt
              ? 'corrotto'
              : 'non-dicom'
    const totalMs = Date.now() - t0
    stats.bytesRead += timing.bytesRead
    stats.openMsTotal += timing.openMs
    stats.readMsTotal += timing.readMs
    stats.parseMsTotal += timing.parseMs
    if (timing.probes > 0) {
      stats.filesOpened++
      stats.fileDurations.push(totalMs)
      // La risalita di sonda è l'ipotesi "header lungo": va contata, perché su un CD ogni
      // gradino in più è una seconda lettura dello stesso file.
      if (timing.probes >= 2) stats.probeEscalations2++
      if (timing.probes >= 3) stats.probeEscalations3++
    }
    if (!isDicom && !isDocumento) {
      stats.bytesReadNonDicom += timing.bytesRead
      if (timing.probes > 0) bump(stats.nonDicomExtensions, estensionePerRegistro(path.basename(filePath)))
    }
    const d: FileDiag = {
      relPath: relTo(filePath),
      size,
      bytesRead: timing.bytesRead,
      probes: timing.probes,
      part10: timing.part10,
      outcome,
      totalMs,
      openMs: timing.openMs,
      readMs: timing.readMs,
      parseMs: timing.parseMs,
      retries
    }
    if (opts.onFileDiag) {
      keepSlowest(d)
      consegnaRiga(d)
    } else if (timing.probes > 0) {
      // Senza chi ascolta le righe, fra i più lenti restano solo i file aperti, con tre esiti.
      keepSlowest({ ...d, outcome: isDicom ? 'dicom' : isDocumento ? 'documento' : 'non-dicom' })
    }

    scanned++
    // Un file che si dichiara DICOM e non si lascia leggere è una possibile immagine persa:
    // va contata fra gli illeggibili, o l'indice risulta incompleto senza dirlo.
    if (esito.corrupt) unreadableFiles++
    return {
      rec: isDicom ? esito.rec : null,
      doc: esito.doc,
      cancelled: false,
      // Quello che il registro dice di un campione fallito del percorso DICOMDIR: stesso esito
      // della riga del CSV, più la SOP Class che il meta-gruppo ha dichiarato.
      diag: {
        esito: outcome,
        bytesRead: timing.bytesRead,
        sopClass: timing.sopClass,
        codice
      }
    }
  }

  // ── Scansione completa (rete di sicurezza, e unica via senza DICOMDIR) ────────────────────
  async function fullWalk(): Promise<void> {
    const queue = new BoundedAsyncQueue<string>(PATH_QUEUE_CAPACITY)

    async function producer(): Promise<void> {
      try {
        const cammino = await walk((full) => queue.push(full, opts.isCancelled))
        unreadableDirs += cammino.elencoPerse.length
        if (!opts.isCancelled()) {
          total = cammino.candidati
          // Il denominatore diventa noto qui, senza aspettare il prossimo multiplo di 50 file.
          emitProgress(false)
        }
      } catch (err) {
        if (!(err instanceof ScanCancelledError)) throw err
      } finally {
        queue.close()
      }
    }

    async function worker(): Promise<void> {
      while (!opts.isCancelled()) {
        const filePath = await queue.take()
        if (filePath === undefined || opts.isCancelled()) return
        const { rec, doc, cancelled } = await processFile(filePath)
        if (cancelled) return
        if (rec) consegna(rec)
        else if (doc) consegnaDocumento(doc)
        if (scanned % 50 === 0) emitProgress(false)
      }
    }

    await Promise.all([producer(), ...Array.from({ length: CONCURRENCY }, () => worker())])
  }

  // ── Percorso rapido: il DICOMDIR ──────────────────────────────────────────────────────────
  /**
   * Indicizza il disco leggendo il **solo** DICOMDIR più un header per serie, invece di aprire
   * ogni file. Restituisce true se ha prodotto un indice utilizzabile: in quel caso la
   * scansione completa non parte. Ogni via d'uscita è un ritorno a false, cioè alla scansione
   * di sempre: il DICOMDIR è un vantaggio, mai una condizione.
   */
  async function dicomdirScan(): Promise<boolean> {
    const dicomdirFile = await findDicomdir(root, opts.isCancelled)
    if (dicomdirFile === null) return false
    // Il DICOMDIR si cerca solo nella radice: la radice è la cartella del disco.
    profonditaDisco = 0
    profonditaNota = true
    opts.onCartellaDisco?.(0)
    stats.dicomdirRelPath = relTo(dicomdirFile)

    let buffer: Buffer
    try {
      buffer = await withIoRetry(
        () => fs.readFile(dicomdirFile),
        opts.isCancelled,
        (code) => bump(stats.retriesByCode, `dicomdir:${code}`)
      )
    } catch (err) {
      if (err instanceof ScanCancelledError) throw err
      stats.dicomdir = { esito: 'illeggibile' }
      return false
    }
    stats.dicomdirBytes = buffer.length

    const index = parseDicomdir(buffer)
    if (index === null) {
      stats.dicomdir = { esito: 'non-interpretabile' }
      return false
    }

    // I percorsi del DICOMDIR passano dal contenimento come qualunque altro file: un DICOMDIR
    // malformato — o malevolo — non deve poter indicare `..\..\Windows`.
    const dicomdirDir = path.dirname(dicomdirFile)
    const serie: SerieRapida[] = []
    /**
     * Referti PDF elencati dal DICOMDIR: il record `ENCAP DOC` porta già titolo, MIME e data,
     * e **nessun file si apre** per consegnarli. Si consegnano dopo il controllo "nessuna
     * immagine": se il percorso rapido si abbandona, la scansione completa li ritrova da sé.
     */
    const documentiElencati: RawDocument[] = []
    let fuoriRadice = 0
    let nonImmagine = 0
    let senzaPercorso = index.filesWithoutId
    /**
     * Referti, presentation state e PDF incapsulati elencati dal DICOMDIR. Non sono immagini e non
     * entrano nell'indice, ma **sono elencati**: la verifica li deve riconoscere come tali. Prima
     * venivano scartati qui e poi ritrovati sul disco come "in eccesso", cioè riaperti uno per uno,
     * come i cinque referti SR di un disco reale.
     */
    const elencatiNonImmagine = new Set<string>()

    for (const patient of index.patients) {
      for (const study of patient.studies) {
        for (const src of study.series) {
          const records: RawInstance[] = []
          // I campi che un'immagine e un referto della stessa serie hanno in comune, nell'ordine
          // di sempre: lo studio e la serie, poi il paziente.
          const daStudio = {
            studyInstanceUID: study.studyInstanceUID,
            seriesInstanceUID: src.seriesInstanceUID,
            studyDate: study.studyDate,
            studyDescription: study.studyDescription,
            accessionNumber: study.accessionNumber
          }
          const daPaziente = {
            patientName: patient.patientName,
            patientId: patient.patientId,
            patientBirthDate: patient.patientBirthDate,
            patientSex: patient.patientSex
          }
          for (const file of src.files) {
            // I referti strutturati e gli altri record non-immagine il DICOMDIR li dichiara,
            // ma non sono immagini: vanno riconosciuti per scartarli, non aperti per scoprirlo.
            const full = path.resolve(path.join(dicomdirDir, ...file.fileIdComponents))
            // Si scarta per tipo di record **e** per SOP Class: un masterizzatore può
            // dichiarare `IMAGE` un Raw Data o un PDF, e il solo (0004,1510) li ferma senza aprirli.
            // Il referto si riconosce per classe, con qualunque tipo di record.
            if (file.recordType !== 'IMAGE' || isNonImageSopClass(file.sopClassUID)) {
              if (isInside(root, full)) {
                elencatiNonImmagine.add(full)
                if (file.sopClassUID === PDF_SOP_CLASS) {
                  documentiElencati.push({
                    filePath: full,
                    fromHeader: false,
                    sopClassUID: PDF_SOP_CLASS,
                    sopInstanceUID: file.sopInstanceUID,
                    ...daStudio,
                    ...daPaziente,
                    documentTitle: file.documentTitle,
                    contentDate: file.contentDate,
                    mimeType: file.mimeType
                  })
                  continue
                }
              }
              nonImmagine++
              continue
            }
            if (!isInside(root, full)) {
              fuoriRadice++
              continue
            }
            records.push({
              filePath: full,
              // Il DICOMDIR non contiene un solo tag di geometria: dichiararlo è ciò che
              // impedisce al nostro provider di spegnere quello del loader, che la geometria la legge dal
              // file (i metadati si chiedono ai provider in ordine e vince il primo che risponde).
              fromHeader: false,
              sopClassUID: file.sopClassUID,
              sopInstanceUID: file.sopInstanceUID,
              instanceNumber: file.instanceNumber,
              ...daStudio,
              seriesNumber: src.seriesNumber,
              modality: src.modality,
              ...daPaziente
            })
          }
          if (records.length > 0) serie.push({ records, letti: new Map() })
        }
      }
    }

    if (serie.length === 0) {
      stats.dicomdir = { esito: 'nessuna-immagine' }
      return false
    }

    // Il denominatore della barra è il numero di file che si ha intenzione di **aprire**: sui
    // due CD reali di prova sono 24 e 15 campioni più le serie corte, non 4249 file.
    const daLeggere = serie.reduce((n, s) => n + quantiLeggerne(s.records.length), 0)
    total = daLeggere
    emitProgress(false)

    let campioniFalliti = 0
    const campioniIllegibili: CampioneIllegibile[] = []
    let uidDiscordanti = 0
    for (const s of serie) {
      if (opts.isCancelled()) return true
      // Un header per serie recupera SeriesDescription e la geometria di riferimento, che
      // il DICOMDIR non ha. Le serie fino a dodici immagini si leggono invece **per intero**:
      // costano quanto leggerne una (sono contigue sul disco) e risolvono in un colpo i casi
      // fastidiosi — CR/DX a una o due immagini, dove la calibrazione dipende da
      // ImagerPixelSpacing e non si può indovinare; localizer e scout, che vanno esclusi
      // dall'MPR con i criteri veri.
      let quanti = quantiLeggerne(s.records.length)
      const senzaPixel = new Set<string>()
      for (let i = 0; i < quanti && i < s.records.length; i++) {
        if (opts.isCancelled()) return true
        const { rec, cancelled, diag } = await processFile(s.records[i].filePath)
        if (cancelled) return true
        if (rec) {
          // L'UID che il DICOMDIR dichiara viaggia accanto a quello dell'header: il main decide
          // da qui se l'indice è una fonte affidabile per gli UID attesi da `dicomfs://`.
          const dalDicomdir = s.records[i].sopInstanceUID
          if (dalDicomdir !== undefined) {
            rec.sopInstanceUIDDicomdir = dalDicomdir
            if (rec.sopInstanceUID !== dalDicomdir) uidDiscordanti++
          }
          s.letti.set(s.records[i].filePath, rec)
          // Il DICOMDIR non dichiara NumberOfFrames, e un multiframe genera un'istanza
          // per frame. Se il campione ne ha più di uno, **quella serie** va indicizzata come
          // sempre, file per file: il caso è raro sui CD di TC e RM ma normale in ecografia e
          // angiografia, e sbagliarlo significa mostrare un frame su cento senza accorgersene.
          if (i === 0 && (rec.numberOfFrames ?? 1) > 1 && quanti < s.records.length) {
            quanti = s.records.length
            total = (total ?? 0) + (s.records.length - quantiLeggerne(s.records.length))
          }
        } else {
          // Il file è di una classe senza pixel, che il DICOMDIR non ha dichiarato: il
          // record del solo indice non si consegna, o diventerebbe una «Serie 0». Conteggio e riga
          // del registro restano.
          if (isNonImageSopClass(diag?.sopClass)) senzaPixel.add(s.records[i].filePath)
          campioniFalliti++
          // Nel registro: quale campione, perché, che SOP Class, quanti
          // byte. Un campione fallito dà all'indice un record del solo DICOMDIR, e sui dischi
          // `EXPRESS` è la serie «0» che nessuno sapeva spiegare.
          if (diag) campioniIllegibili.push({ relPath: relTo(s.records[i].filePath), ...diag })
        }
        if (scanned % 10 === 0) emitProgress(false)
      }

      // La descrizione è l'unico campo di serie che il DICOMDIR non ha: si propaga dal
      // campione a tutta la serie. La **geometria no**: quella è per immagine o non è.
      const campione = s.letti.get(s.records[0].filePath) ?? [...s.letti.values()][0]
      const descrizione = campione?.seriesDescription
      for (const rec of s.records) {
        const letto = s.letti.get(rec.filePath)
        if (letto) {
          consegna(letto)
          continue
        }
        if (senzaPixel.has(rec.filePath)) continue
        if (descrizione !== undefined) rec.seriesDescription = descrizione
        consegna(rec)
      }
    }

    // I referti elencati escono prima della verifica, che su un disco lento può durare secondi.
    for (const doc of documentiElencati) consegnaDocumento(doc)

    stats.dicomdir = {
      esito: 'usato',
      descrizione: describeIndex(index),
      serie: serie.length,
      fileReferenziati: serie.reduce((n, s) => n + s.records.length, 0),
      fileAperti: stats.filesOpened,
      nonImmagine,
      fuoriRadice,
      senzaPercorso,
      campioniFalliti,
      campioniIllegibili,
      uidDiscordanti
    }

    // Verifica del DICOMDIR, rete di sicurezza. Il DICOMDIR era esatto su entrambi i CD reali provati (0 file
    // mancanti e 0 in eccesso su 5090 confrontati riga per riga), il che è incoraggiante e non
    // è una prova: sono due dischi. Quindi si cammina l'albero **senza aprire alcun file** e si
    // confronta. Da dichiarare senza addolcire: la verifica dice che il DICOMDIR **elenca** i
    // file che ci sono, non che quei file siano leggibili — un settore rovinato si scopre solo
    // aprendo, cioè quando l'immagine serve.
    await verifica(serie, elencatiNonImmagine, new Set(documentiElencati.map((d) => chiavePercorso(d.filePath))))
    return true
  }

  /** Quante immagini di una serie leggere davvero: una di campione, o tutta se è corta. */
  function quantiLeggerne(quante: number): number {
    return quante <= SMALL_SERIES_FULL_READ ? quante : 1
  }

  interface SerieRapida {
    records: RawInstance[]
    /** Record rifatti dall'header vero, per percorso: sostituiscono quelli del DICOMDIR. */
    letti: Map<string, RawInstance>
  }

  /**
   * Cartella di primo livello di un file, relativa alla radice del disco, come chiave di
   * confronto: `''` per i file che stanno nella radice stessa. È l'unità con cui la verifica decide
   * dove un DICOM del disco può stare: `DICOM\…`, `IMAGES\…`, `S0001\…`, non `IHE_PDI` né `jre`.
   */
  function primoLivello(full: string): string {
    const parti = path.relative(root, full).split(path.sep)
    const cartella = parti.length > 1 ? parti[0] : ''
    return confrontoInsensibile ? cartella.toLowerCase() : cartella
  }

  /**
   * Confronto fra i file che il DICOMDIR elenca e quelli che ci sono davvero. Quelli elencati e
   * assenti si contano fra gli illeggibili, perché l'indice ha promesso immagini che non può
   * consegnare e chi guarda deve saperlo (invariante: nessuna immagine può sparire in silenzio).
   * Quelli presenti e non elencati si dividono in tre gruppi, perché aprirli tutti era il costo
   * dominante del percorso rapido su CD reali (fino a 261 s sulle miniature JPEG di
   * `IHE_PDI`, 104 s nella `jre` di un viewer di corredo):
   *
   * - **certamente non DICOM**: tutto il sottoalbero `IHE_PDI` (il profilo IHE ci mette per
   *   definizione solo contenuti web) e le estensioni di `isNotDicomOnMedia`. Mai aperti; si
   *   contano in `verificaEsclusi`, e non sono né illeggibili né mancanti;
   * - **dove un DICOM di questo disco sta**: cartella di primo livello con almeno un file elencato
   *   e nome senza estensione, con estensione DICOM o a forma di UID, come PS3.12 vuole per i
   *   supporti. Si sondano sempre;
   * - **possibili DICOM**, cioè il resto: senza estensione o con un'estensione ambigua (dat,
   *   bin, raw…) fuori da quelle cartelle, o con un'estensione ambigua dentro. Escluderli tutti,
   *   come si faceva prima, voleva dire che un'immagine vera in `OTHER/IM2`, nella radice o in
   *   `DICOM/IM2.dat` spariva senza un avviso. Ora si sondano se sono al massimo
   *   `POSSIBILI_DICOM_DA_SONDARE`; oltre, restano chiusi ma la verifica si **dichiara parziale**
   *   (`uncheckedFiles`, `uncheckedFolders`) in barra di stato e nel registro. Le serie non
   *   diventano `sourceLossy`: non si è perso nulla di elencato, si è rinunciato a cercare altrove,
   *   e lo si dice.
   *
   * La scansione completa non usa niente di tutto questo: senza un indice apre tutto come sempre.
   *
   * Disco che smette di rispondere. Su un CD reale il lettore ha letto il DICOMDIR
   * e quattro campioni, poi ogni apertura è fallita in 0 ms, radice compresa, e la barra di stato
   * ha dichiarato "2429 elementi illeggibili" con 17 serie in sidebar che non si potevano aprire.
   * Criterio: nessun file elencato ritrovato **e** la radice
   * illeggibile, o una cartella che sta sopra i file elencati fallita con un codice di guasto del
   * supporto — non per permessi né per assenza. Con il criterio precedente bastava una cartella fallita
   * qualunque, e un `EACCES` sulla `jre` accanto a un DICOMDIR con percorsi sbagliati diventava
   * un disco perso con zero mancanti. In quel caso si segnala l'evento (`mediaLost`), le istanze
   * già consegnate restano, e né i mancanti né le cartelle fallite si contano: sono lo stesso
   * evento.
   */
  async function verifica(
    serie: SerieRapida[],
    elencatiNonImmagine: Set<string>,
    /** Chiavi dei referti PDF elencati: uno assente si dichiara, ma non è una perdita di immagini. */
    documentiElencati: Set<string>
  ): Promise<void> {
    const referenziati = new Set<string>()
    const nonImmagine = new Set<string>()
    const cartelleElencate = new Set<string>()
    /** Le cartelle da cui passa almeno un file elencato: il loro guasto è la perdita del disco. */
    const antenate = new Set<string>()
    const annotaAntenate = (full: string): void => {
      for (let dir = path.dirname(full); isInside(root, dir); dir = path.dirname(dir)) {
        const chiave = chiavePercorso(dir)
        if (antenate.has(chiave)) break
        antenate.add(chiave)
        if (path.dirname(dir) === dir) break
      }
    }
    for (const s of serie) {
      for (const rec of s.records) {
        referenziati.add(chiavePercorso(rec.filePath))
        cartelleElencate.add(primoLivello(rec.filePath))
        annotaAntenate(rec.filePath)
      }
    }
    // Anche un referto elencato dice dove stanno i file del disco.
    for (const full of elencatiNonImmagine) {
      nonImmagine.add(chiavePercorso(full))
      cartelleElencate.add(primoLivello(full))
    }

    const inEccesso: string[] = []
    const possibili: string[] = []
    let suDisco = 0
    let ritrovati = 0
    let documentiRitrovati = 0
    let esclusi = 0
    const esclusiPerCartella: Record<string, number> = {}
    const cartellaDi = (parti: string[]): string => (parti.length > 1 ? parti[0] : '(radice)')
    let cammino: EsitoCammino
    try {
      cammino = await walk((full) => {
        suDisco++
        const chiave = chiavePercorso(full)
        if (referenziati.has(chiave)) {
          ritrovati++
          return true
        }
        if (nonImmagine.has(chiave)) {
          if (documentiElencati.has(chiave)) documentiRitrovati++
          return true
        }
        const parti = path.relative(root, full).split(path.sep)
        const nome = parti[parti.length - 1]
        if (parti.some((p) => p.toUpperCase() === 'IHE_PDI') || isNotDicomOnMedia(nome)) {
          esclusi++
          bump(esclusiPerCartella, cartellaDi(parti))
        } else if (cartelleElencate.has(primoLivello(full)) && looksLikeDicomName(nome)) {
          inEccesso.push(full)
        } else {
          possibili.push(full)
        }
        return true
      })
    } catch (err) {
      if (!(err instanceof ScanCancelledError)) throw err
      return
    }
    if (opts.isCancelled()) return

    const discoPerso =
      referenziati.size > 0 &&
      ritrovati === 0 &&
      (cammino.radiceFallita || cammino.elencoPerse.some((dir) => antenate.has(chiavePercorso(dir))))
    // Un file elencato che il cammino non ha incontrato non c'è: il DICOMDIR promette
    // un'immagine che nessuno può aprire. Un referto assente si conta a parte: nessuna immagine
    // è andata persa, e le serie non devono risultare incomplete per lui.
    const mancanti = discoPerso ? 0 : referenziati.size - ritrovati
    const documentiAssenti = discoPerso ? 0 : documentiElencati.size - documentiRitrovati
    if (discoPerso) {
      mediaLost = true
    } else {
      unreadableFiles += mancanti
      documentiMancanti += documentiAssenti
      unreadableDirs += cammino.elencoPerse.length
    }

    // Pochi possibili DICOM costano poche aperture: si sondano, dopo quelli sicuri. Molti sono
    // quasi sempre un programma di corredo, e si lasciano chiusi dichiarandolo.
    const nonControllatiPerCartella: Record<string, number> = {}
    if (possibili.length <= POSSIBILI_DICOM_DA_SONDARE) {
      inEccesso.push(...possibili)
    } else {
      uncheckedFiles = possibili.length
      for (const full of possibili) bump(nonControllatiPerCartella, cartellaDi(path.relative(root, full).split(path.sep)))
      uncheckedFolders = Object.entries(nonControllatiPerCartella)
        .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
        .map(([cartella]) => cartella)
    }

    if (inEccesso.length > 0) {
      total = (total ?? 0) + inEccesso.length
      emitProgress(false)
      for (const full of inEccesso) {
        if (opts.isCancelled()) return
        const { rec, doc, cancelled } = await processFile(full)
        if (cancelled) return
        if (rec) consegna(rec)
        else if (doc) consegnaDocumento(doc)
        if (scanned % 10 === 0) emitProgress(false)
      }
    }

    if (stats.dicomdir?.esito === 'usato') {
      stats.dicomdir.verificaFileSuDisco = suDisco
      stats.dicomdir.verificaInEccesso = inEccesso.length
      stats.dicomdir.verificaEsclusi = esclusi
      stats.dicomdir.verificaEsclusiPerCartella = esclusiPerCartella
      stats.dicomdir.verificaPossibili = possibili.length
      stats.dicomdir.verificaNonControllatiPerCartella = nonControllatiPerCartella
      if (discoPerso) stats.dicomdir.verificaCartelleFallite = cammino.cartelleFallite
      else {
        stats.dicomdir.verificaMancanti = mancanti
        stats.dicomdir.verificaDocumentiMancanti = documentiAssenti
      }
    }
  }

  let rapido = false
  try {
    rapido = await dicomdirScan()
  } catch (err) {
    if (!(err instanceof ScanCancelledError)) throw err
  }
  if (!rapido && !opts.isCancelled()) await fullWalk()

  const cancelled = opts.isCancelled()
  profonditaNota = true
  for (const d of righeInSospeso.splice(0)) consegnaRiga(d)
  for (const d of stats.slowest) d.relPath = percorsoMascherato(d.relPath, profonditaDisco)
  opts.onCartellaDisco?.(profonditaDisco)
  batcher.finish(cancelled)
  emitProgress(true)
  return { scanned, found, unreadableFiles, unreadableDirs, documenti: stats.documenti, documentiMancanti, cancelled, stats, usedDicomdir: rapido, mediaLost, uncheckedFiles, uncheckedFolders, profonditaDisco }
}
