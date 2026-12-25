import {
  cache,
  CONSTANTS,
  Enums,
  eventTarget,
  setVolumesForViewports,
  volumeLoader,
  type Types
} from '@cornerstonejs/core'
import { CrosshairsTool, ToolGroupManager } from '@cornerstonejs/tools'
import type { SeriesInfo } from '../types'
import { estimateVolumetric, immaginiMpr, referenceInstance } from '../dicom/organize'
import { ENGINE_ID, getEngine } from './engine'
import { cancelVolumeLoadSafely } from './cs-compat'
import {
  buildCells,
  focusCell,
  MPR_IDS,
  setActiveViewport,
  setStackLayout,
  stackViewportIds,
  teardownViewports
} from './layout'
import { emit, getSeries, on, setStatus, state } from './state'
import { ensureSeriesLoaded } from './series-loader'
import { numeroSessione, provaChiusura } from './sessione-dati'
import { applyCrosshairs, TG_MPR } from './tools'
import { attachOverlays } from '../ui/overlays'
import { avviaGestiMpr, diagMpr, interrompiGestoMpr, registraAmbienteMpr } from './diagnostica-mpr'
import { generazioneGrafica, incidenteInCorso, limiteTexture3D, nomeSistema } from './scheda'
import { statoInvio } from './invio-blocchi'
import {
  annullaTentativo,
  avanzaTentativo,
  installaTentativi,
  prendiTentativo,
  seguiTentativo,
  tentativoInCorso,
  tentativoSu,
  tentativoVivo,
  volumeSullaScheda
} from './tentativo-mpr'
import { senzaIndirizzi } from '../../../shared/percorso-registro'
import { linguaCorrente, t, tn } from '../../../shared/testi'
import { OperazioniInVolo } from './operazioni'

const ORIENTATIONS: Record<string, Enums.OrientationAxis> = {
  'mpr-axial': Enums.OrientationAxis.AXIAL,
  'mpr-sagittal': Enums.OrientationAxis.SAGITTAL,
  'mpr-coronal': Enums.OrientationAxis.CORONAL
}

const ORIENTATION_LABELS: Record<string, string> = {
  'mpr-axial': t('mpr.etichetta.assiale'),
  'mpr-sagittal': t('mpr.etichetta.sagittale'),
  'mpr-coronal': t('mpr.etichetta.coronale')
}

/** Il nome del piano dentro una frase («Piano sagittale in primo piano»): voce propria, non il minuscolo dell'etichetta. */
const NOMI_PIANO: Record<string, string> = {
  'mpr-axial': t('mpr.piano.assiale'),
  'mpr-sagittal': t('mpr.piano.sagittale'),
  'mpr-coronal': t('mpr.piano.coronale')
}

/**
 * L'id porta il numero di sessione: lo stesso UID riaperto dopo «Chiudi» ha un id
 * nuovo, e non può ricevere il volume, né la creazione ancora in corso, della sessione chiusa.
 */
export function volumeIdFor(seriesUID: string): string {
  if (provaChiusura.senzaVolumi) return `vol-${seriesUID}`
  return `vol-${numeroSessione()}-${seriesUID}`
}

/**
 * Volume di cui è in corso il caricamento progressivo. Serve solo a poterlo fermare: `load()`
 * ritorna subito e le letture proseguono per conto loro, quindi senza tenerne il riferimento
 * non c'è più nessuno che possa dire a quel caricamento di smettere.
 */
let volumeInCaricamento: Types.IImageVolume | null = null

/**
 * Ferma il caricamento del volume MPR eventualmente in corso.
 *
 * `volume.load()` mette in coda la lettura dell'**intera serie**: su un CD sono decine di
 * secondi di testina occupata. Uscendo dall'MPR o chiudendo lo studio quelle letture
 * proseguivano fino in fondo — per una ricostruzione che nessuno guarderà più, e nel caso della
 * chiusura sul disco di un paziente appena chiuso, rimettendo per giunta le immagini in cache
 * subito dopo `purgeCache()`. È lo stesso principio già applicato alla scansione e alla passata
 * di serie: la testina è la risorsa scarsa, e chi non serve più la lascia.
 */
export function cancelMprLoading(): void {
  if (tentativoInCorso()) void window.api.misuraGrafica('uscita')
  annullaTentativo()
  const volume = volumeInCaricamento
  volumeInCaricamento = null
  if (!volume) return
  cancelVolumeLoadSafely(volume)
}

/**
 * True quando il "no" di una stima è definitivo, cioè poggia su un fatto che il DICOMDIR
 * conosce esattamente (il numero di immagini della serie, o un campione multiframe): leggere
 * l'intera serie non potrebbe cambiarlo, e sarebbero decine di secondi di lettura per nulla.
 * Su ogni altro "no" — passo sconosciuto, strato stimato spesso — la serie si legge davvero.
 */
