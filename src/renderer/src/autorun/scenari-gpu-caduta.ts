// La scheda video che cade davvero (1.4.1): il main termina il processo grafico, e Lastra deve rimettere tutto com'era.
// I passi li mette in fila `scenari-gpu.ts`.
import { AngleTool, annotation } from '@cornerstonejs/tools'
import { cache, type Types } from '@cornerstonejs/core'
import { wadouri } from '@cornerstonejs/dicom-image-loader'
import { closeAll, closeStudy, openPath } from '../app'
import { immaginiMpr } from '../dicom/organize'
import { statoMiniature } from '../ui/thumbnails'
import { showSeriesInViewport } from '../viewer/display'
import { getEngine } from '../viewer/engine'
import { fotoTenute } from '../viewer/foto-pile'
import { setActiveViewport, setStackLayout } from '../viewer/layout'
import { enterMpr, volumeIdFor } from '../viewer/mpr'
import { ruotaAttivo, specchiaAttivo, statoOrientamento } from '../viewer/orientamento'
import { congelaMiniature, provaRecupero, statoRecupero } from '../viewer/recupero'
import { dimenticaIdDati } from '../viewer/sessione-dati'
import { avvisoFissoAttuale, getSeries, setStatus, state } from '../viewer/state'
import { tentativoInCorso, volumeSullaScheda } from '../viewer/tentativo-mpr'
import { setPrimaryTool } from '../viewer/tools'
import type { creaBanco, Esito } from './banco'
import type { Contesto } from './contesto'
import { rotella } from './scenari-chiusura-dati'
import { addMeasurement, attendiBarra, biggestSeries, dragFrom, sleep, waitVolumeLoaded } from './util'

type Chiudi = ReturnType<typeof creaBanco>['chiudi']

const RIAVVIATA = 'La scheda video si è riavviata: immagini ripristinate'
const IN_PARTE = "La scheda video si è riavviata, ma non tutte le immagini sono tornate: riapri le serie dall'elenco"
const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''
const pila = (posto: string): Types.IStackViewport => getEngine().getViewport(posto) as Types.IStackViewport
const miniature = (): HTMLCanvasElement[] => [...document.querySelectorAll<HTMLCanvasElement>('#study-list canvas.thumb')]
const quante = (strumento: string): number => annotation.state.getAllAnnotations().filter((a) => a.metadata?.toolName === strumento).length
const misure = (): number => quante('Length')
const nascosti = (): boolean => [...document.querySelectorAll('#viewports .cell.has-image')].every((c) => getComputedStyle(c).visibility === 'hidden')

/** I pixel di una tela; `null` se non c'è o è vuota (tutta trasparente o di un colore solo). */
function pixel(tela: HTMLCanvasElement | undefined): Uint8ClampedArray | null {
  if (!tela || tela.width === 0 || tela.height === 0) return null
  const { data } = (tela.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, tela.width, tela.height)
  for (let i = 4; i < data.length; i += 4) if (data[i] !== data[0] || data[i + 3] !== data[3]) return data
  return null
}
function diversi(a: Uint8ClampedArray | null, b: Uint8ClampedArray | null): number {
  if (!a || !b || a.length !== b.length) return -1
  let n = 0
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++
  return n
}

const vista = (posto: string): { serie?: string; immagine?: string; orientamento: string; finestra: string; zoom: number } => {
  const vp = pila(posto)
  const { rotazione, specchio } = statoOrientamento(posto)
  return {
    serie: state.assignments.get(posto),
    immagine: vp?.getCurrentImageId?.()?.split('/').pop(),
    orientamento: `${rotazione}${specchio ? ' specchio' : ''}`,
    finestra: JSON.stringify(vp?.getProperties?.().voiRange ?? null),
    zoom: Math.round((vp?.getZoom?.() ?? 0) * 1000)
  }
}

/**
 * Un'immagine da rileggere dal disco: via dalla memoria e dai file già aperti. Col cancello chiuso resta in attesa.
 */
function dimentica(uid: string, ids: string[]): void {
  for (const id of ids) if (cache.getImageLoadObject(id)) cache.removeImageLoadObject(id, { force: true })
  dimenticaIdDati(ids, [volumeIdFor(uid)])
  for (const id of ids) wadouri.dataSetCacheManager.unload(id.replace(/^\w+:/, ''))
}
const inAttesa = async (): Promise<number> => ((await window.api.autorunCancello('stato')) as { inAttesa: number }).inAttesa

