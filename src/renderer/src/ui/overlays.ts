import { Enums, utilities as csUtils, type Types } from '@cornerstonejs/core'
import { getEngine } from '../viewer/engine'
import { getSeries, state } from '../viewer/state'
import { lookup } from '../dicom/metadata'
import { fmtDicomDate, nomeLeggibile, rigaNascita } from './format'
import { contatori, registraDurataOverlay } from '../viewer/diagnostica-mpr'
import { t } from '../../../shared/testi'

function cellOf(viewportId: string): HTMLElement | null {
  return document.querySelector(`.cell[data-viewport-id="${viewportId}"]`)
}

/**
 * Manopole **solo per i controlli negativi dell'autorun** (`OVERLAY-VALORI`): rompono apposta gli
 * overlay per vedere che l'oracolo se ne accorga. `fermo`: nessun aggiornamento; `senzaRiallineamento`:
 * `riallineaOverlay` non fa niente. Mai toccate dal prodotto.
 */
export const provaOverlay = { fermo: false, senzaRiallineamento: false }

/** Testi (con la classe della riga) scritti l'ultima volta in ogni angolo: i nuovi si confrontano con questi invece di ricostruire. */
const testiScritti = new WeakMap<Element, string[]>()

/**
 * Scrive le righe di un angolo **solo se sono cambiate**. Prima l'angolo si
 * svuotava e si ricostruiva a ogni evento, anche a testo identico: in MPR uno zoom o uno
 * scorrimento facevano decine di ricostruzioni dei quattro angoli di tre riquadri (720 mutazioni
 * del DOM in 20 slice scorse, `OVERLAY-CONTEGGIO`). Ora, a testo invariato, non si tocca niente;
 * se cambia, i nodi esistenti si riusano e si riscrive il solo testo diverso, aggiungendo o
 * togliendo righe in coda. `classi` dà una classe a singole righe per indice (la riga di avviso
 * della MPR grezza): fa parte del confronto, ma cambiarla non tocca il testo né i nodi.
 */
function setCorner(
  cell: HTMLElement,
  corner: string,
  lines: string[],
  classi: Record<number, string> = {}
): void {
  const el = cell.querySelector(`.ov-${corner}`)
  if (!el) return
  const chiavi = lines.map((line, i) => `${classi[i] ?? ''}\u0000${line}`)
  const prima = testiScritti.get(el)
  if (prima && prima.length === chiavi.length && prima.every((t, i) => t === chiavi[i])) return
  contatori.overlayScritture++
  lines.forEach((line, i) => {
    const div = (el.children[i] ?? el.appendChild(document.createElement('div'))) as HTMLElement
    if (div.textContent !== line) div.textContent = line
    if (div.className !== (classi[i] ?? '')) div.className = classi[i] ?? ''
  })
  while (el.children.length > lines.length) el.lastElementChild?.remove()
  testiScritti.set(el, chiavi)
}

/**
 * Vero quando i riquadri a stack mostrano pazienti diversi (stesso ID e stesso nome = stesso
 * paziente). In MPR la serie è una sola: mai.
 */
function pazientiDiversi(): boolean {
  if (state.layout === 'mpr') return false
  const pazienti = new Set<string>()
  for (const seriesUID of state.assignments.values()) {
    const studyUID = getSeries(seriesUID)?.studyInstanceUID
    const studio = state.studies.find((s) => s.studyInstanceUID === studyUID)
    if (studio) pazienti.add(`${studio.patientId}\u0000${studio.patientName}`)
  }
  return pazienti.size > 1
}

/**
 * Esegue `fn` al prossimo fotogramma, con un ripiego a tempo se la finestra non ne produce (occlusa).
 * Restituisce la funzione che **annulla** l'attesa (per il teardown: un aggiornamento pendente non
 * deve tenere in vita una cella smontata né scrivere in un layout che non è più il suo).
 */
function alProssimoFotogramma(fn: () => void): () => void {
  let fatto = false
  let raf = 0
  const esegui = (): void => {
    if (fatto) return
    fatto = true
    clearTimeout(ripiego)
    cancelAnimationFrame(raf)
    fn()
  }
  const ripiego = setTimeout(esegui, 100)
  raf = requestAnimationFrame(esegui)
  return () => {
    fatto = true
    clearTimeout(ripiego)
    cancelAnimationFrame(raf)
  }
}