function seriesJudgementIsFinal(series: SeriesInfo): boolean {
  if (series.geometry === 'none') return false
  const stima = estimateVolumetric(referenceInstance(series.instances), series.instances.length)
  return !stima.ok && stima.sure === true
}

/**
 * Monta i tre viewport dell'MPR (blocco sincrono di `enterMpr`, estratto senza
 * cambiarne una riga): smonta il layout corrente, imposta lo stato, costruisce le celle e
 * registra i viewport nel gruppo MPR. Restituisce il motore per le attese che seguono.
 */
function montaViewportMpr(seriesUID: string): ReturnType<typeof getEngine> {
  teardownViewports()
  state.layout = 'mpr'
  state.mprSeriesUID = seriesUID
  // Ogni ingresso parte a piano sottile: il MIP è uno stato dei tre viewport, che qui nascono
  // nuovi, e un badge lasciato acceso dalla volta prima mentirebbe. Senza emit: un
  // `mip-changed` qui farebbe comparire segmento MIP e crosshair in toolbar prima che i volumi
  // siano sui viewport; la toolbar si aggiorna
  // al `layout-changed` di fine ingresso.
  state.mipThicknessMm = null
  // Ogni ingresso parte a tre piani: entrando in una serie nuova la si
  // vuole vedere per intero.
  state.mprFocusedViewportId = null

  const elements = buildCells(MPR_IDS, 'mpr', ORIENTATION_LABELS)
  const engine = getEngine()
  const tg = ToolGroupManager.getToolGroup(TG_MPR)

  engine.setViewports(
    MPR_IDS.map((id) => ({
      viewportId: id,
      type: Enums.ViewportType.ORTHOGRAPHIC,
      element: elements.get(id) as HTMLDivElement,
      defaultOptions: {
        orientation: ORIENTATIONS[id],
        background: [0, 0, 0] as Types.Point3
      }
    }))
  )

  for (const id of MPR_IDS) {
    tg?.addViewport(id, ENGINE_ID)
    attachOverlays(id)
    elements.get(id)?.closest('.cell')?.classList.add('has-image')
  }
  // Conteggio dei gesti per il registro diagnostico
  avviaGestiMpr([...elements.values()])
  return engine
}

/**
 * Compone il messaggio di fine ingresso, quando il volume è sulla scheda o non può arrivarci per intero:
 * gli avvisi vanno tutti nel messaggio finale, composti. Non chiama `setStatus`.
 */
function messaggioMprAttiva(series: SeriesInfo, seriesUID: string, mancanti: number): { testo: string; warn: boolean } {
  const ricostruita = getSeries(seriesUID) ?? series
  const avvisi: string[] = []
  if (mancanti > 0) avvisi.push(tn('mpr.incompleta', mancanti, { totale: immaginiMpr(ricostruita).length }))
  // I centri delle slice sono al posto giusto, ma fra un piano e l'altro c'è interpolazione:
  // chi guarda un piano sfilacciato deve sapere che è la serie, non un difetto del programma.
  // L'overlay dei tre riquadri lo ripete finché l'MPR resta aperta (`ui/overlays.ts`).
  if (ricostruita.mprQuality === 'coarse') {
    avvisi.push(t('mpr.avviso.bassaRisoluzione', { nota: ricostruita.mprNote ?? t('mpr.avviso.stratoSpesso') }))
  }
  // Le immagini escluse restano nella pila: senza dirlo, chi cerca nei tre piani una lesione che sta
  // in una di quelle la crederebbe assente. Se la serie è anche grezza lo dice già la nota qui sopra.
  if (ricostruita.mprTratto && ricostruita.mprQuality !== 'coarse') {
    avvisi.push(t('mpr.avviso.tratto', { n: ricostruita.mprTratto.quante, totale: ricostruita.imageIds.length }))
  }
  // Una slice persa per un errore di lettura non altera il passo fra quelle rimaste: la
  // ricostruzione esce regolare e non c'è modo di accorgersene guardandola.
  if (ricostruita.sourceLossy) {
    avvisi.push(t('mpr.avviso.fileNonLetti'))
  }
  if (mancanti > 0) return { testo: avvisi.join('; '), warn: true }
  if (avvisi.length > 0) {
    return { testo: t('mpr.attivaConAvvisi', { serie: series.seriesDescription, avvisi: avvisi.join('; ') }), warn: true }
  }
  return { testo: t('mpr.attiva', { serie: series.seriesDescription }), warn: false }
}

/**
 * Ingressi in MPR in volo: la chiusura di uno studio è spenta finché un
 * `enterMpr` non è uscito, da qualunque strada. «Chiudi» li svuota.
 */
export const ingressiMpr = new OperazioniInVolo(() => {
  try {
    emit('attivita-changed')
  } catch (e) {
    console.error('attivita-changed:', e)
  }
})

