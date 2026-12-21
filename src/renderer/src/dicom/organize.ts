import type { DocumentInfo, InstanceInfo, RawDocument, RawInstance, SeriesInfo, StudyInfo } from '../types'
import { t, tn } from '../../../shared/testi'
import { seriesKeyOf, studyKeyOf } from '../../../shared/chiave-studio'

/**
 * imageId di un file servito da `dicomfs://`. L'host è la **chiave dell'apertura** — lo
 * `scanId` della scansione che ha trovato l'istanza — e non più il fisso `local`: cache immagini,
 * cache dei dataset del loader e provider dei metadati sono indicizzati per imageId, e con un host
 * fisso due CD con gli stessi nomi di file (`DICOM/P1/ST1/SE1/I1`) aperti uno dopo l'altro
 * condividevano tutto. Riprodotto: l'immagine del paziente A sotto i dati del
 * paziente B. Il main risolve la chiave nella radice e nel volume di quella scansione
 * (`src/main/dicomfs-guard.ts`).
 */
// CS-AGGANCIO(18): sintassi `wadouri:dicomfs://<chiave>/<url-encoded>` e `?frame=N` 1-based — verifica: `wadouri/parseImageId.js`; multiframe NON coperto dall'autorun
export function toImageId(scanKey: string, filePath: string, frame?: number): string {
  const base = `wadouri:dicomfs://${scanKey}/${encodeURIComponent(filePath)}`
  return frame !== undefined ? `${base}?frame=${frame}` : base
}

function cross(a: number[], b: number[]): number[] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function dot(a: number[], b: number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function sameVector(a: number[], b: number[], tol = 1e-3): boolean {
  return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < tol)
}

/** Ordina le istanze lungo la normale al piano; fallback su InstanceNumber. */
export function sortInstances(instances: InstanceInfo[]): void {
  const first = instances[0]
  const iop = first.imageOrientationPatient
  const allPositioned =
    iop !== undefined &&
    iop.length === 6 &&
    instances.every(
      (i) =>
        i.imagePositionPatient?.length === 3 &&
        i.imageOrientationPatient !== undefined &&
        sameVector(i.imageOrientationPatient, iop)
    )
  if (allPositioned) {
    const normal = cross(iop.slice(0, 3), iop.slice(3, 6))
    instances.sort(
      (a, b) => dot(a.imagePositionPatient as number[], normal) - dot(b.imagePositionPatient as number[], normal)
    )
  } else {
    instances.sort((a, b) => (a.instanceNumber ?? 0) - (b.instanceNumber ?? 0))
  }
}

// Politica MPR: il verdetto non è sì/no ma **no / grezzo / standard**, su due misure — il numero
// di slice e l'anisotropia, cioè quanto il passo lungo la normale è più grosso del pixel nel piano.
//
//   slice < MIN_MPR_SLICES                         → no (striscia di pochi campioni: localizer)
//   anisotropia > MAX_MPR_ANISOTROPY               → no (fra un piano e l'altro c'è solo interpolazione)
//   slice < STANDARD_MPR_SLICES                    → grezzo (estensione minima lungo la normale)
//   anisotropia > STANDARD_MPR_ANISOTROPY          → grezzo (strato spesso rispetto al pixel)
//   altrimenti                                     → standard
//
// Prima le soglie erano 12 slice e rapporto 6, entrambe come rifiuto: una sagittale RM del
// rachide da 16 slice a 4 mm con pixel da 0.6 mm (6.7:1) non si ricostruiva, e su un disco reale
// ricostruirla serviva lo stesso. Si può: Cornerstone colloca i **centri** delle slice al passo
// vero, quindi la geometria è giusta; il contenuto
// fra un piano e l'altro però è interpolato, e una slice spessa è un'integrazione su uno
// slab, non un campione puntuale. Perciò il grezzo si dichiara (badge attenuato, tooltip,
// barra di stato, overlay nei tre riquadri) e oltre 25:1 non si entra: lì l'immagine sarebbe
// tutta interpolazione, convincente e priva di dettaglio reale. È un guardrail di prodotto,
// non un limite tecnico della libreria.
//   TC rachide 1 mm / 0.35 mm → 2.9   standard   TC torace 3 mm / 0.7 mm → 4.3    standard
//   RM 3D isotropa 1 mm       → 1.0   standard   RM sagittale 4 mm / 0.6 mm → 6.7  grezzo
//   TC encefalo 5 mm / 0.45 mm → 11.1 grezzo     TC 10 mm / 0.35 mm → 28.6         no
// I localizer monoplanari (3-7 slice a 6-10 mm) restano sotto il minimo; quelli a tre piani
// cadono comunque sul controllo di uniformità dell'orientamento. `ImageType` non serve a
// riconoscerli: i CD riprocessati con GDCM perdono il marcatore `LOCALIZER`. Lo usa solo la
// **stima** da DICOMDIR, e solo quando c'è (vedi `estimateVolumetric`).
export const MIN_MPR_SLICES = 8
export const STANDARD_MPR_SLICES = 12
export const STANDARD_MPR_ANISOTROPY = 6
export const MAX_MPR_ANISOTROPY = 25

