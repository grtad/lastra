// Lastra si riprende da sola quando la scheda video cade (1.4.1, difetto D2). Fino alla 1.4.0 i contesti WebGL persi non
// tornavano, e ogni riquadro restava nero fino al riavvio. Qui si aspetta che la scheda ci sia di nuovo, si buttano i due
// motori di Cornerstone con tutto ciò che avevano sulla scheda, se ne fanno di nuovi e si rimettono le pile com'erano.
//
// Non si rientra mai da soli in MPR: potrebbe essere l'MPR ad aver fatto cadere la scheda. Alla seconda caduta si consiglia
// di riavviare Lastra; alla terza ci si ferma.
import { Enums, eventTarget, getRenderingEngine, type Types } from '@cornerstonejs/core'
import { annotation, ReferenceLinesTool } from '@cornerstonejs/tools'
import { riprendiMiniature, sospendiMiniature } from '../ui/thumbnails'
import { t } from '../../../shared/testi'
import { togliAllineamento } from './allineamento'
import { misureIncompiute } from './cs-compat'
import { diagMpr } from './diagnostica-mpr'
import { showSeriesInViewport } from './display'
import { createEngine, ENGINE_ID, getEngine } from './engine'
import { aggiornaFoto, fotoDi, initFotoPile, postoAttivo } from './foto-pile'
import { montaPile, setActiveViewport, stackViewportIds, teardownViewports } from './layout'
import { chiudiIncidente, contestoDisponibile, generazioneGrafica, incidenteInCorso, suPerditaGrafica } from './scheda'
import { numeroSessione } from './sessione-stato'
import { getSeries, impostaAvvisoFisso, setStatus, state, togliAvvisoFisso } from './state'
import { riprendiSync, sospendiSync } from './sync'
import { chiudiGestiEStorico, TG_MPR, TG_STACK } from './tools'

/** Il ripristino dei contesti può non arrivare mai: su Windows è arrivato una volta su sei. */
const ATTESA_MASSIMA_MS = 2000
/** I contesti tornano uno alla volta: si aspetta che abbiano finito. */
const QUIETE_MS = 300
/** Ogni quanto si richiede un contesto a una scheda che non lo dà, e per quanto. */
const RIPROVA_MS = 500
const RINUNCIA_MS = 15_000
/** Quanto si aspetta un'immagine da rimettere, anche da un CD lento. */
const LETTURA_MASSIMA_MS = 60_000
/** Dopo questa caduta, nella stessa sessione dell'app, non si riprova più. */
const CADUTE_MASSIME = 3
/** Il motore che Cornerstone fa nascere da sé per le miniature. */
const MOTORE_MINIATURE = '_thumbnails'

/** Le manopole dell'autorun; in produzione restano così. */
export const provaRecupero = {
  /** Rosso di `GPU-CADUTA`: la caduta resta com'era fino alla 1.4.0. */
  senzaRecupero: false,
  /** Rosso di `GPU-CADUTA-RIPETUTA`: i contesti di prima non si rilasciano. */
  senzaRilascio: false,
  /** Il contesto nuovo è negato. */
  contestoNegato: false,
  rinunciaMs: RINUNCIA_MS,
  /** Quanti montaggi dei riquadri falliscono, come se la scheda negasse i contesti dopo la prova. */
  montaggiDaFallire: 0,
  /** La prossima caduta si conta come la prima. */
  contoDaZero: (): void => {
    cadute = 0
  },
  /** Motori nuovi, qualunque cosa abbia lasciato il passo di prima. */
  rifaiMotori: async (): Promise<void> => {
    if (timer) clearTimeout(timer)
    timer = null
    Object.assign(provaRecupero, { contestoNegato: false, rinunciaMs: RINUNCIA_MS, montaggiDaFallire: 0 })
    togliAvvisoFisso(2)
    fermaDisegno()
    sospendiMiniature()
    inizio = performance.now()
    await recupera()
  }
}

let cadute = 0
let inizio = 0
let timer: ReturnType<typeof setTimeout> | null = null
let ultimoEsito = ''
/** La caduta è arrivata in MPR: resta vero anche se il primo montaggio non riesce e la disposizione è già cambiata. */
let eraMpr = false