/**
 * Scioglie i volumi MPR delle **altre** serie. Le immagini legate a un volume Cornerstone non le
 * sfratta mai, e il volume da solo non se ne va: fino alla 1.3.9 ogni serie vista in MPR restava a
 * occupare il suo posto nel tetto da 1 GB, e dopo sei o sette serie di una TC vera le immagini nuove
 * erano tutte rifiutate, con tre piani grigi e «MPR attiva» in barra. Sciolto il
 * volume, le sue immagini restano in memoria ma tornano sfrattabili: rientrare in quella serie non
 * rilegge il disco, se nel frattempo il posto non è servito ad altro. Va chiamata a viewport MPR
 * precedenti già smontati. Un volume ancora in creazione non ha oggetto e si salta.
 */
// CS-AGGANCIO(60): `decacheIfNecessaryUntilBytesAvailable` e `isCacheable` saltano le immagini con `sharedCacheKey`, che solo `_decacheVolume` toglie — verifica: `core` `cache/cache.js`
/**
 * Un volume già costruito si riusa solo se ha ancora in memoria tutte le sue immagini.
 * CS-AGGANCIO(64): le immagini lette dopo la nascita del volume non sono legate (Cornerstone lega al volume
 * solo quelle già in memoria quando nasce), e fuori dall'MPR la memoria le sfratta scorrendo altre serie; il
 * volume resta con `loadStatus.loaded` vero e `load()` esce subito senza rileggere niente, quindi al rientro i
 * voxel mancanti restano vuoti, senza avviso. Né si riusa un volume non caricato per intero: l'uscita a lettura
 * in corso lo segna `cancelled`, Cornerstone non lo azzera mai, e riusato `successCallback` esce a ogni fetta
 * (`MPR-TETTO-PARZIALE`). Rifarlo costa poco: le immagini già in memoria si legano al volume nuovo e non si
 * rileggono. Dalla 1.4.1 non basta nemmeno che sia letto: deve essere arrivato per intero sulla scheda di adesso.
 */
function volumeRiusabile(volumeId: string): boolean {
  const volume = cache.getVolume(volumeId) as (Types.IImageVolume & { loadStatus?: { loaded?: boolean } }) | undefined
  if (!volume) return false
  return volumeSullaScheda(volumeId) && volume.loadStatus?.loaded === true && volume.imageIds.every((id) => cache.isLoaded(id))
}

/** Un volume letto o inviato a metà non si riusa: a riquadri smontati se ne va, e le sue immagini restano in memoria. */
export function sciogliVolumiIncompleti(): void {
  for (const volume of cache.getVolumes() as Array<Types.IImageVolume | undefined>) {
    if (volume && !volumeRiusabile(volume.volumeId)) cache.removeVolumeLoadObject(volume.volumeId)
  }
}

function sciogliAltriVolumi(volumeId: string): void {
  for (const volume of cache.getVolumes() as Array<Types.IImageVolume | undefined>) {
    if (volume && volume.volumeId !== volumeId) cache.removeVolumeLoadObject(volume.volumeId)
  }
}

/**
 * Entra in modalità MPR per una serie volumetrica.
 *
 * Il controllo sta **qui dentro** e non nella UI, perché le vie per arrivarci sono più d'una:
 * pulsante della barra strumenti e chiamata diretta (fino alla 1.3.0 anche il doppio clic sulla
 * voce della sidebar, tolto nella 1.3.5).
 */
/** Le manopole dell'autorun per l'MPR, tutte spente in produzione. */
export const provaMpr = {
  /** Nessuna stima del volume prima dell'ingresso, per provare la rete di sicurezza. */
  senzaStima: false,
  /** Nessun controllo del limite della scheda: il rosso di `GPU-LIMITE3D`. */
  senzaLimite3D: false,
  /** Il rosso di `GPU-SERIE-CRESCIUTA`: un volume nato con le immagini di prima passa per buono. */
  senzaRifare: false
}

/**
 * Quanta memoria chiederà il volume di `immagini`: byte di un'immagine già in cache
 * per il numero di immagini, come `MPR-VOLUMI`; se nessuna è in cache, righe × colonne × byte per
 * campione dall'header, a 4 byte se il rescale non è intero (il loader le scala in `Float32Array`).
 * Zero se non si sa: allora non si rifiuta.
 */
export function stimaByteVolume(serie: SeriesInfo, immagini: readonly string[]): number {
  for (const id of immagini) {
    const n = cache.getImage(id)?.sizeInBytes
    if (typeof n === 'number' && n > 0) return n * immagini.length
  }
  const rif = serie.instances.find((i) => (i.rows ?? 0) > 0 && (i.columns ?? 0) > 0)
  if (!rif?.rows || !rif.columns) return 0
  const nonIntero = serie.instances.some((i) => (i.rescaleSlope ?? 1) % 1 !== 0 || (i.rescaleIntercept ?? 0) % 1 !== 0)
  const perCampione = nonIntero ? 4 : Math.max(1, Math.ceil((rif.bitsAllocated ?? 16) / 8))
  return rif.rows * rif.columns * perCampione * immagini.length
}

