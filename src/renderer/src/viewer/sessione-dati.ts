// Le memorie del renderer che tengono dati del paziente, e il loro inventario. «Chiudi» deve lasciarle
// vuote, niente di ciò che era in volo deve ripopolarle, e non devono crescere da un paziente all'altro.
import { cache, registerImageLoader, utilities as csUtils, type Types } from '@cornerstonejs/core'
import { wadouri } from '@cornerstonejs/dicom-image-loader'
import { MetadataModules } from '@cornerstonejs/metadata/enums'
import { addAddProvider, addTypedProvider } from '@cornerstonejs/metadata/metaData'
import { CacheData } from '@cornerstonejs/metadata/utilities/metadataProvider'
import { avanzaSessione, impostaGiudizioId, numeroSessione, provaChiusura } from './sessione-stato'
import { improntaIdBase } from '../../../shared/impronta'
import { idBaseNormalizzato } from './chiusura-calcolo'

export { numeroSessione, provaChiusura }

// CS-AGGANCIO(37): `CacheData.mapCacheData` e `secondaryTypesByBaseType` sono `protected static` nei tipi; la cache naturalizzata non ha un enumeratore pubblico — verifica: `@cornerstonejs/metadata` `utilities/metadataProvider/cacheData.js`
interface InterniCacheData {
  mapCacheData: Map<string, Map<string, unknown>>
  secondaryTypesByBaseType: Map<string, Set<string>>
}
export const interniCacheData = (): InterniCacheData => CacheData as unknown as InterniCacheData

// CS-AGGANCIO(38): `cache._volumeCache` e `_imageCache` sono privati; servono a contare anche le voci pendenti, che `getVolume` non restituisce — verifica: `core` `cache/cache.js`
interface InterniCache {
  _volumeCache: Map<string, { volume?: unknown }>
  _imageCache: Map<string, unknown>
}
export const interniCache = (): InterniCache => cache as unknown as InterniCache

/** Byte binari raggiungibili da un valore (pixel compressi, dataset): per l'inventario. */
function byteDi(v: unknown, visti: Set<unknown>, prof = 0): number {
  if (v === null || typeof v !== 'object' || prof > 6 || visti.has(v)) return 0
  visti.add(v)
  if (v instanceof ArrayBuffer) return v.byteLength
  if (ArrayBuffer.isView(v)) {
    if (visti.has(v.buffer)) return 0
    visti.add(v.buffer)
    return v.buffer.byteLength
  }
  if (v instanceof Promise) return 0
  let n = 0
  if (Array.isArray(v)) for (const x of v) n += byteDi(x, visti, prof + 1)
  else for (const k of Object.keys(v)) n += byteDi((v as Record<string, unknown>)[k], visti, prof + 1)
  return n
}

export interface InventarioMemorie {
  /** Voci di `CacheData` per tipo (solo i tipi non vuoti). */
  cacheData: Record<string, number>
  /** Voci di `CacheData`, tutti i tipi. */
  vociCacheData: number
  /** Voci del solo tipo `naturalized`: una per immagine letta. */
  naturalizzate: number
  /** Byte binari raggiungibili da `CacheData`. */
  byteCacheData: number
  /** Voci del provider `calibratedPixelSpacing` fra gli imageId dati. */
  calibrate: number
  /** Voci della cache immagini e byte. */
  immagini: number
  byteImmagini: number
  /** Voci della cache dei volumi, pendenti comprese. */
  volumi: number
  /** `performance.memory.usedJSHeapSize`, indicativo (senza `gc`). */
  heapMB: number | null
}

/**
 * Inventario di sola lettura: legge le mappe **direttamente**, senza passare da `metaData.get`,
 * che di suo scrive (`baseImageId`). `imageIds` serve al solo provider calibrato, che non ha un
 * enumeratore: si contano le voci presenti fra quegli id.
 */
export function inventarioMemorie(imageIds: readonly string[] = []): InventarioMemorie {
  const perTipo: Record<string, number> = {}
  let voci = 0
  let byte = 0
  const visti = new Set<unknown>()
  for (const [tipo, mappa] of interniCacheData().mapCacheData) {
    if (mappa.size === 0) continue
    perTipo[String(tipo)] = mappa.size
    voci += mappa.size
    for (const v of mappa.values()) byte += byteDi(v, visti)
  }
  const calibrato = csUtils.calibratedPixelSpacingMetadataProvider
  let calibrate = 0
  for (const id of imageIds) if (calibrato.get('calibratedPixelSpacing', id) !== undefined) calibrate++
  const memoria = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
  return {
    cacheData: perTipo,
    vociCacheData: voci,
    naturalizzate: perTipo.naturalized ?? 0,
    byteCacheData: byte,
    calibrate,
    immagini: interniCache()._imageCache.size,
    byteImmagini: cache.getCacheSize(),
    volumi: interniCache()._volumeCache.size,
    heapMB: memoria ? Math.round((memoria.usedJSHeapSize / 1048576) * 10) / 10 : null
  }
}

