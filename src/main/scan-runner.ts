/**
 * Esecuzione di una scansione per conto del renderer: lotti, avanzamento e riepilogo finale sul
 * canale dei lotti, CSV e rapporto nel registro.
 *
 * Proprietario dello stato: `cancelledScans` (le scansioni annullate dal renderer), letto e
 * scritto solo da qui (`cancelScan`, `isScanCancelled`, il `finally` di `runScan`).
 * Dipendenze ammesse: `./scanner`, `./diagnostics`, `./registro-redazione`, `./dicomfs`
 * (registro delle aperture e contatori), `./scan-report`, `../shared/ipc`. Non importa
 * `index.ts`. Nessun effetto all'importazione.
 */
import { DEFAULT_CONCURRENCY, DEFAULT_FIRST_PROBE_BYTES, scanDirectory } from './scanner'
import { radicePerRegistro } from '../shared/percorso-registro'
import { rigaScansioneInterrotta } from './registro-redazione'
import { diagCsv, diagLine, nextScanOrdinal } from './diagnostics'
import { aperture, markScanEnded, markScanStarted, resetServed, servedSnapshot } from './dicomfs'
import { logScanSummary } from './scan-report'
import { IPC } from '../shared/ipc'

/**
 * Solo per i test (`CHIUDI-STUDIO-REVOCA-PARZIALE`): le prossime N scansioni falliscono
 * **dopo** aver consegnato i loro lotti, come un supporto che smette di rispondere a metà: le card
 * arrivano, il riepilogo dice `failed`. La imposta la manopola `scansioniDaFallire`, mai fuori
 * dall'autorun.
 */
export const provaScansione = { daFallire: 0 }

// Scansioni annullate dal renderer (chiusura studio o apertura di un altro disco): i lotti
// già pronti non vanno più consegnati, o gli studi appena chiusi tornerebbero in sidebar.
const cancelledScans = new Set<string>()

/** Il renderer annulla una scansione (`dicom:scan-cancel`): nessun altro lotto verrà consegnato. */
export function cancelScan(scanId: string): void {
  cancelledScans.add(scanId)
}

/** Vero se il renderer ha annullato questa scansione (e `runScan` non l'ha ancora conclusa). */
export function isScanCancelled(scanId: string): boolean {
  return cancelledScans.has(scanId)
}

/**
 * Esegue una scansione consegnando i risultati al renderer.
 */
