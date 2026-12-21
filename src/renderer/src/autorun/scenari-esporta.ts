// L'esportazione di uno studio in una cartella con DICOMDIR. Passi `ESPORTA-*` e controlli negativi
// `ESPORTA-ROSSO-*`: ognuno comincia e finisce ad app vuota, esporta con `exportStudy` (come fa il pannello
// dell'esportazione) in una destinazione **nuova per ogni passo**, con un file sentinella estraneo, e a fine
// corsa guarda l'**intera** destinazione.
//
// Il renderer è in sandbox e non ha il disco: la destinazione, la sua ispezione, le copie delle sorgenti da
// alterare e lo script Python passano da `window.api.autorunEsporta` (`main/esporta-prova.ts`). Le
// manopole dell'esportazione hanno il prefisso `esporta.` (`senzaMotivo` esiste anche nella guardia
// della 1.3.8); `destinazioneEsporta`, `alteraDestinazione` e `senzaAccumulo` (guardia) no.
//
// Formato delle righe d'esito, lo stesso dei passi della 1.3.8, fisso perché il verificatore le
// confronta alla lettera: `TAG: <che cosa>[ — non superati: a; b][ — precondizioni mancate: p] (OK|FALLITO)`.
// Un rosso è una riga `ESPORTA-ROSSO-X: con <manopola> «controllo» fallisce (OK)`: l'OK dice che il
// controllo atteso è fallito davvero, con le precondizioni soddisfatte.
import { cache } from '@cornerstonejs/core'
import { closeAll, closeStudy, esportazionePossibile, exportStudy, ingressoAmmesso, openPath } from '../app'
import { esportazione } from '../viewer/esporta'
import { chiaveDocumento, costruisciVoci, riepilogoEsito, selezioneIntera } from '../viewer/esporta-calcolo'
import { statoProtocollo } from '../viewer/protocollo'
import { avvisoFissoAttuale, clearStatus, emit, impostaAvvisoFisso, setStatus, state, togliAvvisoFisso } from '../viewer/state'
import type { EventoEsportazioneId } from '../../../shared/esportazione'
import type { StudyInfo } from '../types'
import type { Contesto } from './contesto'
import { setTheme } from '../ui/theme'
import { t } from '../../../shared/testi'
import { creaBanco, type Controlli, type Esito } from './banco'
import { shot, sleep } from './util'

// Il banco dei passi è in `banco.ts`: qui le precondizioni mancate stanno a parte dai `mancati`, e la
// riga d'esito le dice. La pulizia dei passi (`riportaAZero`) e la manopola stanno più sotto.
const banco = creaBanco({
  precondizioniFraMancati: false,
  ripulisci: () => riportaAZero().catch((err) => console.log(`misura ESPORTA-PULIZIA: ${String(err)}`)),
  // Un nome può unire più manopole con `+`: si accendono e si spengono nell'ordine in cui sono scritte.
  imposta: async (nome, valore) => {
    for (const m of nome.split('+')) await manopola(m, valore)
  },
  chiudiTuttoDopoRosso: false
})
const { chiudi: chiudiControlli, guasto, passo } = banco
export const filtraPassiEsporta = banco.filtra

// ---------------------------------------------------------------------------------------------
// Aiuti

async function finche(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const t0 = performance.now()
  while (performance.now() - t0 < ms) {
    if (await cond()) return true
    await sleep(15)
  }
  return false
}

const cancello = (cmd: string, nome?: string): Promise<unknown> => window.api.autorunCancello(cmd, nome)

/** Il disco dell'autorun (`main/esporta-prova.ts`): destinazioni, ispezioni, copie, script Python. */
const disco = async <T>(cmd: string, ...args: unknown[]): Promise<T> => {
  try {
    return (await window.api.autorunEsporta(cmd, ...args)) as T
  } catch (err) {
    // Il comando che ha rigettato, con il primo argomento (un percorso della base, mai dati del paziente).
    throw new Error(`disco ${cmd}(${String(args[0]).slice(-60)}): ${String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')}`)
  }
}

interface VoceElenco {
  rel: string
  tipo: 'file' | 'cartella' | 'collegamento'
  byte: number
  sha: string
}
interface Ispezione {
  voci: VoceElenco[]
  sentinellaIntatta: boolean
  soloSentinella: boolean
  altri: string[]
}
const ispeziona = (dest: string): Promise<Ispezione> => disco<Ispezione>('ispeziona', dest)

/** I cancelli dell'esportazione: tutti rilasciati a fine passo, qualunque cosa sia successa. */
const CANCELLI_ESPORTA = [
  'esporta-dialogo',
  'esporta-sorgente-realpath',
  'esporta-sorgente-stat',
  'esporta-lettura',
  'esporta-lettura-pezzo',
  'esporta-realpath',
  'esporta-stat',
  'esporta-elenca',
  'esporta-mkdir',
  'esporta-apri-wx',
  'esporta-apri-r',
  'esporta-fh-stat',
  'esporta-fh-write',
  'esporta-fh-sync',
  'esporta-fh-close',
  'esporta-unlink',
  'esporta-rmdir',
  'esporta-rename'
]
/** Gli altri cancelli che i passi di questo scenario accendono (ingressi, chiusure, gestore). */
const CANCELLI_ALTRI = [
  'trascinamento-stat',
  'apri-cd',
  'scan-start',
  'close-all-prima',
  'close-all-dopo',
  'close-study',
  'close-study-dopo',
  'dicomfs',
  'dicomfs-lettura',
  'dicomfs-pezzo'
]

/** Le manopole dell'esportazione (con il prefisso) e la guardia: tutte spente a fine passo. */
const MANOPOLE_ESPORTA = [
  'senzaIdentita',
  'senzaSop',
  'senzaMotivo',
  'senzaPrecedenza',
  'senzaPrivato',
  'senzaVolumeDestinazione',
  'senzaVolumeDopoCreazione',
  'senzaRealpathProvvisoria',
  'senzaRealpath',
  'senzaPulizia',
  'senzaLunghezza',
  'senzaVerificatore',
  'senzaElencoProvvisoria',
  'senzaAnonimo',
  'senzaCensito',
  'senzaRiserva',
  'senzaIngressi',
  'senzaRifiutoIngressi'
]

/** Accende o spegne una manopola: quelle dell'esportazione col prefisso, `senzaAccumulo` e le due di scena senza. */
async function manopola(nome: string, valore: boolean): Promise<void> {
  const chiamata = MANOPOLE_ESPORTA.includes(nome) ? `esporta.${nome}` : nome
  if (!(await window.api.autorunManopola(chiamata, valore))) throw new Error(`manopola sconosciuta: ${nome}`)
}

/** La cartella di prova `nome` di `testdata-esporta/` (`npm run make-testdata-chiusura`). */
const radiceDi = (ctx: Contesto, nome: string): string => `${ctx.dir.replace(/testdata$/, 'testdata-esporta')}/${nome}`
const coppiaDi = (ctx: Contesto): string => ctx.dir.replace(/testdata$/, 'testdata-coppia')
// Gli studi della coppia (`scenari-chiusura-studio.ts`).
const UID_COPPIA = '1.2.826.0.1.3680043.9999.8'
const STUDIO_X = `${UID_COPPIA}.1.1`
const STUDIO_Y = `${UID_COPPIA}.2.1`

/** Lo studio aperto da una cartella: quello con un'istanza o un referto sotto `dir`. */
const studioDi = (dir: string): StudyInfo | undefined =>
  state.studies.find(
    (s) => s.series.some((se) => se.instances.some((i) => i.filePath.startsWith(dir + '/'))) || s.documenti.some((d) => d.filePath.startsWith(dir + '/'))
  )

/** I file dello studio, uno per percorso (un multiframe ha un'istanza per frame e un file solo). */
function fileDello(studio: StudyInfo): string[] {
  return [...new Set([...studio.series.flatMap((s) => s.instances.map((i) => i.filePath)), ...studio.documenti.map((d) => d.filePath)])]
}

/** Apre la cartella come una scelta dell'utente e aspetta che lo studio sia esportabile. */
async function apriRadice(dir: string): Promise<StudyInfo | undefined> {
  await openPath(dir)
  const studio = studioDi(dir)
  if (studio) await finche(() => esportazionePossibile(studio).possibile, 8000)
  return studio
}

/** Una destinazione nuova con la sola sentinella. */
const nuovaDestinazione = (tag: string): Promise<string> => disco<string>('nuova', tag)

/** L'id dell'ultima esportazione avviata: serve a chiedere al main l'esito quando lo studio è sparito e il controllo ha già azzerato la vista. */
let ultimoId: string | null = null

/**
 * L'esito terminale, o `null` se non arriva entro `ms`. Con lo studio chiuso (`studio-chiuso`, «Chiudi») il controllo del
 * renderer toglie il riepilogo appena arriva l'esito, e la vista non lo mostra più: lo si chiede allora al main, che lo tiene
 * fino all'esportazione successiva.
 */
async function terminale(ms = 30_000): Promise<EventoEsportazioneId | null> {
  let trovato: EventoEsportazioneId | null = null
  await finche(async () => {
    const v = esportazione.vista()
    if (v.fase === 'terminata' && v.evento?.esito !== undefined) {
      trovato = v.evento
      return true
    }
    if (ultimoId !== null && v.fase !== 'avvio') {
      const ev = await window.api.exportStato(ultimoId)
      if (ev?.esito !== undefined) {
        trovato = ev
        return true
      }
    }
    return false
  }, ms)
  return trovato
}

/** Nota l'id dell'esportazione appena riservata (la vista lo porta nell'evento). */
const annotaId = (): void => {
  ultimoId = esportazione.vista().evento?.id ?? ultimoId
}

interface Corsa {
  evento: EventoEsportazioneId | null
  dest: string
  ispezione: Ispezione
}

/** Un'esportazione dal clic all'esito, nella destinazione `dest` (nuova se non data). */
async function esporta(studio: StudyInfo, opzioni: { dest?: string; tag?: string; selezione?: Parameters<typeof exportStudy>[1] } = {}): Promise<Corsa> {
  const dest = opzioni.dest ?? (await nuovaDestinazione(opzioni.tag ?? 'prova'))
  esportazione.chiudiRiepilogo()
  await window.api.autorunManopola('destinazioneEsporta', dest)
  ultimoId = null
  await exportStudy(studio, opzioni.selezione ?? selezioneIntera(studio))
  annotaId()
  const evento = await terminale()
  return { evento, dest, ispezione: await ispeziona(dest) }
}

const esitoDi = (c: { evento: EventoEsportazioneId | null }): string => {
  const e = c.evento?.esito
  return e === undefined ? 'nessuno' : e.tipo === 'interrotta' ? `interrotta/${e.motivo ?? '?'}` : e.tipo
}

/** La sola cartella pubblicata nella destinazione, oltre alla sentinella. */
const cartellaPubblicata = (c: Corsa): string | undefined => c.ispezione.voci.find((v) => v.tipo === 'cartella' && !v.rel.includes('/'))?.rel

/** Un cancello ha qualcuno fermo. */
const trattenuto = (nome: string, ms = 15_000): Promise<boolean> =>
  finche(async () => ((await cancello('stato', nome)) as { inAttesa: number }).inAttesa > 0, ms)

/** Nessun cancello dell'esportazione ha più qualcuno fermo: l'I/O è sbloccato. */
async function ioSbloccato(): Promise<boolean> {
  for (const nome of CANCELLI_ESPORTA) {
    if (((await cancello('stato', nome)) as { inAttesa: number }).inAttesa > 0) return false
  }
  return true
}

// ---------------------------------------------------------------------------------------------
// Passi

/**
 * `ESPORTA-STUDIO`: lo studio intero di `testdata-esporta/studio` (due serie, un multiframe, un referto)
 * in una destinazione nuova. Conclusa; la sola cartella pubblicata oltre alla sentinella; i file
 * esportati sono quelli di partenza, byte per byte (confronto delle impronte); lo script Python non
 * trova discordanze; dopo «Chiudi» la cartella esportata si riapre dal DICOMDIR, con lo stesso studio e
 * lo stesso insieme di SOP.
 */
async function controlloStudio(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const sorgenti = fileDello(studio)
  const sopPrima = new Set(studio.series.flatMap((s) => s.instances.map((i) => i.sopInstanceUID ?? '')))
  const serie = studio.series.length
  const frame = studio.series.reduce((n, s) => n + s.instances.length, 0)
  const c = await esporta(studio, { tag: 'studio' })
  const nome = cartellaPubblicata(c)
  const e = c.evento?.esito
  const dentro = nome === undefined ? [] : await disco<VoceElenco[]>('elenco', `${c.dest}/${nome}`)
  const file = dentro.filter((v) => v.tipo === 'file' && v.rel !== 'DICOMDIR')
  const impronteSorgenti = (await disco<string[]>('impronte', sorgenti)).sort()
  const python = nome === undefined ? { codice: -2, uscita: '' } : await disco<{ codice: number; uscita: string }>('python', `${c.dest}/${nome}`)

  // «Chiudi» e la riapertura della cartella esportata.
  await closeAll()
  const riaperta = nome === undefined ? undefined : await apriRadice(`${c.dest}/${nome}`)
  const messaggio = document.getElementById('status-msg')?.textContent ?? ''
  const sopDopo = new Set((riaperta?.series ?? []).flatMap((s) => s.instances.map((i) => i.sopInstanceUID ?? '')))
  const stessiSop = sopDopo.size === sopPrima.size && [...sopPrima].every((s) => sopDopo.has(s))

  return chiudiControlli(
    [
      ['lo studio ha due serie, un multiframe e un referto', serie === 3 && frame === 6 + 4 + 3 && studio.documenti.length === 1 && sorgenti.length === 12, 'pre'],
      ['esportazione conclusa', e?.tipo === 'conclusa'],
      ['nome della cartella nel formato COGNOME_Nome_data_ora', nome !== undefined && /^[A-Za-z0-9]+_[A-Za-z0-9]+_\d{4}-\d{2}-\d{2}_\d{4}(_|$)/.test(nome)],
      ['nella destinazione la sentinella intatta e la sola cartella esportata', c.ispezione.sentinellaIntatta && c.ispezione.altri.length === dentro.length + 1],
      ['DICOMDIR e dodici file con i loro nomi', dentro.some((v) => v.rel === 'DICOMDIR' && v.tipo === 'file') && file.length === sorgenti.length],
      ['file esportati identici a quelli di partenza, byte per byte', JSON.stringify(file.map((v) => v.sha).sort()) === JSON.stringify(impronteSorgenti)],
      ['lo script Python non trova discordanze', python.codice === 0],
      ['la cartella esportata si riapre dal DICOMDIR', riaperta !== undefined && messaggio.includes('dal DICOMDIR')],
      ['stesso studio e stesso insieme di SOP alla riapertura', riaperta?.studyInstanceUID === studio.studyInstanceUID && stessiSop],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esito: esitoDi(c), evento: c.evento && { fatti: c.evento.fatti, totale: c.evento.totale, illeggibili: c.evento.illeggibili, nonRapp: c.evento.nonRappresentabili, fase: c.evento.fase }, studio: { serie, frame, documenti: studio.documenti.length, sorgenti: sorgenti.length }, nome, file: file.length, python: python.codice === 0 ? 'ok' : python.uscita, messaggio, sop: [sopPrima.size, sopDopo.size] }
  )
}

