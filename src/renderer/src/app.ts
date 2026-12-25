import { cache, type Types } from '@cornerstonejs/core'
import { annotation, ReferenceLinesTool } from '@cornerstonejs/tools'
import type { StudyInfo } from './types'
import { addRecords, getStudies, markScanComplete, removeStudy, resetIndex } from './dicom/index'
// Due `dimenticaSerie` con lo stesso tipo d'argomento: quella del provider riceve
// imageId, quella della passata SeriesInstanceUID. Gli alias dicono che cosa ricevono.
import { clearStudies, dimenticaSerie as dimenticaVociDelProvider, registerSeries } from './dicom/metadata'
import { annunciaPrivato, avvisoFissoAttuale, clearStatus, emettiProtetto, emit, impostaAvvisoFisso, setStatus, state, togliAvvisoFisso, type StudiesUpdate } from './viewer/state'
import { currentViewportIds, liberaRiquadro, setStackLayout, teardownViewports } from './viewer/layout'
import { getEngine } from './viewer/engine'
import { refreshCompletedSeries, resumePrefetchAll, showSeriesInViewport, suspendPrefetchAll } from './viewer/display'
import { dimenticaSerie as dimenticaSerieDellaPassata, resetSeriesPasses } from './viewer/series-loader'
import { proprietariDi, svuotaAppartenenza, svuotaSospese } from './viewer/appartenenza'
import { cancelMprLoading, exitMpr, ingressiMpr, volumeIdFor } from './viewer/mpr'
import {
  chiudiIdDati,
  chiudiSessioneDati,
  dimenticaCalibrate,
  dimenticaIdDati,
  inventarioMemorie,
  inventarioPerId,
  iscriviChiave,
  svuotaMemorie
} from './viewer/sessione-dati'
import { provaChiusuraStudio } from './viewer/sessione-stato'
import { annullaMiniature, cancelPendingThumbnails } from './ui/thumbnails'
import { dimenticaAvvisi, resetLoadErrorWarnings } from './viewer/load-errors'
import {
  annullaGesti,
  azzeraStorico,
  chiudiGestiEStorico,
  DEFAULT_TOOL,
  riagganciaRepere,
  setPrimaryTool,
  TG_MPR,
  TG_STACK
} from './viewer/tools'
import { azzeraStatoStrumenti, rinnovaRicalcoliDifferiti } from './viewer/cs-compat'
import { misuraDelloStudio, ricalcolaProbeRimasti, togliStatisticheChiuse } from './viewer/annotations'
import { togliAllineamento } from './viewer/allineamento'
import { runUi } from './ui/async'
import { invalidaRichiesteReferto } from './ui/richieste-referto'
import { OperazioniInVolo } from './viewer/operazioni'
import { chiaviDi, raccogliChiusura, type FotoRiquadro, type RaccoltaChiusura } from './viewer/chiusura-calcolo'
import type { ScanBatch, ScanProgress, ScanSummary } from '../../preload'
import { radicePerRegistro } from '../../shared/percorso-registro'
import { t, tn } from '../../shared/testi'
import {
  chiudiInCorso,
  esitoSmontaggio,
  iniziaChiudi,
  ingressiAmmessi,
  richiestaChiudiCorrente,
  smontaggioFallitoDopo,
  valutaEsitoStudio
} from '../../shared/protocollo-chiusura'
import { avvisoChiudiNonConfermato, confermaChiudi, preparaProtocollo, statoProtocollo, TEMPO_ESITO_CHIUSURA_MS } from './viewer/protocollo'
import { copriDati } from './ui/copertura'
import { esportazione, esportazioneRiservata } from './viewer/esporta'
import { costruisciVoci, decidiEsportazione, type DecisioneEsportazione, type SelezioneEsportazione } from './viewer/esporta-calcolo'

// Scansioni che il renderer riconosce ancora come proprie. Un lotto che arriva con uno
// scanId non più qui dentro viene buttato: è quello che impedisce agli studi appena chiusi
// di ricomparire per via dei lotti già in volo.
const activeScans = new Set<string>()

/**
 * Generazione dello stato: `closeAll` la incrementa e ogni attesa di `loadDirectory` la
 * ricontrolla. Senza, una chiusura fatta mentre si completano le pile aperte lasciava proseguire
 * il resto di `loadDirectory`: il percorso del disco del paziente appena chiuso rientrava in
 * `loadedDirs` e ricompariva in barra di stato accanto a quello del paziente successivo.
 */
let generation = 0

// Chi sta aspettando la fine di una scansione. La fine è l'arrivo dell'ultimo lotto, non la
// risposta della invoke che l'ha avviata: sono due canali diversi e l'ordine tra loro non è
// garantito.
const scanEndWaiters = new Map<string, (summary: ScanSummary) => void>()

function whenScanEnds(scanId: string): Promise<ScanSummary> {
  return new Promise((resolve) => scanEndWaiters.set(scanId, resolve))
}

function resolveScanEnd(scanId: string, summary: ScanSummary): void {
  const waiter = scanEndWaiters.get(scanId)
  scanEndWaiters.delete(scanId)
  waiter?.(summary)
}

/**
 * Porta nello stato dell'applicazione quello che l'indice ha appena cambiato e lo annuncia.
 * Il provider dei metadati va aggiornato **prima** dell'evento: appena la sidebar mostra una
 * serie l'utente può aprirla, e senza i metadati registrati il viewport non saprebbe leggerla.
 */
function applyIndexUpdate(update: StudiesUpdate): void {
  state.studies = getStudies()
  const studyByUID = new Map<string, StudyInfo>(
    state.studies.map((study) => [study.studyInstanceUID, study])
  )
  for (const series of update.newSeries) {
    state.seriesByUID.set(series.seriesInstanceUID, series)
  }
  for (const series of update.touchedSeries) {
    const study = studyByUID.get(series.studyInstanceUID)
    if (study) registerSeries(study, series)
    // Una serie che riceve immagini nuove torna incompleta: se era già stata ricostruita in MPR,
    // il volume in cache è quello vecchio — costruito su meno slice — e `enterMpr` lo
    // riuserebbe invece di rifarlo, mostrando una ricostruzione bucata senza dirlo.
    if (!series.complete) {
      const volumeId = volumeIdFor(series.seriesInstanceUID)
      // Tolto il volume sotto i tre piani, l'ingresso non finirebbe più e i piani resterebbero a metà.
      if (state.layout === 'mpr' && state.mprSeriesUID === series.seriesInstanceUID) {
        exitMpr()
        setStatus(t('mpr.serieInCaricamento'), 'warn')
      }
      if (cache.getVolumeLoadObject(volumeId)) cache.removeVolumeLoadObject(volumeId)
    }
  }
  emit('studies-updated', update)
}

/** Lotto di istanze consegnato mentre la scansione prosegue; l'ultimo porta il riepilogo. */
export function applyScanBatch(batch: ScanBatch): void {
  if (!activeScans.has(batch.scanId)) return
  // I contatori del lotto vanno applicati **prima** dei record, o per un istante la barra
  // dichiara più immagini che file letti.
  if (batch.progress) applyScanProgress({ scanId: batch.scanId, done: false, ...batch.progress })
  const records = batch.records
  // I referti PDF viaggiano sullo stesso lotto: un lotto di soli referti aggiorna lo stesso la
  // sidebar, che riconcilia i referti di ogni studio a ogni aggiornamento.
  const documenti = batch.documenti ?? []
  if (records.length > 0 || documenti.length > 0) {
    const { newStudies, newSeries, touchedSeries, touchedStudies } = addRecords(records, batch.scanId, documenti)
    applyIndexUpdate({ newStudies, newSeries, touchedSeries, touchedStudies, completedSeries: [] })
  }
  if (batch.summary) {
    activeScans.delete(batch.scanId)
    resolveScanEnd(batch.scanId, batch.summary)
  }
}

