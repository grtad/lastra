// Che cosa mostra ogni riquadro a pila, per rimetterlo com'era dopo una caduta della scheda video (1.4.1). La foto si
// aggiorna prima di ogni smontaggio, quindi anche entrando in MPR, dove le pile spariscono. Niente qui dentro cambia ciò
// che si vede: la usa solo `recupero.ts`.
import type { Types } from '@cornerstonejs/core'
import { aperturaPendente } from './display'
import { getEngine } from './engine'
import { incidenteInCorso } from './scheda'
import { getSeries, on, state } from './state'

export interface FotoPila {
  seriesUID: string
  /** L'identificativo e non l'indice: la pila può essersi riordinata nel frattempo. */
  imageId: string
  /** Finestra e inversione; camera con zoom, spostamento, rotazione e specchio. */
  proprieta: ReturnType<Types.IStackViewport['getProperties']>
  camera: Types.ICamera
}

/** La manopola dell'autorun: rosso di `GPU-CADUTA-INTRECCI`, le foto delle serie chiuse restano. */
export const provaFoto = { senzaPotatura: false }

const foto = new Map<string, FotoPila>()
let attivo = 'vp-1'

/**
 * Rilegge i riquadri montati. Di un riquadro che sta ancora aprendo la sua serie, o che non c'è (in MPR), resta la foto di
 * prima, se la serie è la stessa: dopo due cadute di fila è l'unica buona. A scheda caduta non si rilegge più niente
 * (`allaCaduta`: la lettura dell'ultimo istante buono): ciò che il motore fermo ha in mano non l'ha visto nessuno.
 */
export function aggiornaFoto(allaCaduta = false): void {
  for (const [posto, f] of foto) if (!provaFoto.senzaPotatura && state.assignments.get(posto) !== f.seriesUID) foto.delete(posto)
  if (state.layout === 'mpr' || (incidenteInCorso() && !allaCaduta)) return
  attivo = state.activeViewportId
  for (const [posto, seriesUID] of state.assignments) {
    try {
      const vp = getEngine().getViewport(posto) as Types.IStackViewport | undefined
      if (!vp || typeof vp.getCornerstoneImage !== 'function' || aperturaPendente(posto)) continue
      // L'immagine mostrata, non quella chiesta: l'indice corrente cambia prima della lettura (CS-AGGANCIO(34)).
      const imageId = (vp.getCornerstoneImage() as { imageId?: string } | undefined)?.imageId
      if (!imageId || !getSeries(seriesUID)?.imageIds.includes(imageId)) continue
      foto.set(posto, { seriesUID, imageId, proprieta: vp.getProperties(), camera: vp.getCamera() })
    } catch {
      // un riquadro che non risponde tiene la foto di prima
    }
  }
}

export const fotoDi = (posto: string): FotoPila | undefined => foto.get(posto)
/** Il riquadro a pila attivo l'ultima volta. */
export const postoAttivo = (): string => attivo

/** Le serie chiuse non lasciano foto: «Chiudi» le toglie tutte, la chiusura di uno studio le sue. */
export function initFotoPile(): void {
  const pota = (): void => {
    if (provaFoto.senzaPotatura) return
    for (const [posto, f] of foto) if (!getSeries(f.seriesUID)) foto.delete(posto)
  }
  on('studies-changed', pota)
  on('studies-updated', pota)
}

/** Per le prove: quante foto restano. */
export const fotoTenute = (): number => foto.size
