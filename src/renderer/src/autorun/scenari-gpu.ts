// La scheda video (1.4.1): il limite delle texture 3D, il registro e l'invio del volume a blocchi. In coda a tutta la suite, ad app vuota;
// `solo=gpu[/<espressione>]` li esegue da soli.
import { cache, Enums, eventTarget, triggerEvent, type Types } from '@cornerstonejs/core'
import { wadouri } from '@cornerstonejs/dicom-image-loader'
import { closeAll, openPath } from '../app'
import { immaginiMpr } from '../dicom/organize'
import { showSeriesInViewport } from '../viewer/display'
import { getEngine } from '../viewer/engine'
import { dimenticaInvii, inviiInVolo, inviiTenuti, MAX_BYTE, MAX_STRATI, provaInvio, RACCOLTA_MS, SCADENZA_MS, statoInvio } from '../viewer/invio-blocchi'
import { provaFoto } from '../viewer/foto-pile'
import { MPR_IDS } from '../viewer/layout'
import { enterMpr, exitMpr, provaMpr, volumeIdFor } from '../viewer/mpr'
import { provaRecupero, statoRecupero } from '../viewer/recupero'
import { incidenteInCorso, limiteTexture3D, provaScheda } from '../viewer/scheda'
import { dimenticaIdDati } from '../viewer/sessione-dati'
import { getSeries, setStatus, state } from '../viewer/state'
import { provaBarra } from '../ui/statusbar'
import { provaTentativo, tentativoInCorso, volumeSullaScheda } from '../viewer/tentativo-mpr'
import type { SeriesInfo } from '../types'
import { creaBanco, type Esito } from './banco'
import type { Contesto } from './contesto'
import { caduta, cadutaIntrecci, cadutaMpr, cadutaRipetuta } from './scenari-gpu-caduta'
import { attendiBarra, biggestSeries, sleep, waitVolumeLoaded } from './util'

/** Un passo che fa cadere il processo grafico è cominciato: col rimedio spento nessuno rifà i motori. */
let motoriDaRifare = false
const cade = (f: () => Promise<Esito>) => (): Promise<Esito> => {
  motoriDaRifare = true
  return f()
}

const MANOPOLE: Record<string, (v: boolean) => void> = {
  senzaRifare: (v) => (provaMpr.senzaRifare = v),
  senzaLimite3D: (v) => (provaMpr.senzaLimite3D = v),
  senzaRaccolta: (v) => (provaScheda.senzaRaccolta = v),
  senzaAttesa: (v) => (provaInvio.senzaAttesa = v),
  sfasati: (v) => (provaInvio.sfasati = v),
  senzaAnnullo: (v) => {
    provaInvio.senzaAnnullo = v
    // Ciò che il rosso ha lasciato vivo si toglie solo a rimedio riacceso.
    if (!v) dimenticaInvii()
  },
  prosegue: (v) => (provaInvio.prosegue = v),
  soloLetto: (v) => (provaTentativo.soloLetto = v),
  senzaPrecedenza: (v) => (provaBarra.senzaPrecedenza = v),
  senzaRaccoltaStrati: (v) => (provaInvio.senzaRaccolta = v),
  senzaRecupero: (v) => (provaRecupero.senzaRecupero = v),
  senzaRilascio: (v) => (provaRecupero.senzaRilascio = v),
  senzaPotatura: (v) => (provaFoto.senzaPotatura = v)
}

const banco = creaBanco({
  precondizioniFraMancati: false,
  ripulisci: async () => {
    provaScheda.limite3D = null
    Object.assign(provaInvio, { comeLibreria: false, trattieni: false, fenceNulla: false, scadenzaMs: SCADENZA_MS, traccia: null })
    await window.api.autorunCancello('rilascia')
    // Dopo una caduta provocata i motori si rifanno: un rosso li lascia senza scheda.
    if (motoriDaRifare || statoRecupero().cadute > 0 || incidenteInCorso()) {
      motoriDaRifare = false
      await closeAll()
      await provaRecupero.rifaiMotori()
      provaRecupero.contoDaZero()
    }
    await closeAll()
    dimenticaInvii()
    await sleep(300)
  },
  imposta: (nome, valore) => {
    const manopola = MANOPOLE[nome]
    if (!manopola) throw new Error(`manopola sconosciuta: ${nome}`)
    manopola(valore)
  },
  chiudiTuttoDopoRosso: true
})
export const filtraPassiGpu = banco.filtra

const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''

/** Apre la prima cartella e mostra la serie più lunga in `vp-1`. */
async function apriSerie(ctx: Contesto): Promise<SeriesInfo> {
  await openPath(ctx.dir)
  const uid = biggestSeries(0)
  const serie = uid ? getSeries(uid) : undefined
  if (!uid || !serie) throw new Error('nessuna serie in testdata/')
  await showSeriesInViewport('vp-1', uid)
  return serie
}