/**
 * Avanzamento di una scansione. I contatori possono arrivare da due canali (l'evento di
 * avanzamento e quelli allegati ai lotti), quindi si accettano solo se non tornano indietro:
 * un campione più vecchio consegnato dopo uno più recente farebbe arretrare la barra.
 */
export function applyScanProgress(p: ScanProgress): void {
  const scan = state.scans.get(p.scanId)
  if (!scan) return
  if (p.scanned < scan.scanned) return
  scan.scanned = p.scanned
  // `scanned` non basta a proteggere gli altri contatori: due campioni possono avere lo stesso
  // numero di file letti e numeri diversi di immagini trovate, perché sono raccolti in momenti
  // diversi del ciclo dello scanner. Con l'uguaglianza il controllo di sopra lascia passare il
  // campione più vecchio, e in barra di stato le immagini trovate e gli illeggibili
  // *diminuivano* mentre la scansione andava avanti. Il denominatore, che si conosce solo a
  // cammino finito, non può tornare sconosciuto una volta noto: sarebbe la barra che da
  // percentuale torna indeterminata a metà lettura.
  if (p.total !== null || scan.total === null) scan.total = p.total
  scan.found = Math.max(scan.found, p.found)
  scan.unreadable = Math.max(scan.unreadable, p.unreadable)
  emit('scan-progress', p.scanId)
}

/**
 * Cartelle prese in carico da `loadDirectory` e non ancora in `loadedDirs`: copre la finestra
 * fra la fine della scansione (la voce esce da `state.scans`) e il completamento delle pile,
 * durante la quale una risposta tardiva di un'apertura precedente non deve revocarle. Resta
 * scoperto il solo caso di due IPC di apertura **entrambi in volo** sulla stessa radice con
 * il vecchio che risponde per primo: chiuderlo vuole un conteggio nel main.
 */
const openingRoots = new Map<string, number>()

function prendiRadice(dir: string): void {
  openingRoots.set(dir, (openingRoots.get(dir) ?? 0) + 1)
}

/** Una presa in meno: la radice esce solo quando l'ultima apertura che la usava è finita. */
function lasciaRadice(dir: string): void {
  const n = (openingRoots.get(dir) ?? 0) - 1
  if (n > 0) openingRoots.set(dir, n)
  else openingRoots.delete(dir)
}

/**
 * La cartella di ogni scansione di questa sessione: riempita da
 * `loadDirectory`, svuotata da «Chiudi». Serve a `rootInUse` (una radice da cui vengono istanze
 * o referti già consegnati di uno studio aperto è in uso, anche se la sua scansione è fallita a
 * metà) e al chip delle cartelle.
 */
const radiceDiChiave = new Map<string, string>()

/** Avviso di `attivita-changed` che non interrompe chi lo chiama (un ascoltatore che solleva va in console). */
function avvisaAttivita(): void {
  try {
    emit('attivita-changed')
  } catch (e) {
    console.error('attivita-changed:', e)
  }
}

/**
 * Ingressi in volo per identità: `openPath`, `openDirectory`, `openMedia`
 * (ricerca del disco e domanda comprese) e `loadDirectory`, dall'ingresso a ogni uscita. «Chiudi»
 * li svuota. La chiusura di uno studio è spenta finché ce n'è uno.
 */
const ingressiInVolo = new OperazioniInVolo(avvisaAttivita)

async function inVolo(f: () => Promise<void>): Promise<void> {
  const op = ingressiInVolo.entra()
  try {
    await f()
  } finally {
    ingressiInVolo.esce(op)
  }
}

/**
 * Scansiona una cartella e la aggiunge all'indice (apertura additiva).
 * organize() deduplica per SOPInstanceUID: riaprire la stessa cartella è innocuo.
 */
export function loadDirectory(dir: string, searchMs?: number): Promise<void> {
  return inVolo(() => caricaCartella(dir, searchMs))
}

/**
 * Il messaggio di fine scansione: barra di stato e riga del registro. Sincrona e senza attese: sta nel
 * punto in cui stava dentro `caricaCartella`, dopo che l'indice è completo e `currentDir` è scritto.
 */
function annunciaFineScansione(summary: ScanSummary, t0: number, searchMs: number | undefined, lost: number, mediaLost: boolean, documenti: number): void {
  const nSeries = state.seriesByUID.size
  const nImages = [...state.seriesByUID.values()].reduce((n, s) => n + s.imageIds.length, 0)
  const secs = ((performance.now() - t0) / 1000).toFixed(1)
  // La ricerca del disco si dichiara a parte: se un'apertura è lenta si deve vedere subito
  // quale delle due fasi l'ha resa tale.
  // Le due strade costano quattro secondi e cinque minuti: quale sia stata presa va detto, o la
  // prossima volta che l'apertura dura minuti nessuno sa se è il disco o il percorso scelto.
  const via = summary.usedDicomdir ? t('scansione.via.dicomdir') : t('scansione.via.completa')
  // Con le immagini il messaggio è quello di sempre; senza, i referti: «N referti, nessuna immagine».
  const studi = tn('scansione.conteggio.studi', state.studies.length)
  const contenuto =
    summary.found > 0
      ? tn('scansione.contenuto.immagini', nImages, { studi, serie: nSeries })
      : tn('scansione.contenuto.referti', documenti, { studi })
  const base =
    searchMs !== undefined
      ? t('scansione.esitoConRicerca', { contenuto, via, secondi: secs, ricerca: (searchMs / 1000).toFixed(1) })
      : t('scansione.esito', { contenuto, via, secondi: secs })
  // Referti elencati dal DICOMDIR e non trovati: nota informativa, non un allarme. Nessuna immagine
  // è persa e le serie non diventano incomplete, ma la sidebar mostra un chip che non si aprirà.
  const refertiMancanti = summary.documentiMancanti ?? 0
  const notaReferti =
    refertiMancanti > 0
      ? ` — ${tn('scansione.nota.refertiMancanti', refertiMancanti)}`
      : ''
  // Verifica del DICOMDIR parziale: troppi
  // file non elencati che potevano essere DICOM, lasciati chiusi. È un'informazione, non un
  // allarme — nulla di elencato manca — ma senza dirlo un'immagine fuori indice sparirebbe in
  // silenzio. Le cartelle dicono dove guardare, con "Apri" su quella cartella se serve.
  const nonControllati = summary.uncheckedFiles ?? 0
  const cartelle = summary.uncheckedFolders ?? []
  const parziale =
    nonControllati > 0
      ? ` — ${tn('scansione.nota.parziale', nonControllati, { cartelle: `${cartelle.slice(0, 3).join(', ')}${cartelle.length > 3 ? '…' : ''}` })}`
      : ''
  void window.api.diagMark(
    `barra di stato: ${base}` +
      (mediaLost ? ' — disco che ha smesso di rispondere' : lost > 0 ? ` — ${lost} elementi illeggibili` : '') +
      (nonControllati > 0 ? ` — verifica parziale: ${nonControllati} file non controllati` : '') +
      notaReferti
  )
  if (mediaLost) {
    // Viene prima del conteggio degli illeggibili: su un CD reale la barra diceva
    // "2429 elementi illeggibili", e chi guarda cercava i file rovinati invece di estrarre il
    // disco. Qui il rimedio è un gesto, non una diagnosi.
    setStatus(
      `${base} — ${t('scansione.nota.discoMuto')}`,
      'warn'
    )
  } else if (lost > 0) {
    setStatus(
      `${base} — ${tn('scansione.nota.illeggibili', lost)}${parziale}${notaReferti}`,
      'warn'
    )
  } else {
    setStatus(`${base}${parziale}${notaReferti}`)
  }
}

