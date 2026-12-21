// La raccolta di «chiudi uno studio»: le funzioni
// **pure** che dicono che cosa appartiene allo studio da chiudere — serie, imageId base, percorsi,
// riquadri da liberare, cartelle e chiavi che restano senza studi. Nessun import
// runtime (Cornerstone, DOM, `state`): riceve dati semplici e `scripts/test-chiusura.ts` le prova in
// Node. Il chiamante (`closeStudy` in `app.ts`) fotografa i riquadri e passa la mappa delle chiavi.
//
// I riquadri si identificano per **posto logico** (`vp-1`, `vp-2`…), mai per id del motore: dopo
// un rimontaggio il riquadro riceve nel motore un id nuovo (`vp-2·g2`)
// e le due cose non coincidono. Qui il posto è una stringa opaca restituita tale e quale.

import type { StudyInfo } from '../types'

/** Che cosa mostra un riquadro in questo istante, per posto logico. */
export interface FotoRiquadro {
  /** Il posto logico (`vp-N`), non l'id del motore. */
  posto: string
  /** La serie assegnata (`state.assignments`), se c'è. */
  serie?: string
  /** L'imageId dell'immagine che il riquadro ha davanti (`getCornerstoneImage()?.imageId`), se c'è. */
  immagine?: string
  /** Gli imageId della pila (`getImageIds()`). */
  pila: readonly string[]
}

/** Perché un riquadro va liberato: assegnazione, immagine mostrata o pila contengono lo studio chiuso. */
export type MotivoRiquadro = 'assegnazione' | 'immagine' | 'pila'

export interface RiquadroDaLiberare {
  posto: string
  motivi: MotivoRiquadro[]
  /**
   * La serie assegnata, se è di uno studio che resta: va rimostrata dopo la ricreazione (il caso
   * di un riquadro passato da X a B con B ancora in caricamento). Null se l'assegnazione era di X
   * o non c'era.
   */
  rimostra: string | null
}

export interface RaccoltaChiusura {
  /** SeriesInstanceUID delle serie dello studio. */
  serieUID: string[]
  /** Tutti gli imageId delle istanze dello studio (con `?frame=N` per i multiframe). */
  imageIds: string[]
  /** Gli stessi senza `?frame=N`, senza ripetizioni: l'id su cui ragionano cache e `idChiusi`. */
  idBase: string[]
  /** I percorsi dei file che il renderer aveva collocato nello studio, immagini e referti, senza ripetizioni. */
  percorsi: string[]
  /** Le chiavi di scansione che lo studio usa (host degli imageId, `chiave` dei referti). */
  chiavi: string[]
  /** I riquadri da ricreare, nell'ordine in cui arrivano. */
  riquadri: RiquadroDaLiberare[]
  /** Le chiavi che nessuno studio rimasto usa: quelle dello studio e ogni altra della mappa. */
  chiaviLiberate: string[]
  /** Le cartelle della mappa da cui non resta nessuna istanza né referto di uno studio aperto (solo il chip). */
  cartelleSenzaStudi: string[]
}

/** L'id base di un imageId: senza il `?frame=N` finale che Lastra aggiunge ai multiframe. */
export function idBaseDi(imageId: string): string {
  return imageId.replace(/\?frame=\d+$/, '')
}

/**
 * L'id base di una chiave delle memorie dei metadati, in una forma sola: `CacheData` tiene le
 * chiavi sia come imageId (`wadouri:dicomfs://…`) sia come URI (`dicomfs://…`, tipo `uriModule`),
 * con e senza `?frame=N`. Si toglie lo schema `wadouri:` e il frame finale.
 */
export function idBaseNormalizzato(chiave: string): string {
  return idBaseDi(chiave.replace(/^wadouri:/, ''))
}

/** La chiave di scansione di un imageId `wadouri:dicomfs://<chiave>/…`, se ha quella forma. */
export function chiaveDiImageId(imageId: string): string | undefined {
  return /^wadouri:dicomfs:\/\/([^/]+)\//.exec(imageId)?.[1]
}

/** Le chiavi di scansione da cui vengono le istanze e i referti dello studio. */
export function chiaviDi(studio: StudyInfo): Set<string> {
  const chiavi = new Set<string>()
  for (const serie of studio.series) {
    for (const istanza of serie.instances) {
      const k = chiaveDiImageId(istanza.imageId)
      if (k !== undefined) chiavi.add(k)
    }
    for (const id of serie.imageIds) {
      const k = chiaveDiImageId(id)
      if (k !== undefined) chiavi.add(k)
    }
  }
  for (const documento of studio.documenti) chiavi.add(documento.chiave)
  return chiavi
}

