import { activeSeries, getSeries, setStatus, state } from './state'
import { t } from '../../../shared/testi'
import { datiCoperti } from '../ui/copertura'

function sanitize(s: string): string {
  return s.replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '_') || t('screenshot.nome.immagine')
}

/** Attende che il fotogramma con lo stato DOM corrente sia stato composto e presentato.
 *  Uno solo non basta: il primo rAF gira **prima** del disegno, e `capturePage` restituisce
 *  l'ultimo fotogramma presentato — cioè quello con le tacche ancora accese. */
function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

/**
 * Nome proposto: `paziente_data_layout.png`. Il paziente è quello del riquadro attivo, ma se i
 * riquadri mostrano studi diversi (il caso del confronto, che è la ragione per cui esiste il
 * 2×2) mettere il nome di uno solo sarebbe una didascalia falsa: si scrive `confronto`.
 */
function suggestedName(container: HTMLElement): string {
  const layout = state.layout === 'mpr' ? 'MPR' : state.layout

  const studi = new Set<string>()
  if (state.layout === 'mpr') {
    const uid = getSeries(state.mprSeriesUID)?.studyInstanceUID
    if (uid) studi.add(uid)
  } else {
    // Solo i riquadri del layout corrente e solo quelli con un'immagine: `state.assignments`
    // può conservare l'assegnazione di riquadri che ora non sono a schermo.
    for (const cell of container.querySelectorAll<HTMLElement>('.cell.has-image')) {
      const uid = getSeries(state.assignments.get(cell.dataset.viewportId ?? ''))?.studyInstanceUID
      if (uid) studi.add(uid)
    }
  }

  const serie = activeSeries()
  const study = state.studies.find((s) => s.studyInstanceUID === serie?.studyInstanceUID)
  const paziente = studi.size > 1 ? t('screenshot.nome.confronto') : sanitize(study?.patientNameRaw?.trim() ? study.patientName : t('screenshot.nome.paziente'))
  return `${[paziente, study?.studyDate ?? '', layout].filter(Boolean).join('_')}.png`
}

/**
 * Salva in PNG **tutta** l'area di visualizzazione: ogni riquadro aperto con misure, repere,
 * crosshair e overlay, esattamente come si vede a schermo.
 *
 * La cattura la fa il main con `capturePage` sul rettangolo di `#viewports` (vedi
 * `image:capture-region`): il vecchio screenshot componeva canvas WebGL e layer SVG del solo
 * viewport attivo e perdeva tutto il resto, che è DOM. Qui il renderer fa due sole cose che il
 * main non può fare: dice **dove** sta l'area, e toglie per un fotogramma l'evidenza del
 * riquadro attivo — tacche ambra e bordo — che serve a chi lavora e non ha senso in un'immagine
 * da allegare a una relazione.
 *
 * `nameOverride` esiste per l'autorun, che ha bisogno di un nome stabile su cui verificare.
 * Ritorna il percorso salvato, o null se non si è salvato nulla.
 */
export async function exportViewportsArea(nameOverride?: string): Promise<string | null> {
  const container = document.getElementById('viewports')
  // Chiusura incompleta (un «Chiudi» non arrivato in fondo): niente cattura, nemmeno chiamata via API.
  if (datiCoperti()) return null
  if (!container) {
    setStatus(t('screenshot.nessunaImmagine'), 'warn')
    return null
  }
  if (container.querySelectorAll('.cell.has-image').length === 0) {
    setStatus(t('screenshot.nessunaImmagine'), 'warn')
    return null
  }

  container.classList.add('capturing')
  try {
    await nextFrame()

    // Rettangolo in DIP, interi (capturePage li pretende) e ritagliato alla finestra: un
    // rettangolo che sborda viene rifiutato dal main, e sbordare è normale quando la finestra
    // è più piccola del contenuto.
    const r = container.getBoundingClientRect()
    const left = Math.max(0, Math.round(r.left))
    const top = Math.max(0, Math.round(r.top))
    const right = Math.min(Math.round(r.right), Math.floor(window.innerWidth))
    const bottom = Math.min(Math.round(r.bottom), Math.floor(window.innerHeight))
    const rect = { x: left, y: top, width: right - left, height: bottom - top }
    if (rect.width <= 0 || rect.height <= 0) {
      setStatus(t('screenshot.areaNonVisibile'), 'warn')
      return null
    }

    const nome = nameOverride ? `${nameOverride}.png` : suggestedName(container)
    const saved = await window.api.captureViewports(rect, nome)
    setStatus(saved ? t('screenshot.salvato', { percorso: saved }) : t('screenshot.annullato'))
    return saved
  } finally {
    // Anche se la cattura fallisce o l'utente annulla: la classe è un travestimento momentaneo,
    // lasciarla addosso spegnerebbe per sempre l'evidenza del riquadro attivo.
    container.classList.remove('capturing')
  }
}
