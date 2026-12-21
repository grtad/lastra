/**
 * Il rapporto diagnostico di fine scansione (il blocco «SCANSIONE #n conclusa» del registro).
 *
 * Nessuno stato proprio: riceve dati e tipi (`ScanResult`, i tempi misurati da `runScan`, la
 * copia dei contatori `dicomfs://` presa quando si stampa) e scrive sul registro. Non dipende da
 * `scan-runner.ts` né da `index.ts`.
 * Dipendenze ammesse: `./diagnostics`, `./registro-redazione`, tipi da `./scanner` e `./dicomfs`.
 * Nessun effetto all'importazione.
 */
import type { ScanResult } from './scanner'
import type { ServedSnapshot } from './dicomfs'
import { radicePerRegistro } from '../shared/percorso-registro'
import { righeCampioniIllegibili } from './registro-redazione'
import { diagLine, flushDiagnostics, mb, percentiles, topEntries } from './diagnostics'

/** Riga di sintesi sul DICOMDIR. Solo conteggi: il registro nasce per essere spedito. */
function descriviDicomdir(st: ScanResult['stats']): string {
  if (!st.dicomdirRelPath) return 'assente — scansione completa di ogni file'
  const dove = `${st.dicomdirRelPath}, ${st.dicomdirBytes} byte`
  switch (st.dicomdir?.esito) {
    case 'usato':
      return `presente (${dove}) — USATO: indice dal DICOMDIR`
    case 'illeggibile':
      return `presente (${dove}) ma illeggibile — ripiego sulla scansione completa`
    case 'non-interpretabile':
      return `presente (${dove}) ma non interpretabile — ripiego sulla scansione completa`
    case 'nessuna-immagine':
      return `presente (${dove}) ma senza immagini utilizzabili — ripiego sulla scansione completa`
    default:
      return `presente (${dove}) — non consultato`
  }
}

/** Quanti campioni illeggibili del percorso DICOMDIR il registro elenca uno per uno. */
const MAX_CAMPIONI_ELENCATI = 30

export interface ScanTimings {
  finishedMs: number
  walkFinishedMs: number | null
  firstBatchMs: number | null
  batchCount: number
  deliveredInstances: number
  cancelled: boolean
}

/**
 * Il blocco che risponde alla domanda «perché la lettura di un CD è lenta?». L'ordine delle voci non
 * è casuale: prima quanto si è letto e quanto è servito a qualcosa (ipotesi "troppe aperture
 * inutili"), poi le risalite di sonda e i ritentativi (ipotesi "header lunghi o disco
 * graffiato"), poi i tempi per file (ipotesi "supporto lento"), infine le letture di immagine
 * che hanno conteso la testina alla scansione.
 */
