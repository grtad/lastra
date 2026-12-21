// Il ciclo di vita dell'esportazione nell'app, provato sul **vero `src/main/index.ts`**, caricato
// sotto un `electron` finto (`scripts/mock-electron.ts`): i gestori
// IPC si chiamano come li chiamerebbe Electron, la finestra è un emettitore di eventi che registra ciò
// che il main le spedisce, il disco della sorgente è il banco del gestore di `dicomfs://` e quello della
// destinazione il filesystem finto (`fs-finto-esporta.ts`: due volumi, un cancello per
// operazione). I cancelli sulle ammissioni sono quelli dell'autorun (`autorun:cancello`), accesi da
// `DVIEW_AUTORUN` (`env-ciclo.ts`, importato per primo).
//
// Ogni caso gira da solo (deve passare) e poi una volta per ciascuna manopola che dichiara (`rosso`): con la
// regola spenta il caso deve cadere. Le regole che non hanno una manopola si vedono rosse con una **mutazione**
// temporanea del codice, poi ripristinata. I casi `isolato` girano ciascuno in un processo proprio, perché
// l'uscita dell'app è una volta sola.
import { BASE_PROVA, CARTELLA_VERA, DISCO_VERO, rimuoviBase } from './env-ciclo'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import nodePath from 'node:path'
import { DiscoFinto } from './banco-dicomfs'
import { ALTRO_STUDIO, STUDIO, costruisci, type Opz } from './banco-esporta'
import { FsFinto, VolumeFinto } from './fs-finto-esporta'
import { BrowserWindow, app, dialog, gestoriIpc, hook, inviati, statoApp } from './mock-electron'
import { comandoCancello } from '../src/main/autorun-cancelli'
import { aperture, scansioniInCorso } from '../src/main/dicomfs'
import type { Handle } from '../src/main/dicomfs-serve'
import { diagLine, righeDopoMarca } from '../src/main/diagnostics'
import { NOMI_MANOPOLE_ESPORTAZIONE, provaEsportazione } from '../src/main/esporta-ciclo'
import { IPC } from '../src/shared/ipc'
import { eventoDaApplicare, type EsitoExportStart, type EventoEsportazioneId } from '../src/shared/esportazione'
import { t } from '../src/shared/testi'

const posix = nodePath.posix

interface Caso {
  nome: string
  rosso: string[]
  isolato: boolean
  fn: () => Promise<void>
}
const casi: Caso[] = []
function caso(nome: string, rosso: string[], fn: () => Promise<void>, isolato = false): void {
  casi.push({ nome, rosso, isolato, fn })
}

// ---------------------------------------------------------------------------------------------
// Lo studio di prova e i dischi

// Minuscolo: il registro vero (`aperture`) è insensibile alle maiuscole su macOS e Windows, e normalizza i percorsi relativi.
const RADICE = '/volumes/cd'
const DEST = '/mnt/E/Esporta'
const SOP = (n: number): string => `1.2.826.0.1.3680043.9999.60.${n}`
const S1 = '1.2.826.0.1.3680043.9999.60.901'
const S2 = '1.2.826.0.1.3680043.9999.60.902'
const NOME = 'ROSSI_MARIO_TC_ENCEFALO'
const percorsoSorgente = (rel: string): string => `${RADICE}/dicom/p1/st1/${rel}`
const pad6 = (n: number): string => String(n).padStart(6, '0')
/** Il file `n` della serie `s` come lo scrive il motore. */
const IM = (s: number, n: number): string => `SE${pad6(s)}/IM${pad6(n)}`

/** Il disco della sorgente: il banco del gestore con `realpath`. */
class DiscoSorgente extends DiscoFinto {
  async realpath(p: string): Promise<string> {
    return p
  }
}

interface Spec {
  rel: string
  buf: Buffer
  studio: string
  sop: string
  serie: string
  nSerie: number
  paziente: string
}
function immagine(rel: string, n: number, serie: string, nSerie: number, o: Opz = {}): Spec {
  const sop = SOP(n)
  return {
    rel,
    buf: costruisci({ sop, serie, descrizione: 'TC ENCEFALO', ...o }),
    studio: STUDIO,
    sop,
    serie,
    nSerie,
    paziente: 'PAZ1'
  }
}
const specBase = (): Spec[] => [
  immagine('se1/i1', 1, S1, 1),
  immagine('se1/i2', 2, S1, 1),
  immagine('se2/i3', 3, S2, 2),
  immagine('se2/i4', 4, S2, 2)
]

// ---------------------------------------------------------------------------------------------
// Il mondo di un caso

interface Trattenuta {
  promessa: Promise<void>
  rilascia: () => void
  rilasciata: boolean
}
function trattieni(): Trattenuta {
  let rilascia: () => void = () => {}
  const x: Trattenuta = {
    promessa: new Promise<void>((r) => {
      rilascia = r
    }),
    rilascia: () => {
      x.rilasciata = true
      rilascia()
    },
    rilasciata: false
  }
  return x
}

interface Mondo {
  sorg: DiscoSorgente
  fs: FsFinto
  A: VolumeFinto
  win: BrowserWindow
  mittente: number
  sessione: string
  generazione: number
  chiave: string
  voci: Array<{ chiave: string; percorso: string }>
  ids: string[]
  dialogo?: Trattenuta
  inDialogo: boolean
  inizialeA: string[]
  marca: string
  tempo: number
  trattenute: Trattenuta[]
  /** Un'asserzione fallita dentro un'azione agganciata a un'operazione: il motore la vedrebbe come un errore di `fs`, qui la si ritrova. */
  erroreAzione?: unknown
}

const CANCELLI = [
  'scan-start',
  'apri-cd',
  'trascinamento-stat',
  'close-all-prima',
  'close-all-dopo',
  'close-study',
  'close-study-dopo',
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

let nCaso = 0
let nOperazione = 0
const uuidN = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const tick = (): Promise<void> => new Promise<void>((r) => setImmediate(r))
const dormi = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms))
const radiciApp = (): Set<string> => provaEsportazione.radici as Set<string>

async function finche(cond: () => boolean, perche: string, ms = 2500): Promise<void> {
  const limite = Date.now() + ms
  while (Date.now() < limite) {
    if (cond()) return
    await tick()
  }
  if (cond()) return
  throw new Error(`non accade mai: ${perche}`)
}

/** Un'attesa che si osserva senza aspettarla: `fatto` dice se si è risolta, e `sonda` che cosa si vedeva in quel momento. */
interface Osservata<T> {
  fatto: boolean
  valore?: T
  errore?: unknown
  sonda?: unknown
  promessa: Promise<T>
}
function osserva<T>(p: Promise<T> | T, sonda?: () => unknown): Osservata<T> {
  const o: Osservata<T> = { fatto: false, promessa: Promise.resolve(p) as Promise<T> }
  o.promessa.then(
    (v) => {
      o.fatto = true
      o.valore = v
      o.sonda = sonda?.()
    },
    (e) => {
      o.fatto = true
      o.errore = e
      o.sonda = sonda?.()
    }
  )
  return o
}
async function qualcheGiro(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await tick()
}

/** Chiama il gestore IPC come Electron: `sender.id` è il `webContents` che scrive. */
function ipcDa(mittente: number, canale: string, ...args: unknown[]): unknown {
  const g = gestoriIpc.handle.get(canale)
  assert.ok(g, `gestore ${canale} registrato`)
  const finestra = BrowserWindow.getAllWindows().find((w) => w.webContents.id === mittente)
  const sender = finestra?.webContents ?? { id: mittente, isDestroyed: (): boolean => false, send: (): void => {} }
  return g({ sender: sender as { id: number } }, ...args)
}
const ipc = (m: Mondo, canale: string, ...args: unknown[]): unknown => ipcDa(m.mittente, canale, ...args)

const consoleErroriOriginale = console.error
let erroriImprevisti: string[] = []