/** Il processo grafico cade, e si aspetta che Lastra abbia finito (a rimedio spento, che sia passato il tempo). */
async function faiCadere(): Promise<boolean> {
  const { cadute } = statoRecupero()
  const caduto = await window.api.autorunCaduta()
  const fine = performance.now() + (provaRecupero.senzaRecupero ? 4000 : 25_000)
  while (performance.now() < fine) {
    const s = statoRecupero()
    if (s.cadute > cadute && s.esito !== 'in corso') break
    await sleep(50)
  }
  return caduto
}

/** I contesti WebGL ancora vivi, contati da quando si chiama. Non cambia ciò che Lastra e Cornerstone ottengono. */
function contaContesti(): { vivi: () => number; smetti: () => void } {
  const visti = new Set<WebGL2RenderingContext>()
  const vera = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...a: unknown[]) {
    const c = (vera as (...x: unknown[]) => unknown).apply(this, a)
    if (a[0] === 'webgl2' && c) visti.add(c as WebGL2RenderingContext)
    return c
  } as typeof vera
  return { vivi: () => [...visti].filter((c) => !c.isContextLost()).length, smetti: () => void (HTMLCanvasElement.prototype.getContext = vera) }
}

/** Una nuova MPR arriva in fondo, coi tre piani disegnati. A rimedio spento l'attesa è breve. */
async function mprFunziona(uid: string): Promise<boolean> {
  await enterMpr(uid)
  for (let i = 0; i < (provaRecupero.senzaRecupero ? 40 : 400) && !volumeSullaScheda(volumeIdFor(uid)); i++) await sleep(50)
  const attiva = (await attendiBarra((b) => b.startsWith('MPR attiva'), 1500)).startsWith('MPR attiva')
  const piani = [...document.querySelectorAll<HTMLCanvasElement>('#viewports .cell canvas')]
  return attiva && volumeSullaScheda(volumeIdFor(uid)) && piani.length === 3 && piani.every((c) => pixel(c) !== null)
}

/**
 * `GPU-CADUTA`: due riquadri, ognuno a metà della sua serie e uno ruotato e specchiato, una misura, e le miniature ferme a
 * metà disegno. Dopo la caduta tutto torna com'era, i gesti rispondono e una MPR nuova funziona.
 */
