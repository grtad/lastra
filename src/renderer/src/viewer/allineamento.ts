import type { Types } from '@cornerstonejs/core'
import { getEngine } from './engine'
import { currentViewportIds } from './layout'
import { emit, getSeries, on, setStatus, state } from './state'
import { dimenticaEchi, immagineMostrata, rebuildSync } from './sync'
import { riallineaOverlay } from '../ui/overlays'
import { t } from '../../../shared/testi'
import {
  completaAncora,
  descriviModo,
  geometriaAncora,
  indiceDaAncorare,
  provaAllineamento,
  richiestaAperta,
  type Ancora
} from './allineamento-calcolo'

/**
 * «Allinea qui». Due studi dello stesso paziente hanno FrameOfReference
 * diversi (pre e post operatorio): Cornerstone non li sincronizza, e a
 * passi diversi fra le slice nemmeno un confronto per indice reggerebbe. L'utente porta i riquadri
 * sullo stesso livello anatomico e preme il tasto: l'immagine corrente di ogni riquadro assegnato
 * diventa la sua **ancora**, e da lì lo scorrimento di uno muove gli altri (`sync.ts`,
 * `allineaBersaglio`; il calcolo è in `allineamento-calcolo.ts`). È una convenzione dell'utente,
 * non una registrazione geometrica: le repere di livello fra FoR diversi restano assenti.
 */

/** Interruttore del tasto «Allinea qui» e della voce del menu «Altro». */
export function toggleAllineamento(): void {
  if (state.allineamento) {
    togliAllineamento(t('allinea.tolto'))
    return
  }
  allineaQui()
}

/**
 * Registra l'immagine corrente di **ogni riquadro assegnato** come ancora (anche in 2×2) e
 * accende «Sincronizza» se era spento. Solo nei layout a stack, con almeno due riquadri.
 */
function allineaQui(): void {
  if (state.layout === 'mpr') {
    setStatus(t('allinea.nonInMpr'), 'warn')
    return
  }
  const ids = currentViewportIds().filter((id) => state.assignments.has(id))
  if (ids.length < 2) {
    setStatus(t('allinea.dueRiquadri'), 'warn')
    return
  }
  const ancore = new Map<string, Ancora>()
  for (const id of ids) {
    const seriesUID = state.assignments.get(id) as string
    const series = getSeries(seriesUID)
    const vp = getEngine().getViewport(id) as Types.IStackViewport | undefined
    const richiesto = vp?.getCurrentImageIdIndex?.()
    if (!series || !vp || typeof richiesto !== 'number' || richiesto < 0) {
      setStatus(t('allinea.senzaImmagine'), 'warn')
      return
    }
    // L'ancora è l'immagine che l'utente **vede**: `getCurrentImageIdIndex` Cornerstone lo aggiorna
    // prima della lettura, e su un disco lento il riquadro mostra ancora quella di prima. Con una
    // richiesta aperta non si àncora a un livello che lo schermo non mostra.
    const mostrato = immagineMostrata(vp)
    const indice = indiceDaAncorare(mostrato, richiesto)
    if (indice === null || richiestaAperta(mostrato, richiesto, vp.getTargetImageIdIndex())) {
      setStatus(t('allinea.attendi'), 'warn')
      return
    }
    ancore.set(id, { seriesUID, indice, n: vp.getImageIds().length, ...geometriaAncora(series.geometry, series.instances) })
  }
  state.allineamento = ancore
  const eraSincronizzato = state.syncEnabled
  state.syncEnabled = true
  rebuildSync()
  if (!eraSincronizzato) emit('sync-changed', true)
  emit('align-changed', true)
  riallineaOverlay(ids)
  setStatus(t('allinea.fatto', { modo: descriviModo([...ancore.values()]) }))
}

/**
 * Toglie l'allineamento. `rifaiSync` falso quando chi chiama è seguito dalla ricostruzione di
 * `main.ts` (`layout-changed`, `assignment-changed`) o ha già rifatto i synchronizer
 * (`toggleSync`): ricostruirli due volte accumula le closure inerti di `ELEMENT_DISABLED`.
 */
