import { getShouldUseCPURendering, type Types } from '@cornerstonejs/core'
import { getEngine } from './engine'
import { setStatus, state } from './state'
import { t } from '../../../shared/testi'

export type VersoRotazione = 'destra' | 'sinistra'

export interface StatoOrientamento {
  /** Gradi in senso orario per chi guarda, 0-270 a passi di 90 (anche a immagine specchiata) */
  rotazione: number
  specchio: boolean
}

function viewportDi(viewportId: string): Types.IStackViewport | undefined {
  const vp = getEngine().getViewport(viewportId) as Types.IStackViewport | undefined
  // Un viewport vuoto (nessuna pila) non ha niente da ruotare.
  if (!vp || typeof vp.getRotation !== 'function' || vp.getImageIds().length === 0) return undefined
  return vp
}

/**
 * Il riquadro su cui agire, o niente. In MPR rifiuta senza dire nulla: i tre tasti non ci sono
 * (la barra li nasconde) e i piani si ruotano dalle maniglie del crosshair; qui resta solo la
 * guardia di chi chiamasse la funzione da fuori. Senza immagine lo dice in barra di stato.
 */
function riquadroOrientabile(): Types.IStackViewport | undefined {
  if (state.layout === 'mpr') return undefined
  const vp = viewportDi(state.activeViewportId)
  if (!vp) setStatus(t('orientamento.nessunaImmagine'), 'warn')
  return vp
}

/**
 * Rotazione e specchio del riquadro, riletti dal viewport a ogni chiamata e mai tenuti in
 * variabile. Sul GPU `setStack()` azzera lo specchio ma non la rotazione (sul CPU azzera entrambi: vedi
 * `azzeraOrientamento`, che `showSeriesInViewport` chiama al cambio serie).
 */
export function statoOrientamento(viewportId: string = state.activeViewportId): StatoOrientamento {
  const vp = viewportDi(viewportId)
  if (!vp) return { rotazione: 0, specchio: false }
  const gradi = Math.round(vp.getRotation()) % 360
  return {
    rotazione: (gradi + 360) % 360,
    specchio: vp.getCamera().flipHorizontal === true
  }
}

/**
 * Rotazione 0 e specchio spento, esplicitamente. Serve dove Cornerstone non lo garantisce: il
 * cambio serie conserva la rotazione (`_updateActorToDisplayImageId` rimette la presentazione
 * salvata anche a pila nuova), e nel ripiego CPU "Reimposta" non scrive `viewport.rotation` e
 * azzera solo `viewport.hflip`, lasciando `flipHorizontal` com'era (`resetCamera.js` del ripiego).
 */
// CS-AGGANCIO(27): sul GPU `setStack` azzera gli specchi ma non la rotazione (`_updateActorToDisplayImageId` rimette `getViewPresentation()`); sul CPU `_updateToDisplayImageCPU` rimette il viewport di default (rotazione 0) — verifica: `StackViewport.js` `setStack`/`_updateActorToDisplayImageId`/`_updateToDisplayImageCPU`
// CS-AGGANCIO(28): sul ripiego CPU `resetCamera` non riporta la rotazione e lascia `flipHorizontal` com'era — verifica: `helpers/cpuFallback/rendering/resetCamera.js`, `StackViewport.js` `resetCameraCPU`/`getCameraCPU`
export function azzeraOrientamento(vp: Types.IStackViewport): void {
  vp.setCamera({ flipHorizontal: false, flipVertical: false })
  vp.setViewPresentation({ rotation: 0 })
}

/**
 * Ruota di 90° il riquadro attivo, **in termini di schermo**: "destra" è sempre il senso
 * orario per chi guarda. Il segno non si deduce: lo decide `ROTAZIONE-VERSO` dell'autorun
 * proiettando un punto del mondo, anche a immagine specchiata. Sul ripiego CPU la matrice
 * mette lo specchio prima della rotazione, e la rotazione positiva è ancora oraria.
 */
export function ruotaAttivo(verso: VersoRotazione): boolean {
  const vp = riquadroOrientabile()
  if (!vp) return false
  const { rotazione } = statoOrientamento()
  const passo = verso === 'destra' ? 90 : -90
  // `setRotation` esiste ma è `protected` nei tipi: la via pubblica è `setViewPresentation`, che
  // rimette zoom, aspetto e specchio ai valori che già hanno e cambia la sola rotazione.
  // CS-AGGANCIO(25): `setViewPresentation({ rotation })` conserva zoom, pan e specchio; sul GPU `setRotationGPU` conserva il pan e `getRotation` dopo uno specchio legge il complemento — verifica: `Viewport.js` `setViewPresentation`, `StackViewport.js` `setRotationGPU`/`getRotationGPU`, `utilities/adjustInitialViewUp.js`
  vp.setViewPresentation({ rotation: (rotazione + passo + 360) % 360 })
  vp.render()
  return true
}

/**
 * Specchio orizzontale **sullo schermo** del riquadro attivo: lo rimette dritto la seconda
 * volta. Sul GPU `flipHorizontal` lo è già (specchia attorno al viewUp) e Cornerstone fa da sé
 * il complemento dell'angolo letto. Sul ripiego CPU lo specchio è dell'immagine e precede la
 * rotazione (`calculateTransform`: R·F): per ottenere M·R(a)·F = R(−a)·(M·F) si inverte lo
 * specchio **e** si nega l'angolo, che è la stessa lettura complementare del GPU.
 */
export function specchiaAttivo(): boolean {
  const vp = riquadroOrientabile()
  if (!vp) return false
  const { rotazione, specchio } = statoOrientamento()
  vp.setCamera({ flipHorizontal: !specchio })
  // CS-AGGANCIO(26): sul ripiego CPU lo specchio è dell'immagine e precede la rotazione (matrice R·F): per specchiare sullo schermo si inverte lo specchio e si nega l'angolo — verifica: `calculateTransform.js`, `StackViewport.js` `setFlipCPU`/`setRotationCPU`
  if (getShouldUseCPURendering()) vp.setViewPresentation({ rotation: (360 - rotazione) % 360 })
  vp.render()
  return true
}