/** Byte in parole per la barra: «2,4 GB» («2.4 GB» in inglese), «850 MB». */
function inGbOMb(byte: number): string {
  const gb = byte / 1024 ** 3
  return gb >= 1 ? `${linguaCorrente() === 'it' ? gb.toFixed(1).replace('.', ',') : gb.toFixed(1)} GB` : `${Math.round(byte / 1024 ** 2)} MB`
}

/**
 * La rete di sicurezza del controllo di memoria all'ingresso, per un volume entrato in MPR oltre la memoria (stima a
 * zero o sbagliata, memoria occupata da altro). CS-AGGANCIO(63): Cornerstone 5.19.6 lega al volume
 * (`sharedCacheKey`) solo le immagini già in memoria quando il volume nasce (`_putVolumeCommon`), e i due casi vanno
 * diversi. Legate e memoria piena: ogni immagine nuova del volume è rifiutata con `CACHE_SIZE_EXCEEDED`. Lette dopo,
 * e quindi non legate: la memoria le sfratta in silenzio, le più vecchie per prime, anche quelle del volume appena
 * costruito, e il volume ne perde i voxel (`createImageVolumeVoxelManager` li legge dalla cache). Si ascoltano tutti
 * e due: un'immagine del volume montato rifiutata o tolta dalla memoria mentre l'MPR è aperta, nella stessa
 * sessione, si dice una volta per ingresso. Le rimozioni di Lastra (uscita dall'MPR, «Chiudi», chiusura di uno
 * studio) avvengono a riquadri MPR già smontati o a sessione chiusa, e non passano le guardie.
 */
let memoriaPienaDetta = false
let reteInstallata = false
let sessioneRete = -1
function installaRete(): void {
  sessioneRete = numeroSessione()
  memoriaPienaDetta = false
  if (reteInstallata) return
  reteInstallata = true
  const suImmaginePersa = (evento: Event): void => {
    if (memoriaPienaDetta || state.layout !== 'mpr' || state.mprSeriesUID === null || numeroSessione() !== sessioneRete) return
    const imageId = (evento as CustomEvent<{ imageId?: string }>).detail?.imageId
    const volume = cache.getVolume(volumeIdFor(state.mprSeriesUID))
    if (typeof imageId !== 'string' || !volume?.imageIds.includes(imageId)) return
    memoriaPienaDetta = true
    setStatus(t('mpr.memoriaPiena'), 'warn')
  }
  eventTarget.addEventListener(Enums.Events.CACHE_SIZE_EXCEEDED, suImmaginePersa)
  eventTarget.addEventListener(Enums.Events.IMAGE_CACHE_IMAGE_REMOVED, suImmaginePersa)
}

export async function enterMpr(seriesUID: string): Promise<void> {
  const op = ingressiMpr.entra()
  try {
    await entraInMpr(seriesUID)
  } finally {
    ingressiMpr.esce(op)
  }
}

/**
 * Il rifiuto d'ingresso, con le stesse parole per ogni strada: la barra tronca le frasi lunghe, e
 * conta che si legga il perché.
 */
function rifiutaIngresso(serie: SeriesInfo): void {
  setStatus(t('mpr.nonRicostruibile', { motivo: serie.mprNote ?? t('mpr.geometriaNonRegolare') }), 'warn')
}

/**
 * Rifiuta la serie il cui volume supera, su uno dei tre lati, ciò che la scheda regge in una texture 3D. La profondità
 * è il numero di immagini che andrebbero nel volume, non quello della serie.
 */
function rifiutaOltreIlLimite(serie: SeriesInfo): boolean {
  const massimo = limiteTexture3D()
  const n = immaginiMpr(serie).length
  if (n > massimo) {
    setStatus(t('mpr.troppeImmagini', { n, massimo, sistema: nomeSistema() }), 'warn')
    return true
  }
  const rif = serie.instances.find((i) => (i.rows ?? 0) > 0 && (i.columns ?? 0) > 0)
  const [colonne, righe] = [rif?.columns ?? 0, rif?.rows ?? 0]
  if (Math.max(colonne, righe) > massimo) {
    setStatus(t('mpr.immaginiTroppoGrandi', { colonne, righe, massimo, sistema: nomeSistema() }), 'warn')
    return true
  }
  return false
}

/** Ingressi chiesti, e l'ultimo che si è preso i tre piani: uno più vecchio, tornato da una lettura lunga, si ritira. */
let richieste = 0
let ultimaMontata = 0

/** Il messaggio che la barra mostra o ha mostrato per ultimo, e quando è arrivato. */
let ultimoInBarra = ''
let ultimoInBarraMs = 0
let promemoria: ReturnType<typeof setInterval> | null = null

/**
 * La barra lascia un messaggio informativo per 8 secondi, e da un CD un volume ne chiede di più: finché si carica, il
 * messaggio si rinnova. Un altro messaggio (il MIP, un avviso) prevale per il suo tempo, poi il caricamento torna: i tre
 * piani hanno ancora zone vuote, e a dirlo è solo la barra. Resta sopra l'avviso di memoria piena, che ne dice la causa.
 */
