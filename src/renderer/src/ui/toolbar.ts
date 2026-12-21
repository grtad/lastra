import type { Types } from '@cornerstonejs/core'
import { icons, type IconKey } from './icons'
import { activeSeries, on, setStatus, state, type ToolKey } from '../viewer/state'
import { setPrimaryTool, toggleCrosshairs, toggleReferenceLines } from '../viewer/tools'
import { setStackLayout } from '../viewer/layout'
import { enterMpr, exitMpr, resetMpr } from '../viewer/mpr'
import { activeViewportInverted, applyPreset, toggleInvert, WINDOW_PRESETS } from '../viewer/presets'
import { azzeraOrientamento, ruotaAttivo, specchiaAttivo, statoOrientamento } from '../viewer/orientamento'
import { toggleSync } from '../viewer/sync'
import { initAllineamento, toggleAllineamento } from '../viewer/allineamento'
import { clearAllAnnotations, contaMisure } from '../viewer/annotations'
import { exportViewportsArea } from '../viewer/screenshot'
import { getEngine } from '../viewer/engine'
import { closeAll, isMediaSearching, openDirectory, openMedia } from '../app'
import { esportazioneRiservata } from '../viewer/esporta'
import { runUi } from './async'
import { elemento } from './elemento'
import { mostraDi, titoloConTasto } from './tastiera-tabella'
import { toggleGuida } from './tastiera'
import { t, tn } from '../../../shared/testi'

/**
 * Soglia della modalità compatta: sotto i 2080 px il gruppo secondario sparisce e le sue voci
 * stanno nel menu «Altro». Una media query CSS non legge variabili, quindi lo stesso numero sta
 * scritto anche nelle regole CSS che seguono la modalità: `topbar.css` (il blocco
 * `@media (max-width: 2079px)`) e `statusbar.css` (la traccia di avanzamento più corta). Se si
 * sposta questa soglia vanno spostate tutte e due.
 */
const SOGLIA_COMPATTA_PX = 2079

interface ButtonSpec {
  id: string
  icon: IconKey
  label: string
  title: string
  onClick: () => void
  /** Interruttore: ha `aria-pressed` (la classe `active` resta quella che legge l'autorun) */
  toggle?: boolean
  /** Comando distruttivo: hover e fuoco in `--danger` */
  danger?: boolean
  /** Fuori dal gating di `applyDisabled` (niente `data-gated`): non si spegne in blocco ad app
   *  vuota. Sono Apri, Apri CD, Chiudi e Altro; Apri CD e Chiudi hanno poi una regola loro
   *  (ricerca del disco in corso; studi, scansione o ricerca in corso), Altro resta sempre acceso. */
  free?: boolean
}

function button(spec: ButtonSpec): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = spec.danger ? 'tb-btn danger' : 'tb-btn'
  btn.id = spec.id
  // La scorciatoia si legge dalla tabella di `tastiera-tabella.ts` per id del tasto
  const titolo = titoloConTasto(spec.title, spec.id)
  btn.title = titolo
  btn.setAttribute('aria-label', titolo) // tasti a sola icona: il nome accessibile è il suggerimento
  if (spec.toggle) btn.setAttribute('aria-pressed', 'false')
  if (!spec.free) btn.dataset.gated = '1'
  btn.innerHTML = icons[spec.icon] // icone statiche bundlate, contenuto fidato
  if (spec.label) {
    const span = elemento('span', 'tool-label', spec.label)
    btn.appendChild(span)
  }
  btn.addEventListener('click', spec.onClick)
  return btn
}

function group(...children: HTMLElement[]): HTMLElement {
  const g = elemento('div', 'tb-group')
  for (const c of children) g.appendChild(c)
  return g
}

/** Un gruppo con il suo nome (`file`, `nav`, `misure`, `layout`, `secondary`): serve al CSS. */
function groupOf(cls: string, ...children: HTMLElement[]): HTMLElement {
  const g = group(...children)
  g.classList.add(cls)
  return g
}

function divider(): HTMLElement {
  const d = elemento('div', 'toolbar-divider')
  return d
}