/**
 * `GPU-LIMITE3D`: una serie con più immagini di quante ne regga la scheda è rifiutata prima di smontare i riquadri,
 * anche quando il suo volume è già in memoria, e la barra dice i due numeri. Il limite si abbassa apposta; con il
 * limite uguale al lato più lungo si entra.
 */
async function limite3D(ctx: Contesto): Promise<Esito> {
  const vero = limiteTexture3D()
  const serie = await apriSerie(ctx)
  const uid = serie.seriesInstanceUID
  await enterMpr(uid)
  const letto = await waitVolumeLoaded(volumeIdFor(uid))
  exitMpr()
  await sleep(500)
  const attuale = getSeries(uid) ?? serie
  const n = immaginiMpr(attuale).length
  const rif = attuale.instances[0]
  const [righe, colonne] = [rif.rows ?? 0, rif.columns ?? 0]
  const intatto = (): boolean => state.layout === '1x1' && state.assignments.get('vp-1') === uid
  const inCache = cache.getVolume(volumeIdFor(uid)) !== undefined

  const prova = async (limite: number): Promise<{ rifiutata: boolean; testo: string }> => {
    provaScheda.limite3D = limite
    await enterMpr(uid)
    await sleep(300)
    const r = { rifiutata: state.mprSeriesUID !== uid && intatto(), testo: barra() }
    if (state.layout === 'mpr') {
      exitMpr()
      await sleep(500)
    }
    return r
  }
  const conVolume = await prova(n - 1)
  if (cache.getVolumeLoadObject(volumeIdFor(uid))) cache.removeVolumeLoadObject(volumeIdFor(uid))
  const senzaVolume = await prova(n - 1)
  const lato = await prova(Math.max(righe, colonne) - 1)
  const alLimite = await prova(Math.max(righe, colonne, n))
  return banco.chiudi(
    [
      ['volume letto e ancora in memoria', letto && inCache, 'pre'],
      ['righe o colonne oltre il numero di immagini', Math.max(righe, colonne) > n, 'pre'],
      ['limite letto dalla scheda', vero >= 2048],
      ['volume in memoria rifiutato, riquadri intatti', conVolume.rifiutata],
      ['volume nuovo rifiutato, riquadri intatti', senzaVolume.rifiutata],
      ['i due numeri in barra', conVolume.testo.startsWith(`Troppe immagini per l'MPR: ${n}, il massimo è ${n - 1} (limite grafico di `)],
      ['righe o colonne oltre il limite rifiutate', lato.rifiutata && lato.testo.startsWith("Immagini troppo grandi per l'MPR")],
      ['al limite esatto si entra', !alLimite.rifiutata]
    ],
    { limiteDellaScheda: vero, n, righe, colonne, barra: conVolume.testo }
  )
}

let marca = 0
async function registroDi(f: () => Promise<void>): Promise<string[]> {
  const testo = `GPU-MARCA-${++marca}`
  await window.api.diagMark(testo)
  await f()
  await sleep(700)
  return (await window.api.autorunRegistro(testo)) ?? []
}

/**
 * `GPU-REGISTRO`: un ingresso scrive che cosa andrà alla scheda e, alla fine, il massimo di memoria del processo
 * grafico; otto contesti persi insieme sono una riga sola, e nessuna riga nomina il paziente o la serie.
 */
async function registro(ctx: Contesto): Promise<Esito> {
  const serie = await apriSerie(ctx)
  const uid = serie.seriesInstanceUID
  const ingresso = await registroDi(async () => {
    await enterMpr(uid)
    await waitVolumeLoaded(volumeIdFor(uid))
  })
  const insieme = async (tipo: Enums.Events): Promise<string[]> =>
    registroDi(async () => {
      for (let i = 0; i < 8; i++) triggerEvent(eventTarget, tipo, { renderingEngineId: 'prova', contextIndex: i })
    })
  const persi = await insieme(Enums.Events.WEBGL_CONTEXT_LOST)
  const ripresi = await insieme(Enums.Events.WEBGL_CONTEXT_RESTORED)
  // Le sole righe della 1.4.1: quella della passata di serie porta la descrizione dalla 1.0, per scelta.
  const righe = [...ingresso, ...persi, ...ripresi].filter((r) => /MPR-AMBIENTE|MPR-VOLUME|GRAFICA:|GPU-CONTESTO/.test(r))
  const ambiente = ingresso.filter((r) => r.includes('MPR-AMBIENTE'))
  const memoria = ingresso.filter((r) => r.includes("GRAFICA: memoria durante l'ingresso"))
  const picco = Number(/residente=(\d+)MB/.exec(memoria[0] ?? '')?.[1] ?? 0)
  const una = (r: string[], tag: string): boolean => r.filter((x) => x.includes(tag)).length === 1 && r.some((x) => x.includes(`${tag} contesti=8`))
  const studio = state.studies[0]
  const vietati = [studio?.patientName, studio?.patientId, serie.seriesDescription, uid].filter((x): x is string => !!x && x.length > 2)
  return banco.chiudi(
    [
      ['una riga MPR-AMBIENTE con volume, voxel e limite 3D', ambiente.length === 1 && /volume=\d+x\d+x\d+ voxel=\w+Array volumeMB=\d+ .*limite3D=\d+/.test(ambiente[0])],
      ['un massimo di memoria a lettura finita', memoria.length === 1 && picco > 0 && memoria[0].includes('esito=completato')],
      ['una riga dice il volume completo sulla scheda', ingresso.filter((r) => r.includes('MPR-VOLUME completo=sì mancanti=0')).length === 1],
      ['una riga per otto contesti persi', una(persi, 'GPU-CONTESTO-PERSO')],
      ['una riga per otto contesti ripristinati', una(ripresi, 'GPU-CONTESTO-RIPRISTINATO')],
      ['nessun dato del paziente né della serie', vietati.length >= 3 && !righe.some((r) => vietati.some((v) => r.includes(v)))]
    ],
    { picco, righe: righe.length, persi: persi.length }
  )
}

