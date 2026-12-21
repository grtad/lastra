import { getEnabledElement, StackViewport } from '@cornerstonejs/core'
import { StackScrollTool, type Types as ToolTypes } from '@cornerstonejs/tools'

/**
 * Lo scorrimento di Lastra: come quello di Cornerstone, ma fermo su un riquadro a pila vuota.
 * `StackScrollTool._scroll` (rotella) e `_scrollDrag` (trascinamento) arrivano a
 * `utilities.scroll`, che su una pila senza immagini solleva `Scroll::Stack Viewport has no images`:
 * l'errore usciva in console e nel registro a ogni tacca di rotella sul secondo riquadro vuoto di un 1×2.
 * I viewport volume (MPR) passano com'erano.
 *
 * Eredita il `toolName` statico (`StackScroll`): chi registra o interroga per nome prende lei.
 */
// CS-AGGANCIO(61): `mouseWheelCallback`, `mouseDragCallback` e `touchDragCallback` di `StackScrollTool` (5.19.6) passano a `utilities.scroll` senza guardare la pila — verifica: `tools/dist/esm/tools/StackScrollTool.js`
export class LastraStackScrollTool extends StackScrollTool {
  override mouseWheelCallback(evt: ToolTypes.EventTypes.MouseWheelEventType): void {
    if (pilaVuota(evt.detail.element)) return
    super.mouseWheelCallback(evt)
  }

  override mouseDragCallback(evt: ToolTypes.EventTypes.InteractionEventType): void {
    if (pilaVuota(evt.detail.element)) return
    super.mouseDragCallback(evt)
  }

  override touchDragCallback(evt: ToolTypes.EventTypes.InteractionEventType): void {
    if (pilaVuota(evt.detail.element)) return
    super.touchDragCallback(evt)
  }
}

function pilaVuota(element: HTMLDivElement | undefined): boolean {
  if (!element) return false
  try {
    const viewport = getEnabledElement(element)?.viewport
    return viewport instanceof StackViewport && viewport.getImageIds().length === 0
  } catch {
    return false
  }
}