export async function caduta(ctx: Contesto, chiudi: Chiudi): Promise<Esito> {
  await openPath(ctx.dir)
  const uid = biggestSeries(0)
  if (ctx.dir2) await openPath(ctx.dir2)
  const altra = [...state.seriesByUID.values()].find((s) => s.seriesInstanceUID !== uid && s.imageIds.length > 5)
  if (!uid || !altra) throw new Error('servono due serie')
  setStackLayout('1x2')
  await showSeriesInViewport('vp-1', uid)
  await showSeriesInViewport('vp-2', altra.seriesInstanceUID)
  await pila('vp-1').setImageIdIndex(20)
  await pila('vp-2').setImageIdIndex(3)
  setActiveViewport('vp-1')
  ruotaAttivo('destra')
  specchiaAttivo()
  const vp = pila('vp-1')
  vp.setProperties({ voiRange: { lower: -50, upper: 150 } })
  vp.setZoom(vp.getZoom() * 1.5)
  vp.render()
  addMeasurement('Length', 'vp-1', [[80, 80], [160, 120]])
  setActiveViewport('vp-2')
  vp.render()
  for (let i = 0; i < 200 && (miniature().some((c) => c.dataset.thumbReady !== '1') || state.seriesLoad); i++) await sleep(30)
  await sleep(300)
  const visibili = miniature().filter((c) => c.dataset.thumbReady === '1').length
  const fotografa = (): Array<Uint8ClampedArray | null> => ['vp-1', 'vp-2'].map((p) => pixel(pila(p)?.getCanvas?.()))
  const prima = { viste: [vista('vp-1'), vista('vp-2')], foto: fotografa(), misure: misure(), attivo: state.activeViewportId }

  // Un angolo con due punti su tre: la caduta interrompe il gesto, e la misura a metà non deve restare.
  const { element } = pila('vp-2')
  const area = element.getBoundingClientRect()
  setPrimaryTool('angle')
  await dragFrom(element, area.left + area.width / 2 - 40, area.top + area.height / 2, 60, 0)
  const angoloAMeta = quante(AngleTool.toolName) === 1
  congelaMiniature()
  for (let i = 0; i < 100 && statoMiniature().attive < Math.min(4, visibili); i++) await sleep(20)
  const ferme = statoMiniature().attive
  let coperti = false
  const caduto = await faiCadereCol(async () => void (coperti = statoRecupero().inCorso && nascosti()))
  const testo = barra()
  const scoperti = !nascosti()
  setPrimaryTool('scroll')
  await sleep(500)
  const angoli = quante(AngleTool.toolName)
  const dopo = { viste: [vista('vp-1'), vista('vp-2')], foto: fotografa(), misure: misure(), attivo: state.activeViewportId }
  const scarti = prima.foto.map((f, i) => diversi(f, dopo.foto[i]))
  for (let i = 0; i < 100 && miniature().filter((c) => c.dataset.thumbReady === '1').length < visibili; i++) await sleep(30)
  const tornate = miniature().filter((c) => c.dataset.thumbReady === '1' && pixel(c) !== null).length
  const { attive, coda } = statoMiniature()

  const immaginePrima = pila('vp-1').getCurrentImageId()
  const scorre = await rotella(pila('vp-1').element)
  await sleep(300)
  const cambiata = pila('vp-1').getCurrentImageId() !== immaginePrima && diversi(dopo.foto[0], fotografa()[0]) !== 0
  const nuovaMpr = await mprFunziona(uid)
  await closeAll()
  const tenute = fotoTenute()
  return chiudi(
    [
      ['il processo grafico è caduto', caduto && prima.foto.every((f) => f !== null), 'pre'],
      ['quattro miniature ferme a metà', visibili >= 4 && ferme === 4, 'pre'],
      ['un angolo a metà', angoloAMeta, 'pre'],
      ['a scheda caduta i riquadri sono coperti, poi no', coperti && scoperti],
      ["l'angolo a metà non resta", angoli === 0],
      ['stesse serie, immagini, orientamento, finestra e zoom', JSON.stringify(prima.viste) === JSON.stringify(dopo.viste)],
      ['i due riquadri mostrano gli stessi pixel', scarti.every((s) => s === 0)],
      ['stesso riquadro attivo, misura al suo posto', dopo.attivo === prima.attivo && dopo.misure === prima.misure && prima.misure === 1],
      ['la barra lo dice', testo === RIAVVIATA],
      ['le miniature tornano tutte, senza posti occupati', tornate === visibili && attive === 0 && coda === 0],
      ['la rotella scorre e il riquadro cambia', scorre && cambiata],
      ["una nuova MPR arriva in fondo", nuovaMpr],
      ['«Chiudi» non lascia foto dei riquadri', tenute === 0]
    ],
    { prima: prima.viste, dopo: dopo.viste, scarti, testo, visibili, ferme, tornate, attive, coda }
  )
}

/**
 * `GPU-CADUTA-MPR`: la caduta arriva a volume in lettura, e poi a volume completo. Si torna alle pile, sull'immagine e con
 * l'orientamento che c'erano prima di entrare; l'MPR non si riapre da sola, e chiesta di nuovo funziona.
 */