async function mondo(): Promise<Mondo> {
  nCaso++
  let win = BrowserWindow.getAllWindows()[0]
  if (!win) {
    app.emit('activate')
    win = BrowserWindow.getAllWindows()[0]
  }
  assert.ok(win, 'una finestra principale')
  inviati.length = 0
  erroriImprevisti = []
  for (const c of CANCELLI) comandoCancello('rilascia', c)
  for (const n of NOMI_MANOPOLE_ESPORTAZIONE) await gestoriIpc.handle.get(IPC.autorunManopola)?.({ sender: { id: 0 } }, `esporta.${n}`, false)
  await gestoriIpc.handle.get(IPC.autorunManopola)?.({ sender: { id: 0 } }, 'alteraDestinazione', 0)
  for (const n of accese) await gestoriIpc.handle.get(IPC.autorunManopola)?.({ sender: { id: 0 } }, `esporta.${n}`, true)
  dialog.showOpenDialog = (): Promise<{ canceled: boolean; filePaths: string[] }> => Promise.resolve({ canceled: true, filePaths: [] })

  const sorg = new DiscoSorgente()
  sorg.radici.set(RADICE, 11)
  const specs = specBase()
  for (const s of specs) sorg.file.set(percorsoSorgente(s.rel), { dev: 11, dati: s.buf })
  const chiave = `scan-0f3c2a10-aaaa-4bbb-8ccc-${String(nCaso).padStart(12, '0')}`
  aperture.svuota()
  assert.ok(aperture.registra(chiave, RADICE, 11), 'chiave registrata')
  aperture.registraIstanze(
    chiave,
    specs.map((s) => ({
      filePath: percorsoSorgente(s.rel),
      sopInstanceUID: s.sop,
      studyInstanceUID: s.studio,
      patientId: s.paziente,
      seriesInstanceUID: s.serie,
      seriesNumber: s.nSerie
    })),
    'immagine'
  )
  radiciApp().clear()
  radiciApp().add(RADICE)

  const A = new VolumeFinto('A', 21)
  const B = new VolumeFinto('B', 22)
  const f = new FsFinto()
  f.cartella(A, 'Esporta')
  f.file(A, 'Esporta/SENTINELLA', 'sentinella-a')
  // Una seconda cartella di destinazione: lo stesso studio nella stessa cartella è `studio-gia-esportato`.
  f.cartella(A, 'Altra')
  f.file(A, 'Altra/SENTINELLA', 'sentinella-altra')
  f.cartella(B, 'Esporta')
  f.monta('/mnt/E', A)

  const sessione = `sess-${nCaso}`
  const r = (await gestoriIpc.handle.get(IPC.generazione)?.({ sender: { id: win.webContents.id } }, sessione)) as { generazione: number }
  const m: Mondo = {
    sorg,
    fs: f,
    A,
    win,
    mittente: win.webContents.id,
    sessione,
    generazione: r.generazione,
    chiave,
    voci: specs.map((s) => ({ chiave, percorso: percorsoSorgente(s.rel) })),
    ids: [],
    inDialogo: false,
    inizialeA: f.albero(A),
    marca: `MARCA-CICLO-${nCaso}`,
    tempo: 0,
    trattenute: []
  }
  provaEsportazione.io = sorg
  provaEsportazione.dest = f
  provaEsportazione.path = posix
  provaEsportazione.insensibile = false
  provaEsportazione.destinazione = DEST
  provaEsportazione.inDialogo = async () => {
    m.inDialogo = true
    await m.dialogo?.promessa
  }
  provaEsportazione.tempo = {
    adesso: () => m.tempo,
    attendi: async (ms) => {
      m.tempo += ms
    }
  }
  provaEsportazione.attesaMassimaMs = 5000
  let uuid = 0
  let id = 0
  provaEsportazione.nuovoUuid = () => uuidN(++uuid)
  provaEsportazione.nuovoId = () => `aaaaaaaa-0000-4000-8000-${String(nCaso * 100 + ++id).padStart(12, '0')}`
  provaEsportazione.mostrato = []
  provaEsportazione.dialogoVero = false
  hook.suInvio = undefined
  provaEsportazione.soglie = undefined
  diagLine(m.marca)
  return m
}

/** Da qui in poi il dialogo sceglie un'altra cartella: la seconda esportazione dello stesso studio è possibile. */
const altraDestinazione = (): void => {
  provaEsportazione.destinazione = '/mnt/E/Altra'
}

const richiesta = (m: Mondo, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  sessione: m.sessione,
  generazione: m.generazione,
  studio: STUDIO,
  voci: m.voci,
  ...extra
})

/** `export:start` come lo chiama il renderer; l'id di una riserva si ricorda. */
function avvia(m: Mondo, extra: Record<string, unknown> = {}): EsitoExportStart {
  const r = ipc(m, IPC.exportStart, richiesta(m, extra)) as EsitoExportStart
  if (r.esito === 'riservata') m.ids.push(r.id)
  return r
}
function riservata(m: Mondo, extra: Record<string, unknown> = {}): string {
  const r = avvia(m, extra)
  assert.equal(r.esito, 'riservata', `export:start: ${JSON.stringify(r)}`)
  return (r as Extract<EsitoExportStart, { esito: 'riservata' }>).id
}
/** Parte con il dialogo trattenuto e aspetta che il motore ci sia dentro. */
async function avviaInDialogo(m: Mondo, extra: Record<string, unknown> = {}): Promise<string> {
  m.dialogo = trattieni()
  m.trattenute.push(m.dialogo)
  const id = riservata(m, extra)
  await finche(() => m.inDialogo, 'il motore arriva al dialogo')
  return id
}

function eventi(m: Mondo, id?: string): EventoEsportazioneId[] {
  return inviati
    .filter((x) => x.canale === IPC.exportProgress && x.finestra === m.win.id)
    .map((x) => x.args[0] as EventoEsportazioneId)
    .filter((e) => id === undefined || e.id === id)
}
const terminale = (m: Mondo, id: string): EventoEsportazioneId | undefined => eventi(m, id).find((e) => e.esito !== undefined)
async function aspettaTerminale(m: Mondo, id: string): Promise<EventoEsportazioneId> {
  await finche(() => terminale(m, id) !== undefined, `l'evento terminale di ${id}`)
  return terminale(m, id) as EventoEsportazioneId
}
const stato = (m: Mondo, id: string): EventoEsportazioneId | null => ipc(m, IPC.exportStato, id) as EventoEsportazioneId | null

function interrotta(e: EventoEsportazioneId, motivo: string, pulizia?: string): void {
  assert.ok(e.esito && (e.esito.tipo === 'interrotta' || e.esito.tipo === 'annullata'), `atteso un esito interrotto: ${JSON.stringify(e)}`)
  assert.equal(e.esito.motivo, motivo, `motivo: ${JSON.stringify(e)}`)
  if (pulizia !== undefined) assert.equal(e.esito.pulizia, pulizia, `pulizia: ${JSON.stringify(e)}`)
}
function conclusa(e: EventoEsportazioneId): string {
  assert.equal(e.esito?.tipo, 'conclusa', `atteso conclusa: ${JSON.stringify(e)}`)
  return e.esito?.nomeCartella as string
}
const intatta = (m: Mondo): void => assert.deepEqual(m.fs.albero(m.A), m.inizialeA, 'la destinazione è com\'era: la sola sentinella')

/** Esegue `azione` alla k-esima operazione della destinazione che soddisfa `quando` (il cancello trattiene l'operazione finché l'azione ha finito). */
function alla(m: Mondo, quando: (op: string, p: string) => boolean, azione: () => void | Promise<void>, k = 1): void {
  let n = 0
  let fatto = false
  m.fs.gancio = async (op, p, fase) => {
    if (fatto) return
    if (fase === 'prima' && quando(op, p) && ++n === k) {
      fatto = true
      try {
        await azione()
      } catch (e) {
        m.erroreAzione ??= e
      }
    }
  }
}

function closeAll(m: Mondo): Promise<{ esito: string }> {
  return Promise.resolve(ipc(m, IPC.closeAll, undefined, undefined, { sessione: m.sessione, operazione: `op-${++nOperazione}` })) as Promise<{ esito: string }>
}
function closeStudy(m: Mondo, studio: string): unknown {
  return ipc(m, IPC.closeStudy, { sessione: m.sessione, generazione: m.generazione, studio, percorsi: [] })
}
async function manopola(nome: string, valore: boolean | number | string): Promise<void> {
  await gestoriIpc.handle.get(IPC.autorunManopola)?.({ sender: { id: 0 } }, nome, valore)
}

/** Dopo ogni caso: si libera tutto ciò che è trattenuto e ogni esportazione arriva al suo terminale (senza asserire: l'errore del caso resta il primo). */
async function libera(m: Mondo): Promise<void> {
  for (const c of CANCELLI) comandoCancello('rilascia', c)
  m.fs.gancio = undefined
  for (const x of m.trattenute) x.rilascia()
  m.dialogo?.rilascia()
  for (const id of m.ids) {
    if (terminale(m, id) !== undefined) continue
    void Promise.resolve(ipcDa(m.mittente, IPC.exportCancel, id)).catch(() => undefined)
    await finche(() => terminale(m, id) !== undefined, `il terminale di ${id}`, 1500).catch(() => undefined)
  }
}

/** I controlli che valgono per ogni caso, a caso finito: gli eventi (seq senza buchi, un solo terminale), gli handle, il registro (nessun dato del paziente). */
function controlliFinali(m: Mondo): void {
  assert.deepEqual(erroriImprevisti, [], `errori imprevisti del motore: ${erroriImprevisti.join('; ')}`)
  for (const id of m.ids) {
    const ev = eventi(m, id)
    assert.ok(ev.length >= 2, `gli eventi di ${id}`)
    ev.forEach((e, i) => assert.equal(e.seq, i + 1, `seq dell'evento ${i} di ${id}`))
    assert.equal(ev.filter((e) => e.esito !== undefined).length, 1, 'un solo esito terminale')
    assert.ok(ev[ev.length - 1].esito !== undefined, 'il terminale è l\'ultimo evento')
  }
  assert.equal(m.fs.handleAperti, m.fs.handleChiusi, 'handle della destinazione chiusi')
  assert.equal(m.sorg.handleAperti, 0, 'handle della sorgente chiusi')
  const righe = (righeDopoMarca(m.marca) ?? []).filter((r) => r.includes('ESPORTAZIONE'))
  for (const r of righe) {
    assert.match(r, /ESPORTAZIONE (avviata|conclusa|interrotta|pulizia non riuscita|residui segnalati)\b/, r)
    assert.doesNotMatch(r, /\/mnt|Esporta|ROSSI|PAZ|\.lastra|SENTINELLA|Volumes|lastra-ciclo/, `riga con dati privati: ${r}`)
  }
}