async function caricaCartella(dir: string, searchMs?: number): Promise<void> {
  if (!ingressoAmmesso()) return rifiutaIngresso(dir)
  clearStatus()
  // Annotazione diagnostica: mette sulla stessa linea del tempo del registro ciò che l'utente
  // ha fatto e ciò che ha fatto il lettore. Senza, un rallentamento a metà scansione resta
  // senza spiegazione (una serie aperta? un'anteprima? il prefetch?).
  void window.api.diagMark(
    `apertura di ${radicePerRegistro(dir)}` + (searchMs !== undefined ? ` (dopo ${(searchMs / 1000).toFixed(1)} s di ricerca disco)` : '')
  )
  const t0 = performance.now()
  // Identificatore non riutilizzabile: un contatore riparte da zero se il renderer viene
  // ricaricato, e i lotti di due scansioni diverse finirebbero sotto lo stesso id.
  const scanId = `scan-${crypto.randomUUID()}`
  // La chiave entra fra quelle vive prima che esista un solo imageId che la porta.
  iscriviChiave(scanId)
  radiceDiChiave.set(scanId, dir)
  const myGeneration = generation
  activeScans.add(scanId)
  state.scans.set(scanId, {
    scanId,
    dir,
    scanned: 0,
    total: null,
    found: 0,
    unreadable: 0,
    startedAt: performance.now()
  })
  emit('scan-progress', scanId)
  // Un prefetch partito prima continuerebbe a tirare giù un'intera serie contendendo la
  // testina del lettore alla scansione che sta per cominciare.
  suspendPrefetchAll()

  // L'attesa va registrata prima di avviare, o un lotto finale velocissimo non troverebbe
  // nessuno ad aspettarlo.
  const ended = whenScanEnds(scanId)
  // Il prefetch è stato spento un attimo fa e va riacceso su **ogni** uscita, comprese quelle
  // anticipate: senza il finally, una scansione che non parte (radice revocata da un "Chiudi"
  // arrivato nel frattempo) o annullata lasciava senza prefetch, per il resto della sessione,
  // i viewport dello studio precedente — che con la scansione fallita non c'entravano nulla.
  // La radice si prende qui, a ridosso del try che la lascia: fra l'ingresso e questo punto
  // non c'è attesa, ma ci sono chiamate che possono sollevare, e una presa fatta prima
  // resterebbe senza rilascio.
  prendiRadice(dir)
  try {
    try {
      await window.api.startScan(dir, scanId)
    } catch (err) {
      activeScans.delete(scanId)
      state.scans.delete(scanId)
      scanEndWaiters.delete(scanId)
      emit('scan-progress', scanId)
      setStatus(t('scansione.nonAvviata', { messaggio: (err as Error).message }), 'warn')
      return
    }
    const summary = await ended

    activeScans.delete(scanId)
    state.scans.delete(scanId)
    // Passa da `state.scans` a `loadedDirs` senza vuoti: il completamento delle pile qui sotto può
    // durare secondi su un CD, e il chip della cartella direbbe «nessuna cartella» con lo studio
    // aperto. Una chiusura nel frattempo svuota `loadedDirs` da sé.
    // L'apertura è riuscita se ci sono immagini **oppure** referti: una cartella con soli PDF
    // incapsulati ha uno studio in sidebar.
    const documenti = summary.documenti ?? 0
    const esitoValido =
      !summary.cancelled &&
      generation === myGeneration &&
      summary.failed === undefined &&
      (summary.found > 0 || documenti > 0)
    if (esitoValido && !state.loadedDirs.includes(dir)) state.loadedDirs.push(dir)
    if (!summary.cancelled && generation === myGeneration) state.profonditaDisco.set(dir, summary.profonditaDisco)
    emit('scan-progress', scanId)
    if (summary.cancelled || generation !== myGeneration) return

    // Un supporto ottico graffiato o lento fa fallire singole letture anche dopo i tentativi
    // dello scanner. Prima sparivano in silenzio: chi guarda deve sapere che l'indice è
    // incompleto, altrimenti scambia una serie monca per una serie corta.
    const lost = summary.unreadableFiles + summary.unreadableDirs
    // Una scansione interrotta da un errore ha consegnato quello che aveva fatto in tempo a
    // trovare: le serie vanno chiuse lo stesso (o resterebbero "in caricamento" per sempre,
    // con l'MPR rifiutato) ma marcate come parziali, perché lo sono.
    // Un disco che smette di rispondere a metà non ha perso file
    // contabili: non si sa più che cosa ci sia. Le serie arrivate restano, ma parziali.
    const mediaLost = summary.mediaLost === true
    const incomplete = lost > 0 || summary.failed !== undefined || mediaLost

    // Solo ora le serie di questa sorgente sono tutte qui: si valuta l'MPR e si completano le
    // pile già aperte, in un aggiornamento solo per serie invece che a ogni lotto.
    const completedSeries = markScanComplete(scanId, incomplete)
    if (completedSeries.length > 0) {
      applyIndexUpdate({
        newStudies: [],
        newSeries: [],
        touchedSeries: [],
        completedSeries
      })
      await refreshCompletedSeries(completedSeries)
      // Il completamento carica un'immagine dal disco: su un CD può volerci qualche secondo, e in
      // quel tempo l'utente può aver chiuso tutto.
      if (generation !== myGeneration) return
    }

    if (summary.failed !== undefined) {
      setStatus(t('scansione.interrotta', { errore: summary.failed }), 'warn')
      return
    }

    if (summary.found === 0 && documenti === 0) {
      setStatus(
        lost > 0
          ? tn('scansione.nessunLeggibile', lost)
          : t('scansione.nessunTrovato'),
        'warn'
      )
      return
    }

    state.currentDir = dir

    annunciaFineScansione(summary, t0, searchMs, lost, mediaLost, documenti)

    // Con l'app vuota il sinistro non ha strumento (non c'è nulla su cui agire): appena
    // arrivano le immagini gli si assegna lo scorrimento. Una scelta già fatta dall'utente
    // non viene sovrascritta dalle aperture successive.
    if (state.activeTool === null) setPrimaryTool(DEFAULT_TOOL)

    // Nessuna serie si apre da sola: la sidebar si popola durante la scansione e la scelta
    // resta all'utente, che vede subito l'elenco senza aspettare la fine del disco.
  } finally {
    lasciaRadice(dir)
    // L'ultima scansione è finita: il lettore torna libero e il prefetch può ripartire.
    // resumePrefetchAll() si autoprotegge se altre scansioni sono ancora in corso.
    resumePrefetchAll()
  }
}

/** Solo per l'autorun (`-POI-CHIUDI`): la stessa domanda di chi decide la revoca. */
export const radiceInUso = (root: string): boolean => rootInUse(root)

/**
 * Una radice appartiene alla generazione corrente se è già caricata **o in scansione**:
 * `loadedDirs` si riempie solo a scansione finita, e nella finestra «apertura vecchia di R in
 * attesa → Chiudi → nuova apertura di R in scansione → ritorno della vecchia» la revoca si
 * porterebbe via l'autorizzazione della nuova.
 */
function rootInUse(root: string): boolean {
  if (state.loadedDirs.includes(root) || openingRoots.has(root)) return true
  for (const scan of state.scans.values()) if (scan.dir === root) return true
  // Anche le radici da cui vengono istanze o referti già consegnati di uno
  // studio aperto, comprese le scansioni fallite a metà (che non entrano in `loadedDirs`).
  // Manopola `senzaRadiciConsegnate`: il `rootInUse` di prima.
  if (provaChiusuraStudio.senzaRadiciConsegnate) return false
  for (const studio of state.studies) {
    for (const chiave of chiaviDi(studio)) if (radiceDiChiave.get(chiave) === root) return true
  }
  return false
}