export function togliAllineamento(messaggio?: string, rifaiSync = true): void {
  const ancore = state.allineamento
  if (!ancore) return
  state.allineamento = null
  // Un'eco attesa vale solo per l'allineamento che l'ha chiesta (passo `ALLINEAMENTO-ECO-SPENTO`).
  dimenticaEchi()
  if (rifaiSync) rebuildSync()
  emit('align-changed', false)
  riallineaOverlay([...ancore.keys()])
  if (messaggio) setStatus(messaggio)
}

/**
 * Le invalidazioni: le ancore sono indici di pile precise, e con una pila diversa sotto sono
 * numeri a caso. Chiamata una volta da `initToolbar`, che gira **prima** delle sottoscrizioni di
 * `main.ts` a `layout-changed` e `assignment-changed` (`rebuildSync`): la ricostruzione dei
 * synchronizer trova l'allineamento già tolto.
 */
export function initAllineamento(): void {
  const attivo = (): Map<string, Ancora> | null => (provaAllineamento.senzaInvalidazioni ? null : state.allineamento)

  // Un riquadro ancorato riceve una serie: diversa, o la stessa riaperta dall'immagine 0.
  on('assignment-changed', (viewportId) => {
    const ancora = attivo()?.get(viewportId as string)
    if (!ancora) return
    // Un riquadro rimasto senza serie l'ha liberato la chiusura di uno studio: decide il suo passo
    // (l'allineamento cade solo se lo studio chiuso occupava un riquadro ancorato), qui si direbbe
    // «serie cambiata» a torto.
    if (!state.assignments.has(viewportId as string)) return
    const stessa = state.assignments.get(viewportId as string) === ancora.seriesUID
    togliAllineamento(stessa ? t('allinea.tolto.serieRiaperta') : t('allinea.tolto.serieCambiata'), false)
  })
  // Il cambio di layout smonta comunque i viewport; in MPR l'allineamento non sopravvive.
  on('layout-changed', () => {
    if (attivo()) togliAllineamento(t('allinea.tolto.layout'), false)
  })
  on('studies-changed', () => {
    if (attivo()) togliAllineamento(undefined, false)
  })
  // «Sincronizza» spento: `toggleSync` ha già rifatto i synchronizer, senza quello di serie né allineato.
  on('sync-changed', (acceso) => {
    if (acceso === false && attivo()) togliAllineamento(undefined, false)
  })
  // Una serie ancorata riordinata (la geometria arriva dopo, a pila già aperta) cambia gli indici.
  on('series-restacked', (seriesUID) => {
    const ancore = attivo()
    if (ancore && [...ancore.values()].some((a) => a.seriesUID === seriesUID)) {
      togliAllineamento(t('allinea.tolto.riordinata'))
    }
  })
  // Una serie ancorata che cresce (scansione in corso) non ha più le stesse ancore; una geometria
  // arrivata dopo l'ancoraggio (la passata di serie legge gli header di un disco con DICOMDIR)
  // completa invece passo e normale, e l'allineamento passa da «per indice» a «per posizione».
  on('studies-updated', (payload) => {
    const ancore = attivo()
    if (!ancore) return
    // La chiusura di uno studio decide da sé (l'allineamento cade solo se lo studio chiuso occupava
    // un riquadro ancorato): qui direbbe «nuove immagini».
    if ((payload as { removedStudies?: unknown[] } | undefined)?.removedStudies?.length) return
    let cambiato = false
    for (const [id, ancora] of ancore) {
      const series = getSeries(ancora.seriesUID)
      if (!series || series.imageIds.length !== ancora.n) {
        togliAllineamento(t('allinea.tolto.nuoveImmagini'))
        return
      }
      const completa = completaAncora(ancora, series.geometry, series.instances)
      if (completa !== ancora) {
        ancore.set(id, completa)
        cambiato = true
      }
    }
    if (cambiato) setStatus(t('allinea.aggiornato', { modo: descriviModo([...ancore.values()]) }))
  })
}