/** Le righe del registro dopo la marca del caso. */
const registro = (m: Mondo): string[] => righeDopoMarca(m.marca) ?? []

/** Un caso su un mondo: `corpo` asserisce, il resto è comune. */
function su(corpo: (m: Mondo) => Promise<void>): () => Promise<void> {
  return async () => {
    const m = await mondo()
    let errore: unknown
    try {
      await corpo(m)
    } catch (e) {
      errore = e
    }
    await libera(m)
    if (errore) throw errore
    if (m.erroreAzione) throw m.erroreAzione
    controlliFinali(m)
  }
}

// ---------------------------------------------------------------------------------------------
// Il percorso felice e i messaggi

caso(
  'export:start → eventi → conclusa; export:stato dà l\'ultimo evento, export:mostra apre la cartella pubblicata',
  [],
  su(async (m) => {
    const id = riservata(m)
    const e = await aspettaTerminale(m, id)
    const nome = conclusa(e)
    assert.equal(nome, NOME)
    const albero = m.fs.albero(m.A)
    for (const f of [IM(1, 1), IM(1, 2), IM(2, 1), IM(2, 2)]) assert.ok(albero.some((r) => r.startsWith(`Esporta/${NOME}/DICOM/${f} `)), `file ${f}`)
    assert.ok(albero.some((r) => r.startsWith(`Esporta/${NOME}/DICOMDIR (`)), 'il DICOMDIR c\'è')
    assert.deepEqual(stato(m, id), e, 'la fotografia dopo il terminale è il terminale')
    assert.equal(ipc(m, IPC.exportMostra, id), true)
    assert.deepEqual(provaEsportazione.mostrato, [`${DEST}/${NOME}`])
    // La riserva è finita: la seconda esportazione parte (e lo stesso studio nella stessa cartella è già esportato).
    const idGia = riservata(m)
    interrotta(await aspettaTerminale(m, idGia), 'studio-gia-esportato', 'nessuna')
    altraDestinazione()
    const id2 = riservata(m)
    assert.notEqual(id2, id)
    conclusa(await aspettaTerminale(m, id2))
  })
)

caso(
  'evento prima della risposta: seq 1 è già sul canale quando export:start torna; il renderer lo scarta finché non conosce l\'id, poi lo recupera con export:stato',
  [],
  su(async (m) => {
    const r = ipc(m, IPC.exportStart, richiesta(m)) as EsitoExportStart
    assert.equal(r.esito, 'riservata')
    const id = (r as { id: string }).id
    m.ids.push(id)
    // Nessun `await` fra la chiamata e questo punto: l'evento 1 è partito dentro il gestore.
    const prima = eventi(m, id)
    assert.ok(prima.length >= 1 && prima[0].seq === 1, `evento 1 prima della risposta: ${JSON.stringify(prima)}`)
    assert.equal(prima[0].fase, 'riservata')
    assert.equal(eventoDaApplicare(null, 0, prima[0]), false, 'senza l\'id della risposta ogni evento si scarta')
    const foto = stato(m, id)
    assert.ok(foto && foto.seq >= 1 && foto.id === id, 'export:stato recupera ciò che è passato')
    assert.equal(eventoDaApplicare(id, 0, foto), true, 'con l\'id la fotografia si applica')
    conclusa(await aspettaTerminale(m, id))
  })
)

caso(
  'fotografia arretrata dopo il terminale: una risposta di export:stato vecchia, o un evento ripetuto, non si applicano; id di un\'altra esportazione nemmeno',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const vecchia = stato(m, id) as EventoEsportazioneId
    assert.equal(vecchia.fase, 'riservata')
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    conclusa(fin)
    assert.ok(vecchia.seq < fin.seq)
    assert.equal(eventoDaApplicare(id, fin.seq, vecchia), false, 'la fotografia arretrata si scarta')
    assert.equal(eventoDaApplicare(id, fin.seq, fin), false, 'l\'evento già applicato si scarta')
    assert.equal(eventoDaApplicare(id, fin.seq - 1, fin), true, 'il terminale dopo il penultimo si applica')
    assert.deepEqual(stato(m, id), fin, 'export:stato dopo il terminale dice il terminale, non una fase intermedia')
    assert.equal(eventoDaApplicare('altro-id', 0, fin), false, 'l\'id di un\'altra esportazione si scarta')
  })
)

caso(
  'id vecchio: export:stato, export:cancel ed export:mostra di una esportazione passata non toccano quella nuova',
  [],
  su(async (m) => {
    const idA = riservata(m)
    const finA = await aspettaTerminale(m, idA)
    conclusa(finA)
    altraDestinazione()
    const idB = await avviaInDialogo(m)
    assert.deepEqual(stato(m, idA), finA, 'finché B è in corso A è ancora l\'ultima terminata')
    const c = ipc(m, IPC.exportCancel, idA)
    assert.equal(await c, null, 'export:cancel con l\'id di A non ferma B')
    await qualcheGiro()
    assert.equal(terminale(m, idB), undefined, 'B non è terminata')
    m.dialogo?.rilascia()
    const finB = await aspettaTerminale(m, idB)
    conclusa(finB)
    assert.equal(stato(m, idA), null, 'A non è più né in corso né l\'ultima')
    assert.equal(ipc(m, IPC.exportMostra, idA), false)
    assert.equal(await ipc(m, IPC.exportCancel, idA), null)
    assert.equal(eventoDaApplicare(idB, 0, finA), false, 'un evento di A non si applica a B')
    assert.equal(ipc(m, IPC.exportMostra, idB), true)
  })
)

caso(
  'validazione dei messaggi del renderer: un mittente che non è la finestra principale, una forma sbagliata, un id che non è nostro: nessun effetto',
  [],
  su(async (m) => {
    const estraneo = m.mittente + 1000
    const sbagliata = ipcDa(estraneo, IPC.exportStart, richiesta(m)) as EsitoExportStart
    assert.deepEqual(sbagliata, { esito: 'invalida' })
    for (const r of [null, undefined, 'x', 42, [], {}, { sessione: 3 }]) {
      assert.deepEqual(ipc(m, IPC.exportStart, r), { esito: 'invalida' }, `richiesta ${JSON.stringify(r)}`)
    }
    // Il voci malformato è un rifiuto della richiesta, non un'eccezione.
    const voci = ipc(m, IPC.exportStart, richiesta(m, { voci: 'tutte' })) as EsitoExportStart
    assert.equal(voci.esito, 'rifiutata')
    const id = await avviaInDialogo(m)
    assert.equal(ipcDa(estraneo, IPC.exportStato, id), null, 'export:stato da un altro mittente')
    assert.equal(await ipcDa(estraneo, IPC.exportCancel, id), null, 'export:cancel da un altro mittente')
    assert.equal(ipcDa(estraneo, IPC.exportMostra, id), false)
    for (const x of [null, undefined, 7, {}, 'DROP TABLE', 'x'.repeat(200), '../..']) {
      assert.equal(ipc(m, IPC.exportStato, x), null, `id ${JSON.stringify(x)}`)
      assert.equal(await ipc(m, IPC.exportCancel, x), null)
      assert.equal(ipc(m, IPC.exportMostra, x), false)
    }
    await qualcheGiro()
    assert.equal(terminale(m, id), undefined, 'niente di ciò ha toccato l\'esportazione in corso')
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
  })
)

caso(
  'ammissione: la sessione e la generazione vengono dal main (una generazione vecchia dopo «Chiudi» è scaduta, un\'altra sessione è sostituita)',
  [],
  su(async (m) => {
    assert.deepEqual(avvia(m, { sessione: 'sess-altra' }), { esito: 'sostituita' })
    assert.deepEqual(avvia(m, { generazione: m.generazione + 1 }), { esito: 'scaduto' })
    const r = await closeAll(m)
    assert.equal(r.esito, 'revocato')
    assert.deepEqual(avvia(m), { esito: 'scaduto' }, 'la generazione del renderer è quella di prima di «Chiudi»')
  })
)

caso(
  'una sola riserva: la seconda export:start è occupato(esportazione) finché la prima non ha il suo terminale',
  ['senzaRiserva'],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    assert.deepEqual(avvia(m), { esito: 'occupato', motivo: 'esportazione' })
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
    altraDestinazione()
    conclusa(await aspettaTerminale(m, riservata(m)))
  })
)