export function logScanSummary(
  root: string,
  ordinal: number,
  result: ScanResult,
  t: ScanTimings,
  served: ServedSnapshot
): void {
  const st = result.stats
  const sec = (ms: number): string => `${(ms / 1000).toFixed(1)} s`
  const perFile = st.filesOpened > 0 ? t.finishedMs / st.filesOpened : 0
  const perImage = result.found > 0 ? t.finishedMs / result.found : 0
  const p = percentiles(st.fileDurations)

  diagLine(`SCANSIONE #${ordinal} conclusa su ${radicePerRegistro(root)}${t.cancelled ? ' (ANNULLATA dall\'utente)' : ''}`)
  diagLine(`  durata totale ............ ${sec(t.finishedMs)}`)
  diagLine(`  cammino cartelle finito a  ${t.walkFinishedMs === null ? 'mai' : sec(t.walkFinishedMs)}`)
  diagLine(`  primo lotto in sidebar a . ${t.firstBatchMs === null ? 'mai' : sec(t.firstBatchMs)} (${t.batchCount} lotti)`)
  diagLine('')
  diagLine('  ── quanto si è aperto ──')
  // Stessa fonte della riga "cartelle illeggibili" più sotto (`result.unreadableDirs`): con fonti
  // diverse le due righe dicevano 1 e 0 per la stessa cartella. Le cartelle negate o assenti
  // non sono perdite e si dichiarano a parte.
  diagLine(
    `  cartelle visitate ........ ${st.dirsVisited} (${result.unreadableDirs} illeggibili, ` +
      `${st.dirsIgnored} saltate per permessi o assenza)`
  )
  diagLine(`  file incontrati .......... ${st.filesSeen}`)
  diagLine(`  esclusi per nome ......... ${st.filesSkippedByName}  [${topEntries(st.skippedExtensions)}]`)
  diagLine(`  FILE APERTI .............. ${st.filesOpened}`)
  diagLine(`  immagini trovate ......... ${result.found}`)
  // Referti PDF incapsulati consegnati a parte: solo il conto, mai il titolo.
  diagLine(`  referti PDF .............. ${st.documenti}`)
  // Conteggio diretto delle aperture che non hanno dato un'immagine (st.nonDicomExtensions),
  // non più "filesOpened - result.found": nel percorso DICOMDIR le immagini trovate vengono
  // per lo più dall'indice, non da un'apertura, quindi quella differenza può essere ampiamente
  // negativa (percentuali come -46175% viste sul campo).
  const nonDicomOpens = Object.values(st.nonDicomExtensions).reduce((a, b) => a + b, 0)
  diagLine(
    `  aperture inutili ......... ${nonDicomOpens} ` +
      `(${st.filesOpened > 0 ? Math.round((nonDicomOpens / st.filesOpened) * 100) : 0}% delle aperture)`
  )
  diagLine(`  estensioni degli inutili . ${topEntries(st.nonDicomExtensions)}`)
  diagLine(`  DICOMDIR ................. ${descriviDicomdir(st)}`)
  if (st.dicomdir?.esito === 'usato') {
    const d = st.dicomdir
    diagLine(`    contenuto .............. ${d.descrizione}`)
    diagLine(
      `    indicizzate ............ ${d.serie} serie, ${d.fileReferenziati} file referenziati, ` +
        `${d.fileAperti} file aperti`
    )
    diagLine(
      `    scartati ............... ${d.nonImmagine} record non-immagine, ` +
        `${d.fuoriRadice} percorsi fuori radice, ${d.senzaPercorso} senza percorso, ` +
        `${d.campioniFalliti} campioni illeggibili`
    )
    // Uno per campione fallito, con percorso relativo, esito,
    // SOP Class del meta-gruppo e byte letti. Niente che identifichi il paziente. Il tetto evita
    // che un disco con un campione rotto per serie riempia il registro.
    for (const riga of righeCampioniIllegibili(d.campioniIllegibili ?? [], MAX_CAMPIONI_ELENCATI)) diagLine(riga)
    diagLine(
      `    verifica ............... ${d.verificaFileSuDisco ?? '—'} file sul disco, ` +
        `${d.verificaInEccesso ?? '—'} in eccesso (sondati), ${d.verificaMancanti ?? '—'} mancanti`
    )
    // Referti elencati e non trovati: nota informativa, fuori dai «mancanti» che sono immagini.
    if ((d.verificaDocumentiMancanti ?? 0) > 0) {
      diagLine(`    referti mancanti ....... ${d.verificaDocumentiMancanti} elencati nel DICOMDIR e assenti sul disco (nessuna immagine persa)`)
    }
    diagLine(
      `    certamente non DICOM ... ${d.verificaEsclusi ?? '—'} mai aperti ` +
        `[${d.verificaEsclusiPerCartella ? topEntries(d.verificaEsclusiPerCartella) : '—'}]`
    )
    // I "possibili DICOM" fuori dai posti del
    // DICOMDIR si sondano fino a 50; oltre, la verifica è parziale e qui si dice dove.
    diagLine(
      `    possibili DICOM ........ ${d.verificaPossibili ?? '—'} ` +
        (result.uncheckedFiles > 0
          ? `NON sondati (oltre 50): VERIFICA PARZIALE ` +
            `[${d.verificaNonControllatiPerCartella ? topEntries(d.verificaNonControllatiPerCartella) : '—'}]`
          : 'sondati')
    )
    if (result.mediaLost) {
      diagLine(
        `    DISCO PERSO ............ ${d.verificaCartelleFallite ?? '—'} cartelle non lette e nessun ` +
          `file elencato ritrovato: il disco ha smesso di rispondere, confronto non eseguito`
      )
    }
  }
  diagLine('')
  diagLine('  ── quanto si è letto ──')
  diagLine(`  byte letti totali ........ ${mb(st.bytesRead)}`)
  diagLine(`  di cui su file non DICOM . ${mb(st.bytesReadNonDicom)}`)
  diagLine(`  media per file aperto .... ${st.filesOpened > 0 ? Math.round(st.bytesRead / st.filesOpened / 1024) : 0} KB`)
  diagLine(`  prima sonda .............. ${Math.round(st.firstProbeBytes / 1024)} KB`)
  diagLine(`  saliti alla 2ª sonda ..... ${st.probeEscalations2} file`)
  diagLine(`  saliti alla 3ª sonda ..... ${st.probeEscalations3} file`)
  // Il "throughput" di una scansione è ingannevole quando i byte sono pochi: in una prova
  // due passate di durata identica hanno dichiarato 2,18 MB/s e 16,98 MB/s, perché
  // erano entrambi limitati dal costo per file e non dalla banda. Resta solo affiancato al
  // tempo per file, che è la grandezza che decide davvero.
  diagLine(
    `  byte / secondo ........... ${t.finishedMs > 0 ? (st.bytesRead / 1024 / 1024 / (t.finishedMs / 1000)).toFixed(2) : '0'} MB/s ` +
      `(NON è la banda del supporto: con pochi byte per file misura il costo per apertura — ` +
      `si legge insieme al "tempo reale / file aperto" qui sotto)`
  )
  diagLine('')
  diagLine('  ── errori del supporto ──')
  diagLine(`  file illeggibili ......... ${result.unreadableFiles}`)
  diagLine(`  cartelle illeggibili ..... ${result.unreadableDirs}`)
  diagLine(`  ritentativi .............. ${topEntries(st.retriesByCode)}`)
  diagLine('')
  diagLine('  ── tempi per file aperto ──')
  // Due misure diverse e complementari: la prima è il tempo reale diviso i file (con N worker
  // in parallelo scende sotto il costo del singolo file), la seconda è quanto dura davvero una
  // lettura dentro un worker. Il loro rapporto dice quanta latenza la concorrenza sta nascondendo.
  diagLine(`  tempo reale / file aperto  ${perFile.toFixed(1)} ms  (${st.concurrency} worker in parallelo)`)
  diagLine(`  tempo reale / immagine ... ${perImage.toFixed(1)} ms`)
  diagLine(`  durata di una lettura .... mediana ${p.p50} ms, p90 ${p.p90} ms, p99 ${p.p99} ms, max ${p.max} ms`)
  // Non è un guadagno: è la profondità media della coda, cioè la somma dei tempi per file
  // divisa il tempo reale, e vale sempre più o meno il numero di worker. Dichiarava 15,2× dove
  // il guadagno vero della concorrenza è circa 2×, ed è stata letta per mesi come se fosse il
  // secondo numero. Il guadagno vero lo dà solo la prova del lettore, che confronta l'accesso
  // singolo con quello in parallelo sugli stessi file.
  diagLine(
    `  profondità media coda .... ${perFile > 0 ? (p.p50 / perFile).toFixed(1) : '0'}× ` +
      `su ${st.concurrency} worker (quante letture erano mediamente in volo; NON è il guadagno ` +
      `della concorrenza — quello lo misura la Prova del lettore, punto 2)`
  )
  diagLine(`  somma apertura ........... ${sec(st.openMsTotal)}`)
  diagLine(`  somma lettura ............ ${sec(st.readMsTotal)}`)
  diagLine(`  somma parse .............. ${sec(st.parseMsTotal)}`)
  diagLine('  i venti file più lenti:')
  for (const d of st.slowest) {
    diagLine(
      `    ${String(d.totalMs).padStart(6)} ms  ${String(Math.round(d.bytesRead / 1024)).padStart(4)} KB letti  ` +
        `${d.probes} sonde  ${d.retries} ritentativi  ${d.outcome}  ${d.relPath}`
    )
  }
  diagLine('')
  diagLine('  ── letture di immagini durante la scansione (anteprime, pila aperta) ──')
  diagLine(`  richieste dicomfs ........ ${served.requests} (${served.duringScan} a scansione attiva)`)
  diagLine(`  byte serviti ............. ${mb(served.bytes)} (${mb(served.bytesDuringScan)} a scansione attiva)`)
  diagLine(`  tempo speso .............. ${sec(served.ms)} (${sec(served.msDuringScan)} a scansione attiva)`)
  diagLine(`  errori / senza header .... ${served.errors} / ${served.headerless}`)
  diagLine('════════════════════════════════════════════════════════════════')
  flushDiagnostics()
}
