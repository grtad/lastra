// Scenari a stack dell'autorun: i passi che esistono per lo screenshot
// (preset e misure, confronto, inversione, repere) e lo screenshot dell'intera area (passo 16).
// Nessuno stato proprio, nessun effetto all'importazione.
import type { Types } from '@cornerstonejs/core'
import { CobbAngleTool, LengthTool } from '@cornerstonejs/tools'
import { closeAll, loadDirectory } from '../app'
import { getEngine } from '../viewer/engine'
import { setActiveViewport, setStackLayout } from '../viewer/layout'
import { applyPreset, toggleInvert } from '../viewer/presets'
import { setPrimaryTool, toggleReferenceLines } from '../viewer/tools'
import { showSeriesInViewport } from '../viewer/display'
import { toggleSync } from '../viewer/sync'
import { exportViewportsArea } from '../viewer/screenshot'
import { state } from '../viewer/state'
import { sleep, shot, addMeasurement } from './util'

/**
 * Passi 02-03: preset osso, Length (sulla barra di calibrazione del fantoccio, che deve dare 50.0
 * mm) e Cobb.
 */
export async function scenarioPresetEMisure(): Promise<void> {
  applyPreset('bone')
  await sleep(400)
  await shot('02-preset-osso')

  const vp = getEngine().getViewport(state.activeViewportId)
  const w = vp.element.clientWidth
  const h = vp.element.clientHeight
  setPrimaryTool('length')
  const isPhantom = state.studies[0]?.patientId === 'TEST001'
  if (isPhantom) {
    // Barra di calibrazione del fantoccio: estremi noti in coordinate mondo,
    // da x=-25.0 a x=+25.0 mm sulla slice corrente → il Length DEVE riportare 50.0 mm
    const zPos = 40.0
    addMeasurement(
      LengthTool.toolName,
      state.activeViewportId,
      [],
      [
        [-25.0, 50.0, zPos],
        [25.0, 50.0, zPos]
      ]
    )
  } else {
    addMeasurement(LengthTool.toolName, state.activeViewportId, [
      [w * 0.35, h * 0.4],
      [w * 0.6, h * 0.4]
    ])
  }
  setPrimaryTool('cobb')
  addMeasurement(CobbAngleTool.toolName, state.activeViewportId, [
    [w * 0.3, h * 0.6],
    [w * 0.6, h * 0.58],
    [w * 0.32, h * 0.78],
    [w * 0.6, h * 0.86]
  ])
  await sleep(600)
  await shot('03-misure')
}

/**
 * Passo 05: confronto 1×2 sincronizzato sulle prime due serie (il layout 1×2 lo ha già messo
 * l'uscita dall'MPR).
 */
export async function scenarioConfronto(): Promise<void> {
  const all = [...state.seriesByUID.values()]
  if (all.length >= 2) {
    await showSeriesInViewport('vp-1', all[0].seriesInstanceUID)
    await showSeriesInViewport('vp-2', all[1].seriesInstanceUID)
    if (!state.syncEnabled) toggleSync()
  }
  await sleep(1000)
  await shot('05-confronto')
}

/**
 * Passo 06: inversione della finestra sulla radiografia (CR).
 */
export async function scenarioInversione(): Promise<void> {
  if (state.syncEnabled) toggleSync()
  setStackLayout('1x1')
  const cr = [...state.seriesByUID.values()].find((s) => s.modality === 'CR')
  if (cr) {
    await showSeriesInViewport('vp-1', cr.seriesInstanceUID)
    await sleep(400)
    toggleInvert()
    await sleep(300)
    await shot('06-inversione')
    toggleInvert()
  }
}

/**
 * Passo 07: repere di livello, assiale + localizer sagittale (stesso FoR).
 */
export async function scenarioRepere(): Promise<void> {
  const axial = [...state.seriesByUID.values()].find((s) => s.isVolumetric && s.imageIds.length > 10)
  const localizer = [...state.seriesByUID.values()].find((s) =>
    s.seriesDescription.toLowerCase().includes('localizer')
  )
  if (axial && localizer) {
    setStackLayout('1x2')
    await showSeriesInViewport('vp-1', axial.seriesInstanceUID)
    await showSeriesInViewport('vp-2', localizer.seriesInstanceUID)
    setActiveViewport('vp-1')
    const vpAx = getEngine().getViewport('vp-1') as Types.IStackViewport
    await vpAx.setImageIdIndex(Math.floor(axial.imageIds.length * 0.75))
    vpAx.render()
    await sleep(800)
    await shot('07-repere')
  }
}