/** Qualità attesa di una ricostruzione ammessa. */
export type MprQuality = 'standard' | 'coarse'

/**
 * Esito del controllo di ricostruibilità, con la ragione da mostrare all'utente. Unione
 * discriminata: con `ok` c'è sempre la qualità, senza `ok` non c'è mai.
 */
export type VolumetricCheck =
  | { ok: true; quality: MprQuality; note: string; tratto?: { inizio: number; quante: number } }
  | {
      ok: false
      note: string
      /**
       * Solo per le **stime** (geometria `sample`): true quando il rifiuto poggia su un fatto
       * che il DICOMDIR conosce con esattezza — il numero di immagini della serie, o un
       * campione multiframe — e quindi leggere tutta la serie non potrebbe cambiarlo. Con
       * `sure` a false il rifiuto è provvisorio e `enterMpr` legge la serie prima di dare un
       * verdetto.
       */
      sure?: boolean
    }

const mm = (v: number): string => v.toFixed(v < 1 ? 2 : 1)

/**
 * Una serie è ricostruibile in MPR se ha abbastanza slice, geometria coerente, passo regolare
 * e campionamento lungo la normale confrontabile con quello nel piano. `note` spiega la
 * decisione: finisce nel tooltip della serie, così la classificazione è verificabile a vista.
 */
