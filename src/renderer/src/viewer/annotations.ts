import { eventTarget, type Types } from '@cornerstonejs/core'
import {
  AngleTool,
  annotation,
  CobbAngleTool,
  Enums as csToolsEnums,
  ReferenceLinesTool,
  LengthTool,
  ProbeTool,
  utilities as csToolsUtils
} from '@cornerstonejs/tools'
import { currentViewportIds } from './layout'
import { on, setStatus, state } from './state'
import { getEngine, motoreDi, postoDelMotore } from './engine'
import { lookup } from '../dicom/metadata'
import { volumeIdFor } from './mpr'
import { decidiAppartenenza, dimenticaAnnotazione, proprietariDi, registraProprietari, riprendiAnnotazione, sospendiAnnotazione } from './appartenenza'
import { provaChiusuraStudio } from './sessione-stato'
import { chiaveDiStatisticaChiusa } from './chiusura-calcolo'
import type { StudyInfo } from '../types'
import { t, tn } from '../../../shared/testi'

function rerender(): void {
  // Cornerstone vuole gli id del motore, non i posti logici (`vp-N`).
  csToolsUtils.triggerAnnotationRenderForViewportIds(currentViewportIds().map(motoreDi))
}

/** Elimina le annotazioni selezionate (tasto Canc: la chiama il dispatcher di `ui/tastiera.ts`). */
export function deleteSelected(): void {
  const selected = annotation.selection.getAnnotationsSelected()
  if (selected.length === 0) return
  for (const uid of selected) annotation.state.removeAnnotation(uid)
  rerender()
  setStatus(tn('annotazioni.eliminate', selected.length))
}

/** Elimina tutte le annotazioni di tutti i viewport. */
export function clearAllAnnotations(): void {
  annotation.state.removeAllAnnotations()
  rerender()
  setStatus(t('annotazioni.tutteEliminate'))
}

// ---------------------------------------------------------------------------------------------
// Appartenenza delle annotazioni, registrata alla nascita (la mappa sta in
// `appartenenza.ts`). Si registrano le sole misure dell'utente, per elenco chiuso: le repere hanno
// la loro regola (proprietari che si accumulano, scritti quando `tools.ts` sceglie la sorgente) e
// il crosshair dell'MPR non è una misura e non deve entrare nel conteggio della conferma.
const STRUMENTI_DI_MISURA = new Set<string>([LengthTool.toolName, AngleTool.toolName, CobbAngleTool.toolName, ProbeTool.toolName])

interface DettaglioAnnotazione {
  annotation?: { annotationUID?: string; metadata?: { toolName?: string; referencedImageId?: string; volumeId?: string } }
  viewportId?: string
}

function studioDellaSerie(seriesUID: string | null | undefined): StudyInfo | undefined {
  if (!seriesUID) return undefined
  return state.studies.find((st) => st.series.some((s) => s.seriesInstanceUID === seriesUID))
}

/**
 * Gli studi del riquadro in cui la misura nasce. In MPR lo studio della serie ricostruita. In
 * stack **due** quando divergono: lo studio dell'immagine presentata e quello della pila
 * richiesta (assegnata Y con la prima immagine ferma, il riquadro mostra ancora i pixel di X, e
 * una misura presa in quella finestra misura X).
 */
function studiDellaNascita(viewportId: string): StudyInfo[] {
  if (state.layout === 'mpr') return [studioDellaSerie(state.mprSeriesUID)].filter((s): s is StudyInfo => !!s)
  const studi: StudyInfo[] = []
  const richiesta = studioDellaSerie(state.assignments.get(postoDelMotore(viewportId)))
  if (richiesta) studi.push(richiesta)
  if (provaChiusuraStudio.senzaImmaginePresentata) return studi
  const vp = getEngine().getViewport(viewportId) as Types.IStackViewport | undefined
  const presentata = vp?.getCornerstoneImage?.()?.imageId
  const studioPresentata = presentata ? lookup(presentata)?.study : undefined
  if (studioPresentata && studioPresentata !== richiesta) studi.push(studioPresentata)
  return studi
}