caso(
  'evento terminale: alla consegna la riserva è già finita (export:stato dà il terminale, una nuova export:start è subito ammessa)',
  [],
  su(async (m) => {
    altraDestinazione()
    let visto: { stato: EventoEsportazioneId | null; avvia: EsitoExportStart } | undefined
    hook.suInvio = (v) => {
      const e = v.args[0] as EventoEsportazioneId
      if (v.canale !== IPC.exportProgress || e.esito === undefined || visto !== undefined) return
      visto = { stato: stato(m, e.id), avvia: avvia(m) }
    }
    const id = riservata(m)
    await aspettaTerminale(m, id)
    assert.ok(visto, 'l\'evento terminale è stato consegnato')
    assert.equal(visto.stato?.esito?.tipo, 'conclusa', 'export:stato nel momento della consegna è già il terminale')
    assert.equal(visto.avvia.esito, 'riservata', `la riserva era già libera: ${JSON.stringify(visto.avvia)}`)
    const id2 = (visto.avvia as { id: string }).id
    await aspettaTerminale(m, id2)
  })
)

caso(
  'il dialogo vero: showOpenDialog sulla finestra principale con openDirectory e createDirectory, titolo dal catalogo; la rinuncia annulla senza creare niente',
  [],
  su(async (m) => {
    provaEsportazione.dialogoVero = true
    let chiamate: unknown[][] = []
    dialog.showOpenDialog = async (...a: unknown[]) => {
      chiamate.push(a)
      return { canceled: false, filePaths: [DEST] }
    }
    conclusa(await aspettaTerminale(m, riservata(m)))
    assert.equal(chiamate.length, 1)
    assert.equal(chiamate[0][0], m.win, 'il dialogo è della finestra principale')
    const opz = chiamate[0][1] as { title: string; properties: string[] }
    assert.equal(opz.title, t('esporta.dialogo.titolo'))
    assert.deepEqual([...opz.properties].sort(), ['createDirectory', 'openDirectory'])
    // La rinuncia dell'utente (dialogo chiuso senza scelta): annullata, niente creato.
    altraDestinazione()
    chiamate = []
    dialog.showOpenDialog = async (...a: unknown[]) => {
      chiamate.push(a)
      return { canceled: true, filePaths: [] }
    }
    const fin = await aspettaTerminale(m, riservata(m))
    interrotta(fin, 'annullata', 'nessuna')
    assert.equal(chiamate.length, 1)
  })
)

// ---------------------------------------------------------------------------------------------
// Ingressi: una cartella o un disco che si apre non deve finire in `allowedRoots` a riserva presa

type Ingresso = {
  nome: string
  /** Trattiene l'ingresso dentro la sua attesa e dà modo di rilasciarlo. */
  trattieni: (m: Mondo) => { rilascia: () => void; esito: Osservata<unknown>; radice: string }
  /** Lo stesso ingresso a riserva presa, non trattenuto. */
  libero: (m: Mondo) => Promise<unknown>
}

const ingressi: Ingresso[] = [
  {
    nome: 'trascinamento (stat)',
    trattieni: (m) => {
      comandoCancello('on', 'trascinamento-stat')
      const esito = osserva(ipc(m, IPC.openDroppedPath, CARTELLA_VERA))
      return { rilascia: () => comandoCancello('rilascia', 'trascinamento-stat'), esito, radice: nodePath.resolve(CARTELLA_VERA) }
    },
    libero: (m) => Promise.resolve(ipc(m, IPC.openDroppedPath, CARTELLA_VERA))
  },
  {
    nome: '«Apri CD» (ricerca del disco)',
    trattieni: (m) => {
      comandoCancello('on', 'apri-cd')
      const esito = osserva(ipc(m, IPC.openMedia, false))
      return { rilascia: () => comandoCancello('rilascia', 'apri-cd'), esito, radice: nodePath.resolve(DISCO_VERO) }
    },
    libero: (m) => Promise.resolve(ipc(m, IPC.openMedia, false))
  },
  {
    nome: '«Apri» (dialogo della cartella)',
    trattieni: (m) => {
      const t = trattieni()
      dialog.showOpenDialog = async () => {
        await t.promessa
        return { canceled: false, filePaths: [CARTELLA_VERA] }
      }
      const esito = osserva(ipc(m, IPC.openDirectory))
      m.trattenute.push(t)
      return { rilascia: () => t.rilascia(), esito, radice: nodePath.resolve(CARTELLA_VERA) }
    },
    libero: (m) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [CARTELLA_VERA] })
      return Promise.resolve(ipc(m, IPC.openDirectory))
    }
  }
]

for (const ing of ingressi) {
  caso(
    `ingresso trattenuto prima della riserva (${ing.nome}): export:start è occupato(ingressi); rilasciato, l'ingresso si autorizza e la riserva è possibile`,
    ['senzaIngressi'],
    su(async (m) => {
      const x = ing.trattieni(m)
      await qualcheGiro()
      assert.equal(x.esito.fatto, false, 'l\'ingresso è fermo sul suo cancello')
      assert.deepEqual(avvia(m), { esito: 'occupato', motivo: 'ingressi' })
      x.rilascia()
      await finche(() => x.esito.fatto, 'l\'ingresso finisce')
      assert.equal(x.esito.errore, undefined, `l'ingresso non rifiuta: ${String(x.esito.errore)}`)
      assert.ok(radiciApp().has(x.radice), 'la radice dell\'ingresso è autorizzata')
      conclusa(await aspettaTerminale(m, riservata(m)))
    })
  )

  caso(
    `ingresso trattenuto dopo la riserva (${ing.nome}): al ritorno non autorizza la radice (con l'ammissione che non conta gli ingressi: è la seconda difesa)`,
    ['senzaRifiutoIngressi'],
    su(async (m) => {
      await manopola('esporta.senzaIngressi', true)
      const x = ing.trattieni(m)
      await qualcheGiro()
      const id = await avviaInDialogo(m)
      assert.equal(x.esito.fatto, false)
      x.rilascia()
      await finche(() => x.esito.fatto, 'l\'ingresso finisce')
      assert.ok(
        x.esito.errore !== undefined || (x.esito.valore as { status?: string } | undefined)?.status === 'esportazione',
        `l'ingresso è rifiutato: ${JSON.stringify(x.esito.valore)}`
      )
      if (x.esito.errore !== undefined) assert.equal((x.esito.errore as Error).message, t('errore.esportazioneInCorso'))
      assert.equal(radiciApp().has(x.radice), false, 'la radice non è stata autorizzata')
      m.dialogo?.rilascia()
      conclusa(await aspettaTerminale(m, id))
    })
  )

  caso(
    `ingresso a riserva presa (${ing.nome}): rifiutato subito, senza attese né ricerche`,
    ['senzaRifiutoIngressi'],
    su(async (m) => {
      const id = await avviaInDialogo(m)
      // Armati: se l'ingresso li attraversasse resterebbe fermo (e il caso cadrebbe), e `entrati` partirebbe da zero.
      comandoCancello('on', 'trascinamento-stat')
      comandoCancello('on', 'apri-cd')
      const marca = m.marca.replace('CICLO', 'INGRESSO')
      diagLine(marca)
      const p = osserva(ing.libero(m))
      await qualcheGiro()
      assert.equal(p.fatto, true, 'la risposta non aspetta niente (nessun cancello attraversato)')
      const rifiuto =
        p.errore !== undefined
          ? (p.errore as Error).message
          : (p.valore as { status?: string } | undefined)?.status === 'esportazione'
            ? t('errore.esportazioneInCorso')
            : `nessun rifiuto: ${JSON.stringify(p.valore)}`
      assert.equal(rifiuto, t('errore.esportazioneInCorso'))
      assert.equal(radiciApp().has(nodePath.resolve(CARTELLA_VERA)), false)
      assert.equal(radiciApp().has(nodePath.resolve(DISCO_VERO)), false)
      assert.equal((comandoCancello('stato', 'trascinamento-stat') as { entrati: number }).entrati, 0, 'lo stat del trascinamento non è partito')
      assert.equal((comandoCancello('stato', 'apri-cd') as { entrati: number }).entrati, 0, 'la ricerca del disco non è partita')
      assert.deepEqual((righeDopoMarca(marca) ?? []).filter((r) => r.includes('RILEVAMENTO')), [], 'nessuna sonda sulla testina del disco')
      m.dialogo?.rilascia()
      conclusa(await aspettaTerminale(m, id))
    })
  )
}

caso(
  'dicom:scan-start a riserva presa: rifiutato prima di ogni attesa, e nessuna scansione resta contata',
  ['senzaRifiutoIngressi'],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const p = osserva(ipc(m, IPC.scanStart, CARTELLA_VERA, 'scan-aaaaaaaa-bbbb-4ccc-8ddd-000000000001'))
    await qualcheGiro()
    assert.equal(p.fatto, true)
    assert.equal((p.errore as Error | undefined)?.message, t('errore.esportazioneInCorso'))
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
    // Finita l'esportazione, la stessa scansione non è più rifiutata per quel motivo.
    const q = osserva(ipc(m, IPC.scanStart, CARTELLA_VERA, 'scan-aaaaaaaa-bbbb-4ccc-8ddd-000000000002'))
    await finche(() => q.fatto, 'la scansione risponde')
    assert.notEqual((q.errore as Error | undefined)?.message, t('errore.esportazioneInCorso'))
  })
)