/** Esce dall'MPR e scioglie il volume: le immagini restano in memoria, e il rientro le rimanda tutte alla scheda. */
async function daCapo(uid: string): Promise<void> {
  if (state.layout === 'mpr') exitMpr()
  await sleep(300)
  if (cache.getVolumeLoadObject(volumeIdFor(uid))) cache.removeVolumeLoadObject(volumeIdFor(uid))
}

async function entraEAspetta(uid: string): Promise<boolean> {
  await enterMpr(uid)
  return state.mprSeriesUID === uid && (await waitVolumeLoaded(volumeIdFor(uid), 120000))
}

/**
 * `GPU-BLOCCHI`: il volume parte in almeno due blocchi, nessuno oltre 64 strati o 32 MB (uno strato solo può pesare di
 * più), mai uno mentre un altro è in volo, e fra tutti nessuno strato resta fuori.
 */
async function blocchi(ctx: Contesto): Promise<Esito> {
  const uid = (await apriSerie(ctx)).seriesInstanceUID
  const lettoPrima = await entraEAspetta(uid)
  await daCapo(uid)
  provaInvio.traccia = []
  const finito = await entraEAspetta(uid)
  const t = provaInvio.traccia
  provaInvio.traccia = null
  const n = cache.getVolume(volumeIdFor(uid))?.imageIds.length ?? 0
  const volte = new Array<number>(n).fill(0)
  for (const b of t) for (let i = b.primo; i < b.primo + b.strati; i++) volte[i]++
  const testo = await attendiBarra((b) => b.startsWith('MPR attiva'), 3000)
  return banco.chiudi(
    [
      ['immagini già in memoria', lettoPrima && n > MAX_STRATI, 'pre'],
      ['volume arrivato sulla scheda', finito && volumeSullaScheda(volumeIdFor(uid))],
      ['almeno due blocchi', t.length >= 2],
      ['nessuno oltre il massimo', t.every((b) => b.strati <= MAX_STRATI && (b.strati === 1 || b.byte <= MAX_BYTE))],
      ['mai due senza attesa in mezzo', t.every((b) => b.inVolo === 0)],
      ['nessuno strato fuori né mandato due volte', volte.every((v) => v === 1)],
      ['alla fine MPR attiva in barra', testo.startsWith('MPR attiva')]
    ],
    { n, blocchi: t.length, primi: t.slice(0, 3).map((b) => `${b.primo}+${b.strati}`), ripetuti: volte.filter((v) => v > 1).length, mai: volte.filter((v) => v === 0).length }
  )
}

/** I pixel dei tre piani, con l'assiale fermo sugli strati dati. */
async function fotografa(uid: string, strati: number[]): Promise<Uint8ClampedArray[]> {
  const volume = cache.getVolume(volumeIdFor(uid)) as Types.IImageVolume
  const vp = (id: string): Types.IVolumeViewport => getEngine().getViewport(id) as Types.IVolumeViewport
  const pixel = (id: string): Uint8ClampedArray => {
    const c = vp(id).getCanvas()
    return (c.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, c.width, c.height).data
  }
  await sleep(300)
  const foto = [pixel('mpr-sagittal'), pixel('mpr-coronal')]
  const [colonne, righe] = volume.dimensions
  for (const k of strati) {
    const assiale = vp('mpr-axial')
    const { focalPoint, position } = assiale.getCamera()
    const nuovo = volume.imageData?.indexToWorld([colonne / 2, righe / 2, k]) as Types.Point3
    if (!focalPoint || !position) throw new Error('camera senza fuoco')
    assiale.setCamera({ focalPoint: nuovo, position: nuovo.map((x, a) => x + position[a] - focalPoint[a]) as Types.Point3 })
    getEngine().renderViewports([...MPR_IDS])
    await sleep(250)
    foto.push(pixel('mpr-axial'))
  }
  return foto
}

