import { Enums, eventTarget, imageLoader, metaData } from '@cornerstonejs/core'
import type { SeriesInfo } from '../types'
import { revalidateSeries } from '../dicom/index'
import { depositGeometry, lookup } from '../dicom/metadata'
import { emettiProtetto, emit, getSeries, setStatus, state } from './state'
import { httpStatusOf, MSG_DISCO_CAMBIATO } from './load-errors'
import { messaggioBarraPassata, rigaRegistroPassata, rigaRegistroPassataNumerica, totaleSerie } from './esiti-lettura'
import { t } from '../../../shared/testi'

/**
 * La passata di serie: sostituisce `stackPrefetch` di Cornerstone sui viewport a stack.
 *
 * Il fatto che decide il disegno, misurato su due CD reali: le immagini
 * di una stessa serie sono scritte in **blocchi contigui**, e siccome il tempo di un lettore
 * ottico non dipende dai byte richiesti ma dal cammino della testina, **leggere i soli header
 * di una serie contigua costa quanto leggerla tutta** (sulla serie più grossa di uno dei due, 547
 * immagini da ~200 KB: ~40 s stimati per i soli header contro ~47 s per i 109 MB interi).
 * Non esistono quindi due passate, una per gli header e una per i pixel: ne esiste **una sola**,
 * che porta a casa entrambe le cose. È da qui che l'ingresso in MPR di una serie indicizzata dal
 * DICOMDIR non costa niente in più della lettura che serviva comunque a vederla.
 *
 * Da cui le scelte:
 *  - **concorrenza 1, globale.** Sul lettore ottico la passata ordinata è l'unico modo di andare
 *    alla velocità sequenziale (2,31 MB/s misurati) invece che a quella del rimbalzo. Una sola
 *    passata alla volta in tutta l'applicazione: la testina è una.
 *  - **si parte dall'indice corrente**, e se l'utente salta altrove si riparte da lì: la sua
 *    posizione conta più dell'ordine già cominciato.
 *  - **la geometria letta si deposita subito** nel nostro provider. La cache immagini è limitata
 *    a 1 GB e uno sfratto porterebbe via anche i metadati del loader: una volta letta, la
 *    geometria non si rilegge mai più.
 */

interface Passata {
  seriesUID: string
  descrizione: string
  imageIds: string[]
  /** Indici di `imageIds` nell'ordine in cui verranno chiesti. */
  ordine: number[]
  /** Quanti elementi di `ordine` sono già stati tentati. */
  posizione: number
  /** imageId già tentati (riusciti o falliti): sopravvivono a un salto di posizione. */
  fatti: Set<string>
  caricate: number
  fallite: number
  /** Fra le fallite, quelle respinte dal disco (404, 500): da qui «disco rovinato?». */
  falliteDisco: number
  /** Fra le fallite, quelle senza stato HTTP: il file è arrivato e non si è decodificato. */
  falliteSenzaStato: number
  /** Almeno una lettura respinta con 409: il disco nel lettore non è più quello della serie. */
  discoCambiato: boolean
  /** Chi aspetta la fine della passata (l'ingresso in MPR). */
  attese: Array<(completata: boolean) => void>
}

let attiva: Passata | null = null
let inEsecuzione = false
let sospesa = false

/** Serie la cui passata è finita: servono a riconoscere uno sfratto dalla cache (vedi `initSeriesCacheWatch`). */
const serieComplete = new Set<string>()
const serieSfrattate = new Set<string>()

function annuncia(): void {
  state.seriesLoad = attiva
    ? {
        seriesUID: attiva.seriesUID,
        description: attiva.descrizione,
        loaded: attiva.caricate,
        failed: attiva.fallite,
        // Il totale della serie, non la coda rimasta dopo un salto di posizione: `loaded` e
        // `failed` sono cumulativi, e con la coda la barra arrivava al 100% prima della fine.
        total: totaleSerie(attiva)
      }
    : null
  // Protetto: un ascoltatore della barra che solleva non deve interrompere la passata
  // né, in `stopSeriesPass`, chi la ferma.
  emettiProtetto('series-load')
}