// ---------------------------------------------------------------------------------------------
// Svuotamento a «Chiudi».

/** I `secondaryTypesByBaseType` registrati da Cornerstone all'avvio: `clearCacheData()` li azzera e nessuno li rimette. */
let secondariDiSerie: Array<[string, string[]]> = []

function fotografaSecondari(): void {
  const ora = [...interniCacheData().secondaryTypesByBaseType]
  if (ora.length > 0) secondariDiSerie = ora.map(([base, tipi]) => [base, [...tipi]])
}

// ---------------------------------------------------------------------------------------------
// Sessione dei dati: chiavi vive, loader avvolto, anelli.

/**
 * Chiavi di apertura (l'host dell'imageId) della sessione aperta. `loadDirectory` iscrive la
 * chiave quando la crea, `closeAll` svuota l'insieme come prima istruzione. Chiuso per difetto:
 * una chiave non iscritta è rifiutata, senza dover ricordare quelle vecchie (sono UUID, non si
 * riusano).
 */
const chiaviVive = new Set<string>()

export function chiaveDi(imageId: string): string | null {
  const m = /^(?:wadouri:)?dicomfs:\/\/([^/]+)\//.exec(imageId)
  return m ? m[1] : null
}

/**
 * Impronte (FNV-1a 64, `shared/impronta.ts`) degli id base degli studi chiusi singolarmente:
 * numeri che non si rileggono come percorsi. Gli id non si riusano (chiavi UUID per
 * scansione), quindi l'insieme cresce e si svuota solo a «Chiudi», con `chiaviVive`.
 */
const idChiusi = new Set<string>()

/**
 * Vero se l'id non è di `dicomfs://` (non riguarda la sessione), o se la sua chiave è viva **e**
 * l'impronta del suo id base non è fra quelle chiuse. L'impronta si calcola solo se qualche studio
 * è stato chiuso: `vivo` gira a ogni lettura di metadati.
 */
function vivo(imageId: unknown): boolean {
  if (typeof imageId !== 'string') return true
  const chiave = chiaveDi(imageId)
  if (chiave === null) return true
  if (!chiaviVive.has(chiave)) return false
  if (idChiusi.size === 0 || provaChiusura.senzaIdChiusi) return true
  return !idChiusi.has(impronta(imageId))
}

/** L'impronta dell'id base in forma normalizzata: imageId e URI dello stesso file danno lo stesso numero. */
const impronta = (id: string): string => improntaIdBase(idBaseNormalizzato(id))

/**
 * Blocco 1 della chiusura di uno studio: da qui il loader avvolto e gli anelli rifiutano
 * ogni id dello studio, comprese le letture già in volo quando tornano.
 */
export function chiudiIdDati(imageIds: Iterable<string>): void {
  for (const id of imageIds) idChiusi.add(impronta(id))
}

export function iscriviChiave(chiave: string): void {
  chiaviVive.add(chiave)
}

/** Prima istruzione di `closeAll`: da qui ogni lettura in volo che torna trova la sessione chiusa. */
export function chiudiSessioneDati(): void {
  chiaviVive.clear()
  idChiusi.clear()
  avanzaSessione()
}

/** La forma del 403 di `dicomfs://` che `trovaXhrDicomfs` riconosce: nessun percorso d'errore nuovo. */
function rifiuto403(imageId: string): { status: number; responseURL: string } {
  return { status: 403, responseURL: imageId.replace(/^wadouri:/, '').replace(/\?frame=\d+$/, '') }
}

// CS-AGGANCIO(42): il loader `wadouri` registrato è di Lastra e avvolge `wadouri.loadImageFromNaturalizedMetadata`; deve restituire `{ promise }` rigettata, mai sollevare in modo sincrono (`loadImageToCanvas` resterebbe pendente) — verifica: `dicom-image-loader` `imageLoader/wadouri/register.js`, `loadImage.js`, `core` `loaders/imageLoader.js` `loadImageFromImageLoader`, `utilities/loadImageToCanvas.js`
function loaderAvvolto(imageId: string, options?: Record<string, unknown>): Types.IImageLoadObject {
  const nativo = (): Types.IImageLoadObject =>
    wadouri.loadImageFromNaturalizedMetadata(imageId, options) as unknown as Types.IImageLoadObject
  if (provaChiusura.senzaGuardiaLoader) return nativo()
  if (!vivo(imageId)) {
    const promise = Promise.reject(rifiuto403(imageId))
    // Chi chiama aggancia i suoi gestori dopo: questo evita solo il rigetto «non gestito» nel frattempo.
    promise.catch(() => undefined)
    return { promise } as Types.IImageLoadObject
  }
  const lettura = nativo()
  // Viva alla chiamata e non più all'esito: «Chiudi» è arrivato nel mezzo. L'esito, riuscito o
  // fallito, diventa lo stesso 403 (l'errore nativo, a metadati svuotati, è un `Error` qualunque).
  const promise = lettura.promise.then(
    (immagine) => {
      if (vivo(imageId) || provaChiusura.senzaGuardiaLoader) return immagine
      throw rifiuto403(imageId)
    },
    (errore: unknown) => {
      throw vivo(imageId) ? errore : rifiuto403(imageId)
    }
  )
  return { ...lettura, promise }
}

