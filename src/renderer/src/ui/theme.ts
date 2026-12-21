import { icons } from './icons'
import { t } from '../../../shared/testi'

/**
 * Tema scuro/chiaro. Il tema è l'attributo `data-theme` sul `<html>`: i token di
 * `styles/tokens.css` fanno il resto, quindi cambiarlo non tocca il layout (nessun reflow dei
 * riquadri, Cornerstone non rilegge niente). Default scuro; la scelta vive nel `localStorage`
 * del renderer, che in packaged mode sta dentro `data/` accanto all'exe.
 */
export type Theme = 'dark' | 'light'

const STORAGE_KEY = 'lastra-theme'

let current: Theme = 'dark'

/** `localStorage` può lanciare (profilo in sola lettura, dati del sito bloccati): mai fatale. */
function readStored(): Theme {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function writeStored(theme: Theme): void {
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    // il tema vale per la sessione; alla prossima apertura si riparte dallo scuro
  }
}

/** Applica il tema, aggiorna i tasti del selettore e (se `persist`) lo ricorda per il riavvio. */
export function setTheme(theme: Theme, persist = true): void {
  current = theme
  document.documentElement.setAttribute('data-theme', theme)
  if (persist) writeStored(theme)
  const toggle = document.getElementById('theme-toggle')
  if (!toggle) return
  for (const btn of toggle.querySelectorAll<HTMLButtonElement>('.theme-pair')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tema === theme))
  }
  // Sotto 2080 px (modalità compatta, `topbar.css`) c'è un solo tasto: mostra l'icona del tema a cui si passa
  const single = toggle.querySelector<HTMLButtonElement>('.theme-single')
  if (single) {
    const next: Theme = theme === 'dark' ? 'light' : 'dark'
    const label = next === 'light' ? t('tema.passaChiaro') : t('tema.passaScuro')
    single.innerHTML = next === 'light' ? icons.sun : icons.moon // icone statiche bundlate, contenuto fidato
    single.title = label
    single.setAttribute('aria-label', label)
  }
}

/**
 * Da chiamare il prima possibile all'avvio (prima di `boot()`): applica il tema salvato, mette
 * le icone nei tasti del selettore (il markup sta in `index.html`) e ne aggancia i clic.
 */
export function initTheme(): void {
  const toggle = document.getElementById('theme-toggle')
  if (toggle) {
    for (const btn of toggle.querySelectorAll<HTMLButtonElement>('.theme-pair')) {
      btn.innerHTML = btn.dataset.tema === 'light' ? icons.sun : icons.moon // icone statiche bundlate, contenuto fidato
      btn.addEventListener('click', () => setTheme(btn.dataset.tema === 'light' ? 'light' : 'dark'))
    }
    toggle
      .querySelector<HTMLButtonElement>('.theme-single')
      ?.addEventListener('click', () => setTheme(current === 'dark' ? 'light' : 'dark'))
  }
  // Il tema già salvato non si riscrive: il `localStorage` di sola lettura non deve poter dare errori
  setTheme(readStored(), false)
}