export async function cadutaMpr(ctx: Contesto, chiudi: Chiudi): Promise<Esito> {
  await openPath(ctx.dir)
  const uid = biggestSeries(0)
  const serie = uid ? getSeries(uid) : undefined
  if (!uid || !serie) throw new Error('nessuna serie in testdata/')
  await showSeriesInViewport('vp-1', uid)
  for (let i = 0; i < 200 && (state.seriesLoad || i < 5); i++) await sleep(30)
  const preparata = async (): Promise<ReturnType<typeof vista>> => {
    if (state.layout !== '1x1') setStackLayout('1x1')
    await showSeriesInViewport('vp-1', uid)
    await pila('vp-1').setImageIdIndex(33)
    ruotaAttivo('sinistra')
    await sleep(200)
    return vista('vp-1')
  }
  const alLorPosto = async (): Promise<{ vista: ReturnType<typeof vista>; pile: boolean; testo: string }> => {
    const testo = barra()
    await sleep(1500)
    return { vista: vista('vp-1'), pile: state.layout === '1x1' && !tentativoInCorso() && pixel(pila('vp-1')?.getCanvas?.()) !== null, testo }
  }

  // Volume in lettura: una parte delle immagini resta ferma al cancello.
  const prima1 = await preparata()
  const ids = immaginiMpr(serie)
  const tenuta = pila('vp-1').getCurrentImageId()
  const tolte = ids.filter((id) => id !== tenuta)
  dimentica(uid, tolte)
  await window.api.autorunCancello('on')
  const ingresso = enterMpr(uid)
  const passati = new Set<string>()
  for (let i = 0; i < 600 && passati.size < 30; i++) {
    const { trattenute } = (await window.api.autorunCancello('stato')) as { trattenute: Array<{ percorso: string }> }
    for (const r of trattenute) {
      await window.api.autorunCancello(`rilascia:${r.percorso}`)
      passati.add(r.percorso)
    }
    await sleep(15)
  }
  await ingresso
  const aMeta = state.layout === 'mpr' && tentativoInCorso()
  const caduto1 = await faiCadereCol(() => window.api.autorunCancello('rilascia'))
  const dopo1 = await alLorPosto()

  // Volume completo.
  const prima2 = await preparata()
  await enterMpr(uid)
  await waitVolumeLoaded(volumeIdFor(uid), 60_000)
  for (let i = 0; i < 200 && !volumeSullaScheda(volumeIdFor(uid)); i++) await sleep(50)
  const completo = volumeSullaScheda(volumeIdFor(uid))
  azzeraPerLaSeconda()
  const caduto2 = await faiCadere()
  const dopo2 = await alLorPosto()
  const nuovaMpr = await mprFunziona(uid)
  const uguali = (a: ReturnType<typeof vista>, b: ReturnType<typeof vista>): boolean => JSON.stringify(a) === JSON.stringify(b)
  return chiudi(
    [
      ['caduta a volume in lettura', caduto1 && aMeta, 'pre'],
      ['caduta a volume completo', caduto2 && completo, 'pre'],
      ['in lettura: tornano le pile, e non si rientra da soli', dopo1.pile],
      ["in lettura: l'immagine e l'orientamento di prima", uguali(prima1, dopo1.vista)],
      ['completo: tornano le pile, e non si rientra da soli', dopo2.pile],
      ["completo: l'immagine e l'orientamento di prima", uguali(prima2, dopo2.vista)],
      ["la barra dice che l'MPR è chiusa", dopo1.testo === `${RIAVVIATA}, MPR chiusa` && dopo2.testo === `${RIAVVIATA}, MPR chiusa`],
      ['una nuova MPR arriva in fondo', nuovaMpr]
    ],
    { prima1, dopo1, prima2, dopo2 }
  )
}

/** Le due cadute di `GPU-CADUTA-MPR` si provano ognuna come la prima. */
function azzeraPerLaSeconda(): void {
  provaRecupero.contoDaZero()
}

/**
 * `GPU-CADUTA-INTRECCI`: ciò che può succedere mentre Lastra si riprende. Uno studio chiuso non ricompare e l'altro torna
 * sulla sua immagine; una seconda caduta, a motori appena rifatti, non fa perdere l'immagine; dopo «Chiudi» niente ricompare.
 */
