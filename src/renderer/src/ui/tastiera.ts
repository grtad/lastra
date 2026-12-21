// Tastiera: un solo ascoltatore `keydown` su `window` che legge la tabella
// di `tastiera-tabella.ts`. Ogni scorciatoia con un tasto gemello ne esegue il `click()`
// (la logica sta in un posto solo, e lo stato del tasto vale anche per la scorciatoia); le
// sole azioni proprie sono lo scorrimento del riquadro attivo e Canc. Il popover delle
// scorciatoie (`?`) si costruisce dalla stessa tabella.
import { getEnabledElement, utilities as csUtils, type Types } from '@cornerstonejs/core'
import { getEngine } from '../viewer/engine'
import { deleteSelected } from '../viewer/annotations'
import { state } from '../viewer/state'
import { GRUPPI, SCORCIATOIE, TITOLO_GRUPPO, titoloConTasto, trovaScorciatoia, type Comando } from './tastiera-tabella'
import { elemento } from './elemento'
import { t } from '../../../shared/testi'

/** Tasti della barra di stato che nascono in `index.html`: il `title` con la lettera lo aggiunge `initTastiera`. */
const TASTI_BARRA_DI_STATO = ['series-prev', 'series-next', 'zoom-out', 'zoom-in']

// ---- Scorrimento del riquadro attivo -----------------------------------------------------------

function viewportAttivo(): Types.IViewport | undefined {
  try {
    return getEngine().getViewport(state.activeViewportId)
  } catch {
    return undefined // il motore nasce dopo la barra di stato: una freccia senza motore non solleva
  }
}

/** Il riquadro mostra davvero qualcosa: negli stack almeno un imageId, in MPR almeno un actor. */
function haImmagini(vp: Types.IViewport): boolean {
  try {
    if (state.layout === 'mpr') return vp.getActors().length > 0
    return (vp as Types.IStackViewport).getImageIds().length > 0
  } catch {
    return false
  }
}

/**
 * `delta` immagini nel riquadro attivo con `utilities.scroll`, la via della rotella: negli stack
 * emette `STACK_NEW_IMAGE`, nei volumi sposta la camera lungo la normale del piano, quindi overlay,
 * repere, synchronizer e passata di serie reagiscono come con il mouse. Il clamp agli estremi è
 * della libreria. Ritorna `true` se il comando aveva un riquadro su cui agire.
 */
function scorriRiquadroAttivo(delta: number): boolean {
  const vp = viewportAttivo()
  if (!vp || !haImmagini(vp)) return false
  try {
    // CS-AGGANCIO(33): `utilities.scroll` è di `@cornerstonejs/core`, fa il clamp a [0, n−1] e **solleva** se il viewport non è abilitato o la pila è vuota — verifica: `utilities/scroll.js`, `StackViewport.js` `scroll`
    csUtils.scroll(vp, { delta })
  } catch {
    return false // viewport appena smontato da un cambio di layout: niente da scorrere
  }
  return true
}

/** Prima o ultima immagine: solo negli stack, in MPR non c'è una «prima slice» sensata. */
function vaiAllEstremo(verso: 'inizio' | 'fine'): boolean {
  if (state.layout === 'mpr') return false
  const vp = viewportAttivo() as Types.IStackViewport | undefined
  if (!vp || !haImmagini(vp)) return false
  try {
    const n = vp.getImageIds().length
    // La promessa si scarta con un catch: una lettura rifiutata non deve diventare un rifiuto non gestito
    void Promise.resolve(vp.setImageIdIndex(verso === 'inizio' ? 0 : n - 1)).catch(() => undefined)
  } catch {
    return false
  }
  return true
}

// ---- Gemello ---------------------------------------------------------------------------------

