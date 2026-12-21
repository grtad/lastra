// Scenario della tastiera (dalla 1.3.0): `KeyboardEvent` sintetici sull'elemento a
// fuoco (come un tasto vero: salgono fino a `window`, dove sta il dispatcher di `ui/tastiera.ts`,
// e passano dal `document`, dove il menu «Altro» ascolta Esc). Dopo `scenarioConfronto`, prima di
// `scenarioInversione`: il confronto 1×2 con il localizer in vp-1 e la TC da 80 slice in vp-2.
//
// Formato come gli altri scenari: la riga col tag in maiuscolo porta solo esiti (testo fisso, è
// quella che il verificatore confronta), i numeri stanno nella riga `numeri TASTIERA-… ` accanto.
// Ogni riga ha almeno un'asserzione **positiva** (un effetto che senza il dispatcher non c'è): è ciò
// che le fa uscire FALLITO togliendo `initTastiera()` da `boot()`. Fa eccezione `RIPRISTINO`, che
// dice la scena com'era e passa anche senza tastiera. Nessuno screenshot.
//
// Lo scenario lascia la scena **esattamente** com'era all'ingresso — layout, serie nei riquadri,
// immagine, finestra e camera, «Sincronizza», strumento, riquadro attivo, MPR spenta, popover e menu
// chiusi, fuoco sul corpo della pagina — perché gli screenshot seguenti devono restare identici al
// pixel; la riga `TASTIERA-RIPRISTINO` lo controlla. All'ingresso lo strumento è Cobb (non «scorri»)
// e il riquadro attivo è vp-1 con il localizer da 3 immagini: lo scorrimento
// si prova su vp-2 (80 immagini), reso attivo per la durata dello scenario.
import { Enums, type Types } from '@cornerstonejs/core'
import { annotation } from '@cornerstonejs/tools'
import { getEngine } from '../viewer/engine'
import { showSeriesInViewport } from '../viewer/display'
import { setActiveViewport, setStackLayout } from '../viewer/layout'
import { volumeIdFor } from '../viewer/mpr'
import { setPrimaryTool, TOOL_BY_KEY } from '../viewer/tools'
import { toggleSync } from '../viewer/sync'
import { getSeries, state } from '../viewer/state'
import { SCORCIATOIE } from '../ui/tastiera-tabella'
import { addMeasurement, cameraDi, esito, fotogramma, sleep, stessaCamera, waitVolumeLoaded } from './util'

const TAG = 'TASTIERA'
const IDS = ['vp-1', 'vp-2'] as const

const vpDi = (id: string): Types.IStackViewport => getEngine().getViewport(id) as Types.IStackViewport
const indiceDi = (id: string): number => vpDi(id).getCurrentImageIdIndex()
const byId = (id: string): HTMLElement | null => document.getElementById(id)
const log = (nome: string, testo: string, ok: boolean): void => console.log(`${TAG}-${nome}: ${testo} (${esito(ok)})`)
const numeri = (nome: string, testo: string): void => console.log(`numeri ${TAG}-${nome}: ${testo}`)

/** Un tasto premuto come da tastiera: sull'elemento a fuoco, che sale fino a `window`. */
function premi(key: string, extra: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
  ;(document.activeElement ?? document.body).dispatchEvent(e)
  return e
}

/** Aspetta che `cond` sia vera (controlla ogni 50 ms): i comandi partono senza che nessuno li attenda. */
async function attendi(cond: () => boolean, ms = 4000): Promise<boolean> {
  const t0 = performance.now()
  while (performance.now() - t0 < ms) {
    if (cond()) return true
    await sleep(50)
  }
  return cond()
}

/** Aspetta che i riquadri smettano di emettere `STACK_NEW_IMAGE` per `ms` (l'evento arriva a lettura conclusa). */
function quiete(ms = 400, massimo = 8000): Promise<void> {
  const elementi = IDS.map((id) => {
    try {
      return vpDi(id).element
    } catch {
      return null
    }
  }).filter((el): el is HTMLDivElement => el !== null)
  return new Promise((risolvi) => {
    const inizio = performance.now()
    let timer = 0
    const arma = (): void => {
      clearTimeout(timer)
      timer = window.setTimeout(fine, Math.min(ms, Math.max(0, massimo - (performance.now() - inizio))))
    }
    const fine = (): void => {
      for (const el of elementi) el.removeEventListener(Enums.Events.STACK_NEW_IMAGE, arma)
      risolvi()
    }
    for (const el of elementi) el.addEventListener(Enums.Events.STACK_NEW_IMAGE, arma)
    arma()
  })
}

