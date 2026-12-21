// Scenari di apertura e chiusura dell'autorun: prima apertura con
// DICOMDIR, miniature e doppio clic, chiusura, multi-studio, revoca mirata, "Apri CD" (ad app vuota
// e con studi aperti), apertura da percorso, disco cambiato. Nessuno stato proprio, nessun effetto
// all'importazione.
import type { Types } from '@cornerstonejs/core'
import { closeAll, loadDirectory, openMedia, openPath } from '../app'
import { getEngine } from '../viewer/engine'
import { setStackLayout } from '../viewer/layout'
import { showSeriesInViewport } from '../viewer/display'
import { enterMpr } from '../viewer/mpr'
import { state } from '../viewer/state'
import type { SeriesInfo } from '../types'
import { sleep, esito, shot, dragVertical, totalImages, biggestSeries } from './util'
import type { Contesto } from './contesto'

/**
 * Verifica che l'apertura sia passata dal DICOMDIR e non dall'apertura di ogni file.
 *
 * L'osservabile è la geometria delle serie: la scansione completa legge l'header di **ogni**
 * immagine e lascia tutte le serie a `full`; il percorso rapido ne legge una per serie e lascia
 * a `sample` quelle lunghe, leggendo invece per intero quelle fino a dodici immagini (che è il
 * motivo per cui il localizer da 3 e la CR da 1 restano `full` e la loro calibrazione è vera).
 */
export function passoDicomdir(): void {
  const serie = [...state.seriesByUID.values()]
  const stimate = serie.filter((s) => s.geometry === 'sample')
  const complete = serie.filter((s) => s.geometry === 'full')
  const senza = serie.filter((s) => s.geometry === 'none')
  const immagini = serie.reduce((n, s) => n + s.imageIds.length, 0)
  console.log(
    `DICOMDIR-PERCORSO: ${serie.length} serie (${stimate.length} stimate, ${complete.length} ` +
      `complete, ${senza.length} senza geometria), ${immagini} immagini ` +
      `(${stimate.length > 0 ? 'percorso rapido usato: OK' : 'FALLITO: nessuna serie stimata, è stata fatta la scansione completa'})`
  )
  // Le serie corte vanno lette per intero, o la calibrazione della CR e i criteri MPR dei
  // localizer si perderebbero: è la ragione della soglia, 12 immagini come
  // SMALL_SERIES_FULL_READ dello scanner (prima era 8).
  const corteNonComplete = serie.filter((s) => s.imageIds.length <= 12 && s.geometry !== 'full')
  console.log(
    `DICOMDIR-SERIE-CORTE: ${corteNonComplete.length} serie corte senza geometria completa ` +
      `(${corteNonComplete.length === 0 ? 'OK' : 'FALLITO'})`
  )
  // La descrizione della serie il DICOMDIR non ce l'ha: deve arrivare dal campione.
  const senzaDescrizione = serie.filter((s) => !s.seriesDescription || s.seriesDescription.startsWith('Serie '))
  console.log(
    `DICOMDIR-DESCRIZIONI: ${senzaDescrizione.length} serie senza descrizione propagata dal campione ` +
      `(${senzaDescrizione.length === 0 ? 'OK' : 'FALLITO'})`
  )
}

/**
 * Le card della sidebar dopo il caricamento delle miniature.
 *
 * `loadImageToCanvas` di Cornerstone scrive sulla canvas uno stile inline `canvas / devicePixelRatio`
 * px: senza il `!important` di `.thumb` a scala 1 la miniatura copre l'intera card e
 * `.series-meta` si schiaccia a zero. La misura vale solo a miniatura caricata
 * (`data-thumb-ready`, scritto da `pumpThumbnailQueue`): prima, la canvas sta nel riquadro comunque.
 * La canvas ha il rapporto dell'immagine (`imageAspect`) e vive in un riquadro
 * `.thumb-box` da 96 px: deve starci dentro su entrambi i lati e riempirlo su almeno uno.
 */