/**
 * Passo 16 — screenshot dell'intera area di visualizzazione.
 *
 * Blocco autonomo: rimette in piedi la scena da sé (i passi precedenti chiudono lo studio e
 * aprono il CD senza header) invece di appoggiarsi allo stato lasciato da quello prima.
 * Lo scenario è quello che il vecchio screenshot non sapeva fare: 2×2 con tre serie, una
 * misura e le repere di livello accese. La verifica che conta è la **larghezza** del PNG: un
 * file largo quanto un riquadro vorrebbe dire che si è catturato il solo viewport attivo. Le
 * dimensioni le legge il main dall'IHDR, perché qui non c'è filesystem.
 */
export async function passoScreenshotArea(dir: string, dir2?: string): Promise<void> {
  await closeAll()
  await window.api.autorunAllow()
  await loadDirectory(dir)
  if (dir2) await loadDirectory(dir2)
  await sleep(300)

  const serie = [...state.seriesByUID.values()]
  const assiale = serie.find((s) => s.isVolumetric && s.imageIds.length > 10)
  const localizer = serie.find((s) => s.seriesDescription.toLowerCase().includes('localizer'))
  const cr = serie.find((s) => s.modality === 'CR')
  // Tre serie distinte: le preferite se ci sono, altrimenti le prime che capitano.
  const scelte: string[] = []
  for (const s of [assiale, localizer, cr, ...serie]) {
    if (s && !scelte.includes(s.seriesInstanceUID) && scelte.length < 3) {
      scelte.push(s.seriesInstanceUID)
    }
  }
  if (scelte.length < 3) {
    console.log(`SCREENSHOT-AREA: FALLITO (servono tre serie, trovate ${scelte.length})`)
    return
  }

  setStackLayout('2x2')
  await showSeriesInViewport('vp-1', scelte[0])
  await showSeriesInViewport('vp-2', scelte[1])
  await showSeriesInViewport('vp-3', scelte[2])
  setActiveViewport('vp-1')
  if (!state.refLinesEnabled) toggleReferenceLines()

  // Una misura sul riquadro attivo: nello screenshot deve comparire il layer SVG delle
  // annotazioni, che è proprio la parte che il vecchio percorso componeva a mano.
  const vp1 = getEngine().getViewport('vp-1') as Types.IStackViewport
  await vp1.setImageIdIndex(Math.floor(vp1.getImageIds().length * 0.5))
  vp1.render()
  const w = vp1.element.clientWidth
  const h = vp1.element.clientHeight
  setPrimaryTool('length')
  addMeasurement(LengthTool.toolName, 'vp-1', [
    [w * 0.3, h * 0.4],
    [w * 0.7, h * 0.55]
  ])
  await sleep(900)

  const cella = document.querySelector('#viewports .cell') as HTMLElement | null
  const area = document.getElementById('viewports') as HTMLElement | null
  const dpr = window.devicePixelRatio || 1
  const larghezzaCella = (cella?.getBoundingClientRect().width ?? 0) * dpr

  const salvato = await exportViewportsArea('16-screenshot-area')
  const png = await window.api.autorunPngSize('16-screenshot-area.png')
  // Le tacche del riquadro attivo devono essere tornate: la classe di cattura è un
  // travestimento di un fotogramma, non uno stato.
  const tacchePulite = !area?.classList.contains('capturing')
  const abbastanzaLargo = !!png && png.width > larghezzaCella * 1.5
  console.log(
    `SCREENSHOT-AREA: ${png ? `${png.width}x${png.height}` : 'nessun PNG'} ` +
      `(riquadro singolo ~${Math.round(larghezzaCella)} px, file "${salvato ?? '—'}") ` +
      `(${salvato && png && abbastanzaLargo && tacchePulite ? 'OK' : 'FALLITO'})`
  )
}
