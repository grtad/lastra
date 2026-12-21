// Sostituto in memoria di `@cornerstonejs/core` per `scripts/test-display-d4.ts`: esporta solo i
// nomi che `viewer/display.ts` e i moduli che importa toccano **dentro le funzioni**, e un
// `RenderingEngine` che è soltanto un registro di viewport finti. Nessuna logica di Cornerstone.
export const Enums = {
  ViewportType: { STACK: 'stackViewport' },
  Events: {
    IMAGE_LOAD_FAILED: 'IMAGE_LOAD_FAILED',
    IMAGE_LOAD_ERROR: 'IMAGE_LOAD_ERROR',
    IMAGE_CACHE_IMAGE_REMOVED: 'IMAGE_CACHE_IMAGE_REMOVED',
    STACK_NEW_IMAGE: 'CORNERSTONE_STACK_NEW_IMAGE'
  },
  RequestType: { Prefetch: 'prefetch' }
}
export const eventTarget = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined }
export const imageLoader = { loadAndCacheImage: async (): Promise<void> => undefined }
export const metaData = { get: (): undefined => undefined, addProvider: (): void => undefined }
export const getShouldUseCPURendering = (): boolean => false
export const utilities = {}
export class RenderingEngine {
  readonly viewports = new Map<string, unknown>()
  constructor(public id: string) {}
  getViewport(id: string): unknown {
    return this.viewports.get(id)
  }
  getViewports(): unknown[] {
    return [...this.viewports.values()]
  }
}