/**
 * CS-AGGANCIO(67): `_render`, `_clearAnimationFrame`, `contextPool` e `offscreenMultiRenderWindow` dei due motori, e il
 * motore `_thumbnails` che `renderToCanvasGPU` crea se manca, coi suoi elementi `viewport-id-for-remove` in `body` —
 * verifica: `core` `RenderingEngine/BaseRenderingEngine.js`, `ContextPoolRenderingEngine.js`, `TiledRenderingEngine.js`, `utilities/renderToCanvasGPU.js`
 */
interface Finestra {
  getOpenGLRenderWindow?: () => { getCanvas?: () => HTMLCanvasElement | null; getContext?: () => unknown } | undefined
}
interface InterniMotore {
  _render: () => void
  _clearAnimationFrame: () => void
  contextPool?: { getAllContexts: () => Finestra[] }
  offscreenMultiRenderWindow?: Finestra
  destroy: () => void
}
const interni = (id: string): InterniMotore | undefined => getRenderingEngine(id) as unknown as InterniMotore | undefined

/** Un passo che solleva non ferma gli altri: meglio un recupero zoppo che uno a metà. */
function passo(nome: string, f: () => void): void {
  try {
    f()
  } catch (err) {
    console.error(`recupero, ${nome}:`, err)
    diagMpr('GPU-RECUPERO', { passo: nome, errore: (err as Error)?.name ?? 'errore' })
  }
}

/** Da qui il motore non disegna più: su un contesto perso ogni disegno è un errore. */
function fermaDisegno(): void {
  for (const id of [ENGINE_ID, MOTORE_MINIATURE]) {
    const motore = interni(id)
    if (!motore) continue
    motore._clearAnimationFrame()
    motore._render = () => undefined
  }
}

/** Toglie alla scheda il contesto di una tela, se ne ha uno vivo. */
function rilascia(tela: HTMLCanvasElement): void {
  const gl = tela.getContext('webgl2')
  if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
}

/**
 * Distrugge un motore e rilascia i suoi contesti. Distruggerlo non basta: vtk ha chiesto a Chromium di ripristinarli, e
 * quelli tornati resterebbero vivi su tele che nessuno guarda (in prova passavano da 3 a 11). Gli ascoltatori di prima si
 * scavalcano, o la perdita chiesta da qui sembrerebbe un'altra caduta.
 */
function distruggi(id: string): void {
  const motore = interni(id)
  if (!motore) return
  const finestre = [...(motore.contextPool?.getAllContexts() ?? []), motore.offscreenMultiRenderWindow]
  const tele: HTMLCanvasElement[] = []
  for (const f of finestre) {
    const gl = f?.getOpenGLRenderWindow?.()
    const tela = gl?.getContext?.() ? gl.getCanvas?.() : null
    if (tela) tele.push(tela)
  }
  if (!provaRecupero.senzaRilascio) {
    for (const tela of tele) {
      tela.addEventListener('webglcontextlost', (e) => e.stopImmediatePropagation(), true)
      tela.addEventListener(
        'webglcontextrestored',
        (e) => {
          e.stopImmediatePropagation()
          setTimeout(() => rilascia(tela), 0)
        },
        true
      )
    }
  }
  passo('distruzione', () => motore.destroy())
  if (!provaRecupero.senzaRilascio) for (const tela of tele) passo('rilascio', () => rilascia(tela))
  if (id === MOTORE_MINIATURE) for (const el of document.querySelectorAll('[viewport-id-for-remove]')) el.remove()
}

function programma(ms: number): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void recupera()
  }, ms)
}