caso(
  'un avvio di scansione in corso (dallo `stat` della radice) blocca la riserva: occupato(avvii)',
  [],
  su(async (m) => {
    radiciApp().add(nodePath.resolve(CARTELLA_VERA))
    comandoCancello('on', 'scan-start')
    const p = osserva(ipc(m, IPC.scanStart, CARTELLA_VERA, 'scan-aaaaaaaa-bbbb-4ccc-8ddd-000000000003'))
    await qualcheGiro()
    assert.equal(p.fatto, false)
    assert.deepEqual(avvia(m), { esito: 'occupato', motivo: 'avvii' })
    comandoCancello('rilascia', 'scan-start')
    await finche(() => p.fatto, 'l\'avvio finisce')
    // La scansione vera (una cartella vuota) è partita: aspetta che finisca, o inquinerebbe i casi dopo.
    await finche(() => scansioniInCorso() === 0, 'la scansione finisce')
  })
)

caso(
  'un «Chiudi» in corso (trattenuto prima della decisione) blocca la riserva: occupato(chiudi)',
  [],
  su(async (m) => {
    comandoCancello('on', 'close-all-prima')
    const c = osserva(closeAll(m))
    await qualcheGiro()
    assert.equal(c.fatto, false)
    assert.deepEqual(avvia(m), { esito: 'occupato', motivo: 'chiudi' })
    comandoCancello('rilascia', 'close-all-prima')
    await finche(() => c.fatto, '«Chiudi» finisce')
    // Chiuso: la generazione è avanzata, quella del renderer è scaduta, e la riserva è di nuovo possibile con la nuova.
    assert.deepEqual(avvia(m), { esito: 'scaduto' })
  })
)

// ---------------------------------------------------------------------------------------------
// «Chiudi»

caso(
  '«Chiudi» col dialogo aperto: l\'esportazione si ferma per `chiudi`, prima di creare niente; la risposta di «Chiudi» non aspetta',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const r = await closeAll(m)
    assert.equal(r.esito, 'revocato')
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'chiudi', 'nessuna')
    assert.deepEqual(m.fs.creazioni, [], 'nessuna cartella creata')
    intatta(m)
    assert.ok(registro(m).some((r) => r.includes('ESPORTAZIONE interrotta: chiudi')), 'il registro dice il motivo')
  })
)

caso(
  '«Chiudi» durante la scrittura di un file: interrotta per `chiudi`, la provvisoria si toglie, la destinazione è com\'era',
  [],
  su(async (m) => {
    const id = riservata(m)
    alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), async () => {
      const r = await closeAll(m)
      assert.equal(r.esito, 'revocato')
    })
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'chiudi', 'riuscita')
    intatta(m)
  })
)

caso(
  '«Chiudi» durante fh.sync di un file: interrotta per `chiudi`, destinazione com\'era',
  [],
  su(async (m) => {
    const id = riservata(m)
    alla(m, (op, p) => op === 'fh.sync' && p.endsWith(IM(1, 1)), async () => {
      await closeAll(m)
    })
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'chiudi', 'riuscita')
    intatta(m)
  })
)

caso(
  '«Chiudi» col rename trattenuto, il rename riesce: la revoca è subito, l\'esportazione conclude, e la risposta di «Chiudi» aspetta l\'esito',
  [],
  su(async (m) => {
    const id = riservata(m)
    let c: Osservata<{ esito: string }> | undefined
    alla(m, (op) => op === 'rename', async () => {
      c = osserva(closeAll(m), () => terminale(m, id) !== undefined)
      await qualcheGiro(30)
      assert.equal(c.fatto, false, 'la risposta di «Chiudi» aspetta il rename')
      assert.equal(radiciApp().has(RADICE), false, 'la revoca c\'è già')
      assert.equal(aperture.get(m.chiave), undefined, 'e le chiavi sono già svuotate')
    })
    const fin = await aspettaTerminale(m, id)
    const nome = conclusa(fin)
    assert.ok(m.fs.albero(m.A).some((r) => r.startsWith(`Esporta/${nome}/DICOMDIR (`)), 'la cartella è pubblicata')
    assert.ok(c)
    await finche(() => (c as Osservata<unknown>).fatto, 'risposta di «Chiudi»')
    assert.equal(c.valore?.esito, 'revocato')
    assert.equal(c.sonda, true, 'la risposta arriva dopo l\'evento terminale')
  })
)

caso(
  '«Chiudi» col rename trattenuto, il rename fallisce: interrotta con pulizia, e la risposta di «Chiudi» aspetta l\'esito',
  [],
  su(async (m) => {
    const id = riservata(m)
    m.fs.errore = (op) => (op === 'rename' ? 'EIO' : undefined)
    let c: Osservata<{ esito: string }> | undefined
    alla(m, (op) => op === 'rename', async () => {
      c = osserva(closeAll(m), () => terminale(m, id) !== undefined)
      await qualcheGiro(30)
      assert.equal(c.fatto, false, 'la risposta di «Chiudi» aspetta l\'esito del rename')
    })
    const fin = await aspettaTerminale(m, id)
    assert.equal(fin.esito?.tipo, 'interrotta', JSON.stringify(fin))
    assert.equal(fin.esito?.pulizia, 'riuscita')
    intatta(m)
    assert.ok(c)
    await finche(() => (c as Osservata<unknown>).fatto, 'risposta di «Chiudi»')
    assert.equal(c.sonda, true)
  })
)

// ---------------------------------------------------------------------------------------------
// Annullamenti da fuori: revoca della radice, studio chiuso, pagina persa

caso(
  'la revoca di un\'altra radice non ferma l\'esportazione',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    await ipc(m, IPC.revokeRoot, '/volumes/altro')
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
  })
)

caso(
  'revoca della radice col dialogo aperto: radice-revocata prima di creare niente',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    await ipc(m, IPC.revokeRoot, RADICE)
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'radice-revocata', 'nessuna')
    assert.deepEqual(m.fs.creazioni, [])
    intatta(m)
  })
)

caso(
  'chiusura dello studio esportato col dialogo aperto: studio-chiuso prima di creare niente',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const r = (await closeStudy(m, STUDIO)) as { esito: string }
    assert.equal(r.esito, 'chiuso')
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'studio-chiuso', 'nessuna')
    assert.deepEqual(m.fs.creazioni, [])
    intatta(m)
  })
)

caso(
  'chiusura di un altro studio durante l\'esportazione: non la tocca, conclude',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const r = (await closeStudy(m, ALTRO_STUDIO)) as { esito: string }
    assert.equal(r.esito, 'chiuso')
    await qualcheGiro()
    assert.equal(terminale(m, id), undefined)
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
  })
)

/** Gli annullamenti da fuori mentre il motore non legge più dalla sorgente (il DICOMDIR si chiude): solo `annullo()` li vede. */
const aDicomdir: Array<[string, (m: Mondo, id: string) => unknown, string]> = [
  ['chiusura dello studio esportato', (m) => closeStudy(m, STUDIO), 'studio-chiuso'],
  ['revoca della radice', (m) => ipc(m, IPC.revokeRoot, RADICE), 'radice-revocata'],
  ['«Chiudi»', (m) => closeAll(m), 'chiudi'],
  ['pagina persa (navigazione)', (m) => m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }), 'sessione-persa'],
  // Senza `await`: export:cancel risponde all'esito, e l'esito aspetta questo stesso cancello.
  ['«Annulla»', (m, id) => void ipc(m, IPC.exportCancel, id), 'annullata']
]
for (const [nome, azione, motivo] of aDicomdir) {
  caso(
    `${nome} mentre si chiude il DICOMDIR (nessuna lettura dalla sorgente è più in corso): interrotta per ${motivo}, prima del punto di conclusione`,
    [],
    su(async (m) => {
      const id = riservata(m)
      alla(m, (op, p) => op === 'fh.close' && p.endsWith('/DICOMDIR'), async () => {
        await azione(m, id)
      })
      const fin = await aspettaTerminale(m, id)
      interrotta(fin, motivo, 'riuscita')
      intatta(m)
    })
  )
}

const eventiPagina: Array<[string, (m: Mondo) => void]> = [
  ['navigazione del frame principale (ricaricamento)', (m) => m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
  ['processo del renderer perso', (m) => m.win.webContents.emit('render-process-gone', {}, { reason: 'crashed' })]
]
for (const [nome, evento] of eventiPagina) {
  caso(
    `pagina persa (${nome}) col dialogo aperto: sessione-persa prima di creare niente`,
    [],
    su(async (m) => {
      const id = await avviaInDialogo(m)
      evento(m)
      m.dialogo?.rilascia()
      const fin = await aspettaTerminale(m, id)
      interrotta(fin, 'sessione-persa', 'nessuna')
      assert.deepEqual(m.fs.creazioni, [])
      intatta(m)
    })
  )
}

// Una pagina nata dopo un ricaricamento non sa niente di ciò che il main ha in corso: `export:corrente`.
const corrente = (m: Mondo): EventoEsportazioneId | null => ipc(m, IPC.exportCorrente) as EventoEsportazioneId | null

caso(
  'export:corrente: senza niente in corso e dopo un esito consegnato alla pagina che c\'era, non c\'è niente da adottare',
  [],
  su(async (m) => {
    // Il ciclo vive quanto il processo di prova: i casi di pagina persa prima di questo hanno lasciato un esito da
    // mostrare, che resta finché non comincia un'esportazione nuova. Si comincia da una, e si conclude.
    const id = riservata(m)
    conclusa(await aspettaTerminale(m, id))
    assert.equal(corrente(m), null, 'l\'esito è arrivato alla pagina che aveva avviato: non si ripete a una pagina nuova')
    assert.equal(ipcDa(999999, IPC.exportCorrente), null, 'un altro mittente non vede niente')
  })
)

caso(
  'export:corrente: a esportazione riservata dà la fotografia con l\'id, e solo alla finestra principale',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const c = corrente(m)
    assert.ok(c !== null && c.id === id && c.esito === undefined && c.seq >= 1, `fotografia in corso: ${JSON.stringify(c)}`)
    assert.deepEqual(c, stato(m, id), 'è la stessa fotografia di export:stato')
    assert.equal(ipcDa(999999, IPC.exportCorrente), null, 'un altro mittente non vede niente')
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
  })
)