export async function cadutaIntrecci(ctx: Contesto, chiudi: Chiudi): Promise<Esito> {
  if (!ctx.dir2) throw new Error('serve la seconda cartella')
  await openPath(ctx.dir)
  const uid = biggestSeries(0)
  await openPath(ctx.dir2)
  const altro = state.studies.find((s) => !s.series.some((x) => x.seriesInstanceUID === uid))
  const altra = altro?.series.find((s) => s.imageIds.length > 5)
  if (!uid || !altro || !altra) throw new Error('servono due studi')
  setStackLayout('1x2')
  await showSeriesInViewport('vp-1', uid)
  await showSeriesInViewport('vp-2', altra.seriesInstanceUID)
  await pila('vp-1').setImageIdIndex(12)
  await pila('vp-2').setImageIdIndex(4)
  await sleep(300)
  const prima = vista('vp-1')

  await faiCadereCol(() => closeStudy(altro))
  await sleep(1000)
  const chiuso = { vista: vista('vp-1'), assegnata: [...state.assignments.values()].includes(altra.seriesInstanceUID), nera: pixel(pila('vp-1')?.getCanvas?.()) === null, inCorso: statoRecupero().inCorso }

  // L'immagine chiesta e mai arrivata non è quella che si vedeva; e quella che non si legge più non passa per tornata.
  const idx = pila('vp-1').getCurrentImageIdIndex()
  const chiesta = pila('vp-1').getImageIds()[idx + 9]
  dimentica(uid, [chiesta])
  await window.api.autorunCancello('on')
  void pila('vp-1').setImageIdIndex(idx + 9).catch(() => undefined)
  for (let i = 0; i < 100 && (await inAttesa()) === 0; i++) await sleep(20)
  const ferma = (await inAttesa()) > 0 && pila('vp-1').getCurrentImageId() === chiesta
  provaRecupero.contoDaZero()
  await faiCadereCol(() => window.api.autorunCancello('rilascia'))
  await sleep(500)
  const nonLetta = { ferma, vista: vista('vp-1') }

  const mostrata = pila('vp-1').getCurrentImageId()
  provaRecupero.contoDaZero()
  await faiCadereCol(async () => {
    dimentica(uid, [mostrata])
    await window.api.autorunCancello('on')
    for (let i = 0; i < 300 && (await inAttesa()) === 0; i++) await sleep(20)
    await window.api.autorunCancello('rifiuta')
  })
  for (let i = 0; i < 100 && statoRecupero().esito === 'in corso'; i++) await sleep(50)
  const illeggibile = { esito: statoRecupero().esito, testo: barra() }
  await showSeriesInViewport('vp-1', uid)
  await pila('vp-1').setImageIdIndex(12)
  await sleep(300)
  const daCapo = vista('vp-1')

  // La seconda appena i motori sono nuovi, prima che la pila sia tornata.
  provaRecupero.contoDaZero()
  await window.api.autorunCaduta()
  for (let i = 0; i < 100 && !statoRecupero().inCorso; i++) await sleep(20)
  for (let i = 0; i < 2000 && statoRecupero().inCorso; i++) await sleep(2)
  await faiCadere()
  await sleep(500)
  const doppia = { vista: vista('vp-1'), testo: barra(), nera: pixel(pila('vp-1')?.getCanvas?.()) === null, ...statoRecupero() }

  provaRecupero.contoDaZero()
  await faiCadereCol(() => closeAll())
  await sleep(1000)
  const vuota = { studi: state.studies.length, assegnate: state.assignments.size, foto: fotoTenute(), testo: barra(), inCorso: statoRecupero().inCorso }
  await openPath(ctx.dir)
  await showSeriesInViewport('vp-1', uid)
  await sleep(500)
  const riaperta = pixel(pila('vp-1')?.getCanvas?.()) !== null
  return chiudi(
    [
      ['due cadute di fila', doppia.cadute === 2, 'pre'],
      ['studio chiuso: non ricompare', !chiuso.assegnata && !state.studies.includes(altro) && !chiuso.inCorso],
      ["studio chiuso: l'altro torna sulla sua immagine", JSON.stringify(chiuso.vista) === JSON.stringify(prima) && !chiuso.nera],
      ['un\'immagine chiesta e ferma', nonLetta.ferma, 'pre'],
      ["chiesta e non arrivata: torna quella che si vedeva", JSON.stringify(nonLetta.vista) === JSON.stringify(prima)],
      ["un'immagine che non si legge più: lo si dice", illeggibile.esito === 'ripreso-in-parte' && illeggibile.testo === IN_PARTE],
      ["riaperta dall'elenco torna come prima", JSON.stringify(daCapo) === JSON.stringify(prima)],
      ["seconda caduta a recupero cominciato: l'immagine è quella", JSON.stringify(doppia.vista) === JSON.stringify(prima) && !doppia.nera && doppia.esito === 'ripreso'],
      ['«Chiudi»: niente ricompare', vuota.studi === 0 && vuota.assegnate === 0 && vuota.foto === 0 && !vuota.inCorso],
      ["«Chiudi»: la barra non parla d'immagini ripristinate", !vuota.testo.startsWith(RIAVVIATA)],
      ['poi una cartella si riapre e si vede', riaperta]
    ],
    { prima, chiuso, nonLetta, illeggibile, daCapo, doppia, vuota }
  )
}