/** Ciò che una corsa conclusa ha lasciato nella cartella pubblicata: l'elenco, i file senza il DICOMDIR e lo script Python. */
interface Pubblicata {
  nome: string | undefined
  voci: VoceElenco[]
  file: VoceElenco[]
  dicomdir: boolean
  python: { codice: number; uscita: string }
}
async function cartellaDi(c: Corsa): Promise<Pubblicata> {
  const nome = cartellaPubblicata(c)
  if (nome === undefined) return { nome, voci: [], file: [], dicomdir: false, python: { codice: -2, uscita: '' } }
  const voci = await disco<VoceElenco[]>('elenco', `${c.dest}/${nome}`)
  return {
    nome,
    voci,
    file: voci.filter((v) => v.tipo === 'file' && v.rel !== 'DICOMDIR'),
    dicomdir: voci.some((v) => v.rel === 'DICOMDIR' && v.tipo === 'file'),
    python: await disco<{ codice: number; uscita: string }>('python', `${c.dest}/${nome}`)
  }
}

/** Le impronte ordinate dei file di partenza dello studio. */
async function impronteDi(percorsi: string[]): Promise<string> {
  return JSON.stringify((await disco<string[]>('impronte', percorsi)).sort())
}
const impronteDelleVoci = (voci: VoceElenco[]): string => JSON.stringify(voci.map((v) => v.sha).sort())

/**
 * `ESPORTA-SERIE`: due serie su tre (le due CT, senza il multiframe né il referto); poi «Chiudi», la
 * riapertura del disco (chiave nuova) e l'esportazione di tutto il resto nella **stessa** cartella: rifiutata
 * con «già esportato» (stesso nome della cartella), e la destinazione resta com'era dopo la prima.
 */
async function controlloSerie(ctx: Contesto): Promise<Esito> {
  const dir = radiceDi(ctx, 'studio')
  const studio = await apriRadice(dir)
  if (!studio) return guasto('lo studio di prova non si apre')
  const chiavi = (st: StudyInfo): string[] => st.series.map((x) => x.seriesDescription)
  const ct = studio.series.filter((x) => x.modality === 'CT')
  const sel = { serie: new Set(ct.map((x) => x.seriesInstanceUID)), referti: new Set<string>() }
  const sorgenti = [...new Set(ct.flatMap((x) => x.instances.map((i) => i.filePath)))]
  const c1 = await esporta(studio, { tag: 'serie', selezione: sel })
  const p1 = await cartellaDi(c1)
  const chiaveVecchia = studio.series[0].instances[0].imageId.match(/dicomfs:\/\/([^/]+)\//)?.[1]

  // «Chiudi» e il disco riaperto: un'apertura nuova.
  await closeAll()
  const studio2 = await apriRadice(dir)
  const chiaveNuova = studio2?.series[0].instances[0].imageId.match(/dicomfs:\/\/([^/]+)\//)?.[1]
  const resto = studio2 === undefined ? undefined : { serie: new Set(studio2.series.filter((x) => x.modality !== 'CT').map((x) => x.seriesInstanceUID)), referti: new Set(studio2.documenti.map((d) => chiaveDocumentoDi(d))) }
  const c2 = studio2 === undefined || resto === undefined ? undefined : await esporta(studio2, { dest: c1.dest, selezione: resto })
  const dopo = await ispeziona(c1.dest)
  const e1 = c1.evento?.esito
  const e2 = c2?.evento?.esito
  return chiudiControlli(
    [
      ['lo studio ha tre serie e due sono CT', chiavi(studio).length === 3 && ct.length === 2, 'pre'],
      ['la chiave della seconda apertura è nuova', chiaveVecchia !== undefined && chiaveNuova !== undefined && chiaveVecchia !== chiaveNuova, 'pre'],
      ['prima esportazione conclusa', e1?.tipo === 'conclusa'],
      ['dieci file, il DICOMDIR e nient\'altro nella cartella', p1.dicomdir && p1.file.length === 10 && p1.voci.every((v) => v.tipo === 'cartella' || v.tipo === 'file')],
      ['i dieci file sono quelli delle due CT, byte per byte', impronteDelleVoci(p1.file) === (await impronteDi(sorgenti))],
      ['lo script Python non trova discordanze', p1.python.codice === 0],
      ['la seconda, nella stessa cartella, è interrotta «già esportato»', e2?.tipo === 'interrotta' && e2.motivo === 'studio-gia-esportato'],
      ['dopo la seconda la destinazione è identica a come l\'aveva lasciata la prima', JSON.stringify(dopo.voci) === JSON.stringify(c1.ispezione.voci)],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esiti: [esitoDi(c1), c2 ? esitoDi(c2) : null], chiavi: [chiaveVecchia, chiaveNuova], nome: p1.nome, file: p1.file.length }
  )
}

/** Il referto come lo conta il pannello: chiave dell'apertura e percorso. */
const chiaveDocumentoDi = (d: StudyInfo['documenti'][number]): string => chiaveDocumento(d)

/**
 * `ESPORTA-SENZA-PREAMBOLO`: tre dataset grezzi (senza preambolo né gruppo meta): escono come file
 * DICOM completi, col preambolo e il suo gruppo meta, e lo script Python li legge.
 */
async function controlloSenzaPreambolo(ctx: Contesto): Promise<Esito> {
  const dir = radiceDi(ctx, 'senza-preambolo')
  const studio = await apriRadice(dir)
  if (!studio) return guasto('lo studio senza preambolo non si apre')
  const sorgenti = fileDello(studio)
  const origine = await Promise.all(sorgenti.map(async (f) => atob(await disco<string>('leggi', f, 128, 4))))
  const c = await esporta(studio, { tag: 'senza-preambolo' })
  const p = await cartellaDi(c)
  const marche = await Promise.all(p.file.map(async (v) => atob(await disco<string>('leggi', `${c.dest}/${p.nome}/${v.rel}`, 128, 4))))
  return chiudiControlli(
    [
      ['tre file di partenza, nessuno con il preambolo', sorgenti.length === 3 && origine.every((m) => m !== 'DICM'), 'pre'],
      ['esportazione conclusa', c.evento?.esito?.tipo === 'conclusa'],
      ['tre file esportati e il DICOMDIR', p.dicomdir && p.file.length === 3],
      ['ogni file esportato ha il preambolo DICM', marche.length === 3 && marche.every((m) => m === 'DICM')],
      ['lo script Python non trova discordanze', p.python.codice === 0],
      ['nella destinazione la sentinella e la cartella esportata', c.ispezione.sentinellaIntatta && c.ispezione.altri.every((r) => r === p.nome || r.startsWith(`${p.nome}/`))]
    ],
    { esito: esitoDi(c), file: p.file.length, origine, marche }
  )
}

/** `ESPORTA-REFERTO`: il solo referto di uno studio misto: un file in `DICOM/DOC`, il DICOMDIR, nessuna serie. */
async function controlloReferto(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const sel = { serie: new Set<string>(), referti: new Set(studio.documenti.map((d) => chiaveDocumentoDi(d))) }
  const c = await esporta(studio, { tag: 'referto', selezione: sel })
  const p = await cartellaDi(c)
  const sorgenti = studio.documenti.map((d) => d.filePath)
  return chiudiControlli(
    [
      ['un referto e tre serie nello studio', studio.documenti.length === 1 && studio.series.length === 3, 'pre'],
      ['esportazione conclusa', c.evento?.esito?.tipo === 'conclusa'],
      ['un solo file, nella cartella dei referti', p.file.length === 1 && p.file[0].rel.startsWith('DICOM/DOC/')],
      ['nessuna cartella di serie', !p.voci.some((v) => /^DICOM\/SE/.test(v.rel))],
      ['il file è quello di partenza, byte per byte', impronteDelleVoci(p.file) === (await impronteDi(sorgenti))],
      ['lo script Python non trova discordanze', p.python.codice === 0]
    ],
    { esito: esitoDi(c), voci: p.voci.map((v) => v.rel) }
  )
}

/** `ESPORTA-SOLO-REFERTI`: uno studio di soli referti (nessuna immagine): due file in `DICOM/DOC`, un DICOMDIR valido. */
async function controlloSoloReferti(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'solo-referti'))
  if (!studio) return guasto('lo studio di soli referti non si apre')
  const c = await esporta(studio, { tag: 'solo-referti' })
  const p = await cartellaDi(c)
  const sorgenti = studio.documenti.map((d) => d.filePath)
  return chiudiControlli(
    [
      ['due referti e nessuna serie', studio.documenti.length === 2 && studio.series.length === 0, 'pre'],
      ['esportazione conclusa', c.evento?.esito?.tipo === 'conclusa'],
      ['due file, tutti nella cartella dei referti', p.file.length === 2 && p.file.every((v) => v.rel.startsWith('DICOM/DOC/'))],
      ['i due file sono quelli di partenza, byte per byte', impronteDelleVoci(p.file) === (await impronteDi(sorgenti))],
      ['lo script Python non trova discordanze', p.python.codice === 0]
    ],
    { esito: esitoDi(c), voci: p.voci.map((v) => v.rel), uscita: p.python.uscita }
  )
}

/** I file di uno studio per sottocartella della coppia: quelli sotto `X/` o `Y/`. */
function fileDelloStudioDi(studio: StudyInfo): string[] {
  return fileDello(studio)
}

/**
 * `ESPORTA-DUE-PAZIENTI`: `testdata-coppia/` ha X e Y sotto la stessa radice. Ognuno esce nella sua
 * cartella, con i soli file propri (le impronte coincidono con quelle dei file dello studio e nessuna con
 * quelle dell'altro).
 */
async function controlloDuePazienti(ctx: Contesto): Promise<Esito> {
  const coppia = coppiaDi(ctx)
  await openPath(coppia)
  const X = state.studies.find((s) => s.studyInstanceUID === STUDIO_X)
  const Y = state.studies.find((s) => s.studyInstanceUID === STUDIO_Y)
  if (!X || !Y) return guasto('X e Y aperti dalla coppia')
  await finche(() => esportazionePossibile(X).possibile && esportazionePossibile(Y).possibile, 8000)
  const fx = fileDelloStudioDi(X)
  const fy = fileDelloStudioDi(Y)
  const cx = await esporta(X, { tag: 'coppia-x' })
  const px = await cartellaDi(cx)
  const cy = await esporta(Y, { tag: 'coppia-y' })
  const py = await cartellaDi(cy)
  const impronteX = await disco<string[]>('impronte', fx)
  const sx = new Set(impronteX)
  const sy = new Set(await disco<string[]>('impronte', fy))
  const soloDi = (p: Pubblicata, propri: Set<string>, altrui: Set<string>): boolean =>
    p.file.length > 0 && p.file.every((v) => propri.has(v.sha) && !(altrui.has(v.sha) && !propri.has(v.sha)))
  return chiudiControlli(
    [
      ['X e Y sono studi diversi con file propri', X !== Y && fx.length > 0 && fy.length > 0 && fx.every((f) => !fy.includes(f)), 'pre'],
      ['esportazione di X conclusa', cx.evento?.esito?.tipo === 'conclusa'],
      ['esportazione di Y conclusa', cy.evento?.esito?.tipo === 'conclusa'],
      // `TC_LUNGA/ct_012.dcm` di X non ha il SOP Instance UID: non è rappresentabile nel DICOMDIR e resta fuori (contato).
      ['la cartella di X ha i file di X salvo quello senza SOP, e nessuno di Y', soloDi(px, sx, sy) && px.file.length === fx.length - 1 && cx.evento?.nonRappresentabili === 1],
      ['la cartella di Y ha i file di Y e nessuno di X', soloDi(py, sy, sx) && py.file.length === fy.length],
      ['lo script Python non trova discordanze (X e Y)', px.python.codice === 0 && py.python.codice === 0]
    ],
    { esiti: [esitoDi(cx), esitoDi(cy)], file: [fx.length, fy.length], esportati: [px.file.length, py.file.length], nomi: [px.nome, py.nome], eventoX: cx.evento && { fatti: cx.evento.fatti, totale: cx.evento.totale, nonRapp: cx.evento.nonRappresentabili, illeggibili: cx.evento.illeggibili }, mancanti: fx.filter((f, i) => !px.file.some((v) => v.sha === impronteX[i])).map((f) => f.split('/').slice(-3).join('/')) }
  )
}

/**
 * `ESPORTA-NON-RAPPRESENTABILE`: un file senza SOP Instance UID (escluso, e contato) e un Deflated la
 * cui identità si legge solo col file intero (esce). La cartella ha tre CT più il Deflated.
 */
async function controlloNonRappresentabile(ctx: Contesto): Promise<Esito> {
  const dir = radiceDi(ctx, 'non-rappresentabile')
  const studio = await apriRadice(dir)
  if (!studio) return guasto('lo studio di prova non si apre')
  const deflata = fileDello(studio).filter((f) => f.endsWith('IMG_DEFLATED.dcm'))
  const c = await esporta(studio, { tag: 'non-rappresentabile' })
  const p = await cartellaDi(c)
  const shaDeflata = await disco<string[]>('impronte', deflata)
  return chiudiControlli(
    [
      ['il Deflated è fra i file dello studio', deflata.length === 1, 'pre'],
      ['esportazione conclusa', c.evento?.esito?.tipo === 'conclusa'],
      ['un file escluso perché non rappresentabile', c.evento?.nonRappresentabili === 1],
      ['nessun file illeggibile', c.evento?.illeggibili === 0],
      ['quattro file esportati: tre CT e il Deflated', p.file.length === 4],
      ['il Deflated è uscito, uguale a quello di partenza', p.file.some((v) => v.sha === shaDeflata[0])],
      ['lo script Python non trova discordanze', p.python.codice === 0]
    ],
    { esito: esitoDi(c), evento: c.evento && { fatti: c.evento.fatti, totale: c.evento.totale, nonRapp: c.evento.nonRappresentabili, illeggibili: c.evento.illeggibili }, file: p.file.length }
  )
}

/** Un caso di identità: la radice, che cosa si apre e come deve finire. */
interface CasoIdentita {
  sigla: string
  radice: string
  descrizione: string
  atteso: { tipo: 'conclusa' } | { tipo: 'interrotta'; motivo: string }
}
const CASI_IDENTITA: CasoIdentita[] = [
  { sigla: 'a', radice: 'id-studio-altro', descrizione: 'file censito sotto X con l\'header di Y', atteso: { tipo: 'interrotta', motivo: 'conflitto-identita' } },
  { sigla: 'b', radice: 'id-primo-paziente', descrizione: 'riferimento senza PatientID, poi due PatientID diversi', atteso: { tipo: 'interrotta', motivo: 'conflitto-identita' } },
  { sigla: 'c', radice: 'id-nomi-diversi', descrizione: 'stesso studio, TEST-8 FANTOCCIO^A e un file senza PatientID FANTOCCIO^B', atteso: { tipo: 'interrotta', motivo: 'conflitto-identita' } },
  { sigla: 'd', radice: 'id-censito', descrizione: 'PatientID letto diverso dal censito (TEST-9 contro TEST-8)', atteso: { tipo: 'interrotta', motivo: 'conflitto-identita' } },
  { sigla: 'e1', radice: 'id-doppio-ab', descrizione: 'referto senza SOP elencato due volte (TEST-8, poi vuoto), header TEST-9', atteso: { tipo: 'interrotta', motivo: 'conflitto-identita' } },
  { sigla: 'e2', radice: 'id-doppio-ba', descrizione: 'lo stesso, nell\'altro ordine (vuoto, poi TEST-8)', atteso: { tipo: 'interrotta', motivo: 'conflitto-identita' } },
  { sigla: 'f', radice: 'id-anonimo', descrizione: 'studio senza PatientID né nome', atteso: { tipo: 'interrotta', motivo: 'identita-non-verificabile' } },
  { sigla: 'g', radice: 'id-non-ascii', descrizione: 'PatientID non ASCII solo nel DICOMDIR e nell\'header in due codifiche: deve concludersi', atteso: { tipo: 'conclusa' } }
]