caso(
  'export:corrente: l\'esito arrivato mentre la pagina era persa resta a ogni pagina nuova (anche se una consegna va persa) finché non comincia un\'esportazione nuova',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'sessione-persa', 'nessuna')
    const c = corrente(m)
    assert.deepEqual(c, fin, 'la pagina nuova riceve il terminale')
    // Una seconda ricarica interrompe la consegna della risposta: la pagina dopo lo chiede di nuovo e lo riceve.
    assert.deepEqual(corrente(m), fin, 'la pagina seguente lo riceve ancora')
    assert.deepEqual(stato(m, id), fin, 'export:stato continua a rispondere')
    // Un'esportazione nuova lo toglie: da lì non c'è più niente da mostrare di quella vecchia.
    altraDestinazione()
    const id2 = riservata(m)
    const durante = corrente(m)
    assert.ok(durante !== null && durante.id === id2, 'in corso: si adotta la nuova, non l\'esito vecchio')
    conclusa(await aspettaTerminale(m, id2))
    assert.equal(corrente(m), null, 'a esportazione nuova conclusa nessuna pagina ha qualcosa da recuperare')
  })
)

caso(
  'export:corrente: una pagina che adotta l\'esportazione in corso riceve poi l\'esito dal canale, e non lo rivede',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    const c = corrente(m)
    assert.ok(c !== null && c.id === id && c.esito === undefined, `adottata in corso: ${JSON.stringify(c)}`)
    m.dialogo?.rilascia()
    interrotta(await aspettaTerminale(m, id), 'sessione-persa', 'nessuna')
    assert.equal(corrente(m), null, 'chi l\'ha adottata ha avuto l\'esito dal canale')
  })
)

caso(
  'export:corrente: se la pagina adottante si perde a sua volta, l\'esito torna da consegnare',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    assert.ok(corrente(m) !== null, 'adottata')
    m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    assert.deepEqual(corrente(m), fin)
  })
)

caso(
  'una navigazione dentro lo stesso documento, o di un sottoframe, non è una pagina persa',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    m.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    m.win.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    m.dialogo?.rilascia()
    conclusa(await aspettaTerminale(m, id))
  })
)

caso(
  'una nuova sessione del renderer (ricaricamento che si registra) ferma l\'esportazione: sessione-persa, anche senza evento di navigazione',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    await ipc(m, IPC.generazione, 'sess-nuova-pagina')
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'sessione-persa', 'nessuna')
    assert.deepEqual(m.fs.creazioni, [])
  })
)

caso(
  'finestra chiusa durante l\'esportazione: sessione-persa nel registro (nessun evento arriva a una finestra distrutta), la riserva si libera',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const prima = eventi(m, id).length
    m.win.close()
    m.dialogo?.rilascia()
    await finche(() => registro(m).some((r) => r.includes('ESPORTAZIONE interrotta: sessione-persa')), 'il registro dice sessione-persa')
    assert.equal(eventi(m, id).length, prima, 'nessun evento a una finestra distrutta')
    assert.deepEqual(m.fs.creazioni, [])
    // Una finestra nuova (riapertura dal Dock): la riserva si è liberata.
    app.emit('activate')
    const nuova = BrowserWindow.getAllWindows()[0]
    assert.ok(nuova && nuova !== m.win)
    const sessione = 'sess-dopo-chiusura'
    const g = (await gestoriIpc.handle.get(IPC.generazione)?.({ sender: { id: nuova.webContents.id } }, sessione)) as { generazione: number }
    const r = ipcDa(nuova.webContents.id, IPC.exportStart, { sessione, generazione: g.generazione, studio: STUDIO, voci: m.voci }) as EsitoExportStart
    assert.equal(r.esito, 'riservata', `la riserva si è liberata: ${JSON.stringify(r)}`)
    m.mittente = nuova.webContents.id
    m.win = nuova
    m.ids.push((r as { id: string }).id)
    const id2 = (r as { id: string }).id
    // Il nuovo ciclo di vita parte pulito: le sue provvisorie non si mescolano con quelle di prima.
    conclusa(await aspettaTerminale(m, id2))
    m.ids = [id2]
  })
)

// ---------------------------------------------------------------------------------------------
// «Annulla»

caso(
  '«Annulla» col dialogo aperto e durante la scrittura: export:cancel risponde a esito terminale (annullata)',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    const c = osserva(ipc(m, IPC.exportCancel, id))
    m.dialogo?.rilascia()
    await finche(() => c.fatto, 'export:cancel risponde')
    const fin = c.valore as EventoEsportazioneId
    interrotta(fin, 'annullata', 'nessuna')
    assert.deepEqual(m.fs.creazioni, [])
    assert.equal(ipc(m, IPC.exportMostra, id), false, 'una esportazione annullata non ha una cartella da mostrare')
    assert.deepEqual(provaEsportazione.mostrato, [])

    m.dialogo = undefined
    const id2 = riservata(m)
    let c2: Osservata<unknown> | undefined
    alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => {
      c2 = osserva(ipc(m, IPC.exportCancel, id2))
    })
    const fin2 = await aspettaTerminale(m, id2)
    interrotta(fin2, 'annullata', 'riuscita')
    intatta(m)
    await finche(() => (c2 as Osservata<unknown>).fatto, 'export:cancel risponde')
    assert.equal(((c2 as Osservata<EventoEsportazioneId>).valore as EventoEsportazioneId).esito?.tipo, 'annullata')
  })
)

caso(
  '«Annulla» dopo il punto di conclusione: il rename ha l\'ultima parola, export:cancel risponde col suo esito (conclusa) e non prima',
  [],
  su(async (m) => {
    const id = riservata(m)
    let c: Osservata<EventoEsportazioneId | null> | undefined
    alla(m, (op) => op === 'rename', async () => {
      c = osserva(ipc(m, IPC.exportCancel, id) as Promise<EventoEsportazioneId | null>, () => terminale(m, id) !== undefined)
      await qualcheGiro(30)
      assert.equal(c.fatto, false, 'export:cancel aspetta l\'esito del rename')
    })
    const fin = await aspettaTerminale(m, id)
    conclusa(fin)
    await finche(() => (c as Osservata<unknown>).fatto, 'export:cancel risponde')
    assert.equal(c?.valore?.esito?.tipo, 'conclusa')
    assert.equal(c?.sonda, true)
  })
)

caso(
  'attesa limitata: se il rename non finisce, export:cancel e «Chiudi» rispondono comunque dopo il limite, con la fotografia di allora',
  [],
  su(async (m) => {
    provaEsportazione.attesaMassimaMs = 60
    const id = riservata(m)
    const sblocca = trattieni()
    m.trattenute.push(sblocca)
    let c: Osservata<EventoEsportazioneId | null> | undefined
    let ch: Osservata<{ esito: string }> | undefined
    alla(m, (op) => op === 'rename', async () => {
      c = osserva(ipc(m, IPC.exportCancel, id) as Promise<EventoEsportazioneId | null>)
      ch = osserva(closeAll(m))
      await qualcheGiro(30)
      assert.equal(c.fatto, false)
      await dormi(250)
      assert.equal(c.fatto, true, 'export:cancel risponde dopo il limite')
      assert.equal(ch.fatto, true, '«Chiudi» risponde dopo il limite')
      assert.equal(c.valore?.fase, 'in-pubblicazione')
      assert.equal(c.valore?.esito, undefined, 'senza esito: il rename non ha ancora risposto')
      await sblocca.promessa
    })
    await finche(() => c !== undefined && c.fatto && ch !== undefined && ch.fatto, 'le due risposte')
    sblocca.rilascia()
    conclusa(await aspettaTerminale(m, id))
  })
)