/**
 * `GPU-FEDELTA`: gli stessi piani, dallo stesso volume, mandato prima come fa Cornerstone e poi a blocchi. Si guardano i
 * due strati a cavallo della prima frontiera, il primo e l'ultimo, oltre a sagittale e coronale.
 */
async function fedelta(ctx: Contesto): Promise<Esito> {
  const uid = (await apriSerie(ctx)).seriesInstanceUID
  provaInvio.comeLibreria = true
  const conLibreria = await entraEAspetta(uid)
  const n = cache.getVolume(volumeIdFor(uid))?.imageIds.length ?? 0
  await daCapo(uid)
  // A memoria già piena in tutti e due i casi: cambia solo l'invio.
  await entraEAspetta(uid)
  provaInvio.traccia = []
  const strati = [0, 63, 64, n - 1]
  const prima = await fotografa(uid, strati)
  const passatiDaNoi = provaInvio.traccia.length
  await daCapo(uid)
  provaInvio.comeLibreria = false
  const aBlocchi = await entraEAspetta(uid)
  const frontiera = provaInvio.traccia[1]?.primo ?? -1
  provaInvio.traccia = null
  const dopo = await fotografa(uid, strati)
  const diversi = prima.map((a, k) => {
    const b = dopo[k]
    if (a.length !== b.length) return -1
    let d = 0
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++
    return d
  })
  const uguali = (a: Uint8ClampedArray, b: Uint8ClampedArray): boolean => a.length === b.length && a.every((v, i) => v === b[i])
  return banco.chiudi(
    [
      ['i due invii sono arrivati in fondo', conLibreria && aBlocchi && passatiDaNoi === 0, 'pre'],
      ['le foto mostrano strati diversi', !uguali(prima[2], prima[3]) && !uguali(prima[3], prima[4]) && !uguali(prima[4], prima[5]), 'pre'],
      ['pixel identici sui tre piani', diversi.every((d) => d === 0)]
    ],
    { n, frontiera, diversi }
  )
}

/**
 * `GPU-PROGRESSIVO`: le immagini arrivano una alla volta, col cancello di `dicomfs://`, e una non arriva mai. Finché
 * mancano la barra non dice «MPR attiva»; alla fine dice quante ne mancano, e il volume non passa per intero.
 */
async function progressivo(ctx: Contesto): Promise<Esito> {
  const serie = await apriSerie(ctx)
  const uid = serie.seriesInstanceUID
  // Un primo ingresso legge la geometria: da qui in poi si aspettano solo le letture del volume.
  await entraEAspetta(uid)
  await daCapo(uid)
  const ids = immaginiMpr(getSeries(uid) ?? serie)
  cache.purgeCache()
  dimenticaIdDati(ids, [volumeIdFor(uid)])
  wadouri.dataSetCacheManager.purge()
  type Stato = { trattenute: Array<{ percorso: string }> }
  const ferme = async (): Promise<string[]> => ((await window.api.autorunCancello('stato')) as Stato).trattenute.map((r) => r.percorso)
  await window.api.autorunCancello('on')
  const ingresso = enterMpr(uid)
  let rilasciate = 0
  let attivaPrima = false
  let aMeta = false
  const meta = Math.floor(ids.length / 2)
  for (let i = 0; i < 600 && rilasciate < ids.length - 5; i++) {
    for (const p of await ferme()) {
      // L'ultima in attesa per prima: gli strati non arrivano in fila.
      await window.api.autorunCancello(`rilascia:${p}`)
      rilasciate++
    }
    await sleep(25)
    attivaPrima ||= barra().startsWith('MPR attiva')
    aMeta ||= rilasciate >= meta && tentativoInCorso()
  }
  await ingresso
  for (let i = 0; i < 200 && (await ferme()).length === 0; i++) await sleep(25)
  // Un altro messaggio non resta sopra il caricamento: dopo un po' la barra torna a dirlo.
  setStatus('prova informativa')
  const coperta = barra() === 'prova informativa'
  const caricamento = (await attendiBarra((b) => b.startsWith('Caricamento volume MPR'), 11_000)).startsWith('Caricamento volume MPR')
  const fallite = (await ferme()).length
  await window.api.autorunCancello('rifiuta')
  await waitVolumeLoaded(volumeIdFor(uid))
  const testo = await attendiBarra((b) => b.startsWith('MPR incompleta'), 5000)
  const inMemoria = ids.filter((id) => cache.isLoaded(id)).length
  return banco.chiudi(
    [
      ['almeno una lettura fallita', fallite > 0 && inMemoria < ids.length && inMemoria > meta, 'pre'],
      ['a metà lettura l\'ingresso è ancora aperto', aMeta],
      ['nessuna «MPR attiva» prima della fine', !attivaPrima],
      ['il caricamento torna in barra dopo un altro messaggio', coperta && caricamento],
      ['la barra dice quante immagini mancano', testo.startsWith('MPR incompleta') && testo.includes(` ${ids.length - inMemoria} immagin`) && testo.includes(`su ${ids.length}`)],
      ['il volume non passa per completo', !volumeSullaScheda(volumeIdFor(uid))],
      ['niente in volo', inviiInVolo() === 0]
    ],
    { immagini: ids.length, rilasciate, fallite, inMemoria, barra: testo }
  )
}