/** Accende/spegne un tasto: `active` per l'autorun e per il CSS, `aria-pressed` per gli ausili. */
function setOn(btn: HTMLElement | null, on: boolean): void {
  if (!btn) return
  btn.classList.toggle('active', on)
  if (btn.hasAttribute('aria-pressed')) btn.setAttribute('aria-pressed', String(on))
}

/** Rotazione e specchio: nascosti in MPR e spenti ad app vuota o in MPR. */
const TASTI_ORIENTAMENTO = ['btn-rotate-left', 'btn-rotate-right', 'btn-flip-h']

const byId = (id: string): HTMLButtonElement | null => document.getElementById(id) as HTMLButtonElement | null

const TOOL_BUTTONS: Array<{ key: ToolKey; icon: IconKey; label: string; title: string }> = [
  { key: 'scroll', icon: 'scroll', label: '', title: t('strumento.scorri') },
  { key: 'wwwc', icon: 'contrast', label: '', title: t('strumento.finestra') },
  { key: 'pan', icon: 'move', label: '', title: t('strumento.sposta') },
  { key: 'zoom', icon: 'zoomIn', label: '', title: t('strumento.zoom') },
  { key: 'length', icon: 'ruler', label: '', title: t('strumento.distanza') },
  { key: 'angle', icon: 'angle', label: '', title: t('strumento.angolo') },
  { key: 'cobb', icon: 'cobb', label: t('strumento.cobb.etichetta'), title: t('strumento.cobb') },
  { key: 'probe', icon: 'probe', label: '', title: t('strumento.valorePixel') }
]

function resetActiveViewport(): void {
  // In MPR il reset riguarda la ricostruzione intera (tre piani, crosshair, MIP), non un
  // riquadro solo: vedi resetMpr.
  if (state.layout === 'mpr') {
    resetMpr()
    return
  }
  const vp = getEngine().getViewport(state.activeViewportId) as Types.IStackViewport | undefined
  if (!vp) return
  vp.resetCamera()
  // CS-AGGANCIO(8): `resetProperties` riporta VOI e camera dello stack — verifica: `StackViewport.js` `resetProperties`
  if ('resetProperties' in vp && typeof vp.resetProperties === 'function') vp.resetProperties()
  // Nel ripiego CPU il reset non riporta rotazione e specchio (e lascia `flipHorizontal` com'era,
  // CS-AGGANCIO(28)): si azzerano esplicitamente, così angolo, immagine e stato del tasto dicono la
  // stessa cosa.
  azzeraOrientamento(vp)
  vp.render()
}

function toggleMpr(): void {
  if (state.layout === 'mpr') {
    exitMpr()
    return
  }
  const series = activeSeries()
  if (!series) {
    setStatus(t('stato.selezionaSerie'), 'warn')
    return
  }
  runUi(t('azione.ricostruzioneMpr'), () => enterMpr(series.seriesInstanceUID))
}

/**
 * Il tasto Canc non fa ciò che fa «Elimina»: toglie la sola misura selezionata, senza conferma
 * (`deleteSelected`, dal dispatcher di `tastiera.ts`). Il testo sta sul tasto e sulla voce del menu, perché sotto 2080 px il
 * tasto è nascosto e si vede la voce.
 */
const TITLE_ELIMINA = t('comando.eliminaMisure.titolo')

/** «Allinea qui»: il testo sta sul tasto e sulla voce del menu, come TITLE_ELIMINA. */
const TITLE_ALLINEA = t('comando.allinea.titolo')

/** Voci del menu «Altro»: ognuna rispecchia un tasto della barra, di cui legge lo stato. */
interface MenuSpec {
  target: string
  icon: IconKey
  label: string
  kbd?: string
  title?: string
  toggle?: boolean
  danger?: boolean
}