/** Ordine di lettura: avanti dall'immagine corrente fino in fondo, poi il tratto iniziale. */
function ordineDa(totale: number, start: number, fatti: Set<string>, imageIds: string[]): number[] {
  const primo = Math.min(Math.max(start, 0), Math.max(0, totale - 1))
  const ordine: number[] = []
  for (let k = 0; k < totale; k++) {
    const i = (primo + k) % totale
    if (!fatti.has(imageIds[i])) ordine.push(i)
  }
  return ordine
}

function risolvi(passata: Passata, completata: boolean): void {
  const attese = passata.attese.splice(0)
  for (const attesa of attese) attesa(completata)
}

/**
 * Raccoglie la geometria dell'immagine appena letta. A questo punto `metaData.get` la prende
 * dal provider del loader — che ha in mano il file — perché il nostro, per un'istanza senza
 * header, restituisce apposta `undefined` (vedi `dicom/metadata.ts`).
 */
function raccogli(imageId: string): boolean {
  try {
    const plane = metaData.get('imagePlaneModule', imageId)
    const pixel = metaData.get('imagePixelModule', imageId)
    return depositGeometry(imageId, plane, pixel)
  } catch {
    return false
  }
}

async function pompa(): Promise<void> {
  if (inEsecuzione) return
  inEsecuzione = true
  try {
    for (;;) {
      const passata = attiva
      if (!passata || sospesa) break
      if (passata.posizione >= passata.ordine.length) {
        completa(passata)
        break
      }

      const indice = passata.ordine[passata.posizione++]
      const imageId = passata.imageIds[indice]
      passata.fatti.add(imageId)

      let raccolta = false
      try {
        await imageLoader.loadAndCacheImage(imageId, {
          priority: 0,
          requestType: Enums.RequestType.Prefetch
        })
        // Fra l'inizio e la fine della lettura l'utente può aver cambiato serie o chiuso tutto:
        // quello che è tornato appartiene a un'altra passata e non va contato in questa.
        if (attiva !== passata) continue
        raccolta = raccogli(imageId)
        passata.caricate++
      } catch (err) {
        // Un'immagine illeggibile non ferma la passata, ma non sparisce: viene contata e
        // dichiarata a fine passata. È lo stesso principio dello scanner.
        if (attiva !== passata) continue
        passata.fallite++
        const stato = httpStatusOf(err)
        if (stato === 409) passata.discoCambiato = true
        else if (stato === 404 || stato === 500) passata.falliteDisco++
        else if (stato === undefined) passata.falliteSenzaStato++
      }

      if (raccolta) aggiornaSerie(passata.seriesUID)
      annuncia()
    }
  } finally {
    inEsecuzione = false
  }
}

/** Ricalcola lo stato della serie e lo annuncia alla sidebar, se è cambiato qualcosa. */
function aggiornaSerie(seriesUID: string): void {
  const series = getSeries(seriesUID)
  if (!series) return
  const { changed, reordered } = revalidateSeries(series)
  if (!changed) return
  emit('studies-updated', {
    newStudies: [],
    newSeries: [],
    touchedSeries: [],
    completedSeries: [series]
  })
  // L'ordine della pila è cambiato: chi la sta mostrando deve rifarla, o l'immagine visualizzata
  // e il suo indice smettono di corrispondere. L'evento evita che questo modulo debba importare
  // `display.ts`, che a sua volta importa questo — un anello di dipendenze per una riga sola.
  if (reordered) emit('series-restacked', seriesUID)
}

/**
 * Esito della passata nel registro: lette e fallite, anche quando la passata viene interrotta da
 * un cambio di serie o da "Chiudi". Su un PC di prova le immagini che non si caricavano non
 * lasciavano traccia: con questa riga si vede
 * subito se una serie è stata letta tutta e quante immagini il disco ha rifiutato.
 */
function registraEsito(passata: Passata, come: 'conclusa' | 'interrotta', soloNumeri = false): void {
  if (come === 'interrotta' && passata.caricate + passata.fallite === 0) return
  // La passata fermata dalla chiusura di uno studio non scrive la descrizione della serie:
  // restano i numeri.
  void window.api.diagMark(
    soloNumeri ? rigaRegistroPassataNumerica(passata) : rigaRegistroPassata(come, passata)
  )
}

