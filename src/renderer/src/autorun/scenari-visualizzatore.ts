// Passi nuovi della 1.3.16 sul visualizzatore che non nascono dentro uno scenario esistente: in coda a
// tutta la suite, perché le righe d'esito di prima restino le stesse e nello stesso ordine; partono e
// finiscono ad app vuota. `solo=visualizzatore` li esegue da soli.
import { cache, Enums, eventTarget, type Types } from '@cornerstonejs/core'
import { closeAll, openPath } from '../app'
import { immaginiMpr } from '../dicom/organize'
import { showSeriesInViewport } from '../viewer/display'
import { enterMpr, exitMpr, provaMpr, volumeIdFor } from '../viewer/mpr'
import { getEngine } from '../viewer/engine'
import { setStackLayout } from '../viewer/layout'
import { getSeries, state } from '../viewer/state'
import { dimenticaIdDati } from '../viewer/sessione-dati'
import { wadouri } from '@cornerstonejs/dicom-image-loader'
import { guardiaEcoPerProva, toggleSync } from '../viewer/sync'
import type { Contesto } from './contesto'
import { biggestSeries, dragVertical, esito, sleep } from './util'

interface PilaMinima {
  element: HTMLDivElement
  getImageIds(): string[]
  getCurrentImageIdIndex(): number
}
const riquadro_ = (id: string): PilaMinima | undefined => getEngine().getViewport(id) as unknown as PilaMinima | undefined

/** Tre scatti di rotella al centro dell'elemento, in un verso. */
async function treScatti(el: HTMLElement, deltaY: number): Promise<void> {
  const r = el.getBoundingClientRect()
  const [x, y] = [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]
  for (let i = 0; i < 3; i++) {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true }))
    await sleep(150)
  }
}

/**
 * `ROTELLA-VUOTO`: in 1×2 con il secondo riquadro vuoto, rotella e trascinamento dello scorrimento
 * su quel riquadro non sollevano `Scroll::Stack Viewport has no images`. Gli errori si contano dagli
 * eventi `error` della finestra, dove finiscono le eccezioni degli ascoltatori di Cornerstone; quelli del
 * passo si fermano lì (`preventDefault`), così la riga del rosso dice quanti sono. Controllo positivo: la
 * rotella sul primo riquadro scorre ancora.
 */
async function passoRotellaVuoto(ctx: Contesto): Promise<void> {
  const errori: string[] = []
  const conta = (e: ErrorEvent): void => {
    if (!String(e.message).includes('has no images')) return
    errori.push(e.message)
    e.preventDefault()
  }
  try {
    await closeAll()
    await sleep(300)
    await openPath(ctx.dir)
    const uid = biggestSeries(0)
    if (!uid) {
      console.log('ROTELLA-VUOTO: nessuna serie in testdata/ (FALLITO)')
      return
    }
    await showSeriesInViewport('vp-1', uid)
    setStackLayout('1x2')
    await sleep(500)
    const vuoto = riquadro_('vp-2')
    const pieno = riquadro_('vp-1')
    const vuotoDavvero = !!vuoto && vuoto.getImageIds().length === 0 && !state.assignments.get('vp-2')
    window.addEventListener('error', conta)
    if (vuoto) {
      await treScatti(vuoto.element, 100)
      await treScatti(vuoto.element, -100)
      // Oltre l'altezza di un'immagine (`_getPixelPerImage`: un ottavo del riquadro a pila vuota).
      await dragVertical(vuoto.element, Math.round(vuoto.element.getBoundingClientRect().height / 2))
    }
    await sleep(300)
    window.removeEventListener('error', conta)
    // Nei due versi, come `rotella` della chiusura dati: dall'immagine 0 uno dei due non muove.
    const prima = pieno?.getCurrentImageIdIndex() ?? -1
    let scorre = false
    for (const verso of [100, -100]) {
      if (!pieno || scorre) break
      await treScatti(pieno.element, verso)
      scorre = pieno.getCurrentImageIdIndex() !== prima
    }
    console.log(
      `ROTELLA-VUOTO: 1×2 col secondo riquadro vuoto ${vuotoDavvero ? 'sì' : 'NO'}, rotella e trascinamento lì: ` +
        `errori «has no images» ${errori.length}, rotella sul primo che scorre ${scorre ? 'sì' : 'NO'} ` +
        `(${esito(vuotoDavvero && errori.length === 0 && scorre)})`
    )
  } finally {
    window.removeEventListener('error', conta)
    await closeAll()
    await sleep(300)
  }
}