export async function passoMiniature(): Promise<void> {
  const pronte = (): HTMLCanvasElement[] => [
    ...document.querySelectorAll<HTMLCanvasElement>('#study-list .thumb[data-thumb-ready]')
  ]
  const scadenza = performance.now() + 10000
  while (pronte().length === 0 && performance.now() < scadenza) await sleep(50)
  const thumbs = pronte()
  if (thumbs.length === 0) {
    console.log('MINIATURE: nessuna miniatura caricata entro 10 s (FALLITO)')
    return
  }
  let sbagliate = 0
  const misure: string[] = []
  const LATO = 96
  for (const thumb of thumbs) {
    const box = thumb.parentElement as HTMLElement
    const item = thumb.closest('.series-item') as HTMLElement
    const desc = item.querySelector<HTMLElement>('.series-desc')?.textContent?.trim() ?? ''
    // `offsetWidth` comprende il bordo di 1 px (`box-sizing: border-box`): è la scatola che si
    // vede. Lo spazio del testo è la larghezza vera di `.series-meta` (che ha `flex: 1`), non
    // il residuo della card, che comprenderebbe gap e padding.
    const meta = item.querySelector<HTMLElement>('.series-meta')
    const spazio = Math.round(meta?.getBoundingClientRect().width ?? 0)
    // Interno del riquadro: 96 meno i due bordi da 1 px. La canvas deve starci dentro e
    // riempirlo su almeno un lato: se restasse piccola su entrambi, lo stile inline di
    // Cornerstone avrebbe vinto sul CSS (o il contrario, con una miniatura da francobollo).
    const interno = LATO - 2
    const dentro = thumb.offsetWidth <= interno && thumb.offsetHeight <= interno
    const riempie = thumb.offsetWidth >= interno - 1 || thumb.offsetHeight >= interno - 1
    const ok =
      box.offsetWidth === LATO &&
      box.offsetHeight === LATO &&
      dentro &&
      riempie &&
      spazio >= 150 &&
      desc.length > 0
    if (!ok) sbagliate++
    misure.push(
      `riquadro ${box.offsetWidth}×${box.offsetHeight}, canvas ${thumb.offsetWidth}×${thumb.offsetHeight}, ` +
        `${spazio} px al testo${desc ? '' : ', senza descrizione'}`
    )
  }
  console.log(
    `MINIATURE: ${thumbs.length} caricate a devicePixelRatio ${devicePixelRatio}, ` +
      `${sbagliate} fuori misura [${misure.join('; ')}] (${esito(sbagliate === 0)})`
  )
}

/**
 * Doppio clic ravvicinato: due serie chieste sullo stesso viewport senza attendere la prima.
 *
 * È lo scenario che il token per viewport di `display.ts` difende. Su un CD `setStack` dura
 * secondi e le due risposte possono tornare in ordine inverso: la richiesta vecchia, arrivata
 * per ultima, ha già scritto la sua pila nel viewport, e sul fallback senza WebGL Cornerstone
 * non la scarta. Il controllo è su entrambe le facce del guasto — l'assegnazione dichiarata e
 * la pila davvero mostrata — perché il difetto stava proprio nel farle divergere.
 */
export async function passoDoppioClic(viewportId: string): Promise<void> {
  const serie = state.studies[0]?.series ?? []
  if (serie.length < 2) {
    console.log('DOPPIO-CLIC: saltato (il primo studio ha meno di due serie)')
    return
  }
  const [serieA, serieB] = serie
  const primaRichiesta = showSeriesInViewport(viewportId, serieA.seriesInstanceUID)
  const secondaRichiesta = showSeriesInViewport(viewportId, serieB.seriesInstanceUID)
  await Promise.all([primaRichiesta, secondaRichiesta])
  await sleep(300)
  const vp = getEngine().getViewport(viewportId) as Types.IStackViewport
  const assegnata = state.assignments.get(viewportId)
  const primoDellaPila = vp.getImageIds()[0]
  const statoOk = assegnata === serieB.seriesInstanceUID
  const pilaOk = primoDellaPila === serieB.imageIds[0]
  console.log(
    `DOPPIO-CLIC: "${serieA.seriesDescription}" poi "${serieB.seriesDescription}" — ` +
      `assegnazione ${statoOk ? 'sulla seconda' : 'SBAGLIATA'}, pila mostrata ${pilaOk ? 'della seconda' : 'SBAGLIATA'} ` +
      `(${statoOk && pilaOk ? 'OK' : 'FALLITO'})`
  )
}

/**
 * Passi 00b-01c: apertura della prima cartella, percorso DICOMDIR, pila della serie più
 * consistente, miniature, scorrimento col sinistro, doppio clic ravvicinato. `primaSerie` è scelta
 * prima del doppio clic e rimessa dopo: i passi a valle misurano il fantoccio, che sta solo su
 * quella.
 */