/**
 * La crocetta di chiusura di uno studio è accesa: lettori fermi, nessun
 * ingresso in volo, nessuna ricerca del disco, nessun ingresso in MPR, nessuna chiusura di studio
 * in corso, ingressi ammessi (sessione e generazione delle aperture imparate, nessun «Chiudi» in
 * corso o rimasto incompleto: `ingressoAmmesso()`), e lo studio non ambiguo. La richiama anche
 * `closeStudy` alle guardie e alla conferma.
 */
export function chiusuraStudioPossibile(studio?: StudyInfo): boolean {
  return (
    activeScans.size === 0 &&
    ingressiInVolo.size === 0 &&
    !isMediaSearching() &&
    ingressiMpr.size === 0 &&
    !chiusuraStudioInCorso &&
    ingressoSenzaEsportazione() &&
    (studio?.ambiguo !== true || provaChiusuraStudio.senzaAmbiguo)
  )
}

/**
 * L'esportazione di uno studio è accesa. È la stessa decisione che accende il
 * pulsante «Esporta» e che protegge `exportStudy` (l'API non si fida del pulsante), come
 * `chiusuraStudioPossibile` per la crocetta: lettori fermi, nessun ingresso in volo né ricerca del
 * disco, serie tutte complete, nessuna chiusura in corso, ingressi ammessi (qui **compresa** l'esportazione
 * già riservata: una sola alla volta) e lo studio non ambiguo. La crocetta invece **resta accesa**
 * durante un'esportazione (ESPORTA-CHIUSO): chiudere lo studio che si esporta è un gesto previsto,
 * e il main interrompe con `studio-chiuso`.
 */
export function esportazionePossibile(studio: StudyInfo): DecisioneEsportazione {
  return decidiEsportazione({
    scansioni: activeScans.size,
    ingressiInVolo: ingressiInVolo.size,
    ricercaDisco: isMediaSearching(),
    chiusuraInCorso: chiusuraGlobaleInCorso() || chiusuraStudioInCorso,
    ingressoAmmesso: ingressoAmmesso(),
    serieIncomplete: studio.series.some((s) => !s.complete),
    esportazioneInCorso: esportazioneRiservata(),
    ambiguo: studio.ambiguo === true
  })
}

/**
 * Esporta lo studio con le serie e i referti scelti (una voce per file). La guardia è
 * `esportazionePossibile`, la stessa del pulsante; il controllo tiene lo stato e il main decide il
 * resto (dialogo, copia, verifica, pubblicazione). Non passa da `runUi`: un rigetto scriverebbe nel
 * registro il testo dell'errore, e con l'esportazione il testo può portare il nome della cartella, che nel
 * registro non deve finire.
 */
export async function exportStudy(studio: StudyInfo, scelta: SelezioneEsportazione): Promise<void> {
  if (!state.studies.includes(studio)) return
  if (!esportazionePossibile(studio).possibile) return
  await esportazione.avvia(studio, costruisciVoci(studio, scelta))
}

/** Quanti ingressi sono in volo: per l'autorun, che non vede l'insieme. */
export const numeroIngressiInVolo = (): number => ingressiInVolo.size

/**
 * Una chiusura di studio è in corso (in `closeStudy`, dal blocco 1 al passo 6): da qui ogni ingresso
 * rifiuta in silenzio e la crocetta è spenta. «Chiudi» la spegne.
 */
let chiusuraStudioInCorso = false

/**
 * Come è finita una chiusura di studio: `chiuso` se il main l'ha confermata, `rifiutato` se le
 * guardie l'hanno fermata senza toccare niente, `diventataChiudi` se è stata recuperata con
 * «Chiudi» (il lato sicuro) o se lo studio era l'ultimo, `scartato` se un «Chiudi» è passato nel
 * frattempo e l'esito non conta più.
 */
export type EsitoChiusuraStudio = 'chiuso' | 'rifiutato' | 'diventataChiudi' | 'scartato'

/** Che cosa mostrano i riquadri a stack in questo istante, per posto. */
function fotografaRiquadri(): FotoRiquadro[] {
  if (state.layout === 'mpr') return []
  const engine = getEngine()
  return currentViewportIds().map((posto) => {
    const vp = engine.getViewport(posto) as Types.IStackViewport | undefined
    const foto: FotoRiquadro = { posto, serie: state.assignments.get(posto), pila: [] }
    if (provaChiusuraStudio.senzaImmagineTrattenuta || !vp) return foto
    foto.immagine = vp.getCornerstoneImage?.()?.imageId
    foto.pila = vp.getImageIds?.() ?? []
    return foto
  })
}

/** Un passo del blocco 2 che solleva va nel registro con il solo nome della classe e il punto. */
function passoProtetto(punto: string, f: () => void): boolean {
  try {
    f()
    return true
  } catch (e) {
    console.error(`chiusura di uno studio, ${punto}:`, e)
    // fuori catalogo: riga del registro diagnostico
    void window.api.diagMark(`chiusura di uno studio, passo fallito (${punto}): ${e instanceof Error ? e.constructor.name : typeof e}`)
    return false
  }
}

/**
 * Chiude un solo studio. Riceve l'**oggetto** studio (una riapertura dà un oggetto
 * nuovo con la stessa chiave). L'ordine è fisso: guardie, raccolta pura, blocco 1
 * (rifiuti accesi, ingressi interdetti, IPC spedito), blocco 2 (oblio, tutto prima dell'`await`),
 * esito con tempo massimo, chiusura del ciclo solo nella stessa generazione. La conferma per uno
 * studio con misure è della crocetta: l'API chiude e basta.
 */
export async function closeStudy(studio: StudyInfo): Promise<EsitoChiusuraStudio> {
  // 1. Guardie: l'API non si fida della crocetta.
  if (!state.studies.includes(studio)) return 'rifiutato'
  if (!chiusuraStudioPossibile(studio) && !provaChiusuraStudio.senzaGuardiaUi) return 'rifiutato'
  const sessione = statoProtocollo.sessione
  const generazioneAperture = statoProtocollo.generazioneNota
  if (sessione === null || generazioneAperture === null) return 'rifiutato'
  // L'ultimo studio aperto si chiude con «Chiudi», che pulisce tutto.
  if (state.studies.length === 1) {
    await closeAll()
    return 'diventataChiudi'
  }

  // 2. Raccolta, pura.
  const raccolta = raccogliChiusura(studio, state.studies, fotografaRiquadri(), radiceDiChiave)
  const volumeIds = raccolta.serieUID.map(volumeIdFor)

  // 3. Blocco 1, senza interfaccia e senza eventi.
  chiudiIdDati(raccolta.imageIds)
  invalidaRichiesteReferto()
  chiusuraStudioInCorso = true
  esportazione.inizioChiusura() // Come in `closeAll`, l'esito di un'esportazione arrivato in mezzo si ridice alla fine
  const miaGenerazione = generation
  let risposta: Promise<unknown>
  let oblioRiuscito = true
  try {
    try {
      risposta = window.api.closeStudy({
        studio: studio.studyInstanceUID,
        percorsi: raccolta.percorsi,
        generazione: generazioneAperture,
        sessione
      })
    } catch (e) {
      // Il bridge che solleva all'invocazione: come un rigetto.
      risposta = Promise.reject(e)
    }
    risposta.catch(() => undefined)

    // 4. Blocco 2, oblio: tutto prima dell'attesa dell'esito.
    oblioRiuscito = oblioDelloStudio(studio, raccolta, volumeIds)

    // 5. Esito, con un tempo massimo.
    const esito = await conTempoMassimo(risposta)
    const verdetto = valutaEsitoStudio(
      miaGenerazione,
      provaChiusuraStudio.senzaGenerazioneEsito ? miaGenerazione : generation,
      oblioRiuscito ? esito : undefined
    )
    if (verdetto === 'scarta') return 'scartato'
    if (verdetto === 'chiuso') {
      setStatus(tn('stato.unoStudioChiuso', state.studies.length))
      // fuori catalogo: riga del registro diagnostico
      void window.api.diagMark('chiuso uno studio')
      const resto = inventarioPerId(raccolta.imageIds, volumeIds)
      // fuori catalogo: riga del registro diagnostico
      void window.api.diagMark(
        `CHIUSURA memorie dello studio: immagini ${resto.immagini}, naturalizzate ${resto.cacheData.naturalized ?? 0}, ` +
          `calibrate ${resto.calibrate}, volumi ${resto.volumi}`
      )
      return 'chiuso'
    }
    // Fallire chiusi: rifiuto, rigetto, eccezione, tempo scaduto o oblio incompleto diventano «Chiudi».
    await closeAll()
    setStatus(t('stato.chiusuraDiventataChiudi'), 'warn')
    return 'diventataChiudi'
  } finally {
    esportazione.fineChiusura()
    // 6. Solo nella stessa generazione: un «Chiudi» passato in mezzo ha già fatto tutto.
    if (generation === miaGenerazione) {
      chiusuraStudioInCorso = false
      avvisaAttivita()
      resumePrefetchAll()
    }
  }
}

