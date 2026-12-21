// Scenario progressivo dell'autorun: il passo 12 sullo studio grande
// e i suoi helper di campionamento della sidebar, che non usa nessun altro scenario.
// Nessuno stato proprio, nessun effetto all'importazione.
import type { Types } from '@cornerstonejs/core'
import { closeAll, loadDirectory } from '../app'
import { getEngine } from '../viewer/engine'
import { enterMpr, exitMpr, volumeIdFor } from '../viewer/mpr'
import { showSeriesInViewport } from '../viewer/display'
import { state } from '../viewer/state'
import { sleep, esito, shot, waitVolumeLoaded, vicini, vettoriVicini } from './util'

// =================================================================================================
// Passo progressivo (caricamento progressivo di uno studio grande)
//
// Si attiva solo se al DVIEW_AUTORUN viene passata una **terza** cartella: uno studio grande
// generato da `npm run make-bigdata` fuori dal repository (se la cartella del progetto è sincronizzata
// in rete, centinaia di file verrebbero sincronizzati uno a uno). Senza quella
// cartella lo scenario resta esattamente quello di oggi.
//
// Va accompagnato da DVIEW_SCAN_DELAY_MS, che rallenta lo scanner simulando la ricerca della
// testina di un lettore ottico: sui dati sintetici, letti da SSD, la scansione finisce in
// millisecondi, esce un lotto solo e non c'è nulla di progressivo da osservare — la barra di
// avanzamento non fa nemmeno in tempo a comparire su uno screenshot.
// =================================================================================================

interface LetturaSidebar {
  t: number
  serie: number
  immagini: number
  /** Testo della barra di avanzamento al momento del campione: serve a datare l'istante in cui
   *  smette di essere indeterminata, cioè quando il denominatore diventa noto. */
  barra: string
}

/** Conteggi letti dal **DOM della sidebar**, non dallo stato: è quello che l'utente vede, ed è
 *  la riconciliazione della sidebar la cosa che si vuole collaudare qui. */
function letturaSidebar(t0: number): LetturaSidebar {
  const items = [...document.querySelectorAll<HTMLElement>('#study-list .series-item')]
  let immagini = 0
  for (const item of items) {
    const testo = item.querySelector('.series-info')?.textContent ?? ''
    const m = testo.match(/(\d+)\s*img/)
    if (m) immagini += Number(m[1])
  }
  return {
    t: Math.round(performance.now() - t0),
    serie: items.length,
    immagini,
    barra: document.getElementById('scan-progress-text')?.textContent ?? ''
  }
}

/** Campiona la sidebar finché la condizione non è vera (o scade il tempo). Restituisce l'istante
 *  del primo campione che ha soddisfatto la condizione, o -1. */
async function campionaFinche(
  letture: LetturaSidebar[],
  t0: number,
  condizione: (l: LetturaSidebar) => boolean,
  maxMs: number,
  passoMs = 25
): Promise<number> {
  const scadenza = performance.now() + maxMs
  for (;;) {
    const l = letturaSidebar(t0)
    letture.push(l)
    if (condizione(l)) return l.t
    if (performance.now() > scadenza) return -1
    await sleep(passoMs)
  }
}

/** Sequenza senza ripetizioni: con un campionamento fitto la gran parte delle letture è uguale
 *  alla precedente, e "tre letture successive crescenti" va giudicato sui cambiamenti. */
function letturedistinte(letture: LetturaSidebar[]): LetturaSidebar[] {
  const out: LetturaSidebar[] = []
  for (const l of letture) {
    const ultima = out[out.length - 1]
    if (!ultima || ultima.serie !== l.serie || ultima.immagini !== l.immagini) out.push(l)
  }
  return out
}

function crescite(valori: number[]): number {
  let n = 0
  for (let i = 1; i < valori.length; i++) if (valori[i] > valori[i - 1]) n++
  return n
}

function monotona(valori: number[]): boolean {
  for (let i = 1; i < valori.length; i++) if (valori[i] < valori[i - 1]) return false
  return true
}