/**
 * `ESPORTA-IDENTITA`: ogni caso apre la sua radice e prova a esportare lo studio intero. Gli
 * interrotti lo sono col motivo giusto, senza scrivere niente (la destinazione resta la sola sentinella);
 * il caso `g` deve concludersi (il valore del solo DICOMDIR non vincola).
 * `soloCasi`: la sottoserie dei casi provati da un controllo negativo.
 */
async function controlloIdentita(ctx: Contesto, soloCasi?: string[]): Promise<Esito> {
  const controlli: Controlli = []
  const misura: Record<string, unknown> = {}
  for (const caso of CASI_IDENTITA) {
    if (soloCasi && !soloCasi.includes(caso.sigla)) continue
    await closeAll()
    const studio = await apriRadice(radiceDi(ctx, caso.radice))
    if (!studio) {
      controlli.push([`[${caso.sigla}] lo studio si apre`, false, 'pre'])
      continue
    }
    const possibile = esportazionePossibile(studio).possibile
    controlli.push([`[${caso.sigla}] lo studio è esportabile (non ambiguo)`, possibile, 'pre'])
    if (!possibile) continue
    const c = await esporta(studio, { tag: `identita-${caso.sigla}` })
    const e = c.evento?.esito
    const a = caso.atteso
    misura[caso.sigla] = { esito: esitoDi(c), pulizia: e?.pulizia, serie: studio.series.length, doc: studio.documenti.length, ambiguo: studio.ambiguo === true, altri: c.ispezione.altri.length }
    if (a.tipo === 'conclusa') {
      controlli.push([`[${caso.sigla}] ${caso.descrizione} → conclusa`, e?.tipo === 'conclusa'])
    } else {
      controlli.push([`[${caso.sigla}] ${caso.descrizione} → interrotta «${a.motivo}»`, e?.tipo === 'interrotta' && e.motivo === a.motivo])
      controlli.push([`[${caso.sigla}] nella destinazione resta la sola sentinella, intatta`, c.ispezione.soloSentinella])
    }
  }
  controlli.push(['I/O sbloccato', await ioSbloccato()])
  return chiudiControlli(controlli, misura)
}

// ---------------------------------------------------------------------------------------------
// Sorgente o destinazione che cambiano

/** Avvia un'esportazione senza aspettarne la fine, con il cancello `nome` acceso: torna quando qualcuno è fermo lì. */
async function avviaFermo(studio: StudyInfo, dest: string, nome: string, selezione = selezioneIntera(studio)): Promise<boolean> {
  await cancello('on', nome)
  esportazione.chiudiRiepilogo()
  await window.api.autorunManopola('destinazioneEsporta', dest)
  ultimoId = null
  await exportStudy(studio, selezione)
  annotaId()
  return trattenuto(nome)
}
const rilascia = (nome: string): Promise<unknown> => cancello('rilascia', nome)
const fermi = async (nome: string): Promise<number> => ((await cancello('stato', nome)) as { inAttesa: number }).inAttesa
const entrati = async (nome: string): Promise<number> => ((await cancello('stato', nome)) as { entrati: number }).entrati

/**
 * Aspetta che l'esportazione finisca oppure che qualcuno arrivi a uno dei cancelli armati (una creazione che non doveva
 * partire: a regola spenta resterebbe ferma lì per sempre), poi li libera e aspetta l'esito.
 */
async function finoAlleCreazioni(cancelli: string[]): Promise<EventoEsportazioneId | null> {
  await finche(async () => {
    if (esportazione.vista().fase === 'terminata') return true
    for (const nome of cancelli) if ((await fermi(nome)) > 0) return true
    return false
  }, 30_000)
  let tentativi = 0
  for (const nome of cancelli) tentativi += await entrati(nome)
  for (const nome of cancelli) await rilascia(nome)
  const evento = await terminale()
  ultimiTentativi = tentativi
  return evento
}
/** Quante creazioni (`mkdir`, `open wx`) l'ultima `finoAlleCreazioni` ha visto partire. */
let ultimiTentativi = 0

/** `ESPORTA-SOP-CAMBIATO`: un Part10 sostituito sullo stesso volume, stesso studio e paziente, un altro SOP. */
async function controlloSopCambiato(ctx: Contesto): Promise<Esito> {
  const copia = await disco<string>('copia', radiceDi(ctx, 'scansione'), 'sop-cambiato')
  const studio = await apriRadice(copia)
  if (!studio) return guasto('la copia della scansione non si apre')
  const prima = new Set(studio.series.flatMap((x) => x.instances.map((i) => i.sopInstanceUID ?? '')))
  await disco('sostituisci', `${radiceDi(ctx, 'spare')}/IMG_ALTRO_SOP.dcm`, `${copia}/IMG_002.dcm`)
  const c = await esporta(studio, { tag: 'sop-cambiato' })
  const e = c.evento?.esito
  return chiudiControlli(
    [
      ['la scansione ha quattro immagini, senza DICOMDIR', prima.size === 4 && !(document.getElementById('status-msg')?.textContent ?? '').includes('dal DICOMDIR'), 'pre'],
      ['esportazione interrotta «contenuto cambiato»', e?.tipo === 'interrotta' && e.motivo === 'contenuto-cambiato'],
      ['nella destinazione resta la sola sentinella, intatta', c.ispezione.soloSentinella],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esito: esitoDi(c), pulizia: e?.pulizia, altri: c.ispezione.altri }
  )
}

/**
 * `ESPORTA-DISCO-CAMBIATO`: nel lettore ottico entra il disco B al posto di A (`testdata-disco/lettore` punta a B) senza «Chiudi»:
 * il file letto ha il percorso reale fuori dalla radice reale dell'apertura, quindi «contenuto cambiato»;
 * `ESPORTA-VOLUME-CAMBIATO` è l'altro caso, il numero di serie del volume (`autorun:altera-volume`): «disco cambiato».
 */
async function controlloDiscoCambiato(): Promise<Esito> {
  const lettore = await window.api.autorunDisco('A')
  if (!lettore) return guasto('manca testdata-disco/')
  const studio = await apriRadice(lettore)
  if (!studio) return guasto('il disco A non si apre')
  await window.api.autorunDisco('B')
  const c = await esporta(studio, { tag: 'disco-cambiato' })
  const e = c.evento?.esito
  return chiudiControlli(
    [
      ['il disco A ha uno studio con immagini', studio.series.length > 0, 'pre'],
      ['esportazione interrotta «contenuto cambiato»', e?.tipo === 'interrotta' && e.motivo === 'contenuto-cambiato'],
      ['nella destinazione resta la sola sentinella, intatta', c.ispezione.soloSentinella],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esito: esitoDi(c), pulizia: e?.pulizia }
  )
}

async function controlloVolumeCambiato(ctx: Contesto, soloCasi?: string[]): Promise<Esito> {
  const controlli: Controlli = []
  const misura: Record<string, unknown> = {}
  const chiaveDi = (st: StudyInfo): string | undefined => st.series[0].instances[0].imageId.match(/dicomfs:\/\/([^/]+)\//)?.[1]
  // (a) il volume cambia prima che l'esportazione parta: lo vede la lettura del riferimento.
  if (!soloCasi || soloCasi.includes('a')) {
    const studio = await apriRadice(radiceDi(ctx, 'studio'))
    if (!studio) return guasto('lo studio di prova non si apre')
    const chiave = chiaveDi(studio)
    const alterata = chiave === undefined ? false : await window.api.autorunAlteraVolume(chiave)
    const c = await esporta(studio, { tag: 'volume-cambiato' })
    const e = c.evento?.esito
    controlli.push(['[a] il volume dell\'apertura è alterato', alterata === true, 'pre'])
    controlli.push(['[a] esportazione interrotta «disco cambiato»', e?.tipo === 'interrotta' && e.motivo === 'disco-cambiato'])
    controlli.push(['[a] nella destinazione resta la sola sentinella, intatta', c.ispezione.soloSentinella])
    misura.a = { esito: esitoDi(c), pulizia: e?.pulizia }
    await closeAll()
  }
  // (b) il volume cambia a metà copia (primo file in scrittura): il file seguente trova un altro supporto. Un rifiuto non è un file
  // illeggibile: l'esportazione si ferma e toglie ciò che ha scritto.
  if (!soloCasi || soloCasi.includes('b')) {
    const studio = await apriRadice(radiceDi(ctx, 'studio'))
    if (!studio) return guasto('lo studio di prova non si apre')
    const dest = await nuovaDestinazione('volume-a-meta')
    const fermo = await avviaFermo(studio, dest, 'esporta-fh-write')
    const aMeta = await ispeziona(dest)
    const chiave = chiaveDi(studio)
    const alterata = chiave === undefined ? false : await window.api.autorunAlteraVolume(chiave)
    await rilascia('esporta-fh-write')
    const evento = await terminale()
    const e = evento?.esito
    const dopo = await ispeziona(dest)
    controlli.push(['[b] copia in corso: la provvisoria ha già voci e il volume è alterato', fermo && aMeta.altri.length > 1 && alterata === true, 'pre'])
    controlli.push(['[b] esportazione interrotta «disco cambiato»', e?.tipo === 'interrotta' && e.motivo === 'disco-cambiato'])
    controlli.push(['[b] nessun file contato come illeggibile', evento?.illeggibili === 0])
    controlli.push(['[b] nella destinazione resta la sola sentinella, intatta', dopo.soloSentinella])
    misura.b = { esito: esitoDi({ evento }), pulizia: e?.pulizia, illeggibili: evento?.illeggibili, fatti: evento?.fatti }
  }
  controlli.push(['I/O sbloccato', await ioSbloccato()])
  return chiudiControlli(controlli, misura)
}

/** `ESPORTA-COLLEGAMENTO`: una destinazione che è un collegamento simbolico è rifiutata e non scrive niente. */
async function controlloCollegamento(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const bersaglio = await nuovaDestinazione('collegamento-bersaglio')
  const link = `${await disco<string>('base')}/collegamento-${Date.now()}`
  await disco('collegamento', bersaglio, link)
  const c = await esporta(studio, { dest: link })
  const e = c.evento?.esito
  const dietro = await ispeziona(bersaglio)
  return chiudiControlli(
    [
      ['la destinazione è un collegamento', (await disco<boolean>('esiste', link)) && bersaglio !== link, 'pre'],
      ['esportazione interrotta «destinazione non valida»', e?.tipo === 'interrotta' && e.motivo === 'destinazione-non-valida'],
      ['nessuna scrittura nella cartella a cui punta', dietro.soloSentinella],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esito: esitoDi(c), altri: dietro.altri }
  )
}

/** Le righe del registro dopo una marca che parlano dell'esportazione (solo il testo che il main scrive). */
async function righeDopo(marca: string): Promise<string[]> {
  return ((await window.api.autorunRegistro(marca)) ?? []).filter((r) => r.includes('ESPORTAZIONE'))
}
const riepilogoNelDom = (): string => document.getElementById('export-riepilogo')?.textContent ?? ''

/**
 * `ESPORTA-DESTINAZIONE-RIMONTATA`, tre giri; il volume della destinazione cambia (`alteraDestinazione`, sul Mac un
 * solo filesystem ha un solo `dev`: si prova il cablaggio dei controlli, non due supporti veri).
 *  1. durante la lettura del riferimento: nessuna provvisoria, nessun avviso;
 *  2. fra due file: nessuna creazione dopo, nessuna rimozione, avviso e riga di registro, la provvisoria resta (la toglie il passo);
 *  3. fra lo `stat` del volume e il `mkdir`, con il `dev` letto altrove solo dalla provvisoria appena creata: tolta, nessun avviso.
 */
async function controlloDestinazioneRimontata(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const controlli: Controlli = []
  const misura: Record<string, unknown> = {}

  // --- giro 1
  {
    const dest = await nuovaDestinazione('rimontata-1')
    await window.api.diagMark('ESPORTA-RIMONTATA-1')
    await cancello('on', 'esporta-mkdir')
    const fermo = await avviaFermo(studio, dest, 'esporta-lettura')
    const prima = await ispeziona(dest)
    controlli.push(['[1] riserva presente e destinazione con la sola sentinella, a riferimento fermo', fermo && esportazione.riservata() && prima.soloSentinella, 'pre'])
    await window.api.autorunManopola('alteraDestinazione', 1)
    await rilascia('esporta-lettura')
    const evento = await finoAlleCreazioni(['esporta-mkdir'])
    const mkdir = ultimiTentativi
    const e = evento?.esito
    const dopo = await ispeziona(dest)
    const r = evento && riepilogoEsito(evento)
    const righe = await righeDopo('ESPORTA-RIMONTATA-1')
    controlli.push(['[1] interruzione «destinazione cambiata»', e?.tipo === 'interrotta' && e.motivo === 'destinazione-cambiata'])
    controlli.push(['[1] nessuna provvisoria creata (nessun tentativo di `mkdir`)', mkdir === 0])
    controlli.push(['[1] nella destinazione resta la sola sentinella, intatta', dopo.soloSentinella])
    controlli.push(['[1] nessun avviso di cartella provvisoria da cancellare', r !== null && r !== undefined && !r.puliziaNonRiuscita && !riepilogoNelDom().includes('da cancellare a mano')])
    controlli.push(['[1] nessuna riga «ESPORTAZIONE pulizia non riuscita» nel registro', !righe.some((x) => x.includes('pulizia non riuscita'))])
    controlli.push(['[1] I/O sbloccato', await ioSbloccato()])
    misura.giro1 = { esito: esitoDi({ evento }), pulizia: e?.pulizia, mkdir, righe: righe.map((x) => x.replace(/^\[[^\]]*\]\s*/, '')) }
    await window.api.autorunManopola('alteraDestinazione', 0)
    esportazione.chiudiRiepilogo()
  }

  // --- giro 2
  {
    const dest = await nuovaDestinazione('rimontata-2')
    await window.api.diagMark('ESPORTA-RIMONTATA-2')
    const fermo = await avviaFermo(studio, dest, 'esporta-fh-write')
    const aMeta = await ispeziona(dest)
    const provvisoria = aMeta.altri.find((r) => !r.includes('/'))
    const creati = aMeta.altri.filter((r) => provvisoria !== undefined && r.startsWith(`${provvisoria}/`)).length
    controlli.push(['[2] riserva presente, la provvisoria ha già almeno una voce', fermo && esportazione.riservata() && provvisoria !== undefined && /^\.lastra-.*\.parziale$/.test(provvisoria) && creati >= 1, 'pre'])
    await window.api.autorunManopola('alteraDestinazione', 1)
    await cancello('on', 'esporta-mkdir')
    await cancello('on', 'esporta-apri-wx')
    await rilascia('esporta-fh-write')
    const evento = await finoAlleCreazioni(['esporta-mkdir', 'esporta-apri-wx'])
    const creazioni = ultimiTentativi
    const e = evento?.esito
    const dopo = await ispeziona(dest)
    const r = evento && riepilogoNelDomOrNull(evento)
    const righe = await righeDopo('ESPORTA-RIMONTATA-2')
    const prima = new Set(aMeta.altri)
    controlli.push(['[2] interruzione «destinazione cambiata»', e?.tipo === 'interrotta' && e.motivo === 'destinazione-cambiata'])
    controlli.push(['[2] nessuna voce creata dopo l\'alterazione (nessun `mkdir` né `open wx`)', creazioni === 0 && dopo.altri.every((x) => prima.has(x))])
    controlli.push(['[2] nessuna rimozione: la provvisoria resta, coi soli file scritti prima', dopo.altri.length === aMeta.altri.length && provvisoria !== undefined && dopo.altri.includes(provvisoria)])
    controlli.push(['[2] pulizia non riuscita, con l\'avviso «da cancellare a mano»', e?.pulizia === 'non-riuscita' && r === true && riepilogoNelDom().includes('da cancellare a mano')])
    controlli.push(['[2] riga «ESPORTAZIONE pulizia non riuscita» nel registro', righe.some((x) => x.includes('ESPORTAZIONE pulizia non riuscita'))])
    controlli.push(['[2] la sentinella è intatta', dopo.sentinellaIntatta])
    controlli.push(['[2] I/O sbloccato', await ioSbloccato()])
    misura.giro2 = { esito: esitoDi({ evento }), pulizia: e?.pulizia, creazioni, provvisoria: Boolean(provvisoria), voci: [aMeta.altri.length, dopo.altri.length], righe: righe.map((x) => x.replace(/^\[[^\]]*\]\s*/, '')) }
    // Il passo toglie da sé la provvisoria che Lastra non ha tolto: a volume cambiato la pulizia non rimuove
    // niente, perché le voci potrebbero stare sul supporto tolto.
    await window.api.autorunManopola('alteraDestinazione', 0)
    if (provvisoria !== undefined) await disco('elimina', `${dest}/${provvisoria}`)
    controlli.push(['[2] tolta la provvisoria resta la sola sentinella', (await ispeziona(dest)).soloSentinella])
    esportazione.chiudiRiepilogo()
  }

  // --- giro 3
  {
    const dest = await nuovaDestinazione('rimontata-3')
    await window.api.diagMark('ESPORTA-RIMONTATA-3')
    const fermo = await avviaFermo(studio, dest, 'esporta-mkdir')
    const prima = await ispeziona(dest)
    controlli.push(['[3] riserva presente e destinazione con la sola sentinella, al `mkdir` della provvisoria', fermo && esportazione.riservata() && prima.soloSentinella, 'pre'])
    await window.api.autorunManopola('alteraDestinazione', 2)
    await rilascia('esporta-mkdir')
    const evento = await terminale()
    const e = evento?.esito
    const dopo = await ispeziona(dest)
    const r = evento && riepilogoEsito(evento)
    const righe = await righeDopo('ESPORTA-RIMONTATA-3')
    controlli.push(['[3] interruzione «destinazione cambiata»', e?.tipo === 'interrotta' && e.motivo === 'destinazione-cambiata'])
    controlli.push(['[3] provvisoria tolta: nella destinazione resta la sola sentinella, intatta', dopo.soloSentinella])
    controlli.push(['[3] nessun avviso di cartella provvisoria residua', r !== null && r !== undefined && !r.puliziaNonRiuscita && !riepilogoNelDom().includes('da cancellare a mano') && !righe.some((x) => x.includes('pulizia non riuscita'))])
    controlli.push(['[3] I/O sbloccato', await ioSbloccato()])
    misura.giro3 = { esito: esitoDi({ evento }), pulizia: e?.pulizia, altri: dopo.altri.length, righe: righe.map((x) => x.replace(/^\[[^\]]*\]\s*/, '')) }
    await window.api.autorunManopola('alteraDestinazione', 0)
  }
  return chiudiControlli(controlli, misura)
}
/** Vero se il riepilogo dice che la pulizia non è riuscita. */
const riepilogoNelDomOrNull = (evento: EventoEsportazioneId): boolean => riepilogoEsito(evento)?.puliziaNonRiuscita === true