export function computeVolumetric(instances: InstanceInfo[]): VolumetricCheck {
  if (instances.length < MIN_MPR_SLICES) {
    return { ok: false, note: tn('mpr.nota.poche', instances.length, { minimo: MIN_MPR_SLICES }) }
  }
  // Rete di sicurezza della regola per cui la geometria è per immagine o non è: un'istanza
  // ricavata dal solo DICOMDIR non ha geometria, e senza questo controllo il risultato
  // dipenderebbe da quale ramo di `consistent` fallisce per primo — con una nota fuorviante. Un giudizio vero si dà solo
  // sui dati veri: se manca anche una sola istanza, la risposta è "non ancora".
  if (instances.some((i) => !hasHeaderGeometry(i))) {
    const lette = instances.filter(hasHeaderGeometry).length
    return {
      ok: false,
      note: t('mpr.nota.geometriaParziale', { lette, n: instances.length })
    }
  }
  const first = instances[0]
  const iop = first.imageOrientationPatient
  if (!iop || iop.length !== 6) return { ok: false, note: t('mpr.nota.senzaOrientamento') }
  if (instances.some((i) => (i.numberOfFrames ?? 1) > 1)) {
    return { ok: false, note: t('mpr.nota.multiframe') }
  }
  const consistent = instances.every(
    (i) =>
      i.imagePositionPatient?.length === 3 &&
      i.imageOrientationPatient !== undefined &&
      sameVector(i.imageOrientationPatient, iop) &&
      i.rows === first.rows &&
      i.columns === first.columns &&
      i.bitsAllocated === first.bitsAllocated &&
      i.pixelRepresentation === first.pixelRepresentation &&
      (i.pixelSpacing === undefined) === (first.pixelSpacing === undefined) &&
      (i.pixelSpacing === undefined || sameVector(i.pixelSpacing, first.pixelSpacing as number[], 1e-4))
  )
  if (!consistent) return { ok: false, note: t('mpr.nota.nonUniforme') }
  if (first.pixelSpacing === undefined) return { ok: false, note: t('mpr.nota.senzaPixelSpacing') }
  if (!validPixelSpacing(first.pixelSpacing)) return { ok: false, note: t('mpr.nota.pixelSpacingNonValido') }

  const normal = cross(iop.slice(0, 3), iop.slice(3, 6))
  const positions = instances.map((i) => dot(i.imagePositionPatient as number[], normal))
  const gaps: number[] = []
  for (let k = 1; k < positions.length; k++) gaps.push(positions[k] - positions[k - 1])
  const sorted = [...gaps].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  if (median <= 1e-3) return { ok: false, note: t('mpr.nota.sovrapposte') }
  const tolleranza = Math.max(0.1 * median, 0.02)
  if (!gaps.every((g) => Math.abs(g - median) < tolleranza)) {
    return giudicaTratto(instances, gaps, median, tolleranza)
  }
  // CS-AGGANCIO(6): passo di `calculateSpacingBetweenImageIds` (prima–mediana / ⌊n/2⌋) replicato per il controllo di griglia — verifica: `wadouri` metadata / `calculateSpacingBetweenImageIds`
  // La griglia che Cornerstone userà davvero: per `wadouri` il passo è
  // la distanza fra la prima slice e quella mediana diviso ⌊n/2⌋
  // (`calculateSpacingBetweenImageIds`), e ogni slice finisce a `s₀ + i·passo`. Il controllo
  // gap per gap contro la mediana non esclude una deriva cumulativa rispetto a quella griglia;
  // qui si verifica la posizione di ognuna contro la griglia vera.
  const meta = Math.floor(positions.length / 2)
  const passoCornerstone = Math.abs(positions[meta] - positions[0]) / meta
  if (!positions.every((p, i) => Math.abs(p - (positions[0] + i * passoCornerstone)) < tolleranza)) {
    return { ok: false, note: t('mpr.nota.fuoriGriglia', { mm: mm(median) }) }
  }
  // Componente **nel piano** dello spostamento fra le slice: il volume
  // ha una sola origine, tre direzioni ortogonali e un passo uniforme, quindi una pila che
  // scorre lateralmente (shear) con lo stesso orientamento non è rappresentabile — Cornerstone
  // la impilerebbe dritta e la ricostruzione uscirebbe deformata senza che nulla lo dica.
  // Tolleranza di un pixel cumulata dalla prima slice: sotto non si vede.
  const pixelMin = Math.min(first.pixelSpacing[0], first.pixelSpacing[1])
  const origine = first.imagePositionPatient as number[]
  const scorre = instances.some((inst) => {
    const p = inst.imagePositionPatient as number[]
    const d = [p[0] - origine[0], p[1] - origine[1], p[2] - origine[2]]
    const lungoNormale = dot(d, normal)
    const laterale = Math.hypot(
      d[0] - lungoNormale * normal[0],
      d[1] - lungoNormale * normal[1],
      d[2] - lungoNormale * normal[2]
    )
    return laterale > Math.max(pixelMin, 0.05)
  })
  if (scorre) return { ok: false, note: t('mpr.nota.obliqua') }

  return qualify(instances.length, median, first.pixelSpacing, false)
}