const strumento = (): string | null => state.activeTool
/** Il layout di ora: dopo il controllo d'ingresso TypeScript lo crede ancora «1x2». */
const layoutOra = (): string => state.layout
const contatoreSerie = (): string => byId('series-counter')?.textContent?.replace(/\s+/g, '') ?? ''
const invertito = (id: string): boolean => Boolean(vpDi(id).getProperties().invert)
const idAnnotazioni = (): string[] => annotation.state.getAllAnnotations().map((a) => a.annotationUID ?? '')

export async function scenarioTastiera(): Promise<void> {
  const uidPrima = new Map(IDS.map((id) => [id, state.assignments.get(id)]))
  const grande = IDS.find((id) => (getSeries(uidPrima.get(id))?.imageIds.length ?? 0) >= 20)
  const corta = IDS.find((id) => id !== grande)
  if (!byId('btn-sync') || state.layout !== '1x2' || IDS.some((id) => !uidPrima.get(id)) || !grande || !corta) {
    console.log(`${TAG}: saltato (serve il confronto 1×2 con una serie da almeno 20 immagini)`)
    return
  }
  const serieGrande = getSeries(uidPrima.get(grande)) as NonNullable<ReturnType<typeof getSeries>>

  // ---- La scena d'ingresso, da rimettere com'era ----------------------------------------------
  const prima = {
    layout: state.layout,
    sync: state.syncEnabled,
    strumento: state.activeTool,
    attivo: state.activeViewportId,
    crosshair: state.crosshairsEnabled,
    indice: Object.fromEntries(IDS.map((id) => [id, indiceDi(id)])),
    proprieta: Object.fromEntries(IDS.map((id) => [id, vpDi(id).getProperties()])),
    camera: Object.fromEntries(IDS.map((id) => [id, cameraDi(id)])),
    camereIntere: Object.fromEntries(IDS.map((id) => [id, vpDi(id).getCamera()])),
    annotazioni: idAnnotazioni().length
  }
  // Il tasto è figlio del gruppo secondario, che in compatta è `display: none` (il suo `display` calcolato resta quello di sempre)
  const gruppoSecondario = (byId('btn-sync') as HTMLElement).closest('.tb-group.secondary') as HTMLElement
  const compatta = window.getComputedStyle(gruppoSecondario).display === 'none'
  numeri(
    'BASE',
    `layout ${prima.layout}, strumento ${prima.strumento}, attivo ${prima.attivo}, Sincronizza ${prima.sync ? 'acceso' : 'spento'}, ` +
      `immagini ${IDS.map((id) => indiceDi(id)).join('/')}, riquadro lungo ${grande}, modalità ${compatta ? 'compatta' : 'barra piena'} (finestra ${window.innerWidth} px)`
  )

  // ---- 1 — ←/→: serie precedente e successiva (il gemello è il tasto della barra di stato) -----
  // Il riquadro attivo all'ingresso è quello del localizer, prima delle tre serie dello studio.
  const uid0 = uidPrima.get(prima.attivo as 'vp-1' | 'vp-2')
  const contatore0 = contatoreSerie()
  const e1 = premi('ArrowRight')
  // Si aspetta il contatore, non l'assegnazione: `assignments` si scrive prima del `setStack` e il
  // contatore si ridisegna a `assignment-changed`, cioè a serie mostrata
  const avanti = await attendi(() => state.assignments.get(prima.attivo) !== uid0 && contatoreSerie() !== contatore0)
  const contatoreAvanti = contatoreSerie()
  premi('ArrowLeft')
  const indietro = await attendi(() => state.assignments.get(prima.attivo) === uid0 && contatoreSerie() === contatore0)
  await quiete()
  const contatoreIndietro = contatoreSerie()
  premi('ArrowLeft') // già alla prima serie: il tasto è spento, la scorciatoia è inerte
  await sleep(300)
  log(
    'SERIE',
    '→ apre la serie successiva e il contatore avanza, ← torna indietro, ← alla prima serie non fa nulla',
    avanti && indietro && e1.defaultPrevented && contatoreAvanti !== contatore0 && contatoreIndietro === contatore0 && state.assignments.get(prima.attivo) === uid0
  )
  numeri('SERIE', `contatore ${contatore0} → ${contatoreAvanti} → ${contatoreIndietro}`)

  // ---- 2 — scorrimento sul riquadro lungo (reso attivo per lo scenario) -----------------------
  setActiveViewport(grande)
  const vp = vpDi(grande)
  await vp.setImageIdIndex(0)
  await quiete()
  const n = vp.getImageIds().length
  const giu = premi('ArrowDown')
  await sleep(50)
  premi('ArrowDown')
  await sleep(50)
  premi('ArrowDown')
  const fino3 = await attendi(() => indiceDi(grande) === 3)
  premi('ArrowUp')
  const fino2 = await attendi(() => indiceDi(grande) === 2)
  log('FRECCE', '↓ ×3 porta da 0 a 3 (e il tasto non scorre la pagina), ↑ torna a 2', fino3 && fino2 && giu.defaultPrevented)
  numeri('FRECCE', `dopo ↓ ×3 e ↑ il riquadro ${grande} sta a ${indiceDi(grande)} (atteso 2), pila da ${n}`)

  premi('PageDown')
  const fino12 = await attendi(() => indiceDi(grande) === 12)
  premi('PageUp')
  const fino2bis = await attendi(() => indiceDi(grande) === 2)
  log('PAGINE', 'PagGiù avanza di dieci immagini (da 2 a 12), PagSu torna indietro', fino12 && fino2bis)

  premi('End')
  const fine = await attendi(() => indiceDi(grande) === n - 1)
  premi('Home')
  const inizio = await attendi(() => indiceDi(grande) === 0)
  log('ESTREMI', 'Fine porta all\'ultima immagine, Home alla prima', fine && inizio)
  numeri('ESTREMI', `ultima ${n - 1}`)

  premi('ArrowUp') // alla prima immagine: il clamp è della libreria
  await sleep(400)
  const fermo = indiceDi(grande) === 0
  premi('ArrowDown')
  const riparte = await attendi(() => indiceDi(grande) === 1)
  log('CLAMP', '↑ alla prima immagine resta a 0 senza errori, ↓ ne avanza una', fermo && riparte)

  // L'auto-repeat è ammesso per le frecce di scorrimento e rifiutato per il resto
  premi('ArrowDown', { repeat: true })
  const ripetuto = await attendi(() => indiceDi(grande) === 2)
  premi('s')
  await attendi(() => strumento() === 'scroll')
  premi('z', { repeat: true })
  await sleep(200)
  log('RIPETIZIONE', 'con il tasto tenuto premuto ↓ ripete, una lettera no', ripetuto && strumento() === 'scroll')

  // ---- 3 — strumenti (i gemelli sono i tasti `tool-*`) -----------------------------------------
  const sequenza: Array<[string, string]> = [['z', 'zoom'], ['w', 'wwwc'], ['p', 'pan'], ['d', 'length'], ['a', 'angle'], ['c', 'cobb'], ['v', 'probe'], ['s', 'scroll']]
  let strumentiOk = true
  const visti: string[] = []
  for (const [tasto, atteso] of sequenza) {
    premi(tasto)
    const ok = await attendi(() => strumento() === atteso, 1500)
    visti.push(`${tasto}→${strumento()}`)
    if (!ok) strumentiOk = false
  }
  log('STRUMENTI', 'z w p d a c v s scelgono zoom, finestra, sposta, distanza, angolo, Cobb, valore pixel, scorri', strumentiOk)
  numeri('STRUMENTI', visti.join(' '))

  // Modificatori: con Ctrl, Shift, Alt o Meta premuti la lettera non è una scorciatoia
  premi('z', { ctrlKey: true })
  premi('z', { shiftKey: true })
  premi('z', { altKey: true })
  premi('z', { metaKey: true })
  premi('z', { ctrlKey: true, altKey: true }) // AltGr su Windows
  await sleep(200)
  const rimasto = strumento() === 'scroll'
  premi('z')
  const poi = await attendi(() => strumento() === 'zoom', 1500)
  log('MODIFICATORI', 'z con Ctrl, Shift, Alt, Meta o AltGr non cambia strumento, z da sola sì', rimasto && poi)
  premi('s')
  await attendi(() => strumento() === 'scroll', 1500)

  // Fuoco sul riquadro, come dopo un clic sull'immagine: il motore lo rende focalizzabile e
  // l'ascoltatore della libreria fa `preventDefault` su ogni tasto (CS-AGGANCIO 53). Il `keyup` sul
  // documento serve alla libreria per riagganciare il suo ascoltatore, come con un tasto vero.
  const elRiquadro = vpDi('vp-2').element
  elRiquadro.focus()
  const aFuoco = document.activeElement === elRiquadro
  const eFuoco = premi('z')
  document.dispatchEvent(new KeyboardEvent('keyup', { key: 'z', bubbles: true }))
  const zoomDalRiquadro = await attendi(() => strumento() === 'zoom', 1500)
  premi('s')
  document.dispatchEvent(new KeyboardEvent('keyup', { key: 's', bubbles: true }))
  const scorriDalRiquadro = await attendi(() => strumento() === 'scroll', 1500)
  elRiquadro.blur()
  log('FUOCO-RIQUADRO', 'con il fuoco sul riquadro (dopo un clic sull\'immagine) z e s scelgono ancora lo strumento', aFuoco && zoomDalRiquadro && scorriDalRiquadro)
  numeri('FUOCO-RIQUADRO', `a fuoco ${aFuoco ? 'sì' : 'no'}, segnato dalla libreria ${eFuoco.defaultPrevented ? 'sì' : 'no'}, strumento ${strumento()}`)

  // ---- 4 — inverti (gemello `btn-invert`, nel gruppo secondario: in compatta è nascosto dal CSS) --
  const inv0 = invertito(grande)
  premi('i')
  const inv1 = await attendi(() => invertito(grande) !== inv0, 1500)
  premi('i')
  const inv2 = await attendi(() => invertito(grande) === inv0, 1500)
  log('INVERTI', 'i inverte la scala di grigi del riquadro attivo, di nuovo la ripristina', inv1 && inv2)

  // ---- 5 — Sincronizza (anche in modalità compatta, dove il tasto è nascosto dal CSS) ----------
  const sync0 = state.syncEnabled
  premi('n')
  const sync1 = await attendi(() => state.syncEnabled !== sync0, 1500)
  premi('n')
  const sync2 = await attendi(() => state.syncEnabled === sync0, 1500)
  log('GEMELLO-NASCOSTO-DAL-CSS', 'n accende e spegne Sincronizza anche a barra compatta, con il tasto nascosto dal CSS (l\'autorun gira a 1680 px, sotto la soglia di 1930)', compatta && !(byId('btn-sync') as HTMLElement).hidden && sync1 && sync2)
  numeri('GEMELLO-NASCOSTO-DAL-CSS', `modalità ${compatta ? 'compatta' : 'barra piena'}, display del gruppo secondario ${window.getComputedStyle(gruppoSecondario).display}, attributo hidden ${byId('btn-sync')?.hidden}`)

  // ---- 6 — gemello spento per stato: la scorciatoia è inerte ---------------------------------
  const pan = byId('tool-pan') as HTMLButtonElement
  pan.disabled = true
  premi('p')
  await sleep(200)
  const inerte = strumento() === 'scroll'
  pan.disabled = false
  premi('p')
  const poiPan = await attendi(() => strumento() === 'pan', 1500)
  log('INERTE', 'con il tasto gemello spento la lettera non fa nulla, riacceso risponde', inerte && poiPan)
  premi('s')
  await attendi(() => strumento() === 'scroll', 1500)

  // ---- 7 — Ctrl+O, Ctrl+D, Ctrl+S: il clic arriva ai tre gemelli (intercettato: niente dialoghi) --
  const clic = { 'btn-open': 0, 'btn-open-cd': 0, 'btn-shot': 0 }
  const rimuovi: Array<() => void> = []
  for (const id of Object.keys(clic) as Array<keyof typeof clic>) {
    const el = byId(id) as HTMLElement
    const ascolto = (ev: Event): void => {
      clic[id]++
      ev.stopImmediatePropagation() // il clic vero apre una finestra di dialogo: qui si conta e basta
    }
    el.addEventListener('click', ascolto, true)
    rimuovi.push(() => el.removeEventListener('click', ascolto, true))
  }
  const eO = premi('o', { ctrlKey: true })
  const eD = premi('d', { ctrlKey: true })
  const eS = premi('s', { ctrlKey: true })
  premi('o') // senza Ctrl nessuna scorciatoia per Apri
  premi('c', { ctrlKey: true })
  await sleep(150)
  for (const r of rimuovi) r()
  log(
    'CTRL',
    'Ctrl+O, Ctrl+D e Ctrl+S fanno un clic ciascuno sui tasti Apri, Apri CD e screenshot, e Ctrl+C no',
    clic['btn-open'] === 1 && clic['btn-open-cd'] === 1 && clic['btn-shot'] === 1 && eO.defaultPrevented && eD.defaultPrevented && eS.defaultPrevented && strumento() === 'scroll'
  )
  numeri('CTRL', `clic ${JSON.stringify(clic)}`)

  // ---- 8 — Canc e Backspace: come prima, la sola misura selezionata -------------------------
  const prima8 = idAnnotazioni()
  let cancOk = true
  for (const tasto of ['Delete', 'Backspace']) {
    addMeasurement(TOOL_BY_KEY.length, grande, [[120, 140], [260, 140]])
    const nuova = idAnnotazioni().find((uid) => !prima8.includes(uid))
    if (!nuova) {
      cancOk = false
      continue
    }
    annotation.selection.setAnnotationSelected(nuova, true)
    premi(tasto)
    await sleep(100)
    if (annotation.state.getAnnotation(nuova) !== undefined) cancOk = false
    if (idAnnotazioni().length !== prima8.length) cancOk = false // le altre misure restano
  }
  log('CANC', 'Canc e Backspace tolgono la sola misura selezionata e lasciano le altre', cancOk)

  // ---- 9 — menu «Altro» aperto: le lettere cedono; chiuso con Esc, rispondono -----------------
  ;(byId('btn-more') as HTMLElement).click()
  await sleep(100)
  const aperto = document.querySelector('.tb-more.open') !== null
  premi('z')
  premi('ArrowDown')
  await sleep(300)
  const cede = strumento() === 'scroll' && indiceDi(grande) === 2
  premi('Escape')
  await sleep(100)
  const chiuso = document.querySelector('.tb-more.open') === null
  premi('z')
  const risponde = await attendi(() => strumento() === 'zoom', 1500)
  log('MENU', 'con il menu Altro aperto z e ↓ non fanno nulla, chiuso con Esc z risponde', aperto && cede && chiuso && risponde)
  premi('s')
  await attendi(() => strumento() === 'scroll', 1500)

  // ---- 10 — «Allinea qui» da tastiera (gemello `btn-align`, in modalità compatta nascosto dal CSS) --
  premi('=', { shiftKey: true }) // `=` su tastiera italiana è Shift+0
  const allineato = await attendi(() => state.allineamento !== null, 1500)
  premi('=', { shiftKey: true })
  const tolto = await attendi(() => state.allineamento === null, 1500)
  log('ALLINEA', '= accende «Allinea qui» (con Shift, come su tastiera italiana) e un secondo = lo toglie', allineato && tolto)
  await quiete()

  // ---- 11 — la guida: `?` apre il popover (con Shift, come su tastiera italiana) ----------------
  const eGuida = premi('?', { shiftKey: true })
  const popover = await attendi(() => byId('shortcuts-pop') !== null, 1500)
  await fotogramma()
  const pop = byId('shortcuts-pop')
  const righe = pop ? [...pop.querySelectorAll('.sc-riga')] : []
  const r = pop?.getBoundingClientRect()
  const dentro = !!r && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight
  const senzaScorrimentoOrizzontale = document.documentElement.scrollWidth <= window.innerWidth && (pop?.scrollWidth ?? 0) <= (pop?.clientWidth ?? 0)
  log(
    'GUIDA',
    '? apre il popover con una riga per voce della tabella, dentro la finestra e senza scorrimento orizzontale',
    popover && eGuida.defaultPrevented && righe.length === SCORCIATOIE.length && righe.every((riga) => (riga.textContent ?? '').trim().length > 0) && dentro && senzaScorrimentoOrizzontale
  )
  numeri('GUIDA', `righe ${righe.length}/${SCORCIATOIE.length}, rettangolo ${r ? `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}` : 'assente'}, finestra ${window.innerWidth}×${window.innerHeight}`)
  premi('?', { shiftKey: true })
  const chiusoDaTasto = await attendi(() => byId('shortcuts-pop') === null, 1500)
  premi('?')
  const riaperto = await attendi(() => byId('shortcuts-pop') !== null, 1500)
  premi('Escape')
  const chiusoDaEsc = await attendi(() => byId('shortcuts-pop') === null, 1500)
  ;(byId('btn-more') as HTMLElement).click()
  await sleep(100)
  ;(byId('more-btn-shortcuts') as HTMLElement).click()
  const dallaVoce = await attendi(() => byId('shortcuts-pop') !== null, 1500)
  const menuChiuso = document.querySelector('.tb-more.open') === null
  premi('Escape')
  const chiusoAncora = await attendi(() => byId('shortcuts-pop') === null, 1500)
  log(
    'GUIDA-APRE-CHIUDE',
    '? la chiude, ? e Esc la riaprono e la richiudono, la voce del menu Altro la apre e chiude il menu',
    chiusoDaTasto && riaperto && chiusoDaEsc && dallaVoce && menuChiuso && chiusoAncora
  )

  // ---- 12 — layout (i gemelli sono i tre tasti di layout): 1, 4, 2 -----------------------------
  premi('1')
  const un = await attendi(() => state.layout === '1x1', 1500)
  premi('4')
  const quattro = await attendi(() => state.layout === '2x2', 1500)
  premi('2')
  const due = await attendi(() => state.layout === '1x2', 1500)
  log('LAYOUT', '1, 4 e 2 portano a un riquadro, 2×2 e due riquadri', un && quattro && due)
  // I layout hanno smontato i viewport: la scena si rimette in piedi (serie, immagine, finestra, camera)
  await rimettiIRiquadri(uidPrima, prima)
  setActiveViewport(grande)
  await quiete()

  // ---- 13 — MPR: m entra, ↓ sposta il piano lungo la sua normale, i gemelli nascosti per stato sono inerti
  premi('m')
  const dentroMpr = await attendi(() => state.layout === 'mpr', 8000)
  if (dentroMpr) {
    await waitVolumeLoaded(volumeIdFor(serieGrande.seriesInstanceUID), 60000)
    await sleep(1500)
  }
  const idMpr = state.activeViewportId
  const camera0 = dentroMpr ? cameraDi(idMpr) : null
  premi('ArrowDown')
  let spostato = false
  let lungoNormale = 0
  let fuoriNormale = 0
  if (camera0) {
    spostato = await attendi(() => {
      const c = cameraDi(idMpr)
      return Math.hypot(c.focalPoint[0] - camera0.focalPoint[0], c.focalPoint[1] - camera0.focalPoint[1], c.focalPoint[2] - camera0.focalPoint[2]) > 1e-3
    }, 4000)
    const c1 = cameraDi(idMpr)
    const d = c1.focalPoint.map((v, i) => v - camera0.focalPoint[i])
    lungoNormale = d[0] * camera0.normal[0] + d[1] * camera0.normal[1] + d[2] * camera0.normal[2]
    fuoriNormale = Math.hypot(d[0] - lungoNormale * camera0.normal[0], d[1] - lungoNormale * camera0.normal[1], d[2] - lungoNormale * camera0.normal[2])
  }
  log(
    'MPR-SCORRI',
    'in MPR ↓ sposta il piano attivo di un passo lungo la sua normale e di nient\'altro',
    dentroMpr && idMpr.startsWith('mpr-') && spostato && Math.abs(lungoNormale) > 0.1 && Math.abs(lungoNormale) < 5 && fuoriNormale < 1e-3
  )
  numeri('MPR-SCORRI', `piano ${idMpr}, spostamento lungo la normale ${lungoNormale.toFixed(3)} mm, fuori dalla normale ${fuoriNormale.toExponential(1)}`)
  // I tre layout, Sincronizza, Allinea e Repere sono nascosti in MPR (`hidden`): inerti. Home e Fine non esistono in MPR.
  const cameraPrimaDegliInerti = camera0 ? cameraDi(idMpr) : null
  premi('1')
  premi('4')
  premi('n')
  premi('=', { shiftKey: true })
  premi('Home')
  await sleep(400)
  log(
    'MPR-INERTI',
    'in MPR 1, 4, n, = e Home non fanno nulla (tasti nascosti per stato, Home solo negli stack) mentre ↓ ha mosso il piano',
    spostato && layoutOra() === 'mpr' && state.allineamento === null && !!cameraPrimaDegliInerti && stessaCamera(cameraDi(idMpr), cameraPrimaDegliInerti)
  )
  const cross0 = state.crosshairsEnabled
  premi('x')
  const x1 = await attendi(() => state.crosshairsEnabled !== cross0, 1500)
  premi('x')
  const x2 = await attendi(() => state.crosshairsEnabled === cross0, 1500)
  log('MPR-CROSSHAIR', 'x accende e spegne i crosshair in MPR', dentroMpr && x1 && x2)
  premi('m')
  const fuoriMpr = await attendi(() => state.layout === prima.layout, 8000)
  log('MPR-USCITA', 'm esce dall\'MPR e riporta il layout di prima', dentroMpr && fuoriMpr)
  await sleep(500)

  // ---- La scena torna com'era -----------------------------------------------------------------
  if (layoutOra() !== prima.layout) setStackLayout(prima.layout)
  await rimettiIRiquadri(uidPrima, prima)
  if (state.syncEnabled !== prima.sync) toggleSync()
  if (state.crosshairsEnabled !== prima.crosshair) state.crosshairsEnabled = prima.crosshair
  setPrimaryTool(prima.strumento)
  setActiveViewport(prima.attivo)
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  await quiete()
  await fotogramma()
  const stessa = IDS.every(
    (id) =>
      state.assignments.get(id) === uidPrima.get(id) &&
      indiceDi(id) === prima.indice[id] &&
      stessaCamera(cameraDi(id), prima.camera[id]) &&
      JSON.stringify(vpDi(id).getProperties().voiRange) === JSON.stringify(prima.proprieta[id].voiRange) &&
      Boolean(vpDi(id).getProperties().invert) === Boolean(prima.proprieta[id].invert)
  )
  log(
    'RIPRISTINO',
    'la scena è com\'era all\'ingresso: layout, serie, immagini, finestra, camera, Sincronizza, strumento, riquadro attivo, misure, nessun popover o menu aperto, fuoco sul corpo',
    stessa &&
      layoutOra() === prima.layout &&
      state.syncEnabled === prima.sync &&
      state.activeTool === prima.strumento &&
      state.activeViewportId === prima.attivo &&
      state.crosshairsEnabled === prima.crosshair &&
      state.allineamento === null &&
      idAnnotazioni().length === prima.annotazioni &&
      byId('shortcuts-pop') === null &&
      document.querySelector('.tb-more.open') === null &&
      document.querySelector('.confirm') === null &&
      document.activeElement === document.body
  )
  numeri(
    'RIPRISTINO',
    `immagini ${IDS.map((id) => indiceDi(id)).join('/')} (all'ingresso ${IDS.map((id) => prima.indice[id]).join('/')}), strumento ${state.activeTool}, attivo ${state.activeViewportId}, misure ${idAnnotazioni().length}/${prima.annotazioni}`
  )
}

/**
 * Dopo un cambio di layout i viewport sono nuovi: serie, immagine, finestra e camera si rimettono
 * come all'ingresso (stesso blocco dello scenario dell'allineamento).
 */
async function rimettiIRiquadri(
  uidPrima: Map<string, string | undefined>,
  prima: {
    indice: Record<string, number>
    proprieta: Record<string, Types.StackViewportProperties>
    camereIntere: Record<string, Types.ICamera>
  }
): Promise<void> {
  for (const id of IDS) {
    await showSeriesInViewport(id, uidPrima.get(id) as string)
    const vp = vpDi(id)
    await vp.setImageIdIndex(prima.indice[id])
    vp.setProperties(prima.proprieta[id])
    vp.setCamera(prima.camereIntere[id])
    vp.render()
  }
  await quiete()
}