function tieniInBarraIlCaricamento(): void {
  if (promemoria) clearInterval(promemoria)
  promemoria = setInterval(() => {
    if (tentativoInCorso()) {
      const caricamento = t('mpr.caricamentoVolume')
      const attesa = ultimoInBarra === caricamento ? 5000 : 8000
      if (!memoriaPienaDetta && performance.now() - ultimoInBarraMs >= attesa) setStatus(caricamento)
    } else if (promemoria) {
      clearInterval(promemoria)
      promemoria = null
    }
  }, 1000)
}

/** Da chiamare una volta all'avvio: la scheda che non risponde riporta alle pile. */
export function initMpr(): void {
  on('status', (messaggio) => {
    ultimoInBarra = (messaggio as { message: string }).message
    ultimoInBarraMs = performance.now()
  })
  installaTentativi((tentativo, motivo) => {
    const invio = statoInvio(tentativo.volumeId)
    diagMpr('MPR-INTERROTTA', { motivo, blocchi: invio?.blocchi, attesaMassimaMs: invio?.attesaMassimaMs, mancanti: invio?.mancanti })
    void window.api.misuraGrafica('interrotta')
    exitMpr()
    setStatus(t('mpr.interrotta'), 'warn')
  })
}

/**
 * Un volume in costruzione non si può togliere dalla memoria, e chi lo richiede riceve la costruzione di prima: se
 * intanto la serie è cresciuta sarebbe un volume con meno immagini, dato per completo. Allora si rifà.
 */
async function creaVolume(volumeId: string, immagini: () => string[], voluto: () => boolean): Promise<Types.IImageVolume> {
  const crea = (): Promise<Types.IImageVolume> => volumeLoader.createAndCacheVolume(volumeId, { imageIds: immagini() })
  const volume = await crea()
  const attese = new Set(immagini())
  if (provaMpr.senzaRifare || !voluto() || (volume.imageIds.length === attese.size && volume.imageIds.every((id) => attese.has(id)))) return volume
  cache.removeVolumeLoadObject(volumeId)
  return crea()
}

