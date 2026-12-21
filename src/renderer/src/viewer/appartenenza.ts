// A quale studio appartiene un'annotazione. I metadati di
// Cornerstone non bastano (un Probe sul sagittale di un volume acquisito in assiale non porta né
// `referencedImageId` né `volumeId`), quindi Lastra scrive alla nascita, per UID, gli studi del
// riquadro in cui la misura nasce. Modulo **puro**, senza import runtime: lo prova
// `scripts/test-chiusura.ts` in Node; l'aggancio agli eventi sta in `annotations.ts`.
//
// La regola sbaglia verso la rimozione, mai verso il residuo: una voce con due studi se ne va
// quando si chiude uno qualunque dei due.

import type { StudyInfo } from '../types'

const appartenenza = new Map<string, Set<StudyInfo>>()
// Un'annotazione annullata può tornare con Ripeti, con lo
// stesso UID e i metadati dello studio di nascita, mentre il riquadro mostra un altro studio. La sua
// voce si mette da parte all'annullamento e torna com'era al Ripeti, invece di rinascere dal
// riquadro. Le voci messe da parte vivono quanto lo storico: si buttano quando lo storico si azzera.
const sospese = new Map<string, Set<StudyInfo>>()

/**
 * Aggiunge proprietari all'annotazione, senza togliere quelli che ha già. Vale per le misure alla
 * nascita (in stack lo studio dell'immagine presentata e quello della pila richiesta, quando
 * divergono) e per le repere, i cui proprietari si **accumulano** quando la sorgente cambia
 * studio: Cornerstone riusa la stessa annotazione con i metadati dello studio di prima.
 */
export function registraProprietari(annotationUID: string, studi: Iterable<StudyInfo | undefined | null>): void {
  let voce = appartenenza.get(annotationUID)
  for (const studio of studi) {
    if (!studio) continue
    if (!voce) appartenenza.set(annotationUID, (voce = new Set()))
    voce.add(studio)
  }
}

/** L'annotazione è stata tolta dal gestore: la voce se ne va con lei. */
export function dimenticaAnnotazione(annotationUID: string): void {
  appartenenza.delete(annotationUID)
}

/** L'annotazione è stata tolta dal gestore, ma lo storico può riportarla: la voce si mette da parte. */
export function sospendiAnnotazione(annotationUID: string): void {
  const voce = appartenenza.get(annotationUID)
  appartenenza.delete(annotationUID)
  if (voce) sospese.set(annotationUID, voce)
}

/** Un'annotazione rientrata nel gestore riprende la voce messa da parte, se c'è. */
export function riprendiAnnotazione(annotationUID: string): boolean {
  const voce = sospese.get(annotationUID)
  if (!voce) return false
  sospese.delete(annotationUID)
  appartenenza.set(annotationUID, voce)
  return true
}

/** Lo storico annulla/ripeti si è azzerato: nessuna annotazione tolta può più tornare. */
export function svuotaSospese(): void {
  sospese.clear()
}

export const numeroVociSospese = (): number => sospese.size

/** «Chiudi»: nessuna annotazione sopravvive, nessuna voce nemmeno. */
export function svuotaAppartenenza(): void {
  appartenenza.clear()
  sospese.clear()
}

/** I proprietari registrati, per la diagnostica e per i test. */
export function proprietariDi(annotationUID: string): ReadonlySet<StudyInfo> | undefined {
  return appartenenza.get(annotationUID)
}

/**
 * Vero se l'annotazione appartiene allo studio. Se la mappa ha la voce decide la mappa; il
 * ripiego (`referencedImageId` e `volumeId` dei metadati) vale solo per un'annotazione senza voce.
 * È il cuore di `misuraDelloStudio` (`annotations.ts`), che lo usa con il ripiego vero e che
 * usano sia il conteggio della conferma sia la rimozione.
 */
export function decidiAppartenenza(
  annotazione: { annotationUID?: string },
  studio: StudyInfo,
  ripiego: (annotazione: { annotationUID?: string }) => boolean
): boolean {
  const voce = annotazione.annotationUID ? appartenenza.get(annotazione.annotationUID) : undefined
  if (voce) return voce.has(studio)
  return ripiego(annotazione)
}
