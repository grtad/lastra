// Chiusura incompleta. Se lo smontaggio di «Chiudi» è fallito lo stato locale non è più affidabile: a
// schermo possono restare
// riquadri con i pixel, card e assegnazioni dello studio chiuso. Il blocco allora copre i dati
// senza dipendere dallo smontaggio: uno strato opaco su tutta la finestra, il resto della pagina
// `inert` (niente clic né fuoco), ogni tasto fermato in cattura prima delle scorciatoie, e
// screenshot e referto che rifiutano anche se chiamati via API. Lo stato resta fino all'uscita.

import { t } from '../../../shared/testi'
import { provaChiusuraStudio } from '../viewer/sessione-stato'

let coperti = false

/** Vero da quando lo strato è steso: chi agisce sui dati già mostrati deve rifiutare. */
export const datiCoperti = (): boolean => coperti

const ferma = (e: Event): void => {
  e.preventDefault()
  e.stopImmediatePropagation()
}

/** Stende lo strato. Idempotente; con la manopola `senzaCopertura` dei controlli negativi non fa niente. */
export function copriDati(): void {
  if (coperti || provaChiusuraStudio.senzaCopertura) return
  coperti = true
  for (const id of ['topbar', 'content', 'statusbar']) document.getElementById(id)?.setAttribute('inert', '')
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  const strato = document.createElement('div')
  strato.id = 'copertura'
  strato.setAttribute('role', 'alert')
  const testo = document.createElement('p')
  testo.textContent = t('stato.chiusuraIncompleta')
  strato.appendChild(testo)
  document.body.appendChild(strato)
  for (const tipo of ['keydown', 'keyup', 'keypress']) window.addEventListener(tipo, ferma, true)
  window.addEventListener('wheel', ferma, { capture: true, passive: false })
}
