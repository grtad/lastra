import { Enums, type Types } from '@cornerstonejs/core'
import type { StudyInfo } from '../types'
import { activeSeries, clearStatus, on, posizioneSerie, state } from '../viewer/state'
import { getEngine, postoDelMotore } from '../viewer/engine'
import { showSeriesInViewport } from '../viewer/display'
import { setMipSlab } from '../viewer/mpr'
import { runUi } from './async'
import { dueCifre } from './format'
import { icons } from './icons'
import { createEtaState, formatEta, updateEta, type EtaState } from './eta'
import { t, tn } from '../../../shared/testi'
import { esportazione } from '../viewer/esporta'
import { avanzamento } from '../viewer/esporta-calcolo'

let clearTimer: ReturnType<typeof setTimeout> | null = null

/** Manopola del collaudo: spento, un messaggio qualunque torna a coprire la lettura di una serie. */
export const provaBarra = { senzaPrecedenza: false }

/** Passo dello zoom rapido: ogni clic moltiplica o divide lo zoom del riquadro attivo. */
const ZOOM_STEP = 1.25

/** Suggerimento in MPR: lì il sinistro non ha uno "strumento" da descrivere (il crosshair è un
 *  interruttore, vedi `applyCrosshairs`), quindi si dicono i gesti dell'MPR. */
const HINT_MPR = t('suggerimento.mpr')

// Stato dello stimatore: vive solo per la durata di una "sessione" di scansione, dal momento in
// cui state.scans passa da vuota a non vuota fino a quando torna vuota. Va ricreato da capo a
// ogni sessione (non riutilizzato tra l'una e l'altra), altrimenti il ritardo dei 3 s e la
// finestra della media mobile di una scansione precedente falserebbero la successiva.
let eta: EtaState | null = null

// Ultimi contatori visti per ogni scansione, più il lavoro delle scansioni già concluse nella
// sessione in corso. Servono perché una scansione che finisce esce da state.scans: sommando le
// sole scansioni vive, alla fine della prima di due aperture sovrapposte calavano insieme
// numeratore e denominatore e la barra tornava indietro (1100/3000 = 37% → 100/2000 = 5%).
const ultimoPerScan = new Map<string, { scanned: number; total: number | null }>()
let concluse = { scanned: 0, total: 0, totalNoto: true }

/** Somma scanned/total su tutte le scansioni della sessione (con più scansioni attive si somma
 *  il lavoro residuo). Il totale resta null se anche una sola sorgente non ha ancora finito di
 *  camminare le cartelle: un denominatore parziale mostrerebbe una percentuale inventata. */
function aggregateScans(): { scanned: number; total: number | null } {
  for (const [scanId, ultimo] of ultimoPerScan) {
    if (state.scans.has(scanId)) continue
    // Scansione conclusa: il suo lavoro resta nel conto della sessione finché la barra è visibile.
    concluse.scanned += ultimo.scanned
    if (ultimo.total === null) concluse.totalNoto = false
    else concluse.total += ultimo.total
    ultimoPerScan.delete(scanId)
  }

  let scanned = concluse.scanned
  let total = concluse.total
  let totalKnown = concluse.totalNoto
  for (const scan of state.scans.values()) {
    ultimoPerScan.set(scan.scanId, { scanned: scan.scanned, total: scan.total })
    scanned += scan.scanned
    if (scan.total === null) totalKnown = false
    else total += scan.total
  }
  return { scanned, total: totalKnown ? total : null }
}

/** Fine della sessione: la barra sparisce e i conti ripartono da zero. */
function resetAggregate(): void {
  ultimoPerScan.clear()
  concluse = { scanned: 0, total: 0, totalNoto: true }
}

/** Serie e immagini si contano dall'indice organizzato, non dai contatori grezzi dello scanner
 *  (`found`): sono quello che l'utente vede comparire in sidebar. */
function countSeriesAndImages(): { series: number; images: number } {
  let images = 0
  for (const series of state.seriesByUID.values()) images += series.imageIds.length
  return { series: state.seriesByUID.size, images }
}

/**
 * Serie precedente/successiva e contatore, sullo **studio del riquadro attivo**: `Serie n / N`
 * conta dentro quello studio. In MPR le frecce sono disabilitate (la serie ricostruita non si
 * cambia da qui). Senza una serie nel riquadro attivo, con un solo studio aperto il contatore
 * dice `– / N` e la freccia avanti apre la prima serie; con più studi non c'è uno studio da
 * scegliere e il contatore resta `– / –`.
 */