/** Da chiamare una volta, dopo `dicomImageLoaderInit` (che registra il suo loader e i provider della cache). */
export function installaSessioneDati(): void {
  // Il giudizio del loader, a chi non può importare questo modulo (`display.ts`).
  impostaGiudizioId(vivo)
  fotografaSecondari()
  registerImageLoader('wadouri', loaderAvvolto as unknown as Types.ImageLoaderFn)

  // CS-AGGANCIO(43): anello a 45.000 nella catena `addAddProvider(NATURALIZED)`, fra la cache scrivibile (50.000) e il parser (30.000): il `.then` della cache scrive senza ricontrollare, e con `undefined` non scrive — verifica: `@cornerstonejs/metadata` `utilities/metadataProvider/cacheData.js` `createTypeWritableCacheProvider`, `addWritableCacheForType`
  addAddProvider(
    MetadataModules.NATURALIZED,
    (next, query, data, options) => {
      if (provaChiusura.senzaAnello) return next(query, data, options)
      if (!vivo(query)) return undefined
      const valore = next(query, data, options) as unknown
      if (!(valore instanceof Promise)) return valore
      return valore.then((v: unknown) => (vivo(query) || provaChiusura.senzaAnello ? v : undefined))
    },
    { priority: 45_000 }
  )

  // CS-AGGANCIO(44): anello a 55.000 su `BASE_IMAGE_ID`, sopra la cache di quel tipo (50.000): ogni lettura di metadati chiede l'id base e la cache lo scrive, e il valore è il percorso del file — verifica: `cacheData.js` `registerCacheProviders`/`addCacheForType`, `naturalizedHandlers.js` (filtro a 60.000), `imageIdsProviders.js` `frameQueryToBaseFilter`
  addTypedProvider(
    MetadataModules.BASE_IMAGE_ID,
    (next, query, data, options) => {
      if (provaChiusura.senzaAnelloBase || vivo(query)) return next(query, data, options)
      // Chiave non viva: l'id base si calcola qui (Lastra produce solo `?frame=N`), senza scendere.
      return String(query).replace(/\?frame=\d+$/, '')
    },
    { priority: 55_000 }
  )
}

/**
 * Svuota le memorie di Cornerstone che `cache.purgeCache()` non tocca. Va chiamata subito dopo,
 * nello stesso blocco sincrono di `closeAll`. Svuotamento totale, non per id: un'app con zero
 * studi non ha niente da conservare.
 */
export function svuotaMemorie(): void {
  if (!provaChiusura.senzaVocePendente) {
    // CS-AGGANCIO(45): dopo `purgeCache()` ciò che resta in `_volumeCache` è una voce pendente (`_decacheVolume` esce se il volume non c'è); tolta la voce, `_putVolumeCommon` non pubblica il volume che si conclude dopo — verifica: `core` `cache/cache.js` `_decacheVolume`, `putVolumeLoadObject`, `_putVolumeCommon`
    interniCache()._volumeCache.clear()
  }
  if (provaChiusura.senzaSvuotamento) return
  // CS-AGGANCIO(40): `CacheData.clearCacheData()` azzera anche `secondaryTypesByBaseType`, registrato una volta sola all'avvio: va rimesso, o le voci derivate non si invalidano più — verifica: `@cornerstonejs/metadata` `utilities/metadataProvider/cacheData.js` `clearCacheData`, `registerSecondaryTypes`, `clearRelatedDerivedCache`
  fotografaSecondari()
  CacheData.clearCacheData()
  if (!provaChiusura.senzaRipristino) {
    const secondari = interniCacheData().secondaryTypesByBaseType
    for (const [base, tipi] of secondariDiSerie) secondari.set(base, new Set(tipi))
  }
  // CS-AGGANCIO(41): il provider `calibratedPixelSpacing` riceve una voce per ogni immagine mostrata in una pila, con chiave l'URI (il percorso del file); `clearCacheData()` non lo tocca — verifica: `@cornerstonejs/metadata` `utilities/calibratedPixelSpacingMetadataProvider.js`, `utilities/metadataProvider/imagePlaneCalibrated.js`
  csUtils.calibratedPixelSpacingMetadataProvider.clear()
}