/**
 * Che cosa appartiene allo studio `studio`. `studi` sono **tutti** gli studi aperti, lo studio
 * compreso (si esclude per identità); `riquadri` la fotografia dei riquadri; `radiceDiChiave` la
 * mappa chiave → cartella della scansione.
 */
export function raccogliChiusura(
  studio: StudyInfo,
  studi: readonly StudyInfo[],
  riquadri: readonly FotoRiquadro[],
  radiceDiChiave: ReadonlyMap<string, string>
): RaccoltaChiusura {
  const serieUID = new Set<string>()
  const imageIds = new Set<string>()
  const percorsi = new Set<string>()
  for (const serie of studio.series) {
    serieUID.add(serie.seriesInstanceUID)
    // L'elenco della serie e le istanze dovrebbero coincidere: l'unione dimentica di più, non di meno.
    for (const id of serie.imageIds) imageIds.add(id)
    for (const istanza of serie.instances) {
      imageIds.add(istanza.imageId)
      percorsi.add(istanza.filePath)
    }
  }
  for (const documento of studio.documenti) percorsi.add(documento.filePath)
  const idBase = new Set<string>([...imageIds].map(idBaseDi))

  const daLiberare: RiquadroDaLiberare[] = []
  for (const foto of riquadri) {
    const motivi: MotivoRiquadro[] = []
    if (foto.serie !== undefined && serieUID.has(foto.serie)) motivi.push('assegnazione')
    // Il riquadro può trattenere i pixel di prima: la serie nuova assegnata non è ancora caricata.
    if (foto.immagine !== undefined && idBase.has(idBaseDi(foto.immagine))) motivi.push('immagine')
    if (foto.pila.some((id) => idBase.has(idBaseDi(id)))) motivi.push('pila')
    if (motivi.length === 0) continue
    const rimasta = foto.serie !== undefined && !serieUID.has(foto.serie)
    daLiberare.push({ posto: foto.posto, motivi, rimostra: rimasta ? (foto.serie as string) : null })
  }

  const chiavi = chiaviDi(studio)
  const chiaviUsateAltrove = new Set<string>()
  for (const altro of studi) {
    if (altro === studio) continue
    for (const k of chiaviDi(altro)) chiaviUsateAltrove.add(k)
  }
  const cartelleUsateAltrove = new Set<string>()
  for (const k of chiaviUsateAltrove) {
    const cartella = radiceDiChiave.get(k)
    if (cartella !== undefined) cartelleUsateAltrove.add(cartella)
  }
  // Le cartelle da cui non resta nessuna istanza né referto di uno studio
  // aperto, **tutte** quelle della mappa e non solo quelle dello studio chiuso. Una cartella
  // che nessuno studio rimasto usa (anche una copia del disco che ha dato solo duplicati) è un
  // chip che non dice più niente, e resterebbe in barra accanto al paziente seguente.
  const cartelleSenzaStudi = new Set<string>()
  for (const cartella of radiceDiChiave.values()) if (!cartelleUsateAltrove.has(cartella)) cartelleSenzaStudi.add(cartella)
  // La mappa perde una chiave quando nessuno studio aperto la usa, comprese quelle dello studio
  // chiuso che la mappa non conosceva e quelle senza istanze (la stessa cartella riaperta, tutti duplicati).
  const chiaviLiberate = new Set<string>()
  for (const k of chiavi) if (!chiaviUsateAltrove.has(k)) chiaviLiberate.add(k)
  for (const k of radiceDiChiave.keys()) if (!chiaviUsateAltrove.has(k)) chiaviLiberate.add(k)

  return {
    serieUID: [...serieUID],
    imageIds: [...imageIds],
    idBase: [...idBase],
    percorsi: [...percorsi],
    chiavi: [...chiavi],
    riquadri: daLiberare,
    chiaviLiberate: [...chiaviLiberate],
    cartelleSenzaStudi: [...cartelleSenzaStudi]
  }
}

/**
 * Cornerstone tiene in `data.cachedStats` una voce per ogni
 * immagine o volume su cui ha misurato, con chiave `imageId:<id>` o `volumeId:<id>?sliceIndex=…`
 * (`BaseTool.getTargetId`, `utilities.getVolumeId`). Vero se la chiave è di un'immagine o di un
 * volume dello studio che si chiude.
 */
export function chiaveDiStatisticaChiusa(chiave: string, imageIds: ReadonlySet<string>, volumeIds: ReadonlySet<string>): boolean {
  if (chiave.startsWith('imageId:')) return imageIds.has(chiave.slice('imageId:'.length))
  if (chiave.startsWith('volumeId:')) {
    const resto = chiave.slice('volumeId:'.length)
    const fine = resto.indexOf('?')
    return volumeIds.has(fine === -1 ? resto : resto.slice(0, fine))
  }
  return false
}