function completa(passata: Passata): void {
  attiva = null
  serieComplete.add(passata.seriesUID)
  serieSfrattate.delete(passata.seriesUID)
  aggiornaSerie(passata.seriesUID)
  annuncia()
  registraEsito(passata, 'conclusa')
  // Con il disco cambiato "disco rovinato?" sarebbe la diagnosi sbagliata, e coprirebbe in barra
  // l'avviso giusto appena dato da `load-errors.ts`: lo si ripete invece di smentirlo.
  if (passata.discoCambiato) {
    setStatus(MSG_DISCO_CAMBIATO, 'warn')
  } else if (passata.fallite > 0) {
    setStatus(messaggioBarraPassata(passata), 'warn')
  }
  risolvi(passata, true)
}

/**
 * Avvia (o riavvia da un'altra posizione) la passata su una serie. Chiamarla con la serie già
 * in corso non ricomincia da capo: riordina soltanto ciò che manca a partire da `startIndex`.
 */
export function startSeriesPass(seriesUID: string, startIndex = 0): void {
  const series = getSeries(seriesUID)
  if (!series || series.imageIds.length === 0) return

  if (attiva && attiva.seriesUID === seriesUID) {
    // Salto di posizione dentro la stessa serie: si riparte da dove guarda l'utente, saltando
    // ciò che è già stato tentato. Le letture in volo restano valide.
    attiva.imageIds = [...series.imageIds]
    attiva.ordine = ordineDa(attiva.imageIds.length, startIndex, attiva.fatti, attiva.imageIds)
    attiva.posizione = 0
    annuncia()
    void pompa()
    return
  }

  if (attiva) risolvi(attiva, false)
  const imageIds = [...series.imageIds]
  const fatti = new Set<string>()
  attiva = {
    seriesUID,
    descrizione: series.seriesDescription,
    imageIds,
    ordine: ordineDa(imageIds.length, startIndex, fatti, imageIds),
    posizione: 0,
    fatti,
    caricate: 0,
    fallite: 0,
    falliteDisco: 0,
    falliteSenzaStato: 0,
    discoCambiato: false,
    attese: []
  }
  annuncia()
  void pompa()
}

/**
 * La pila che la passata sta leggendo è stata **riordinata**: stesse immagini, ordine diverso. La
 * passata resta la stessa, con chi la aspetta e le letture già fatte, e prosegue sul nuovo ordine.
 * Restituisce `false` se non c'è niente da riallineare (nessuna passata, un'altra serie, o immagini
 * diverse da quelle che sta leggendo): allora decide il chiamante.
 *
 * Serve perché il riordino nasce **dentro** la passata, alla deposizione dell'ultima geometria
 * mancante (`aggiornaSerie`), ogni volta che InstanceNumber corre al contrario della posizione,
 * cioè su ogni TC numerata dalla testa ai piedi e indicizzata dal DICOMDIR. Fino alla 1.3.9 il
 * rifacimento della pila fermava la passata che l'aveva provocato, e l'MPR in attesa rispondeva
 * «Ricostruzione annullata» a serie letta per intero (su una TC reale: tutte e 13 le serie a passo regolare).
 */
export function riallineaPassata(seriesUID: string, imageIds: readonly string[], indice: number): boolean {
  if (!attiva || attiva.seriesUID !== seriesUID || attiva.imageIds.length !== imageIds.length) return false
  const note = new Set(attiva.imageIds)
  if (!imageIds.every((id) => note.has(id))) return false
  // Con la stessa serie in corso riordina soltanto ciò che manca, senza ricominciare.
  startSeriesPass(seriesUID, indice)
  return true
}

/** Ferma la passata in corso: "Chiudi", cambio serie, uscita dal viewport. */
export function stopSeriesPass(soloNumeri = false): void {
  if (!attiva) return
  const passata = attiva
  attiva = null
  // Chi aspetta si scioglie **prima** dell'annuncio. Nella 1.3.7 l'ordine
  // era opposto, e un ascoltatore che sollevava lasciava appeso per sempre chi aspettava la serie.
  risolvi(passata, false)
  registraEsito(passata, 'interrotta', soloNumeri)
  annuncia()
}