function seriesContext(): { study: StudyInfo | undefined; index: number } {
  const corrente = activeSeries()
  if (corrente) return posizioneSerie(corrente)
  // Nessuna serie nel riquadro attivo: il ripiego è solo della barra di stato (la sidebar parte
  // sempre da una serie).
  return { study: state.studies.length === 1 ? state.studies[0] : undefined, index: -1 }
}

/**
 * Serie precedente o successiva nel riquadro attivo: è ciò che fanno le due frecce della barra
 * (anche in MPR sono spente e il comando non fa nulla). Esportata per la tastiera, che
 * però ← e → li esegue con il clic sul tasto gemello: lo stato `disabled` del tasto vale
 * allora anche per la tastiera.
 */
export function cambiaSerie(delta: -1 | 1): void {
  if (state.layout === 'mpr') return
  const { study, index } = seriesContext()
  const target = study?.series[index + delta]
  if (!target) return
  runUi(t('azione.aperturaSerie'), () => showSeriesInViewport(state.activeViewportId, target.seriesInstanceUID))
}

export function initStatusbar(): void {
  const msg = document.getElementById('status-msg') as HTMLElement
  const line = document.getElementById('status-line') as HTMLElement
  const icon = document.getElementById('status-icon') as HTMLElement
  const slot = document.getElementById('status-slot') as HTMLElement
  const hint = document.getElementById('status-hint') as HTMLElement
  const dir = document.getElementById('status-dir') as HTMLElement
  const bar = document.getElementById('scan-progress') as HTMLElement
  const fill = document.getElementById('scan-progress-fill') as HTMLElement
  const text = document.getElementById('scan-progress-text') as HTMLElement
  const seriesBar = document.getElementById('series-progress') as HTMLElement
  const seriesFill = document.getElementById('series-progress-fill') as HTMLElement
  const seriesText = document.getElementById('series-progress-text') as HTMLElement
  const exportBar = document.getElementById('export-progress') as HTMLElement
  const exportFill = document.getElementById('export-progress-fill') as HTMLElement
  const exportText = document.getElementById('export-progress-text') as HTMLElement
  const exportCancel = document.getElementById('export-cancel') as HTMLButtonElement
  const prevBtn = document.getElementById('series-prev') as HTMLButtonElement
  const nextBtn = document.getElementById('series-next') as HTMLButtonElement
  const counter = document.getElementById('series-counter') as HTMLElement
  const zoomOutBtn = document.getElementById('zoom-out') as HTMLButtonElement
  const zoomInBtn = document.getElementById('zoom-in') as HTMLButtonElement
  const zoomValue = document.getElementById('zoom-value') as HTMLElement
  const mipGroup = document.getElementById('mip-group') as HTMLElement

  // Le icone sono SVG statici bundlati (contenuto fidato), come in toolbar.ts.
  prevBtn.innerHTML = icons.chevronLeft
  nextBtn.innerHTML = icons.chevronRight
  zoomOutBtn.innerHTML = icons.minus
  zoomInBtn.innerHTML = icons.plus
  icon.innerHTML = icons.info

  /**
   * Avanzamento della passata di serie. Il costo è dichiarato, non nascosto: la serie più
   * grossa di un disco reale sono ~47 s e sono gli stessi secondi che prima si pagavano a scatti,
   * uno spezzone per volta, senza sapere quanto mancasse.
   */
  function renderSeriesLoad(): void {
    const load = state.seriesLoad
    if (!load || load.total === 0) {
      seriesBar.hidden = true
      seriesFill.style.width = '0%'
      return
    }
    seriesBar.hidden = false
    const fatte = load.loaded + load.failed
    const pct = fatte >= load.total ? 100 : Math.min(99, Math.floor((fatte / load.total) * 100))
    seriesFill.style.width = `${pct}%`
    const parts = [t('progresso.letturaSerie', { descrizione: load.description }), `${fatte}/${load.total}`, `${pct}%`]
    if (load.failed > 0) parts.push(tn('progresso.illeggibili', load.failed))
    seriesText.textContent = parts.join(' · ')
  }

  function renderScanProgress(): void {
    if (state.scans.size === 0) {
      // Scansione finita (o mai iniziata): barra e stima spariscono, resta solo il messaggio
      // riassuntivo che 'status' mostra già oggi.
      bar.hidden = true
      eta = null
      resetAggregate()
      return
    }

    const now = performance.now()
    if (!eta) eta = createEtaState(now)

    const { scanned, total } = aggregateScans()
    bar.hidden = false

    if (total === null) {
      // Il cammino delle cartelle non è ancora finito su almeno una sorgente: nessun
      // denominatore, quindi barra indeterminata e nessuna stima.
      bar.classList.add('indeterminate')
      // L'inline width vince sulla regola CSS per specificità: va tolto, altrimenti la
      // striscia indeterminata resterebbe ferma alla percentuale dell'ultimo aggiornamento.
      fill.style.removeProperty('width')
      text.textContent = t('progresso.ricercaFile')
      return
    }

    bar.classList.remove('indeterminate')
    const { state: nextEta, etaMs } = updateEta(eta, now, scanned, total)
    eta = nextEta

    // Arrotondando per eccesso, a 199 file su 200 la barra dichiarava "100%" mentre l'ultimo
    // file era ancora in lettura: il 100% si mostra solo quando è vero.
    const pct =
      total > 0 ? (scanned >= total ? 100 : Math.min(99, Math.floor((scanned / total) * 100))) : 100
    fill.style.width = `${Math.min(100, Math.max(0, pct))}%`

    const { series, images } = countSeriesAndImages()
    const parts = [t('progresso.file', { fatti: scanned, totale: total }), t('progresso.serie', { n: series }), tn('progresso.immagini', images), `${pct}%`]
    if (etaMs !== null) parts.push(formatEta(etaMs))
    text.textContent = parts.join(' · ')
  }

  /**
   * Avanzamento dell'esportazione: testo e percentuale li compone `avanzamento` (puro).
   * «Annulla» sta fuori dallo slot ed è sempre raggiungibile finché l'esportazione è riservata; già
   * premuto si spegne con `aria-disabled` (non `disabled`: perderebbe il fuoco). All'inizio
   * dell'esportazione il messaggio rimasto in barra si toglie: un avviso resterebbe a coprire la
   * barra per tutta la durata (priorità messaggio > avanzamento).
   */
  let eraRiservata = false
  function renderEsportazione(): void {
    const v = esportazione.vista()
    const a = avanzamento(v)
    if (a === null) {
      exportBar.hidden = true
      exportCancel.hidden = true
      delete exportBar.dataset.fase
      exportBar.classList.remove('indeterminate')
      exportFill.style.removeProperty('width')
      exportText.textContent = ''
      eraRiservata = false
      renderSlot()
      return
    }
    if (!eraRiservata) {
      eraRiservata = true
      clearStatus() // rispetta l'avviso fisso, che `clearMessage` direttamente no
    }
    exportBar.hidden = false
    exportBar.dataset.fase = v.evento?.fase ?? 'avvio'
    exportBar.classList.toggle('indeterminate', a.percento === null)
    if (a.percento === null) exportFill.style.removeProperty('width')
    else exportFill.style.width = `${a.percento}%`
    exportText.textContent = a.testo
    exportCancel.hidden = false
    exportCancel.setAttribute('aria-disabled', String(v.annullaChiesta))
    renderSlot()
  }

  /** Il messaggio in barra è dell'ingresso in MPR in corso (`setStatus`, `davanti`). */
  let davanti = false

  /**
   * Chi occupa lo slot, in ordine di priorità: il messaggio di stato, poi l'avanzamento
   * (scansione o lettura serie), altrimenti il suggerimento dello strumento. Mentre una serie si
   * legge, però, la sua barra passa davanti ai messaggi informativi: «N immagini indicizzate» la
   * copriva per 8 s e la serie sembrava pronta (1.4.1, prova su Windows). Restano davanti gli avvisi
   * e i messaggi dell'MPR. Lo decide il CSS da `data-mode`; le barre di avanzamento non si toccano
   * (l'autorun legge il loro `hidden`).
   */
  function renderSlot(): void {
    const haMessaggio = (msg.textContent ?? '') !== ''
    const haAvanzamento = !bar.hidden || !seriesBar.hidden || !exportBar.hidden
    const cede = !seriesBar.hidden && !davanti && !msg.classList.contains('warn') && state.layout !== 'mpr' && !provaBarra.senzaPrecedenza
    slot.dataset.mode = haMessaggio && !cede ? 'msg' : haAvanzamento ? 'progress' : 'hint'
  }

  /** Suggerimento: il `title` del tasto dello strumento attivo, letto dal DOM a ogni richiesta
   *  (la barra strumenti nasce dopo la barra di stato e i suoi tasti sono l'unica fonte dei
   *  testi). Ad app vuota resta vuoto. */
  function renderHint(): void {
    let testo = ''
    if (state.studies.length > 0) {
      // Anche in MPR il sinistro è lo strumento scelto (`setPrimaryTool` vale per i due gruppi):
      // il suggerimento sul crosshair si aggiunge solo se il crosshair è acceso.
      const strumento = state.activeTool ? document.getElementById(`tool-${state.activeTool}`)?.title ?? '' : ''
      const mpr = state.layout === 'mpr' && state.crosshairsEnabled ? HINT_MPR : ''
      testo = [strumento, mpr].filter(Boolean).join(' · ')
    }
    hint.textContent = testo
    hint.title = testo
  }

  function clearMessage(): void {
    // Anche il timer di scadenza: un messaggio tolto a mano (`clearStatus`) non deve lasciarne uno
    // pendente che scatti poi su uno slot già cambiato.
    if (clearTimer) clearTimeout(clearTimer)
    clearTimer = null
    davanti = false
    msg.textContent = ''
    msg.classList.remove('warn')
    line.classList.remove('warn', 'info')
    line.title = ''
    renderSlot()
  }

  on('status', (payload) => {
    // `loadDirectory` aggiunge la cartella a `loadedDirs` a scansione finita e annuncia l'esito
    // con un messaggio di stato, senza altri eventi: senza questa rilettura il chip restava su
    // "nessuna cartella" con lo studio aperto.
    renderLoadedDirs()
    const { message, kind, davanti: resta } = payload as { message: string; kind: 'info' | 'warn'; davanti?: boolean }
    davanti = resta === true
    msg.textContent = message
    msg.classList.toggle('warn', kind === 'warn')
    line.classList.toggle('warn', kind === 'warn')
    line.classList.toggle('info', kind === 'info')
    icon.innerHTML = kind === 'warn' ? icons.triangleAlert : icons.info
    // Il testo può essere più lungo dello slot (ellissi): il completo sta nel tooltip.
    line.title = message
    if (clearTimer) clearTimeout(clearTimer)
    // Solo i messaggi informativi scadono, come prima: un avviso resta finché non arriva un
    // altro messaggio. Alla scadenza lo slot torna al suggerimento (non esiste più "Pronto").
    if (kind === 'info') clearTimer = setTimeout(clearMessage, 8000)
    renderSlot()
  })

  // Lo slot si svuota senza un messaggio sostitutivo (`clearStatus`): scende all'avanzamento, se c'è.
  on('status-clear', clearMessage)

  // Le cartelle aperte si aggiornano anche qui: dopo il passo di integrazione un'apertura non
  // emette più 'studies-changed' (che significa "ricostruisci tutto") ma solo aggiornamenti
  // incrementali e l'avanzamento della scansione.
  const renderLoadedDirs = (): void => {
    // Il chip dice anche le cartelle in scansione: `loadedDirs` si riempie a scansione finita, e
    // senza questa unione durante la lettura il nome non comparirebbe da nessuna parte, e
    // chip e barra devono dire che cosa si sta leggendo. Senza duplicati; i nomi
    // in scansione seguono quelli già aperti.
    const dirs = [...new Set([...state.loadedDirs, ...[...state.scans.values()].map((scan) => scan.dir)])].join(' · ')
    dir.textContent = dirs || t('barra.nessunaCartella')
    dir.title = dirs ? t('barra.cartelleAperte', { cartelle: dirs }) : ''
  }

  function renderSeriesNav(): void {
    const { study, index } = seriesContext()
    const n = study?.series.length ?? 0
    counter.textContent = study ? `${index >= 0 ? dueCifre(index + 1) : '–'} / ${dueCifre(n)}` : '– / –'
    const ferma = state.layout === 'mpr' || !study
    prevBtn.disabled = ferma || index <= 0
    nextBtn.disabled = ferma || index >= n - 1
  }

  prevBtn.addEventListener('click', () => cambiaSerie(-1))
  nextBtn.addEventListener('click', () => cambiaSerie(1))

  /**
   * Zoom del riquadro attivo: il valore si rilegge da `vp.getZoom()` a ogni evento di
   * camera o di render del viewport attivo, lo stesso numero che l'overlay scrive in basso a
   * destra. Senza immagine nel riquadro attivo (o ad app vuota) il gruppo è spento.
   */
  function zoomViewport(): Types.IStackViewport | undefined {
    if (state.layout !== 'mpr' && !state.assignments.get(state.activeViewportId)) return undefined
    try {
      return getEngine().getViewport(state.activeViewportId) as Types.IStackViewport | undefined
    } catch {
      return undefined // il motore nasce dopo la barra di stato
    }
  }

  function renderZoom(): void {
    const vp = zoomViewport()
    let testo = '—'
    try {
      const zoom = vp?.getZoom?.()
      if (zoom) testo = `${Math.round(zoom * 100)}%`
    } catch {
      // viewport senza camera: il gruppo resta spento
    }
    if (zoomValue.textContent !== testo) zoomValue.textContent = testo
    const acceso = vp !== undefined && testo !== '—'
    zoomOutBtn.disabled = !acceso
    zoomInBtn.disabled = !acceso
  }

  function zoomBy(factor: number): void {
    const vp = zoomViewport()
    if (!vp) return
    vp.setZoom(vp.getZoom() * factor)
    // `setZoom` emette CAMERA_MODIFIED ma non ridisegna: lo fa il chiamante (come i reset).
    vp.render()
    renderZoom()
  }

  zoomOutBtn.addEventListener('click', () => zoomBy(1 / ZOOM_STEP))
  zoomInBtn.addEventListener('click', () => zoomBy(ZOOM_STEP))

  // Gli eventi di Cornerstone non risalgono (`CustomEvent` senza bubbles): un ascoltatore in
  // cattura su #viewports li vede comunque, per qualunque cella, anche dopo che i layout le
  // ricostruiscono, senza riagganciarsi a ogni `createCell` e senza toccare overlays.ts. IMAGE_RENDERED
  // si somma a CAMERA_MODIFIED perché i resize rifanno il fit con gli eventi di camera soppressi.
  const viewportsEl = document.getElementById('viewports') as HTMLElement
  const siRiferisceAlAttivo = (e: Event): boolean =>
    postoDelMotore((e as CustomEvent<{ viewportId?: string }>).detail?.viewportId ?? '') === state.activeViewportId
  for (const nome of [Enums.Events.CAMERA_MODIFIED, Enums.Events.IMAGE_RENDERED]) {
    viewportsEl.addEventListener(nome, (e) => {
      if (siRiferisceAlAttivo(e)) renderZoom()
    }, true)
  }

  /** Segmento MIP: visibile solo in MPR, voce attiva da `state.mipThicknessMm`. Il rifiuto
   *  a volume non pronto è di `setMipSlab` (`mprReady`), come con il segmento in barra strumenti. */
  function renderMip(): void {
    mipGroup.hidden = state.layout !== 'mpr'
    for (const btn of mipGroup.querySelectorAll<HTMLButtonElement>('.seg[data-mip]')) {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.mip) === (state.mipThicknessMm ?? 0)))
    }
  }

  for (const btn of mipGroup.querySelectorAll<HTMLButtonElement>('.seg[data-mip]')) {
    const mm = Number(btn.dataset.mip)
    btn.addEventListener('click', () => setMipSlab(mm === 0 ? null : mm))
  }

  /** Tutto ciò che dipende da layout, riquadro attivo e serie assegnate. */
  const renderContesto = (): void => {
    renderSeriesNav()
    renderZoom()
    renderMip()
    renderHint()
    renderSlot()
  }

  on('layout-changed', renderContesto)
  on('active-viewport-changed', renderContesto)
  on('assignment-changed', renderContesto)
  on('tool-changed', renderContesto)
  on('crosshairs-changed', renderContesto)
  on('mip-changed', renderMip)

  on('studies-changed', () => {
    renderLoadedDirs()
    renderScanProgress()
    renderContesto()
  })
  // 'studies-updated' è l'aggiornamento incrementale dell'indice (un lotto della scansione, la chiusura
  // di uno studio); 'studies-changed' scatta solo alla fine di «Chiudi». Il conteggio di serie e
  // immagini si rifà a ogni aggiornamento.
  on('studies-updated', () => {
    renderScanProgress()
    renderContesto()
  })
  on('scan-progress', () => {
    renderLoadedDirs()
    renderScanProgress()
    renderContesto()
  })
  on('series-load', () => {
    renderSeriesLoad()
    renderSlot()
  })
  // Il click non passa da `runUi`: il controllo cattura da sé gli errori del ponte.
  exportCancel.addEventListener('click', () => void esportazione.annulla())
  on('esportazione-changed', renderEsportazione)

  renderLoadedDirs()
  renderScanProgress()
  renderSeriesLoad()
  renderEsportazione()
  renderContesto()
}