function perdita(): void {
  if (provaRecupero.senzaRecupero) {
    setTimeout(chiudiIncidente, QUIETE_MS)
    return
  }
  cadute++
  inizio = performance.now()
  ultimoEsito = 'in corso' // fuori catalogo: riga del registro
  passo('foto', () => aggiornaFoto(true))
  passo('disegno', fermaDisegno)
  document.getElementById('viewports')?.classList.add('scheda-persa')
  sospendiMiniature()
  eraMpr = state.layout === 'mpr'
  diagMpr('GPU-RECUPERO', { fase: 'inizio', caduta: cadute, mpr: state.layout === 'mpr' })
  if (cadute >= CADUTE_MASSIME) {
    // L'incidente resta aperto: nessun disegno, nessuna MPR, nessun altro tentativo.
    rinuncia('fermo', t('scheda.continua'))
    return
  }
  programma(ATTESA_MASSIMA_MS)
}

function rinuncia(esito: string, avviso: string): void {
  if (timer) clearTimeout(timer)
  timer = null
  ultimoEsito = esito
  void window.api.misuraGrafica('interrotta')
  impostaAvvisoFisso(2, avviso)
  diagMpr('GPU-RECUPERO', { fase: 'fine', caduta: cadute, esito })
}

/** Com'è finita una pila: `cambiata` se intanto il riquadro è passato ad altro, e non conta né fra le tornate né fra le perse. */
type EsitoPila = 'tornata' | 'persa' | 'cambiata'

/**
 * Aspetta che il riquadro abbia disegnato la sua immagine. Cornerstone annuncia il disegno anche di un riquadro vuoto, e
 * non rigetta se la lettura fallisce: si guarda l'immagine che ha in mano.
 */
async function disegnato(posto: string, seriesUID: string): Promise<EsitoPila> {
  const vp = getEngine().getViewport(posto) as Types.IStackViewport | undefined
  if (!vp) return 'cambiata'
  let fatto = false
  const stacca = new AbortController()
  vp.element.addEventListener(Enums.Events.IMAGE_RENDERED, () => (fatto = true), { signal: stacca.signal })
  try {
    const fine = performance.now() + LETTURA_MASSIMA_MS
    while (performance.now() < fine) {
      if (getEngine().getViewport(posto) !== vp || state.assignments.get(posto) !== seriesUID) return 'cambiata'
      const mostrata = (vp.getCornerstoneImage() as { imageId?: string } | undefined)?.imageId
      if (!mostrata || !getSeries(seriesUID)?.imageIds.includes(mostrata)) return 'persa'
      if (fatto) return 'tornata'
      await new Promise((r) => setTimeout(r, 50))
    }
    return 'persa'
  } finally {
    stacca.abort()
  }
}

/** La scheda non c'è ancora: si riprova, e dopo un po' ci si arrende. */
function riprova(): void {
  if (performance.now() - inizio < provaRecupero.rinunciaMs) programma(RIPROVA_MS)
  else rinuncia('contesto-negato', t('scheda.nonRisponde'))
}

/** I gesti a metà si annullano con le loro misure, che resterebbero come concluse; le misure finite restano. */
function lasciaGesti(): void {
  const incompiute = misureIncompiute([TG_STACK, TG_MPR])
  // La repere automatica rinasce a ogni motore: quella di prima resterebbe fra le annotazioni per sempre.
  for (const a of annotation.state.getAllAnnotations()) {
    if (a.metadata?.toolName === ReferenceLinesTool.toolName && a.annotationUID) incompiute.push(a.annotationUID)
  }
  chiudiGestiEStorico()
  for (const uid of incompiute) annotation.state.removeAnnotation(uid)
}