/**
 * Serie a passo irregolare: si ricostruisce il suo tratto continuo più lungo, se è davvero la serie
 * e non un pezzo di essa. Dentro il tratto il passo è regolare, quindi non si inventa niente; i
 * vuoti non si attraversano mai, perché il volume di Cornerstone ha un passo solo e stringerebbe
 * una distanza di centimetri in un millimetro. Le due soglie: almeno `STANDARD_MPR_SLICES` immagini
 * e almeno metà della serie. Senza la seconda, 83 strati sparsi di una TC reale davano un
 * «volume» con le 8 immagini che per caso erano equidistanti. Il tratto passa dallo stesso giudizio
 * di una serie intera (griglia, scorrimento laterale, anisotropia), e ciò che resta fuori si dichiara.
 */
function giudicaTratto(instances: InstanceInfo[], gaps: number[], median: number, tolleranza: number): VolumetricCheck {
  let inizio = 0
  let quante = 1
  let da = 0
  for (let k = 0; k <= gaps.length; k++) {
    if (k < gaps.length && Math.abs(gaps[k] - median) < tolleranza) continue
    if (k - da + 1 > quante) {
      inizio = da
      quante = k - da + 1
    }
    da = k + 1
  }
  if (quante >= STANDARD_MPR_SLICES && quante * 2 >= instances.length) {
    const check = computeVolumetric(instances.slice(inizio, inizio + quante))
    if (!check.ok) return check
    // Un tratto dentro il tratto: regolare contro la mediana della serie, non contro la propria. Si
    // rifiuta, o nel volume entrerebbero immagini che il secondo giudizio ha escluso.
    if (!check.tratto) {
      const note = t('mpr.nota.tratto', { n: quante, totale: instances.length })
      return { ...check, tratto: { inizio, quante }, note: `${note} — ${check.note}` }
    }
  }
  const distanze = { min: mm(Math.min(...gaps)), max: mm(Math.max(...gaps)) }
  // «Mancano immagini» si dice solo se lo prova la numerazione: un passo irregolare a numeri
  // continui è un'acquisizione fatta così, e il disco è completo.
  const numeri = instances.map((i) => i.instanceNumber).filter((n): n is number => n !== undefined)
  const primo = Math.min(...numeri)
  const ultimo = Math.max(...numeri)
  if (numeri.length === instances.length && new Set(numeri).size === numeri.length && ultimo - primo + 1 > numeri.length) {
    return { ok: false, note: t('mpr.nota.mancanoImmagini', { n: instances.length, primo, ultimo, ...distanze }) }
  }
  return { ok: false, note: t('mpr.nota.passoIrregolare', distanze) }
}

/** Le immagini con cui si costruisce il volume MPR: tutte, o il solo tratto continuo giudicato. */
export function immaginiMpr(series: Pick<SeriesInfo, 'imageIds' | 'mprTratto'>): string[] {
  const tratto = series.mprTratto
  return tratto ? series.imageIds.slice(tratto.inizio, tratto.inizio + tratto.quante) : series.imageIds
}

/**
 * Verdetto positivo o rifiuto per le due misure che decidono la qualità: numero di slice e
 * anisotropia. Condiviso da giudizio e stima. Il rapporto usa il pixel **più fine** dei due:
 * con pixel 0.5×1.0 mm e passo 6 mm uno dei piani ricostruiti sta a 12:1,
 * ed è quello che conta; se i due pixel differiscono la nota li riporta entrambi.
 */