function contiPerSerie(): Map<string, number> {
  const m = new Map<string, number>()
  for (const [uid, s] of state.seriesByUID) m.set(uid, s.imageIds.length)
  return m
}

function testoBarra(): { visibile: boolean; testo: string; larghezza: string } {
  const bar = document.getElementById('scan-progress') as HTMLElement | null
  const fill = document.getElementById('scan-progress-fill') as HTMLElement | null
  const text = document.getElementById('scan-progress-text') as HTMLElement | null
  return {
    visibile: !!bar && !bar.hidden,
    testo: text?.textContent ?? '',
    larghezza: fill?.style.width ?? ''
  }
}

export async function passoProgressivo(dirBig: string): Promise<void> {
  // Si parte da app vuota: il passo misura il tempo alla prima card, che con studi già aperti
  // non vorrebbe dire nulla.
  await closeAll()
  await sleep(300)
  await window.api.autorunAllow()

  const letture: LetturaSidebar[] = []
  const t0 = performance.now()
  // Volutamente NON attesa: tutto il senso del passo è osservare cosa succede *durante*.
  const scansione = loadDirectory(dirBig)
  let finita = false
  void scansione.then(() => {
    finita = true
  })

  // --- 12.0 lo slot della barra di stato subito dopo l'avvio (dalla 1.2.1) -------------------
  // Scritto contro il comportamento, non contro un testo: a scansione appena avviata lo slot deve
  // essere sull'avanzamento (`data-mode`), la barra visibile e il chip deve dire quale cartella si
  // sta leggendo. Si campiona **presto**: più avanti «Serie ancora in caricamento» (12.3) copre lo
  // slot, ed è voluto (un avviso conta più dell'avanzamento). Il passo 12.4 legge `hidden`, che il
  // CSS dello slot non tocca, e non distingue la barra visibile da quella coperta dal messaggio.
  const slotEl = document.getElementById('status-slot') as HTMLElement | null
  const scadenzaSlot = performance.now() + 500
  let slotAvanzamento = false
  let barraScoperta = false
  for (;;) {
    slotAvanzamento = slotEl?.dataset.mode === 'progress'
    barraScoperta = testoBarra().visibile
    if ((slotAvanzamento && barraScoperta) || performance.now() > scadenzaSlot) break
    await sleep(25)
  }
  const chipConCartella = (document.getElementById('status-dir')?.textContent ?? '').includes(dirBig)
  console.log(
    `PROGRESSIVO-SLOT: a scansione appena avviata slot sull'avanzamento ${slotAvanzamento ? 'sì' : 'NO'}, ` +
      `barra visibile ${barraScoperta ? 'sì' : 'NO'}, chip con la cartella in scansione ${chipConCartella ? 'sì' : 'NO'} ` +
      `(${esito(slotAvanzamento && barraScoperta && chipConCartella)})`
  )

  // Da qui alla fine il chip deve dire sempre la cartella: fra la fine della scansione e il
  // completamento della pila aperta (secondi, su un CD) tornava su «nessuna cartella» con lo studio
  // aperto. Un osservatore e non un campionamento: la finestra può essere breve.
  const chipEl = document.getElementById('status-dir') as HTMLElement
  let chipPerso = false
  const osservaChip = new MutationObserver(() => {
    if (!(chipEl.textContent ?? '').includes(dirBig)) chipPerso = true
  })
  osservaChip.observe(chipEl, { childList: true, characterData: true, subtree: true })

  // --- 12.1 tempo alla prima card in sidebar -----------------------------------------------
  const tPrimaCard = await campionaFinche(letture, t0, (l) => l.serie > 0, 30000, 15)

  // --- 12.2 crescita di serie e immagini, e apertura di una serie a metà scansione ----------
  // Non una finestra a tempo fisso ma la **prima** serie che si vede crescere: lo scanner
  // percorre il disco in ordine, quindi in ogni istante cresce una serie sola e quella
  // scelta tardi è già quasi finita (misurato: aprendo a 1,8 s si prendeva una serie conclusa
  // un attimo dopo, pila 160 → 160, e il completamento non aveva niente da fare). Presa appena
  // comincia a crescere, ha davanti a sé tutto il resto della propria serie.
  let inCrescita: [string, number] | undefined
  let precedenti = contiPerSerie()
  const scadenzaCrescita = performance.now() + 30000
  while (!inCrescita && !finita && performance.now() < scadenzaCrescita) {
    await campionaFinche(letture, t0, () => true, 5000, 0)
    await sleep(120)
    const adesso = contiPerSerie()
    inCrescita = [...adesso.entries()].find(
      ([uid, n]) => n > (precedenti.get(uid) ?? 0) && n >= 8
    )
    precedenti = adesso
  }

  let confrontoPila = 'saltato (nessuna serie in crescita intercettata)'
  let confrontoMpr = 'saltato'
  let uidAperta: string | null = null
  let idPrima = ''
  let voiPrima: { lower: number; upper: number } | undefined
  let camPrima: Types.ICamera | null = null
  let pilaPrima = 0

  if (inCrescita) {
    uidAperta = inCrescita[0]
    await showSeriesInViewport(state.activeViewportId, uidAperta)
    const vp = getEngine().getViewport(state.activeViewportId) as Types.IStackViewport
    // Finestra impostata a mano (né preset né default dell'immagine): è quella che il
    // completamento della pila non deve buttare via.
    vp.setProperties({ voiRange: { lower: -137, upper: 263 } })
    vp.render()
    await sleep(400)
    idPrima = vp.getCurrentImageId()
    voiPrima = vp.getProperties().voiRange as { lower: number; upper: number } | undefined
    camPrima = vp.getCamera()
    pilaPrima = vp.getImageIds().length
    console.log(
      `PROGRESSIVO-APERTURA: serie aperta a metà scansione (${letturaSidebar(t0).t} ms), ` +
        `pila di ${pilaPrima} immagini, voiRange ${voiPrima?.lower}/${voiPrima?.upper}`
    )

    // --- 12.3 MPR rifiutato su serie ancora in caricamento --------------------------------
    // Dalla 1.3.5 il doppio clic sulla voce della sidebar non entra in MPR: il rifiuto
    // a scansione in corso si prova sulla sola chiamata diretta, il controllo che vale per tutte
    // le vie (il pulsante della barra la chiama).
    await enterMpr(uidAperta)
    await sleep(250)
    const layoutDopoEnterMpr = state.layout
    const rifiutato = layoutDopoEnterMpr !== 'mpr' && state.mprSeriesUID === null
    confrontoMpr = `durante la scansione: ${esito(rifiutato)} (layout dopo enterMpr ${layoutDopoEnterMpr})`
  }

  // --- 12.4 screenshot con la barra di avanzamento visibile --------------------------------
  // La stima del tempo non può comparire prima di 3 s dall'inizio e del 5% dei file:
  // si aspetta che ci sia davvero qualcosa da fotografare.
  await campionaFinche(
    letture,
    t0,
    (l) => finita || (l.t > 4200 && /%/.test(testoBarra().testo) && /circa|meno di/.test(testoBarra().testo)),
    30000
  )
  const barra = testoBarra()
  console.log(
    `PROGRESSIVO-BARRA: visibile=${barra.visibile}, riempimento=${barra.larghezza}, ` +
      `testo="${barra.testo}" — percentuale ${esito(/%/.test(barra.testo))}, ` +
      `stima del tempo ${esito(/circa|meno di/.test(barra.testo))}`
  )

  // Invariante della barra: le immagini indicizzate non possono superare i file letti, e la
  // percentuale deve corrispondere ai due numeri mostrati. Prima i contatori arrivavano su un
  // canale diverso dai lotti e la barra è arrivata a dichiarare "600 file letti, 624 immagini".
  // (Il vecchio confronto con il messaggio di stato è stato tolto insieme al messaggio, che
  // ripeteva gli stessi numeri presi in un altro istante: era un controllo che non girava più.)
  const daBarra = barra.testo.match(/(\d+)\/(\d+) file .*?(\d+) immagini · (\d+)%/)
  if (!daBarra) {
    console.log(`PROGRESSIVO-COERENZA: testo della barra non riconosciuto "${barra.testo}" FALLITO`)
  } else {
    const [letti, totali, immagini, pct] = daBarra.slice(1).map(Number)
    const pctAttesa = Math.round((letti / totali) * 100)
    console.log(
      `PROGRESSIVO-COERENZA: ${immagini} immagini su ${letti} file letti ` +
        `${esito(immagini <= letti)}; percentuale ${pct}% contro ${pctAttesa}% attesa ` +
        `${esito(Math.abs(pct - pctAttesa) <= 1)}`
    )
  }
  await shot('12-avanzamento')

  // --- fine scansione ----------------------------------------------------------------------
  await campionaFinche(letture, t0, () => finita, 120000, 50)
  await scansione
  osservaChip.disconnect()
  console.log(`PROGRESSIVO-CHIP: fino a scansione conclusa il chip dice la cartella ${chipPerso ? 'NO' : 'sì'} (${esito(!chipPerso)})`)
  letture.push(letturaSidebar(t0))
  const durataScansione = Math.round(performance.now() - t0)
  const finale = letture[letture.length - 1]

  const distinte = letturedistinte(letture)
  const serieOK =
    monotona(distinte.map((l) => l.serie)) && crescite(distinte.map((l) => l.serie)) >= 3
  const immaginiOK =
    monotona(distinte.map((l) => l.immagini)) && crescite(distinte.map((l) => l.immagini)) >= 3

  console.log(
    `PROGRESSIVO-PRIMA-CARD: prima card in sidebar a ${tPrimaCard} ms su ${durataScansione} ms ` +
      `di scansione totale (${(durataScansione / Math.max(1, tPrimaCard)).toFixed(1)}× più veloce) — ` +
      `${esito(tPrimaCard >= 0 && tPrimaCard < 1000)}`
  )

  // Finché il cammino delle cartelle non è finito non esiste denominatore: la barra resta
  // indeterminata e la stima del tempo non può partire. Quel momento è atteso "tipicamente
  // sotto il secondo"; qui si misura quanto ci mette davvero.
  const determinata = letture.find((l) => l.barra !== '' && !/ricerca dei file/.test(l.barra))
  console.log(
    `PROGRESSIVO-DENOMINATORE: barra indeterminata fino a ${determinata?.t ?? -1} ms su ` +
      `${durataScansione} ms (${Math.round(((determinata?.t ?? 0) / durataScansione) * 100)}% ` +
      `della scansione); il piano §5.1 la dà per determinata "sotto il secondo"`
  )
  const campioni = distinte
    .filter((_, i) => i % Math.max(1, Math.ceil(distinte.length / 8)) === 0)
    .concat(finale)
  console.log(
    `PROGRESSIVO-CRESCITA: ${campioni.map((l) => `${l.serie}s/${l.immagini}img@${l.t}ms`).join(' → ')} ` +
      `— ${distinte.length} letture distinte, serie ${esito(serieOK)}, immagini ${esito(immaginiOK)}`
  )

  // --- 12.5 la pila aperta si completa senza perdere immagine, finestra e camera ------------
  if (uidAperta) {
    const vp = getEngine().getViewport(state.activeViewportId) as Types.IStackViewport
    const serie = state.seriesByUID.get(uidAperta)
    const pilaDopo = vp.getImageIds().length
    const idDopo = vp.getCurrentImageId()
    const voiDopo = vp.getProperties().voiRange as { lower: number; upper: number } | undefined
    const camDopo = vp.getCamera()
    const attesa = serie?.imageIds.length ?? -1

    // Se la serie non è cresciuta dopo l'apertura il completamento non aveva niente da fare:
    // è un limite del campionamento, non un difetto del codice, e va detto diversamente.
    const nonCresciuta = attesa === pilaPrima
    const pilaCompleta = pilaDopo === attesa && (pilaDopo > pilaPrima || nonCresciuta)
    const stessaImmagine = idDopo === idPrima
    const voiConservata =
      !!voiPrima && !!voiDopo && vicini(voiPrima.lower, voiDopo.lower, 1e-6) && vicini(voiPrima.upper, voiDopo.upper, 1e-6)
    const cameraConservata =
      !!camPrima &&
      vettoriVicini(camPrima.position, camDopo.position) &&
      vettoriVicini(camPrima.focalPoint, camDopo.focalPoint) &&
      vettoriVicini(camPrima.viewUp, camDopo.viewUp) &&
      vicini(camPrima.parallelScale ?? 0, camDopo.parallelScale ?? 0, 1e-6)

    confrontoPila =
      `pila ${pilaPrima} → ${pilaDopo} su ${attesa} attese ${esito(pilaCompleta)}` +
      `${nonCresciuta ? ' (serie già conclusa all\'apertura: crescita non intercettata)' : ''}; ` +
      `immagine ${stessaImmagine ? 'invariata' : `CAMBIATA (${idPrima} → ${idDopo})`} ${esito(stessaImmagine)}; ` +
      `voiRange ${voiPrima?.lower}/${voiPrima?.upper} → ${voiDopo?.lower}/${voiDopo?.upper} ${esito(voiConservata)}; ` +
      `camera parallelScale ${camPrima?.parallelScale} → ${camDopo.parallelScale} ${esito(cameraConservata)}`
  }
  console.log(`PROGRESSIVO-COMPLETAMENTO: ${confrontoPila}`)

  // --- 12.6 MPR accettato a scansione finita ------------------------------------------------
  const volumetricaCorta = [...state.seriesByUID.values()]
    .filter((s) => s.isVolumetric && s.complete)
    .sort((a, b) => a.imageIds.length - b.imageIds.length)[0]
  if (volumetricaCorta) {
    await enterMpr(volumetricaCorta.seriesInstanceUID)
    await waitVolumeLoaded(volumeIdFor(volumetricaCorta.seriesInstanceUID))
    await sleep(600)
    confrontoMpr += ` | a scansione finita su "${volumetricaCorta.seriesDescription}" (${volumetricaCorta.imageIds.length} img): ${esito(state.layout === 'mpr')}`
    await shot('13-mpr-dopo-scansione')
    exitMpr()
    await sleep(300)
  }
  console.log(`PROGRESSIVO-MPR: ${confrontoMpr}`)

  // --- 12.7 chiusura a metà scansione: nessuno studio fantasma -------------------------------
  await closeAll()
  await sleep(300)
  await window.api.autorunAllow()
  const t1 = performance.now()
  const seconda = loadDirectory(dirBig)
  const lettureSeconda: LetturaSidebar[] = []
  await campionaFinche(lettureSeconda, t1, (l) => l.immagini > 40, 30000)
  const primaDellaChiusura = letturaSidebar(t1)
  const campione = [...state.seriesByUID.values()][0]?.imageIds[0]
    ?.replace(/^wadouri:/, '')
    .replace(/\?frame=\d+$/, '')

  await closeAll()
  await seconda
  // Attesa lunga di proposito: i lotti già in volo nel main devono avere tutto il tempo di
  // arrivare. Se ne passasse anche uno solo, qui ricomparirebbe uno studio di un altro paziente.
  await sleep(2500)
  const dopoChiusura = letturaSidebar(t1)
  const fantasmi =
    dopoChiusura.serie === 0 && state.studies.length === 0 && state.seriesByUID.size === 0
  let stato403 = -1
  if (campione) {
    try {
      stato403 = (await fetch(campione)).status
    } catch {
      stato403 = -2
    }
  }
  console.log(
    `PROGRESSIVO-CHIUSURA: chiusa a ${primaDellaChiusura.serie} serie/${primaDellaChiusura.immagini} immagini; ` +
      `dopo 2,5 s: ${dopoChiusura.serie} serie in sidebar, ${state.studies.length} studi in stato ` +
      `${esito(fantasmi)}; dicomfs risponde ${stato403} (atteso 403) ${esito(stato403 === 403)}`
  )
  await shot('14-chiusura-durante-scansione')
}