const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''

/**
 * `MPR-TETTO`: un volume che non sta nella memoria delle immagini non entra in MPR, e Lastra
 * dice perché **prima** di smontare i riquadri. La serie si legge con un primo ingresso, poi il tetto
 * scende a metà del volume e il volume si scioglie, come se non fosse mai stato costruito.
 * `MPR-TETTO-RIFIUTO` e `MPR-TETTO-RETE`: i due modi in cui un volume oltre il tetto perde immagini (CS-AGGANCIO 63).
 * `MPR-TETTO-RETE`: con la stima spenta (`provaMpr.senzaStima`) e la cache svuotata, l'ingresso avviene e
 * Cornerstone sfratta in silenzio le immagini del volume oltre il tetto (CS-AGGANCIO 63): la barra lo deve dire.
 * La riga `misura` conta gli eventi `CACHE_SIZE_EXCEEDED` (attesi zero) e le immagini rimaste.
 */
async function passoMprTetto(ctx: Contesto): Promise<void> {
  const tetto = cache.getMaxCacheSize()
  try {
    await closeAll()
    await sleep(300)
    await openPath(ctx.dir)
    const uid = biggestSeries(0)
    const serie = uid ? getSeries(uid) : undefined
    if (!uid || !serie) {
      console.log('MPR-TETTO: nessuna serie in testdata/ (FALLITO)')
      return
    }
    await showSeriesInViewport('vp-1', uid)
    await enterMpr(uid)
    await sleep(1500)
    const immagini = immaginiMpr(getSeries(uid) ?? serie)
    const byteVolume = immagini.reduce((n, id) => n + (cache.getImage(id)?.sizeInBytes ?? 0), 0)
    const lette = immagini.every((id) => cache.getImage(id) !== undefined)
    exitMpr()
    await sleep(500)
    if (cache.getVolumeLoadObject(volumeIdFor(uid))) cache.removeVolumeLoadObject(volumeIdFor(uid))
    cache.setMaxCacheSize(Math.round(byteVolume / 2))
    await enterMpr(uid)
    await sleep(500)
    const rifiutato = state.layout !== 'mpr' && state.mprSeriesUID !== uid
    const riquadro = riquadro_('vp-1')
    const intatto = state.layout === '1x1' && state.assignments.get('vp-1') === uid && (riquadro?.getImageIds().length ?? 0) > 0
    const motivo = barra().includes('troppo grande')
    console.log(
      `MPR-TETTO: volume letto per intero ${lette ? 'sì' : 'NO'}, memoria a metà del volume: ingresso rifiutato ${rifiutato ? 'sì' : 'NO'}, ` +
        `riquadro di prima intatto ${intatto ? 'sì' : 'NO'}, col motivo ${motivo ? 'sì' : 'NO'} ` +
        `(${esito(byteVolume > 0 && lette && rifiutato && intatto && motivo)})`
    )

    // `MPR-TETTO-RIFIUTO`: le immagini rimaste in memoria dal primo ingresso si legano al volume che nasce, la memoria
    // è piena di immagini legate e Cornerstone rifiuta le altre con `CACHE_SIZE_EXCEEDED`.
    if (state.layout === 'mpr') exitMpr()
    await sleep(500)
    if (cache.getVolumeLoadObject(volumeIdFor(uid))) cache.removeVolumeLoadObject(volumeIdFor(uid))
    // La prima metà resta e riempie il tetto, la seconda va riletta e non trova posto.
    for (const id of immagini.slice(Math.floor(immagini.length / 2))) if (cache.getImageLoadObject(id)) cache.removeImageLoadObject(id)
    provaMpr.senzaStima = true
    let rifiuti = 0
    const contaRifiuti = (): void => {
      rifiuti++
    }
    eventTarget.addEventListener(Enums.Events.CACHE_SIZE_EXCEEDED, contaRifiuti)
    await enterMpr(uid)
    await sleep(2500)
    eventTarget.removeEventListener(Enums.Events.CACHE_SIZE_EXCEEDED, contaRifiuti)
    const entratoR = state.layout === 'mpr' && state.mprSeriesUID === uid
    const avvisoR = barra().includes('Memoria delle immagini piena')
    console.log(`misura MPR-TETTO-RIFIUTO: ${JSON.stringify({ rifiuti, inCache: immagini.filter((id) => cache.getImage(id) !== undefined).length, barra: barra() })}`)
    console.log(
      `MPR-TETTO-RIFIUTO: stima spenta, immagini già lette legate al volume, ingresso ${entratoR ? 'sì' : 'NO'}, ` +
        `immagini rifiutate dalla memoria dette in barra ${avvisoR ? 'sì' : 'NO'} (${esito(entratoR && rifiuti > 0 && avvisoR)})`
    )

    // `MPR-TETTO-RETE`: memoria svuotata, le immagini si leggono dopo la nascita del volume e non si legano.
    if (state.layout === 'mpr') exitMpr()
    await sleep(500)
    if (cache.getVolumeLoadObject(volumeIdFor(uid))) cache.removeVolumeLoadObject(volumeIdFor(uid))
    cache.purgeCache()
    let eventi = 0
    const contaEventi = (): void => {
      eventi++
    }
    eventTarget.addEventListener(Enums.Events.CACHE_SIZE_EXCEEDED, contaEventi)
    await enterMpr(uid)
    await sleep(2500)
    eventTarget.removeEventListener(Enums.Events.CACHE_SIZE_EXCEEDED, contaEventi)
    const ids = immaginiMpr(getSeries(uid) ?? serie)
    const inCache = ids.filter((id) => cache.getImage(id) !== undefined).length
    console.log(`misura MPR-TETTO-RETE: ${JSON.stringify({ eventiDiRifiuto: eventi, immagini: ids.length, inCache, barra: barra() })}`)
    const entrato = state.layout === 'mpr' && state.mprSeriesUID === uid
    const avviso = barra().includes('Memoria delle immagini piena')
    console.log(
      `MPR-TETTO-RETE: stima spenta, ingresso ${entrato ? 'sì' : 'NO'}, immagini scartate dalla memoria dette in barra ${avviso ? 'sì' : 'NO'} ` +
        `(${esito(entrato && avviso)})`
    )

    // `MPR-TETTO-RIENTRO`: volume letto per intero a memoria larga, uscita dall'MPR, metà delle
    // sue immagini (non legate: lette dopo la nascita del volume) tolte dalla memoria come le toglierebbe lo
    // scorrimento di altre serie. Al rientro il volume in cache dice «caricato» e `load()` non rilegge nulla:
    // le immagini devono tornare tutte in memoria.
    if (state.layout === 'mpr') exitMpr()
    await sleep(500)
    provaMpr.senzaStima = false
    cache.setMaxCacheSize(tetto)
    if (cache.getVolumeLoadObject(volumeIdFor(uid))) cache.removeVolumeLoadObject(volumeIdFor(uid))
    cache.purgeCache()
    await enterMpr(uid)
    const idsRientro = immaginiMpr(getSeries(uid) ?? serie)
    const tutteIn = (): boolean => idsRientro.every((id) => cache.isLoaded(id))
    for (let i = 0; i < 50 && !tutteIn(); i++) await sleep(200)
    const lettoPrima = tutteIn()
    exitMpr()
    await sleep(500)
    const tolte = idsRientro.slice(Math.floor(idsRientro.length / 2)).filter((id) => cache.getImageLoadObject(id) !== undefined)
    for (const id of tolte) cache.removeImageLoadObject(id)
    const mancantiPrima = idsRientro.filter((id) => !cache.isLoaded(id)).length
    await enterMpr(uid)
    for (let i = 0; i < 50 && !tutteIn(); i++) await sleep(200)
    const mancantiDopo = idsRientro.filter((id) => !cache.isLoaded(id)).length
    const rientrato = state.layout === 'mpr' && state.mprSeriesUID === uid
    console.log(`misura MPR-TETTO-RIENTRO: ${JSON.stringify({ immagini: idsRientro.length, tolte: tolte.length, mancantiPrima, mancantiDopo })}`)
    console.log(
      `MPR-TETTO-RIENTRO: volume letto, uscita, metà delle immagini tolte dalla memoria, rientro ${rientrato ? 'sì' : 'NO'}, ` +
        `immagini del volume di nuovo tutte in memoria ${mancantiDopo === 0 ? 'sì' : 'NO'} ` +
        `(${esito(lettoPrima && mancantiPrima > 0 && rientrato && mancantiDopo === 0)})`
    )

    // `MPR-TETTO-PARZIALE`: uscita dall'MPR a lettura del volume in corso. Cornerstone segna il
    // volume `cancelled` e non lo azzera mai: riusato, `successCallback` esce a ogni fetta e il volume non si
    // completa. Le letture si fermano al cancello di `dicomfs://`, così la lettura è in corso per costruzione e non per
    // tempo; il primo ingresso si aspetta prima del secondo. Al rientro il volume deve arrivare a «caricato».
    exitMpr()
    await sleep(500)
    // Anche i dataset del loader (`CacheData` e la cache propria di `wadouri`): da lì le immagini si ridecodificano
    // senza passare da `dicomfs://`, e il cancello non vedrebbe niente.
    dimenticaIdDati(idsRientro, [volumeIdFor(uid)])
    wadouri.dataSetCacheManager.purge()
    type VolumeStato = { loadStatus?: { loaded?: boolean; loading?: boolean; cancelled?: boolean } }
    const statoVolume = (): VolumeStato['loadStatus'] => (cache.getVolume(volumeIdFor(uid)) as unknown as VolumeStato | undefined)?.loadStatus
    const ferme = async (): Promise<string[]> =>
      ((await window.api.autorunCancello('stato')) as { trattenute: Array<{ percorso: string }> }).trattenute.map((r) => r.percorso)
    await window.api.autorunCancello('on')
    const primo = enterMpr(uid)
    // `createAndCacheVolume` legge da sé qualche immagine prima che il volume nasca: quelle passano una per una, col
    // cancello acceso, finché il volume non è nato e le sue letture non sono ferme.
    let aMeta = false
    for (let i = 0; i < 200 && !aMeta; i++) {
      await sleep(50)
      const percorsi = await ferme()
      aMeta = statoVolume()?.loading === true && percorsi.length > 0
      if (!aMeta && !statoVolume()) for (const p of percorsi) await window.api.autorunCancello(`rilascia:${p}`)
    }
    exitMpr()
    await window.api.autorunCancello('rilascia')
    const primoFinito = await Promise.race([primo.then(() => true, () => true), sleep(5000).then(() => false)])
    await sleep(300)
    const annullato = statoVolume()?.cancelled === true
    await enterMpr(uid)
    for (let i = 0; i < 50 && !(statoVolume()?.loaded === true && tutteIn()); i++) await sleep(200)
    const completo = statoVolume()?.loaded === true && tutteIn()
    console.log(`misura MPR-TETTO-PARZIALE: ${JSON.stringify({ aMeta, primoFinito, annullato, stato: statoVolume(), inMemoria: idsRientro.filter((id) => cache.isLoaded(id)).length })}`)
    console.log(
      `MPR-TETTO-PARZIALE: uscita a lettura del volume ferma ${aMeta && primoFinito ? 'sì' : 'NO'}, rientro con il volume caricato per intero ` +
        `${completo ? 'sì' : 'NO'} (${esito(aMeta && primoFinito && completo)})`
    )
  } finally {
    await window.api.autorunCancello('rilascia')
    provaMpr.senzaStima = false
    cache.setMaxCacheSize(tetto)
    await closeAll()
    await sleep(300)
  }
}