const MENU_ITEMS: Array<MenuSpec | 'sep'> = [
  { target: 'btn-sync', icon: 'sync', label: t('comando.sincronizza'), toggle: true },
  { target: 'btn-align', icon: 'align', label: t('comando.allinea'), title: TITLE_ALLINEA, toggle: true },
  { target: 'btn-reflines', icon: 'reflines', label: t('comando.repere'), toggle: true },
  { target: 'btn-crosshairs', icon: 'crosshair', label: t('comando.crosshair'), toggle: true },
  { target: 'btn-invert', icon: 'invert', label: t('comando.inverti'), toggle: true },
  { target: 'btn-rotate-left', icon: 'rotateLeft', label: t('comando.ruotaSinistra') },
  { target: 'btn-rotate-right', icon: 'rotateRight', label: t('comando.ruotaDestra') },
  { target: 'btn-flip-h', icon: 'flipH', label: t('comando.specchia'), toggle: true },
  'sep',
  { target: 'btn-reset', icon: 'reset', label: t('comando.reimposta') },
  { target: 'btn-clear', icon: 'clear', label: t('comando.eliminaMisure'), title: TITLE_ELIMINA, danger: true },
  'sep',
  { target: 'btn-shot', icon: 'camera', label: t('comando.screenshot') },
  'sep',
  // Senza tasto gemello nella barra: la voce apre il popover delle scorciatoie, e `?` ne preme il clic
  { target: 'btn-shortcuts', icon: 'keyboard', label: t('comando.scorciatoie') }
]

