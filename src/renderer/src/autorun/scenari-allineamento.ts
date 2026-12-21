// Scenario dell'allineamento manuale fra studi: «Allinea qui» sul
// confronto 1×2 fra la TC da 80 slice a 1 mm (`testdata/`) e quella a strato spesso da 10 slice a
// 4 mm (`testdata2/`, FoR diverso). Dopo `scenarioMultistudio`, prima di `passoMprGrezza`.
//
// Formato delle righe come negli altri scenari: la riga con il tag in maiuscolo porta solo esiti
// (testo fisso, uguale da un giro all'altro: è quella che il verificatore esterno confronta), i
// numeri stanno nella riga `numeri <TAG> …` accanto. Fa eccezione `ALLINEAMENTO-BASE:`, che non
// porta un esito scritto ma è letterale negli esiti attesi («non muove»): è il controllo
// di CS-AGGANCIO 36.
//
// Lo scenario lascia la scena **esattamente** com'era all'ingresso — stesso layout, stesse serie
// negli stessi riquadri, stessa immagine, finestra e camera, «Sincronizza», strumento e riquadro
// attivo — perché gli screenshot degli scenari seguenti devono restare identici al pixel; la riga
// `ALLINEAMENTO-RIPRISTINO` lo controlla. La scena d'ingresso è 1×2, e 1×2 resta.
//
// I controlli negativi (`ALLINEAMENTO-ROSSO-*`) accendono per un momento una manopola di
// `provaAllineamento` che disattiva una correzione, e danno OK se l'effetto sbagliato compare:
// provano che i controlli sopra non sarebbero verdi per caso. Nessuno stato proprio.
import { Enums, eventTarget, utilities as csUtils, type Types } from '@cornerstonejs/core'
import { getEngine } from '../viewer/engine'
import { showSeriesInViewport } from '../viewer/display'
import { guardiaEcoPerProva, immagineMostrata, richiediIndice, toggleSync } from '../viewer/sync'
import { emit, getSeries, state } from '../viewer/state'
import { provaAllineamento } from '../viewer/allineamento-calcolo'
import { contatori } from '../viewer/diagnostica-mpr'
import { cameraDi, esito, fotogramma, shot, sleep, stessaCamera } from './util'

const TAG = 'ALLINEAMENTO'
const IDS = ['vp-1', 'vp-2'] as const

const vpDi = (id: string): Types.IStackViewport => getEngine().getViewport(id) as Types.IStackViewport
const indiceDi = (id: string): number => vpDi(id).getCurrentImageIdIndex()
const byId = (id: string): HTMLElement | null => document.getElementById(id)
const messaggio = (): string => byId('status-msg')?.textContent ?? ''

/** Uno scorrimento di `delta` immagini come lo fa la rotella (`utilities.scroll`). */
const scorri = (id: string, delta: number): void => csUtils.scroll(vpDi(id) as unknown as Types.IViewport, { delta })

/**
 * Aspetta che i due riquadri smettano di emettere `STACK_NEW_IMAGE` per `ms`: `getCurrentImageIdIndex`
 * cambia subito, ma l'evento (e con lui l'eco del synchronizer) arriva a lettura conclusa, quindi
 * leggere gli indici subito dopo uno scorrimento sarebbe verde anche senza guardia d'eco.
 */