// CS-AGGANCIO(56): `ANNOTATION_ADDED` porta nel `detail` il `viewportId` del riquadro di nascita (verificato 16 su 16, stack e tre piani MPR); il Probe sul sagittale e sul coronale non ha né `referencedImageId` né `volumeId`
function onNascita(evt: Event): void {
  try {
    const { annotation: ann, viewportId } = ((evt as CustomEvent).detail ?? {}) as DettaglioAnnotazione
    const uid = ann?.annotationUID
    if (!uid) return
    if (ann?.metadata?.toolName === ReferenceLinesTool.toolName) {
      registraRepere()
      return
    }
    if (!STRUMENTI_DI_MISURA.has(ann?.metadata?.toolName ?? '')) return
    if (provaChiusuraStudio.senzaAppartenenzaNascita) return
    // Una misura che torna con Ripeti riprende i proprietari che aveva, anche se
    // l'annuncio non porta un riquadro.
    if (!provaChiusuraStudio.senzaVociSospese && riprendiAnnotazione(uid)) return
    // Se il riquadro d'origine non c'è più, Cornerstone ripete
    // l'annuncio per ogni riquadro con lo stesso FrameOfReference (`triggerAnnotationAddedForFOR`).
    // Una misura nasce una volta: chi ha già proprietari non ne riceve altri dagli annunci successivi.
    if (!provaChiusuraStudio.senzaNascitaUnica && proprietariDi(uid) !== undefined) return
    if (!viewportId) return
    registraProprietari(uid, studiDellaNascita(viewportId))
  } catch (e) {
    // Un ascoltatore di Cornerstone non deve sollevare; senza voce resta il ripiego sui metadati.
    console.error('appartenenza della misura non registrata', e)
  }
}

function onRimozione(evt: Event): void {
  const uid = ((evt as CustomEvent).detail as DettaglioAnnotazione | undefined)?.annotation?.annotationUID
  if (!uid) return
  if (provaChiusuraStudio.senzaVociSospese) dimenticaAnnotazione(uid)
  else sospendiAnnotazione(uid)
}

/**
 * I proprietari delle repere sono gli studi delle serie che sono state la loro sorgente,
 * e si **accumulano**: quando la sorgente passa da X a Y Cornerstone riusa la stessa annotazione
 * (stesso UID, metadati ancora di X), quindi chiudere X o Y la deve togliere. La sorgente è il
 * riquadro attivo (`updateReferenceLines`); si scrive a ogni annotazione nuova delle repere e a
 * ogni gesto che può cambiare la sorgente. In MPR le repere non ci sono.
 */
// CS-AGGANCIO(57): `ReferenceLinesTool._init` riusa `editData.annotation` (stesso UID, metadati della prima sorgente) quando la sorgente cambia
function registraRepere(): void {
  if (state.layout === 'mpr') return
  // Come per le misure, anche lo studio dell'immagine
  // **mostrata**. Cornerstone calcola le repere da `getImageData()`, che nella finestra in cui il
  // riquadro chiede Y e mostra ancora X dà la geometria di X.
  const sorgenti = provaChiusuraStudio.senzaRepereMostrata
    ? [studioDellaSerie(state.assignments.get(state.activeViewportId))].filter((s): s is StudyInfo => !!s)
    : studiDellaNascita(motoreDi(state.activeViewportId))
  if (sorgenti.length === 0) return
  for (const ann of annotation.state.getAllAnnotations()) {
    const uid = ann.annotationUID
    if (!uid || ann.metadata?.toolName !== ReferenceLinesTool.toolName) continue
    if (provaChiusuraStudio.senzaProprietariAccumulati) dimenticaAnnotazione(uid)
    registraProprietari(uid, sorgenti)
  }
}