/**
 * `GPU-RACCOLTA`: con le immagini che arrivano una alla volta gli strati si raccolgono, e i blocchi sono pochi; con una
 * lettura ferma quelli già letti arrivano lo stesso sulla scheda; alla fine c'è tutto.
 */
async function raccolta(ctx: Contesto): Promise<Esito> {
  const serie = await apriSerie(ctx)
  const uid = serie.seriesInstanceUID
  await entraEAspetta(uid)
  await daCapo(uid)
  const ids = immaginiMpr(getSeries(uid) ?? serie)
  cache.purgeCache()
  dimenticaIdDati(ids, [volumeIdFor(uid)])
  wadouri.dataSetCacheManager.purge()
  type Stato = { trattenute: Array<{ percorso: string }> }
  const ferme = async (): Promise<string[]> => ((await window.api.autorunCancello('stato')) as Stato).trattenute.map((r) => r.percorso)
  await window.api.autorunCancello('on')
  provaInvio.traccia = []
  const inizio = performance.now()
  const ingresso = enterMpr(uid)
  const lette = (): number => ids.filter((id) => cache.isLoaded(id)).length
  // Una alla volta, contando i file diversi. Alla fine ne restano fuori due: la prima immagine, chiesta già per far
  // nascere il volume, si richiede per ultima.
  const passati = new Set<string>()
  for (let i = 0; i < 1200 && passati.size < ids.length - 1; i++) {
    const [p] = await ferme()
    if (p) {
      await window.api.autorunCancello(`rilascia:${p}`)
      passati.add(p)
    }
    await sleep(15)
  }
  await ingresso
  const durata = performance.now() - inizio
  // Una lettura resta ferma: gli strati già letti non devono aspettarla.
  for (let i = 0; i < 100 && (lette() < ids.length - 2 || statoInvio(volumeIdFor(uid))?.inCorso !== false); i++) await sleep(30)
  const s = statoInvio(volumeIdFor(uid))
  const fermi = { lette: lette(), inCorso: s?.inCorso, mancanti: s?.mancanti, lettura: tentativoInCorso() }
  const inLettura = provaInvio.traccia.filter((b) => b.inLettura).length
  await window.api.autorunCancello('rilascia')
  const finito = await waitVolumeLoaded(volumeIdFor(uid))
  const t = provaInvio.traccia
  provaInvio.traccia = null
  const massimo = 3 + Math.ceil(durata / RACCOLTA_MS) + Math.ceil(ids.length / MAX_STRATI)
  return banco.chiudi(
    [
      ['le immagini sono arrivate una alla volta', fermi.lette >= ids.length - 2 && fermi.lette < ids.length && ids.length > MAX_STRATI && fermi.lettura, 'pre'],
      ['pochi blocchi a lettura in corso', inLettura > 0 && inLettura <= massimo],
      ['con una lettura ferma gli altri strati sono arrivati', fermi.inCorso === false && fermi.mancanti === ids.length - fermi.lette],
      ['alla fine il volume è completo', finito && volumeSullaScheda(volumeIdFor(uid))],
      ['nessun blocco oltre il massimo né sovrapposto', t.every((b) => b.strati <= MAX_STRATI && b.inVolo === 0)]
    ],
    { immagini: ids.length, passati: passati.size, durata: Math.round(durata), inLettura, massimo, blocchi: t.length, fermi }
  )
}

/** Come `entraEAspetta`, ma a rimedio spento non arriva mai in fondo: attesa breve, e nessuna riga di `WAIT-VOLUME`. */
async function rientra(uid: string): Promise<boolean> {
  if (!provaInvio.senzaAnnullo) return entraEAspetta(uid)
  await enterMpr(uid)
  for (let i = 0; i < 100 && !volumeSullaScheda(volumeIdFor(uid)); i++) await sleep(30)
  return volumeSullaScheda(volumeIdFor(uid))
}

/**
 * `GPU-ANNULLA`: si esce mentre un blocco aspetta la scheda, in tre modi: uscita, un'altra serie, «Chiudi». Non restano
 * né timer né segnali, la barra non annuncia l'MPR lasciata, il volume a metà non resta e il rientro arriva in fondo.
 */