function quiete(ms = 400, massimo = 8000): Promise<void> {
  const elementi = IDS.map((id) => vpDi(id).element)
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

/** Le righe dell'angolo in basso a sinistra di un riquadro, dopo che l'overlay ha avuto un fotogramma per scriverle. */
async function righeBl(id: string): Promise<string[]> {
  await fotogramma()
  await fotogramma()
  await sleep(150)
  return [...document.querySelectorAll(`.cell[data-viewport-id="${id}"] .ov-bl > div`)].map((d) => d.textContent ?? '')
}

/** Un clic sul tasto (o sulla voce) e il tempo che il messaggio di stato arrivi sullo schermo. */
async function clic(id: string): Promise<void> {
  byId(id)?.click()
  await sleep(120)
}

const log = (nome: string, testo: string, ok: boolean): void => console.log(`${TAG}-${nome}: ${testo} (${esito(ok)})`)
const numeri = (nome: string, testo: string): void => console.log(`numeri ${TAG}-${nome}: ${testo}`)

/** Gli scorrimenti fatti con l'allineamento acceso: ognuno propaga al più una volta (controllo `CICLI`). */
let operazioni = 0

/** Mette i due riquadri sulle ancore del confronto (vp-1 a 40, vp-2 a `bersaglio`) con l'allineamento spento o no. */
async function suiPuntiDiPartenza(bersaglio = 5): Promise<void> {
  if (state.allineamento) operazioni += 2
  await vpDi('vp-1').setImageIdIndex(40)
  await vpDi('vp-2').setImageIdIndex(bersaglio)
  await quiete()
}

export async function scenarioAllineamento(): Promise<void> {
  const tutte = [...state.seriesByUID.values()]
  const tc80 = tutte.find((s) => s.modality === 'CT' && s.imageIds.length === 80)
  const spessa = tutte.find((s) => s.seriesDescription.includes('strato spesso'))
  const controllo = tutte.find((s) => s.seriesDescription.includes('controllo 1mm'))
  const cr = tutte.find((s) => s.modality === 'CR')
  const localizer = tutte.find((s) => s.seriesDescription.toLowerCase().includes('localizer'))
  const uidPrima = new Map(IDS.map((id) => [id, state.assignments.get(id)]))
  if (!tc80 || !spessa || !controllo || !cr || !localizer || state.layout !== '1x2' || IDS.some((id) => !uidPrima.get(id))) {
    console.log(`${TAG}: saltato (serve il confronto 1×2 dei due studi con le serie di prova)`)
    return
  }

  // ---- La scena d'ingresso, da rimettere com'era --------------------------------------------
  const prima = {
    layout: state.layout,
    sync: state.syncEnabled,
    strumento: state.activeTool,
    attivo: state.activeViewportId,
    indice: Object.fromEntries(IDS.map((id) => [id, indiceDi(id)])),
    proprieta: Object.fromEntries(IDS.map((id) => [id, vpDi(id).getProperties()])),
    camera: Object.fromEntries(IDS.map((id) => [id, cameraDi(id)])),
    camereIntere: Object.fromEntries(IDS.map((id) => [id, vpDi(id).getCamera()]))
  }
  const propagazioni0 = contatori.syncPropagazioni
  operazioni = 0
  const fa = (id: string, delta: number): void => {
    if (state.allineamento) operazioni++
    scorri(id, delta)
  }

  // ---- 0 — la geometria della TC da 80 slice -------------------------------------------------
  // Viene dal DICOMDIR: all'ingresso è `sample` se la passata di serie (una sola, e l'apertura di
  // vp-2 ha fermato quella di vp-1) non l'ha finita. Il passo si conosce solo a geometria `full`.
  // Dato dipendente dal tempo (quanto ha letto la passata): sta nella riga dei numeri, che il
  // verificatore non confronta.
  const geometriaIngresso: string = tc80.geometry
  const geometriaOra = (): string => tc80.geometry
  // All'ingresso i due riquadri mostrano le due TC «grandi» di ciascuno studio, ma non è detto
  // nell'ordine che serve qui: la TC da 80 slice va in vp-1 comunque (riparte la passata di serie).
  await showSeriesInViewport('vp-1', tc80.seriesInstanceUID)
  const t0 = performance.now()
  while (geometriaOra() !== 'full' && performance.now() - t0 < 30000) await sleep(100)
  numeri('BASE-GEOMETRIA', `TC da 80 slice: geometria ${geometriaIngresso} all'ingresso, ${geometriaOra()} ora`)

  await showSeriesInViewport('vp-2', spessa.seriesInstanceUID)
  if (state.syncEnabled) toggleSync()
  await suiPuntiDiPartenza()

  // ---- 1 — «Sincronizza» acceso, FoR diversi: lo scorrimento non si propaga ------------------
  // Fino alla 5.11.3 il synchronizer di serie con FoR diversi non trovava la registrazione e usciva.
  // Dalla 5.19.1 la libreria la calcola al primo evento, fra la sorgente già spostata e il bersaglio
  // fermo, e da lì sincronizza: il primo scorrimento non muove nulla, il secondo sì. Lastra lo
  // impedisce con CS-AGGANCIO 36 (`sincronizzaSeStessoFoR`): i due scorrimenti sono il controllo
  // di quell'aggancio (sulla 5.19.6 senza adattatore la riga dice «muove»).
  const forDiversi = vpDi('vp-1').getFrameOfReferenceUID() !== vpDi('vp-2').getFrameOfReferenceUID()
  toggleSync()
  const b1 = indiceDi('vp-1')
  const b2 = indiceDi('vp-2')
  scorri('vp-1', 3)
  await quiete()
  scorri('vp-1', 3)
  await quiete()
  const mosso = indiceDi('vp-2') !== b2
  console.log(
    `${TAG}-BASE: «Sincronizza» acceso, FoR ${forDiversi ? 'diversi' : 'uguali'}: lo scorrimento di vp-1 ${mosso ? 'muove' : 'non muove'} vp-2`
  )
  numeri('BASE', `vp-1 ${b1} → ${indiceDi('vp-1')}, vp-2 ${b2} → ${indiceDi('vp-2')}`)
  toggleSync()
  await suiPuntiDiPartenza()

  // ---- 2 — «Allinea qui» dal tasto (e la voce del menu che lo copia) ------------------------
  const sincronizzatoPrima = state.syncEnabled
  await clic('btn-align')
  const ancore = state.allineamento
  const a1 = ancore?.get('vp-1')
  const a2 = ancore?.get('vp-2')
  const attivo =
    sincronizzatoPrima === false &&
    state.syncEnabled === true &&
    ancore?.size === 2 &&
    a1?.indice === 40 &&
    a2?.indice === 5 &&
    Math.abs((a1?.passoMm ?? 0) - 1) < 1e-6 &&
    Math.abs((a2?.passoMm ?? 0) - 4) < 1e-6 &&
    messaggio().includes('per posizione')
  log('ATTIVA', 'Allinea qui accende Sincronizza e registra le due ancore, per posizione con passo 1.0 e 4.0 mm', attivo)
  numeri('ATTIVA', `ancore ${a1?.indice}/${a2?.indice}, passi ${a1?.passoMm}/${a2?.passoMm}, messaggio «${messaggio()}»`)
  const voce = byId('more-btn-align') as HTMLButtonElement | null
  const tasto = byId('btn-align')
  log(
    'TASTO',
    'tasto acceso, voce del menu Altro presente, visibile e spuntata',
    !!tasto?.classList.contains('active') && tasto.getAttribute('aria-pressed') === 'true' && !!voce && !voce.hidden && voce.getAttribute('aria-checked') === 'true'
  )

  // ---- 3 — scorrimenti: la sorgente resta dove la mette lo scorrimento, il bersaglio la segue
  const passo = async (nome: string, id: 'vp-1' | 'vp-2', delta: number, atteso: [number, number], propaga?: number): Promise<void> => {
    const p0 = contatori.syncPropagazioni
    fa(id, delta)
    await quiete()
    const trovato: [number, number] = [indiceDi('vp-1'), indiceDi('vp-2')]
    const propagato = contatori.syncPropagazioni - p0
    log(
      nome,
      `${delta > 0 ? '+' : ''}${delta} su ${id}: i due riquadri stanno dove devono${propaga === undefined ? '' : ', con una sola propagazione'}`,
      trovato[0] === atteso[0] && trovato[1] === atteso[1] && (propaga === undefined || propagato === propaga)
    )
    numeri(nome, `atteso ${atteso.join('/')}, trovato ${trovato.join('/')}, propagazioni ${propagato}`)
  }
  await passo('SCORRI-1', 'vp-1', 8, [48, 7]) // +8 mm → +2 slice a 4 mm
  // ---- 4 — il badge e la fotografia
  const bl1 = await righeBl('vp-1')
  const bl2 = await righeBl('vp-2')
  log(
    'BADGE',
    'ALLINEATO sotto IM n/tot nei due riquadri',
    [bl1, bl2].every((righe) => righe[0]?.startsWith('IM ') && righe[1] === 'ALLINEATO')
  )
  numeri('BADGE', `vp-1 «${bl1.join(' | ')}», vp-2 «${bl2.join(' | ')}»`)
  await shot('20-allineamento')
  await passo('SCORRI-2', 'vp-1', -16, [32, 3])
  await passo('SCORRI-3', 'vp-2', 1, [36, 4])
  // Il caso che la guardia d'eco esiste per risolvere: da 40, +2 → 42, il bersaglio a 6, e la
  // sorgente non deve tornare a 44 (A a 42 → B a 6 → A a 44).
  await suiPuntiDiPartenza()
  await passo('ECO', 'vp-1', 2, [42, 6], 1)
  await passo('CLAMP-BERSAGLIO', 'vp-2', 30, [56, 9]) // vp-2 si ferma all'ultima, vp-1 la segue: 40 + (9 − 5) · 4
  await passo('CLAMP-ESTREMO', 'vp-1', 50, [79, 9]) // vp-1 si ferma all'ultima, vp-2 vorrebbe 15
  // Raffica senza attese: l'ultima posizione della sorgente decide il bersaglio
  await suiPuntiDiPartenza()
  for (let k = 0; k < 12; k++) fa('vp-1', 1)
  await quiete()
  log('RAFFICA', '12 scorrimenti di seguito senza attese: vp-1 dov\'è arrivato, vp-2 sull\'immagine corrispondente', indiceDi('vp-1') === 52 && indiceDi('vp-2') === 8)
  numeri('RAFFICA', `vp-1 ${indiceDi('vp-1')} (atteso 52), vp-2 ${indiceDi('vp-2')} (atteso 8)`)
  const propagazioni = contatori.syncPropagazioni - propagazioni0
  log('CICLI', 'nessun ciclo: le propagazioni non superano gli scorrimenti', propagazioni <= operazioni)
  numeri('CICLI', `${propagazioni} propagazioni su ${operazioni} scorrimenti`)

  // ---- 5 — cambio di serie, e le altre invalidazioni -----------------------------------------
  const vp1Prima = indiceDi('vp-1')
  await showSeriesInViewport('vp-2', controllo.seriesInstanceUID)
  await quiete()
  const bl1Dopo = (await righeBl('vp-1')).join('|')
  const bl2Dopo = (await righeBl('vp-2')).join('|')
  log(
    'CAMBIO-SERIE',
    'serie diversa in un riquadro ancorato: allineamento tolto con messaggio, Sincronizza resta acceso, nessun riquadro si sposta',
    state.allineamento === null && state.syncEnabled && messaggio().includes('serie cambiata') && !bl1Dopo.includes('ALLINEATO') && !bl2Dopo.includes('ALLINEATO') && indiceDi('vp-1') === vp1Prima
  )

  // «Allinea qui» spento da «Sincronizza» spento
  await showSeriesInViewport('vp-2', spessa.seriesInstanceUID)
  await suiPuntiDiPartenza()
  await clic('btn-align')
  const eraAttivo = state.allineamento !== null
  await clic('btn-sync')
  log('SYNC-SPENTO', 'Sincronizza spento con l\'allineamento attivo lo toglie', eraAttivo && state.allineamento === null && !state.syncEnabled && !byId('btn-align')?.classList.contains('active'))

  // serie ancorata riordinata o cresciuta (series-restacked, studies-updated)
  await clic('btn-align')
  const riaccesoSync = state.syncEnabled // «Allinea qui» con Sincronizza spento lo riaccende
  emit('series-restacked', spessa.seriesInstanceUID)
  log('RIORDINATA', 'una serie ancorata riordinata fa cadere l\'allineamento', riaccesoSync && state.allineamento === null && messaggio().includes('riordinata'))
  await clic('btn-align')
  const imageIdsOriginali = spessa.imageIds
  try {
    spessa.imageIds = [...imageIdsOriginali, imageIdsOriginali[0]] // una serie cresciuta di un'immagine
    emit('studies-updated', { newStudies: [], newSeries: [], touchedSeries: [], completedSeries: [] })
  } finally {
    spessa.imageIds = imageIdsOriginali
  }
  log('CRESCIUTA', 'una serie ancorata cresciuta fa cadere l\'allineamento', state.allineamento === null && messaggio().includes('nuove immagini'))
  // geometria arrivata dopo l'ancoraggio
  await clic('btn-align')
  const salvata = state.allineamento?.get('vp-1')
  if (state.allineamento && salvata) state.allineamento.set('vp-1', { ...salvata, passoMm: null, normale: null })
  const perIndice = state.allineamento?.get('vp-1')?.passoMm === null
  emit('studies-updated', { newStudies: [], newSeries: [], touchedSeries: [], completedSeries: [] })
  const completata = state.allineamento?.get('vp-1')
  log(
    'GEOMETRIA',
    'una geometria arrivata dopo l\'ancoraggio completa passo e normale e lo dice, l\'indice resta',
    perIndice && Math.abs((completata?.passoMm ?? 0) - 1) < 1e-6 && completata?.indice === salvata?.indice && messaggio().includes('geometria completa')
  )
  await clic('btn-align') // spento
  await suiPuntiDiPartenza()

  // ---- 6 — per indice: geometria incompleta (CR) e orientamenti diversi (localizer) -----------
  await showSeriesInViewport('vp-2', cr.seriesInstanceUID)
  await suiPuntiDiPartenza(0)
  await clic('btn-align')
  const modoCr = messaggio()
  fa('vp-1', 2)
  await quiete()
  log(
    'CR',
    'con la radiografia senza orientamento: per indice, geometria incompleta, e il riquadro resta sulla sua unica immagine',
    state.allineamento !== null && modoCr.includes('per indice') && modoCr.includes('geometria incompleta') && indiceDi('vp-1') === 42 && indiceDi('vp-2') === 0
  )
  // spenta dalla voce del menu (in modalità compatta è la strada vera: il tasto gemello è nascosto)
  await clic('more-btn-align')
  log('VOCE-MENU', 'la voce del menu Altro toglie l\'allineamento senza toccare Sincronizza', state.allineamento === null && state.syncEnabled && messaggio().includes('Allineamento tolto'))

  await showSeriesInViewport('vp-2', localizer.seriesInstanceUID)
  await suiPuntiDiPartenza(0)
  await clic('btn-align')
  const modoLoc = messaggio()
  fa('vp-1', 2)
  await quiete()
  const dopoDue = [indiceDi('vp-1'), indiceDi('vp-2')]
  fa('vp-1', 4)
  await quiete()
  log(
    'LOCALIZER',
    'con il localizer sagittale: per indice, orientamenti diversi, +2 muove di due, oltre l\'ultima immagine il bersaglio resta fermo',
    modoLoc.includes('per indice') &&
      modoLoc.includes('orientamenti diversi') &&
      dopoDue[0] === 42 &&
      dopoDue[1] === 2 &&
      indiceDi('vp-1') === 46 &&
      indiceDi('vp-2') === 2
  )
  numeri('LOCALIZER', `+2: ${dopoDue.join('/')} (atteso 42/2), +4: ${indiceDi('vp-1')}/${indiceDi('vp-2')} (atteso 46/2)`)
  await clic('btn-align') // spento

  // ---- 7 — controlli negativi: le tre correzioni disattivate, l'effetto sbagliato deve comparire
  await showSeriesInViewport('vp-2', spessa.seriesInstanceUID)
  await suiPuntiDiPartenza()
  await clic('btn-align')
  // (a) formula per indice: con la formula per posizione vp-2 va a 7, per indice a 5 + 8 = 13 → clamp 9
  provaAllineamento.formulaPerIndice = true
  fa('vp-1', 8)
  await quiete()
  const conIndice = indiceDi('vp-2')
  provaAllineamento.formulaPerIndice = false
  log('ROSSO-FORMULA', 'con la formula per indice vp-2 non va a 7', conIndice !== 7)
  numeri('ROSSO-FORMULA', `vp-2 ${conIndice} (13 per indice, 9 per il clamp della pila da 10; per posizione 7)`)
  await suiPuntiDiPartenza()
  // (b) guardia d'eco: senza, da 40 a 42 il bersaglio va a 6 e la sorgente torna a 44
  provaAllineamento.senzaGuardiaEco = true
  fa('vp-1', 2)
  await quiete()
  const senzaGuardia = indiceDi('vp-1')
  provaAllineamento.senzaGuardiaEco = false
  log('ROSSO-GUARDIA', 'senza la guardia d\'eco la sorgente non resta a 42', senzaGuardia !== 42)
  numeri('ROSSO-GUARDIA', `vp-1 ${senzaGuardia} (42 con la guardia, 44 senza)`)
  // (c) invalidazioni: senza, un cambio di serie lascia l'allineamento in piedi
  provaAllineamento.senzaInvalidazioni = true
  await showSeriesInViewport('vp-2', controllo.seriesInstanceUID)
  const rimasto = state.allineamento !== null
  provaAllineamento.senzaInvalidazioni = false
  log('ROSSO-INVALIDAZIONI', 'senza le invalidazioni un cambio di serie lascia l\'allineamento acceso', rimasto)
  if (state.allineamento !== null) await clic('btn-align') // il tasto lo spegne (era rimasto acceso)

  // ---- 8 — l'ancora è l'immagine mostrata, la guardia si disarma
  // `setImageIdIndex` aggiorna subito l'indice richiesto e rende l'immagine a lettura
  // conclusa (microtask più in là): fra i due, `getCurrentImageIdIndex` dice 8 e lo schermo mostra 5.
  await showSeriesInViewport('vp-2', spessa.seriesInstanceUID)
  if (state.allineamento) await clic('btn-align')
  await suiPuntiDiPartenza()
  const vp2 = vpDi('vp-2')
  void vp2.setImageIdIndex(8)
  const richiesto = indiceDi('vp-2')
  const mostratoPrima = immagineMostrata(vp2)
  byId('btn-align')?.click()
  const rifiutata = state.allineamento === null
  await sleep(120)
  const msgRifiuto = messaggio()
  await quiete()
  await clic('btn-align')
  const dopo = state.allineamento?.get('vp-2')
  log(
    'ANCORA-PENDENTE',
    'con un\'immagine ancora in lettura «Allinea qui» rifiuta con il messaggio, e a lettura conclusa àncora quella mostrata',
    richiesto === 8 && mostratoPrima === 5 && rifiutata && msgRifiuto.includes('Attendi il caricamento') && dopo?.indice === 8 && immagineMostrata(vp2) === 8
  )
  numeri(
    'ANCORA-PENDENTE',
    `richiesto ${richiesto}, mostrato ${mostratoPrima}, rifiutata ${rifiutata}, messaggio «${msgRifiuto}»; dopo la lettura ancora ${dopo?.indice}, mostrato ${immagineMostrata(vp2)}`
  )
  // Controllo negativo: con l'ancora sull'indice richiesto si àncora 8 mentre lo schermo mostra 5
  await clic('btn-align') // spento
  await suiPuntiDiPartenza()
  provaAllineamento.ancoraSuIndiceRichiesto = true
  void vp2.setImageIdIndex(8)
  byId('btn-align')?.click()
  const ancoratoSbagliato = state.allineamento?.get('vp-2')?.indice === 8 && immagineMostrata(vp2) === 5
  provaAllineamento.ancoraSuIndiceRichiesto = false
  await quiete()
  if (state.allineamento) await clic('btn-align')
  log('ROSSO-ANCORA-PENDENTE', 'con l\'ancora sull\'indice richiesto «Allinea qui» àncora un\'immagine che lo schermo non mostra', ancoratoSbagliato)

  // Un'attesa d'eco che non arriverà (lettura fallita) non deve consumare l'evento vero di
  // un gesto dell'utente: B è armato su 6 con un imageId finto (così il guasto simulato non passa da
  // `load-errors`), poi l'errore o il gesto la disarmano e l'utente porta B su 6: A deve seguirlo a 44.
  const eco = async (nome: string, disarma: () => Promise<void>, gesto: () => Promise<void>): Promise<number> => {
    if (state.allineamento) await clic('btn-align')
    await suiPuntiDiPartenza()
    await clic('btn-align') // àncore 40 / 5, con le sottoscrizioni della guardia
    guardiaEcoPerProva.imposta('vp-2', 6, `prova://${nome}`)
    await disarma()
    await gesto()
    await quiete()
    const a = indiceDi('vp-1')
    await clic('btn-align') // spento
    return a
  }
  const dopoErrore = await eco(
    'errore',
    async () => {
      for (const tipo of [Enums.Events.IMAGE_LOAD_FAILED, Enums.Events.IMAGE_LOAD_ERROR]) {
        guardiaEcoPerProva.imposta('vp-2', 6, 'prova://errore') // le due vie dello stesso guasto
        csUtils.triggerEvent(eventTarget, tipo, { imageId: 'prova://errore', error: new Error('lettura simulata') })
      }
    },
    async () => void (await vp2.setImageIdIndex(6)) // `setImageIdIndex` non emette `STACK_VIEWPORT_SCROLL`: il gesto non c'entra
  )
  const dopoGesto = await eco(
    'gesto',
    async () => undefined,
    async () => scorri('vp-2', 1) // la rotella emette `STACK_VIEWPORT_SCROLL` e disarma da sé
  )
  log('ECO-ERRORE', 'un errore di lettura disarma l\'attesa: l\'evento vero di B6 non è un\'eco e A lo segue a 44', dopoErrore === 44)
  log('ECO-GESTO', 'un gesto dell\'utente sul riquadro disarma l\'attesa: l\'evento vero di B6 non è un\'eco e A lo segue a 44', dopoGesto === 44)
  numeri('ECO-DISARMO', `dopo l'errore vp-1 ${dopoErrore}, dopo il gesto vp-1 ${dopoGesto} (44 se disarmata, 40 se l'evento vero è scambiato per eco)`)
  provaAllineamento.senzaDisarmo = true
  const senzaErrore = await eco(
    'errore-rosso',
    async () => {
      guardiaEcoPerProva.imposta('vp-2', 6, 'prova://errore')
      csUtils.triggerEvent(eventTarget, Enums.Events.IMAGE_LOAD_ERROR, { imageId: 'prova://errore', error: new Error('lettura simulata') })
    },
    async () => void (await vp2.setImageIdIndex(6))
  )
  const senzaGesto = await eco('gesto-rosso', async () => undefined, async () => scorri('vp-2', 1))
  provaAllineamento.senzaDisarmo = false
  log('ROSSO-DISARMO', 'senza il disarmo l\'evento vero di B6 è scambiato per eco e A non segue', senzaErrore !== 44 && senzaGesto !== 44)
  numeri('ROSSO-DISARMO', `senza disarmo: dopo l'errore vp-1 ${senzaErrore}, dopo il gesto vp-1 ${senzaGesto}`)

  // Ritentare una richiesta già «arrivata» all'indice: `setImageIdIndex` da solo non fa nulla, il
  // passaggio intermedio di `richiediIndice` rifà la lettura e la libreria non emette per quella
  // scavalcata. Qui la richiesta originale è ancora viva (non c'è un guasto da simulare): gli eventi
  // del 9 possono essere due, e nessuno è del 5; con una lettura davvero persa ce n'è uno solo.
  await suiPuntiDiPartenza()
  const el2 = vp2.element
  const eventiPre: number[] = []
  const eventiNuova: number[] = []
  const contaPre = (): void => void eventiPre.push(1)
  const contaNuova = (e: Event): void => void eventiNuova.push((e as CustomEvent<{ imageIdIndex: number }>).detail.imageIdIndex)
  const provaRichiesta = async (forzata: boolean): Promise<{ pre: number; nuove: number[] }> => {
    await suiPuntiDiPartenza()
    eventiPre.length = 0
    eventiNuova.length = 0
    el2.addEventListener(Enums.Events.PRE_STACK_NEW_IMAGE, contaPre)
    el2.addEventListener(Enums.Events.STACK_NEW_IMAGE, contaNuova)
    void vp2.setImageIdIndex(9) // richiesta in corso: l'indice richiesto è già 9, lo schermo mostra 5
    if (forzata) void richiediIndice(vp2, 9, immagineMostrata(vp2))
    else void vp2.setImageIdIndex(9)
    await quiete()
    el2.removeEventListener(Enums.Events.PRE_STACK_NEW_IMAGE, contaPre)
    el2.removeEventListener(Enums.Events.STACK_NEW_IMAGE, contaNuova)
    return { pre: eventiPre.length, nuove: [...eventiNuova] }
  }
  const semplice = await provaRichiesta(false)
  const forzata = await provaRichiesta(true)
  log(
    'RIPROVA',
    'la richiesta forzata rifà la lettura (due in più della semplice, che non fa nulla) e la libreria non emette nulla per la lettura intermedia scavalcata',
    semplice.pre === 1 &&
      forzata.pre === 3 &&
      semplice.nuove.join() === '9' &&
      forzata.nuove.length >= 1 &&
      forzata.nuove.every((i) => i === 9) &&
      indiceDi('vp-2') === 9 &&
      immagineMostrata(vp2) === 9
  )
  numeri('RIPROVA', `letture avviate: semplice ${semplice.pre}, forzata ${forzata.pre}; immagini emesse: semplice ${semplice.nuove.join()}, forzata ${forzata.nuove.join()}`)
  await suiPuntiDiPartenza()

  // ---- La scena torna com'era -----------------------------------------------------------------
  if (state.allineamento) await clic('btn-align')
  for (const id of IDS) {
    await showSeriesInViewport(id, uidPrima.get(id) as string)
    const vp = vpDi(id)
    await vp.setImageIdIndex(prima.indice[id])
    vp.setProperties(prima.proprieta[id])
    vp.setCamera(prima.camereIntere[id])
    vp.render()
  }
  if (state.syncEnabled !== prima.sync) toggleSync()
  await quiete()
  await fotogramma()
  const stessa = IDS.every(
    (id) =>
      state.assignments.get(id) === uidPrima.get(id) &&
      indiceDi(id) === prima.indice[id] &&
      stessaCamera(cameraDi(id), prima.camera[id]) &&
      JSON.stringify(vpDi(id).getProperties().voiRange) === JSON.stringify(prima.proprieta[id].voiRange)
  )
  log(
    'RIPRISTINO',
    'la scena è com\'era all\'ingresso: layout, serie, immagini, finestra, camera, Sincronizza, strumento e riquadro attivo',
    stessa &&
      state.layout === prima.layout &&
      state.syncEnabled === prima.sync &&
      state.activeTool === prima.strumento &&
      state.activeViewportId === prima.attivo &&
      state.allineamento === null &&
      getSeries(uidPrima.get('vp-1')) !== undefined
  )
  numeri('RIPRISTINO', `immagini ${IDS.map((id) => indiceDi(id)).join('/')} (all'ingresso ${IDS.map((id) => prima.indice[id]).join('/')}), propagazioni totali ${contatori.syncPropagazioni - propagazioni0}`)
}