/** L'esito del main entro `TEMPO_ESITO_CHIUSURA_MS`; `undefined` se scade o rigetta. */
async function conTempoMassimo(risposta: Promise<unknown>): Promise<unknown> {
  if (provaChiusuraStudio.senzaTempoMassimo) return risposta.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const scadenza = new Promise<undefined>((risolvi) => {
    timer = setTimeout(() => risolvi(undefined), TEMPO_ESITO_CHIUSURA_MS)
  })
  try {
    return await Promise.race([risposta.catch(() => undefined), scadenza])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Blocco 2 di `closeStudy`: l'oblio dello studio, in un ordine fisso. Ogni passo è protetto (un passo
 * che solleva non salta gli altri) e ogni annuncio passa da `emettiProtetto`. Falso se un passo è
 * fallito: la chiusura allora diventa «Chiudi», il lato sicuro.
 */
function oblioDelloStudio(studio: StudyInfo, raccolta: RaccoltaChiusura, volumeIds: string[]): boolean {
  let ok = true
  const passo = (punto: string, f: () => void): void => {
    if (!passoProtetto(punto, f)) ok = false
  }
  const serieX = new Set(raccolta.serieUID)
  const postiLiberati = new Set(raccolta.riquadri.map((r) => r.posto))
  const eraMprDiX = state.layout === 'mpr' && state.mprSeriesUID !== null && serieX.has(state.mprSeriesUID)

  // Gesti a metà e storico annulla/ripeti (tutto, anche degli studi rimasti).
  passo('gesti', annullaGesti)
  if (!provaChiusuraStudio.senzaStorico) passo('storico', azzeraStorico)

  // L'allineamento cade solo se lo studio chiuso occupa un riquadro ancorato; i synchronizer si
  // rifanno su `assignment-changed`.
  passo('allineamento', () => {
    const ancore = state.allineamento
    if (!ancore || provaChiusuraStudio.senzaCadutaAllineamento) return
    const tocca = [...ancore].some(([posto, a]) => postiLiberati.has(posto) || serieX.has(a.seriesUID))
    if (tocca) togliAllineamento(undefined, false)
  })

  // Le repere da togliere si decidono **prima** di liberare i riquadri (la sorgente può essere
  // uno di quelli), le misure per mappa.
  const daTogliere = new Set<string>()
  passo('misure', () => {
    const sorgenteLiberata = postiLiberati.has(state.activeViewportId)
    for (const ann of annotation.state.getAllAnnotations()) {
      const uid = ann.annotationUID
      if (!uid) continue
      if (ann.metadata?.toolName === ReferenceLinesTool.toolName) {
        const togli = provaChiusuraStudio.senzaProprietarioRepere ? sorgenteLiberata : proprietariDi(uid)?.has(studio) === true
        if (togli) daTogliere.add(uid)
        continue
      }
      if (misuraDelloStudio(ann, studio)) daTogliere.add(uid)
    }
  })

  // MPR e riquadri.
  passo('riquadri', () => {
    if (state.layout === 'mpr') {
      if (eraMprDiX) {
        cancelMprLoading()
        for (const [posto, uid] of [...state.assignments]) if (serieX.has(uid)) state.assignments.delete(posto)
        state.mprSeriesUID = null
        // Una volta sola, non `exitMpr`, che riassegnerebbe al primo riquadro la serie di X;
        // `setStackLayout` rimostra le assegnazioni superstiti.
        setStackLayout(state.previousLayout)
      } else {
        for (const [posto, uid] of [...state.assignments]) if (serieX.has(uid)) state.assignments.delete(posto)
      }
      return
    }
    for (const r of raccolta.riquadri) liberaRiquadro(r.posto)
    for (const r of raccolta.riquadri) {
      if (r.rimostra !== null) runUi(t('azione.ripristinoSerie'), () => showSeriesInViewport(r.posto, r.rimostra as string))
    }
    // Anche se il riquadro resta vuoto: synchronizer e repere si rifanno senza di lui.
    for (const r of raccolta.riquadri) emettiProtetto('assignment-changed', r.posto, 'chiusura di uno studio, riquadro liberato') // fuori catalogo: punto del registro
  })

  // Misure e repere di X; poi lo stato d'istanza degli strumenti.
  passo('misure tolte', () => { // fuori catalogo: punto del registro
    for (const uid of daTogliere) annotation.state.removeAnnotation(uid)
    // La rimozione mette da parte le voci, ma lo storico è già azzerato: niente può
    // più riportarle, e una voce rimasta terrebbe lo studio chiuso.
    svuotaSospese()
    // Le misure rimaste perdono i valori letti sulle immagini e sui volumi di X.
    if (!provaChiusuraStudio.senzaStatisticheChiuse) {
      togliStatisticheChiuse(raccolta.imageIds, volumeIds)
      ricalcolaProbeRimasti()
    }
  })
  passo('strumenti', () => {
    if (!provaChiusuraStudio.senzaZoomStack) azzeraStatoStrumenti([TG_STACK], true)
    // Fuori dall'MPR il gruppo MPR non serve a nessuno, ma
    // tiene centro del crosshair e zoom dell'ultima MPR, magari di X: si azzera anche lui.
    const fuoriMpr = state.layout !== 'mpr' && !provaChiusuraStudio.senzaMprFuoriLayout
    if (eraMprDiX || fuoriMpr || provaChiusuraStudio.azzeraStrumentiMprSempre) azzeraStatoStrumenti([TG_MPR])
    else if (state.layout === 'mpr') {
      // Nell'MPR di un altro studio il gruppo MPR può tenere
      // ancora lo zoom dell'MPR di X (uscita e rientro su Y), e il centro del crosshair, se è spento,
      // non l'ha riscritto nessuno. Si azzerano quei due: il crosshair acceso è di Y e resta.
      azzeraStatoStrumenti([TG_MPR], true)
      if (!state.crosshairsEnabled) azzeraStatoStrumenti([TG_MPR], false, 'Crosshairs')
    }
    // Il ricalcolo differito delle misure non deve ricordare statistiche di X.
    if (!provaChiusuraStudio.senzaRicalcoliRinnovati) rinnovaRicalcoliDifferiti([TG_STACK, TG_MPR])
  })

  // Passata e miniature.
  passo('passata', () => dimenticaSerieDellaPassata(raccolta.serieUID))
  passo('miniature', () => annullaMiniature(raccolta.imageIds))

  // Volumi, cache immagini, `CacheData`, provider calibrato (svuotato e ripopolato
  // con gli stessi oggetti per gli studi rimasti).
  if (!provaChiusuraStudio.senzaPuliziaPerId) {
    passo('cache', () => {
      dimenticaIdDati(raccolta.imageIds, volumeIds)
      // Manopole `senzaPuliziaCalibrate` e `senzaRipristinoCalibrate`: provider non
      // svuotato, o svuotato senza rimettere le voci degli studi rimasti.
      const rimasti = provaChiusuraStudio.senzaRipristinoCalibrate
        ? []
        : state.studies.filter((s) => s !== studio).flatMap((s) => s.series.flatMap((serie) => serie.imageIds))
      if (!provaChiusuraStudio.senzaPuliziaCalibrate) dimenticaCalibrate(rimasti)
    })
  }

  // Indice, stato e provider di Lastra.
  passo('indice', () => {
    removeStudy(studio)
    dimenticaVociDelProvider(raccolta.imageIds)
    state.studies = getStudies()
    for (const uid of raccolta.serieUID) state.seriesByUID.delete(uid)
  })

  // Avvisi delle serie chiuse.
  passo('avvisi', () => dimenticaAvvisi(raccolta.serieUID, raccolta.imageIds))

  // Card e chip delle cartelle (l'autorizzazione resta fino a «Chiudi»).
  passo('cartelle', () => {
    // Manopola `senzaRilascioRadici`: la cartella resta contata fino a «Chiudi».
    if (provaChiusuraStudio.senzaRilascioRadici) return
    for (const k of raccolta.chiaviLiberate) radiceDiChiave.delete(k)
    const vuote = new Set(raccolta.cartelleSenzaStudi)
    state.loadedDirs = state.loadedDirs.filter((d) => !vuote.has(d))
    // La radice è un percorso che può portare il nome del paziente.
    for (const d of vuote) state.profonditaDisco.delete(d)
    if (state.currentDir !== null && vuote.has(state.currentDir)) state.currentDir = state.loadedDirs.at(-1) ?? null
  })
  const update: StudiesUpdate = { newStudies: [], newSeries: [], touchedSeries: [], completedSeries: [], removedStudies: [studio] }
  emettiProtetto('studies-updated', update, 'chiusura di uno studio, card') // fuori catalogo: punto del registro
  emettiProtetto('scan-progress', undefined, 'chiusura di uno studio, cartelle') // fuori catalogo: punto del registro

  // Per ultimo: le repere si riagganciano dopo la loro rimozione e il reset dello strumento.
  if (!provaChiusuraStudio.senzaRiaggancioFinale) passo('repere', riagganciaRepere)
  return ok
}

/**
 * Gli ingressi sono ammessi solo a lettura dell'avvio riuscita e senza un «Chiudi» in corso o
 * rimasto incompleto. Si controlla prima della chiamata al main e dopo ogni attesa; il rifiuto è
 * silenzioso (gli avvisi dello stato bloccato sono a parte). Una radice già autorizzata dal main e
 * rifiutata qui si revoca, se nessun'altra apertura la usa.
 */
export function ingressoAmmesso(): boolean {
  return ingressoSenzaEsportazione() && !esportazioneRiservata()
}

/**
 * `ingressoAmmesso()` meno l'esportazione: quello che chiede la crocetta. Durante
 * un'esportazione gli ingressi sono spenti, ma chiudere uno studio no: senza questa
 * divisione la crocetta si spegnerebbe da sola per tutta la durata dell'esportazione.
 */
function ingressoSenzaEsportazione(): boolean {
  // Blocco 1 di `closeStudy`: anche durante la chiusura di uno studio, fino al suo esito.
  const inChiusuraStudio = chiusuraStudioInCorso && !provaChiusuraStudio.senzaIngressiInChiusura
  // Manopola `senzaBlocco`: «non confermata» senza stato bloccato, gli ingressi passano.
  const bloccoSaltato = provaChiusuraStudio.senzaBlocco && avvisoFissoAttuale() === t('stato.chiusuraNonConfermata')
  // Manopola `senzaBloccoImmediato`: il blocco aspetta il primo tentativo scaduto.
  const bloccoRimandato = provaChiusuraStudio.senzaBloccoImmediato && chiusuraGlobaleInCorso() && avvisoFissoAttuale() === null
  return (bloccoSaltato || bloccoRimandato || (ingressiAmmessi(statoProtocollo) && !chiusuraGlobaleInCorso())) && !inChiusuraStudio
}

function rifiutaIngresso(root: string | null): void {
  if (root !== null && !rootInUse(root)) void window.api.revokeRoot(root)
  // L'avvio non ancora letto si dice in barra (dopo un primo fallimento c'è già l'altro avviso).
  if (statoProtocollo.sessione === null && avvisoFissoAttuale() === null && document.getElementById('status-msg')?.textContent !== t('stato.avvioRiprovo')) {
    setStatus(t('stato.avvioInAttesa'), 'warn')
  }
  if (esportazioneRiservata()) {
    // L'esportazione tiene spenti gli ingressi fino al suo esito. Il testo è del catalogo e
    // non porta niente dello studio; la riga del registro dice solo il motivo.
    annunciaPrivato(t('errore.esportazioneInCorso'), 'info')
    void window.api.diagMark('apertura rifiutata: esportazione in corso')
    return
  }
  void window.api.diagMark('apertura rifiutata: «Chiudi» in corso o avvio non letto')
}

/**
 * Coda di `apriPercorso` e `apriCartella`: vero se l'apertura prosegue. Dopo un «Chiudi» la radice
 * autorizzata dal main si revoca, salvo che una nuova apertura della stessa la usi.
 */
function aperturaAncoraAmmessa(root: string, myGeneration: number): boolean {
  if (generation !== myGeneration) {
    if (!rootInUse(root)) void window.api.revokeRoot(root)
    return false
  }
  if (!ingressoAmmesso()) {
    rifiutaIngresso(root)
    return false
  }
  return true
}

/** Apre una cartella o la cartella madre del file: stessa pipeline additiva di "Apri". */
export function openPath(dropped: string): Promise<void> {
  return inVolo(() => apriPercorso(dropped))
}

async function apriPercorso(dropped: string): Promise<void> {
  if (!ingressoAmmesso()) return rifiutaIngresso(null)
  const myGeneration = generation
  let root: string
  try {
    root = await window.api.openDroppedPath(dropped)
  } catch (err) {
    // Un rigetto tardivo (stat lento su CD) dopo un "Chiudi" non deve coprire il messaggio
    // della sessione nuova.
    if (generation === myGeneration) setStatus(t('stato.aperturaNonRiuscita', { messaggio: (err as Error).message }), 'warn')
    return
  }
  if (!aperturaAncoraAmmessa(root, myGeneration)) return
  await loadDirectory(root)
}

export function openDirectory(): Promise<void> {
  return inVolo(() => apriCartella())
}

async function apriCartella(): Promise<void> {
  // La finestra di scelta è modale sulla finestra dell'applicazione, quindi una chiusura
  // durante l'attesa è quasi impossibile — ma il main autorizza la cartella scelta **prima**
  // di rispondere: se la generazione è cambiata quell'autorizzazione sopravvivrebbe alla
  // chiusura, e i file di un paziente resterebbero serviti da `dicomfs://` a studio chiuso.
  if (!ingressoAmmesso()) return rifiutaIngresso(null)
  const myGeneration = generation
  const dir = await window.api.openDirectory()
  if (!dir) return
  if (!aperturaAncoraAmmessa(dir, myGeneration)) return
  await loadDirectory(dir)
}

/**
 * Ricerca di "Apri CD" in corso. Su un disco reale il pulsante è stato
 * premuto due volte a dodici secondi di distanza e le due ricerche sono andate in parallelo,
 * sondando lo stesso lettore due volte. Il pulsante in toolbar si disattiva su 'media-search'.
 */
let mediaSearching = false

export function isMediaSearching(): boolean {
  return mediaSearching
}

/**
 * Cerca automaticamente un CD/disco con immagini DICOM e lo apre (stessa pipeline additiva
 * di loadDirectory). Ritenta per qualche secondo per dare tempo al lettore ottico di montare
 * il disco appena inserito: i messaggi intermedi arrivano via onMediaStatus.
 *
 * Con studi già aperti il main chiede se chiuderli o aggiungere il disco al confronto:
 * "Chiudi e apri il disco" passa da `closeAll` come il pulsante, conservando la sola
 * autorizzazione del disco appena trovato.
 */
export function openMedia(): Promise<void> {
  return inVolo(() => apriDisco())
}

async function apriDisco(): Promise<void> {
  if (mediaSearching) {
    setStatus(t('stato.ricercaGiaInCorso'))
    return
  }
  if (!ingressoAmmesso()) return rifiutaIngresso(null)
  setStatus(t('stato.ricercaDisco'))
  void window.api.diagMark('premuto "Apri CD"')
  // La ricerca del disco dura fino a otto secondi e non ha ancora uno scanId da annullare: se
  // l'utente chiude nel frattempo, senza questa guardia il CD verrebbe autorizzato dopo la
  // chiusura e la sidebar ricomincerebbe a popolarsi con quel paziente.
  const myGeneration = generation
  mediaSearching = true
  emit('media-search')
  let res: Awaited<ReturnType<typeof window.api.openMedia>>
  try {
    res = await window.api.openMedia(state.studies.length > 0 || state.scans.size > 0)
  } finally {
    mediaSearching = false
    emit('media-search')
  }
  if (generation !== myGeneration) {
    // Si revoca **solo** il disco appena trovato. Qui c'era `closeAll()`, che nel main fa
    // `allowedRoots.clear()`: durante gli otto secondi di ricerca del disco l'utente fa in
    // tempo a premere "Chiudi" e poi ad aprire un'altra cartella con "Apri", e quel clear
    // revocava anche quella — sidebar popolata e tutte le immagini a 403, per una ricerca di
    // CD che con la cartella aperta non c'entrava nulla.
    // Conserva la radice se è già stata caricata dopo il Chiudi.
    if (res.status === 'found' && !rootInUse(res.root)) {
      void window.api.revokeRoot(res.root)
    }
    return
  }
  if (res.status === 'none') {
    setStatus(t('stato.nessunDisco'), 'warn')
    return
  }
  if (res.status === 'cancelled') {
    setStatus(t('stato.aperturaAnnullata'))
    return
  }
  if (res.status === 'busy') {
    setStatus(t('stato.ricercaGiaInCorso'))
    return
  }
  // Un'esportazione è riservata, il main non ha cercato il disco. «Apri CD» è già spento col
  // suo motivo (`toolbar.ts`) e `ingressoAmmesso()` rifiuta prima della chiamata: questo ramo è il paracadute
  // di una riserva presa nel frattempo. Niente `warn`: finirebbe nel registro con il testo, e il testo è fisso
  // ma l'avviso resterebbe a coprire la barra per tutta l'esportazione.
  if (res.status === 'esportazione') {
    annunciaPrivato(t('errore.esportazioneInCorso'), 'info')
    return
  }
  let replace = res.replace
  if (!res.asked && (state.studies.length > 0 || state.scans.size > 0)) {
    // "Apri CD" premuto ad app vuota, e durante
    // gli otto secondi di ricerca l'utente apre una cartella con "Apri" o trascinandola. La
    // domanda è stata saltata perché all'inizio non c'era niente di aperto; va fatta adesso,
    // prima di aggiungere il disco. Un'apertura additiva non cambia `generation`.
    const azione = await window.api.askMediaAction(res.label)
    if (generation !== myGeneration || azione === 'annulla') {
      if (!rootInUse(res.root)) void window.api.revokeRoot(res.root)
      if (generation === myGeneration) setStatus(t('stato.aperturaAnnullata'))
      return
    }
    replace = azione === 'chiudi'
  }
  // Con un «Chiudi» in corso, `closeAll(res.root)` riceverebbe la sua promessa, partita
  // senza `keepRoot`, e il disco perderebbe l'autorizzazione. Il disco non si apre.
  if (!ingressoAmmesso()) return rifiutaIngresso(res.root)
  if (replace) {
    // La chiusura incrementa `generation` prima del suo primo await: la si legge subito dopo
    // averla avviata, e se al ritorno è cambiata ancora un altro "Chiudi" è arrivato nel mezzo
    // e il disco non va più aperto.
    const chiusura = closeAll(res.root)
    const miaChiusura = generation
    await chiusura
    if (generation !== miaChiusura) {
      if (!rootInUse(res.root)) void window.api.revokeRoot(res.root)
      return
    }
  }
  await loadDirectory(res.root, res.elapsedMs)
}

/**
 * Chiude tutti gli studi: torna allo stato iniziale tra un paziente e l'altro,
 * libera la RAM e revoca l'accesso ai file nel main (privacy).
 *
 * `keepRoot` la usa solo `openMedia` per "Chiudi e apri il disco": il disco appena trovato
 * è già autorizzato e non deve cadere con gli studi che si chiudono. Il main la conserva solo se
 * era già autorizzata.
 */
export function closeAll(keepRoot?: string): Promise<void> {
  // Un solo «Chiudi» corrente. Una seconda pressione mentre il primo aspetta
  // la conferma del main riceve la stessa promessa e non rifà niente. «Chiudi e apri il disco»
  // non arriva qui con un «Chiudi» in corso: `openMedia` lo controlla prima.
  if (chiudiCorrente) return chiudiCorrente
  // Un'esportazione che finisce mentre «Chiudi» lavora si ridice in barra alla fine, dopo «Studio chiuso».
  esportazione.inizioChiusura()
  chiudiCorrente = eseguiChiudi(keepRoot).finally(() => {
    chiudiCorrente = null
    esportazione.fineChiusura()
  })
  return chiudiCorrente
}

/** Il «Chiudi» in corso, fino alla conferma del main. */
let chiudiCorrente: Promise<void> | null = null

/** Un «Chiudi» è in corso: gli ingressi lo aspettano. */
export function chiusuraGlobaleInCorso(): boolean {
  return chiudiCorrente !== null || chiudiInCorso(statoProtocollo)
}

async function eseguiChiudi(keepRoot?: string): Promise<void> {
  // Blocco e operazione nuova prima di tutto il resto, se la sessione è già
  // nota; altrimenti dopo il lavoro locale, a lettura dell'avvio riuscita. Se un «Chiudi»
  // precedente è rimasto senza conferma, `iniziaChiudi` rifiuta e si riprende la **sua**
  // operazione.
  iniziaChiudi(statoProtocollo, crypto.randomUUID())
  // Prima di qualunque await, e prima di tutto ciò che può sollevare: le attese di apertura
  // confrontano questa generazione al ritorno.
  generation++

  // Tutto il lavoro locale, dal primo annuncio alle memorie svuotate, è protetto:
  // qualunque cosa sollevi, la chiamata al main parte comunque e lo sblocco chiede che sia
  // arrivato in fondo.
  let errore: unknown = null
  let rimasto: ReturnType<typeof inventarioMemorie> | null = null
  try {
    rimasto = lavoroLocaleDiChiudi()
  } catch (e) {
    errore = e
  }
  const riuscito = errore === null
  // Chiusura incompleta: lo stato locale non è più affidabile; l'avviso prevale su tutti.
  if (!riuscito) {
    impostaAvvisoFisso(2, t('stato.chiusuraIncompleta'))
    copriDati()
  }

  // L'1×1 si ricostruisce in ogni caso, **dopo** la
  // risposta del main: il ritorno all'1×1 azzera per caso lo stato globale del
  // gesto, e anticiparlo nel blocco sincrono toglieva al passo `CHIUSURA-DATI-ROSSO-GESTO` la
  // possibilità di vedere spenta la regola vera. Se la ricostruzione fallisce
  // dopo la conferma, la chiusura diventa incompleta (lo schermo fa parte dello sblocco).
  try {
    if (!chiudiInCorso(statoProtocollo)) {
      await preparaProtocollo()
      iniziaChiudi(statoProtocollo, crypto.randomUUID())
    }
    await mandaChiudi(keepRoot, riuscito, rimasto)
    // «Chiudi» non azzera l'esportazione, che il main interrompe e conclude con il suo esito
    // terminale; la fotografia è la rete di sicurezza se quell'evento è arrivato prima del ritorno.
    void esportazione.riallinea()
  } finally {
    try {
      setStackLayout('1x1')
      emit('studies-changed')
    } catch (e) {
      errore ??= e
      smontaggioFallitoDopo(statoProtocollo)
      impostaAvvisoFisso(2, t('stato.chiusuraIncompleta'))
      copriDati()
    }
  }
  if (errore !== null) throw errore
  setStatus(t('stato.studioChiuso'))
}

async function mandaChiudi(
  keepRoot: string | undefined,
  riuscito: boolean,
  rimasto: ReturnType<typeof inventarioMemorie> | null
): Promise<void> {
  if (richiestaChiudiCorrente(statoProtocollo) !== null) {
    esitoSmontaggio(statoProtocollo, riuscito)
    // Smontaggio fallito: niente inventario, e il main non scrive la riga delle memorie.
    const memorie =
      rimasto === null
        ? undefined
        : {
            naturalizzate: rimasto.naturalizzate,
            byte: rimasto.byteCacheData,
            calibrate: rimasto.calibrate,
            volumi: rimasto.volumi,
            heapMB: rimasto.heapMB
          }
    // Si rimanda la **stessa** operazione finché il main non la conferma; il main
    // revoca al più una volta per operazione, quindi il reinvio non revoca due volte.
    // Stato bloccato: dal primo tentativo senza conferma
    // l'avviso resta fisso in barra; allo sblocco si toglie e il registro dice dopo quanti invii.
    // A pubblicazione in corso il main aspetta il `rename` prima di rispondere.
    const inizio = performance.now()
    const invii = await confermaChiudi(
      statoProtocollo,
      (comando) => window.api.closeAll(keepRoot, memorie, comando),
      (tentativo) => {
        void window.api.diagMark(`«Chiudi» non confermato dal main (tentativo ${tentativo})`)
        const inPubblicazione = esportazione.vista().evento?.fase === 'in-pubblicazione'
        impostaAvvisoFisso(1, t(avvisoChiudiNonConfermato(inPubblicazione, performance.now() - inizio)))
      }
    )
    if (togliAvvisoFisso(1)) void window.api.diagMark(`CHIUSURA confermata dopo ${invii} tentativi`) // fuori catalogo: riga del registro
  }
}

/** Il lavoro locale di «Chiudi», tutto: sessione dei dati, scansioni, smontaggio, memorie. */
function lavoroLocaleDiChiudi(): ReturnType<typeof inventarioMemorie> {
  // Prima di tutto il resto. Da qui il loader e gli anelli rifiutano ogni chiave della
  // sessione che si chiude, comprese le letture già in volo quando tornano.
  chiudiSessioneDati()
  // Nessun esito di referto già chiesto arriva più in barra; la chiusura di uno
  // studio in corso, se c'era, finisce qui (le sue continuazioni vedono la generazione cambiata).
  if (!provaChiusuraStudio.senzaInvalidaInChiudi) invalidaRichiesteReferto()
  chiusuraStudioInCorso = false
  void window.api.diagMark('premuto "Chiudi"')
  // Prima di qualunque await: le scansioni in corso vanno dimenticate subito, o i lotti
  // già in volo ripopolano gli studi appena chiusi — quelli di un altro paziente.
  // Gli ingressi in volo della sessione che si chiude non tengono spenta la crocetta della nuova.
  ingressiInVolo.svuota()
  ingressiMpr.svuota()
  radiceDiChiave.clear()
  const running = [...activeScans]
  activeScans.clear()
  state.scans.clear()
  for (const id of running) {
    void window.api.cancelScan(id)
    // Chi sta aspettando quella scansione va sbloccato qui: annullata, dal main non arriverà
    // più alcun lotto finale.
    resolveScanEnd(id, {
      scanId: id,
      scanned: 0,
      found: 0,
      unreadableFiles: 0,
      unreadableDirs: 0,
      cancelled: true,
      usedDicomdir: false
    })
  }
  // Annuncio protetto, un ascoltatore che solleva non salta lo smontaggio.
  // fuori catalogo: punto del registro diagnostico
  emettiProtetto('scan-progress', undefined, 'Chiudi, scansioni annullate')
  return smontaggioLocale()
}

/** Il lavoro locale di «Chiudi»: smontaggio e memorie svuotate; ciò che ne resta. */
function smontaggioLocale(): ReturnType<typeof inventarioMemorie> {
  // Prima di sganciare i viewport: gesti di misura a metà e storico annulla/ripeti tengono le
  // misure del paziente che si chiude.
  chiudiGestiEStorico()
  teardownViewports()
  // Prima di svuotare la cache: una passata ancora viva continuerebbe a leggere dal disco del
  // paziente appena chiuso, e a ripopolare la cache che stiamo per svuotare.
  resetSeriesPasses()
  // Stesso motivo, altri due lettori che la passata di serie non copre. Le anteprime in volo
  // (fino a quattro) rimettevano l'immagine in cache **dopo** purgeCache e tenevano occupata la
  // testina sul disco del paziente appena chiuso; il caricamento di un volume MPR continuava a
  // leggerne la serie intera, che su un CD sono decine di secondi di lettura per una
  // ricostruzione che nessuno vedrà più.
  cancelPendingThumbnails()
  cancelMprLoading()
  annotation.state.removeAllAnnotations()
  // La rimozione annuncia ogni annotazione e la voce se ne va con lei; si svuota lo
  // stesso, perché una voce rimasta senza annotazione non deve sopravvivere alla sessione.
  svuotaAppartenenza()
  cache.purgeCache()
  // `purgeCache` svuota immagini e volumi, non i metadati naturalizzati (con i pixel
  // compressi) né il provider calibrato. La riga del registro conta ciò che resta: zeri.
  const chiusi = [...state.seriesByUID.values()].flatMap((s) => s.imageIds)
  svuotaMemorie()
  const rimasto = inventarioMemorie(chiusi)

  state.studies = []
  state.seriesByUID.clear()
  state.assignments.clear()
  state.currentDir = null
  state.loadedDirs = []
  state.profonditaDisco.clear()
  state.mprSeriesUID = null
  state.seriesLoad = null
  resetIndex()
  clearStudies()
  resetLoadErrorWarnings()
  setPrimaryTool(null)
  return rimasto
}