function qualify(count: number, passo: number, pixelSpacing: number[], stimato: boolean): VolumetricCheck {
  const [a, b] = pixelSpacing
  const pixelMin = Math.min(a, b)
  const anisotropy = passo / pixelMin
  const pixel = Math.abs(a - b) > 0.01 * pixelMin ? `${mm(a)}×${mm(b)}` : mm(pixelMin)
  const valori = { n: count, passo: mm(passo), pixel, rapporto: anisotropy.toFixed(1) }
  const geometry = stimato ? t('mpr.nota.geometriaDichiarata', valori) : t('mpr.nota.geometria', valori)
  if (anisotropy > MAX_MPR_ANISOTROPY) {
    return { ok: false, note: `${t('mpr.nota.troppoSpesso', { massimo: MAX_MPR_ANISOTROPY })} — ${geometry}` }
  }
  if (count < STANDARD_MPR_SLICES) {
    return { ok: true, quality: 'coarse', note: `${t('mpr.nota.estensioneRidotta')} — ${geometry}` }
  }
  if (anisotropy > STANDARD_MPR_ANISOTROPY) {
    return { ok: true, quality: 'coarse', note: `${COARSE_NOTE} — ${geometry}` }
  }
  return { ok: true, quality: 'standard', note: geometry }
}

/** Testo condiviso da giudizio e stima: la sidebar e la barra di stato lo mostrano tale e quale. */
export const COARSE_NOTE = t('mpr.nota.bassaRisoluzione')

/**
 * Uno spacing a zero, negativo, non numerico o di lunghezza sbagliata entra qui come qualunque
 * altro valore letto dall'header: divideva l'anisotropia per zero (Infinity, quindi rifiuto
 * con una nota incomprensibile) o, se negativo, dava un rapporto negativo che passava
 * allegramente sotto la soglia e faceva comparire il badge MPR su una serie che non si
 * ricostruisce. Condiviso da giudizio e stima: prima la stima non validava.
 */
function validPixelSpacing(ps: number[]): boolean {
  return ps.length === 2 && ps.every((v) => Number.isFinite(v) && v > 0)
}

/** True se i tag di geometria dell'istanza vengono da un header letto davvero. */
function hasHeaderGeometry(inst: InstanceInfo): boolean {
  return inst.fromHeader !== false
}

/**
 * Stato della geometria di una serie: `full` se ogni istanza ha l'header, `sample` se ce l'ha
 * solo il campione letto per la serie (percorso DICOMDIR), `none` se nessuna.
 */
export function geometryState(instances: InstanceInfo[]): SeriesInfo['geometry'] {
  if (instances.length === 0) return 'none'
  let conHeader = 0
  for (const inst of instances) if (hasHeaderGeometry(inst)) conHeader++
  if (conHeader === instances.length) return 'full'
  return conHeader > 0 ? 'sample' : 'none'
}

/** L'istanza da cui prendere la geometria di riferimento della serie: la prima con l'header. */
export function referenceInstance(instances: InstanceInfo[]): InstanceInfo | undefined {
  return instances.find(hasHeaderGeometry) ?? instances[0]
}

/**
 * Giudizio **provvisorio** sull'MPR quando del DICOMDIR si è aperto un solo file per serie: il
 * numero di immagini è quello vero (lo dichiara il DICOMDIR), la spaziatura nel piano e lo
 * spessore vengono dal campione, ma il passo effettivo fra le slice e la sua regolarità non si
 * conoscono — quelli richiedono ImagePositionPatient di tutte.
 *
 * La nota lo dichiara sempre: la classificazione deve restare verificabile a vista, e una stima
 * non va confusa con un giudizio. `enterMpr` non si fida di questa: fa la passata di serie e
 * ricalcola `computeVolumetric` sui dati veri.
 */