export async function scenarioApertura(ctx: Contesto): Promise<void> {
  const { dir } = ctx
  await loadDirectory(dir)
  // 00b — percorso DICOMDIR. `testdata/` ha un DICOMDIR
  // generato da make-testdata, `testdata2/` no: la stessa sessione esercita le due strade.
  passoDicomdir()
  // Nessuna serie si apre più da sola (la sidebar si popola durante la scansione e la scelta
  // resta all'utente): l'autorun apre esplicitamente la serie più consistente.
  const primaSerie = biggestSeries(0)
  if (primaSerie) await showSeriesInViewport(state.activeViewportId, primaSerie)
  await sleep(1500)
  await shot('01-apertura-stack')
  // 01a — la miniatura non deve coprire la card
  await passoMiniature()

  // 01b — con le immagini aperte il sinistro scorre la serie (strumento predefinito)
  const vpScroll = getEngine().getViewport(state.activeViewportId) as Types.IStackViewport
  const idxBefore = vpScroll.getCurrentImageIdIndex()
  await dragVertical(vpScroll.element, 150)
  const idxAfter = vpScroll.getCurrentImageIdIndex()
  console.log(
    `SCROLL-SINISTRO: tool=${state.activeTool}, indice ${idxBefore} → ${idxAfter} ` +
      `(${idxAfter !== idxBefore ? 'OK' : 'FALLITO'})`
  )

  // 01c — due richieste in volo sullo stesso viewport. La serie di partenza viene rimessa
  // subito dopo: i passi seguenti misurano la barra di calibrazione del fantoccio, che sta
  // solo su quella.
  await passoDoppioClic(state.activeViewportId)
  if (primaSerie) await showSeriesInViewport(state.activeViewportId, primaSerie)
  await sleep(300)
}

/**
 * Passo 09: chiusura dello studio. `sampleUrl` è preso prima di `closeAll`: dopo deve rispondere
 * 403.
 */
export async function scenarioCloseAll(): Promise<void> {
  const sampleUrl = [...state.seriesByUID.values()][0]?.imageIds[0]
    ?.replace(/^wadouri:/, '')
    .replace(/\?frame=\d+$/, '')
  await closeAll()
  await sleep(400)
  if (sampleUrl) {
    try {
      const res = await fetch(sampleUrl)
      console.log(`CLOSE-ALL: dicomfs dopo la chiusura risponde ${res.status} (atteso 403)`)
    } catch (e) {
      console.log('CLOSE-ALL: fetch dicomfs respinta dopo la chiusura', e)
    }
  }
  await shot('09-chiuso')
}

/**
 * Passo 10: riapertura di entrambe le cartelle, dedup della stessa cartella riaperta, 1×2 con la
 * serie più consistente di ciascuno studio.
 */
export async function scenarioMultistudio(ctx: Contesto): Promise<void> {
  const { dir, dir2 } = ctx
  await window.api.autorunAllow()
  await loadDirectory(dir)
  if (dir2) await loadDirectory(dir2)
  const imagesBefore = totalImages()
  const studiesBefore = state.studies.length
  await loadDirectory(dir) // riapertura della stessa cartella: non deve raddoppiare
  console.log(
    `MULTISTUDIO: ${studiesBefore} studi, dedup ${totalImages() === imagesBefore ? 'OK' : 'FALLITA'} (${imagesBefore} → ${totalImages()} immagini)`
  )
  if (dir2 && state.studies.length >= 2) {
    setStackLayout('1x2')
    const s1 = biggestSeries(0)
    const s2 = biggestSeries(1)
    if (s1) await showSeriesInViewport('vp-1', s1)
    if (s2) await showSeriesInViewport('vp-2', s2)
  }
  await sleep(1200)
  // Data di nascita ed età alla data dello studio, nella card di ogni
  // studio e nell'angolo in alto a sinistra di ogni riquadro assegnato. I dati di prova hanno
  // nascita 19700101 e studi del 2026.
  {
    const attesa = '01/01/1970 · 56 anni'
    const card = [...document.querySelectorAll<HTMLElement>('.study-card .study-birth')]
    const angoli = [...document.querySelectorAll<HTMLElement>('#viewports .ov-tl')].filter(
      (a) => (a.textContent ?? '').trim() !== ''
    )
    const cardOk = card.length === state.studies.length && card.every((c) => !c.hidden && c.textContent === attesa)
    const angoliOk = angoli.length >= 1 && angoli.every((a) => (a.textContent ?? '').includes(attesa))
    console.log(
      `NASCITA: card ${card.filter((c) => c.textContent === attesa).length}/${state.studies.length}, overlay ${angoli.filter((a) => (a.textContent ?? '').includes(attesa)).length}/${angoli.length} con «${attesa}» (${esito(cardOk && angoliOk)})`
    )
  }
  await shot('10-multistudio')
}

/**
 * Passo 10b: revoca della sola radice di `dir`. `urlA` e `urlB` sono cercati prima di
 * `revokeRoot`: dopo, `dir` deve dare 403 e `dir2` 200.
 */