/**
 * Un aggiornatore per viewport, per riallineare gli overlay al ritorno da una cella fuori schermo.
 * Trattiene le closure (quindi celle, canvas e listener) del layout corrente: `smontaOverlay` lo
 * svuota nel teardown dei viewport, altrimenti dopo l'uscita dall'MPR gli ultimi elementi smontati
 * restavano raggiungibili fino al montaggio successivo degli stessi id.
 */
const aggiornatori = new Map<string, { programma: () => void; spegni: () => void }>()

/** Gli id dei viewport che hanno un aggiornatore: per l'autorun (`OVERLAY-SMONTAGGIO`). */
export const idAggiornatoriOverlay = (): string[] => [...aggiornatori.keys()].sort()

/** Toglie gli aggiornatori e cancella gli aggiornamenti pendenti (teardown dei viewport). */
export function smontaOverlay(): void {
  for (const a of aggiornatori.values()) a.spegni()
  aggiornatori.clear()
}

/**
 * Smonta l'aggiornatore di **un** riquadro, quello che `liberaRiquadro` ricrea. Gli
 * ascoltatori stanno sugli elementi della cella vecchia e possono ancora ricevere eventi da una
 * `setStack` tardiva: l'aggiornatore spento non scrive più.
 */
export function smontaOverlayDi(viewportId: string): void {
  const a = aggiornatori.get(viewportId)
  if (!a) return
  a.spegni()
  aggiornatori.delete(viewportId)
}

/**
 * Riallinea gli overlay dei viewport indicati: quelli delle celle fuori schermo non si aggiornano
 * finché restano nascoste, e al ritorno la transizione di layout li rimette a posto. Costa una
 * lettura e un confronto per angolo, e non scrive niente se i testi non sono cambiati.
 */
export function riallineaOverlay(viewportIds: readonly string[]): void {
  if (provaOverlay.senzaRiallineamento) return
  for (const id of viewportIds) aggiornatori.get(id)?.programma()
}

