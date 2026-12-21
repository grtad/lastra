import { utilities as csUtils, type Types } from '@cornerstonejs/core'
import { getEngine } from './engine'
import { MPR_IDS } from './layout'
import { state } from './state'
import { t } from '../../../shared/testi'

export interface WindowPreset {
  key: string
  label: string
  ww: number
  wc: number
}

export const WINDOW_PRESETS: WindowPreset[] = [
  { key: 'brain', label: t('preset.encefalo'), ww: 80, wc: 40 },
  { key: 'subdural', label: t('preset.subdurale'), ww: 200, wc: 70 },
  { key: 'bone', label: t('preset.osso'), ww: 2500, wc: 480 },
  { key: 'soft', label: t('preset.tessutiMolli'), ww: 400, wc: 50 },
  { key: 'lung', label: t('preset.polmone'), ww: 1500, wc: -600 },
  { key: 'angio', label: t('preset.angio'), ww: 700, wc: 180 },
  { key: 'spine-mr', label: t('preset.defaultDicom'), ww: 0, wc: 0 }
]

function applyTo(viewportId: string, ww: number, wc: number): void {
  const vp = getEngine().getViewport(viewportId) as
    | Types.IStackViewport
    | Types.IVolumeViewport
    | undefined
  if (!vp) return
  if (ww <= 0) {
    // Default DICOM: si torna al VOI dell'header
    // CS-AGGANCIO(8): `resetProperties` riporta il VOI dell'header — verifica: `StackViewport.js`/`VolumeViewport.js` `resetProperties`
    vp.resetProperties()
  } else {
    vp.setProperties({ voiRange: csUtils.windowLevel.toLowHighRange(ww, wc) })
  }
  vp.render()
}

/** Applica un preset finestra al viewport attivo (a tutti e tre in MPR). */
export function applyPreset(key: string): void {
  const preset = WINDOW_PRESETS.find((p) => p.key === key)
  if (!preset) return
  if (state.layout === 'mpr') {
    for (const id of MPR_IDS) applyTo(id, preset.ww, preset.wc)
  } else {
    applyTo(state.activeViewportId, preset.ww, preset.wc)
  }
}

/** True se il viewport attivo mostra la scala di grigi invertita. */
export function activeViewportInverted(): boolean {
  try {
    const vp = getEngine().getViewport(state.activeViewportId) as
      | Types.IStackViewport
      | Types.IVolumeViewport
      | undefined
    // Sui volume viewport getProperties può restituire null
    return vp?.getProperties()?.invert ?? false
  } catch {
    return false
  }
}

/**
 * Inverte la scala di grigi (utile su CR/DX e RM). In MPR si applica ai tre viewport.
 * Nota: setStack() azzera invert al cambio serie, quindi lo stato del pulsante
 * va sempre riletto dal viewport, mai tenuto in una variabile propria.
 */
export function toggleInvert(): void {
  const ids = state.layout === 'mpr' ? [...MPR_IDS] : [state.activeViewportId]
  const target = !activeViewportInverted()
  for (const id of ids) {
    const vp = getEngine().getViewport(id) as
      | Types.IStackViewport
      | Types.IVolumeViewport
      | undefined
    if (!vp) continue
    vp.setProperties({ invert: target })
    vp.render()
  }
}