// ---------------------------------------------------------------------------------------------
// La verifica a fine scrittura e la provvisoria che risolve altrove

const daBase64 = (b: string): Uint8Array => Uint8Array.from(atob(b), (c) => c.charCodeAt(0))
const aBase64 = (u: Uint8Array): string => {
  let t = ''
  for (const b of u) t += String.fromCharCode(b)
  return btoa(t)
}
/** Sostituisce, nei byte, ogni occorrenza di `da` con `a` (stessa lunghezza). */
function sostituisciByte(dati: Uint8Array, da: string, a: string): void {
  const d = [...da].map((c) => c.charCodeAt(0))
  const n = [...a].map((c) => c.charCodeAt(0))
  for (let i = 0; i + d.length <= dati.length; i++) {
    if (d.every((b, k) => dati[i + k] === b)) {
      for (let k = 0; k < n.length; k++) dati[i + k] = n[k]
      i += d.length - 1
    }
  }
}

/**
 * Un'esportazione ferma all'inizio della verifica: tutti i file sono scritti, il DICOMDIR pure, e il primo file è
 * riaperto in lettura dalla destinazione. `azione` riceve la provvisoria (percorso assoluto) e ci fa quello che il
 * caso vuole; poi si libera e si aspetta l'esito.
 */
async function conVerificaFerma(studio: StudyInfo, azione: (provvisoria: string) => Promise<void>): Promise<{ corsa: Corsa; provvisoria: string | undefined; fermo: boolean }> {
  const dest = await nuovaDestinazione('verifica')
  const fermo = await avviaFermo(studio, dest, 'esporta-apri-r')
  const meta = await ispeziona(dest)
  const nome = meta.altri.find((r) => !r.includes('/') && /^\.lastra-.*\.parziale$/.test(r))
  if (fermo && nome !== undefined) await azione(`${dest}/${nome}`)
  await rilascia('esporta-apri-r')
  const evento = await terminale()
  const corsa: Corsa = { evento, dest, ispezione: await ispeziona(dest) }
  return { corsa, provvisoria: nome === undefined ? undefined : `${dest}/${nome}`, fermo }
}

/**
 * `ESPORTA-VERIFICA`, tre casi, sempre a verifica ferma sul primo file riaperto e con la provvisoria già completa:
 * (a) un file scritto è accorciato (una scrittura troncata che ha riferito tutti i byte); (b) nella provvisoria compare un
 * file che Lastra non ha scritto; (c) due File ID del DICOMDIR sono scambiati. In ognuno la verifica fallisce e l'esportazione
 * si interrompe, senza `rename`.
 */
async function controlloVerifica(ctx: Contesto, soloCasi?: string[]): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const controlli: Controlli = []
  const misura: Record<string, unknown> = {}
  const casi: Array<[string, string, (p: string) => Promise<void>, (c: Corsa, p: string | undefined) => Controlli]> = [
    [
      'a',
      'un file scritto accorciato',
      async (p) => void (await disco('tronca', `${p}/DICOM/SE000001/IM000003`, 16)),
      (c) => [['[a] verifica fallita «DIMENSIONE_DIVERSA»', c.evento?.esito?.tipo === 'interrotta' && c.evento.esito.motivo === 'verifica-fallita' && c.evento.esito.codice === 'DIMENSIONE_DIVERSA']]
    ],
    [
      'b',
      'un file estraneo nella provvisoria',
      async (p) => void (await disco('scrivi', `${p}/DICOM/ESTRANEO.txt`, aBase64(new TextEncoder().encode('non è di Lastra')))),
      (c, p) => [
        ['[b] verifica fallita (l\'elenco reale non coincide)', c.evento?.esito?.tipo === 'interrotta' && c.evento.esito.motivo === 'verifica-fallita'],
        ['[b] il file altrui resta, la pulizia dichiara di non essere riuscita', c.evento?.esito?.pulizia === 'non-riuscita' && c.ispezione.altri.some((r) => p !== undefined && r === `${p.split('/').pop()}/DICOM/ESTRANEO.txt`)]
      ]
    ],
    [
      'c',
      'due File ID del DICOMDIR scambiati',
      async (p) => {
        const dati = daBase64(await disco<string>('leggi', `${p}/DICOMDIR`, 0, 1 << 20))
        sostituisciByte(dati, 'IM000001', 'XXXXXXXX')
        sostituisciByte(dati, 'IM000002', 'IM000001')
        sostituisciByte(dati, 'XXXXXXXX', 'IM000002')
        await disco('scrivi', `${p}/DICOMDIR`, aBase64(dati))
      },
      (c) => [['[c] verifica fallita (File ID scambiati)', c.evento?.esito?.tipo === 'interrotta' && c.evento.esito.motivo === 'verifica-fallita']]
    ]
  ]
  for (const [sigla, descrizione, azione, esiti] of casi) {
    if (soloCasi && !soloCasi.includes(sigla)) continue
    const { corsa, provvisoria, fermo } = await conVerificaFerma(studio, azione)
    const e = corsa.evento?.esito
    controlli.push([`[${sigla}] verifica ferma con la provvisoria completa (${descrizione})`, fermo && provvisoria !== undefined, 'pre'])
    controlli.push(...esiti(corsa, provvisoria))
    controlli.push([`[${sigla}] nessun \`rename\`: nessuna cartella pubblicata`, !corsa.ispezione.voci.some((v) => v.tipo === 'cartella' && !v.rel.includes('/') && !v.rel.startsWith('.lastra-'))])
    misura[sigla] = { esito: esitoDi(corsa), codice: e?.codice, pulizia: e?.pulizia, altri: corsa.ispezione.altri.length }
    // Una provvisoria che Lastra non ha potuto togliere (c'è un file altrui) la toglie il passo.
    if (provvisoria !== undefined && !corsa.ispezione.soloSentinella) await disco('elimina', provvisoria)
    else controlli.push([`[${sigla}] nella destinazione resta la sola sentinella, intatta`, corsa.ispezione.soloSentinella])
    esportazione.chiudiRiepilogo()
  }
  controlli.push(['I/O sbloccato', await ioSbloccato()])
  return chiudiControlli(controlli, misura)
}

/**
 * `ESPORTA-PROVVISORIA-ALTROVE`: la provvisoria appena creata viene sostituita da un collegamento a un'altra cartella (un
 * supporto rimontato con un collegamento già presente): il suo percorso reale non è più la figlia diretta della destinazione, e
 * l'esportazione si ferma senza scrivere un solo file nella cartella a cui il collegamento punta.
 */
async function controlloProvvisoriaAltrove(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const dest = await nuovaDestinazione('provvisoria-altrove')
  const altrove = `${await disco<string>('base')}/altrove-${Date.now()}`
  await disco('cartella', altrove)
  const fermo = await avviaFermo(studio, dest, 'esporta-mkdir')
  await cancello('on', 'esporta-realpath')
  await rilascia('esporta-mkdir')
  const fermoRealpath = await trattenuto('esporta-realpath')
  const trattenute = ((await cancello('stato', 'esporta-realpath')) as { trattenute: Array<{ percorso: string }> }).trattenute
  const provvisoria = trattenute.map((x) => x.percorso).find((x) => /\.lastra-[0-9a-f-]{36}\.parziale$/i.test(x))
  if (provvisoria !== undefined) {
    // La cartella appena creata è vuota: si toglie e al suo posto nasce un collegamento verso `altrove`.
    await disco('elimina', provvisoria)
    await disco('collegamento', altrove, provvisoria)
  }
  await rilascia('esporta-realpath')
  const evento = await terminale()
  const e = evento?.esito
  // Il motore, trovata la provvisoria altrove, toglie la voce appena nata sul percorso reale: la cartella vuota può non esserci più.
  const dopo: Ispezione = (await disco<boolean>('esiste', altrove)) ? await ispeziona(altrove) : { voci: [], sentinellaIntatta: false, soloSentinella: false, altri: [] }
  const inDest = await ispeziona(dest)
  const misura = { esito: esitoDi({ evento }), pulizia: e?.pulizia, altrove: dopo.voci.length, dest: inDest.altri }
  // Il collegamento che resta nella destinazione lo toglie il passo.
  if (provvisoria !== undefined) await disco('elimina', provvisoria)
  return chiudiControlli(
    [
      ['la provvisoria è appena nata e la destinazione ha la sola sentinella', fermo && fermoRealpath && provvisoria !== undefined, 'pre'],
      ['interruzione «destinazione cambiata»', e?.tipo === 'interrotta' && e.motivo === 'destinazione-cambiata'],
      ['nessun file scritto nella cartella a cui punta il collegamento', dopo.voci.length === 0],
      ['la sentinella è intatta', inDest.sentinellaIntatta],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    misura
  )
}

// ---------------------------------------------------------------------------------------------
// Chiusure, «Annulla» e ripetizioni durante l'esportazione

/** Una promessa che dice da sé quando si è risolta (per vedere se «Chiudi» aspetta). */
function osserva<T>(p: Promise<T>): { fine: Promise<T>; risolta: () => boolean } {
  let risolta = false
  const fine = p.then(
    (v) => {
      risolta = true
      return v
    },
    (e) => {
      risolta = true
      throw e
    }
  )
  fine.catch(() => undefined)
  return { fine, risolta: () => risolta }
}

/** Lo studio da esportare più un secondo studio (`testdata2`), per chiudere l'uno o l'altro. */
async function apriDue(ctx: Contesto): Promise<{ studio: StudyInfo; altro: StudyInfo } | undefined> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  const altro = ctx.dir2 ? await apriRadice(ctx.dir2) : undefined
  return studio && altro ? { studio, altro } : undefined
}

/**
 * `ESPORTA-CHIUSO`, `ESPORTA-ALTRO-STUDIO`, `ESPORTA-CHIUDI`: a copia in corso (il primo file in scrittura, la provvisoria già
 * con le sue voci) si chiude lo studio che si esporta, un altro studio, o tutto con «Chiudi».
 * - lo studio esportato chiuso: interrotta «studio chiuso», pulizia riuscita, la sola sentinella;
 * - un altro studio chiuso: l'esportazione prosegue e si conclude, con lo script Python senza discordanze;
 * - «Chiudi»: interrotta «chiudi», pulizia riuscita, la sola sentinella.
 */
async function controlloChiusura(ctx: Contesto, quale: 'chiuso' | 'altro' | 'chiudi'): Promise<Esito> {
  const due = await apriDue(ctx)
  if (!due) return guasto('due studi aperti')
  const dest = await nuovaDestinazione(`chiusura-${quale}`)
  const fermo = await avviaFermo(due.studio, dest, 'esporta-fh-write')
  const aMeta = await ispeziona(dest)
  const crocetta = crocettaAccesa(due.studio) && crocettaAccesa(due.altro)
  const azione: Promise<unknown> = quale === 'chiuso' ? closeStudy(due.studio) : quale === 'altro' ? closeStudy(due.altro) : closeAll()
  const osservata = osserva(azione)
  await sleep(500)
  const risoltaPrima = osservata.risolta()
  await rilascia('esporta-fh-write')
  const evento = await terminale()
  const risposta = await osservata.fine.catch(() => 'rigetto')
  const e = evento?.esito
  const corsa: Corsa = { evento, dest, ispezione: await ispeziona(dest) }
  const p = await cartellaDi(corsa)
  const controlli: Controlli = [
    ['copia in corso: riserva presente e provvisoria con voci', fermo && aMeta.altri.length > 1, 'pre'],
    ['a copia in corso le crocette dei due studi sono accese', crocetta]
  ]
  if (quale === 'altro') {
    controlli.push(['l\'altro studio è chiuso', risposta === 'chiuso' && !state.studies.includes(due.altro)])
    controlli.push(['lo studio esportato è ancora aperto', state.studies.includes(due.studio)])
    controlli.push(['l\'esportazione prosegue e si conclude', e?.tipo === 'conclusa' && p.file.length === 11 + 1])
    controlli.push(['lo script Python non trova discordanze', p.python.codice === 0])
  } else {
    controlli.push([`esportazione interrotta «${quale === 'chiuso' ? 'studio chiuso' : 'chiudi'}»`, e?.tipo === 'interrotta' && e.motivo === (quale === 'chiuso' ? 'studio-chiuso' : 'chiudi')])
    controlli.push(['pulizia riuscita', e?.pulizia === 'riuscita'])
    controlli.push(['nella destinazione resta la sola sentinella, intatta', corsa.ispezione.soloSentinella])
    controlli.push([quale === 'chiuso' ? 'lo studio è chiuso e l\'altro resta' : 'tutti gli studi sono chiusi', quale === 'chiuso' ? !state.studies.includes(due.studio) && state.studies.includes(due.altro) : state.studies.length === 0])
  }
  controlli.push(['I/O sbloccato', await ioSbloccato()])
  return chiudiControlli(controlli, { esito: esitoDi(corsa), pulizia: e?.pulizia, risposta, azioneRisoltaPrimaDelRilascio: risoltaPrima, file: p.file.length })
}