export function estimateVolumetric(sample: InstanceInfo | undefined, count: number): VolumetricCheck {
  const stima = (note: string, sure = false): VolumetricCheck => ({
    ok: false,
    note: `${t('mpr.nota.stima')} — ${note}`,
    sure
  })
  // Il conteggio delle immagini il DICOMDIR ce l'ha esatto: su questo il rifiuto è definitivo,
  // e non vale la pena leggere quaranta secondi di serie per riconfermarlo.
  if (count < MIN_MPR_SLICES) {
    return stima(tn('mpr.nota.poche', count, { minimo: MIN_MPR_SLICES }), true)
  }
  if (!sample) return stima(t('mpr.nota.senzaCampione'))
  if ((sample.numberOfFrames ?? 1) > 1) return stima(t('mpr.nota.multiframe'), true)
  // Il campione che si dichiara localizer basta a dire "no"
  // senza leggere la serie: a leggerla, il giudizio vero lo scarterebbe comunque sull'orientamento
  // (i localizer a tre piani) o sul numero di slice. Solo in un senso: un marcatore assente non
  // prova niente, perché i CD riprocessati con GDCM lo perdono, e lì vale il ragionamento di
  // sempre. Il confronto ignora le maiuscole: un disco Exprivia reale scrive `Localizer`.
  if (sample.imageType?.some((v) => v.trim().toUpperCase() === 'LOCALIZER')) {
    return stima(t('mpr.nota.localizer'), true)
  }
  const inPlaneSpacing = sample.pixelSpacing
  if (inPlaneSpacing === undefined) return stima(t('mpr.nota.campioneSenzaPixelSpacing'))
  if (!validPixelSpacing(inPlaneSpacing)) return stima(t('mpr.nota.campionePixelSpacingNonValido'))
  // Il passo vero fra le slice non si conosce: SpacingBetweenSlices, quando c'è, è la sua
  // dichiarazione; altrimenti resta lo spessore, che lo approssima solo se non ci sono spazi.
  // "Quando c'è" vuol dire **positivo**, non solo presente: le
  // RM di un disco Exprivia reale scrivono SpacingBetweenSlices "0.000000" accanto a
  // SliceThickness "6.000000". Con `??` lo zero vinceva sullo spessore e la stima diceva "passo
  // sconosciuto" su serie da 11-20 slice perfettamente ricostruibili, badge assente finché
  // non si aprivano.
  const dichiarato = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0
  const passo = dichiarato(sample.spacingBetweenSlices) ? sample.spacingBetweenSlices : sample.sliceThickness
  if (!dichiarato(passo)) {
    return stima(t('mpr.nota.passoSconosciuto'))
  }

  const esito = qualify(count, passo, inPlaneSpacing, true)
  // Il rifiuto per strato troppo spesso poggia su un passo **dichiarato**, non misurato: resta
  // provvisorio (`sure` false), la lettura della serie può smentirlo.
  if (!esito.ok) return stima(esito.note)
  return { ...esito, note: `${t('mpr.nota.stima')} — ${t('mpr.nota.stimaDaConfermare', { nota: esito.note })}` }
}

export function label(v: string | undefined, fallback: string): string {
  const t = v?.trim()
  return t !== undefined && t !== '' ? t : fallback
}

// Tetto al numero di frame dichiarato da (0028,0008). Le cine reali più lunghe (ecocardiografia,
// angiografia) restano ampiamente sotto; il tetto serve contro l'header rovinato di un CD
// graffiato, dove il campo si legge come un numero enorme e viene preso per buono. Ogni frame
// costa un oggetto InstanceInfo copiato dal record, costruito **in modo sincrono** dentro
// l'applicazione del lotto: un solo valore fuori scala bastava a bloccare il renderer e a far
// dichiarare alla sidebar una serie da centinaia di migliaia di immagini.
const MAX_FRAMES = 10000

/**
 * Converte un record dello scanner nelle istanze viste da Cornerstone. Tenerlo qui evita che
 * l'indice incrementale possa divergere da organize() soprattutto sul caso multiframe.
 */
export function instancesFromRecord(rec: RawInstance, scanKey: string): InstanceInfo[] {
  const declared = rec.numberOfFrames ?? 1
  const frames = Math.min(Math.max(Math.floor(declared), 1), MAX_FRAMES)
  if (frames > 1) {
    const instances: InstanceInfo[] = []
    for (let f = 1; f <= frames; f++) {
      instances.push({ ...rec, imageId: toImageId(scanKey, rec.filePath, f), frameNumber: f })
    }
    return instances
  }
  return [{ ...rec, imageId: toImageId(scanKey, rec.filePath) }]
}