/** Una volta, all'avvio: stessa funzione, `addEventListener` non la duplica. */
export function initAppartenenza(): void {
  eventTarget.addEventListener(csToolsEnums.Events.ANNOTATION_ADDED, onNascita)
  eventTarget.addEventListener(csToolsEnums.Events.ANNOTATION_REMOVED, onRimozione)
  for (const evento of ['active-viewport-changed', 'assignment-changed', 'layout-changed'] as const) on(evento, registraRepere)
}

/** Il ripiego per un'annotazione senza voce: `referencedImageId` e `volumeId` dei metadati. */
function ripiegoMetadati(studio: StudyInfo) {
  return (ann: DettaglioAnnotazione['annotation']): boolean => {
    const md = ann?.metadata
    if (md?.referencedImageId) return lookup(md.referencedImageId)?.study === studio
    if (md?.volumeId) return studio.series.some((s) => volumeIdFor(s.seriesInstanceUID) === md.volumeId)
    return false
  }
}

/** Vero se l'annotazione appartiene allo studio: la mappa, o il ripiego sui metadati. */
export function misuraDelloStudio(ann: NonNullable<DettaglioAnnotazione['annotation']>, studio: StudyInfo): boolean {
  return decidiAppartenenza(ann, studio, ripiegoMetadati(studio))
}

/**
 * Quante misure ci sono: tutte (conferma di «Elimina tutte le misure») o quelle di
 * uno studio (conferma della crocetta), con lo stesso predicato che le toglie
 * alla chiusura (`misuraDelloStudio`).
 */
export function contaMisure(studio?: StudyInfo): number {
  return annotation.state
    .getAllAnnotations()
    .filter((a) => STRUMENTI_DI_MISURA.has(a.metadata?.toolName ?? '') && (studio === undefined || misuraDelloStudio(a, studio))).length
}

/**
 * Un Probe di Y mosso mentre il riquadro presentava ancora X
 * scrive il valore letto su X sotto la chiave di **Y**, e `togliStatisticheChiuse`, che va per chiave,
 * non lo vede. A ogni chiusura di uno studio ogni Probe rimasto perde tutte le statistiche, e Cornerstone
 * le rifà al disegno dai pixel presentati (`ProbeTool.renderAnnotation` ricalcola una chiave assente):
 * il rimedio non dipende da come il valore sbagliato ci sia finito.
 */
// CS-AGGANCIO(62): `ProbeTool.renderAnnotation` ricalcola `cachedStats[targetId]` quando manca — verifica: `tools/dist/esm/tools/annotation/ProbeTool.js` `renderAnnotation`
export function ricalcolaProbeRimasti(): void {
  let toccati = false
  for (const ann of annotation.state.getAllAnnotations()) {
    if (ann.metadata?.toolName !== ProbeTool.toolName) continue
    const dati = ann.data as { cachedStats?: Record<string, unknown> } | undefined
    if (!dati) continue
    dati.cachedStats = {}
    ann.invalidated = true
    toccati = true
  }
  if (!toccati) return
  for (const vp of getEngine().getViewports()) {
    try {
      csToolsUtils.triggerAnnotationRender(vp.element)
    } catch {
      // Un riquadro già smontato non ha niente da ridisegnare.
    }
  }
}

/** Una misura che resta non deve tenere valori letti sui pixel dello studio chiuso. */
export function togliStatisticheChiuse(imageIds: readonly string[], volumeIds: readonly string[]): void {
  const immagini = new Set(imageIds)
  const volumi = new Set(volumeIds)
  for (const ann of annotation.state.getAllAnnotations()) {
    const stats = (ann.data as { cachedStats?: Record<string, unknown> } | undefined)?.cachedStats
    if (!stats) continue
    for (const chiave of Object.keys(stats)) {
      if (chiaveDiStatisticaChiusa(chiave, immagini, volumi)) delete stats[chiave]
    }
  }
}