async function annulla(ctx: Contesto): Promise<Esito> {
  const serie = await apriSerie(ctx)
  const uid = serie.seriesInstanceUID
  await entraEAspetta(uid)
  await daCapo(uid)
  const ids = immaginiMpr(getSeries(uid) ?? serie)
  const inAttesa = async (): Promise<boolean> => {
    provaInvio.trattieni = true
    await enterMpr(uid)
    for (let i = 0; i < 100 && inviiInVolo() === 0; i++) await sleep(20)
    return inviiInVolo() >= 1 && tentativoInCorso()
  }
  const vuoto = async (): Promise<boolean> => {
    await sleep(400)
    return inviiInVolo() === 0 && !barra().startsWith('MPR attiva')
  }
  const attesa1 = await inAttesa()
  exitMpr()
  const uscita = await vuoto()
  const volumeTolto = cache.getVolume(volumeIdFor(uid)) === undefined
  const immaginiRimaste = ids.every((id) => cache.isLoaded(id))
  provaInvio.trattieni = false
  const rientro = await rientra(uid)
  const attiva = (await attendiBarra((b) => b.startsWith('MPR attiva'), 3000)).startsWith('MPR attiva')

  await daCapo(uid)
  const altra = ctx.dir2 ? await openPath(ctx.dir2).then(() => [...state.seriesByUID.values()].find((s) => s.seriesInstanceUID !== uid && s.isVolumetric && s.complete)) : undefined
  const attesa2 = await inAttesa()
  provaInvio.trattieni = false
  const cambio = altra ? await rientra(altra.seriesInstanceUID) : false
  const soloAltra = altra !== undefined && state.mprSeriesUID === altra.seriesInstanceUID && cache.getVolume(volumeIdFor(uid)) === undefined && inviiInVolo() === 0
  await daCapo(altra?.seriesInstanceUID ?? uid)

  const attesa3 = await inAttesa()
  await closeAll()
  const chiusura = await vuoto()
  const tenuti = inviiTenuti()
  provaInvio.trattieni = false
  return banco.chiudi(
    [
      ['un blocco in attesa ogni volta', attesa1 && attesa2 && attesa3, 'pre'],
      ['una seconda serie volumetrica', altra !== undefined, 'pre'],
      ['uscita: niente timer né segnali', uscita],
      ['uscita: volume tolto, immagini in memoria', volumeTolto && immaginiRimaste],
      ['rientro fino in fondo', rientro && attiva],
      ['cambio di serie: resta solo la nuova', cambio && soloAltra],
      ['«Chiudi»: niente timer né segnali', chiusura],
      ['«Chiudi»: nessun invio tenuto in memoria', tenuti === 0]
    ],
    { inVolo: inviiInVolo(), tenuti }
  )
}

/**
 * `GPU-SCADENZA`: la scheda non risponde, o non dà il segnale. L'invio si ferma, si torna alle pile con le immagini di
 * prima, la barra lo dice, e quando la scheda risponde di nuovo l'MPR funziona.
 */
async function scadenza(ctx: Contesto): Promise<Esito> {
  const uid = (await apriSerie(ctx)).seriesInstanceUID
  await entraEAspetta(uid)
  await daCapo(uid)
  const prova = async (guasto: 'trattieni' | 'fenceNulla'): Promise<{ pile: boolean; detto: boolean; righe: string[] }> => {
    provaInvio.scadenzaMs = 200
    provaInvio[guasto] = true
    const righe = await registroDi(async () => {
      await enterMpr(uid)
      await attendiBarra((b) => b.startsWith('MPR interrotta') || b.startsWith('MPR attiva'), 5000)
    })
    provaInvio[guasto] = false
    provaInvio.scadenzaMs = SCADENZA_MS
    await sleep(300)
    const vp = getEngine().getViewport('vp-1') as Types.IStackViewport | undefined
    return {
      pile: state.layout === '1x1' && state.assignments.get('vp-1') === uid && (vp?.getImageIds().length ?? 0) > 0,
      detto: barra() === 'MPR interrotta: la scheda video non risponde. Le immagini restano consultabili',
      righe: righe.filter((r) => r.includes('MPR-INTERROTTA'))
    }
  }
  const muta = await prova('trattieni')
  await daCapo(uid)
  const senzaSegnale = await prova('fenceNulla')
  const superstiti = inviiInVolo()
  await daCapo(uid)
  const dopo = await entraEAspetta(uid)
  return banco.chiudi(
    [
      ['scheda muta: torna alle pile e lo dice', muta.pile && muta.detto],
      ['segnale nullo: torna alle pile e lo dice', senzaSegnale.pile && senzaSegnale.detto],
      ['il motivo nel registro, una volta', muta.righe.length === 1 && muta.righe[0].includes('motivo=scadenza') && senzaSegnale.righe.length === 1 && senzaSegnale.righe[0].includes('motivo=fence')],
      ['niente in volo', superstiti === 0],
      ['poi l\'MPR funziona', dopo && volumeSullaScheda(volumeIdFor(uid))]
    ],
    { muta: muta.detto, senzaSegnale: senzaSegnale.detto }
  )
}