// La chiave di studio e quella di serie vivono in `shared/chiave-studio.ts`: le usa anche il
// main.
export { studyKeyOf, seriesKeyOf }

/**
 * Uno studio nato da una chiave sintetica non è uno studio dichiarato dal disco: il suffisso lo
 * dice nella descrizione, cioè nell'unico posto che la sidebar mostra già, senza che la UI debba
 * sapere niente di nuovo. Senza segno, due studi identici a schermo sarebbero indistinguibili.
 */
export function studyDescriptionLabel(raw: string | undefined, uidMissing: boolean): string {
  return label(raw, t('studio.senzaDescrizione')) + (uidMissing ? ` ${t('studio.uidMancante')}` : '')
}

/**
 * Lo studio come lo descrive il primo record che lo nomina (un'immagine o un referto), senza serie
 * né referti. Un referto che arriva **prima** delle immagini del suo studio lo crea: le immagini
 * poi lo trovano già lì.
 */
export function nuovoStudio(
  rec: Pick<RawInstance, 'studyDate' | 'studyDescription' | 'accessionNumber' | 'patientName' | 'patientId' | 'patientBirthDate' | 'patientSex'>,
  studyUID: string,
  uidMissing: boolean
): StudyInfo {
  const study: StudyInfo = {
    studyInstanceUID: studyUID,
    studyDate: rec.studyDate,
    studyDescription: studyDescriptionLabel(rec.studyDescription, uidMissing),
    accessionNumber: rec.accessionNumber,
    patientName: label(rec.patientName?.replace(/\^/g, ' '), t('studio.pazienteSconosciuto')),
    patientNameRaw: rec.patientName !== undefined && rec.patientName.trim() !== '' ? rec.patientName : undefined,
    patientId: label(rec.patientId, '—'),
    patientBirthDate: rec.patientBirthDate,
    patientSex: rec.patientSex,
    series: [],
    documenti: []
  }
  if (uidMissing) {
    study.uidMissing = true
    study.ambiguo = true
  }
  return study
}

/**
 * Una serie raggiunta da un record di un altro studio (stessa SeriesInstanceUID sotto due
 * StudyInstanceUID diversi): l'istanza resta nella serie del primo arrivato, e Lastra non sa più
 * dire con certezza a quale studio appartenga ogni immagine. Si marcano **entrambi**. La
 * usano `addRecords` e `organize()`, perché `test:index` controlli che dicano lo stesso.
 */
export function marcaAmbigui(studio: StudyInfo, proprietario: StudyInfo | undefined): void {
  studio.ambiguo = true
  if (proprietario) proprietario.ambiguo = true
}

/**
 * Ordine dei referti di uno studio: per data del contenuto, poi per titolo e percorso. Deve essere
 * **totale**: l'indice incrementale li riceve in lotti dall'ordine non garantito e `organize()`,
 * che resta l'oracolo, tutti insieme; senza un ordine che non dipende dall'arrivo i due
 * risultati divergerebbero.
 */
export function ordinaDocumenti(documenti: DocumentInfo[]): void {
  documenti.sort(
    (a, b) =>
      (a.contentDate ?? '').localeCompare(b.contentDate ?? '') ||
      (a.documentTitle ?? '').localeCompare(b.documentTitle ?? '') ||
      a.filePath.localeCompare(b.filePath)
  )
}

/**
 * Il referto è già noto allo studio? Per SOPInstanceUID come le immagini (la prima apertura
 * vince); senza UID, per percorso: riaprire la stessa cartella non deve raddoppiarlo.
 */
export function documentoNoto(study: StudyInfo, doc: RawDocument): boolean {
  return study.documenti.some((d) =>
    doc.sopInstanceUID !== undefined ? d.sopInstanceUID === doc.sopInstanceUID : d.sopInstanceUID === undefined && d.filePath === doc.filePath
  )
}

/**
 * Raggruppa i record dello scanner in Studi → Serie con istanze ordinate. `scanKey` è la chiave
 * dell'apertura che finisce negli imageId: l'oracolo di `npm run test:index` la riceve uguale a
 * quella data all'indice incrementale.
 */