// `fh.sync` che non torna. «Annulla» risponde dopo il limite con la fotografia di allora (senza
// esito), e il renderer dice che il disco non risponde; la riserva però non si libera allo scadere:
// un `sync` che riprende dopo trova l'annullo, e nessuna cartella si pubblica.
caso(
  'attesa limitata su fh.sync: export:cancel risponde dopo il limite senza esito, la riserva resta (export:start è occupato), poi il sync riprende e l\'esito è annullata con la destinazione com\'era',
  [],
  su(async (m) => {
    provaEsportazione.attesaMassimaMs = 60
    const id = riservata(m)
    const sblocca = trattieni()
    m.trattenute.push(sblocca)
    let c: Osservata<EventoEsportazioneId | null> | undefined
    alla(m, (op, p) => op === 'fh.sync' && p.endsWith(IM(1, 1)), async () => {
      c = osserva(ipc(m, IPC.exportCancel, id) as Promise<EventoEsportazioneId | null>)
      await qualcheGiro(30)
      assert.equal(c.fatto, false, 'export:cancel aspetta')
      await dormi(250)
      assert.equal(c.fatto, true, 'export:cancel risponde dopo il limite')
      assert.equal(c.valore?.esito, undefined, 'senza esito: il sync non è tornato')
      assert.equal(c.valore?.id, id)
      assert.equal(terminale(m, id), undefined, 'nessun esito terminale: la riserva resta')
      assert.deepEqual(avvia(m), { esito: 'occupato', motivo: 'esportazione' }, 'gli ingressi restano rifiutati')
      assert.equal((ipc(m, IPC.exportStato, id) as EventoEsportazioneId).esito, undefined)
      await sblocca.promessa
    })
    await finche(() => c !== undefined && c.fatto, 'la risposta di export:cancel')
    sblocca.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'annullata', 'riuscita')
    intatta(m)
  })
)

// ---------------------------------------------------------------------------------------------
// I punti d'aggancio dell'autorun: cancelli sulle operazioni e alterazione della destinazione

const CANCELLI_ESPORTA_SUCCESSO = [
  'esporta-dialogo',
  'esporta-sorgente-realpath',
  'esporta-lettura',
  'esporta-lettura-pezzo',
  'esporta-realpath',
  'esporta-stat',
  'esporta-elenca',
  'esporta-mkdir',
  'esporta-apri-wx',
  'esporta-fh-stat',
  'esporta-fh-write',
  'esporta-fh-sync',
  'esporta-fh-close',
  'esporta-rename'
]

for (const nome of CANCELLI_ESPORTA_SUCCESSO) {
  caso(
    `cancello ${nome}: trattiene il motore (nessun evento terminale), rilasciato l'esportazione conclude`,
    [],
    su(async (m) => {
      comandoCancello('on', nome)
      const id = riservata(m)
      await finche(() => (comandoCancello('stato', nome) as { inAttesa: number }).inAttesa > 0, `un'operazione ferma su ${nome}`)
      await qualcheGiro()
      assert.equal(terminale(m, id), undefined, 'trattenuta')
      comandoCancello('rilascia', nome)
      conclusa(await aspettaTerminale(m, id))
    })
  )
}

caso(
  'cancello esporta-sorgente-stat: lo stat della radice lo chiede solo un guasto di lettura della sorgente; fermo lì, rilasciato l\'esportazione arriva a un esito',
  [],
  su(async (m) => {
    // `EACCES` non è transitorio: nessun ritentativo a tempo prima dello `stat` della radice.
    m.sorg.erroreLettura = () => 'EACCES'
    comandoCancello('on', 'esporta-sorgente-stat')
    const id = riservata(m)
    await finche(() => (comandoCancello('stato', 'esporta-sorgente-stat') as { inAttesa: number }).inAttesa > 0, 'lo stat della radice è fermo')
    assert.equal(terminale(m, id), undefined)
    comandoCancello('rilascia', 'esporta-sorgente-stat')
    const fin = await aspettaTerminale(m, id)
    assert.ok(fin.esito !== undefined)
  })
)

caso(
  'cancelli di pulizia (esporta-unlink, esporta-rmdir) e di rilettura (esporta-apri-r): attraversati da una scrittura che fallisce al rename',
  [],
  su(async (m) => {
    const visti = new Set<string>()
    for (const nome of ['esporta-unlink', 'esporta-rmdir', 'esporta-apri-r']) comandoCancello('on', nome)
    m.fs.errore = (op) => (op === 'rename' ? 'EIO' : undefined)
    const id = riservata(m)
    for (let i = 0; i < 4000 && terminale(m, id) === undefined; i++) {
      for (const nome of ['esporta-unlink', 'esporta-rmdir', 'esporta-apri-r']) {
        if ((comandoCancello('stato', nome) as { inAttesa: number }).inAttesa > 0) {
          visti.add(nome)
          comandoCancello('rilascia', nome)
          comandoCancello('on', nome)
        }
      }
      await tick()
    }
    assert.equal(terminale(m, id)?.esito?.tipo, 'interrotta')
    const mancano = ['esporta-unlink', 'esporta-rmdir', 'esporta-apri-r'].filter((n) => !visti.has(n))
    // `apri-r` (rilettura del DICOMDIR e dei file) e `unlink`/`rmdir` (pulizia) sono attraversati prima di `rename`.
    assert.deepEqual(mancano, [], `cancelli mai attraversati: ${mancano.join(', ')}`)
  })
)

caso(
  'autorun:altera-destinazione forma 1: dopo la creazione ogni stat risponde un volume diverso → interrotta per destinazione-cambiata, la pulizia non tocca il volume sbagliato',
  ['senzaVolumeDestinazione'],
  su(async (m) => {
    const id = riservata(m)
    alla(m, (op, p) => op === 'mkdir' && p.endsWith('/DICOM'), async () => {
      await manopola('alteraDestinazione', 1)
    })
    const fin = await aspettaTerminale(m, id)
    assert.equal(fin.esito?.tipo, 'interrotta', JSON.stringify(fin))
    // Sul volume sbagliato non si tocca niente, nemmeno per ripulire: la provvisoria resta e si dice.
    assert.equal(fin.esito?.motivo, 'destinazione-cambiata')
    assert.equal(fin.esito?.pulizia, 'non-riuscita')
    assert.deepEqual(m.fs.albero(m.A), [...m.inizialeA, `Esporta/.lastra-${uuidN(1)}.parziale/`].sort())
  })
)

caso(
  'autorun:altera-destinazione forma 2: la provvisoria appena creata risponde un altro volume (una volta) → interrotta',
  ['senzaVolumeDopoCreazione'],
  su(async (m) => {
    await manopola('alteraDestinazione', 2)
    const id = riservata(m)
    const fin = await aspettaTerminale(m, id)
    assert.equal(fin.esito?.tipo, 'interrotta', JSON.stringify(fin))
    assert.equal(fin.esito?.motivo, 'destinazione-cambiata')
    intatta(m)
  })
)

// ---------------------------------------------------------------------------------------------
// Uscita dell'app: `before-quit`. Ogni caso gira in un processo proprio.

function uscita(): { fermata: boolean } {
  const e = { fermata: false }
  const prima = statoApp.usciti
  app.quit()
  e.fermata = statoApp.usciti === prima
  return e
}

caso(
  'uscita col dialogo aperto: before-quit si ferma, l\'esportazione si annulla, e solo dopo il suo esito l\'app esce',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    assert.equal(uscita().fermata, true, 'before-quit con preventDefault')
    assert.equal(statoApp.usciti, 0)
    await qualcheGiro()
    assert.equal(statoApp.usciti, 0, 'finché il dialogo è aperto l\'app non esce')
    m.dialogo?.rilascia()
    const fin = await aspettaTerminale(m, id)
    interrotta(fin, 'annullata', 'nessuna')
    await finche(() => statoApp.usciti === 1, 'l\'app esce dopo l\'esito')
    assert.deepEqual(m.fs.creazioni, [])
    intatta(m)
  }),
  true
)

caso(
  'uscita dopo il punto di conclusione: l\'app aspetta il rename e l\'esportazione conclude (non si taglia a metà)',
  [],
  su(async (m) => {
    const id = riservata(m)
    alla(m, (op) => op === 'rename', async () => {
      assert.equal(uscita().fermata, true)
      await qualcheGiro(30)
      assert.equal(statoApp.usciti, 0, 'l\'app non esce mentre il rename è in corso')
    })
    const fin = await aspettaTerminale(m, id)
    conclusa(fin)
    await finche(() => statoApp.usciti === 1, 'l\'app esce dopo l\'esito')
  }),
  true
)

caso(
  'uscita con il rename che non finisce: dopo il limite l\'app esce comunque',
  [],
  su(async (m) => {
    provaEsportazione.attesaMassimaMs = 60
    const id = riservata(m)
    const sblocca = trattieni()
    m.trattenute.push(sblocca)
    alla(m, (op) => op === 'rename', async () => {
      assert.equal(uscita().fermata, true)
      await qualcheGiro(30)
      assert.equal(statoApp.usciti, 0)
      await dormi(250)
      assert.equal(statoApp.usciti, 1, 'oltre il limite l\'app esce')
      await sblocca.promessa
    })
    await finche(() => statoApp.usciti === 1, 'l\'app esce al limite')
    sblocca.rilascia()
    conclusa(await aspettaTerminale(m, id))
  }),
  true
)