/** Aggancia gli overlay d'angolo (dati paziente, W/L, indice slice, zoom) a un viewport. */
export function attachOverlays(viewportId: string): void {
  const cell = cellOf(viewportId)
  if (!cell) return
  const vpEl = cell.querySelector('.vp') as HTMLDivElement

  // Al più un aggiornamento per fotogramma: uno zoom sincronizzato o un resize emettono decine di
  // eventi di camera, e ricalcolare i testi a ognuno non cambia ciò che si vede. Una cella
  // fuori schermo (piano singolo in MPR) non si aggiorna: la transizione la riallinea al ritorno.
  let inCoda = false
  let annullaPendente: (() => void) | null = null
  // Spento da `spegni` (teardown dei viewport o `smontaOverlayDi`): un listener di un elemento
  // vecchio non programma più niente e l'aggiornamento in attesa è già annullato.
  let spento = false
  const programma = (): void => {
    if (spento || inCoda) return
    inCoda = true
    annullaPendente = alProssimoFotogramma(() => {
      inCoda = false
      annullaPendente = null
      if (cell.classList.contains('cell-offscreen') || provaOverlay.fermo) return
      contatori.overlayAggiornamenti++
      const t0 = performance.now()
      try {
        aggiorna()
      } finally {
        registraDurataOverlay(performance.now() - t0)
      }
    })
  }
  aggiornatori.set(viewportId, {
    programma,
    spegni: () => {
      annullaPendente?.()
      annullaPendente = null
      inCoda = false
      spento = true
    }
  })
  const aggiorna = (): void => {
    let vp: Types.IViewport | undefined
    try {
      vp = getEngine().getViewport(viewportId)
    } catch {
      return
    }
    if (!vp) return

    const isMpr = state.layout === 'mpr'
    const seriesUID = isMpr ? state.mprSeriesUID : state.assignments.get(viewportId)
    const series = getSeries(seriesUID ?? undefined)
    const study = state.studies.find((s) => s.studyInstanceUID === series?.studyInstanceUID)

    const tl: string[] = []
    // Il `^` del nome DICOM si legge come spazio. Il valore grezzo lo mostra il tooltip della
    // sidebar: l'overlay lascia passare il mouse, un `title` qui non comparirebbe mai.
    if (study) {
      tl.push(nomeLeggibile(study.patientName))
      tl.push(t('sidebar.idPaziente', { id: study.patientId }))
      // Nascita ed età alla data dello studio: con due omonimi è ciò che
      // li distingue. Una nascita non valida si mostra grezza, senza età.
      const nascita = rigaNascita(study.patientBirthDate, study.studyDate, true)
      if (nascita) tl.push(nascita)
      if (study.studyDate) tl.push(fmtDicomDate(study.studyDate, true))
    }
    setCorner(cell, 'tl', tl)
    // Con pazienti diversi nei riquadri ogni overlay del paziente prende il riquadro. Si
    // riscrivono tutti gli angoli, non solo questo: l'altro riquadro non si ridisegna da sé.
    if (state.layout !== 'mpr') {
      const diversi = pazientiDiversi()
      for (const angolo of document.querySelectorAll('#viewports .ov-tl')) {
        angolo.classList.toggle('patient-box', diversi)
      }
    }

    const tr: string[] = []
    if (series) tr.push(`${series.modality} · ${series.seriesDescription}`)
    try {
      const props = (vp as Types.IStackViewport).getProperties()
      const range = props?.voiRange
      if (range) {
        const wl = csUtils.windowLevel.toWindowLevel(range.lower, range.upper)
        tr.push(t('overlay.finestra', { w: Math.round(wl.windowWidth), l: Math.round(wl.windowCenter) }))
      }
    } catch {
      // viewport senza VOI
    }
    // Il MIP vale sui tre piani insieme: ogni riquadro lo dichiara, o chi guarda una
    // ricostruzione "troppo densa" non saprebbe perché.
    if (isMpr && state.mipThicknessMm) tr.push(t('overlay.mip', { mm: state.mipThicknessMm }))
    // Il grezzo si dichiara finché l'MPR resta aperta, non solo nella barra di stato al
    // momento dell'ingresso: il giudizio
    // è quello dell'indice, qui lo si legge soltanto.
    // La riga resta una riga di `.ov-tr` (l'autorun la legge lì) ma il CSS la porta sotto il
    // tag del piano (`.warn-tag`) e la cella abbassa i dati (`mpr-grezza`).
    // Lo stesso vale per un volume fatto col solo tratto continuo della serie.
    const avvisi: string[] = []
    if (isMpr && series?.mprQuality === 'coarse') avvisi.push(t('overlay.bassaRisoluzione'))
    if (isMpr && series?.mprTratto) {
      avvisi.push(t('overlay.tratto', { n: series.mprTratto.quante, totale: series.imageIds.length }))
    }
    const grezza = avvisi.length > 0
    const classiTr: Record<number, string> = {}
    if (grezza) {
      classiTr[tr.length] = 'warn-tag'
      tr.push(avvisi.join(' · '))
    }
    cell.classList.toggle('mpr-grezza', grezza)
    setCorner(cell, 'tr', tr, classiTr)

    const bl: string[] = []
    const classiBl: Record<number, string> = {}
    if (!isMpr) {
      const stackVp = vp as Types.IStackViewport
      if (typeof stackVp.getCurrentImageIdIndex === 'function' && series) {
        const idx = stackVp.getCurrentImageIdIndex()
        if (idx >= 0) {
          bl.push(t('overlay.immagine', { i: idx + 1, n: series.imageIds.length }))
          // «Allinea qui»: il riquadro ancorato lo dichiara, come `MIP n mm`
          // dichiara lo spessore: lo stato che cambia lo scorrimento si legge sul riquadro.
          if (state.allineamento?.has(viewportId)) {
            classiBl[bl.length] = 'badge-allinea'
            bl.push(t('overlay.allineato'))
          }
          const inst = series.instances[idx]
          const id = stackVp.getCurrentImageId?.()
          const info = id ? lookup(id)?.inst : inst
          if (info?.sliceLocation !== undefined) bl.push(t('overlay.posizione', { mm: info.sliceLocation.toFixed(1) }))
        }
      }
    }
    setCorner(cell, 'bl', bl, classiBl)

    const br: string[] = []
    try {
      const zoom = (vp as Types.IStackViewport).getZoom?.()
      if (zoom) br.push(`${Math.round(zoom * 100)}%`)
    } catch {
      // niente zoom disponibile
    }
    setCorner(cell, 'br', br)
  }

  vpEl.addEventListener(Enums.Events.IMAGE_RENDERED, programma)
  vpEl.addEventListener(Enums.Events.STACK_NEW_IMAGE, programma)
  vpEl.addEventListener(Enums.Events.VOI_MODIFIED, programma)
  vpEl.addEventListener(Enums.Events.CAMERA_MODIFIED, programma)
  // Il badge MIP si aggiorna con l'IMAGE_RENDERED che `setMipSlab` provoca con il suo
  // `renderViewports`: niente `on('mip-changed')` qui, perché lo store non ha `off` e un
  // ascoltatore per cella si sarebbe accumulato a ogni cambio di layout.
}