/**
 * Oblio per id di uno studio chiuso, nel blocco 2 della chiusura (lo sgombero). I volumi prima
 * delle immagini: dopo `removeVolumeLoadObject` il `sharedCacheKey` è tolto, e `force`
 * resta per un volume non più in cache. In `CacheData` ogni chiave di **ogni** tipo il cui id base
 * normalizzato (con e senza `wadouri:`, con e senza `?frame=N`) è dello studio. Il provider
 * calibrato resta fuori: lo tratta `dimenticaCalibrate`.
 */
export function dimenticaIdDati(imageIds: readonly string[], volumeIds: readonly string[]): void {
  for (const v of volumeIds) {
    if (!interniCache()._volumeCache.has(v)) continue
    cache.removeVolumeLoadObject(v)
  }
  for (const id of imageIds) {
    if (!interniCache()._imageCache.has(id)) continue
    cache.removeImageLoadObject(id, { force: true })
  }
  const basi = new Set(imageIds.map(idBaseNormalizzato))
  for (const mappa of interniCacheData().mapCacheData.values()) {
    for (const k of [...mappa.keys()]) {
      if (!basi.has(idBaseNormalizzato(String(k)))) continue
      mappa.delete(k)
    }
  }
}

/**
 * Il provider calibrato non ha una rimozione per chiave. Si fotografano le voci degli id che
 * **restano** (gli imageId degli studi aperti, frame compresi), si svuota, e si rimettono **gli stessi
 * oggetti**: `calibrateIfNecessary` confronta per riferimento, una copia farebbe ricalibrare.
 */
export function dimenticaCalibrate(idRimasti: Iterable<string>): void {
  const calibrato = csUtils.calibratedPixelSpacingMetadataProvider
  const foto: Array<[string, unknown]> = []
  for (const id of idRimasti) {
    const v = calibrato.get('calibratedPixelSpacing', id) as unknown
    if (v !== undefined) foto.push([id, v])
  }
  // CS-AGGANCIO(54): `add` del provider fa anche `clearQuery(imagePlaneModule, id)` (letto in
  // `calibratedPixelSpacingMetadataProvider.js` della 5.19.6): la geometria già calcolata dello
  // studio rimasto si perderebbe e tornerebbe come oggetto nuovo. Si fotografano le voci di
  // `CacheData` di quegli id, di ogni tipo, e si rimettono le stesse dove `add` le ha tolte.
  const mappe = interniCacheData().mapCacheData
  const vociFoto: Array<[string, string, unknown]> = []
  for (const [tipo, mappa] of mappe) for (const [id] of foto) if (mappa.has(id)) vociFoto.push([tipo, id, mappa.get(id)])
  calibrato.clear()
  for (const [id, v] of foto) calibrato.add(id, v as Parameters<typeof calibrato.add>[1])
  for (const [tipo, id, v] of vociFoto) {
    const mappa = mappe.get(tipo)
    if (mappa && !mappa.has(id)) mappa.set(id, v)
  }
}

export interface InventarioPerId {
  /** Voci di `CacheData` per tipo, fra quelle degli id dati (solo i tipi non vuoti). */
  cacheData: Record<string, number>
  vociCacheData: number
  immagini: number
  volumi: number
  calibrate: number
}

/**
 * L'oracolo della verifica che niente dello studio chiuso resti nel renderer: che cosa resta in
 * **ogni** memoria degli id dati, per id e non in totale. Di sola lettura, come `inventarioMemorie`.
 */
export function inventarioPerId(imageIds: readonly string[], volumeIds: readonly string[] = []): InventarioPerId {
  const basi = new Set(imageIds.map(idBaseNormalizzato))
  const perTipo: Record<string, number> = {}
  let voci = 0
  for (const [tipo, mappa] of interniCacheData().mapCacheData) {
    let n = 0
    for (const k of mappa.keys()) if (basi.has(idBaseNormalizzato(String(k)))) n++
    if (n > 0) perTipo[String(tipo)] = n
    voci += n
  }
  const immagini = imageIds.filter((id) => interniCache()._imageCache.has(id)).length
  const volumi = volumeIds.filter((v) => interniCache()._volumeCache.has(v)).length
  const calibrato = csUtils.calibratedPixelSpacingMetadataProvider
  const calibrate = imageIds.filter((id) => calibrato.get('calibratedPixelSpacing', id) !== undefined).length
  return { cacheData: perTipo, vociCacheData: voci, immagini, volumi, calibrate }
}