/**
 * `ESPORTA-CHIUDI-DIALOGO`: «Chiudi» mentre il dialogo della destinazione è aperto (qui trattenuto): l'esportazione finisce
 * «chiudi», senza aver creato una sola voce (nessun `mkdir`), e la destinazione resta com'era.
 */
async function controlloChiudiDialogo(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const dest = await nuovaDestinazione('chiudi-dialogo')
  await cancello('on', 'esporta-mkdir')
  const fermo = await avviaFermo(studio, dest, 'esporta-dialogo')
  const osservata = osserva(closeAll())
  await sleep(400)
  const risoltaPrima = osservata.risolta()
  await rilascia('esporta-dialogo')
  const evento = await terminale()
  await osservata.fine.catch(() => undefined)
  const mkdir = await entrati('esporta-mkdir')
  await rilascia('esporta-mkdir')
  const e = evento?.esito
  const dopo = await ispeziona(dest)
  return chiudiControlli(
    [
      ['il dialogo è aperto con la riserva presente', fermo && ultimoId !== null, 'pre'],
      ['esportazione interrotta «chiudi»', e?.tipo === 'interrotta' && e.motivo === 'chiudi'],
      ['nessuna provvisoria creata (nessun `mkdir`)', mkdir === 0],
      ['nella destinazione resta la sola sentinella, intatta', dopo.soloSentinella],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esito: esitoDi({ evento }), pulizia: e?.pulizia, mkdir, chiudiRisoltoPrimaDelRilascio: risoltaPrima }
  )
}

/**
 * `ESPORTA-CHIUDI-PUBBLICAZIONE`, due giri: «Chiudi» quando il `rename` è già partito (il punto di conclusione è passato,
 * il `rename` è trattenuto dal cancello). In entrambi «Chiudi» aspetta l'esito dell'esportazione. Giro 1: il `rename`
 * riesce, l'esportazione si conclude e la cartella resta. Giro 2: il `rename` fallisce (qualcuno ha messo una cartella
 * piena col nome definitivo), l'esportazione si interrompe e la provvisoria si toglie.
 */
async function controlloChiudiPubblicazione(ctx: Contesto): Promise<Esito> {
  const controlli: Controlli = []
  const misura: Record<string, unknown> = {}
  let nomeFinale: string | undefined
  for (const giro of [1, 2] as const) {
    const studio = await apriRadice(radiceDi(ctx, 'studio'))
    if (!studio) return guasto('lo studio di prova non si apre')
    const dest = await nuovaDestinazione(`chiudi-pubblicazione-${giro}`)
    const fermo = await avviaFermo(studio, dest, 'esporta-rename')
    const inPubblicazione = esportazione.vista().evento?.fase === 'in-pubblicazione'
    controlli.push([`[${giro}] «rename» già inviato: fase di pubblicazione e provvisoria completa`, fermo && inPubblicazione, 'pre'])
    if (giro === 2 && nomeFinale !== undefined) {
      // Il nome definitivo occupato da una cartella con dentro un file: `rename` rifiuta (ENOTEMPTY).
      await disco('scrivi', `${dest}/${nomeFinale}/occupato.txt`, aBase64(new TextEncoder().encode('già qui')))
    }
    const osservata = osserva(closeAll())
    await sleep(500)
    const attende = !osservata.risolta()
    await rilascia('esporta-rename')
    const evento = await terminale()
    await osservata.fine.catch(() => undefined)
    const e = evento?.esito
    const dopo = await ispeziona(dest)
    controlli.push([`[${giro}] «Chiudi» attende l'esito dell'esportazione`, attende])
    if (giro === 1) {
      nomeFinale = e?.nomeCartella
      controlli.push(['[1] esportazione conclusa, cartella pubblicata e nessuna provvisoria', e?.tipo === 'conclusa' && dopo.altri.every((r) => !r.startsWith('.lastra-')) && dopo.altri.length > 1])
    } else {
      controlli.push(['[2] esportazione interrotta «già esportato» (il `rename` fallisce)', e?.tipo === 'interrotta' && e.motivo === 'studio-gia-esportato'])
      controlli.push(['[2] la provvisoria è tolta: restano la sentinella e la cartella messa dal passo', e?.pulizia === 'riuscita' && dopo.sentinellaIntatta && dopo.altri.every((r) => !r.startsWith('.lastra-'))])
    }
    misura[`giro${giro}`] = { esito: esitoDi({ evento }), pulizia: e?.pulizia, chiudiAttendeva: attende, altri: dopo.altri.length }
    controlli.push([`[${giro}] I/O sbloccato`, await ioSbloccato()])
    esportazione.chiudiRiepilogo()
  }
  return chiudiControlli(controlli, misura)
}

/**
 * `ESPORTA-CHIUDI-PUBBLICAZIONE-LENTA` (dalla 1.3.16): come il primo giro di `-CHIUDI-PUBBLICAZIONE`, ma il
 * `rename` resta trattenuto oltre il tempo del protocollo (5 s). L'avviso fisso dice che la chiusura aspetta
 * l'esportazione, non che non è confermata; al rilascio l'esportazione si conclude, «Chiudi» è confermato e
 * l'avviso se ne va.
 */
async function controlloChiudiPubblicazioneLenta(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const dest = await nuovaDestinazione('chiudi-pubblicazione-lenta')
  const fermo = await avviaFermo(studio, dest, 'esporta-rename')
  const inPubblicazione = esportazione.vista().evento?.fase === 'in-pubblicazione'
  const osservata = osserva(closeAll())
  await sleep(6500)
  const avviso = avvisoFissoAttuale()
  const inBarra = document.getElementById('status-msg')?.textContent ?? ''
  const attende = !osservata.risolta()
  await rilascia('esporta-rename')
  const evento = await terminale()
  await osservata.fine.catch(() => undefined)
  await sleep(300)
  const dopo = await ispeziona(dest)
  const e = evento?.esito
  const atteso = t('stato.chiusuraAttesaEsportazione')
  const controlli: Controlli = [
    ['«rename» già inviato: fase di pubblicazione', fermo && inPubblicazione, 'pre'],
    ['oltre 6 s «Chiudi» attende ancora', attende],
    ['l\'avviso fisso dice che si aspetta l\'esportazione', avviso === atteso && inBarra === atteso],
    ['esportazione conclusa, cartella pubblicata e nessuna provvisoria', e?.tipo === 'conclusa' && dopo.altri.every((r) => !r.startsWith('.lastra-')) && dopo.altri.length > 1],
    ['confermato «Chiudi», l\'avviso fisso se ne va', avvisoFissoAttuale() === null],
    ['I/O sbloccato', await ioSbloccato()]
  ]
  esportazione.chiudiRiepilogo()
  return chiudiControlli(controlli, { esito: esitoDi({ evento }), avviso, chiudiAttendeva: attende })
}

/**
 * `ESPORTA-RICARICA` (dalla 1.3.16): ricaricamento vero della pagina a esportazione in corso, prova in processo
 * isolato (`solo=chiusura-isolata/ESPORTA-RICARICA`, tag `CHIUDI-STUDIO-ESPORTA-RICARICA`). Due giri nello stesso
 * lancio, con due ricaricamenti (`autorunFase` 0, 1, 2): (1) copia trattenuta su `esporta-fh-write`, la pagina nuova
 * adotta l'esportazione a ingressi spenti e al rilascio l'esito è «interrotta, sessione persa» con la pulizia
 * riuscita; (2) `rename` trattenuto, la pagina nuova riceve «conclusa» e la cartella è pubblicata. Ciò che la prima
 * pagina sa passa il ricaricamento in `sessionStorage`.
 */
const MEMO_RICARICA = 'lastra-autorun-esporta-ricarica'
export async function controlloEsportaRicarica(ctx: Contesto): Promise<Esito> {
  const fase = await window.api.autorunFase()
  const memo = JSON.parse(sessionStorage.getItem(MEMO_RICARICA) ?? '{}') as Record<string, unknown>
  const salva = (): void => sessionStorage.setItem(MEMO_RICARICA, JSON.stringify(memo))
  const fermaERicarica = async (nome: string, tag: string): Promise<Esito> => {
    const studio = await apriRadice(radiceDi(ctx, 'studio'))
    memo[`dest${fase}`] = studio ? await nuovaDestinazione(tag) : null
    memo[`fermo${fase}`] = studio ? await avviaFermo(studio, memo[`dest${fase}`] as string, nome) : false
    memo[`pubblicazione${fase}`] = esportazione.vista().evento?.fase === 'in-pubblicazione'
    salva()
    await window.api.autorunRicarica()
    // La pagina sta per sparire: niente esito da questa fase.
    return new Promise<Esito>(() => undefined)
  }
  /** La pagina nuova: adozione, ingressi, rilascio del cancello, esito e destinazione. */
  const dopoIlRicaricamento = async (nome: string, dest: string): Promise<Record<string, unknown>> => {
    const adottata = await finche(() => esportazione.riservata(), 8000)
    const ingressiSpenti = !ingressoAmmesso()
    await rilascia(nome)
    const evento = await terminale()
    const dopo = await ispeziona(dest)
    const e = evento?.esito
    const giro = {
      adottata,
      ingressiSpenti,
      tipo: e?.tipo,
      motivo: e && 'motivo' in e ? e.motivo : undefined,
      pulizia: e?.pulizia,
      soloSentinella: dopo.soloSentinella,
      pubblicata: dopo.altri.length > 1 && dopo.altri.every((r) => !r.startsWith('.lastra-')),
      sbloccato: await ioSbloccato()
    }
    esportazione.chiudiRiepilogo()
    return giro
  }
  if (fase === 0) {
    sessionStorage.removeItem(MEMO_RICARICA)
    for (const k of Object.keys(memo)) delete memo[k]
    return fermaERicarica('esporta-fh-write', 'ricarica-scrittura')
  }
  if (fase === 1) {
    memo.giro1 = typeof memo.dest0 === 'string' ? await dopoIlRicaricamento('esporta-fh-write', memo.dest0) : null
    salva()
    await closeAll()
    return fermaERicarica('esporta-rename', 'ricarica-pubblicazione')
  }
  const g1 = (memo.giro1 ?? {}) as Record<string, unknown>
  const g2 = typeof memo.dest1 === 'string' ? await dopoIlRicaricamento('esporta-rename', memo.dest1) : {}
  sessionStorage.removeItem(MEMO_RICARICA)
  await riportaAZero().catch(() => undefined)
  return chiudiControlli(
    [
      ['[1] copia trattenuta alla scrittura prima del ricaricamento', memo.fermo0 === true, 'pre'],
      ['[1] la pagina nuova adotta l\'esportazione a ingressi spenti', g1.adottata === true && g1.ingressiSpenti === true],
      ['[1] interrotta «sessione persa», pulizia riuscita, la sola sentinella', g1.tipo === 'interrotta' && g1.motivo === 'sessione-persa' && g1.pulizia === 'riuscita' && g1.soloSentinella === true],
      ['[1] I/O sbloccato', g1.sbloccato === true],
      ['[2] rename trattenuto prima del ricaricamento', memo.fermo1 === true && memo.pubblicazione1 === true, 'pre'],
      ['[2] la pagina nuova adotta l\'esportazione a ingressi spenti', g2.adottata === true && g2.ingressiSpenti === true],
      ['[2] conclusa, cartella pubblicata e nessuna provvisoria', g2.tipo === 'conclusa' && g2.pubblicata === true],
      ['[2] I/O sbloccato', g2.sbloccato === true]
    ],
    { fase, giro1: g1, giro2: g2 }
  )
}

/**
 * `ESPORTA-ANNULLA`: «Annulla» dal pulsante della barra, a copia in corso. Il pulsante c'è, si spegne alla pressione, e
 * l'esportazione finisce «annullata» con la pulizia riuscita e la sola sentinella; a fine esportazione il pulsante sparisce.
 */