async function entraInMpr(seriesUID: string): Promise<void> {
  const series = getSeries(seriesUID)
  // A scheda video caduta non c'è dove montare i tre piani.
  if (!series || incidenteInCorso()) return
  const grafica = generazioneGrafica()
  const richiesta = ++richieste
  // Un ingresso appartiene alla sessione in cui è nato. Dopo «Chiudi» non scrive più
  // in barra e non tocca il layout, nemmeno se lo stesso UID è stato riaperto nel frattempo.
  const miaSessione = numeroSessione()
  const sessioneChiusa = (): boolean => !provaChiusura.senzaSessioneMpr && numeroSessione() !== miaSessione
  if (series.complete === false) {
    setStatus(t('mpr.serieInCaricamento'), 'warn')
    return
  }

  // Con l'indice ricavato dal DICOMDIR la geometria è **stimata** da un solo header di
  // campione: il numero di slice è quello vero, ma il passo effettivo fra una e l'altra e la
  // sua regolarità richiedono ImagePositionPatient di tutte. Una stima non è un giudizio,
  // quindi non si entra sulla stima: si legge la serie e si ricalcola sui dati veri.
  // È qui che la passata di serie si ripaga — la lettura che serve all'MPR è la stessa che
  // riempie la cache delle immagini: una lettura, due risultati.
  if (series.geometry !== 'full') {
    if (!series.isVolumetric && series.mprNote !== undefined && seriesJudgementIsFinal(series)) {
      rifiutaIngresso(series)
      return
    }
    setStatus(t('mpr.letturaSerie', { serie: series.seriesDescription, n: series.imageIds.length }), 'info', true)
    const completata = await ensureSeriesLoaded(series)
    // Caduta la scheda durante la lettura, in MPR non si entra: potrebbe rifarlo, e la barra è del recupero.
    if (sessioneChiusa() || ultimaMontata > richiesta || generazioneGrafica() !== grafica) return
    if (!completata) {
      setStatus(t('mpr.annullata'), 'warn')
      return
    }
    // La serie si rilegge dall'indice invece di fidarsi del riferimento catturato prima
    // dell'attesa: la lettura dura decine di secondi e in quel tempo l'utente può aver chiuso
    // tutto, e allora questa serie non esiste più.
    const dopo = getSeries(seriesUID)
    if (!dopo) return
    if (dopo.geometry !== 'full') {
      setStatus(t('mpr.geometriaIncompleta', { serie: dopo.seriesDescription }), 'warn')
      return
    }
    if (!dopo.isVolumetric) {
      // Il giudizio vero ha smentito la stima: non si entra, e si dice il motivo.
      rifiutaIngresso(dopo)
      return
    }
  }

  if (!series.isVolumetric) {
    rifiutaIngresso(series)
    return
  }
  const attuale = getSeries(seriesUID) ?? series
  // Il limite della scheda viene prima di tutto e vale anche per un volume già costruito: oltre, la texture non nasce
  // e i tre piani escono grigi.
  if (!provaMpr.senzaLimite3D && rifiutaOltreIlLimite(attuale)) return
  // Un volume che non sta nella memoria delle immagini non entra, e lo si dice **prima** di
  // smontare i riquadri. Un volume già costruito e ancora intero c'è già stato: non si ricontrolla.
  if (!provaMpr.senzaStima && !volumeRiusabile(volumeIdFor(seriesUID))) {
    const stima = stimaByteVolume(attuale, immaginiMpr(attuale))
    const tetto = cache.getMaxCacheSize()
    if (stima > tetto) {
      setStatus(t('mpr.troppoGrande', { volume: inGbOMb(stima), tetto: inGbOMb(tetto) }), 'warn')
      return
    }
  }
  installaRete()
  const engine = montaViewportMpr(seriesUID)
  ultimaMontata = richiesta
  const volumeId = volumeIdFor(seriesUID)
  const tentativo = prendiTentativo(seriesUID, volumeId)
  void window.api.misuraGrafica(null)

  // Costruire il volume di una serie che sta su un CD dura secondi, e in quel tempo l'utente
  // può aver chiuso lo studio o scelto un'altra serie. `closeAll` azzera layout e mprSeriesUID,
  // un secondo enterMpr cambia il secondo: confrontarli dice se questa ricostruzione è ancora
  // quella attesa. Senza il controllo si proseguiva su viewport già distrutti da
  // teardownViewports, annunciando alla UI un MPR inesistente — barra strumenti e sidebar in
  // modalità MPR sopra un layout 1x1 vuoto. Il tentativo distingue anche due ingressi sulla stessa serie.
  const superato = (): boolean => !provaChiusura.senzaSessioneMpr && !tentativoVivo(tentativo)
  const stillWanted = (): boolean => !sessioneChiusa() && !superato() && state.layout === 'mpr' && state.mprSeriesUID === seriesUID

  try {
    sciogliAltriVolumi(volumeId)
    // A riquadri smontati: un volume che ha perso immagini si rifà, e le rilegge.
    if (cache.getVolume(volumeId) && !volumeRiusabile(volumeId)) cache.removeVolumeLoadObject(volumeId)
    let volume = cache.getVolume(volumeId)
    if (!volume) {
      setStatus(t('mpr.caricamentoVolume'))
      tieniInBarraIlCaricamento()
      volume = await creaVolume(volumeId, () => immaginiMpr(getSeries(seriesUID) ?? series), stillWanted)
    }
    if (!stillWanted()) {
      // Nato dopo che nessuno lo voleva più: in memoria terrebbe legate le sue immagini. Se un ingresso più nuovo aspetta
      // lo stesso volume, è suo.
      if (!tentativoSu(volumeId) && cache.getVolume(volumeId) === volume) cache.removeVolumeLoadObject(volumeId)
      return
    }
    // Caricamento progressivo: le ricostruzioni compaiono mentre le slice arrivano.
    // Il riferimento va tenuto prima di avviare: `load()` ritorna subito e da qui in poi
    // l'unico modo di fermare la lettura è `cancelMprLoading()`.
    volumeInCaricamento = volume
    registraAmbienteMpr(volume)
    volume.load((...args: unknown[]) => {
      const esito = args[0] as { framesProcessed?: number; totalNumFrames?: number }
      if (esito.framesProcessed === esito.totalNumFrames) avanzaTentativo()
    })

    await setVolumesForViewports(engine, [{ volumeId }], [...MPR_IDS])
    if (!stillWanted()) return
    // I crosshair si accendono **dopo** i volumi: le loro annotazioni nascono leggendo le
    // camere dei viewport, e prima di setVolumesForViewports non c'è nulla da leggere.
    applyCrosshairs()
    engine.renderViewports([...MPR_IDS])
    seguiTentativo(tentativo, volume, (mancanti) => finito(series, seriesUID, mancanti))
  } catch (err) {
    // teardownViewports() è già passato: senza un ripiego esplicito restano tre riquadri vuoti
    // e la barra ferma su "Caricamento volume MPR in corso…" per sempre, perché i chiamanti
    // invocano enterMpr con `void` e nessuno raccoglie il rigetto.
    // A sessione chiusa la creazione revocata rigetta con un errore ordinario (il loader del
    // volume prosegue su metadati svuotati): non è un MPR non riuscito, è uno studio chiuso.
    if (sessioneChiusa() || superato()) return
    // Un'immagine che non si legge rigetta con la richiesta di rete, che non ha messaggio.
    const messaggio = (err as { message?: unknown } | undefined)?.message
    setStatus(t('mpr.nonRiuscita', { messaggio: typeof messaggio === 'string' ? senzaIndirizzi(messaggio) : t('mpr.immagineIllegibile') }), 'warn')
    if (stillWanted()) exitMpr()
    return
  }

  // Il doppio clic per il piano singolo è solo DOM e può arrivare mentre il volume è ancora in
  // lettura da CD: a caricamento finito il riquadro attivo resta quello in primo piano, non
  // l'assiale nascosto.
  setActiveViewport(state.mprFocusedViewportId ?? 'mpr-axial')
  emit('layout-changed', 'mpr')
}

