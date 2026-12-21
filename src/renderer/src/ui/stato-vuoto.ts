import { on, state } from '../viewer/state'
import { icons } from './icons'
import { t, tHtml } from '../../../shared/testi'

// ---- Messaggio centrale del primo riquadro ----------------------------------------------------

/** `vuoto`: nessuno studio e nessuna lettura; `lettura`: scansione in corso e nulla ancora aperto. */
type StatoVuoto = 'vuoto' | 'lettura' | null

function statoVuoto(): StatoVuoto {
  if (state.layout === 'mpr') return null
  const lettura = state.scans.size > 0
  if (state.studies.length === 0) return lettura ? 'lettura' : 'vuoto'
  return lettura && state.assignments.size === 0 ? 'lettura' : null
}

/** Scrive il messaggio solo se lo stato è cambiato: il testo del riquadro non si rifà a ogni evento. */
function applicaStatoVuoto(el: HTMLElement): void {
  const stato = statoVuoto()
  if ((el.dataset.stato ?? '') === (stato ?? '')) return
  el.dataset.stato = stato ?? ''
  el.hidden = stato === null
  const titolo = el.querySelector('strong') as HTMLElement
  const testo = el.querySelector('span') as HTMLElement
  if (stato === 'vuoto') {
    titolo.textContent = t('vuoto.titolo')
    testo.innerHTML = tHtml('vuoto.testo')
  } else if (stato === 'lettura') {
    titolo.textContent = t('vuoto.lettura.titolo')
    testo.textContent = t('vuoto.lettura.testo')
  }
}

/** Il messaggio vive nella cella `vp-1`, che nasce a ogni layout: la segue chi la ricrea. */
export function creaMessaggioVuoto(): HTMLElement {
  const el = document.createElement('div')
  el.className = 'viewport-empty'
  el.hidden = true
  el.innerHTML = `${icons.statoVuoto}<strong></strong><span></span>`
  applicaStatoVuoto(el)
  return el
}

/** Aggancia gli eventi che cambiano lo stato: da chiamare una volta, prima del primo layout. */
export function initStatoVuoto(): void {
  const aggiorna = (): void => {
    const corrente = document.querySelector<HTMLElement>(
      '.cell[data-viewport-id="vp-1"] .viewport-empty'
    )
    if (corrente) applicaStatoVuoto(corrente)
  }
  for (const evento of [
    'studies-changed',
    'studies-updated',
    'scan-progress',
    'assignment-changed',
    'layout-changed'
  ] as const) {
    on(evento, aggiorna)
  }
}