export function initToolbar(): void {
  const bar = document.getElementById('toolbar') as HTMLElement

  // Le invalidazioni dell'allineamento si registrano qui perché `initToolbar` gira prima delle
  // sottoscrizioni di `main.ts` a `layout-changed` e `assignment-changed` (`rebuildSync`): l'ordine
  // delle sottoscrizioni è l'ordine di esecuzione, e la ricostruzione deve trovare l'allineamento tolto.
  initAllineamento()

  // La versione del marchio viene da package.json (`define` di electron.vite.config.ts)
  const version = document.getElementById('brand-version')
  if (version) version.textContent = __APP_VERSION__

  // I gestori dei pulsanti passano da `runUi` e non da `void`: una promessa rigettata senza
  // nessuno che l'ascolti faceva sparire l'errore. Il pulsante rispondeva, l'azione non
  // avveniva e la barra di stato restava sull'ultimo messaggio — indistinguibile da un lettore
  // lento, che su un CD è l'ipotesi che chi guarda fa per prima.
  bar.appendChild(
    groupOf(
      'file',
      button({
        id: 'btn-open',
        icon: 'folderOpen',
        label: t('comando.apri'),
        title: t('comando.apri.titolo'),
        onClick: () => runUi(t('azione.aperturaCartella'), openDirectory),
        free: true
      }),
      button({
        id: 'btn-open-cd',
        icon: 'disc',
        label: t('comando.apriCd'),
        title: t('comando.apriCd.titolo'),
        onClick: () => runUi(t('azione.aperturaCd'), openMedia),
        free: true
      }),
      // «Chiudi» perde le misure (lo dice il tooltip) ma non chiede conferma, perché la chiusura
      // rapida serve alla privacy fra un paziente e l'altro; si distingue da Apri CD a vista.
      button({
        id: 'btn-close',
        icon: 'close',
        label: t('comando.chiudi'),
        title: t('comando.chiudi.titolo'),
        onClick: () => runUi(t('azione.chiusuraStudi'), closeAll),
        danger: true,
        free: true
      })
    )
  )
  bar.appendChild(divider())

  const toolButtons = TOOL_BUTTONS.map((t) => {
    const btn = button({
      id: `tool-${t.key}`,
      icon: t.icon,
      label: t.label,
      title: t.title,
      onClick: () => setPrimaryTool(t.key),
      toggle: true
    })
    btn.dataset.tool = t.key
    return btn
  })

  // Preset: un <select> vero dentro un'etichetta stilizzata (topbar.css); il <select> è
  // trasparente e copre tutta l'area, così il clic apre l'elenco nativo.
  const presetTitle = t('preset.titolo')
  const presetWrap = elemento('label', 'tb-select')
  presetWrap.title = presetTitle
  const presetLabel = elemento('span', 'sel-label', t('preset.etichetta'))
  const presetValue = elemento('span', undefined, t('preset.valore'))
  const presetSelect = elemento('select')
  presetSelect.id = 'preset-select'
  presetSelect.setAttribute('aria-label', presetTitle)
  const placeholder = elemento('option', undefined, t('preset.scegli'))
  placeholder.value = ''
  presetSelect.appendChild(placeholder)
  for (const p of WINDOW_PRESETS) {
    const opt = elemento('option', undefined, p.ww > 0 ? `${p.label} (${p.ww}/${p.wc})` : p.label)
    opt.value = p.key
    presetSelect.appendChild(opt)
  }
  presetSelect.addEventListener('change', () => {
    if (presetSelect.value) applyPreset(presetSelect.value)
    presetSelect.value = ''
  })
  presetWrap.append(presetLabel, presetValue)
  presetWrap.insertAdjacentHTML('beforeend', icons.chevronDown) // icona statica bundlata, contenuto fidato
  presetWrap.appendChild(presetSelect)

  // Gruppi: scorri · finestra · sposta · zoom · preset | distanza · angolo · Cobb · HU
  bar.appendChild(groupOf('nav', ...toolButtons.slice(0, 4), presetWrap))
  bar.appendChild(divider())
  bar.appendChild(groupOf('misure', ...toolButtons.slice(4)))
  bar.appendChild(divider())

  bar.appendChild(
    groupOf(
      'layout',
      button({ id: 'layout-1x1', icon: 'layout1', label: '', title: t('layout.uno'), onClick: () => setStackLayout('1x1'), toggle: true }),
      button({ id: 'layout-1x2', icon: 'layout2', label: '', title: t('layout.due'), onClick: () => setStackLayout('1x2'), toggle: true }),
      button({ id: 'layout-2x2', icon: 'layout4', label: '', title: t('layout.griglia'), onClick: () => setStackLayout('2x2'), toggle: true }),
      button({ id: 'btn-mpr', icon: 'mpr', label: 'MPR', title: t('layout.mpr'), onClick: toggleMpr, toggle: true })
    )
  )

  // Conferma leggera dei comandi distruttivi: popover ancorato al tasto (o al menu «Altro» se si arriva da lì),
  // non modale. Compare solo se esistono misure; senza, il comando agisce subito.
  let confirmEl: HTMLElement | null = null
  let confirmAnchor: HTMLElement | null = null
  // `restoreFocus`: chi ha chiuso da tastiera (Annulla, Esc) ritrova il fuoco sul tasto da cui
  // la conferma era partita, invece di perderlo con il nodo rimosso.
  const closeConfirm = (restoreFocus = false): void => {
    const anchor = confirmAnchor
    confirmEl?.remove()
    confirmEl = null
    confirmAnchor = null
    byId('btn-clear')?.classList.remove('open')
    if (restoreFocus && anchor) (anchor === more ? moreBtn : byId('btn-clear'))?.focus()
  }
  const requestClear = (anchor: HTMLElement): void => {
    if (confirmEl && confirmAnchor === anchor) {
      closeConfirm() // un secondo clic sul tasto chiude il popover
      return
    }
    closeConfirm()
    closeMenu()
    const n = contaMisure()
    if (n === 0) {
      clearAllAnnotations()
      return
    }
    const quante = tn('conferma.misure', n)
    const box = elemento('div', 'confirm')
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-label', t('conferma.etichetta'))
    const titolo = elemento('strong', undefined, t('conferma.domanda', { quante }))
    const testo = elemento('p', undefined, t('conferma.testo'))
    const azioni = elemento('div', 'actions')
    const annulla = document.createElement('button')
    annulla.type = 'button'
    annulla.className = 'btn'
    annulla.textContent = t('dialogo.annulla')
    annulla.addEventListener('click', () => closeConfirm(true))
    const elimina = document.createElement('button')
    elimina.type = 'button'
    elimina.className = 'btn btn-danger'
    elimina.textContent = t('conferma.elimina', { quante })
    elimina.addEventListener('click', () => {
      closeConfirm()
      clearAllAnnotations()
    })
    azioni.append(annulla, elimina)
    box.append(titolo, testo, azioni)
    anchor.appendChild(box)
    confirmEl = box
    confirmAnchor = anchor
    if (anchor.classList.contains('has-confirm')) byId('btn-clear')?.classList.add('open')
    annulla.focus() // un Invio distratto non deve poter eliminare
  }

  const clearWrap = elemento('span', 'has-confirm')
  clearWrap.appendChild(
    button({ id: 'btn-clear', icon: 'clear', label: '', title: TITLE_ELIMINA, onClick: () => requestClear(clearWrap), danger: true })
  )

  // Gruppo secondario: in modalità compatta sparisce e le stesse voci stanno nel menu «Altro»
  bar.appendChild(
    groupOf(
      'secondary',
      divider(),
      button({ id: 'btn-sync', icon: 'sync', label: '', title: t('comando.sincronizza.titolo'), onClick: toggleSync, toggle: true }),
      button({ id: 'btn-align', icon: 'align', label: '', title: TITLE_ALLINEA, onClick: toggleAllineamento, toggle: true }),
      button({ id: 'btn-reflines', icon: 'reflines', label: '', title: t('comando.repere.titolo'), onClick: toggleReferenceLines, toggle: true }),
      button({ id: 'btn-crosshairs', icon: 'crosshair', label: '', title: t('comando.crosshair.titolo'), onClick: toggleCrosshairs, toggle: true }),
      button({ id: 'btn-invert', icon: 'invert', label: '', title: t('comando.inverti.titolo'), onClick: () => { toggleInvert(); refresh() }, toggle: true }),
      button({ id: 'btn-rotate-left', icon: 'rotateLeft', label: '', title: t('comando.ruotaSinistra.titolo'), onClick: () => { ruotaAttivo('sinistra'); refresh() } }),
      button({ id: 'btn-rotate-right', icon: 'rotateRight', label: '', title: t('comando.ruotaDestra.titolo'), onClick: () => { ruotaAttivo('destra'); refresh() } }),
      button({ id: 'btn-flip-h', icon: 'flipH', label: '', title: t('comando.specchia'), onClick: () => { specchiaAttivo(); refresh() }, toggle: true }),
      divider(),
      button({ id: 'btn-reset', icon: 'reset', label: '', title: t('comando.reimposta'), onClick: () => { resetActiveViewport(); refresh() } }),
      clearWrap,
      divider(),
      button({ id: 'btn-shot', icon: 'camera', label: '', title: t('comando.screenshot.titolo'), onClick: () => runUi(t('azione.salvataggioScreenshot'), async () => { await exportViewportsArea() }) })
    )
  )

  // Menu «Altro»: ogni voce legge lo stato del tasto gemello (`syncMenu`) e ne esegue il
  // clic, quindi gli handler sono gli stessi e non possono divergere.
  const more = elemento('div', 'tb-more')
  const moreBtn = button({
    id: 'btn-more',
    icon: 'more',
    label: t('comando.altro'),
    title: t('comando.altro.titolo'),
    onClick: () => toggleMenu(),
    free: true
  })
  moreBtn.setAttribute('aria-haspopup', 'menu')
  moreBtn.setAttribute('aria-expanded', 'false')
  moreBtn.setAttribute('aria-controls', 'more-menu')
  const menu = elemento('div', 'menu')
  menu.id = 'more-menu'
  menu.setAttribute('role', 'menu')
  const menuItems: Array<{ el: HTMLButtonElement; spec: MenuSpec }> = []
  for (const spec of MENU_ITEMS) {
    if (spec === 'sep') {
      const sep = elemento('div', 'menu-sep')
      sep.setAttribute('role', 'separator')
      menu.appendChild(sep)
      continue
    }
    const el = document.createElement('button')
    el.type = 'button'
    el.className = spec.danger ? 'menu-item danger' : 'menu-item'
    el.id = `more-${spec.target}`
    if (spec.title) el.title = spec.title
    // Le voci-interruttore sono `menuitemcheckbox` con `aria-checked`: `aria-pressed` non è uno
    // stato del ruolo `menuitem` e gli ausili non lo leggerebbero.
    el.setAttribute('role', spec.toggle ? 'menuitemcheckbox' : 'menuitem')
    if (spec.toggle) el.setAttribute('aria-checked', 'false')
    el.innerHTML = icons[spec.icon] // icone statiche bundlate, contenuto fidato
    const nome = elemento('span', undefined, spec.label)
    const kbd = elemento('span', 'kbd', spec.kbd ?? mostraDi(spec.target) ?? mostraDi(`more-${spec.target}`) ?? '')
    el.append(nome, kbd)
    el.addEventListener('click', () => {
      if (spec.target === 'btn-clear') {
        requestClear(more) // il gemello è nascosto: la conferma si ancora al menu stesso
        return
      }
      if (spec.target === 'btn-shortcuts') {
        closeMenu(true)
        toggleGuida()
        return
      }
      closeMenu(true) // la voce sparisce con il menu: il fuoco torna su «Altro»
      byId(spec.target)?.click()
    })
    menu.appendChild(el)
    menuItems.push({ el, spec })
  }
  more.append(divider(), moreBtn, menu)
  bar.appendChild(more)


  const closeMenu = (restoreFocus = false): void => {
    if (!more.classList.contains('open')) return
    more.classList.remove('open')
    moreBtn.setAttribute('aria-expanded', 'false')
    if (restoreFocus) moreBtn.focus()
  }
  const enabledItems = (): HTMLButtonElement[] => menuItems.map((m) => m.el).filter((el) => !el.hidden && !el.disabled)
  const toggleMenu = (): void => {
    closeConfirm()
    if (more.classList.contains('open')) {
      closeMenu()
      return
    }
    syncMenu()
    more.classList.add('open')
    moreBtn.setAttribute('aria-expanded', 'true')
    enabledItems()[0]?.focus()
  }
  menu.addEventListener('keydown', (e) => {
    const items = enabledItems()
    if (items.length === 0) return
    const i = items.indexOf(document.activeElement as HTMLButtonElement)
    let next = -1
    if (e.key === 'ArrowDown') next = (i + 1) % items.length
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = items.length - 1
    if (next < 0) return
    e.preventDefault()
    items[next].focus()
  })
  // Esc chiude menu e conferma; un clic fuori li chiude (in fase di cattura: i riquadri
  // di Cornerstone fermano la propagazione dei loro eventi del puntatore).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (confirmEl) closeConfirm(true)
    closeMenu(true)
  })
  document.addEventListener(
    'pointerdown',
    (e) => {
      const t = e.target as Node
      if (!more.contains(t)) closeMenu()
      if (confirmAnchor && !confirmAnchor.contains(t)) closeConfirm()
    },
    true
  )
  // Passando alla barra piena il menu sparisce: meglio non ritrovarlo aperto al ritorno
  // (modalità compatta, vedi `SOGLIA_COMPATTA_PX`)
  window.matchMedia(`(max-width: ${SOGLIA_COMPATTA_PX}px)`).addEventListener('change', () => {
    closeMenu()
    closeConfirm()
  })

  /** Le voci del menu ripetono visibilità, disabilitazione e stato acceso del tasto gemello. */
  const syncMenu = (): void => {
    for (const { el, spec } of menuItems) {
      const t = byId(spec.target)
      if (!t) continue
      el.hidden = t.hidden
      el.disabled = t.disabled
      if (spec.toggle) el.setAttribute('aria-checked', String(t.classList.contains('active')))
    }
  }

  /**
   * Quali tasti sono utilizzabili. Ad app vuota (nessuno studio) solo Apri, Apri CD e il tema;
   * Chiudi resta attivo finché c'è qualcosa da annullare, scansione o ricerca del disco
   * compresa. Lo stato che decide è quello che c'era già: `state.studies` e `state.scans`.
   */
  const applyDisabled = (): void => {
    const isMpr = state.layout === 'mpr'
    const hasStudies = state.studies.length > 0
    for (const btn of bar.querySelectorAll<HTMLButtonElement>('.tb-btn[data-gated]')) btn.disabled = !hasStudies
    presetSelect.disabled = !hasStudies
    const close = byId('btn-close')
    if (close) close.disabled = !(hasStudies || state.scans.size > 0 || isMediaSearching())
    // Il crosshair esiste solo in MPR; rotazione e specchio no: lì sono anche nascosti
    const crosshairsBtn = byId('btn-crosshairs')
    if (crosshairsBtn) crosshairsBtn.disabled = !hasStudies || !isMpr
    for (const id of TASTI_ORIENTAMENTO) {
      const btn = byId(id)
      if (btn) btn.disabled = !hasStudies || isMpr
    }
    syncMenu()
  }

  const refresh = (): void => {
    const isMpr = state.layout === 'mpr'
    for (const btn of bar.querySelectorAll<HTMLButtonElement>('.tb-btn[data-tool]')) {
      setOn(btn, btn.dataset.tool === state.activeTool)
    }
    setOn(byId('btn-mpr'), isMpr)
    // In MPR la barra nasconde (non disabilita) sei comandi inerti: i tre layout a stack,
    // sincronizza, allinea e repere. I tre piani sono sempre sincronizzati (zoom e pan), le repere non hanno
    // senso, i layout a stack nemmeno. Altri tre (rotazione a sinistra e a destra, specchio) li
    // nasconde il blocco più sotto: in tutto nove. Restano MPR (per uscire), crosshair, inverti,
    // reimposta, elimina misure e screenshot.
    for (const id of ['layout-1x1', 'layout-1x2', 'layout-2x2', 'btn-sync', 'btn-align', 'btn-reflines']) {
      const btn = byId(id)
      if (btn) btn.hidden = isMpr
    }
    setOn(byId('btn-sync'), !isMpr && state.syncEnabled)
    setOn(byId('btn-align'), !isMpr && state.allineamento !== null)
    setOn(byId('btn-crosshairs'), isMpr && state.crosshairsEnabled)
    setOn(byId('layout-1x1'), state.layout === '1x1')
    setOn(byId('layout-1x2'), state.layout === '1x2')
    setOn(byId('layout-2x2'), state.layout === '2x2')
    setOn(byId('btn-reflines'), state.refLinesEnabled)
    // Lo stato di inversione va riletto dal viewport: setStack() lo azzera al cambio serie
    setOn(byId('btn-invert'), activeViewportInverted())
    // Rotazione e specchio non esistono in MPR: lì i piani si ruotano dalle maniglie del
    // crosshair, e i tre tasti spariscono (a 1680 px la barra con il segmento MIP non li conteneva
    // e allargava la pagina). Nascosti con `hidden` e disabilitati lo stesso (`applyDisabled`),
    // per chi li raggiungesse da tastiera.
    for (const id of TASTI_ORIENTAMENTO) {
      const btn = byId(id)
      if (btn) btn.hidden = isMpr
    }
    // Come l'inversione, lo specchio si rilegge dal viewport: setStack() lo azzera.
    setOn(byId('btn-flip-h'), !isMpr && statoOrientamento().specchio)
    applyDisabled()
  }

  on('tool-changed', refresh)
  on('layout-changed', refresh)
  on('sync-changed', refresh)
  on('align-changed', refresh)
  on('reflines-changed', refresh)
  on('crosshairs-changed', refresh)
  on('active-viewport-changed', refresh)
  on('assignment-changed', refresh)
  // Gli studi e le scansioni decidono quali tasti sono utilizzabili
  on('studies-changed', applyDisabled)
  on('studies-updated', applyDisabled)
  on('scan-progress', applyDisabled)
  refresh()

  // Niente seconda ricerca del disco mentre la prima è in corso, né aperture mentre
  // un'esportazione è riservata. Le due regole sono decise **in un posto solo**: il gestore di
  // `media-search` riaccendeva «Apri CD» da sé, e a esportazione in corso lo avrebbe riacceso.
  const titoliOriginali = new Map<string, string>()
  const applicaIngressi = (): void => {
    const esportando = esportazioneRiservata()
    for (const id of ['btn-open', 'btn-open-cd']) {
      const btn = byId(id)
      if (!btn) continue
      if (!titoliOriginali.has(id)) titoliOriginali.set(id, btn.title)
      btn.disabled = esportando || (id === 'btn-open-cd' && isMediaSearching())
      // Il tooltip dice perché è spento; riacceso, torna quello con la scorciatoia (`titoloConTasto`).
      const titolo = esportando ? t('errore.esportazioneInCorso') : (titoliOriginali.get(id) as string)
      btn.title = titolo
      btn.setAttribute('aria-label', titolo)
    }
    syncMenu()
  }
  on('media-search', () => {
    applicaIngressi()
    applyDisabled()
  })
  on('esportazione-changed', applicaIngressi)
}