/**
 * `GPU-BARRA`: mentre una serie si legge, la sua barra sta davanti a un messaggio informativo, non a un avviso né a
 * «Lettura di … per la ricostruzione»; a lettura finita il messaggio informativo torna. Le letture si tengono ferme col cancello.
 */
async function barraLettura(ctx: Contesto): Promise<Esito> {
  const slot = (): string | undefined => document.getElementById('status-slot')?.dataset.mode
  const leggeva = (): boolean => state.seriesLoad !== null && document.getElementById('series-progress')?.hidden === false
  await openPath(ctx.dir)
  const uid = biggestSeries(0)
  if (!uid) throw new Error('nessuna serie in testdata/')
  await window.api.autorunCancello('on')
  const mostra = showSeriesInViewport('vp-1', uid)
  // La passata comincia a prima immagine mostrata: si lascia passare ciò che arriva finché non parte.
  for (let i = 0; i < 100 && !leggeva(); i++) {
    const { trattenute } = (await window.api.autorunCancello('stato')) as { trattenute: Array<{ percorso: string }> }
    for (const r of trattenute) await window.api.autorunCancello(`rilascia:${r.percorso}`)
    await sleep(30)
  }
  setStatus('prova informativa')
  const informativo = { legge: leggeva(), slot: slot(), testo: barra() }
  setStatus('prova di avviso', 'warn')
  const avviso = { legge: leggeva(), slot: slot() }
  setStatus('prova di ingresso', 'info', true)
  const ingresso = { legge: leggeva(), slot: slot() }
  setStatus('prova informativa')
  await window.api.autorunCancello('rilascia')
  await mostra
  for (let i = 0; i < 400 && leggeva(); i++) await sleep(20)
  const dopo = { legge: leggeva(), slot: slot(), testo: barra() }
  return banco.chiudi(
    [
      ['la serie era in lettura', informativo.legge && avviso.legge && ingresso.legge, 'pre'],
      ['lettura finita entro la durata del messaggio', !dopo.legge && dopo.testo === 'prova informativa', 'pre'],
      ['la lettura davanti al messaggio informativo', informativo.slot === 'progress' && informativo.testo === 'prova informativa'],
      ["l'avviso davanti alla lettura", avviso.slot === 'msg'],
      ["il messaggio dell'MPR davanti alla lettura", ingresso.slot === 'msg'],
      ['a lettura finita il messaggio torna', dopo.slot === 'msg']
    ],
    { informativo, avviso, ingresso, dopo }
  )
}

/**
 * `GPU-SERIE-CRESCIUTA`: si rientra mentre il volume di prima sta ancora nascendo, e intanto la serie ha più immagini. Il
 * volume dev'essere quello di tutte: Cornerstone restituisce la costruzione già cominciata.
 */
async function serieCresciuta(ctx: Contesto): Promise<Esito> {
  const serie = await apriSerie(ctx)
  const uid = serie.seriesInstanceUID
  await entraEAspetta(uid)
  await daCapo(uid)
  const viva = getSeries(uid) ?? serie
  const ids = immaginiMpr(viva)
  const tratto = viva.mprTratto
  cache.purgeCache()
  dimenticaIdDati(ids, [volumeIdFor(uid)])
  wadouri.dataSetCacheManager.purge()
  await window.api.autorunCancello('on')
  viva.mprTratto = { inizio: 0, quante: ids.length - 10 }
  const primo = enterMpr(uid)
  await sleep(500)
  const nasce = cache.getVolumeLoadObject(volumeIdFor(uid)) !== undefined && cache.getVolume(volumeIdFor(uid)) === undefined
  exitMpr()
  if (tratto) viva.mprTratto = tratto
  else delete viva.mprTratto
  const secondo = enterMpr(uid)
  await sleep(200)
  await window.api.autorunCancello('rilascia')
  await Promise.all([primo, secondo])
  const testo = await attendiBarra((b) => b.startsWith('MPR attiva') || b.startsWith('MPR incompleta'), 20_000)
  const immagini = cache.getVolume(volumeIdFor(uid))?.imageIds.length
  return banco.chiudi(
    [
      ["il primo volume stava nascendo", nasce, 'pre'],
      ['il volume ha tutte le immagini', immagini === ids.length],
      ['e arriva in fondo', testo.startsWith('MPR attiva') && volumeSullaScheda(volumeIdFor(uid))]
    ],
    { attese: ids.length, immagini, testo }
  )
}