async function controlloAnnulla(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const dest = await nuovaDestinazione('annulla')
  const fermo = await avviaFermo(studio, dest, 'esporta-fh-write')
  const aMeta = await ispeziona(dest)
  const bottone = document.getElementById('export-cancel') as HTMLButtonElement | null
  const visibile = bottone !== null && !bottone.hidden
  bottone?.click()
  await sleep(150)
  const spento = bottone?.getAttribute('aria-disabled') === 'true' || bottone?.disabled === true
  const chiesta = esportazione.vista().annullaChiesta
  await rilascia('esporta-fh-write')
  const evento = await terminale()
  const e = evento?.esito
  const dopo = await ispeziona(dest)
  await sleep(150)
  return chiudiControlli(
    [
      ['copia in corso: riserva presente e provvisoria con voci', fermo && aMeta.altri.length > 1, 'pre'],
      ['il pulsante «Annulla» è visibile', visibile, 'pre'],
      ['premuto, il pulsante si spegne e l\'annullo è chiesto', spento && chiesta],
      ['esportazione annullata', e?.tipo === 'annullata'],
      ['pulizia riuscita: nella destinazione resta la sola sentinella, intatta', e?.pulizia === 'riuscita' && dopo.soloSentinella],
      ['a fine esportazione il pulsante «Annulla» sparisce', bottone !== null && bottone.hidden === true],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { esito: esitoDi({ evento }), pulizia: e?.pulizia, voci: [aMeta.altri.length, dopo.altri.length] }
  )
}

/**
 * `ESPORTA-RIPETUTA`: (a) una seconda richiesta mentre la prima è riservata è «occupata»; (b) finita la prima si può
 * rifare, in un'altra destinazione, e si conclude; nella stessa è «già esportato».
 */
async function controlloRipetuta(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const dest = await nuovaDestinazione('ripetuta-1')
  const fermo = await avviaFermo(studio, dest, 'esporta-fh-write')
  // La seconda, direttamente dal ponte (il renderer la fermerebbe prima): niente destinazione, così se mai partisse finisce subito.
  await window.api.autorunManopola('destinazioneEsporta', null)
  const sessione = statoProtocollo.sessione
  const generazione = statoProtocollo.generazioneNota
  const richiesta = { sessione: sessione ?? '', generazione: generazione ?? -1, studio: studio.studyInstanceUID, voci: costruisciVoci(studio, selezioneIntera(studio)) }
  const seconda = await window.api.exportStart(richiesta)
  if (seconda.esito === 'riservata') await finche(async () => (await window.api.exportStato(seconda.id))?.esito !== undefined, 10_000)
  await rilascia('esporta-fh-write')
  const evento = await terminale()
  const prima = evento?.esito
  const p1 = await cartellaDi({ evento, dest, ispezione: await ispeziona(dest) })
  esportazione.chiudiRiepilogo()
  const altra = await esporta(studio, { tag: 'ripetuta-2' })
  const stessa = await esporta(studio, { dest })
  return chiudiControlli(
    [
      ['la prima esportazione è in corso (riserva presente)', fermo && sessione !== null && generazione !== null, 'pre'],
      ['[a] la seconda richiesta è rifiutata «occupato: esportazione»', seconda.esito === 'occupato' && seconda.motivo === 'esportazione'],
      ['[a] la prima si conclude comunque', prima?.tipo === 'conclusa' && p1.python.codice === 0],
      ['[b] la ripetizione in un\'altra destinazione si conclude', altra.evento?.esito?.tipo === 'conclusa'],
      ['[b] la ripetizione nella stessa destinazione è «già esportato»', stessa.evento?.esito?.tipo === 'interrotta' && stessa.evento.esito.motivo === 'studio-gia-esportato'],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { seconda, esiti: [esitoDi({ evento }), esitoDi(altra), esitoDi(stessa)] }
  )
}

/**
 * `ESPORTA-PRECEDENZA`: una richiesta `dicomfs://` ferma a corpo aperto (la visualizzazione sta leggendo): l'esportazione
 * aspetta, senza aprire un file della sorgente, e lo dice («in attesa»); finita la richiesta parte e si conclude.
 */
async function controlloPrecedenza(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const img = studio.series[0].instances[0]
  const chiave = img.imageId.match(/dicomfs:\/\/([^/]+)\//)?.[1] ?? ''
  await window.api.autorunManopola('sogliaStream', 1024)
  await cancello('on', 'dicomfs-pezzo')
  const flusso = fetch(`dicomfs://${chiave}/${encodeURIComponent(img.filePath)}`).then(
    (r) => r.arrayBuffer().then(() => r.status, () => -2),
    () => -1
  )
  const aperto = await trattenuto('dicomfs-pezzo')
  await cancello('sigilla', 'dicomfs-pezzo')
  // L'esportazione parte con la richiesta aperta; il suo primo file della sorgente è trattenuto (e contato) dal cancello.
  const dest = await nuovaDestinazione('precedenza')
  await cancello('on', 'esporta-lettura')
  esportazione.chiudiRiepilogo()
  await window.api.autorunManopola('destinazioneEsporta', dest)
  ultimoId = null
  await exportStudy(studio, selezioneIntera(studio))
  annotaId()
  await sleep(1200)
  const letture = await entrati('esporta-lettura')
  const inAttesa = esportazione.vista().evento?.inAttesa === true
  const inVolo = ((await cancello('contatori')) as { richieste: number }).richieste
  // La richiesta finisce (o la si lascia finire): l'esportazione può partire.
  await rilascia('dicomfs-pezzo')
  await window.api.autorunManopola('sogliaStream', 0)
  await flusso
  const parte = await trattenuto('esporta-lettura')
  await rilascia('esporta-lettura')
  const evento = await terminale()
  const e = evento?.esito
  return chiudiControlli(
    [
      ['la richiesta dicomfs:// è ferma a corpo aperto', aperto && inVolo > 0, 'pre'],
      ['nessuna lettura dell\'esportazione mentre la richiesta è aperta', letture === 0],
      ['l\'esportazione dice di essere in attesa', inAttesa],
      ['finita la richiesta l\'esportazione parte', parte],
      ['esportazione conclusa', e?.tipo === 'conclusa'],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { letture, inAttesa, inVolo, esito: esitoDi({ evento }) }
  )
}

// ---------------------------------------------------------------------------------------------
// Ingressi

/**
 * Una chiamata al ponte che, a regola spenta, resterebbe ferma a un cancello: la si aspetta un attimo. Torna come è finita
 * (`risolta`, `rigettata` o `ferma`) e quante volte il cancello `nome` ha visto passare qualcuno; poi lo rilascia.
 */
async function provaIngresso(nome: string, chiamata: () => Promise<unknown>): Promise<{ fine: 'risolta' | 'rigettata' | 'ferma'; entrati: number }> {
  await cancello('on', nome)
  const p = chiamata().then(
    () => 'risolta' as const,
    () => 'rigettata' as const
  )
  const fine = await Promise.race([p, sleep(1500).then(() => 'ferma' as const)])
  const passati = await entrati(nome)
  await rilascia(nome)
  await p
  return { fine, entrati: passati }
}

/** La richiesta diretta al ponte (il renderer la fermerebbe prima), senza destinazione: se mai partisse, finisce annullata. */
function richiestaDiretta(studio: StudyInfo): Parameters<typeof window.api.exportStart>[0] {
  return {
    sessione: statoProtocollo.sessione ?? '',
    generazione: statoProtocollo.generazioneNota ?? -1,
    studio: studio.studyInstanceUID,
    voci: costruisciVoci(studio, selezioneIntera(studio))
  }
}

/** Una richiesta diretta che parte davvero (a regola spenta): se ne tiene l'id, così `riportaAZero` la ferma. */
async function richiediDiretta(studio: StudyInfo): Promise<Awaited<ReturnType<typeof window.api.exportStart>>> {
  const r = await window.api.exportStart(richiestaDiretta(studio))
  if (r.esito === 'riservata') ultimoId = r.id
  return r
}

/**
 * `ESPORTA-INGRESSI`, quattro momenti, ognuno con la sua partenza:
 * - (a) un trascinamento fermo allo `stat` (ingresso in volo): l'esportazione non parte né dal controllo né dal ponte
 *   («occupato: ingressi»), e il dialogo della destinazione non si apre;
 * - (b) con l'esportazione riservata «Apri» e «Apri CD» sono spenti, e le vie dirette (trascinamento, avvio della scansione,
 *   ricerca del disco) sono rifiutate prima di ogni attesa: nessuna ricerca sul disco, nessuna scansione; finita l'esportazione
 *   la stessa scansione è accettata (il rifiuto era la riserva);
 * - (c) con l'ammissione spenta (`senzaIngressi`) e un trascinamento fermo, l'esportazione si riserva comunque: lo scarto
 *   dell'ingresso a `autorizza` regge da solo, la radice non è autorizzata e nessuno studio si apre;
 * - (d) una scansione vera in corso: «occupato: scansioni» (il cablaggio di `scansioniInCorso`).
 */
async function controlloIngressi(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const radiceStudio = radiceDi(ctx, 'studio')
  const radiceReferto = radiceDi(ctx, 'solo-referti')
  const radiceSerie = radiceDi(ctx, 'senza-preambolo')
  const dest = await nuovaDestinazione('ingressi')
  const prima = await ispeziona(dest)
  const controlli: Controlli = []

  // (a) trascinamento fermo allo stat
  await window.api.autorunManopola('destinazioneEsporta', null)
  await cancello('on', 'trascinamento-stat')
  await cancello('on', 'esporta-dialogo')
  const apertura = openPath(radiceSerie)
  const fermoA = await trattenuto('trascinamento-stat')
  const guardiaA = esportazionePossibile(studio)
  esportazione.chiudiRiepilogo()
  await exportStudy(studio, selezioneIntera(studio))
  const dopoClicA = esportazione.vista().fase
  const dirette = await window.api.exportStart(richiestaDiretta(studio))
  if (dirette.esito === 'riservata') ultimoId = dirette.id
  const dialogoA = await entrati('esporta-dialogo')
  await rilascia('esporta-dialogo')
  if (dirette.esito === 'riservata') await finche(async () => (await window.api.exportStato(dirette.id))?.esito !== undefined, 10_000)
  await rilascia('trascinamento-stat')
  await apertura
  const apertaA = studioDi(radiceSerie) !== undefined
  controlli.push(
    ['(a) un trascinamento è fermo allo stat con lo studio aperto', fermoA && state.studies.includes(studio), 'pre'],
    ['(a) la guardia del controllo non lo permette', !guardiaA.possibile && dopoClicA === 'inattiva'],
    ['(a) la richiesta diretta è «occupato: ingressi»', dirette.esito === 'occupato' && dirette.motivo === 'ingressi'],
    ['(a) il dialogo della destinazione non si è aperto', dialogoA === 0],
    ['(a) finito il trascinamento la cartella si apre', apertaA]
  )
  const aperto = studioDi(radiceSerie)
  if (aperto) await closeStudy(aperto).catch(() => undefined)
  const studioB = studioDi(radiceStudio) ?? (await apriRadice(radiceStudio))
  if (!studioB) return guasto('lo studio di prova non si riapre')

  // (b) con l'esportazione riservata (gli id nella forma che il main accetta: altrimenti il rifiuto sarebbe per l'id)
  const idProva1 = `scan-${crypto.randomUUID()}`
  const idProva2 = `scan-${crypto.randomUUID()}`
  const fermoB = await avviaFermo(studioB, dest, 'esporta-fh-write')
  const bottoni = ['btn-open', 'btn-open-cd'].map((id) => (document.getElementById(id) as HTMLButtonElement | null)?.disabled === true)
  // Una ricerca del disco che finisce a esportazione in corso non riaccende «Apri CD» (la regola sta in un posto solo).
  emit('media-search')
  await sleep(150)
  const dopoRicerca = (document.getElementById('btn-open-cd') as HTMLButtonElement | null)?.disabled === true
  // Un rilascio di file sulla sidebar: nessun riquadro «Rilascia», nessuna riga «trascinata» nel registro, nessun studio.
  const lato = document.getElementById('sidebar') as HTMLElement
  const dt = new DataTransfer()
  dt.items.add(new File([''], 'rilascio.dcm'))
  await window.api.diagMark('MARCA-RILASCIO')
  for (const tipo of ['dragenter', 'dragover', 'drop']) lato.dispatchEvent(new DragEvent(tipo, { dataTransfer: dt, bubbles: true, cancelable: true }))
  await sleep(200)
  const riquadro = lato.classList.contains('drop-files')
  const righe = ((await window.api.autorunRegistro('MARCA-RILASCIO')) as string[] | null) ?? []
  const trascinata = righe.some((r) => r.includes('trascinata'))
  const messaggio = document.getElementById('status-msg')?.textContent ?? ''
  const mostraRifiuto = messaggio === t('errore.esportazioneInCorso')
  const nStudi = state.studies.length
  const trascinato = await provaIngresso('trascinamento-stat', () => window.api.openDroppedPath(radiceReferto))
  const scansione = await provaIngresso('scan-start', () => window.api.startScan(radiceStudio, idProva1))
  await window.api.cancelScan(idProva1).catch(() => undefined)
  await cancello('on', 'apri-cd')
  const disco_ = window.api.openMedia(false).then((r) => r.status, () => 'rigettata')
  const media = await Promise.race([disco_, sleep(1500).then(() => 'ferma')])
  const ricerche = await entrati('apri-cd')
  await rilascia('apri-cd')
  await disco_
  const intanto = esportazione.riservata()
  await rilascia('esporta-fh-write')
  const evento = await terminale()
  const dopoB = await ispeziona(dest)
  // Finita l'esportazione la stessa scansione è accettata: il rifiuto di prima era la riserva.
  let motivoRifiuto = ''
  const accettata = await window.api.startScan(radiceStudio, idProva2).then(
    () => true,
    (err) => {
      motivoRifiuto = String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']*': (Error: )?/, '').slice(0, 80)
      return false
    }
  )
  await window.api.cancelScan(idProva2).catch(() => undefined)
  controlli.push(
    ['(b) l\'esportazione è riservata e ferma sulla scrittura', fermoB && intanto, 'pre'],
    ['(b) «Apri» e «Apri CD» sono spenti', bottoni[0] && bottoni[1]],
    ['(b) il trascinamento diretto è rigettato prima di ogni attesa', trascinato.fine === 'rigettata' && trascinato.entrati === 0],
    ['(b) la scansione diretta è rigettata prima di ogni attesa', scansione.fine === 'rigettata' && scansione.entrati === 0],
    ['(b) «Apri CD» diretto risponde «esportazione», senza cercare sul disco', media === 'esportazione' && ricerche === 0],
    ['(b) una ricerca del disco finita a esportazione in corso non riaccende «Apri CD»', dopoRicerca],
    ['(b) un rilascio sulla sidebar: nessun riquadro, nessuna riga «trascinata», il motivo in barra', !riquadro && !trascinata && mostraRifiuto],
    ['(b) nessuno studio in più', state.studies.length === nStudi],
    ['(b) l\'esportazione si conclude', evento?.esito?.tipo === 'conclusa' && dopoB.altri.length > 1],
    ['(b) finita l\'esportazione la stessa scansione è accettata', accettata]
  )

  // (c) ammissione spenta, trascinamento fermo: regge lo scarto a `autorizza`
  const studioC = studioDi(radiceStudio)
  if (!studioC) return guasto('lo studio di prova non è più aperto')
  const nStudiC = state.studies.length
  await manopola('senzaIngressi', true)
  const destC = await nuovaDestinazione('ingressi-c')
  await window.api.autorunManopola('destinazioneEsporta', destC)
  await cancello('on', 'trascinamento-stat')
  await cancello('on', 'esporta-dialogo')
  const aperturaC = openPath(radiceReferto)
  const fermoC = await trattenuto('trascinamento-stat')
  const riserva = await richiediDiretta(studioC)
  const nelDialogo = await trattenuto('esporta-dialogo')
  await rilascia('trascinamento-stat')
  await aperturaC
  await sleep(300)
  const apertaC = studioDi(radiceReferto) !== undefined || state.studies.length !== nStudiC
  if (riserva.esito === 'riservata') await window.api.exportCancel(riserva.id).catch(() => null)
  await rilascia('esporta-dialogo')
  await manopola('senzaIngressi', false)
  controlli.push(
    ['(c) un trascinamento è fermo e l\'esportazione si riserva comunque (ammissione spenta)', fermoC && riserva.esito === 'riservata' && nelDialogo, 'pre'],
    ['(c) la cartella trascinata non si apre (radice non autorizzata)', !apertaC]
  )
  await terminale(15_000)
  await window.api.autorunManopola('destinazioneEsporta', null)

  // (d) una scansione vera in corso
  if (!ctx.dirBig) return guasto('la cartella grande di DVIEW_AUTORUN')
  const aperturaD = openPath(ctx.dirBig)
  const inScansione = await finche(() => state.scans.size > 0, 15_000)
  const guardiaD = esportazionePossibile(studioC)
  const direttaD = await window.api.exportStart(richiestaDiretta(studioC))
  if (direttaD.esito === 'riservata') ultimoId = direttaD.id
  const ancoraD = state.scans.size > 0
  controlli.push(
    ['(d) una scansione è in corso', inScansione && ancoraD, 'pre'],
    ['(d) la guardia del controllo non lo permette', !guardiaD.possibile],
    ['(d) la richiesta diretta è «occupato: scansioni»', direttaD.esito === 'occupato' && direttaD.motivo === 'scansioni']
  )
  await closeAll().catch(() => undefined)
  await aperturaD.catch(() => undefined)
  controlli.push(['I/O sbloccato', await ioSbloccato()])
  return chiudiControlli(controlli, { dirette, trascinato, scansione, media, ricerche, bottoni, motivoRifiuto, riserva: riserva.esito, direttaD, guardiaD: guardiaD.possibile, prima: prima.soloSentinella })
}

// ---------------------------------------------------------------------------------------------
// Residui e ambiguità

/** Le voci di una destinazione senza quelle sotto `cartella` (la cartella esportata): lo stato che non deve cambiare. */
const senzaCartella = (voci: VoceElenco[], cartella: string | undefined): string =>
  JSON.stringify(voci.filter((v) => cartella === undefined || (v.rel !== cartella && !v.rel.startsWith(`${cartella}/`))).map((v) => [v.rel, v.tipo, v.byte, v.sha]))

/**
 * `ESPORTA-RESIDUO`: stato iniziale proprio. Una destinazione con la sentinella, una provvisoria lasciata da un'esportazione
 * annullata con la pulizia spenta (con dentro un file in più messo dal passo) e un **file** chiamato come una provvisoria:
 * la successiva esportazione segnala la sola cartella (un residuo, non due), e a fine passo la destinazione è identica allo
 * stato iniziale, byte per byte, salvo la cartella esportata.
 */
async function controlloResiduo(ctx: Contesto): Promise<Esito> {
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return guasto('lo studio di prova non si apre')
  const dest = await nuovaDestinazione('residuo')
  // 1. la provvisoria lasciata: annullata a copia in corso con la pulizia spenta.
  await manopola('senzaPulizia', true)
  const fermo = await avviaFermo(studio, dest, 'esporta-fh-write')
  if (ultimoId !== null) await window.api.exportCancel(ultimoId)
  await rilascia('esporta-fh-write')
  const interrotta = await terminale()
  await manopola('senzaPulizia', false)
  const lasciata = (await ispeziona(dest)).voci.find((v) => v.tipo === 'cartella' && /^\.lastra-[0-9a-f-]{36}\.parziale$/.test(v.rel))
  if (lasciata) await disco('scrivi', `${dest}/${lasciata.rel}/IN_PIU.bin`, btoa('un file in più, messo dal passo'))
  // 2. un file (non una cartella) col nome di una provvisoria.
  await disco('scrivi', `${dest}/.lastra-${crypto.randomUUID()}.parziale`, btoa('un file, non una cartella'))
  const iniziale = await ispeziona(dest)
  esportazione.chiudiRiepilogo()
  // 3. la successiva esportazione, nella stessa destinazione.
  const corsa = await esporta(studio, { dest })
  const e = corsa.evento?.esito
  const residui = corsa.evento?.residui
  // La cartella esportata: quella che non è una provvisoria (la prima della lista sarebbe il residuo).
  const nome = corsa.ispezione.voci.find((v) => v.tipo === 'cartella' && !v.rel.includes('/') && !v.rel.startsWith('.lastra-'))?.rel
  const log = await registro(['ESPORTAZIONE residui segnalati: 1', 'ESPORTAZIONE residui segnalati: 2'])
  const finale = corsa.ispezione
  return chiudiControlli(
    [
      ['la provvisoria è lasciata dall\'annullo con la pulizia spenta', fermo && interrotta?.esito?.tipo === 'annullata' && lasciata !== undefined, 'pre'],
      ['stato iniziale: sentinella, una provvisoria con un file in più, un file col nome di una provvisoria', iniziale.sentinellaIntatta && iniziale.voci.some((v) => v.rel.endsWith('IN_PIU.bin')) && iniziale.voci.filter((v) => /^\.lastra-.*\.parziale$/.test(v.rel)).length === 2, 'pre'],
      ['l\'esportazione si conclude', e?.tipo === 'conclusa' && nome !== undefined],
      ['segnala un residuo, non due (la sola cartella)', residui === 1],
      ['il registro dice «residui segnalati: 1» e mai «2»', log.log[0] >= 1 && log.log[1] === 0],
      ['la destinazione è identica allo stato iniziale, salvo la cartella esportata', senzaCartella(finale.voci, nome) === senzaCartella(iniziale.voci, undefined)],
      ['I/O sbloccato', await ioSbloccato()]
    ],
    { residui, interrotta: interrotta?.esito?.tipo, voci: [iniziale.voci.length, finale.voci.length] }
  )
}

/** Una richiesta diretta con le voci date, per le prove di ambiguità. */
const richiestaDi = (studio: string, voci: Array<{ chiave: string; percorso: string }>): Parameters<typeof window.api.exportStart>[0] => ({
  sessione: statoProtocollo.sessione ?? '',
  generazione: statoProtocollo.generazioneNota ?? -1,
  studio,
  voci
})

/**
 * `ESPORTA-AMBIGUO`: `testdata-ambiguo` (due studi che condividono una serie, uno senza StudyInstanceUID) e una copia di uno studio
 * con un file copiato sotto un altro nome (stesso SOP). Il pulsante è spento; il ponte rifiuta, in prove separate: la chiave
 * `senza-uid|…`, la serie condivisa anche con **soli file propri**, un file dell'altro studio, la collisione di SOP.
 */
async function controlloAmbiguo(ctx: Contesto): Promise<Esito> {
  await openPath(ctx.dir.replace(/testdata$/, 'testdata-ambiguo'))
  const studi = [...state.studies]
  const ambigui = studi.filter((s) => s.ambiguo === true)
  const senzaUid = ambigui.find((s) => s.studyInstanceUID.startsWith('senza-uid|'))
  const condiviso = ambigui.find((s) => s !== senzaUid)
  const altro = ambigui.find((s) => s !== senzaUid && s !== condiviso)
  const bottoni = ambigui.map((s) => esportazionePossibile(s).possibile)
  const vociDi = (s: StudyInfo): Array<{ chiave: string; percorso: string }> => costruisciVoci(s, selezioneIntera(s))
  const rifiutate: Record<string, string> = {}
  const prova = async (nome: string, studio: string, voci: Array<{ chiave: string; percorso: string }>): Promise<void> => {
    const r = await window.api.exportStart(richiestaDi(studio, voci))
    if (r.esito === 'riservata') ultimoId = r.id
    rifiutate[nome] = r.esito === 'rifiutata' ? r.motivo : r.esito
  }
  // La serie condivisa è attribuita a uno solo degli studi nell'elenco: i file propri di ognuno si prendono dall'insieme, per cartella.
  const tutte = [...new Map(ambigui.flatMap(vociDi).map((v) => [v.percorso, v])).values()]
  const propri = (_s: StudyInfo, cartella: string): Array<{ chiave: string; percorso: string }> => tutte.filter((v) => v.percorso.includes(`/${cartella}/`))
  if (senzaUid) await prova('senza-uid', senzaUid.studyInstanceUID, vociDi(senzaUid))
  // A e B (`…3.1` e `…4.1`, `STUDIO_A` e `STUDIO_B`) condividono la serie: qui solo i file propri di A, poi quelli di A con uno di B.
  const a = ambigui.find((s) => s.studyInstanceUID.endsWith('.3.1'))
  if (a) {
    await prova('serie-condivisa', a.studyInstanceUID, propri(a, 'STUDIO_A'))
    const deB = propri(a, 'STUDIO_B')
    await prova('file-dell-altro', a.studyInstanceUID, [...propri(a, 'STUDIO_A'), ...deB.slice(0, 1)])
  }
  // La collisione: uno studio non ambiguo con un file copiato sotto un altro nome, stesso SOP.
  await closeAll().catch(() => undefined)
  const copia = await disco<string>('copia', radiceDi(ctx, 'studio'), 'ambiguo-sop')
  const orig = await disco<VoceElenco[]>('elenco', copia)
  const unFile = orig.find((v) => v.tipo === 'file' && v.rel.endsWith('.dcm'))?.rel
  if (unFile) await disco('sostituisci', `${copia}/${unFile}`, `${copia}/DUPLICATO_STESSO_SOP.dcm`)
  const studio = await apriRadice(copia)
  let collisione = 'studio non aperto'
  let misuraCollisione: unknown = null
  if (studio) {
    const voci = vociDi(studio)
    const primo = voci[0]
    const duplicato = `${copia}/DUPLICATO_STESSO_SOP.dcm`
    const censito = voci.some((v) => v.percorso === duplicato)
    await prova('sop-ripetuto', studio.studyInstanceUID, censito ? voci : [...voci, { chiave: primo.chiave, percorso: duplicato }])
    collisione = rifiutate['sop-ripetuto']
    misuraCollisione = { censito, voci: voci.length }
  }
  const nessuna = await ispeziona(await disco<string>('nuova', 'ambiguo-nulla'))
  return chiudiControlli(
    [
      ['tre studi ambigui aperti (due con una serie in comune, uno senza StudyInstanceUID)', ambigui.length === 3 && senzaUid !== undefined && condiviso !== undefined && altro !== undefined, 'pre'],
      ['l\'esportazione non è possibile su nessuno dei tre', bottoni.length === 3 && bottoni.every((b) => !b)],
      ['[a] chiave «senza-uid|…»: rifiutata «studio ambiguo»', rifiutate['senza-uid'] === 'studio-ambiguo'],
      ['[b] serie condivisa con soli file propri: rifiutata «studio ambiguo»', rifiutate['serie-condivisa'] === 'studio-ambiguo'],
      ['[c] un file dell\'altro studio: rifiutata «studio diverso»', rifiutate['file-dell-altro'] === 'studio-diverso'],
      ['[d] due file con lo stesso SOP: rifiutata «sop ripetuto»', collisione === 'sop-ripetuto'],
      ['nessuna richiesta è partita', nessuna.soloSentinella && Object.values(rifiutate).every((m) => m !== 'riservata')]
    ],
    { rifiutate, bottoni, studi: studi.length, ambigui: ambigui.length, misuraCollisione }
  )
}

// ---------------------------------------------------------------------------------------------
// Schermate (il pannello dal vivo: clic veri, nei due temi)

const dom = <T extends HTMLElement>(sel: string): T | null => document.querySelector<T>(sel)
const statoPannello = (): string | undefined => dom('#export-panel')?.dataset.stato

/** La crocetta della card di `studio`: accesa (con il suo titolo) anche a esportazione in corso, perché chiudere uno studio non è un ingresso. */
const crocettaAccesa = (studio: StudyInfo): boolean => {
  const b = document.querySelector<HTMLButtonElement>(`#study-list .study-card[data-study-uid="${CSS.escape(studio.studyInstanceUID)}"] .study-close`)
  return b !== null && !b.hasAttribute('aria-disabled') && b.title === t('sidebar.chiudiStudio.titolo')
}

/** Una scelta del tema che il passo restituisce com'era. */
const temaAttuale = (): 'dark' | 'light' => (document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark')

/**
 * Una passata dell'interfaccia vera, con i clic dell'utente: pulsante «Esporta» (avvertenza la prima volta), «Continua», scelta,
 * barra con «Annulla» a copia in corso, «Annulla» premuto, riepilogo dell'annullo, seconda esportazione fino alla conclusione.
 * Gli screenshot si numerano dopo i vecchi (23-27); nel tema chiaro portano il suffisso `-chiaro`.
 */
async function passataSchermate(ctx: Contesto, suffisso: string): Promise<Controlli> {
  const c: Controlli = []
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!studio) return [['lo studio di prova si apre', false, 'pre']]
  const card = (): HTMLElement | null => [...document.querySelectorAll<HTMLElement>('.study-card')].find((x) => x.dataset.studyUid === studio.studyInstanceUID) ?? null
  const pulsante = (): HTMLButtonElement | null => card()?.querySelector<HTMLButtonElement>('.study-export') ?? null
  const clic = async (sel: string): Promise<boolean> => {
    const el = dom<HTMLButtonElement>(sel)
    if (!el) return false
    el.click()
    await sleep(120)
    return true
  }
  localStorage.removeItem('lastra-export-avvertenza')
  const dest1 = await nuovaDestinazione(`schermate-1${suffisso}`)
  await window.api.autorunManopola('destinazioneEsporta', dest1)
  // 1. il pulsante: la prima volta l'avvertenza
  c.push(['il pulsante «Esporta» è acceso', pulsante() !== null && pulsante()?.getAttribute('aria-disabled') !== 'true', 'pre'])
  pulsante()?.click()
  await sleep(150)
  c.push(['primo uso: il pannello mostra l\'avvertenza', statoPannello() === 'avvertenza' && dom('#export-avvertenza-ok') !== null])
  await shot(`23-esporta-avvertenza${suffisso}`)
  // 2. «Continua»: la scelta, e l'avvertenza è ricordata
  await clic('#export-avvertenza-ok')
  c.push(['«Continua»: il pannello è la scelta, con «Scegli la cartella»', statoPannello() === 'scelta' && dom('#export-scegli') !== null && dom('#export-scegli')?.hasAttribute('disabled') === false])
  c.push(['l\'avvertenza è ricordata', localStorage.getItem('lastra-export-avvertenza') === '1'])
  await shot(`24-esporta-scelta${suffisso}`)
  // 3. «Scegli la cartella»: l'esportazione parte e si ferma sulla prima scrittura (barra con «Annulla»)
  await cancello('on', 'esporta-fh-write')
  ultimoId = null
  await clic('#export-scegli')
  const fermo = await trattenuto('esporta-fh-write')
  annotaId()
  await sleep(250)
  const barra = dom('#export-progress')
  const annulla = dom<HTMLButtonElement>('#export-cancel')
  c.push(['a copia in corso: pannello «in corso», barra e «Annulla» visibili', fermo && statoPannello() === 'in-corso' && barra?.hidden === false && annulla?.hidden === false])
  c.push(['la crocetta dello studio resta accesa a esportazione in corso', crocettaAccesa(studio)])
  // Un avviso fisso in barra (il grado più basso) non copre «Annulla», che resta raggiungibile.
  impostaAvvisoFisso(1, t('stato.chiusuraNonConfermata'))
  await sleep(150)
  const ar = annulla?.getBoundingClientRect()
  const sopra = ar ? document.elementFromPoint(ar.left + ar.width / 2, ar.top + ar.height / 2) : null
  c.push(['con un avviso fisso in barra «Annulla» è visibile e raggiungibile', annulla?.hidden === false && sopra !== null && (sopra === annulla || annulla?.contains(sopra) === true)])
  togliAvvisoFisso(1)
  await sleep(150)
  // Lo stesso con un avviso qualunque (`warn`) che copre la barra di avanzamento: «Annulla» resta raggiungibile.
  setStatus(t('stato.avvioInAttesa'), 'warn')
  await sleep(150)
  const br = annulla?.getBoundingClientRect()
  const sopraWarn = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null
  c.push(['con un avviso qualunque in barra «Annulla» è visibile e raggiungibile', annulla?.hidden === false && sopraWarn !== null && (sopraWarn === annulla || annulla?.contains(sopraWarn) === true)])
  clearStatus()
  await sleep(150)
  await shot(`25-esporta-copia${suffisso}`)
  // 4. «Annulla»: premuto si spegne e l'annullo è chiesto
  annulla?.click()
  await sleep(200)
  c.push(['«Annulla» premuto: spento e annullo chiesto', annulla?.getAttribute('aria-disabled') === 'true' && esportazione.vista().annullaChiesta])
  await shot(`26-esporta-annullo${suffisso}`)
  await rilascia('esporta-fh-write')
  const annullata = await terminale()
  const sparita = await finche(() => statoPannello() === 'fine' && barra?.hidden === true && annulla?.hidden === true, 3000)
  c.push(['annullata: pannello «fine» con il riepilogo, barra e «Annulla» spariti', annullata?.esito?.tipo === 'annullata' && sparita])
  await shot(`27-esporta-annullata${suffisso}`)
  await clic('#export-fatto')
  c.push(['«Fatto» chiude il pannello', statoPannello() === undefined])
  c.push(['la destinazione è com\'era: la sola sentinella', (await ispeziona(dest1)).soloSentinella])
  // 5. una seconda esportazione fino alla fine (l'avvertenza non torna)
  const dest2 = await nuovaDestinazione(`schermate-2${suffisso}`)
  await window.api.autorunManopola('destinazioneEsporta', dest2)
  pulsante()?.click()
  await sleep(150)
  c.push(['secondo uso: il pannello è la scelta, senza avvertenza', statoPannello() === 'scelta'])
  ultimoId = null
  await clic('#export-scegli')
  await finche(() => esportazione.vista().evento?.id !== undefined, 5000)
  annotaId()
  const conclusa = await terminale()
  await sleep(250)
  c.push(['conclusa: pannello «fine» con «Mostra nella cartella» e il nome della cartella', conclusa?.esito?.tipo === 'conclusa' && statoPannello() === 'fine' && dom('#export-mostra') !== null && dom('.export-cartella') !== null])
  await shot(`28-esporta-conclusa${suffisso}`)
  await clic('#export-fatto')
  await closeAll().catch(() => undefined)
  return c
}

/** `ESPORTA-SCHERMATE`: la passata, nel tema in uso e poi nell'altro (il tema d'ingresso si restituisce). */
async function controlloSchermate(ctx: Contesto): Promise<Esito> {
  const inizio = temaAttuale()
  const altro = inizio === 'dark' ? 'light' : 'dark'
  const controlli: Controlli = []
  try {
    for (const [tema, suffisso] of [[inizio, ''], [altro, altro === 'light' ? '-chiaro' : '-scuro']] as const) {
      setTheme(tema, false)
      await sleep(200)
      const dentro = await passataSchermate(ctx, suffisso)
      for (const [nome, ok, pre] of dentro) controlli.push([`[${tema}] ${nome}`, ok, pre])
    }
  } finally {
    setTheme(inizio, false)
  }
  controlli.push(['I/O sbloccato', await ioSbloccato()])
  return chiudiControlli(controlli, { temi: [inizio, altro] })
}

// ---------------------------------------------------------------------------------------------
// Registro

interface ConteggiRegistro {
  log: number[]
  csv: number[]
  righe: number
}
const registro = (frasi: string[]): Promise<ConteggiRegistro> => disco<ConteggiRegistro>('registro', frasi)

/**
 * `ESPORTA-REGISTRO`: dopo una conclusione piena, una parziale (un file non rappresentabile) e un'interruzione
 * («Annulla» a copia in corso) il registro diagnostico e il dettaglio per file non portano né il nome della cartella
 * esportata (che è fatto di dati del paziente), né il percorso della destinazione, né quello della provvisoria. Le tre
 * righe del motivo ci sono (la prova non è su un registro vuoto).
 */
async function controlloRegistro(ctx: Contesto): Promise<Esito> {
  const prima = await registro(['ESPORTAZIONE conclusa', 'ESPORTAZIONE interrotta: annullata', 'ESPORTAZIONE avviata'])
  const referti = await apriRadice(radiceDi(ctx, 'solo-referti'))
  const parziale = await apriRadice(radiceDi(ctx, 'non-rappresentabile'))
  const studio = await apriRadice(radiceDi(ctx, 'studio'))
  if (!referti || !parziale || !studio) return guasto('gli studi di prova non si aprono')
  const a = await esporta(referti, { tag: 'registro-a' })
  const b = await esporta(parziale, { tag: 'registro-b' })
  // Il nome della cartella dello studio si legge da un'esportazione piena; l'interruzione è una seconda, a copia in corso.
  const c = await esporta(studio, { tag: 'registro-c' })
  const destD = await nuovaDestinazione('registro-d')
  const fermo = await avviaFermo(studio, destD, 'esporta-fh-write')
  if (ultimoId !== null) await window.api.exportCancel(ultimoId)
  await rilascia('esporta-fh-write')
  const evento = await terminale()
  const nomi = [a, b, c].map((x) => cartellaPubblicata(x))
  const frasi = [
    ...nomi.filter((n): n is string => n !== undefined),
    a.dest,
    b.dest,
    c.dest,
    destD,
    '.lastra-',
    '.parziale',
    'lastra-esporta-'
  ]
  const dopo = await registro(['ESPORTAZIONE conclusa', 'ESPORTAZIONE interrotta: annullata', 'ESPORTAZIONE avviata'])
  const conta = await registro(frasi)
  const visti = frasi.map((f, i) => ({ i, log: conta.log[i], csv: conta.csv[i] })).filter((x) => x.log > 0 || x.csv > 0)
  const delta = (k: number): number => dopo.log[k] - prima.log[k]
  return chiudiControlli(
    [
      ['quattro esportazioni fatte: tre concluse e una fermata a copia in corso', [a, b, c].every((x) => x.evento?.esito?.tipo === 'conclusa') && fermo, 'pre'],
      ['l\'ultima è annullata', evento?.esito?.tipo === 'annullata', 'pre'],
      ['i nomi delle tre cartelle sono noti', nomi.every((n) => n !== undefined), 'pre'],
      ['il registro ha le righe di avvio (quattro), di conclusione (tre) e di interruzione (una)', delta(2) === 4 && delta(0) === 3 && delta(1) === 1],
      ['nessun nome di cartella, destinazione o provvisoria nel registro', visti.filter((x) => x.log > 0).length === 0],
      ['nessuno nel dettaglio per file', visti.filter((x) => x.csv > 0).length === 0]
    ],
    { frasi: frasi.length, visti, righeLog: conta.righe, delta: [delta(0), delta(1), delta(2)] }
  )
}

// ---------------------------------------------------------------------------------------------
// Esecuzione

/** Lo stato dell'interfaccia all'ingresso dello scenario: ogni passo lo rimette com'era (come in 1.3.8). */
async function riportaAZero(): Promise<void> {
  // Cancelli: nessuno trattiene più qualcuno, nessuno resta acceso.
  for (const nome of [...CANCELLI_ESPORTA, ...CANCELLI_ALTRI]) await cancello('rilascia', nome)
  // Manopole: tutte spente.
  for (const nome of MANOPOLE_ESPORTA) await manopola(nome, false)
  await window.api.autorunManopola('senzaAccumulo', false)
  await window.api.autorunManopola('destinazioneEsporta', null)
  await window.api.autorunManopola('alteraDestinazione', 0)
  await window.api.autorunManopola('radiciDisco', null)
  await window.api.autorunManopola('scansioniDaFallire', 0)
  // Un'esportazione ancora riservata si ferma (e si aspetta il suo esito), poi tutto si chiude.
  if (esportazione.riservata()) {
    await esportazione.annulla()
    await terminale(20_000)
  }
  // Un'esportazione che il controllo non vede più (studio chiuso) ma il main sì: si ferma dal ponte.
  if (ultimoId !== null) {
    const ev = await window.api.exportStato(ultimoId).catch(() => null)
    if (ev && ev.esito === undefined) {
      await window.api.exportCancel(ultimoId).catch(() => null)
      await terminale(20_000)
    }
  }
  if (state.studies.length > 0 || state.layout !== '1x1' || state.scans.size > 0) await closeAll().catch(() => undefined)
  esportazione.chiudiRiepilogo()
  cache.purgeCache()
  localStorage.removeItem('lastra-export-avvertenza')
}

/**
 * Un controllo negativo: la manopola spegne una regola, il passo che la riguarda deve fallire
 * proprio nei controlli attesi, con le precondizioni soddisfatte (`ammesse`: precondizioni che la
 * manopola stessa spegne, dichiarate nella riga).
 */
const rossoEsporta = (nome: string, nomeManopola: string, attesi: string[], f: () => Promise<Esito>, tempoMassimo?: number, ammesse: string[] = []): Promise<void> =>
  banco.rosso({ tag: `ESPORTA-ROSSO-${nome}`, nomeManopola, attesi, f, tempoMassimo, ammesse })

/** I controlli negativi: ognuno spegne una regola e il passo che la riguarda deve fallire dove la regola protegge. */
async function rossiEsporta(ctx: Contesto): Promise<void> {
  await rossoEsporta('IDENTITA', 'senzaIdentita', ['[a] file censito', '[b] riferimento senza', '[c] stesso studio'], () => controlloIdentita(ctx, ['a', 'b', 'c']))
  await rossoEsporta('CENSITO', 'senzaCensito', ['[d] PatientID letto', '[e1] referto senza SOP', '[e2] lo stesso'], () => controlloIdentita(ctx, ['d', 'e1', 'e2']))
  await rossoEsporta('ACCUMULO', 'senzaAccumulo', ['[e1] referto senza SOP'], () => controlloIdentita(ctx, ['e1', 'e2']))
  await rossoEsporta('SOP', 'senzaSop', ['esportazione interrotta «contenuto cambiato»'], () => controlloSopCambiato(ctx))
  await rossoEsporta('REALPATH', 'senzaRealpath', ['esportazione interrotta «destinazione non valida»', 'nessuna scrittura nella cartella'], () => controlloCollegamento(ctx))
  await rossoEsporta('VOLUME-DESTINAZIONE', 'senzaVolumeDestinazione', ['[1] nessuna provvisoria creata', '[2] nessuna voce creata dopo'], () => controlloDestinazioneRimontata(ctx))
  await rossoEsporta('VOLUME-DOPO-CREAZIONE', 'senzaVolumeDopoCreazione', ['[3] interruzione «destinazione cambiata»', '[3] provvisoria tolta'], () => controlloDestinazioneRimontata(ctx))
  await rossoEsporta('LUNGHEZZA', 'senzaLunghezza', ['[a] verifica fallita'], () => controlloVerifica(ctx, ['a']))
  await rossoEsporta('ELENCO-PROVVISORIA', 'senzaElencoProvvisoria', ['[b] verifica fallita'], () => controlloVerifica(ctx, ['b']))
  await rossoEsporta('VERIFICATORE', 'senzaVerificatore', ['[c] verifica fallita'], () => controlloVerifica(ctx, ['c']))
  await rossoEsporta('REALPATH-PROVVISORIA', 'senzaRealpathProvvisoria', ['interruzione «destinazione cambiata»', 'nessun file scritto nella cartella'], () => controlloProvvisoriaAltrove(ctx))
  await rossoEsporta('MOTIVO', 'senzaMotivo', ['[b] esportazione interrotta «disco cambiato»'], () => controlloVolumeCambiato(ctx, ['b']))
  await rossoEsporta('INGRESSI', 'senzaIngressi+senzaRifiutoIngressi', ['(a) la richiesta diretta', '(b) il trascinamento diretto', '(b) la scansione diretta', '(b) «Apri CD» diretto', '(c) la cartella trascinata non si apre'], () => controlloIngressi(ctx))
  await rossoEsporta('PRIVATO', 'senzaPrivato', ['nessun nome di cartella, destinazione o provvisoria nel registro'], () => controlloRegistro(ctx))
  await rossoEsporta('PULIZIA', 'senzaPulizia', ['nella destinazione resta la sola sentinella', 'pulizia riuscita'], () => controlloAnnulla(ctx))
  await rossoEsporta('RISERVA', 'senzaRiserva', ['[a] la seconda richiesta è rifiutata'], () => controlloRipetuta(ctx))
  await rossoEsporta('PRECEDENZA', 'senzaPrecedenza', ['nessuna lettura dell\'esportazione'], () => controlloPrecedenza(ctx))
  await rossoEsporta('ANONIMO', 'senzaAnonimo', ['[f] studio senza'], () => controlloIdentita(ctx, ['f']))
}

async function passiEsporta(ctx: Contesto): Promise<void> {
  await passo('ESPORTA-STUDIO', 'studio intero esportato, byte identici, riaperto dal DICOMDIR, script Python', () => controlloStudio(ctx))
  await passo('ESPORTA-SERIE', 'due serie su tre esportate, la ripetizione nella stessa cartella rifiutata (stesso nome)', () => controlloSerie(ctx))
  await passo('ESPORTA-SENZA-PREAMBOLO', 'dataset grezzi esportati come file completi, col preambolo', () => controlloSenzaPreambolo(ctx))
  await passo('ESPORTA-REFERTO', 'il solo referto di uno studio misto esportato, nessuna serie', () => controlloReferto(ctx))
  await passo('ESPORTA-SOLO-REFERTI', 'studio di soli referti esportato con un DICOMDIR valido', () => controlloSoloReferti(ctx))
  await passo('ESPORTA-DUE-PAZIENTI', 'la coppia: una cartella per studio, nessun file dell\'altro', () => controlloDuePazienti(ctx))
  await passo('ESPORTA-IDENTITA', 'identità del paziente: sette casi interrotti col motivo giusto, uno che si conclude', () => controlloIdentita(ctx))
  await passo('ESPORTA-SOP-CAMBIATO', 'un Part10 sostituito sullo stesso volume (stesso studio, altro SOP): contenuto cambiato', () => controlloSopCambiato(ctx))
  await passo('ESPORTA-DISCO-CAMBIATO', 'un altro disco nel lettore senza «Chiudi»: contenuto cambiato', () => controlloDiscoCambiato())
  await passo('ESPORTA-VOLUME-CAMBIATO', 'il volume dell\'apertura alterato: disco cambiato', () => controlloVolumeCambiato(ctx))
  await passo('ESPORTA-COLLEGAMENTO', 'destinazione che è un collegamento simbolico: rifiutata, nessuna scrittura', () => controlloCollegamento(ctx))
  await passo('ESPORTA-DESTINAZIONE-RIMONTATA', 'destinazione cambiata di volume in tre momenti: niente scritto dopo, avvisi solo dove serve', () => controlloDestinazioneRimontata(ctx))
  await passo('ESPORTA-VERIFICA', 'verifica a fine scrittura: file accorciato, file estraneo e File ID scambiati fermano l\'esportazione', () => controlloVerifica(ctx))
  await passo('ESPORTA-PROVVISORIA-ALTROVE', 'provvisoria sostituita da un collegamento: ferma, niente scritto altrove', () => controlloProvvisoriaAltrove(ctx))
  await passo('ESPORTA-CHIUSO', 'lo studio esportato chiuso a copia in corso: interrotta, niente resta', () => controlloChiusura(ctx, 'chiuso'))
  await passo('ESPORTA-ALTRO-STUDIO', 'un altro studio chiuso a copia in corso: l\'esportazione prosegue e si conclude', () => controlloChiusura(ctx, 'altro'))
  await passo('ESPORTA-CHIUDI', '«Chiudi» a copia in corso: interrotta, niente resta', () => controlloChiusura(ctx, 'chiudi'))
  await passo('ESPORTA-CHIUDI-DIALOGO', '«Chiudi» a dialogo aperto: nessuna provvisoria creata', () => controlloChiudiDialogo(ctx))
  await passo('ESPORTA-CHIUDI-PUBBLICAZIONE', '«Chiudi» dopo l\'invio del rename: attende, in due giri', () => controlloChiudiPubblicazione(ctx))
  await passo('ESPORTA-ANNULLA', '«Annulla» a copia in corso: annullata, niente resta', () => controlloAnnulla(ctx))
  await passo('ESPORTA-RIPETUTA', 'seconda richiesta occupata, ripetizione a esportazione finita', () => controlloRipetuta(ctx))
  await passo('ESPORTA-PRECEDENZA', 'richiesta dicomfs:// aperta: l\'esportazione aspetta e poi parte', () => controlloPrecedenza(ctx))
  await passo('ESPORTA-INGRESSI', 'ingressi a esportazione riservata o in volo: rifiutati prima di ogni attesa, nessuna ricerca, nessuna scansione', () => controlloIngressi(ctx))
  await passo('ESPORTA-REGISTRO', 'registro: né cartella né percorsi dopo conclusione, parziale e interruzione', () => controlloRegistro(ctx))
  await passo('ESPORTA-RESIDUO', 'residui di un\'esportazione interrotta: segnalata la sola cartella, la destinazione com\'era', () => controlloResiduo(ctx))
  await passo('ESPORTA-AMBIGUO', 'studi ambigui: pulsante spento, richieste dirette rifiutate col motivo giusto', () => controlloAmbiguo(ctx))
  await passo('ESPORTA-SCHERMATE', 'interfaccia dal vivo nei due temi: avvertenza, scelta, barra con «Annulla», annullo, conclusione', () => controlloSchermate(ctx))
  await passo('ESPORTA-NON-RAPPRESENTABILE', 'senza SOP escluso e contato, Deflated esportato', () => controlloNonRappresentabile(ctx))
  await rossiEsporta(ctx)
  // Aggiunto nella 1.3.16: in coda, perché le righe di prima restino nello stesso ordine.
  await passo('ESPORTA-CHIUDI-PUBBLICAZIONE-LENTA', '«Chiudi» con il rename trattenuto oltre 5 s: l\'avviso dice che aspetta l\'esportazione', () => controlloChiudiPubblicazioneLenta(ctx))
}

/** Lo scenario dell'esportazione (dalla 1.3.9): parte e finisce ad app vuota, in coda a tutto il resto. */
export async function scenarioEsporta(ctx: Contesto): Promise<void> {
  if (!ctx.dir2) {
    console.log('ESPORTA: saltato (nessuna seconda cartella in DVIEW_AUTORUN)')
    return
  }
  localStorage.removeItem('lastra-export-avvertenza')
  try {
    await passiEsporta(ctx)
  } finally {
    await riportaAZero().catch(() => undefined)
    await disco('pulisci').catch(() => undefined)
  }
}
