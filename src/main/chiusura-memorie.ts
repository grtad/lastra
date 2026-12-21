import type { MemorieAllaChiusura } from '../shared/ipc'

const intero = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

/**
 * Riga `CHIUSURA memorie` del registro. Il renderer manda solo numeri, e solo numeri
 * si scrivono: qualunque altra cosa arrivi dal canale non produce la riga.
 */
export function rigaMemorieAllaChiusura(memorie: unknown): string | null {
  if (memorie === null || typeof memorie !== 'object') return null
  const m = memorie as Partial<MemorieAllaChiusura>
  if (!intero(m.naturalizzate) || !intero(m.byte) || !intero(m.calibrate) || !intero(m.volumi)) return null
  const heap = typeof m.heapMB === 'number' && Number.isFinite(m.heapMB) ? `${m.heapMB} MB` : 'non disponibile' // fuori catalogo: registro
  // fuori catalogo: riga del registro
  return `CHIUSURA memorie: naturalizzate ${m.naturalizzate} (${m.byte} byte), calibrate ${m.calibrate}, volumi ${m.volumi}, heap ${heap}`
}