/**
 * Il volume è sulla scheda e i tre piani lo mostrano, o non c'è altro da aspettare. Gli avvisi vanno **tutti qui**,
 * composti: scritti prima li coprirebbe «Caricamento volume MPR in corso…». Il verdetto si rilegge dall'indice: se la
 * geometria era stimata, `series` è il riferimento di prima della passata.
 */
function finito(series: SeriesInfo, seriesUID: string, mancanti: number): void {
  void window.api.misuraGrafica(mancanti === 0 ? 'completato' : 'incompleto')
  const invio = statoInvio(volumeIdFor(seriesUID))
  diagMpr('MPR-VOLUME', { completo: mancanti === 0, mancanti, blocchi: invio?.blocchi, attesaMassimaMs: invio?.attesaMassimaMs })
  // La memoria piena dice già la causa; un altro messaggio può averla coperta, e la ricostruzione resta incompleta.
  if (memoriaPienaDetta) {
    if (mancanti > 0) setStatus(t('mpr.memoriaPiena'), 'warn')
    return
  }
  const messaggio = messaggioMprAttiva(series, seriesUID, mancanti)
  setStatus(messaggio.testo, messaggio.warn ? 'warn' : 'info')
}

function mprViewports(): Types.IVolumeViewport[] {
  const engine = getEngine()
  const out: Types.IVolumeViewport[] = []
  for (const id of MPR_IDS) {
    const vp = engine.getViewport(id) as Types.IVolumeViewport | undefined
    if (vp) out.push(vp)
  }
  return out
}

function setMipState(thicknessMm: number | null): void {
  state.mipThicknessMm = thicknessMm
  emit('mip-changed', thicknessMm)
}

/**
 * True quando i tre viewport hanno il volume: fra `engine.setViewports` e la fine di
 * `setVolumesForViewports` passano secondi (su CD decine), e in quella finestra `setBlendMode`
 * non trova actor su cui agire mentre lo stato dichiarerebbe "MIP 20 mm"; `resetProperties`
 * solleva "No actor found". Le funzioni che toccano i tre piani rifiutano finché non è pronto.
 */
function mprReady(): boolean {
  const viewports = mprViewports()
  // CS-AGGANCIO(15): `getActors().length > 0` come "volume pronto" — verifica: `VolumeViewport.js` `setVolumes`/`addVolumes` (quando nasce l'actor)
  return viewports.length === MPR_IDS.length && viewports.every((vp) => vp.getActors().length > 0)
}

/**
 * MIP a slab sui **tre piani insieme**: proiezione di massima intensità a spessore variabile,
 * il modo standard di leggere le angio-TC. `null` torna al piano sottile.
 *
 * Non si usa `createSlabThicknessSynchronizer`: sincronizza lo spessore ma non il blend mode,
 * e i tre viewport vanno comunque impostati in modo esplicito. Il badge in overlay e il
 * segmento in toolbar leggono `state.mipThicknessMm`, un solo posto per il fatto.
 */
export function setMipSlab(thicknessMm: number | null): void {
  if (state.layout !== 'mpr') return
  if (!mprReady()) {
    setStatus(t('mpr.volumeInCaricamento'), 'warn')
    return
  }
  const viewports = mprViewports()

  const mip = thicknessMm !== null && thicknessMm > 0
  for (const vp of viewports) {
    if (mip) {
      vp.setBlendMode(Enums.BlendModes.MAXIMUM_INTENSITY_BLEND)
      vp.setSlabThickness(thicknessMm)
    } else {
      vp.setBlendMode(Enums.BlendModes.COMPOSITE)
      vp.setSlabThickness(CONSTANTS.RENDERING_DEFAULTS.MINIMUM_SLAB_THICKNESS)
    }
  }
  setMipState(mip ? thicknessMm : null)
  getEngine().renderViewports([...MPR_IDS])
  setStatus(mip ? t('mpr.mip', { mm: thicknessMm }) : t('mpr.pianoSottile'))
}

/**
 * "Reimposta vista e finestra" in MPR: agisce sui tre riquadri, non sul solo attivo, perché
 * in MPR camera, finestra e MIP sono proprietà della ricostruzione, non di un riquadro.
 * `resetProperties()` di Cornerstone riporta VOI, spessore **e camera** (chiama resetCamera da
 * sé) ma **non** il blend mode: senza `setMipSlab(null)` il MIP restava acceso con il badge
 * spento. Il crosshair Passive riceve il CAMERA_RESET di quel resetCamera e si ricentra da solo
 * (`onResetCamera` → `resetCrosshairs`), quindi non lo si chiama a mano: la sequenza completa
 * (resetProperties + resetCamera + resetCrosshairs) farebbe lo stesso reset globale sette volte.
 * Quando i crosshair sono spenti il tool è Disabled e
 * non ascolta: le camere le riporta comunque resetProperties.
 */