/** Aspetta che i riquadri smettano di emettere `STACK_NEW_IMAGE` per `ms` (come `quiete` dello scenario dell'allineamento). */
function quiete(ids: string[], ms = 400, massimo = 8000): Promise<void> {
  const elementi = ids.map((id) => riquadro_(id)?.element).filter((el): el is HTMLDivElement => !!el)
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

/**
 * `ALLINEAMENTO-ECO-TERZO`: un'eco attesa su un riquadro ancorato sopravvive al
 * cambio di un riquadro **non** ancorato. In 2×2 la TC da 80 slice in vp-1 e quella a strato spesso in
 * vp-2 sono ancorate a 40 e 5; la guardia aspetta l'eco di vp-2 a 6 (come dopo uno scorrimento di vp-1);
 * una serie entra nel terzo riquadro, vuoto all'ancoraggio, e i synchronizer si rifanno; poi vp-2 arriva
 * a 6. È l'eco: vp-1 resta a 40. Se la ricostruzione l'ha dimenticata, vp-1 segue a 44.
 */
async function passoEcoTerzo(ctx: Contesto): Promise<void> {
  try {
    await closeAll()
    await sleep(300)
    if (!ctx.dir2) {
      console.log('ALLINEAMENTO-ECO-TERZO: serve testdata2/ come seconda cartella (FALLITO)')
      return
    }
    await openPath(ctx.dir)
    await openPath(ctx.dir2)
    const tutte = [...state.seriesByUID.values()]
    const tc80 = tutte.find((s) => s.modality === 'CT' && s.imageIds.length === 80)
    const spessa = tutte.find((s) => s.seriesDescription.includes('strato spesso'))
    const terza = tutte.find((s) => s.modality === 'CR')
    if (!tc80 || !spessa || !terza) {
      console.log('ALLINEAMENTO-ECO-TERZO: mancano le serie di testdata/ e testdata2/ (FALLITO)')
      return
    }
    setStackLayout('2x2')
    await sleep(500)
    await showSeriesInViewport('vp-1', tc80.seriesInstanceUID)
    const t0 = performance.now()
    while (tc80.geometry !== 'full' && performance.now() - t0 < 30000) await sleep(100)
    await showSeriesInViewport('vp-2', spessa.seriesInstanceUID)
    const vp1 = riquadro_('vp-1') as unknown as Types.IStackViewport
    const vp2 = riquadro_('vp-2') as unknown as Types.IStackViewport
    await vp1.setImageIdIndex(40)
    await vp2.setImageIdIndex(5)
    await quiete(['vp-1', 'vp-2'])
    document.getElementById('btn-align')?.click()
    await sleep(120)
    const ancorati = state.allineamento !== null && state.allineamento.size === 2 && !state.assignments.get('vp-3')
    guardiaEcoPerProva.imposta('vp-2', 6, vp2.getImageIds()[6])
    await showSeriesInViewport('vp-3', terza.seriesInstanceUID)
    await sleep(200)
    const sopravvissuto = state.allineamento !== null
    await vp2.setImageIdIndex(6)
    await quiete(['vp-1', 'vp-2'])
    const a = vp1.getCurrentImageIdIndex()
    console.log(`numeri ALLINEAMENTO-ECO-TERZO: vp-1 ${a} (40 se l'eco è riconosciuta, 44 se dimenticata)`)
    console.log(
      `ALLINEAMENTO-ECO-TERZO: due riquadri ancorati e il terzo vuoto ${ancorati ? 'sì' : 'NO'}, serie nel terzo con l'allineamento ` +
        `che resta ${sopravvissuto ? 'sì' : 'NO'}, l'eco attesa su vp-2 è ancora riconosciuta ${a === 40 ? 'sì' : 'NO'} ` +
        `(${esito(ancorati && sopravvissuto && a === 40)})`
    )
  } finally {
    await closeAll()
    await sleep(300)
  }
}

/**
 * `ALLINEAMENTO-ECO-SPENTO`: l'impalcatura di `-ECO-TERZO`, ma con «Sincronizza» spento.
 * `toggleSync` rifà i synchronizer ad allineamento ancora acceso, quindi conserva le echi, e l'allineamento cade
 * subito dopo senza un'altra ricostruzione. Riallineati i riquadri entro la scadenza dell'eco, lo scorrimento vero di
 * vp-2 a 6 non è un'eco: vp-1 deve seguire a 44. Se l'eco vecchia è rimasta, la consuma e vp-1 resta a 40.
 */
async function passoEcoSpento(ctx: Contesto): Promise<void> {
  try {
    await closeAll()
    await sleep(300)
    if (!ctx.dir2) {
      console.log('ALLINEAMENTO-ECO-SPENTO: serve testdata2/ come seconda cartella (FALLITO)')
      return
    }
    await openPath(ctx.dir)
    await openPath(ctx.dir2)
    const tutte = [...state.seriesByUID.values()]
    const tc80 = tutte.find((s) => s.modality === 'CT' && s.imageIds.length === 80)
    const spessa = tutte.find((s) => s.seriesDescription.includes('strato spesso'))
    if (!tc80 || !spessa) {
      console.log('ALLINEAMENTO-ECO-SPENTO: mancano le serie di testdata/ e testdata2/ (FALLITO)')
      return
    }
    setStackLayout('1x2')
    await sleep(500)
    await showSeriesInViewport('vp-1', tc80.seriesInstanceUID)
    const t0 = performance.now()
    while (tc80.geometry !== 'full' && performance.now() - t0 < 30000) await sleep(100)
    await showSeriesInViewport('vp-2', spessa.seriesInstanceUID)
    const vp1 = riquadro_('vp-1') as unknown as Types.IStackViewport
    const vp2 = riquadro_('vp-2') as unknown as Types.IStackViewport
    await vp1.setImageIdIndex(40)
    await vp2.setImageIdIndex(5)
    await quiete(['vp-1', 'vp-2'])
    document.getElementById('btn-align')?.click()
    await sleep(120)
    const ancorati = state.allineamento !== null && state.allineamento.size === 2
    guardiaEcoPerProva.imposta('vp-2', 6, vp2.getImageIds()[6])
    if (state.syncEnabled) toggleSync()
    await sleep(120)
    const caduto = state.allineamento === null && !state.syncEnabled
    document.getElementById('btn-align')?.click()
    await sleep(120)
    const riancorati = state.allineamento !== null && state.allineamento.size === 2 && state.syncEnabled
    await vp2.setImageIdIndex(6)
    await quiete(['vp-1', 'vp-2'])
    const a = vp1.getCurrentImageIdIndex()
    console.log(`numeri ALLINEAMENTO-ECO-SPENTO: vp-1 ${a} (44 se l'eco vecchia è stata dimenticata, 40 se l'ha consumata)`)
    console.log(
      `ALLINEAMENTO-ECO-SPENTO: due riquadri ancorati ${ancorati ? 'sì' : 'NO'}, «Sincronizza» spento e allineamento caduto ` +
        `${caduto ? 'sì' : 'NO'}, riancorati ${riancorati ? 'sì' : 'NO'}, lo scorrimento di vp-2 muove vp-1 ${a === 44 ? 'sì' : 'NO'} ` +
        `(${esito(ancorati && caduto && riancorati && a === 44)})`
    )
  } finally {
    if (state.allineamento) document.getElementById('btn-align')?.click()
    await closeAll()
    await sleep(300)
  }
}

export async function scenarioVisualizzatore(ctx: Contesto): Promise<void> {
  await passoRotellaVuoto(ctx)
  await passoMprTetto(ctx)
  await passoEcoTerzo(ctx)
  await passoEcoSpento(ctx)
}