/** Come `faiCadere`, con qualcosa da fare appena la scheda è caduta. */
async function faiCadereCol(subito: () => Promise<unknown>): Promise<boolean> {
  const cade = faiCadere()
  await sleep(200)
  await subito()
  return cade
}

/**
 * `GPU-CADUTA-RIPETUTA`: tre cadute di fila. La prima si riprende e lo dice, la seconda si riprende e consiglia di
 * riavviare, alla terza ci si ferma e l'avviso resta. I contesti vivi non crescono. Poi un contesto negato: ci si arrende
 * con l'avviso, senza girare a vuoto.
 */
export async function cadutaRipetuta(ctx: Contesto, chiudi: Chiudi): Promise<Esito> {
  const conto = contaContesti()
  try {
    provaRecupero.contoDaZero()
    await provaRecupero.rifaiMotori()
    await openPath(ctx.dir)
    const uid = biggestSeries(0)
    if (!uid) throw new Error('nessuna serie in testdata/')
    await showSeriesInViewport('vp-1', uid)
    await mprFunziona(uid)
    setStackLayout('1x1')
    for (let i = 0; i < 100 && miniature().some((c) => c.dataset.thumbReady !== '1'); i++) await sleep(30)
    await sleep(500)
    const giri: Array<{ testo: string; vivi: number; pila: boolean }> = []
    const partenza = conto.vivi()
    for (let k = 0; k < 2; k++) {
      await faiCadere()
      const testo = barra()
      // I contesti di prima tornano dopo, uno alla volta: si dà loro il tempo di farlo.
      await sleep(3000)
      giri.push({ testo, vivi: conto.vivi(), pila: pixel(pila('vp-1')?.getCanvas?.()) !== null })
    }
    await faiCadere()
    const terza = barra()
    setStatus('prova informativa')
    await sleep(4000)
    const { cadute, esito, inCorso } = statoRecupero()
    const ferma = { cadute, esito, inCorso, testo: barra(), fisso: avvisoFissoAttuale() !== null }
    await enterMpr(uid)
    const niente = state.layout === '1x1'

    provaRecupero.contoDaZero()
    await provaRecupero.rifaiMotori()
    const ripartita = pixel(pila('vp-1')?.getCanvas?.()) !== null || state.assignments.size > 0
    provaRecupero.contestoNegato = true
    provaRecupero.rinunciaMs = 1500
    await faiCadere()
    const negato = { testo: barra(), esito: statoRecupero().esito }

    // La scheda risponde alla prova ma nega i primi due montaggi dei riquadri.
    provaRecupero.contoDaZero()
    await provaRecupero.rifaiMotori()
    await sleep(500)
    provaRecupero.montaggiDaFallire = 2
    await faiCadere()
    const rimontata = { testo: barra(), esito: statoRecupero().esito, rimasti: provaRecupero.montaggiDaFallire, pila: pixel(pila('vp-1')?.getCanvas?.()) !== null }
    return chiudi(
      [
        ['tre cadute contate', cadute === 3 && partenza > 0 && ripartita, 'pre'],
        ['la prima: ripresa, e lo dice', giri[0].pila && giri[0].testo === RIAVVIATA],
        ['la seconda: ripresa, e consiglia di riavviare', giri[1].pila && giri[1].testo === 'La scheda video si è riavviata di nuovo: conviene chiudere e riaprire Lastra'],
        ["la terza: ci si ferma, e l'avviso resta", ferma.esito === 'fermo' && ferma.fisso && terza === ferma.testo && terza === 'La scheda video continua a riavviarsi: chiudi e riapri Lastra' && niente],
        ['i contesti vivi non crescono', giri.every((g) => g.vivi <= partenza)],
        ['contesto negato: ci si arrende e lo si dice', negato.esito === 'contesto-negato' && negato.testo === 'La scheda video non risponde: chiudi e riapri Lastra'],
        ['montaggi falliti: si riprova, e le immagini tornano', rimontata.rimasti === 0 && rimontata.esito === 'ripreso' && rimontata.pila && rimontata.testo === RIAVVIATA]
      ],
      { partenza, giri, terza, ferma, negato, rimontata }
    )
  } finally {
    conto.smetti()
  }
}