/**
 * Dimentica le serie di uno studio chiuso. Ferma la passata se legge una di quelle
 * serie, con il riepilogo solo numerico, e le toglie da `serieComplete` e `serieSfrattate`: uno
 * sfratto successivo di un id omonimo non deve più parlare di una serie che non c'è.
 */
export function dimenticaSerie(seriesUIDs: Iterable<string>): void {
  const uids = new Set(seriesUIDs)
  if (attiva && uids.has(attiva.seriesUID)) stopSeriesPass(true)
  for (const uid of uids) {
    serieComplete.delete(uid)
    serieSfrattate.delete(uid)
  }
}

/**
 * Sospende la passata all'avvio di una scansione. Non la dimentica: `resumeSeriesPasses()` la
 * riprende da dov'era, senza rileggere niente.
 */
export function suspendSeriesPasses(): void {
  sospesa = true
}

export function resumeSeriesPasses(): void {
  if (!sospesa) return
  sospesa = false
  void pompa()
}

/** Svuota ogni traccia: chiamata da `closeAll`, insieme allo svuotamento della cache. */
export function resetSeriesPasses(): void {
  stopSeriesPass()
  sospesa = false
  serieComplete.clear()
  serieSfrattate.clear()
}

/**
 * Legge tutta la serie e aspetta. È la via dell'MPR: la passata che serve alla
 * ricostruzione è la stessa che riempie la cache delle immagini — una lettura, due risultati.
 * Risolve `true` se la serie è stata letta per intero, `false` se la passata è stata
 * interrotta (chiusura, cambio serie, nuova scansione).
 */
export function ensureSeriesLoaded(series: SeriesInfo): Promise<boolean> {
  if (series.geometry === 'full' && serieComplete.has(series.seriesInstanceUID)) {
    return Promise.resolve(true)
  }
  startSeriesPass(series.seriesInstanceUID, 0)
  const passata = attiva
  if (!passata) return Promise.resolve(series.geometry === 'full')
  return new Promise<boolean>((resolve) => passata.attese.push(resolve))
}

/**
 * Politica di cache. Il tetto di 1 GB resta (la RAM dei PC più modesti su cui Lastra deve girare):
 * una serie da 547 immagini 512×512×16 bit decompresse occupa ~287 MB, due serie grosse più le
 * anteprime ci stanno, tre no. Quando lo sfratto colpisce una serie già letta, la passata **non ricomincia
 * da sola** — sarebbero altri quaranta secondi di lettura non chiesti da nessuno — ma
 * l'utente deve saperlo, perché da quel momento lo scorrimento torna a scattare.
 */
// CS-AGGANCIO(11): payload `detail.imageId` di IMAGE_CACHE_IMAGE_REMOVED; la geometria sopravvive allo sfratto perché sta nel nostro provider — verifica: `cache.js` `_decacheImage`/evento; sfratto NON coperto dall'autorun
export function initSeriesCacheWatch(): void {
  eventTarget.addEventListener(Enums.Events.IMAGE_CACHE_IMAGE_REMOVED, (evt: Event) => {
    const imageId = (evt as CustomEvent<{ imageId?: string }>).detail?.imageId
    if (!imageId) return
    // La serie si trova dal provider dei metadati, che è una mappa per imageId: cercarla
    // scorrendo gli `imageIds` di ogni serie completa costerebbe centinaia di confronti per
    // ogni sfratto, e gli sfratti arrivano a raffica proprio quando la memoria è già in
    // affanno — cioè nel momento peggiore per mettersi a cercare.
    const seriesUID = lookup(imageId)?.series.seriesInstanceUID
    if (!seriesUID) return
    if (!serieComplete.has(seriesUID) || serieSfrattate.has(seriesUID)) return
    const series = getSeries(seriesUID)
    if (!series) return
    serieSfrattate.add(seriesUID)
    setStatus(t('memoria.piena', { serie: series.seriesDescription }), 'warn')
  })
}