export function resetMpr(): void {
  // CS-AGGANCIO(8): `resetProperties` dei volume viewport non riporta il blend mode — verifica: `VolumeViewport.js` `resetProperties`
  // CS-AGGANCIO(9): CAMERA_RESET ricentra da solo il crosshair Passive; il synchronizer dello slab non sincronizza il blend — verifica: `CrosshairsTool.js` `onResetCamera`
  if (state.layout !== 'mpr') return
  if (!mprReady()) {
    setStatus(t('mpr.volumeInCaricamento'), 'warn')
    return
  }
  setMipSlab(null)
  for (const vp of mprViewports()) vp.resetProperties()
  getEngine().renderViewports([...MPR_IDS])
  setStatus(t('mpr.reimpostata'))
}

/**
 * Chiude ciò che l'MPR tiene in vita, prima che i suoi viewport spariscano. Idempotente.
 * La chiama `teardownViewports` quando il layout è MPR, così la sequenza è una sola per tutte
 * le uscite: `exitMpr`, i pulsanti di layout (che chiamano `setStackLayout` direttamente) e
 * `closeAll`. Quando solo `exitMpr` fermava il
 * caricamento del volume e disabilitava il crosshair: scegliere 1×2 con il volume ancora in
 * lettura da CD lasciava la testina al lavoro e lo spessore MIP nello store.
 * - il volume in caricamento va fermato: chi esce non aspetta più le slice mancanti, e la
 *   lettura continuerebbe a occupare la testina mentre l'utente scorre un'altra pila;
 * - il crosshair va **disabilitato prima** del teardown: `onSetToolDisabled` toglie le
 *   annotazioni enumerando i viewport ancora nel gruppo, e i suoi ascoltatori stanno sugli
 *   elementi che stanno per essere distrutti;
 * - il MIP torna a null perché è uno stato dei viewport che non esistono più.
 */
export function prepareMprExit(): void {
  interrompiGestoMpr()
  cancelMprLoading()
  // Le celle le distrugge teardownViewports e buildCells riscrive la griglia: qui basta il flag.
  state.mprFocusedViewportId = null
  ToolGroupManager.getToolGroup(TG_MPR)?.setToolDisabled(CrosshairsTool.toolName)
  if (state.mipThicknessMm !== null) setMipState(null)
}

/**
 * Doppio clic su un piano: da solo, o di nuovo ai tre. Solo DOM: non
 * richiede `mprReady`, funziona anche con il volume ancora in lettura. Con un id diverso da
 * quello in primo piano lo sostituisce (raggiungibile solo per chiamata diretta: le altre due
 * celle sono fuori schermo). Nessun `layout-changed`: i viewport non sono cambiati, e
 * rifare i synchronizer o riagganciare le repere sarebbe lavoro a vuoto; `setActiveViewport`
 * emette già `active-viewport-changed` per toolbar e sidebar.
 */
export function toggleMprFocus(viewportId: string): void {
  if (state.layout !== 'mpr' || !MPR_IDS.some((id) => id === viewportId)) return
  const next = state.mprFocusedViewportId === viewportId ? null : viewportId
  state.mprFocusedViewportId = next
  focusCell(next)
  setActiveViewport(viewportId) // il riquadro in primo piano è quello attivo
  setStatus(
    next
      ? t('mpr.pianoInPrimoPiano', { piano: NOMI_PIANO[viewportId] })
      : t('mpr.trePiani')
  )
}

/** Esce dall'MPR tornando al layout stack precedente. */
export function exitMpr(): void {
  if (state.layout !== 'mpr') return
  prepareMprExit()
  const seriesUID = state.mprSeriesUID
  // Uscendo dall'MPR il viewport attivo è sempre un 'mpr-*', che setStackLayout non può
  // conservare: la serie ricostruita torna quindi sul primo viewport del layout a stack.
  const target = stackViewportIds(state.previousLayout)[0]
  // L'assegnazione va decisa **prima** di ricostruire il layout, e il layout ricostruito una
  // volta sola. Con due setStackLayout di fila — uno per uscire, uno per far ricomparire la
  // serie — il teardown del secondo distruggeva i viewport mentre showSeriesInViewport del
  // primo stava ancora caricando la pila dal disco: promessa rigettata senza nessuno ad
  // ascoltarla (i chiamanti usano `void`) e riquadro che poteva restare vuoto.
  if (seriesUID && !state.assignments.has(target)) state.assignments.set(target, seriesUID)
  setStackLayout(state.previousLayout)
}