/**
 * `click()` sul gemello. Inerte se manca, o se è nascosto o spento **per stato** (attributi
 * `hidden` e `disabled`, come li legge `syncMenu` nel menu «Altro»): in MPR i tre layout,
 * Sincronizza, Allinea, Repere e le rotazioni sono `hidden`, a studi chiusi i tasti sono
 * `disabled`. Non si guarda la visibilità calcolata: in modalità compatta il gruppo secondario è
 * nascosto dal CSS, ma le sue scorciatoie devono funzionare (i tasti sono i gemelli «nascosti»).
 */
function clicSuGemello(id: string): boolean {
  const el = document.getElementById(id) as HTMLButtonElement | null
  if (!el || el.hidden || el.disabled) return false
  el.click()
  return true
}

function esegui(comando: Comando): boolean {
  switch (comando.tipo) {
    case 'gemello':
      return clicSuGemello(comando.id)
    case 'scorri':
      return scorriRiquadroAttivo(comando.delta)
    case 'estremo':
      return vaiAllEstremo(comando.verso)
    case 'elimina':
      return false // Canc non passa di qui
  }
}

// ---- Dispatcher ------------------------------------------------------------------------------

/** Il menu «Altro», il popover di conferma o un riquadro con testo da scorrere sono aperti: tengono i loro tasti. */
function popoverDiNavigazioneAperto(): boolean {
  return document.querySelector('.tb-more.open') !== null || document.querySelector('.confirm, .pannello') !== null
}

/**
 * Il fuoco è dove si scrive o dove i tasti hanno già un significato: campi di testo,
 * `contenteditable` e il `<select>` dei preset (le frecce e le lettere lì
 * cambierebbero la finestra dal selettore nativo mentre la scorciatoia scorre le immagini).
 */
function fuocoInCampoDiTesto(e: KeyboardEvent): boolean {
  const t = e.target
  if (!(t instanceof HTMLElement)) return false
  return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable
}

/**
 * L'evento è già stato gestito da qualcun altro. Non vale per il segno che mette Cornerstone: il
 * motore rende ogni riquadro focalizzabile (`tabIndex = -1`), quindi un clic sull'immagine gli dà
 * il fuoco, e da lì l'ascoltatore `keydown` della libreria chiama `preventDefault` su **ogni**
 * tasto, gestito o no. Senza questa eccezione, dopo un clic sul riquadro nessuna scorciatoia
 * rispondeva finché il fuoco non tornava altrove.
 */
function giaGestitoDaAltri(e: KeyboardEvent): boolean {
  if (!e.defaultPrevented) return false
  // CS-AGGANCIO(53): `eventListeners/keyboard/keyDownListener.js` di `@cornerstonejs/tools` chiama `evt.preventDefault()` su ogni keydown del riquadro a fuoco, e `BaseRenderingEngine` gli dà `tabIndex = -1`; `getEnabledElement` riconosce il riquadro dai suoi `data-*` e su ogni altro elemento restituisce `undefined` senza sollevare
  return !(e.target instanceof HTMLDivElement && getEnabledElement(e.target))
}

function onKeyDown(e: KeyboardEvent): void {
  // Canc e Backspace: **identici a prima**, salvo i riquadri della 1.4.0 (erano `bindAnnotationKeys` in `annotations.ts`): nessuna
  // guardia su ripetizione, modificatori, menu aperto o composizione, escluso solo il campo di
  // testo, e nessun `preventDefault`.
  if (e.key === 'Delete' || e.key === 'Backspace') {
    const target = e.target as HTMLElement
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
    // Con un riquadro di testo aperto il tasto non deve togliere una misura che sta dietro.
    if (document.querySelector('.pannello')) return
    deleteSelected()
    return
  }
  if (e.key === 'Escape' && guidaAperta()) {
    chiudiGuida(true)
    return
  }
  if (giaGestitoDaAltri(e) || e.isComposing || e.keyCode === 229) return // IME in corso
  if (fuocoInCampoDiTesto(e) || popoverDiNavigazioneAperto()) return
  const scorciatoia = trovaScorciatoia(e)
  if (!scorciatoia) return
  // `preventDefault` solo se la scorciatoia ha eseguito qualcosa: le frecce farebbero scorrere la
  // sidebar, Ctrl+S e Ctrl+O hanno un significato del browser; un tasto inerte lascia il default.
  if (esegui(scorciatoia.comando)) e.preventDefault()
}