export async function scenarioGpu(ctx: Contesto): Promise<void> {
  await closeAll()
  await sleep(300)
  await banco.passo('GPU-LIMITE3D', 'serie oltre il limite della scheda rifiutata prima di smontare i riquadri', () => limite3D(ctx))
  await banco.rosso({
    tag: 'GPU-ROSSO-LIMITE3D',
    nomeManopola: 'senzaLimite3D',
    attesi: ['volume in memoria rifiutato', 'volume nuovo rifiutato'],
    f: () => limite3D(ctx)
  })
  await banco.passo('GPU-REGISTRO', 'ingresso, memoria del processo grafico e contesti persi nel registro', () => registro(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-REGISTRO', nomeManopola: 'senzaRaccolta', attesi: ['una riga per otto contesti persi'], f: () => registro(ctx) })
  await banco.passo('GPU-BLOCCHI', 'il volume va alla scheda a blocchi, uno alla volta', () => blocchi(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-BLOCCHI', nomeManopola: 'senzaAttesa', attesi: ['mai due senza attesa'], f: () => blocchi(ctx) })
  await banco.passo('GPU-FEDELTA', "gli stessi pixel dell'invio di Cornerstone, anche alle frontiere fra blocchi", () => fedelta(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-FEDELTA', nomeManopola: 'sfasati', attesi: ['pixel identici sui tre piani'], f: () => fedelta(ctx) })
  await banco.passo('GPU-PROGRESSIVO', 'immagini in ritardo e una fallita: nessun falso completamento', () => progressivo(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-PROGRESSIVO', nomeManopola: 'soloLetto', attesi: ['la barra dice quante', 'il volume non passa'], f: () => progressivo(ctx) })
  await banco.passo('GPU-ANNULLA', 'uscita, altra serie e «Chiudi» mentre la scheda lavora', () => annulla(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-ANNULLA', nomeManopola: 'senzaAnnullo', attesi: ['uscita: niente timer'], f: () => annulla(ctx) })
  await banco.passo('GPU-SCADENZA', "la scheda non risponde: l'invio si ferma e tornano le pile", () => scadenza(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-SCADENZA', nomeManopola: 'prosegue', attesi: ['scheda muta: torna alle pile'], f: () => scadenza(ctx) })
  await banco.passo('GPU-RACCOLTA', 'a lettura in corso gli strati si raccolgono in blocchi, senza lasciarne indietro', () => raccolta(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-RACCOLTA', nomeManopola: 'senzaRaccoltaStrati', attesi: ['pochi blocchi'], f: () => raccolta(ctx) })
  await banco.passo('GPU-SERIE-CRESCIUTA', 'rientro con più immagini mentre il volume di prima nasce', () => serieCresciuta(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-SERIE-CRESCIUTA', nomeManopola: 'senzaRifare', attesi: ['il volume ha tutte'], f: () => serieCresciuta(ctx) })
  await banco.passo('GPU-BARRA', 'la lettura di una serie non resta coperta da un messaggio informativo', () => barraLettura(ctx))
  await banco.rosso({ tag: 'GPU-ROSSO-BARRA', nomeManopola: 'senzaPrecedenza', attesi: ['la lettura davanti'], f: () => barraLettura(ctx) })
  await banco.passo('GPU-CADUTA', 'il processo grafico cade: riquadri, miniature e misure tornano com\'erano', cade(() => caduta(ctx, banco.chiudi)))
  await banco.rosso({ tag: 'GPU-ROSSO-CADUTA', nomeManopola: 'senzaRecupero', attesi: ['i due riquadri', 'la barra lo dice', 'le miniature tornano', 'a scheda caduta'], f: cade(() => caduta(ctx, banco.chiudi)) })
  await banco.passo('GPU-CADUTA-MPR', 'il processo grafico cade in MPR: tornano le pile, e non si rientra da soli', cade(() => cadutaMpr(ctx, banco.chiudi)))
  await banco.rosso({ tag: 'GPU-ROSSO-CADUTA-MPR', nomeManopola: 'senzaRecupero', attesi: ['in lettura: tornano', 'completo: tornano'], f: cade(() => cadutaMpr(ctx, banco.chiudi)) })
  await banco.passo('GPU-CADUTA-INTRECCI', 'studio chiuso, «Chiudi» o un\'altra caduta durante il recupero', cade(() => cadutaIntrecci(ctx, banco.chiudi)))
  await banco.rosso({ tag: 'GPU-ROSSO-CADUTA-INTRECCI', nomeManopola: 'senzaPotatura', attesi: ['«Chiudi»: niente ricompare'], f: cade(() => cadutaIntrecci(ctx, banco.chiudi)) })
  await banco.passo('GPU-CADUTA-RIPETUTA', 'tre cadute: due riprese, poi ci si ferma; nessun contesto in più', cade(() => cadutaRipetuta(ctx, banco.chiudi)))
  await banco.rosso({ tag: 'GPU-ROSSO-CADUTA-RIPETUTA', nomeManopola: 'senzaRilascio', attesi: ['i contesti vivi'], f: cade(() => cadutaRipetuta(ctx, banco.chiudi)) })
}