async function recupera(): Promise<void> {
  if (provaRecupero.contestoNegato || !contestoDisponibile()) return riprova()
  const generazione = generazioneGrafica()
  const sessione = numeroSessione()
  const daMpr = eraMpr
  const disposizione = state.layout === 'mpr' ? state.previousLayout : state.layout
  aggiornaFoto()
  const attivo = daMpr ? postoAttivo() : state.activeViewportId
  // La serie ricostruita senza un riquadro a pila torna sul primo, come fa `exitMpr`.
  const primo = stackViewportIds(disposizione)[0]
  if (state.layout === 'mpr' && state.mprSeriesUID && !state.assignments.has(primo)) state.assignments.set(primo, state.mprSeriesUID)

  void window.api.misuraGrafica('interrotta')
  passo('gesti', lasciaGesti)
  passo('allineamento', () => togliAllineamento(undefined, false))
  passo('smontaggio', teardownViewports)
  distruggi(ENGINE_ID)
  distruggi(MOTORE_MINIATURE)

  const mostrate: Array<Promise<void>> = []
  const attese: Array<Promise<EsitoPila>> = []
  let montate = false
  sospendiSync(disposizione)
  // I contesti veri nascono qui, montando i riquadri: la scheda può negarli anche se la prova di prima è riuscita.
  passo('pile', () => {
    createEngine()
    if (provaRecupero.montaggiDaFallire > 0) {
      provaRecupero.montaggiDaFallire--
      throw new Error('guasto iniettato dalla prova') // fuori catalogo: solo per i test
    }
    montaPile(disposizione, (posto, seriesUID) => {
      const mostrata = showSeriesInViewport(posto, seriesUID, fotoDi(posto))
      mostrate.push(mostrata)
      attese.push(
        mostrata.then(
          () => disegnato(posto, seriesUID),
          (err: unknown) => {
            console.error('recupero, pila:', err)
            return 'persa'
          }
        )
      )
    })
    montate = true
    if (stackViewportIds(disposizione).includes(attivo)) setActiveViewport(attivo)
  })
  if (!montate) {
    passo('disegno', fermaDisegno)
    return riprova()
  }
  // Da qui una perdita è un'altra caduta.
  chiudiIncidente()
  eraMpr = false
  document.getElementById('viewports')?.classList.remove('scheda-persa')
  passo('miniature', riprendiMiniature)
  // Le pile sono ognuna al suo posto. Se la scheda è caduta di nuovo ci pensa il recupero che segue.
  // Un CD bloccato non le tiene sospese per sempre.
  const riprendi = (): void => {
    if (generazioneGrafica() === generazione) riprendiSync()
  }
  const limite = setTimeout(riprendi, LETTURA_MASSIMA_MS)
  void Promise.allSettled(mostrate).then(() => {
    clearTimeout(limite)
    riprendi()
  })

  const esiti = await Promise.all(attese)
  // Un'altra caduta, «Chiudi»: dice qualcosa chi è arrivato dopo.
  if (generazioneGrafica() !== generazione || incidenteInCorso() || numeroSessione() !== sessione) return
  const tornate = esiti.filter((e) => e === 'tornata').length
  const perse = esiti.filter((e) => e === 'persa').length
  ultimoEsito = perse > 0 ? 'ripreso-in-parte' : 'ripreso' // fuori catalogo: riga del registro
  diagMpr('GPU-RECUPERO', { fase: 'fine', caduta: cadute, esito: ultimoEsito, pile: `${tornate}/${esiti.length}`, ms: performance.now() - inizio })
  if (cadute > 1) setStatus(t('scheda.riavviataAncora'), 'warn')
  else if (perse > 0) setStatus(t('scheda.riavviataInParte'), 'warn')
  else if (tornate > 0 && state.layout !== 'mpr') setStatus(t(daMpr ? 'scheda.riavviataMpr' : 'scheda.riavviata'), 'warn')
}

/** Da chiamare una volta all'avvio, dopo `osservaScheda` e `initMpr`. */
export function initRecupero(): void {
  initFotoPile()
  suPerditaGrafica(perdita)
  eventTarget.addEventListener(Enums.Events.WEBGL_CONTEXT_RESTORED, (evento: Event) => {
    const { renderingEngineId } = (evento as CustomEvent<{ renderingEngineId?: string }>).detail ?? {}
    if (timer && incidenteInCorso() && renderingEngineId && getRenderingEngine(renderingEngineId)) programma(QUIETE_MS)
  })
}

/** Per le prove: quante cadute, e com'è finito l'ultimo recupero. */
export const statoRecupero = (): { cadute: number; esito: string; inCorso: boolean } => ({ cadute, esito: ultimoEsito, inCorso: incidenteInCorso() })

/** Per le prove: le miniature si rifanno e restano a metà, come se la scheda cadesse mentre le disegna. */
export function congelaMiniature(): void {
  const motore = interni(MOTORE_MINIATURE)
  if (motore) motore._render = () => undefined
  riprendiMiniature()
}