export async function runScan(sender: Electron.WebContents, root: string, scanId: string): Promise<void> {
  const startedAt = Date.now()
  let batchCount = 0
  let deliveredInstances = 0
  let firstBatchMs: number | null = null
  let walkFinishedMs: number | null = null

  const ordinal = nextScanOrdinal()
  markScanStarted()
  resetServed()
  diagLine('')
  diagLine('════════════════════════════════════════════════════════════════')
  diagLine(`SCANSIONE #${ordinal} avviata su ${radicePerRegistro(root)}`)
  diagLine(
    `  parametri: prima sonda ${Math.round(DEFAULT_FIRST_PROBE_BYTES / 1024)} KB, ` +
      `${DEFAULT_CONCURRENCY} worker paralleli (impostazioni di serie)`
  )

  // Il destinatario va interrogato prima di ogni invio: durante la chiusura o un reload della
  // finestra la scansione è ancora viva ma il renderer no.
  const send = (channel: string, payload: unknown): void => {
    if (!sender.isDestroyed()) sender.send(channel, payload)
  }

  // Ultimi contatori visti: servono a rendere onesto il riepilogo se la scansione muore a metà.
  let lastScanned = 0
  let lastUnreadable = 0

  const isCancelled = (): boolean => cancelledScans.has(scanId) || sender.isDestroyed()
  try {
    const result = await scanDirectory(root, {
      isCancelled,
      onFileDiag: (d) => {
        // Il CSV è la materia prima: una riga per file aperto, con byte, sonde e tempi. È da
        // qui che si vede se la coda lenta è fatta di pochi file patologici o di tutti.
        diagCsv(
          [
            ordinal,
            `"${d.relPath.replace(/"/g, "'")}"`,
            d.size,
            d.bytesRead,
            d.probes,
            d.outcome,
            d.part10 ? 'si' : 'no',
            d.totalMs,
            d.openMs,
            d.readMs,
            d.parseMs,
            d.retries
          ].join(';')
        )
      },
      // Da qui le righe `DICOMFS` del registro mascherano i percorsi fino alla cartella del disco.
      onCartellaDisco: (profondita) => aperture.fissaProfonditaDisco(scanId, profondita),
      onProgress: (p) => {
        if (p.total !== null && walkFinishedMs === null) walkFinishedMs = Date.now() - startedAt
        lastScanned = p.scanned
        lastUnreadable = p.unreadable
        if (isCancelled()) return
        send(IPC.scanProgress, { scanId, ...p })
      },
      onBatch: (records, progress, documenti) => {
        lastScanned = progress.scanned
        lastUnreadable = progress.unreadable
        // Il controllo è anche qui perché la cancellazione può arrivare mentre scade il timer
        // del lotto: nessuna istanza del paziente chiuso deve oltrepassare questo confine.
        if (isCancelled()) return
        // Il SOPInstanceUID che la scansione ha trovato a ogni percorso: `dicomfs://` lo
        // confronterà con quello del file davvero letto.
        aperture.registraIstanze(scanId, records)
        // Anche i referti hanno un UID atteso: stesse guardie delle immagini, senza riscriverle.
        if (documenti) aperture.registraIstanze(scanId, documenti, 'referto')
        if (firstBatchMs === null) firstBatchMs = Date.now() - startedAt
        batchCount++
        deliveredInstances += records.length
        send(IPC.scanBatch, documenti ? { scanId, records, documenti, progress } : { scanId, records, progress })
      }
    })
    if (process.env.DVIEW_AUTORUN && provaScansione.daFallire > 0 && batchCount > 0) {
      provaScansione.daFallire--
      // fuori catalogo: errore iniettato dalla prova, finisce solo nel registro
      throw new Error('errore di scansione iniettato dalla prova')
    }
    const finishedMs = Date.now() - startedAt
    const cancelled = result.cancelled || isCancelled()

    // L'ultimo evento resta sullo stesso canale dei record: è l'unico modo per garantire che
    // il renderer non chiuda la scansione prima di aver ricevuto tutti i lotti precedenti.
    if (!cancelled) {
      // Le statistiche diagnostiche restano nel main: sono migliaia di numeri e servono al
      // registro, non al renderer. `ScanSummary` continua a essere fatto di soli contatori.
      const { stats: _stats, ...summary } = result
      send(IPC.scanBatch, {
        scanId,
        records: [],
        summary: { scanId, ...summary }
      })
    }

    if (process.env.DVIEW_AUTORUN !== undefined) {
      console.log(
        `SCAN ${scanId}: ${batchCount} lotti, primo lotto a ${firstBatchMs ?? -1} ms, ` +
          `fine a ${finishedMs} ms, ${deliveredInstances} istanze, ` +
          `cammino finito a ${walkFinishedMs ?? -1} ms`
      )
    }
    // Un DICOMDIR che dichiara UID diversi da quelli dei file non è
    // una fonte vincolante per `dicomfs://`, o un disco sano risponderebbe 409 su ogni immagine.
    const discordanti = result.stats.dicomdir?.uidDiscordanti ?? 0
    if (discordanti > 0) {
      diagLine(`DICOMDIR: ${discordanti} UID discordanti fra indice e file, confronto sul primo contenuto letto`)
    }
    // La copia dei contatori `dicomfs://` si prende qui, nel momento in cui il rapporto si stampa
    // (nessuna attesa fra questa riga e le righe del rapporto che la leggono).
    logScanSummary(
      root,
      ordinal,
      result,
      {
        finishedMs,
        walkFinishedMs,
        firstBatchMs,
        batchCount,
        deliveredInstances,
        cancelled
      },
      servedSnapshot()
    )
  } catch (err) {
    // Il renderer aspetta la fine **sul canale dei lotti**: se la scansione muore per
    // un'eccezione imprevista e nessuno manda il riepilogo, quell'attesa non si risolve mai.
    // Restano sullo schermo una barra di avanzamento che non finisce, il prefetch spento e lo
    // studio in caricamento perenne, con "Chiudi" come unica uscita. Meglio un riepilogo che
    // dichiara il guasto: l'utente legge perché si è fermata e può riprovare.
    console.error(`SCAN ${scanId}: scansione interrotta da un errore`, err)
    diagLine(rigaScansioneInterrotta(ordinal, err))
    if (!isCancelled()) {
      send(IPC.scanBatch, {
        scanId,
        records: [],
        summary: {
          scanId,
          scanned: lastScanned,
          found: deliveredInstances,
          unreadableFiles: lastUnreadable,
          unreadableDirs: 0,
          cancelled: false,
          usedDicomdir: false,
          failed: err instanceof Error ? err.message : String(err)
        }
      })
    }
  } finally {
    // Il contatore delle scansioni in volo governa la diagnostica (attribuisce le letture
    // `dicomfs://` al periodo di scansione), non le miniature, che leggono `state.scans` nel
    // renderer: lasciarlo alto dopo un'eccezione segnerebbe per sempre "a scansione attiva"
    // ogni lettura successiva.
    markScanEnded()
    cancelledScans.delete(scanId)
  }
}