// ---- Popover delle scorciatoie -----------------------------------------------------------------

let guida: HTMLElement | null = null
let fuocoPrima: Element | null = null

export function guidaAperta(): boolean {
  return guida !== null
}

function costruisciGuida(): HTMLElement {
  const box = elemento('div', 'shortcuts')
  box.id = 'shortcuts-pop'
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', t('comando.scorciatoie'))

  const testa = elemento('div', 'sc-head')
  const titolo = elemento('strong', undefined, t('comando.scorciatoie'))
  const chiudi = document.createElement('button')
  chiudi.type = 'button'
  chiudi.className = 'btn'
  chiudi.textContent = t('comando.chiudi')
  chiudi.addEventListener('click', () => chiudiGuida(true))
  testa.append(titolo, chiudi)

  const colonne = elemento('div', 'sc-cols')
  for (const gruppo of GRUPPI) {
    const voci = SCORCIATOIE.filter((s) => s.gruppo === gruppo)
    if (voci.length === 0) continue
    const sezione = elemento('section')
    const h = elemento('h3', undefined, TITOLO_GRUPPO[gruppo])
    sezione.appendChild(h)
    for (const s of voci) {
      const riga = elemento('div', 'sc-riga')
      const nome = elemento('span', undefined, s.etichetta)
      const tasto = elemento('kbd', undefined, s.mostra)
      riga.append(nome, tasto)
      sezione.appendChild(riga)
    }
    colonne.appendChild(sezione)
  }

  const nota = elemento('p', 'sc-nota', t('tasti.nota'))
  box.append(testa, colonne, nota)
  return box
}

function apriGuida(): void {
  if (guida) return
  fuocoPrima = document.activeElement
  const box = costruisciGuida()
  // Dentro `#topbar` (che è `position: relative`): sotto la barra, a destra, anche a barra piena,
  // dove il menu «Altro» non c'è e `.tb-more` è `display: none`.
  document.getElementById('topbar')?.appendChild(box)
  guida = box
  box.querySelector<HTMLButtonElement>('.btn')?.focus()
}

export function chiudiGuida(ripristinaFuoco = false): void {
  if (!guida) return
  guida.remove()
  guida = null
  const prima = fuocoPrima
  fuocoPrima = null
  if (ripristinaFuoco && prima instanceof HTMLElement && prima.isConnected) prima.focus()
}

/** La voce «Scorciatoie da tastiera» del menu «Altro» e il tasto `?`: apre il popover, o lo chiude. */
export function toggleGuida(): void {
  if (guida) chiudiGuida(true)
  else apriGuida()
}

/** Un clic fuori dal popover lo chiude, come per il menu «Altro» (fase di cattura, come lì). */
function chiudiGuidaSeFuori(e: PointerEvent): void {
  if (guida && !guida.contains(e.target as Node)) chiudiGuida()
}

export function initTastiera(): void {
  // I tasti della barra di stato nascono nell'HTML con il solo nome: la lettera si aggiunge qui.
  // I tasti della barra strumenti la prendono da `button()` in `toolbar.ts`, dalla stessa tabella.
  for (const id of TASTI_BARRA_DI_STATO) {
    const el = document.getElementById(id)
    if (!el) continue
    const titolo = titoloConTasto(el.title, id)
    el.title = titolo
    el.setAttribute('aria-label', titolo)
  }
  window.addEventListener('keydown', onKeyDown)
  document.addEventListener('pointerdown', chiudiGuidaSeFuori, true)
}