export function organize(records: RawInstance[], scanKey: string, documenti: RawDocument[] = []): StudyInfo[] {
  const studies = new Map<string, StudyInfo>()
  const seriesMap = new Map<string, SeriesInfo>()
  const seen = new Set<string>()

  for (const rec of records) {
    const { key: studyUID, uidMissing } = studyKeyOf(rec)
    const seriesUID = seriesKeyOf(rec, studyUID)
    if (rec.sopInstanceUID !== undefined) {
      if (seen.has(rec.sopInstanceUID)) continue
      seen.add(rec.sopInstanceUID)
    }

    let study = studies.get(studyUID)
    if (!study) {
      study = nuovoStudio(rec, studyUID, uidMissing)
      studies.set(studyUID, study)
    }

    let series = seriesMap.get(seriesUID)
    if (series && series.studyInstanceUID !== studyUID) marcaAmbigui(study, studies.get(series.studyInstanceUID))
    if (!series) {
      series = {
        seriesInstanceUID: seriesUID,
        seriesNumber: rec.seriesNumber,
        seriesDescription: label(rec.seriesDescription, t('serie.senzaDescrizione', { n: rec.seriesNumber ?? '' }).trim()),
        modality: label(rec.modality, '?'),
        studyInstanceUID: studyUID,
        instances: [],
        imageIds: [],
        isVolumetric: false,
        geometry: 'full',
        detectorCalibration: false,
        // organize() gira solo a scansione conclusa: quello che produce è per definizione completo.
        // L'indice incrementale che la sostituirà gestisce anche il caso parziale.
        complete: true
      }
      seriesMap.set(seriesUID, series)
      study.series.push(series)
    }

    series.instances.push(...instancesFromRecord(rec, scanKey))
  }

  for (const series of seriesMap.values()) {
    sortInstances(series.instances)
    series.geometry = geometryState(series.instances)
    const check =
      series.geometry === 'full'
        ? computeVolumetric(series.instances)
        : estimateVolumetric(referenceInstance(series.instances), series.instances.length)
    series.isVolumetric = check.ok
    series.mprNote = check.note
    if (check.ok) series.mprQuality = check.quality
    if (check.ok && check.tratto) series.mprTratto = check.tratto
    series.imageIds = series.instances.map((i) => i.imageId)
    const first = referenceInstance(series.instances) as InstanceInfo
    series.frameOfReferenceUID = first.frameOfReferenceUID
    if (first.pixelSpacing) {
      series.effectivePixelSpacing = first.pixelSpacing
    } else if (first.imagerPixelSpacing) {
      series.effectivePixelSpacing = first.imagerPixelSpacing
      series.detectorCalibration = true
    }
  }

  // I referti: ognuno nel suo studio, che nasce da lui se le immagini non lo hanno creato. La
  // prima apertura vince, come per le immagini.
  const visti = new Set<string>()
  for (const doc of documenti) {
    if (doc.sopInstanceUID !== undefined) {
      if (seen.has(doc.sopInstanceUID) || visti.has(doc.sopInstanceUID)) continue
      visti.add(doc.sopInstanceUID)
    }
    const { key: studyUID, uidMissing } = studyKeyOf(doc)
    let study = studies.get(studyUID)
    if (!study) {
      study = nuovoStudio(doc, studyUID, uidMissing)
      studies.set(studyUID, study)
    }
    if (documentoNoto(study, doc)) continue
    study.documenti.push({ ...doc, chiave: scanKey })
  }

  const list = [...studies.values()]
  list.sort((a, b) => (b.studyDate ?? '').localeCompare(a.studyDate ?? ''))
  for (const s of list) {
    s.series.sort((a, b) => (a.seriesNumber ?? 0) - (b.seriesNumber ?? 0))
    ordinaDocumenti(s.documenti)
  }
  return list
}