export async function scenarioRevocaMirata(ctx: Contesto): Promise<void> {
  const { dir, dir2 } = ctx
  if (dir2 && state.studies.length >= 2) {
    // Non ci si fida dell'ordine di `state.studies`: si cerca l'imageId per cartella
    // d'origine, decodificando il percorso portato da `dicomfs://`.
    const urlForDir = (root: string): string | undefined => {
      for (const s of state.seriesByUID.values()) {
        const raw = s.imageIds[0]
        if (!raw) continue
        const clean = raw.replace(/^wadouri:/, '').replace(/\?frame=\d+$/, '')
        // L'host è la chiave dell'apertura, non più `local`.
        const decoded = decodeURIComponent(clean.replace(/^dicomfs:\/\/[^/]+\//, ''))
        if (decoded.startsWith(root + '/') || decoded.startsWith(root + '\\')) return clean
      }
      return undefined
    }
    const urlA = urlForDir(dir)
    const urlB = urlForDir(dir2)
    await window.api.revokeRoot(dir)
    await sleep(200)
    if (urlA && urlB) {
      try {
        const [resA, resB] = await Promise.all([fetch(urlA), fetch(urlB)])
        console.log(
          `REVOCA-MIRATA: dopo revokeRoot(dir) — dir risponde ${resA.status} (atteso 403), ` +
            `dir2 risponde ${resB.status} (atteso 200) ` +
            `(${resA.status === 403 && resB.status === 200 ? 'OK' : 'FALLITO'})`
        )
      } catch (e) {
        console.log('REVOCA-MIRATA: fetch fallita', e)
      }
    } else {
      console.log('REVOCA-MIRATA: saltato (imageId di riferimento non trovato)')
    }
  } else {
    console.log('REVOCA-MIRATA: saltato (serve un secondo studio)')
  }
}

/**
 * Passo 11: "Apri CD" ad app vuota, sulla cartella di DVIEW_MEDIA_ROOTS (fallback senza header).
 */
export async function scenarioApriCd(): Promise<void> {
  await closeAll()
  await sleep(300)
  await openMedia()
  await sleep(1000)
  const mediaOk = state.studies.length > 0 && totalImages() > 0
  console.log(
    `APRI-CD: ${mediaOk ? 'studio caricato correttamente' : 'NESSUNO studio caricato'} (${state.studies.length} studi, ${totalImages()} immagini)`
  )
  await shot('11-apri-cd')
}

// Apertura da percorso: sempre dopo un Chiudi, mai su soli duplicati.
export async function passoAperturaDaPercorso(dir: string, dir2?: string): Promise<void> {
  const sidebarStudies = (): number => document.querySelectorAll('#study-list .study-card').length
  const snapshot = (): string => JSON.stringify(state.studies.map((study) => ({
    uid: study.studyInstanceUID,
    series: study.series.map((series) => ({
      uid: series.seriesInstanceUID,
      images: [...series.imageIds].sort()
    })).sort((a, b) => a.uid.localeCompare(b.uid))
  })).sort((a, b) => a.uid.localeCompare(b.uid)))

  await closeAll()
  await window.api.autorunAllow()
  if (dir2) await loadDirectory(dir2)
  const before = state.studies.length
  const previousUIDs = state.studies.map((study) => study.studyInstanceUID)
  // L'autorun pre-autorizza i percorsi: revocare questo prova anche l'autorizzazione del drop.
  await window.api.revokeRoot(dir)
  await openPath(dir)
  const added = state.studies.filter((study) => !previousUIDs.includes(study.studyInstanceUID))
  const directoryOK = added.length === 1 && state.studies.length === before + 1 &&
    sidebarStudies() === state.studies.length && state.loadedDirs.includes(dir)
  console.log(`APERTURA-PERCORSO: cartella → studi ${before}→${state.studies.length}, ` +
    `sidebar ${sidebarStudies()} (${esito(directoryOK)})`)

  // DICOMDIR sta alla radice di testdata: il file deve riaprire proprio la cartella provata.
  const file = `${dir.replace(/[\\/]$/, '')}/DICOMDIR`
  const fromDirectory = snapshot()
  const dirsFromDirectory = [...state.loadedDirs]
  await openPath(file)
  const duplicateOK = directoryOK && snapshot() === fromDirectory &&
    JSON.stringify(state.loadedDirs) === JSON.stringify(dirsFromDirectory) &&
    sidebarStudies() === state.studies.length
  console.log(`APERTURA-PERCORSO: file DICOMDIR → stessa cartella, nessun duplicato ` +
    `(${esito(duplicateOK)})`)

  // Il solo dedup non dimostrerebbe che un file avvia davvero una scansione: riprovare a vuoto.
  await closeAll()
  await openPath(file)
  const fileOK = directoryOK && state.studies.length === 1 && sidebarStudies() === 1 &&
    state.studies[0].studyInstanceUID === added[0]?.studyInstanceUID &&
    state.loadedDirs.length === 1 && state.loadedDirs[0] === dir
  console.log(`APERTURA-PERCORSO: file dopo Chiudi → studio della cartella madre, ` +
    `studi ${state.studies.length}, sidebar ${sidebarStudies()} (${esito(fileOK)})`)

  await closeAll()
  const missing = `${dir}/lastra-autorun-inesistente-${crypto.randomUUID()}`
  await openPath(missing)
  const status = document.getElementById('status-msg')!
  const missingOK = state.studies.length === 0 && sidebarStudies() === 0 &&
    state.loadedDirs.length === 0 && state.scans.size === 0 &&
    status.classList.contains('warn') && status.textContent?.startsWith('Apertura non riuscita:')
  console.log(`APERTURA-PERCORSO: inesistente → warn ${status.classList.contains('warn')}, ` +
    `studi ${state.studies.length}, sidebar ${sidebarStudies()} (${esito(!!missingOK)})`)
}

/**
 * DISCO-CAMBIATO. Riproduce un difetto visto su dischi reali: un disco
 * aperto e sfogliato, poi al suo posto nello stesso lettore un disco di un altro paziente con
 * gli **stessi nomi di file**, riaperto senza "Chiudi". Il lettore è `testdata-disco/lettore`,
 * un collegamento simbolico che il main fa puntare al disco A (320×320) o al B (224×224): la
 * radice resta la stessa, cambia il contenuto. Con l'imageId fatto del solo percorso la serie di
 * B mostrava l'immagine di A presa dalla cache; ora ogni scansione ha la sua chiave.
 *
 * Seconda metà: le serie del disco vecchio che chiedono file al lettore dove c'è il disco nuovo.
 * Su Windows lo `stat` del file dà un numero di serie del volume diverso; sul Mac lo stesso
 * filesystem dà lo stesso `dev`, quindi il main lo altera per la sola chiave di A
 * (`autorun:altera-volume`). Risposta attesa 409, avviso in barra, nessuna immagine di B sotto A.
 */
export async function passoDiscoCambiato(): Promise<void> {
  const stato = (): { testo: string; warn: boolean } => {
    const el = document.getElementById('status-msg')
    return { testo: el?.textContent ?? '', warn: el?.classList.contains('warn') === true }
  }
  const chiaveDi = (imageId: string | undefined): string =>
    imageId?.replace(/^wadouri:dicomfs:\/\//, '').split('/')[0] ?? '?'
  const percorsoDi = (imageId: string | undefined): string =>
    decodeURIComponent(imageId?.replace(/^wadouri:dicomfs:\/\/[^/]+\//, '').replace(/\?frame=\d+$/, '') ?? '')
  const dimensioni = (): string => {
    const vp = getEngine().getViewport('vp-1') as Types.IStackViewport | undefined
    const d = vp?.getImageData?.()?.dimensions
    return d ? `${d[0]}×${d[1]}` : 'nessuna'
  }
  const serieCon = (descr: string): SeriesInfo | undefined =>
    [...state.seriesByUID.values()].find((s) => s.seriesDescription === descr)

  // Il contenuto **davvero ricevuto**: lo
  // (0008,0018) del dataset che il loader ha in mano per l'immagine mostrata, confrontato con
  // quello che l'indice attende per quell'imageId, e il pixel centrale del fantoccio — il disco A
  // ha un quadrato pieno (60 al centro della prima slice), il B un anello (vuoto al centro).
  const contenutoMostrato = (): { sop: string; atteso: string; centro: number | null } => {
    const vp = getEngine().getViewport('vp-1') as Types.IStackViewport | undefined
    const img = vp?.getCornerstoneImage?.() as
      | { data?: unknown; getPixelData?: () => ArrayLike<number>; width?: number; height?: number }
      | undefined
    const data = img?.data as { string?: (t: string) => string | undefined; SOPInstanceUID?: string } | undefined
    const letto = typeof data?.string === 'function' ? data.string('x00080018') : data?.SOPInstanceUID
    const id = vp?.getCurrentImageId?.()
    const atteso = [...state.seriesByUID.values()].flatMap((s) => s.instances).find((i) => i.imageId === id)
      ?.sopInstanceUID
    let centro: number | null = null
    const px = img?.getPixelData?.()
    if (px && img?.width && img?.height) centro = px[Math.floor(img.height / 2) * img.width + Math.floor(img.width / 2)]
    return { sop: (letto ?? '-').replace(/\0/g, '').trim(), atteso: atteso ?? '?', centro }
  }

  await closeAll()
  setStackLayout('1x1')
  const lettore = await window.api.autorunDisco('A')
  if (!lettore) {
    console.log('DISCO-CAMBIATO: saltato (manca testdata-disco/: rigenerare con npm run make-testdata)')
    return
  }

  // --- 1: disco A aperto e sfogliato: le sue immagini vanno in cache -------------------------
  await loadDirectory(lettore)
  const serieA = serieCon('Disco A 320')
  if (!serieA) {
    console.log('DISCO-CAMBIATO: FALLITO (serie del disco A non trovata)')
    return
  }
  await showSeriesInViewport('vp-1', serieA.seriesInstanceUID)
  await sleep(1200)
  const dimA = dimensioni()
  const contA = contenutoMostrato()

  // --- 2: disco B nello stesso lettore, riaperto senza "Chiudi" ------------------------------
  await window.api.autorunDisco('B')
  await loadDirectory(lettore)
  const serieB = serieCon('Disco B 224')
  if (!serieB) {
    console.log('DISCO-CAMBIATO: FALLITO (serie del disco B non trovata)')
    return
  }
  const stessoPercorso = percorsoDi(serieA.imageIds[0]) === percorsoDi(serieB.imageIds[0])
  const idDiversi = serieA.imageIds[0] !== serieB.imageIds[0]
  const chiaviDiverse = chiaveDi(serieA.imageIds[0]) !== chiaveDi(serieB.imageIds[0])
  await showSeriesInViewport('vp-1', serieB.seriesInstanceUID)
  await sleep(1200)
  const dimB = dimensioni()
  const contB = contenutoMostrato()
  const vpB = getEngine().getViewport('vp-1') as Types.IStackViewport
  const mostrataDiB = chiaveDi(vpB.getCurrentImageId()) === chiaveDi(serieB.imageIds[0])
  await shot('18-disco-cambiato')
  const contenutoOk =
    contA.sop === contA.atteso && contA.centro === 60 && contB.sop === contB.atteso && contB.centro === -1000
  const okScambio =
    dimA === '320×320' && dimB === '224×224' && stessoPercorso && idDiversi && chiaviDiverse && mostrataDiB && contenutoOk
  console.log(
    `DISCO-CAMBIATO: stessa radice, stesso percorso relativo ${stessoPercorso ? 'sì' : 'no'}; ` +
      `imageId diversi ${idDiversi ? 'sì' : 'NO'}, chiavi diverse ${chiaviDiverse ? 'sì' : 'NO'}; ` +
      `disco A mostrato ${dimA} (atteso 320×320), disco B mostrato ${dimB} (atteso 224×224), ` +
      `immagine della chiave di B ${mostrataDiB ? 'sì' : 'NO'}; contenuto ricevuto: A SOP ${
        contA.sop === contA.atteso ? 'quello atteso' : `${contA.sop} invece di ${contA.atteso}`
      } centro ${contA.centro} (atteso 60), B SOP ${
        contB.sop === contB.atteso ? 'quello atteso' : `${contB.sop} invece di ${contB.atteso}`
      } centro ${contB.centro} (atteso -1000) (${esito(okScambio)})`
  )

  // --- 3: le serie di A chiedono al lettore, dove ora c'è B --------------------------------
  // Si riparte da capo: A aperto ma **non** sfogliato (le sue immagini non sono in cache, a
  // parte la miniatura), poi il disco cambia sotto di lui. Due varianti: (a) stesso volume,
  // contenuto sostituito — il collegamento ricollegato su B senza toccare il `dev`, cioè ciò che
  // il solo controllo del volume lasciava passare: deve rispondere il confronto del
  // SOPInstanceUID; (b) volume diverso, come vedrebbe Windows con un altro CD nel lettore.
  const provaSerieA = async (
    nome: string,
    alteraVolume: boolean,
    screenshot: string
  ): Promise<void> => {
    await closeAll()
    await window.api.autorunDisco('A')
    await loadDirectory(lettore)
    const serie = serieCon('Disco A 320')
    await sleep(800) // la miniatura di A finisce di leggere dal disco giusto
    await window.api.autorunDisco('B')
    const chiave = chiaveDi(serie?.imageIds[0])
    const alterata = alteraVolume ? await window.api.autorunAlteraVolume(chiave) : true
    let statoFetch = -1
    try {
      statoFetch = (await fetch((serie?.imageIds[0] ?? '').replace(/^wadouri:/, ''))).status
    } catch {
      statoFetch = -2
    }
    let rigetto = false
    if (serie) {
      try {
        await showSeriesInViewport('vp-1', serie.seriesInstanceUID)
      } catch {
        rigetto = true
      }
    }
    await sleep(1200)
    const st = stato()
    const avvisoOk = st.warn && st.testo.includes('disco nel lettore è cambiato')
    const dimDopo = dimensioni()
    const cont = contenutoMostrato()
    // Nessuna immagine di B sotto la serie di A: né per misura, né per contenuto.
    const nienteDiB = dimDopo !== '224×224' && cont.sop !== contB.sop && cont.centro !== -1000
    // La pila non deve aver mostrato nulla: sul percorso GPU di Cornerstone 5.19.6 (invariato dalla
    // 5.8.2) `setStack` non rifiuta (usa `Promise.allSettled`), su quello CPU sì; una delle due cose
    // deve succedere.
    const nienteMostrato = rigetto || dimDopo === 'nessuna'
    await shot(screenshot)
    console.log(
      `${nome}: ${alteraVolume ? `volume della chiave di A alterato ${alterata ? 'sì' : 'NO'}` : 'stesso volume, contenuto sostituito'}` +
        `, fetch diretta ${statoFetch} (atteso 409), pila ${rigetto ? 'rifiutata' : 'non rifiutata'}, ` +
        `immagine mostrata ${dimDopo}, barra "${st.testo}" (warn ${st.warn}) ` +
        `(${esito(alterata && statoFetch === 409 && avvisoOk && nienteDiB && nienteMostrato)})`
    )
  }
  await provaSerieA('DISCO-CAMBIATO-CONTENUTO', false, '18b-disco-cambiato-contenuto')
  await provaSerieA('DISCO-CAMBIATO-409', true, '18c-disco-cambiato-volume')
  await closeAll()
}

/**
 * "Apri CD" con studi aperti (la scelta fra chiudere e aggiungere) e due pressioni ravvicinate. Parte
 * dallo stato lasciato dal passo APRI-CD: il disco senza header già aperto.
 */
export async function passoApriCdConStudi(dir2?: string): Promise<void> {
  const statoTesto = (): string => document.getElementById('status-msg')?.textContent ?? ''
  const bottone = document.getElementById('btn-open-cd') as HTMLButtonElement | null

  // La seconda pressione durante la ricerca non ne avvia un'altra.
  const studiPrima = state.studies.length
  await window.api.autorunMediaAction('aggiungi')
  const prima = openMedia()
  const disattivato = bottone?.disabled === true
  await openMedia()
  const testoSeconda = statoTesto()
  await prima
  const riattivato = bottone?.disabled === false
  const okDoppio =
    disattivato && riattivato && testoSeconda === 'Ricerca del disco già in corso' && state.studies.length === studiPrima
  console.log(
    `APRI-CD-DOPPIO: pulsante disattivato durante la ricerca ${disattivato ? 'sì' : 'NO'}, seconda pressione ` +
      `"${testoSeconda}", riattivato ${riattivato ? 'sì' : 'NO'}, studi ${studiPrima}→${state.studies.length} ` +
      `(aggiunta sullo stesso disco: nessun duplicato) (${esito(okDoppio)})`
  )

  // "Chiudi e apri il disco": gli studi aperti se ne vanno, il disco trovato resta servito.
  if (!dir2) {
    console.log('APRI-CD-CHIUDI: saltato (serve una seconda cartella)')
    return
  }
  await window.api.autorunAllow()
  await loadDirectory(dir2)
  const studiConConfronto = state.studies.length
  const urlVecchio = [...state.seriesByUID.values()]
    .find((s) => s.seriesDescription.includes('controllo'))
    ?.imageIds[0]?.replace(/^wadouri:/, '')
  await window.api.autorunMediaAction('chiudi')
  await openMedia()
  await sleep(500)
  const urlNuovo = [...state.seriesByUID.values()][0]?.imageIds[0]?.replace(/^wadouri:/, '')
  const statoDi = async (u: string | undefined): Promise<number> => {
    if (!u) return -1
    try {
      return (await fetch(u)).status
    } catch {
      return -2
    }
  }
  const [sVecchio, sNuovo] = await Promise.all([statoDi(urlVecchio), statoDi(urlNuovo)])
  const soloDisco = state.studies.length === 1 && totalImages() === 4
  console.log(
    `APRI-CD-CHIUDI: studi ${studiConConfronto} → ${state.studies.length} (${totalImages()} immagini), ` +
      `cartella chiusa risponde ${sVecchio} (atteso 403), disco aperto ${sNuovo} (atteso 200) ` +
      `(${esito(studiConConfronto === 2 && soloDisco && sVecchio === 403 && sNuovo === 200)})`
  )

  // La scelta fra chiudere e aggiungere, con la domanda rimandata: "Apri CD"
  // premuto ad app vuota, e durante la ricerca si apre una cartella. Al ritorno ci sono studi
  // aperti che all'inizio non c'erano: la domanda va fatta allora (qui "Chiudi e apri il
  // disco"), e il disco non deve finire aggiunto accanto alla cartella senza che nessuno scelga.
  await closeAll()
  await window.api.autorunAllow()
  await window.api.autorunMediaAction('chiudi')
  const ricerca = openMedia() // parte con zero studi: il main non chiede niente
  const apertura = loadDirectory(dir2) // la cartella aperta mentre il disco viene cercato
  await Promise.all([ricerca, apertura])
  await sleep(500)
  const soloIlDisco =
    state.studies.length === 1 && totalImages() === 4 && state.loadedDirs.length === 1 && !state.loadedDirs.includes(dir2)
  console.log(
    `APRI-CD-RIVALUTA: cartella aperta durante la ricerca, poi "Chiudi e apri il disco" chiesto al ritorno: ` +
      `studi ${state.studies.length}, ${totalImages()} immagini, cartelle ${state.loadedDirs.length} (${esito(soloIlDisco)})`
  )
}

/**
 * Doppio clic su una serie della sidebar: è due clic, cioè la serie in vista normale,
 * e non apre più l'MPR. Si fa su `testdata2/`, che ha due serie volumetriche complete (la TC da
 * 20 slice e quella grezza da 10): così anche (b) ha un bersaglio su cui il vecchio ascoltatore
 * sarebbe entrato in MPR. (a) in 1×1 il gesto sulla prima: layout invariato, nessun MPR, serie nel
 * riquadro attivo; (b) dall'MPR della prima, il gesto sulla seconda: uscita dall'MPR e seconda
 * serie nel riquadro attivo. Il gesto è la sequenza del browser: `click` (detail 1), `click`
 * (detail 2), `dblclick` (detail 2). Parte e finisce ad app vuota: sta subito prima del passo
 * progressivo, che comincia con «Chiudi».
 */
export async function passoDoppioClicSerie(dir2?: string): Promise<void> {
  if (!dir2) {
    console.log('DOPPIO-CLIC-SERIE: saltato (nessuna seconda cartella)')
    return
  }
  await closeAll()
  await sleep(300)
  await window.api.autorunAllow()
  await loadDirectory(dir2)
  const volumetriche = [...state.seriesByUID.values()]
    .filter((s) => s.isVolumetric && s.complete)
    .sort((a, b) => b.imageIds.length - a.imageIds.length)
  if (volumetriche.length < 2) {
    console.log(`DOPPIO-CLIC-SERIE: saltato (${volumetriche.length} serie volumetriche complete, ne servono due)`)
    await closeAll()
    return
  }
  const [prima, seconda] = volumetriche
  const gesto = (serie: SeriesInfo): void => {
    const voce = document.querySelector<HTMLElement>(
      `.series-item[data-series-uid="${CSS.escape(serie.seriesInstanceUID)}"]`
    )
    for (const [tipo, detail] of [['click', 1], ['click', 2], ['dblclick', 2]] as const) {
      voce?.dispatchEvent(new MouseEvent(tipo, { bubbles: true, button: 0, detail }))
    }
  }
  // (a) da 1×1
  gesto(prima)
  await sleep(1500)
  const layoutA = state.layout
  const mprA = state.mprSeriesUID
  const okA =
    layoutA === '1x1' && mprA === null && state.assignments.get(state.activeViewportId) === prima.seriesInstanceUID
  // (b) dall'MPR della prima
  await enterMpr(prima.seriesInstanceUID)
  await sleep(500)
  const entrata = state.layout === 'mpr'
  gesto(seconda)
  await sleep(1500)
  const layoutB = state.layout
  const okB =
    entrata &&
    layoutB !== 'mpr' &&
    state.mprSeriesUID === null &&
    state.assignments.get(state.activeViewportId) === seconda.seriesInstanceUID
  console.log(
    `DOPPIO-CLIC-SERIE: da 1×1 su "${prima.seriesDescription}" → layout ${layoutA}, MPR ${mprA === null ? 'no' : 'sì'} ` +
      `(${esito(okA)}); dall'MPR (entrata ${entrata ? 'sì' : 'no'}) su "${seconda.seriesDescription}" → layout ${layoutB}, ` +
      `MPR ${state.mprSeriesUID === null ? 'no' : 'sì'} (${esito(okB)})`
  )
  await closeAll()
  await sleep(300)
}