caso(
  'tutte le finestre chiuse durante l\'esportazione: il registro non si chiude e l\'app aspetta l\'esito prima di uscire',
  [],
  su(async (m) => {
    const id = await avviaInDialogo(m)
    m.win.close()
    m.ids = []
    app.emit('window-all-closed')
    assert.equal(statoApp.usciti, 0, 'l\'uscita è trattenuta')
    m.dialogo?.rilascia()
    await finche(() => statoApp.usciti === 1, 'l\'app esce dopo l\'esito')
    assert.ok(registro(m).some((r) => r.includes('ESPORTAZIONE interrotta: sessione-persa')), 'il registro ha ancora scritto l\'esito')
    void id
  }),
  true
)

caso(
  'uscita senza esportazione: before-quit non si ferma',
  [],
  su(async (m) => {
    assert.equal(uscita().fermata, false)
    assert.equal(statoApp.usciti, 1)
    void m
  }),
  true
)

// ---------------------------------------------------------------------------------------------
// I canali `autorun:*`: esistono solo sotto `DVIEW_AUTORUN`, in un solo blocco di `index.ts`

/** I canali che `index.ts` registra per l'autorun: tutti quelli di `IPC` che cominciano per `autorun`, salvo `autorunStart` (lo spedisce il main). */
const CANALI_AUTORUN = Object.entries(IPC)
  .filter(([chiave]) => chiave.startsWith('autorun') && chiave !== 'autorunStart')
  .map(([, canale]) => canale as string)

/** Le registrazioni `ipcMain.handle/on(IPC.autorun…)` di un testo di `index.ts`, con la posizione. */
function registrazioniAutorun(testo: string): Array<{ canale: string; pos: number }> {
  return [...testo.matchAll(/ipcMain\.(?:handle|on)\(\s*IPC\.(autorun\w+)/g)].map((m) => ({
    canale: (IPC as Record<string, string>)[m[1]],
    pos: m.index as number
  }))
}

/** I blocchi `if (process.env.DVIEW_AUTORUN) {` di `index.ts` a due spazi di rientro, ciascuno fino alla sua graffa di chiusura. */
function blocchiAutorun(testo: string): Array<{ da: number; a: number }> {
  const inizio = '\n  if (process.env.DVIEW_AUTORUN) {\n'
  const blocchi: Array<{ da: number; a: number }> = []
  for (let da = testo.indexOf(inizio); da >= 0; da = testo.indexOf(inizio, da + 1)) {
    const a = testo.indexOf('\n  }\n', da + 1)
    assert.ok(a > da, 'un blocco autorun non si chiude')
    blocchi.push({ da, a })
  }
  return blocchi
}

/** I blocchi che contengono almeno una registrazione, e le registrazioni che non cadono in nessuno. */
function riparti(testo: string): { conRegistrazioni: number; fuori: string[] } {
  const blocchi = blocchiAutorun(testo)
  const reg = registrazioniAutorun(testo)
  const dentro = (r: { pos: number }, b: { da: number; a: number }): boolean => r.pos > b.da && r.pos < b.a
  return {
    conRegistrazioni: blocchi.filter((b) => reg.some((r) => dentro(r, b))).length,
    fuori: reg.filter((r) => !blocchi.some((b) => dentro(r, b))).map((r) => r.canale)
  }
}

caso(
  'canali autorun: con DVIEW_AUTORUN i 14 canali sono tutti registrati nell\'index.ts vero (13 handle e autorun:done)',
  [],
  async () => {
    assert.equal(CANALI_AUTORUN.length, 14)
    for (const canale of CANALI_AUTORUN) {
      const registrato = canale === IPC.autorunDone ? gestoriIpc.on.has(canale) : gestoriIpc.handle.has(canale)
      assert.ok(registrato, `canale non registrato: ${canale}`)
    }
  }
)

caso(
  'canali autorun: nel sorgente di index.ts stanno tutti, e solo, dentro un blocco condizionato a DVIEW_AUTORUN (lettura del sorgente)',
  [],
  async () => {
    // Prova del rosso: su un testo con un canale fuori dal blocco il controllo lo vede.
    const finto = '\n  if (process.env.DVIEW_AUTORUN) {\n    ipcMain.handle(IPC.autorunFase, () => 1)\n  }\n  ipcMain.handle(IPC.autorunAllow, () => 2)\n'
    assert.deepEqual(riparti(finto), { conRegistrazioni: 1, fuori: [IPC.autorunAllow] })

    const testo = readFileSync(nodePath.resolve('src/main/index.ts'), 'utf8')
    const reg = registrazioniAutorun(testo)
    assert.deepEqual([...reg.map((r) => r.canale)].sort(), [...CANALI_AUTORUN].sort(), 'ogni canale autorun registrato una volta sola')
    const r = riparti(testo)
    assert.deepEqual(r.fuori, [], `canali autorun registrati fuori dal blocco: ${r.fuori.join(', ')}`)
    assert.equal(r.conRegistrazioni, 1, 'un solo blocco condizionato porta i canali')
  }
)

// ---------------------------------------------------------------------------------------------
// Il ciclo dei casi e dei rossi

const argomento = (nome: string): string | undefined => {
  const i = process.argv.indexOf(nome)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** Un caso con la manopola `rosso` accesa (nessuna se `undefined`): vero se è passato. */
async function eseguiCaso(c: Caso, rosso?: string): Promise<{ ok: boolean; messaggio: string }> {
  try {
    if (rosso !== undefined) {
      // Le manopole si spengono a ogni `mondo()`: si accende dopo, dentro il caso, con un ingresso che lo fa.
      accese.push(rosso)
    }
    await c.fn()
    return { ok: true, messaggio: '' }
  } catch (err) {
    return { ok: false, messaggio: String((err as Error).stack ?? err).split('\n').slice(0, 6).join('\n     ') }
  } finally {
    accese.length = 0
  }
}
const accese: string[] = []

async function main(): Promise<void> {
  console.error = (...a: unknown[]): void => {
    const s = a.map(String).join(' ')
    if (s.includes('ESPORTAZIONE: errore imprevisto')) erroriImprevisti.push(s)
    else consoleErroriOriginale(...a)
  }
  await import('../src/main/index')
  await qualcheGiro(10)
  assert.equal(statoApp.whenReadyChiamata, true)
  assert.ok(gestoriIpc.handle.has(IPC.exportStart), 'i gestori di D15 sono registrati')
  assert.equal(BrowserWindow.getAllWindows().length, 1, 'la finestra principale è nata')

  // Un processo figlio per un caso isolato: `--caso N [--manopola X]`.
  const soloCaso = argomento('--caso')
  if (soloCaso !== undefined) {
    const c = casi[Number(soloCaso)]
    const r = await eseguiCaso(c, argomento('--manopola'))
    if (!r.ok) console.log(r.messaggio)
    rimuoviBase()
    process.exit(r.ok ? 0 : 1)
  }

  let passati = 0
  let falliti = 0
  let rossiVisti = 0
  let rossiAttesi = 0
  const nonVisti: string[] = []
  const perManopola = new Map<string, { visti: number; attesi: number }>()
  const girare = (i: number, manopola?: string): { ok: boolean; messaggio: string } => {
    const args = [process.argv[1], '--caso', String(i)]
    if (manopola !== undefined) args.push('--manopola', manopola)
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000 })
    return { ok: r.status === 0, messaggio: `${r.stdout}${r.stderr}`.trim().split('\n').slice(0, 6).join('\n     ') }
  }
  const solo = process.env.SOLO
  for (let i = 0; i < casi.length; i++) {
    const c = casi[i]
    if (solo && !c.nome.includes(solo)) continue
    const r = c.isolato ? girare(i) : await eseguiCaso(c)
    if (r.ok) {
      passati++
      console.log(`ok   ${c.nome}`)
    } else {
      falliti++
      console.log(`FAIL ${c.nome}\n     ${r.messaggio}`)
      continue
    }
    for (const manopola of c.rosso) {
      rossiAttesi++
      const conta = perManopola.get(manopola) ?? { visti: 0, attesi: 0 }
      conta.attesi++
      perManopola.set(manopola, conta)
      const rr = c.isolato ? girare(i, manopola) : await eseguiCaso(c, manopola)
      if (!rr.ok) {
        rossiVisti++
        conta.visti++
        if (process.env.ROSSI_VERBOSE) console.log(`  [${manopola}] ${c.nome}\n      -> ${rr.messaggio.split('\n')[0].slice(0, 220)}`)
      } else {
        nonVisti.push(`${c.nome} [${manopola}]`)
      }
    }
  }
  console.log('')
  for (const [m, c] of [...perManopola].sort()) console.log(`  rosso ${m}: ${c.visti}/${c.attesi}`)
  console.log(`\nControlli visti rossi da almeno una prova: ${rossiVisti}/${rossiAttesi}`)
  for (const n of nonVisti) console.log(`  NON ROSSO: ${n}`)
  console.log(`\n${passati} casi passati${falliti ? `, ${falliti} FALLITI` : ''}`)
  rimuoviBase()
  void BASE_PROVA
  if (falliti > 0 || nonVisti.length > 0) process.exit(1)
  process.exit(0)
}

void main()
