import { getEnabledElement, type Types } from '@cornerstonejs/core'
import { CrosshairsTool, type Types as ToolTypes } from '@cornerstonejs/tools'

/**
 * Crosshair MPR di Lastra: come quello di Cornerstone, più la presa dal centro.
 *
 * Con tre piani il tool di serie disegna le linee a partire da 20 px dal centro
 * (`referenceLinesCenterGapRadius`, applicato quando gli altri viewport sono due) e decide cosa
 * si afferra misurando la distanza del cursore dai segmenti (6 px), un viewport "altro" per
 * volta. Dentro il buco non c'è nessun segmento a meno di 6 px: non si afferra nulla. Fuori dal
 * buco si è vicini a una linea sola: si muove un piano solo. Prendere due linee insieme
 * richiederebbe un punto a 6 px da due rette ortogonali e a 20 px dalla loro intersezione, che
 * non esiste. Da qui il "si muove solo un braccio per volta" visto sul campo.
 *
 * CS-AGGANCIO(14): interni del CrosshairsTool 5.19.6, invariati dalla 5.8.2 (`_pointNearTool`, `_getViewportsInfo`, `_getReferenceLineControllable`, `_getReferenceLineDraggableRotatable`, `editData`, `data.handles.activeOperation`, `OPERATION.DRAG = 1` replicato) — verifica: `CrosshairsTool.js` per primo a ogni bump
 * La sottoclasse ridefinisce `_pointNearTool`: entro `CENTER_GRIP_PX` dal centro proiettato
 * mette in `activeViewportIds` tutti gli altri viewport e dichiara l'operazione DRAG; il
 * `_dragCallback` ereditato fa il resto, applicando a ognuno la componente del delta lungo la
 * sua normale (`_applyDeltaShiftToViewportCamera`). Le maniglie di rotazione restano
 * prioritarie: Cornerstone le prova prima delle linee (`getHandleNearImagePoint`), sia al
 * passaggio del mouse sia alla selezione.
 *
 * Si poggia su tre interni di Cornerstone 5.19.6, invariati dalla 5.8.2 (`@cornerstonejs/tools/
 * dist/esm/tools/CrosshairsTool.js`), da ricontrollare sorgente alla mano a ogni aggiornamento:
 * 1. il metodo `_pointNearTool(element, annotation, canvasCoords, proximity)` (riga 1714; nella
 *    5.8.2 era la 1712), pubblico nel `.d.ts`, chiamato da `isPointNearTool` e da
 *    `mouseMoveCallback`;
 * 2. il campo `annotation.data.handles.activeOperation` letto dal `_dragCallback` (riga 1026; nella
 *    5.8.2 era la 1024);
 * 3. il valore numerico di `OPERATION.DRAG` (vedi la costante `DRAG` sotto).
 */

/**
 * Raggio della presa centrale, in px del canvas. È una hit area di Lastra, non una lettura del
 * buco grafico di Cornerstone: quello dipende da `mobile.enabled`, da
 * `referenceLinesCenterGapRatio` e dal numero di altre annotazioni (`CrosshairsTool.js:415-424`),
 * e riprodurne il calcolo per un'app da scrivania, dove vale sempre 20 px, sarebbe fragile
 * senza guadagno. Oggi coincide col buco, reso visibile da `centerPoint.enabled`.
 */
const CENTER_GRIP_PX = 20

/**
 * Ricopia `OPERATION.DRAG` di `CrosshairsTool.js:47-51` (5.11.3 e 5.19.6; 45-49 nella 5.8.2) (`{ DRAG: 1, ROTATE: 2, SLAB: 3 }`):
 * l'oggetto non è esportato né dichiarato nel `.d.ts`. Da ricontrollare a ogni aggiornamento.
 */
const DRAG = 1

/** Forma minima dell'annotazione del crosshair (`CrosshairsTool.d.ts`, non esportata). */
type CrosshairsAnnotation = ToolTypes.Annotation & {
  data: {
    activeViewportIds: string[]
    handles: { activeOperation: number | null }
  }
}

export class LastraCrosshairsTool extends CrosshairsTool {
  override _pointNearTool(
    element: HTMLDivElement,
    annotation: CrosshairsAnnotation,
    canvasCoords: Types.Point2,
    proximity: number
  ): boolean {
    const enabledElement = getEnabledElement(element)
    if (enabledElement) {
      const { viewport } = enabledElement
      const center = viewport.worldToCanvas(this.toolCenter)
      const dx = canvasCoords[0] - center[0]
      const dy = canvasCoords[1] - center[1]
      if (Math.hypot(dx, dy) < CENTER_GRIP_PX) {
        const others: string[] = []
        for (const { viewportId } of this._getViewportsInfo() as Types.IViewportId[]) {
          if (viewportId === viewport.id) continue
          if (!this._getReferenceLineControllable?.(viewportId)) continue
          if (!this._getReferenceLineDraggableRotatable?.(viewportId)) continue
          others.push(viewportId)
        }
        if (others.length > 0) {
          annotation.data.activeViewportIds = [...others]
          annotation.data.handles.activeOperation = DRAG
          this.editData = { annotation }
          return true
        }
      }
    }
    return super._pointNearTool(element, annotation, canvasCoords, proximity)
  }
}
