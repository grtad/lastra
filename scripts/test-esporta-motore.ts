// Il motore dell'esportazione su un filesystem finto che modella DUE volumi e lo scambio della chiavetta sullo
// stesso percorso, con un cancello per ogni confine. Il disco della sorgente è il banco del gestore di
// `dicomfs://`; il disco della destinazione è `FsFinto` (scripts/fs-finto-esporta.ts). Nessun Electron.
//
// Ogni caso gira da solo (deve passare) e poi una volta per ciascuna manopola che dichiara (`rosso`):
// con la regola spenta il caso deve cadere, e il test stampa «visti rossi N/N». La manopola
// `senzaAccumulo` spegne la regola del registro (`manopoleGuardia`), le altre quelle del motore.
//
// Dopo ogni interruzione: esito terminale, handle chiusi, e l'INTERA destinazione ispezionata: due
// volumi, nessuna scrittura su quello sbagliato, resta la sola sentinella (salvo le eccezioni
// dichiarate nel caso).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import nodePath from 'node:path'
import { DiscoFinto } from './banco-dicomfs'
import {
  ALTRO_STUDIO,
  SOP_CLASS,
  STUDIO,
  TS_EXPLICIT,
  costruisci,
  pixelIncapsulato,
  trovaTag,
  type Opz
} from './banco-esporta'
import { FsFinto, VolumeFinto } from './fs-finto-esporta'
import { RegistroAperture, manopoleGuardia, type Apertura } from '../src/main/dicomfs-guard'
import type { Handle } from '../src/main/dicomfs-serve'
import {
  avviaEsportazione,
  validaRichiestaEsportazione,
  type ContestoEsportazione,
  type EsitoEsportazione,
  type EsitoValidazione,
  type EventoEsportazione,
  type ManopoleEsportazione,
  type OperazioneEsportazione
} from '../src/main/esporta'
import type { MotivoInterruzione } from '../src/main/esporta-registro'
import { ioDestinazioneFs } from '../src/main/esporta-scrittura'
import { verificaScritti } from '../src/main/esporta-verifica'
import { verificaDicomdir, leggiStrutturaDicomdir } from '../src/main/dicomdir-verifica'
import { parseDicomdir } from '../src/main/dicomdir'

type Manopola = keyof ManopoleEsportazione | 'senzaAccumulo'
interface Caso {
  nome: string
  rosso: Manopola[]
  fn: () => Promise<void>
}
const casi: Caso[] = []
/** Un caso e le manopole che, spente le regole, lo fanno cadere. */
function caso(nome: string, rosso: Manopola[], fn: () => Promise<void>): void {
  casi.push({ nome, rosso, fn })
}

/** Le manopole accese dal ciclo dei rossi; i casi le leggono da `ctxDi`. */
let accese: ManopoleEsportazione = {}

const posix = nodePath.posix

// ---------------------------------------------------------------------------------------------
// La sorgente (il CD) e lo studio di prova

const RADICE = '/Volumes/CD'
const K = 'scan-0f3c2a10-aaaa-4bbb-8ccc-0000000000a1'
const SOP = (n: number): string => `1.2.826.0.1.3680043.9999.60.${n}`
const S1 = '1.2.826.0.1.3680043.9999.60.901'
const S2 = '1.2.826.0.1.3680043.9999.60.902'
const SD = '1.2.826.0.1.3680043.9999.60.903'
const SX = '1.2.826.0.1.3680043.9999.60.904'
const PDF_CLASS = '1.2.840.10008.5.1.4.1.1.104.1'
const DEST = '/mnt/E/Esporta'
const NOME = 'ROSSI_MARIO_TC_ENCEFALO'
const MIB = 1024 * 1024

const percorsoSorgente = (rel: string): string => `${RADICE}/DICOM/P1/ST1/${rel}`

/** Il disco della sorgente: il banco del gestore con `realpath` e la dimensione dichiarabile. */
class DiscoSorgente extends DiscoFinto {
  dichiarata = new Map<string, number>()
  /** `realpath` che risponde altro (una radice che è un collegamento verso la destinazione). */
  reali = new Map<string, string>()
  /** Per far fallire un'apertura: `(percorso, n-esima apertura)` → `code`. */
  aperturaCodice?: (p: string, n: number) => string | undefined
  private nAperture = 0
  async realpath(p: string): Promise<string> {
    return this.reali.get(p) ?? p
  }
  async open(p: string): Promise<Handle> {
    const codice = this.aperturaCodice?.(p, ++this.nAperture)
    if (codice) throw Object.assign(new Error(codice), { code: codice })
    const h = await super.open(p)
    const dichiarata = this.dichiarata.get(p)
    if (dichiarata === undefined) return h
    return {
      stat: async () => ({ ...(await h.stat()), size: dichiarata }),
      read: (...a: Parameters<Handle['read']>) => h.read(...a),
      close: () => h.close()
    } as unknown as Handle
  }
}

/** Un file dello studio di prova: dove sta sul CD, che cosa contiene, che cosa ne sa il censimento. */
interface Spec {
  rel: string
  buf: Buffer
  tipo: 'immagine' | 'referto'
  record: {
    sop?: string
    studio?: string
    paziente?: string
    serie?: string
    nSerie?: number
    fromHeader?: boolean
  }
  /** Altri record dello stesso percorso (un DICOMDIR difettoso che lo elenca due volte). */
  altriRecord?: Array<Spec['record']>
  /** Fa parte della richiesta? Predefinito sì. */
  selezionato?: boolean
}

function immagine(rel: string, n: number, serie: string, nSerie: number, o: Opz = {}): Spec {
  const sop = SOP(n)
  return {
    rel,
    tipo: 'immagine',
    buf: costruisci({ sop, serie, descrizione: 'TC ENCEFALO', ...o }),
    record: { sop, studio: STUDIO, paziente: 'PAZ1', serie, nSerie }
  }
}

function referto(rel: string, n: number, o: Opz = {}): Spec {
  const sop = SOP(n)
  return {
    rel,
    tipo: 'referto',
    buf: costruisci({
      sop,
      sopClass: PDF_CLASS,
      serie: SD,
      pdf: Buffer.from('%PDF-1.4 referto di prova'),
      mime: 'application/pdf',
      ...o
    }),
    record: { sop, studio: STUDIO, paziente: 'PAZ1' }
  }
}

/** Lo studio di base: 4 immagini in 2 serie, e (se richiesto) un referto PDF. */
function specBase(conReferto = false): Spec[] {
  const s = [
    immagine('SE1/I1', 1, S1, 1),
    immagine('SE1/I2', 2, S1, 1),
    immagine('SE2/I3', 3, S2, 2),
    immagine('SE2/I4', 4, S2, 2)
  ]
  if (conReferto) s.push(referto('REF/R1', 5))
  return s
}

// ---------------------------------------------------------------------------------------------
// Il mondo di un caso

interface Mondo {
  sorg: DiscoSorgente
  reg: RegistroAperture
  radici: Set<string>
  fs: FsFinto
  A: VolumeFinto
  B: VolumeFinto
  specs: Spec[]
  studio: string
  voci: Array<{ chiave: string; percorso: string }>
  eventi: EventoEsportazione[]
  diag: string[]
  inattesi: unknown[]
  fermo: { motivo?: MotivoInterruzione }
  scelta: { valore: string | undefined; prima?: () => Promise<void> }
  segnali: { richieste: number; avvii: number; scansioni: number }
  t: number
  sulleAttese?: () => void
  insensibile: boolean
  uuid: number
  op?: OperazioneEsportazione
  inizialeA: string[]
  inizialeB: string[]
}

interface OpzMondo {
  specs?: Spec[]
  /** Si modifica il mondo prima di registrare i record. */
  prima?: (specs: Spec[]) => void
  /** Il registro con le chiavi in minuscolo, come in produzione su darwin e win32. */
  registroInsensibile?: boolean
  insensibile?: boolean
  /** Si aggiungono le istanze di un altro studio (file e record) nella stessa apertura. */
  altro?: boolean
  senzaSelezione?: boolean
}

function mondo(o: OpzMondo = {}): Mondo {
  const specs = o.specs ?? specBase()
  if (o.altro) {
    specs.push({
      rel: 'ALTRO/A1',
      tipo: 'immagine',
      buf: costruisci({ sop: SOP(41), studio: ALTRO_STUDIO, serie: SX, paziente: 'PAZ2', nome: 'BIANCHI^LUCA' }),
      record: { sop: SOP(41), studio: ALTRO_STUDIO, paziente: 'PAZ2', serie: SX, nSerie: 9 },
      selezionato: false
    })
  }
  o.prima?.(specs)
  const sorg = new DiscoSorgente()
  sorg.radici.set(RADICE, 11)
  const reg = new RegistroAperture(posix, o.registroInsensibile ?? false)
  reg.registra(K, RADICE, 11)
  for (const tipo of ['immagine', 'referto'] as const) {
    const ist = specs
      .filter((s) => s.tipo === tipo)
      .flatMap((s) => [s.record, ...(s.altriRecord ?? [])].map((r) => ({
        filePath: percorsoSorgente(s.rel),
        sopInstanceUID: r.sop,
        studyInstanceUID: r.studio,
        patientId: r.paziente,
        seriesInstanceUID: r.serie,
        seriesNumber: r.nSerie,
        fromHeader: r.fromHeader
      })))
    reg.registraIstanze(K, ist, tipo === 'immagine' ? 'immagine' : 'referto')
  }
  for (const s of specs) sorg.file.set(percorsoSorgente(s.rel), { dev: 11, dati: s.buf })

  const A = new VolumeFinto('A', 21)
  const B = new VolumeFinto('B', 22)
  const f = new FsFinto()
  f.cartella(A, 'Esporta')
  f.file(A, 'Esporta/SENTINELLA', 'sentinella-a')
  f.cartella(B, 'Esporta')
  f.file(B, 'Esporta/SENTINELLA_B', 'sentinella-b')
  f.monta('/mnt/E', A)
  const m: Mondo = {
    sorg,
    reg,
    radici: new Set([RADICE]),
    fs: f,
    A,
    B,
    specs,
    studio: STUDIO,
    voci: specs
      .filter((s) => s.selezionato !== false)
      .map((s) => ({ chiave: K, percorso: percorsoSorgente(s.rel) })),
    eventi: [],
    diag: [],
    inattesi: [],
    fermo: {},
    scelta: { valore: DEST },
    segnali: { richieste: 0, avvii: 0, scansioni: 0 },
    t: 0,
    insensibile: o.insensibile ?? false,
    uuid: 0,
    inizialeA: f.albero(A),
    inizialeB: f.albero(B)
  }
  return m
}

/** L'UUID numero `n` di questa esportazione (deterministico): la provvisoria è `.lastra-<uuid>.parziale`. */
const uuidN = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const PROVV_1 = `.lastra-${uuidN(1)}.parziale`

function ctxDi(m: Mondo, extra: Partial<ContestoEsportazione> = {}): ContestoEsportazione {
  return {
    io: m.sorg,
    registro: m.reg,
    radici: m.radici,
    retry: (op) => op(),
    path: posix,
    insensibile: m.insensibile,
    dest: m.fs,
    scegliCartella: async () => {
      await m.scelta.prima?.()
      return m.scelta.valore
    },
    annullo: () => m.fermo.motivo,
    segnali: {
      richiesteInVolo: () => m.segnali.richieste,
      avviiInCorso: () => m.segnali.avvii,
      scansioniInCorso: () => m.segnali.scansioni,
      ultimoRilascioRichieste: () => -Infinity
    },
    tempo: {
      adesso: () => m.t,
      attendi: async (ms) => {
        m.t += ms
        m.sulleAttese?.()
      }
    },
    evento: (e) => m.eventi.push(e),
    diag: (r) => m.diag.push(r),
    nuovoUuid: () => uuidN(++m.uuid),
    errore: (err) => m.inattesi.push(err),
    manopole: accese,
    ...extra
  }
}

function valida(m: Mondo, v: unknown = { studio: m.studio, voci: m.voci }): EsitoValidazione {
  return validaRichiestaEsportazione({ registro: m.reg, radici: m.radici, path: posix, insensibile: m.insensibile }, v, 1000)
}

/** Parte l'esportazione (validata) e dà l'operazione. */
function avvia(m: Mondo, extra: Partial<ContestoEsportazione> = {}): OperazioneEsportazione {
  const v = valida(m)
  assert.equal(v.esito, 'ok', `validazione: ${JSON.stringify(v)}`)
  m.op = avviaEsportazione(ctxDi(m, extra), (v as Extract<EsitoValidazione, { esito: 'ok' }>).richiesta)
  return m.op
}

/** Lo esegue fino all'esito terminale e fa i controlli che valgono per ogni esito. */
async function esegui(m: Mondo, extra: Partial<ContestoEsportazione> = {}): Promise<EsitoEsportazione> {
  const op = avvia(m, extra)
  const esito = await op.fine
  controlliGenerali(m, op, esito)
  return esito
}

function controlliGenerali(m: Mondo, op: OperazioneEsportazione, esito: EsitoEsportazione): void {
  assert.deepEqual(m.inattesi, [], `eccezioni impreviste del motore: ${m.inattesi.map(String).join('; ')}`)
  // Eventi: seq 1, 2, 3... senza buchi; l'ultimo è il solo terminale e coincide con l'esito.
  assert.ok(m.eventi.length >= 2, 'almeno un evento iniziale e il terminale')
  m.eventi.forEach((e, i) => assert.equal(e.seq, i + 1, `seq dell'evento ${i}`))
  const terminali = m.eventi.filter((e) => e.esito !== undefined)
  assert.equal(terminali.length, 1, 'un solo esito terminale')
  assert.equal(m.eventi[m.eventi.length - 1], terminali[0], 'il terminale è l\'ultimo evento')
  assert.equal(terminali[0].esito?.tipo, esito.esito)
  assert.equal(terminali[0].fase, esito.esito)
  assert.equal(op.fase(), esito.esito)
  assert.equal(op.ultimoEvento(), terminali[0])
  // Handle: nessuno resta aperto, né sulla destinazione né sulla sorgente.
  assert.equal(m.fs.handleAperti, m.fs.handleChiusi, 'handle della destinazione chiusi')
  assert.equal(m.sorg.handleAperti, 0, 'handle della sorgente chiusi')
  // Il registro non riceve mai un percorso, un nome o il testo di un errore di fs.
  for (const riga of m.diag) {
    assert.match(riga, /^ESPORTAZIONE (avviata|conclusa|interrotta|pulizia non riuscita|residui segnalati)\b/, riga)
    assert.doesNotMatch(riga, /\/mnt|Esporta|ROSSI|PAZ|\.lastra|SENTINELLA|IM0|SE0|'/, `riga con dati privati: ${riga}`)
  }
}

// ---------------------------------------------------------------------------------------------
// Controlli sull'esito e sulla destinazione

function interrotta(e: EsitoEsportazione, motivo: MotivoInterruzione, pulizia?: 'nessuna' | 'riuscita' | 'non-riuscita'): Extract<EsitoEsportazione, { esito: 'annullata' | 'interrotta' }> {
  assert.ok(e.esito === 'interrotta' || e.esito === 'annullata', `atteso un esito interrotto, trovato ${JSON.stringify(e)}`)
  const x = e as Extract<EsitoEsportazione, { esito: 'annullata' | 'interrotta' }>
  assert.equal(x.motivo, motivo, `motivo: ${JSON.stringify(x)}`)
  if (pulizia !== undefined) assert.equal(x.pulizia, pulizia, `pulizia: ${JSON.stringify(x)}`)
  return x
}

function conclusa(e: EsitoEsportazione): Extract<EsitoEsportazione, { esito: 'conclusa' }> {
  assert.equal(e.esito, 'conclusa', `atteso conclusa, trovato ${JSON.stringify(e)}`)
  return e as Extract<EsitoEsportazione, { esito: 'conclusa' }>
}

/** L'intera destinazione, su entrambi i volumi, com'era all'inizio: resta la sola sentinella. */
function intatta(m: Mondo, perche = ''): void {
  assert.deepEqual(m.fs.albero(m.A), m.inizialeA, `volume A intatto ${perche}`)
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB, `volume B intatto ${perche}`)
}

/** Nessuna creazione è mai finita sul volume B. */
function nulla_su_B(m: Mondo): void {
  assert.deepEqual(m.fs.creazioni.filter((c) => c.startsWith('B:')), [], 'nessuna creazione sul volume B')
}

const senzaRename = (m: Mondo): void => assert.equal(m.fs.log.filter((l) => l.startsWith('rename ')).length, 0, 'nessun rename')

/** L'albero atteso di A dopo un'esportazione conclusa dello studio di base (con o senza referto). */
function alberoAtteso(m: Mondo, nome = NOME, extra: string[] = []): string[] {
  const righe = [
    'Esporta/',
    'Esporta/SENTINELLA (12)',
    `Esporta/${nome}/`,
    `Esporta/${nome}/DICOM/`
  ]
  const serie = new Map<string, number>()
  let docs = 0
  for (const s of m.specs.filter((x) => x.selezionato !== false)) {
    if (s.tipo === 'referto') {
      if (docs === 0) righe.push(`Esporta/${nome}/DICOM/DOC/`)
      docs++
      righe.push(`Esporta/${nome}/DICOM/DOC/DOC${String(docs).padStart(5, '0')} (${s.buf.length})`)
    } else {
      const chiave = s.record.serie as string
      if (!serie.has(chiave)) {
        serie.set(chiave, serie.size + 1)
        righe.push(`Esporta/${nome}/DICOM/SE${String(serie.size).padStart(6, '0')}/`)
      }
    }
  }
  const contatori = new Map<string, number>()
  for (const s of m.specs.filter((x) => x.selezionato !== false && x.tipo === 'immagine')) {
    const chiave = s.record.serie as string
    const n = (contatori.get(chiave) ?? 0) + 1
    contatori.set(chiave, n)
    const indice = [...serie.keys()].indexOf(chiave) + 1
    righe.push(`Esporta/${nome}/DICOM/SE${String(indice).padStart(6, '0')}/IM${String(n).padStart(6, '0')} (${s.buf.length})`)
  }
  const dicomdir = m.fs.albero(m.A).find((r) => r.startsWith(`Esporta/${nome}/DICOMDIR (`))
  assert.ok(dicomdir, 'il DICOMDIR c\'è')
  return [...righe, dicomdir as string, ...extra].sort()
}

/** Il DICOMDIR pubblicato passa dal verificatore sui byte contro i file pubblicati, e dal parser per offset. */
function verificaPubblicata(m: Mondo, nome = NOME, patientId?: string): void {
  const base = `Esporta/${nome}`
  const dicomdir = m.fs.contenuto(m.A, `${base}/DICOMDIR`) as Buffer
  assert.ok(dicomdir, 'DICOMDIR pubblicato')
  const indice = parseDicomdir(dicomdir)
  assert.ok(indice && indice.hierarchy === 'offsets', 'gerarchia per offset')
  const file: Array<Parameters<typeof verificaDicomdir>[1]['files'][number]> = []
  for (const p of indice.patients) {
    for (const st of p.studies) {
      for (const se of st.series) {
        for (const f of se.files) {
          const dati = m.fs.contenuto(m.A, `${base}/${f.fileIdComponents.join('/')}`)
          assert.ok(dati, `il file ${f.fileIdComponents.join('\\')} esiste`)
          file.push({
            fileId: f.fileIdComponents,
            tipo: f.recordType === 'ENCAP DOC' ? 'ENCAP DOC' : 'IMAGE',
            sopClassUid: f.sopClassUID as string,
            sopInstanceUid: f.sopInstanceUID as string,
            transferSyntaxUid: f.transferSyntaxUID as string,
            studyInstanceUid: st.studyInstanceUID as string,
            seriesInstanceUid: se.seriesInstanceUID as string
          })
        }
      }
    }
  }
  const esito = verificaDicomdir(dicomdir, { files: file, patientId: patientId ?? indice.patients[0].patientId ?? '' })
  assert.ok(esito.ok, JSON.stringify(esito.errori))
  assert.ok(leggiStrutturaDicomdir(dicomdir).struttura, 'struttura leggibile')
}

/** Scrive una cartella del volume A su un disco vero (tmp) per lo script Python. */
function suDiscoVero(m: Mondo, base: string): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'lastra-e2b-'))
  for (const [rel, n] of m.A.nodi) {
    if (!rel.startsWith(`${base}/`)) continue
    const dest = nodePath.join(dir, rel.slice(base.length + 1))
    if (n.tipo === 'cartella') fs.mkdirSync(dest, { recursive: true })
    else if (n.tipo === 'file') {
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, n.dati)
    }
  }
  return dir
}

const SCRIPT_PY = nodePath.resolve(process.cwd(), 'scripts', 'verifica-esportazione.py')
function python(dir: string): { codice: number | null; uscita: string } {
  const r = spawnSync('python3', [SCRIPT_PY, dir], { encoding: 'utf8' })
  return { codice: r.status, uscita: `${r.stdout}${r.stderr}` }
}

/** Esegue `azione` alla k-esima operazione della destinazione che soddisfa `quando` (il cancello trattiene l'operazione finché l'azione ha finito). */
function alla(m: Mondo, quando: (op: string, p: string) => boolean, azione: () => void | Promise<void>, k = 1, faseGancio: 'prima' | 'dopo' = 'prima'): void {
  let n = 0
  let fatto = false
  const precedente = m.fs.gancio
  m.fs.gancio = async (op, p, fase) => {
    await precedente?.(op, p, fase)
    if (fatto) return
    if (fase === faseGancio && quando(op, p) && ++n === k) {
      fatto = true
      await azione()
    }
  }
}

/** Lo scambio della chiavetta: il punto `/mnt/E` passa a B. */
function scambia(m: Mondo): void {
  m.fs.monta('/mnt/E', m.B)
}

/** B contiene già le cartelle dello stesso percorso (una chiavetta clone): una creazione ci arriva davvero. */
function clonaScheletroSuB(m: Mondo, finoA: 'provvisoria' | 'serie' = 'serie'): void {
  m.fs.cartella(m.B, `Esporta/${PROVV_1}`)
  if (finoA === 'serie') {
    m.fs.cartella(m.B, `Esporta/${PROVV_1}/DICOM`)
    m.fs.cartella(m.B, `Esporta/${PROVV_1}/DICOM/SE000001`)
  }
  m.inizialeB = m.fs.albero(m.B)
}

// ---------------------------------------------------------------------------------------------
// Il percorso felice

caso('studio intero: conclusa, albero esatto, DICOMDIR verificato, nessuna interruzione', [], async () => {
  const m = mondo()
  const e = conclusa(await esegui(m))
  assert.equal(e.nomeCartella, NOME)
  assert.deepEqual(m.fs.albero(m.A), alberoAtteso(m).concat([]).sort())
  assert.equal(m.fs.albero(m.B).join('|'), m.inizialeB.join('|'))
  assert.equal(e.riepilogo.copiati, 4)
  assert.equal(e.riepilogo.byte, m.specs.reduce((n, x) => n + x.buf.length, 0), 'i byte del riepilogo sono quelli dei file scritti')
  verificaPubblicata(m)
  const dir = suDiscoVero(m, `Esporta/${NOME}`)
  try {
    const r = python(dir)
    assert.equal(r.codice, 0, `pydicom: ${r.uscita}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

caso('registro con le chiavi in minuscolo e sorgente che distingue le maiuscole: il riferimento si apre col percorso vero (E2c, sessione 12 dic)', [], async () => {
  const m = mondo({ registroInsensibile: true })
  const e = conclusa(await esegui(m))
  assert.equal(e.nomeCartella, NOME)
  assert.equal(e.riepilogo.copiati, 4)
  verificaPubblicata(m)
})

caso('studio con un referto PDF: DOC/DOC00001, DICOMDIR con ENCAP DOC, verificato anche da pydicom', [], async () => {
  const m = mondo({ specs: specBase(true) })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 5)
  assert.deepEqual(m.fs.albero(m.A), alberoAtteso(m))
  verificaPubblicata(m)
  const dir = suDiscoVero(m, `Esporta/${NOME}`)
  try {
    const r = python(dir)
    assert.equal(r.codice, 0, `pydicom: ${r.uscita}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

caso('solo referti: il riferimento è un referto, nessuna cartella di serie', [], async () => {
  const m = mondo({ specs: [referto('REF/R1', 5), referto('REF/R2', 6)] })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 2)
  const albero = m.fs.albero(m.A).filter((r) => r.includes('/DICOM/'))
  assert.ok(albero.some((r) => r.includes('DOC00001')) && albero.some((r) => r.includes('DOC00002')))
  assert.ok(!albero.some((r) => r.includes('/SE0')))
  verificaPubblicata(m, e.nomeCartella)
})

caso('selezione parziale: solo i file chiesti, le altre istanze dello studio restano fuori', [], async () => {
  const m = mondo({ prima: (s) => { s[1].selezionato = false; s[2].selezionato = false } })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 2)
  assert.deepEqual(m.fs.albero(m.A), alberoAtteso(m))
  verificaPubblicata(m)
})

caso('senza intestazione Part 10 (dataset grezzo): conclusa, DICOMDIR verificato', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, descrizione: 'TC ENCEFALO', part10: false })
    }
  })
  const e = conclusa(await esegui(m))
  // Il lettore lo copia con un preambolo e un meta costruiti: il file scritto è un Part 10.
  const scritto = m.fs.contenuto(m.A, `Esporta/${NOME}/DICOM/SE000001/IM000001`) as Buffer
  assert.equal(scritto.subarray(128, 132).toString('latin1'), 'DICM')
  assert.equal(e.riepilogo.copiati, 4)
  verificaPubblicata(m)
})

for (const [nome, charset, paziente, nomePaz] of [
  ['ISO_IR 100 con PatientID non ASCII', 'ISO_IR 100', 'P\xC0Z1', 'GI\xC0^NICOL\xD2'],
  ['ISO_IR 192 con PatientID UTF-8', 'ISO_IR 192', Buffer.from('PÀZ1', 'utf8').toString('latin1'), Buffer.from('GIÀ^NICOLÒ', 'utf8').toString('latin1')]
] as const) {
  caso(`${nome}: conclude e il DICOMDIR porta il PatientID come lo decodifica il verificatore`, [], async () => {
    const m = mondo({
      prima: (s) => {
        for (const sp of s) {
          sp.buf = costruisci({ sop: sp.record.sop, serie: sp.record.serie, charset, paziente, nome: nomePaz })
          // Valore del solo DICOMDIR e non ASCII: non vincola (nel censimento), il file è la fonte.
          sp.record.paziente = paziente
          sp.record.fromHeader = false
        }
      }
    })
    const e = conclusa(await esegui(m))
    assert.equal(e.riepilogo.copiati, 4)
    verificaPubblicata(m, e.nomeCartella, charset === 'ISO_IR 192' ? 'PÀZ1' : 'P\xC0Z1')
  })
}

// ---------------------------------------------------------------------------------------------
// La destinazione

caso('dialogo annullato dall\'utente: annullata, niente creato', [], async () => {
  const m = mondo()
  m.scelta.valore = undefined
  const e = await esegui(m)
  interrotta(e, 'annullata', 'nessuna')
  intatta(m)
  assert.deepEqual(m.fs.creazioni, [])
})

caso('«Chiudi» mentre il dialogo è aperto: nessun passo, niente creato', [], async () => {
  const m = mondo()
  m.scelta.prima = async () => { m.fermo.motivo = 'chiudi' }
  interrotta(await esegui(m), 'chiudi', 'nessuna')
  intatta(m)
  assert.deepEqual(m.fs.creazioni, [])
})

caso('percorso scelto non assoluto: destinazione non valida, anche se risolto contro la cartella corrente esiste', [], async () => {
  const m = mondo()
  m.scelta.valore = 'Esporta'
  // La cartella corrente è `/mnt/E`: `Esporta` risolverebbe in una destinazione che esiste.
  const relativo = { ...posix, resolve: (...p: string[]): string => posix.resolve('/mnt/E', ...p) }
  interrotta(await esegui(m, { path: relativo }), 'destinazione-non-valida', 'nessuna')
  intatta(m)
  assert.deepEqual(m.fs.creazioni, [])
})

caso('cartella scelta inesistente: destinazione non valida con il solo code di fs', [], async () => {
  const m = mondo()
  m.scelta.valore = '/mnt/E/Non-c-e'
  const e = interrotta(await esegui(m), 'destinazione-non-valida', 'nessuna')
  assert.equal(e.codice, 'ENOENT')
  intatta(m)
})

caso('cartella scelta che è un collegamento: il realpath nativo è un altro, rifiuto', ['senzaRealpath'], async () => {
  const m = mondo()
  m.fs.junction(m.A, 'Link', '/mnt/E/Esporta')
  m.inizialeA = m.fs.albero(m.A)
  m.scelta.valore = '/mnt/E/Link'
  interrotta(await esegui(m), 'destinazione-non-valida', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
  intatta(m)
})

caso('differenza di sole maiuscole fra scelta e realpath: ammessa se il confronto è insensibile, rifiutata se no', ['senzaRealpath'], async () => {
  const m = mondo({ insensibile: true })
  m.scelta.valore = '/mnt/E/esporta'
  m.fs.reali.set('/mnt/E/esporta', DEST)
  conclusa(await esegui(m))
  // Con un confronto sensibile la stessa differenza è un rifiuto.
  const n = mondo({ insensibile: false })
  n.scelta.valore = '/mnt/E/esporta'
  n.fs.reali.set('/mnt/E/esporta', DEST)
  interrotta(await esegui(n), 'destinazione-non-valida', 'nessuna')
  intatta(n)
})

caso('destinazione dentro una radice autorizzata (percorsi reali): rifiuto', ['senzaRealpath'], async () => {
  const m = mondo()
  const C = new VolumeFinto('C', 23)
  m.fs.cartella(C, 'Out')
  m.fs.monta('/Volumes/CD', C)
  m.scelta.valore = '/Volumes/CD/Out'
  interrotta(await esegui(m), 'destinazione-non-valida', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
})

caso('destinazione sopra una radice autorizzata: rifiuto', ['senzaRealpath'], async () => {
  const m = mondo()
  const C = new VolumeFinto('C', 23)
  m.fs.cartella(C, 'CD')
  m.fs.monta('/Volumes', C)
  m.scelta.valore = '/Volumes'
  interrotta(await esegui(m), 'destinazione-non-valida', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
})

caso('radice che è un collegamento verso la destinazione (realpath della radice): rifiuto', ['senzaRealpath'], async () => {
  const m = mondo()
  m.sorg.reali.set(RADICE, '/mnt/E')
  interrotta(await esegui(m), 'destinazione-non-valida', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
  intatta(m)
})

caso('residui di esportazioni interrotte: solo segnalati, mai toccati, e restano dopo la conclusione', [], async () => {
  const m = mondo()
  const vecchia = '.lastra-11111111-2222-4333-8444-555555555555.parziale'
  m.fs.cartella(m.A, `Esporta/${vecchia}`)
  m.fs.file(m.A, `Esporta/${vecchia}/DICOM`, 'parziale')
  // Un file con la stessa forma non è un residuo (solo cartelle), e una cartella di altra forma neppure.
  m.fs.file(m.A, 'Esporta/.lastra-11111111-2222-4333-8444-666666666666.parziale', 'x')
  m.fs.cartella(m.A, 'Esporta/.lastra-altro')
  m.inizialeA = m.fs.albero(m.A)
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.residui, 1)
  assert.ok(m.diag.includes('ESPORTAZIONE residui segnalati: 1'), m.diag.join(' | '))
  assert.ok(m.eventi.some((x) => x.residui === 1))
  const resto = m.inizialeA.filter((r) => r !== 'Esporta/' && r !== 'Esporta/SENTINELLA (12)')
  assert.deepEqual(m.fs.albero(m.A), alberoAtteso(m, NOME, resto))
})

for (const [nome, prepara] of [
  ['cartella con lo stesso nome', (m: Mondo) => m.fs.cartella(m.A, `Esporta/${NOME}`)],
  ['cartella con lo stesso nome in altre maiuscole', (m: Mondo) => m.fs.cartella(m.A, `Esporta/${NOME.toLowerCase()}`)],
  ['un file con lo stesso nome', (m: Mondo) => m.fs.file(m.A, `Esporta/${NOME}`, 'file')]
] as const) {
  caso(`collisione: ${nome}: studio già esportato prima di scrivere, niente creato`, [], async () => {
    const m = mondo()
    prepara(m)
    m.inizialeA = m.fs.albero(m.A)
    interrotta(await esegui(m), 'studio-gia-esportato', 'nessuna')
    intatta(m)
    assert.deepEqual(m.fs.creazioni, [])
  })
}

caso('collisione nata durante la copia: ricontrollata alla pubblicazione, pulizia riuscita, la voce altrui resta', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith('IM000002'), () => m.fs.cartella(m.A, `Esporta/${NOME}`))
  interrotta(await esegui(m), 'studio-gia-esportato', 'riuscita')
  assert.deepEqual(m.fs.albero(m.A), [...m.inizialeA, `Esporta/${NOME}/`].sort())
  senzaRename(m)
})

caso('collisione nata dopo il ricontrollo, dentro il rename: EEXIST è studio già esportato, pulizia riuscita', [], async () => {
  const m = mondo()
  alla(m, (op) => op === 'rename', () => m.fs.cartella(m.A, `Esporta/${NOME}`))
  interrotta(await esegui(m), 'studio-gia-esportato', 'riuscita')
  assert.deepEqual(m.fs.albero(m.A), [...m.inizialeA, `Esporta/${NOME}/`].sort())
})

// ---------------------------------------------------------------------------------------------
// La validazione della richiesta: ogni voce si ricontrolla nel main

function rifiutata(e: EsitoValidazione, motivo: string): void {
  assert.equal(e.esito, 'rifiutata', `attesa rifiutata (${motivo}), trovato ${JSON.stringify(e)}`)
  assert.equal((e as { motivo: string }).motivo, motivo)
}

caso('validazione: la richiesta buona passa e porta i conteggi di immagini e referti', [], async () => {
  const m = mondo({ specs: specBase(true) })
  const e = valida(m)
  assert.equal(e.esito, 'ok')
  const r = (e as Extract<EsitoValidazione, { esito: 'ok' }>).richiesta
  assert.equal(r.studio, STUDIO)
  assert.equal(r.immagini, 4)
  assert.equal(r.referti, 1)
  assert.equal(r.voci.length, 5)
})

caso('validazione: forma, vuota, troppe, coppia ripetuta, SOP ripetuto', [], async () => {
  const m = mondo()
  rifiutata(valida(m, 'testo'), 'forma')
  rifiutata(valida(m, null), 'forma')
  rifiutata(valida(m, { studio: 5, voci: m.voci }), 'forma')
  rifiutata(valida(m, { studio: '', voci: m.voci }), 'forma')
  rifiutata(valida(m, { studio: STUDIO, voci: 'no' }), 'forma')
  rifiutata(valida(m, { studio: STUDIO, voci: [] }), 'vuota')
  rifiutata(
    validaRichiestaEsportazione({ registro: m.reg, radici: m.radici, path: posix }, { studio: STUDIO, voci: m.voci }, 2),
    'troppe'
  )
  rifiutata(valida(m, { studio: STUDIO, voci: [m.voci[0], m.voci[0]] }), 'coppia-ripetuta')
  const doppio = mondo({
    prima: (s) => {
      s.push({ ...immagine('SE9/COPIA', 3, S2, 2) })
    }
  })
  rifiutata(valida(doppio), 'sop-ripetuto')
})

caso('validazione: chiave sconosciuta, fuori radice, radice revocata, studio chiuso, non censito', [], async () => {
  const m = mondo()
  rifiutata(valida(m, { studio: STUDIO, voci: [{ chiave: 'scan-ffffffff-ffff-4fff-8fff-ffffffffffff', percorso: m.voci[0].percorso }] }), 'chiave-sconosciuta')
  rifiutata(valida(m, { studio: STUDIO, voci: [{ chiave: K, percorso: '/altro/disco/I1' }] }), 'fuori-radice')
  rifiutata(valida(m, { studio: STUDIO, voci: [{ chiave: K, percorso: `${RADICE}/DICOM/P1/ST1/NONCENSITO` }] }), 'non-censito')
  rifiutata(valida(m, { studio: ALTRO_STUDIO, voci: m.voci }), 'studio-diverso')
  const chiuso = mondo()
  chiuso.reg.chiudiStudio(STUDIO, [], [K])
  rifiutata(valida(chiuso), 'studio-chiuso')
  const revocato = mondo()
  revocato.radici.delete(RADICE)
  rifiutata(valida(revocato), 'radice-revocata')
})

caso('validazione: uno studio la cui serie è attribuita anche a un altro studio è ambiguo', [], async () => {
  const m = mondo({
    prima: (s) => {
      s.push({
        rel: 'SE1/X9',
        tipo: 'immagine',
        buf: costruisci({ sop: SOP(49), studio: ALTRO_STUDIO, serie: S1, paziente: 'PAZ2' }),
        record: { sop: SOP(49), studio: ALTRO_STUDIO, paziente: 'PAZ2', serie: S1, nSerie: 1 },
        selezionato: false
      })
    }
  })
  rifiutata(valida(m), 'studio-ambiguo')
})

caso('validazione: un voce non conta più dopo la revoca fra validazione e avvio (il motore lo vede alla lettura)', [], async () => {
  const m = mondo()
  const op = avvia(m)
  m.radici.delete(RADICE)
  const e = await op.fine
  controlliGenerali(m, op, e)
  assert.ok(e.esito === 'interrotta' || e.esito === 'annullata')
  intatta(m)
})

// ---------------------------------------------------------------------------------------------
// Il file di riferimento e l'identità

caso('riferimento: il primo candidato è illeggibile, si passa al successivo; quel file è poi un illeggibile', [], async () => {
  const m = mondo()
  m.sorg.file.delete(percorsoSorgente('SE1/I1'))
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.illeggibili, 1)
  assert.equal(e.riepilogo.copiati, 3)
  assert.deepEqual(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 3)
  verificaPubblicata(m)
})

caso('riferimento: nessun candidato leggibile: studio illeggibile, niente creato', [], async () => {
  const m = mondo()
  for (const s of m.specs) m.sorg.file.delete(percorsoSorgente(s.rel))
  interrotta(await esegui(m), 'studio-illeggibile', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
  intatta(m)
})

caso('nessun file da scrivere (il riferimento si legge, nessuna copia riesce): fallisce e non lascia la cartella', [], async () => {
  const m = mondo()
  m.sorg.aperturaCodice = (_p, n) => (n === 1 ? undefined : 'EIO')
  const e = interrotta(await esegui(m), 'studio-illeggibile', 'riuscita')
  assert.equal(e.riepilogo.illeggibili, 4)
  intatta(m)
})

caso('conflitto d\'identità: un file di un altro paziente ferma tutto, pulizia riuscita', ['senzaIdentita'], async () => {
  const m = mondo({
    prima: (s) => {
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, paziente: 'PAZ9' })
      s[2].record.paziente = 'PAZ9'
    }
  })
  interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
  intatta(m)
})

for (const [nome, ordine] of [
  ['i due PatientID diversi dopo il riferimento senza ID (prima A poi B)', ['PAZ1', 'PAZ2']],
  ['i due PatientID diversi dopo il riferimento senza ID (prima B poi A)', ['PAZ2', 'PAZ1']]
] as const) {
  caso(`primo PatientID: ${nome}`, [], async () => {
    const m = mondo({
      prima: (s) => {
        // Il riferimento (SOP più bassa) non ha PatientID ma ha il nome.
        s[0].buf = costruisci({ sop: SOP(1), serie: S1, paziente: null })
        s[0].record.paziente = undefined
        s[1].buf = costruisci({ sop: SOP(2), serie: S1, paziente: ordine[0] })
        s[1].record.paziente = ordine[0]
        s[2].buf = costruisci({ sop: SOP(3), serie: S2, paziente: ordine[1] })
        s[2].record.paziente = ordine[1]
      }
    })
    interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
    intatta(m)
  })
}

caso('primo PatientID: riferimento senza PatientID e file con lo stesso ID e lo stesso nome: conclude', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, paziente: null })
      s[0].record.paziente = undefined
    }
  })
  conclusa(await esegui(m))
})

caso('senza PatientID ma con un nome diverso da quello del riferimento: conflitto d\'identità', ['senzaIdentita'], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, paziente: null, nome: 'BIANCHI^LUCA' })
      s[1].record.paziente = undefined
    }
  })
  interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
  intatta(m)
})

caso('studio anonimo (né PatientID né nome in nessun file): identità non verificabile, niente creato', ['senzaAnonimo'], async () => {
  const m = mondo({
    prima: (s) => {
      for (const sp of s) {
        sp.buf = costruisci({ sop: sp.record.sop, serie: sp.record.serie, paziente: null, nome: null })
        sp.record.paziente = undefined
      }
    }
  })
  interrotta(await esegui(m), 'identita-non-verificabile', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
  intatta(m)
})

caso('studio anonimo solo nel riferimento (gli altri file hanno il PatientID): non verificabile', ['senzaAnonimo'], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, paziente: null, nome: null })
      s[0].record.paziente = undefined
    }
  })
  interrotta(await esegui(m), 'identita-non-verificabile', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
})

caso('censito diverso dal letto (stesso studio): conflitto d\'identità', ['senzaCensito'], async () => {
  const m = mondo({
    prima: (s) => {
      s[2].record.paziente = 'PAZ7'
    }
  })
  interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
  intatta(m)
})

for (const [nome, record, rossi] of [
  ['PAZ1 poi PAZ2', ['PAZ1', 'PAZ2'], ['senzaCensito']],
  ['PAZ2 poi PAZ1', ['PAZ2', 'PAZ1'], ['senzaCensito', 'senzaAccumulo']]
] as const) {
  caso(`record del DICOMDIR doppio per lo stesso file (${nome}): due valori vincolanti diversi, conflitto`, [...rossi], async () => {
    const m = mondo({
      prima: (s) => {
        s[2].record.paziente = record[0]
        s[2].record.fromHeader = false
        s[2].altriRecord = [{ ...s[2].record, paziente: record[1], fromHeader: false }]
      }
    })
    interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
    intatta(m)
  })
}

caso('SOP del file diverso dall\'atteso del registro, stesso studio: contenuto cambiato', ['senzaSop'], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(22), serie: S1 })
    }
  })
  interrotta(await esegui(m), 'contenuto-cambiato', 'riuscita')
  intatta(m)
})

// ---------------------------------------------------------------------------------------------
// Illeggibili e non rappresentabili

caso('un file illeggibile (assente dal supporto) si salta e si conta; il DICOMDIR cita i restanti', [], async () => {
  const m = mondo()
  m.sorg.file.delete(percorsoSorgente('SE2/I4'))
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.illeggibili, 1)
  assert.equal(e.riepilogo.copiati, 3)
  verificaPubblicata(m)
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 3)
})

caso('lettura corta (il file è più piccolo del dichiarato): illeggibile, conteggiato', [], async () => {
  const m = mondo()
  const p = percorsoSorgente('SE2/I3')
  m.sorg.dichiarata.set(p, (m.sorg.file.get(p) as { dati: Buffer }).dati.length + 100)
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.illeggibili, 1)
  assert.equal(e.riepilogo.copiati, 3)
  // Il parziale del file corto è stato tolto: nessun file senza record.
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 3)
  verificaPubblicata(m)
})

caso('un file senza SeriesInstanceUID non si rappresenta nel DICOMDIR: contato a parte, gli altri si scrivono', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[3].buf = costruisci({ sop: SOP(4), serie: null })
      s[3].record.serie = undefined
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.nonRappresentabili, 1)
  assert.equal(e.riepilogo.copiati, 3)
  verificaPubblicata(m)
})

// ---------------------------------------------------------------------------------------------
// Annullamenti dall'esterno: ogni confine, poi l'intera destinazione ispezionata

const IM = (serie: number, n: number): string => `SE${String(serie).padStart(6, '0')}/IM${String(n).padStart(6, '0')}`

caso('«Annulla» durante una scrittura: annullata, pulizia riuscita, resta la sola sentinella', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => { m.fermo.motivo = 'annullata' })
  const e = interrotta(await esegui(m), 'annullata', 'riuscita')
  assert.equal(e.vociRimaste, 0)
  intatta(m)
  senzaRename(m)
})

caso('«Annulla» durante il sync del primo file', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.sync' && p.endsWith(IM(1, 1)), () => { m.fermo.motivo = 'annullata' })
  interrotta(await esegui(m), 'annullata', 'riuscita')
  intatta(m)
})

caso('«Annulla» durante la lettura del file di riferimento: nessuna provvisoria, pulizia nessuna', [], async () => {
  const m = mondo()
  m.sorg.dopoLettura = () => { m.fermo.motivo = 'annullata' }
  interrotta(await esegui(m), 'annullata', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
  intatta(m)
})

caso('«Annulla» fra il dialogo e il realpath: annullata, niente creato', [], async () => {
  const m = mondo()
  alla(m, (op) => op === 'realpath', () => { m.fermo.motivo = 'annullata' })
  interrotta(await esegui(m), 'annullata', 'nessuna')
  assert.deepEqual(m.fs.creazioni, [])
})

caso('«Chiudi» a metà copia: motivo chiudi, pulizia riuscita', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(2, 1)), () => { m.fermo.motivo = 'chiudi' })
  interrotta(await esegui(m), 'chiudi', 'riuscita')
  intatta(m)
})

caso('sessione persa (pagina principale) a metà copia: motivo sessione-persa', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => { m.fermo.motivo = 'sessione-persa' })
  interrotta(await esegui(m), 'sessione-persa', 'riuscita')
  intatta(m)
})

caso('radice revocata mentre si copia: il lettore lo vede al file successivo', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => { m.radici.delete(RADICE) })
  interrotta(await esegui(m), 'radice-revocata', 'riuscita')
  intatta(m)
})

caso('studio chiuso mentre si copia: studio chiuso, pulizia riuscita', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => { m.reg.chiudiStudio(STUDIO, [], [K]) })
  interrotta(await esegui(m), 'studio-chiuso', 'riuscita')
  intatta(m)
})

caso('chiusura di un altro studio: l\'esportazione continua e conclude', [], async () => {
  const m = mondo({ altro: true })
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => { m.reg.chiudiStudio(ALTRO_STUDIO, [], [K]) })
  conclusa(await esegui(m))
})

caso('studio chiuso dopo l\'ultimo file, durante i ricontrolli: lo prende il blocco sincrono, nessun rename', [], async () => {
  const m = mondo()
  // Le `elenca` della destinazione: residui, collisione in preparazione, collisione in pubblicazione.
  alla(m, (op, p) => op === 'elenca' && p === DEST, () => { m.reg.chiudiStudio(STUDIO, [], [K]) }, 3)
  interrotta(await esegui(m), 'studio-chiuso', 'riuscita')
  senzaRename(m)
  intatta(m)
})

caso('«Annulla» durante i ricontrolli di pubblicazione (realpath): annullata, nessun rename', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'realpath' && p === DEST, () => { m.fermo.motivo = 'annullata' }, 2)
  interrotta(await esegui(m), 'annullata', 'riuscita')
  senzaRename(m)
  intatta(m)
})

caso('«Annulla» mentre il rename è in corso: dopo il punto di conclusione si attende l\'esito, conclusa', [], async () => {
  const m = mondo()
  let faseAlRename: string | undefined
  alla(m, (op) => op === 'rename', async () => {
    faseAlRename = m.op?.fase()
    m.fermo.motivo = 'annullata'
    await new Promise((r) => setTimeout(r, 5))
  })
  const e = conclusa(await esegui(m))
  assert.equal(faseAlRename, 'in-pubblicazione')
  assert.deepEqual(m.fs.albero(m.A), alberoAtteso(m))
  assert.equal(e.nomeCartella, NOME)
})

caso('rename che fallisce con «Annulla» in corso: errore di scrittura, pulizia riuscita (la provvisoria si toglie)', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op) => op === 'rename', () => { m.fermo.motivo = 'annullata' })
  m.fs.errore = (op) => (op === 'rename' ? 'EIO' : undefined)
  const e = interrotta(await esegui(m), 'errore-scrittura', 'riuscita')
  assert.equal(e.codice, 'EIO')
  intatta(m)
})

caso('il punto di conclusione: lo stato è «in pubblicazione» quando parte il rename e non prima', [], async () => {
  const m = mondo()
  const fasi: string[] = []
  const pre = m.fs.gancio
  m.fs.gancio = async (op, p, fase) => {
    await pre?.(op, p, fase)
    if (fase === 'prima') fasi.push(`${op}:${m.op?.fase()}`)
  }
  conclusa(await esegui(m))
  assert.equal(fasi.find((x) => x.startsWith('rename:')), 'rename:in-pubblicazione')
  assert.ok(fasi.filter((x) => x.startsWith('mkdir:') || x.startsWith('apri-wx:')).every((x) => x.endsWith(':in-corso')))
  assert.ok(m.eventi.some((e) => e.fase === 'in-pubblicazione'))
  assert.equal(m.eventi.filter((e) => e.fase === 'in-pubblicazione').length, 1)
})

// ---------------------------------------------------------------------------------------------
// Il disco della sorgente

caso('disco cambiato fra un file e l\'altro: interruzione, pulizia riuscita', ['senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.close' && p.endsWith(IM(1, 2)), () => { (m.sorg.file.get(percorsoSorgente('SE2/I3')) as { dev: number }).dev = 99 })
  interrotta(await esegui(m), 'disco-cambiato', 'riuscita')
  intatta(m)
})

caso('lettura che fallisce con il volume della radice cambiato: disco cambiato, non un illeggibile', ['senzaMotivo', 'senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.close' && p.endsWith(IM(1, 2)), () => {
    m.sorg.erroreLettura = () => 'EIO'
    m.sorg.radici.set(RADICE, 99)
  })
  interrotta(await esegui(m), 'disco-cambiato', 'riuscita')
  intatta(m)
})

caso('supporto perso (errore di lettura e radice che non risponde più): supporto perso, non un illeggibile', ['senzaMotivo', 'senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.close' && p.endsWith(IM(1, 2)), () => {
    m.sorg.erroreLettura = () => 'EIO'
    m.sorg.radici.delete(RADICE)
  })
  interrotta(await esegui(m), 'supporto-perso', 'riuscita')
  intatta(m)
})

// ---------------------------------------------------------------------------------------------
// Il protocollo di scrittura su due volumi

caso('EEXIST sulla provvisoria: voce inattesa, la voce altrui non si tocca, pulizia nessuna', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'mkdir' && p.endsWith(PROVV_1), () => { m.fs.cartella(m.A, `Esporta/${PROVV_1}`) })
  const e = interrotta(await esegui(m), 'voce-inattesa', 'nessuna')
  assert.equal(e.codice, 'EEXIST')
  assert.deepEqual(m.fs.albero(m.A), [...m.inizialeA, `Esporta/${PROVV_1}/`].sort())
})

caso('EEXIST dentro la provvisoria: voce inattesa, mai una rimozione ricorsiva, pulizia non riuscita dichiarata', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'apri-wx' && p.endsWith(IM(1, 1)), () => { m.fs.file(m.A, `Esporta/${PROVV_1}/DICOM/${IM(1, 1)}`, 'altrui') })
  const e = interrotta(await esegui(m), 'voce-inattesa', 'non-riuscita')
  assert.equal(e.vociRimaste, 3)
  assert.ok(m.diag.includes('ESPORTAZIONE pulizia non riuscita: 3 voci'), m.diag.join(' | '))
  assert.deepEqual(m.fs.albero(m.A), [
    ...m.inizialeA,
    `Esporta/${PROVV_1}/`,
    `Esporta/${PROVV_1}/DICOM/`,
    `Esporta/${PROVV_1}/DICOM/SE000001/`,
    `Esporta/${PROVV_1}/DICOM/${IM(1, 1)} (6)`
  ].sort())
  assert.equal(m.fs.log.filter((l) => l.startsWith('unlink ')).length, 0, 'il file altrui non si tocca')
})

for (const [nome, op, fine, pulizia] of [
  ['mkdir della provvisoria', 'mkdir', PROVV_1, 'nessuna'],
  ['mkdir della prima cartella di serie', 'mkdir', 'SE000001', 'riuscita'],
  ['apertura del primo file', 'apri-wx', IM(1, 1), 'riuscita'],
  ['scrittura del secondo file', 'fh.write', IM(1, 2), 'riuscita'],
  ['sync del primo file', 'fh.sync', IM(1, 1), 'riuscita'],
  ['scrittura del DICOMDIR', 'fh.write', 'DICOMDIR', 'riuscita']
] as const) {
  caso(`ENOSPC su ${nome}: spazio esaurito col solo code, ${pulizia === 'nessuna' ? 'nessuna pulizia' : 'pulizia riuscita'}`, pulizia === 'nessuna' ? [] : ['senzaPulizia'], async () => {
    const m = mondo()
    m.fs.errore = (o, p) => (o === op && p.endsWith(fine) ? 'ENOSPC' : undefined)
    const e = interrotta(await esegui(m), 'spazio-esaurito', pulizia === 'nessuna' ? 'nessuna' : 'riuscita')
    assert.equal(e.codice, 'ENOSPC')
    assert.ok(m.diag.includes('ESPORTAZIONE interrotta: spazio-esaurito (ENOSPC)'), m.diag.join(' | '))
    intatta(m)
  })
}

caso('chiavetta scambiata prima della provvisoria: ricontrollo del volume, niente creato sul volume sbagliato', ['senzaVolumeDestinazione'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'stat' && p === DEST, () => scambia(m), 2)
  interrotta(await esegui(m), 'destinazione-cambiata', 'nessuna')
  nulla_su_B(m)
  intatta(m)
  assert.ok(!m.diag.some((r) => r.includes('pulizia non riuscita')), 'nessun avviso di una provvisoria da cancellare')
})

caso('chiavetta scambiata fra un file e l\'altro (B con lo stesso scheletro): niente sul volume sbagliato, nessuna rimozione, pulizia non riuscita', ['senzaVolumeDestinazione'], async () => {
  const m = mondo()
  clonaScheletroSuB(m)
  alla(m, (op, p) => op === 'fh.close' && p.endsWith(IM(1, 2)), () => scambia(m), 1, 'dopo')
  const e = interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  assert.equal(e.vociRimaste, 5)
  nulla_su_B(m)
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB)
  assert.equal(m.fs.log.filter((l) => l.startsWith('unlink ') || l.startsWith('rmdir ')).length, 0, 'nessuna rimozione sul volume sbagliato')
  assert.ok(m.diag.includes('ESPORTAZIONE pulizia non riuscita: 5 voci'))
})

caso('scambio fra lo stat e il mkdir della provvisoria: nata sull\'altro supporto, tolta subito, elenco vuoto', ['senzaVolumeDopoCreazione'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'mkdir' && p.endsWith(PROVV_1), () => scambia(m))
  interrotta(await esegui(m), 'destinazione-cambiata', 'nessuna')
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB, 'la voce nata altrove è stata tolta')
  assert.ok(m.fs.log.includes(`rmdir ${DEST}/${PROVV_1}`))
  assert.deepEqual(m.fs.albero(m.A), m.inizialeA)
})

caso('scambio fra lo stat e l\'apertura di un file (B con lo stesso scheletro): il file nato altrove si chiude e si toglie', ['senzaVolumeDopoCreazione'], async () => {
  const m = mondo()
  clonaScheletroSuB(m)
  alla(m, (op, p) => op === 'apri-wx' && p.endsWith(IM(1, 1)), () => scambia(m))
  interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB, 'nessun file sul volume sbagliato')
  assert.ok(m.fs.log.some((l) => l.startsWith('unlink ') && l.endsWith(IM(1, 1))))
})

caso('scambio fra lo stat e l\'apertura di un file, B senza scheletro: ENOENT, destinazione cambiata, la voce non è in elenco', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'apri-wx' && p.endsWith(IM(1, 1)), () => scambia(m))
  const e = interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  assert.equal(e.vociRimaste, 3)
  nulla_su_B(m)
})

caso('rmdir sul volume sbagliato che fallisce: la voce resta in elenco, pulizia non riuscita dichiarata', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'mkdir' && p.endsWith(PROVV_1), () => scambia(m))
  m.fs.errore = (op) => (op === 'rmdir' ? 'EBUSY' : undefined)
  const e = interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  assert.equal(e.vociRimaste, 1)
  assert.ok(m.diag.includes('ESPORTAZIONE pulizia non riuscita: 1 voci'), m.diag.join(' | '))
  assert.deepEqual(m.fs.albero(m.B), [...m.inizialeB, `Esporta/${PROVV_1}/`].sort())
})

caso('mkdir riuscito e poi il supporto sparisce: stat ENOENT è destinazione cambiata, la voce resta non verificata', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'mkdir' && p.endsWith(PROVV_1), () => m.fs.smonta('/mnt/E'), 1, 'dopo')
  const e = interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  assert.equal(e.vociRimaste, 1)
  assert.equal(e.codice, 'ENOENT')
  assert.ok(m.diag.includes('ESPORTAZIONE pulizia non riuscita: 1 voci'), m.diag.join(' | '))
})

caso('collegamento già presente sul supporto rimontato verso la lettera dove è tornato il primo: volume uguale, percorso reale diverso', ['senzaRealpathProvvisoria'], async () => {
  const m = mondo()
  m.B.nodi.delete('Esporta/SENTINELLA_B')
  m.fs.junction(m.B, 'Esporta', '/mnt/F/Esporta')
  m.inizialeB = m.fs.albero(m.B)
  alla(m, (op, p) => op === 'stat' && p === DEST, () => {
    m.fs.smonta('/mnt/E')
    m.fs.monta('/mnt/E', m.B)
    m.fs.monta('/mnt/F', m.A)
  }, 2)
  interrotta(await esegui(m), 'destinazione-cambiata', 'nessuna')
  assert.deepEqual(m.fs.albero(m.A), m.inizialeA, 'la provvisoria nata dietro il collegamento è stata tolta sul percorso reale')
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB)
  assert.equal(m.fs.log.filter((l) => l.startsWith('fh.write')).length, 0, 'nessun byte scritto')
})

caso('fh.stat() che fallisce dopo un open wx riuscito: handle chiuso, voce in elenco non verificata, destinazione cambiata', [], async () => {
  const m = mondo()
  m.fs.errore = (op, p) => (op === 'fh.stat' && p.endsWith(IM(1, 1)) ? 'EIO' : undefined)
  interrotta(await esegui(m), 'destinazione-cambiata', 'riuscita')
  intatta(m)
})

caso('destinazione che risolve altrove alla pubblicazione (collegamento sostituito): niente rename, pulizia non riuscita', ['senzaRealpath'], async () => {
  const m = mondo()
  m.fs.cartella(m.A, 'Altro')
  m.fs.cartella(m.A, `Altro/${PROVV_1}`)
  const prima = m.fs.albero(m.A)
  alla(m, (op, p) => op === 'realpath' && p === DEST, () => {
    m.A.nodi.set('Esporta', { tipo: 'junction', bersaglio: '/mnt/E/Altro' })
  }, 2)
  interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  senzaRename(m)
  assert.ok(prima.includes(`Altro/${PROVV_1}/`))
  assert.deepEqual(m.fs.albero(m.A).filter((r) => r.startsWith('Altro')), [`Altro/`, `Altro/${PROVV_1}/`].sort())
})

caso('volume cambiato fra la verifica e la pubblicazione (B con la sola provvisoria): il ricontrollo ferma prima del rename', ['senzaVolumeDestinazione'], async () => {
  const m = mondo()
  m.fs.cartella(m.B, `Esporta/${PROVV_1}`)
  m.inizialeB = m.fs.albero(m.B)
  // L'ultima cosa che la verifica fa è chiudere la lettura del DICOMDIR: la seconda chiusura di quel file.
  alla(m, (op, p) => op === 'fh.close' && p.endsWith('DICOMDIR'), () => scambia(m), 2, 'dopo')
  interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  senzaRename(m)
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB)
})

caso('chiavetta scambiata dopo il ricontrollo di pubblicazione (B senza la provvisoria): il rename fallisce ENOENT, pulizia non riuscita', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'realpath' && p === DEST, () => scambia(m), 2)
  const e = interrotta(await esegui(m), 'destinazione-cambiata', 'non-riuscita')
  assert.equal(e.codice, 'ENOENT')
  assert.deepEqual(m.fs.albero(m.B), m.inizialeB)
})

// ---------------------------------------------------------------------------------------------
// La verifica a fine scrittura (la «verifica D11» dei nomi dei casi)

/** Sostituisce, nella scrittura del DICOMDIR, ciò che `f` decide. */
function alteraDicomdir(m: Mondo, f: (b: Buffer) => Buffer): void {
  m.fs.altera = (reale, dati) => (reale.endsWith('/DICOMDIR') ? f(dati) : dati)
}

caso('File ID scambiati nel DICOMDIR: la verifica sul disco lo vede, pulizia riuscita, nessun rename', ['senzaVerificatore', 'senzaPulizia'], async () => {
  const m = mondo()
  alteraDicomdir(m, (b) => {
    const x = Buffer.from(b)
    const a = x.indexOf(Buffer.from('IM000001'))
    const c = x.indexOf(Buffer.from('IM000002'))
    assert.ok(a > 0 && c > 0)
    Buffer.from('IM000002').copy(x, a)
    Buffer.from('IM000001').copy(x, c)
    return x
  })
  const e = interrotta(await esegui(m), 'verifica-fallita', 'riuscita')
  assert.ok(e.codice !== undefined && /^[A-Z_]+$/.test(e.codice), String(e.codice))
  senzaRename(m)
  intatta(m)
})

caso('(0004,1202) che punta a un record STUDY: gerarchia sbagliata, verifica fallita', ['senzaVerificatore'], async () => {
  const m = mondo()
  alteraDicomdir(m, (b) => {
    const x = Buffer.from(b)
    const st = leggiStrutturaDicomdir(x).struttura
    assert.ok(st)
    const ultimo = st.principale.get(0x00041202)
    const studio = st.records.find((r) => r.tipo === 'STUDY')
    assert.ok(ultimo && studio)
    x.writeUInt32LE(studio.offset, ultimo.pos)
    return x
  })
  const e = interrotta(await esegui(m), 'verifica-fallita', 'riuscita')
  assert.ok(e.codice)
  senzaRename(m)
})

caso('troncamento silenzioso di un file (la scrittura riferisce tutti i byte): dimensione diversa, verifica fallita', ['senzaLunghezza'], async () => {
  const m = mondo()
  m.fs.altera = (reale, dati) => (reale.endsWith(IM(2, 1)) ? dati.subarray(0, dati.length - 10) : dati)
  const e = interrotta(await esegui(m), 'verifica-fallita', 'riuscita')
  assert.equal(e.codice, 'DIMENSIONE_DIVERSA')
  senzaRename(m)
  intatta(m)
})

caso('header alterato nel file scritto (SOP diverso, stessa lunghezza): header diverso, verifica fallita', [], async () => {
  const m = mondo()
  m.fs.altera = (reale, dati) => {
    if (!reale.endsWith(IM(1, 2))) return dati
    const x = Buffer.from(dati)
    // Tutte le occorrenze: meta e dataset.
    let da = 0
    let n = 0
    for (let i = x.indexOf(Buffer.from(SOP(2)), da); i >= 0; i = x.indexOf(Buffer.from(SOP(2)), da)) {
      x[i + SOP(2).length - 1] = '9'.charCodeAt(0)
      da = i + 1
      n++
    }
    assert.ok(n >= 1)
    return x
  }
  const e = interrotta(await esegui(m), 'verifica-fallita', 'riuscita')
  assert.equal(e.codice, 'HEADER_DIVERSO')
  intatta(m)
})

caso('un file estraneo nella provvisoria: l\'elenco reale non coincide, verifica fallita, il file altrui resta', ['senzaElencoProvvisoria'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.close' && p.endsWith('DICOMDIR'), () => { m.fs.file(m.A, `Esporta/${PROVV_1}/ESTRANEO`, 'x') }, 1, 'dopo')
  const e = interrotta(await esegui(m), 'verifica-fallita', 'non-riuscita')
  assert.equal(e.codice, 'ELENCO_DIVERSO')
  assert.equal(e.vociRimaste, 1)
  senzaRename(m)
})

const SOGLIE_PEZZI = { prefisso: 600, pezzo: 100, buffer: 10 }

caso('un file che si guasta a metà copia: il parziale già scritto si toglie, il file è un illeggibile, il DICOMDIR non lo cita', [], async () => {
  const m = mondo()
  const p = percorsoSorgente('SE2/I3')
  m.sorg.dichiarata.set(p, (m.sorg.file.get(p) as { dati: Buffer }).dati.length + 100)
  const e = conclusa(await esegui(m, { soglie: SOGLIE_PEZZI }))
  assert.equal(e.riepilogo.illeggibili, 1)
  assert.ok(m.fs.log.some((l) => l.startsWith('unlink ') && l.endsWith(IM(2, 1))), 'il parziale c\'era ed è stato tolto')
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 3)
  verificaPubblicata(m)
})

caso('la rimozione del parziale di un file illeggibile fallisce: interruzione, non si prosegue con un file senza record', [], async () => {
  const m = mondo()
  const p = percorsoSorgente('SE2/I3')
  m.sorg.dichiarata.set(p, (m.sorg.file.get(p) as { dati: Buffer }).dati.length + 100)
  m.fs.errore = (op, q) => (op === 'unlink' && q.endsWith(IM(2, 1)) ? 'EIO' : undefined)
  const e = interrotta(await esegui(m, { soglie: SOGLIE_PEZZI }), 'errore-scrittura', 'non-riuscita')
  assert.ok(e.vociRimaste >= 1)
  senzaRename(m)
})

// ---------------------------------------------------------------------------------------------
// Precedenza, registro, eventi

caso('precedenza: finché ci sono richieste in volo non si apre un file della sorgente; poi parte, con l\'attesa nel riepilogo', ['senzaPrecedenza'], async () => {
  const m = mondo()
  m.segnali.richieste = 1
  let apertureAlRilascio: number | undefined
  let attese = 0
  m.sulleAttese = () => {
    if (++attese === 5) {
      apertureAlRilascio = m.sorg.aperture
      m.segnali.richieste = 0
    }
  }
  const e = conclusa(await esegui(m))
  assert.equal(apertureAlRilascio, 0, 'nessuna lettura prima del rilascio')
  assert.ok(e.riepilogo.attesePrecedenza > 0)
  assert.ok(m.eventi.some((x) => x.inAttesa), 'la barra dice «in attesa»')
  assert.equal(m.eventi[m.eventi.length - 1].inAttesa, false)
})

caso('registro (I7): le righe portano solo motivo e code, mai il testo di fs né il percorso', ['senzaPrivato'], async () => {
  const m = mondo()
  m.fs.errore = (op, p) => (op === 'fh.write' && p.endsWith(IM(1, 2)) ? 'ENOSPC' : undefined)
  const e = interrotta(await esegui(m), 'spazio-esaurito', 'riuscita')
  assert.equal(e.codice, 'ENOSPC')
  assert.deepEqual(m.diag, ['ESPORTAZIONE avviata: 4 file, 0 referti', 'ESPORTAZIONE interrotta: spazio-esaurito (ENOSPC)'])
})

caso('eventi: seq da 1 senza buchi, un solo terminale, mai un evento dopo il terminale (conclusa)', [], async () => {
  const m = mondo()
  conclusa(await esegui(m))
  const fasi = m.eventi.map((e) => e.fase)
  assert.deepEqual(fasi.slice(0, 2), ['riservata', 'in-corso'])
  assert.equal(fasi[fasi.length - 1], 'conclusa')
  const fatti = m.eventi.map((e) => e.fatti)
  assert.deepEqual(fatti, [...fatti].sort((a, b) => a - b), 'il progresso non torna indietro')
  assert.equal(m.eventi[m.eventi.length - 1].fatti, 4)
  assert.equal(m.eventi[m.eventi.length - 1].esito?.nomeCartella, NOME)
})

caso('eventi: un\'interruzione porta in-pulizia e poi il terminale con motivo e pulizia', [], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.write' && p.endsWith(IM(1, 2)), () => { m.fermo.motivo = 'annullata' })
  await esegui(m)
  const fasi = m.eventi.map((e) => e.fase)
  assert.ok(fasi.includes('in-pulizia'))
  assert.deepEqual(m.eventi[m.eventi.length - 1].esito, { tipo: 'annullata', motivo: 'annullata', codice: undefined, pulizia: 'riuscita' })
})

// ---------------------------------------------------------------------------------------------
// Sul disco vero: l'adattatore `ioDestinazioneFs`

caso('disco vero: esportazione di punta in bianco su una cartella temporanea, poi pydicom', [], async () => {
  const m = mondo({ specs: specBase(true) })
  const tmp = fs.realpathSync.native(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'lastra-e2b-dest-')))
  try {
    fs.writeFileSync(nodePath.join(tmp, 'SENTINELLA'), 'x')
    m.scelta.valore = tmp
    const e = conclusa(await esegui(m, { dest: ioDestinazioneFs, path: nodePath, insensibile: process.platform === 'darwin' || process.platform === 'win32' }))
    assert.equal(e.riepilogo.copiati, 5)
    const cartella = nodePath.join(tmp, e.nomeCartella)
    const r = python(cartella)
    assert.equal(r.codice, 0, `pydicom: ${r.uscita}`)
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['SENTINELLA', e.nomeCartella].sort())
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

caso('disco vero: un\'interruzione lascia la sola sentinella', [], async () => {
  const m = mondo()
  const tmp = fs.realpathSync.native(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'lastra-e2b-dest-')))
  try {
    fs.writeFileSync(nodePath.join(tmp, 'SENTINELLA'), 'x')
    m.scelta.valore = tmp
    m.sorg.dopoLettura = (() => {
      let n = 0
      return () => { if (++n === 3) m.fermo.motivo = 'annullata' }
    })()
    interrotta(await esegui(m, { dest: ioDestinazioneFs, path: nodePath, insensibile: process.platform === 'darwin' || process.platform === 'win32' }), 'annullata', 'riuscita')
    assert.deepEqual(fs.readdirSync(tmp), ['SENTINELLA'])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

caso('riferimento: il candidato che dichiara un altro StudyInstanceUID non è il riferimento di questo studio, e il suo file si ferma per identità', ['senzaIdentita'], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, studio: ALTRO_STUDIO })
    }
  })
  const e = await esegui(m)
  // Il file è censito in questo studio ma il suo header dice un altro: non è il riferimento (lo è il secondo), e non si copia.
  interrotta(e, 'conflitto-identita', 'riuscita')
  intatta(m)
})

caso('ISO 2022 IR 87 (nome con sequenze di escape): conclude, il nome della cartella è ripulito', [], async () => {
  const nome = Buffer.concat([
    Buffer.from('Yamada^Tarou=', 'latin1'),
    Buffer.from([0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42]),
    Buffer.from('^', 'latin1'),
    Buffer.from([0x1b, 0x24, 0x42, 0x42, 0x40, 0x4f, 0x3a, 0x1b, 0x28, 0x42])
  ])
  const m = mondo({
    prima: (s) => {
      for (const sp of s) sp.buf = costruisci({ sop: sp.record.sop, serie: sp.record.serie, charset: '\\ISO 2022 IR 87', nome })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
  assert.ok(!/[\u0000-\u001f/\\:]/.test(e.nomeCartella), e.nomeCartella)
  verificaPubblicata(m, e.nomeCartella)
})

caso('un SOP già scritto (due file senza SOP censito con lo stesso SOP nell\'header): il secondo è non rappresentabile, il DICOMDIR cita un record solo', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[3].buf = costruisci({ sop: SOP(3), serie: S2 })
      s[3].record.sop = undefined
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.nonRappresentabili, 1)
  assert.equal(e.riepilogo.copiati, 3)
  verificaPubblicata(m)
})

caso('una serie i cui file falliscono tutti a metà copia: i parziali e la cartella vuota si tolgono, il DICOMDIR cita la sola altra serie', [], async () => {
  const m = mondo()
  for (const rel of ['SE2/I3', 'SE2/I4']) {
    const p = percorsoSorgente(rel)
    m.sorg.dichiarata.set(p, (m.sorg.file.get(p) as { dati: Buffer }).dati.length + 100)
  }
  const e = conclusa(await esegui(m, { soglie: SOGLIE_PEZZI }))
  assert.equal(e.riepilogo.illeggibili, 2)
  assert.equal(e.riepilogo.copiati, 2)
  assert.deepEqual(m.fs.albero(m.A).filter((r) => r.includes('SE000002')), [])
  verificaPubblicata(m)
})

// ---------------------------------------------------------------------------------------------
// Cartelle vuote, valori incompleti, ordine dei candidati, altri studi

caso('un referto che si guasta a metà copia: il parziale e la cartella DOC vuota si tolgono', [], async () => {
  const m = mondo({ prima: (s) => { s.push(referto('REF/R1', 5, { pdf: Buffer.alloc(1100, 0x41) })) } })
  const sp = m.specs[4]
  const p = percorsoSorgente(sp.rel)
  m.sorg.dichiarata.set(p, sp.buf.length + 100)
  // Il prefisso copre tutto il referto (i valori sono completi) ma il disco ne dichiara di più: il guasto è in un pezzo.
  const e = conclusa(await esegui(m, { soglie: { prefisso: sp.buf.length, pezzo: 100, buffer: 10 } }))
  assert.equal(e.riepilogo.illeggibili, 1)
  assert.equal(e.riepilogo.copiati, 4)
  assert.ok(m.fs.log.some((l) => l.startsWith('unlink ') && l.endsWith('DOC00001')), 'il parziale c\'era ed è stato tolto')
  assert.deepEqual(m.fs.albero(m.A).filter((r) => r.includes('/DOC')), [])
  verificaPubblicata(m)
})

caso('valori del DICOMDIR oltre il taglio (referto grande, soglia piccola): non rappresentabile, contato a parte, mai un record monco', [], async () => {
  const grande = Buffer.alloc(3000, 0x41)
  const m = mondo({
    prima: (s) => {
      const r = referto('REF/R1', 5, { pdf: grande })
      s.push(r)
    }
  })
  const buf = (m.specs[4].buf)
  const mime = trovaTag(buf, 0x0042, 0x0012, false)
  assert.ok(mime > 0)
  const e = conclusa(await esegui(m, { soglie: { prefisso: mime - 200, pezzo: 100, buffer: 10 } }))
  assert.equal(e.riepilogo.nonRappresentabili, 1)
  assert.equal(e.riepilogo.copiati, 4)
  assert.deepEqual(m.fs.albero(m.A).filter((r) => r.includes('/DOC')), [])
  verificaPubblicata(m)
})

caso('riferimento fuori selezione che dichiara un altro StudyInstanceUID: si passa al candidato successivo e l\'esportazione conclude', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, studio: ALTRO_STUDIO })
      s[0].selezionato = false
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 3)
  verificaPubblicata(m, e.nomeCartella)
})

caso('ordine dei candidati: il riferimento è il file di SOP più basso, qualunque sia l\'ordine del censimento e della richiesta', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, nome: 'ALFA^UNO', descrizione: 'TC ENCEFALO' })
      s.reverse()
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.nomeCartella, 'ALFA_UNO_TC_ENCEFALO')
  verificaPubblicata(m, e.nomeCartella)
})

caso('disco cambiato a metà copia (errore di lettura in un pezzo e volume diverso): disco cambiato, il parziale si toglie con la pulizia', ['senzaMotivo', 'senzaPulizia'], async () => {
  const m = mondo()
  alla(m, (op, p) => op === 'fh.close' && p.endsWith(IM(1, 2)), () => {
    m.sorg.erroreLettura = (pos) => (pos >= 200 ? 'EIO' : undefined)
    m.sorg.radici.set(RADICE, 99)
  })
  interrotta(await esegui(m, { soglie: SOGLIE_PEZZI }), 'disco-cambiato', 'riuscita')
  intatta(m)
})

caso('validazione: una copia dello stesso SOP sotto un altro studio rende ambigua la serie', [], async () => {
  const m = mondo({
    prima: (s) => {
      s.push({
        rel: 'COPIA/C3',
        tipo: 'immagine',
        buf: costruisci({ sop: SOP(3), studio: ALTRO_STUDIO, serie: S2, paziente: 'PAZ2' }),
        record: { sop: SOP(3), studio: ALTRO_STUDIO, paziente: 'PAZ2', serie: S2, nSerie: 2 },
        selezionato: false
      })
    }
  })
  rifiutata(valida(m), 'studio-ambiguo')
})

caso('precedenza: «Annulla» mentre si aspetta la visualizzazione: annullata prima di ogni lettura, niente creato', ['senzaPrecedenza'], async () => {
  const m = mondo()
  m.segnali.richieste = 1
  let attese = 0
  m.sulleAttese = () => {
    if (++attese === 3) m.fermo.motivo = 'annullata'
  }
  interrotta(await esegui(m), 'annullata', 'nessuna')
  assert.equal(m.sorg.aperture, 0, 'nessuna lettura dalla sorgente')
  assert.deepEqual(m.fs.creazioni, [])
  intatta(m)
})

// ---------------------------------------------------------------------------------------------
// PatientID che differiscono di byte

for (const [nome, ripulito, grezzoDiverso] of [
  ['spazio non separabile (A0) in coda', 'PAZ1', 'PAZ1\xA0'],
  ['spazio non separabile (A0) in testa', 'PAZ1', '\xA0PAZ1'],
  ['tabulazione in coda', 'PAZ1', 'PAZ1\t']
] as const) {
  caso(`E5-2: due file dello stesso studio, PatientID ${ripulito} e ${nome}: sono due identificativi, conflitto d'identità`, [], async () => {
    const m = mondo({
      prima: (s) => {
        // Il censimento riceve il valore già ripulito da dicom-parser (`ds.string`): resta `PAZ1` per entrambi.
        s[1].buf = costruisci({ sop: SOP(2), serie: S1, paziente: grezzoDiverso, charset: 'ISO_IR 100' })
        s[1].record.paziente = ripulito
      }
    })
    interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
    intatta(m)
  })
}

caso('E5-2: tutti i file con lo stesso PatientID che finisce in A0 (censito ripulito dallo scanner): conclude, nessun falso conflitto', [], async () => {
  const m = mondo({
    prima: (s) => {
      for (const sp of s) sp.buf = costruisci({ sop: sp.record.sop, serie: sp.record.serie, paziente: 'PAZ1\xA0', charset: 'ISO_IR 100' })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
})

caso('E5-2: il solo riempimento di spazi (ASCII 0x20) e di NUL in coda non crea un identificativo diverso: conclude', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, paziente: 'PAZ1   ' })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, paziente: ' PAZ1' })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
})

// ---------------------------------------------------------------------------------------------
// Lo stesso PatientID locale di due emittenti

caso('E5-3: stesso PatientID e Issuer of Patient ID diversi (due pazienti di due anagrafi): conflitto d\'identità', ['senzaIdentita'], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, emittente: 'OSPEDALE-A' })
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, emittente: 'OSPEDALE-B', nome: 'BIANCHI^LUCA' })
    }
  })
  interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
  intatta(m)
})

caso('E5-3: Issuer of Patient ID presente in un solo file (o in nessuno): si confronta come prima, conclude', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, emittente: 'OSPEDALE-A' })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
})

caso('E5-3: lo stesso Issuer in tutti i file (anche con riempimento diverso): conclude', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, emittente: 'OSPEDALE-A' })
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, emittente: 'OSPEDALE-A   ' })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, emittente: 'OSPEDALE-A' })
    }
  })
  conclusa(await esegui(m))
})

caso('E5-3: riferimento senza Issuer, un file con Issuer X e un altro con Y, stesso PatientID: conflitto (il primo Issuer vincola i successivi)', ['senzaIdentita'], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, emittente: 'OSPEDALE-X' })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, emittente: 'OSPEDALE-Y' })
    }
  })
  interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
  intatta(m)
})

caso('E5-3: riferimento senza Issuer, file con lo stesso Issuer X e file senza: conclude', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, emittente: 'OSPEDALE-X' })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, emittente: 'OSPEDALE-X' })
    }
  })
  conclusa(await esegui(m))
})

// L'Issuer (e il PatientID) che vincola i file successivi è quello di un file che è entrato
// fra i copiati, non quello di un file passato da `inizia` e poi saltato.
caso('V6: riferimento senza Issuer, il file 2 senza pixel (saltato) con Issuer X e il file 3 con Y: conclude, uno non copiato', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, emittente: 'OSPEDALE-X', senzaPixel: true })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, emittente: 'OSPEDALE-Y' })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 3)
  assert.equal(e.riepilogo.nonRappresentabili, 1, 'il file senza pixel è contato a parte')
  verificaPubblicata(m)
})

caso('V6: riferimento senza PatientID, il file 2 senza pixel (saltato) con PAZ2 e il file 3 con PAZ1: conclude, uno non copiato', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[0].buf = costruisci({ sop: SOP(1), serie: S1, paziente: null, descrizione: 'TC ENCEFALO' })
      s[0].record.paziente = undefined
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, paziente: 'PAZ2', senzaPixel: true })
      s[1].record.paziente = 'PAZ2'
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 3)
  assert.equal(e.riepilogo.nonRappresentabili, 1)
  verificaPubblicata(m)
})

caso('V6: i due Issuer di due file copiati restano un conflitto anche dopo un file saltato nel mezzo', ['senzaIdentita'], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, emittente: 'OSPEDALE-X' })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, senzaPixel: true })
      s[3].buf = costruisci({ sop: SOP(4), serie: S2, emittente: 'OSPEDALE-Y' })
    }
  })
  interrotta(await esegui(m), 'conflitto-identita', 'riuscita')
  intatta(m)
})

// ---------------------------------------------------------------------------------------------
// Pixel Data troncato

/** Il file senza gli ultimi `n` byte: la lunghezza dichiarata del Pixel Data supera quelli presenti. */
const troncato = (b: Buffer, n: number): Buffer => b.subarray(0, b.length - n)

const FRAMMENTI = (): Buffer[] => [Buffer.alloc(40, 1), Buffer.alloc(30, 2)]

function unIllegibile(m: Mondo, e: EsitoEsportazione, copiati = 3): void {
  const c = conclusa(e)
  assert.equal(c.riepilogo.illeggibili, 1, 'il file troncato è un illeggibile')
  assert.equal(c.riepilogo.copiati, copiati)
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, copiati, 'il file troncato non è stato copiato')
  verificaPubblicata(m)
}

caso('E5-1: Pixel Data a lunghezza definita troncato: illeggibile, non copiato, il DICOMDIR non lo cita', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = troncato(costruisci({ sop: SOP(4), serie: S2 }), 32) } })
  unIllegibile(m, await esegui(m))
})

caso('E5-1: lo stesso, sul file di riferimento (si passa al candidato successivo, il file è poi un illeggibile)', [], async () => {
  const m = mondo({ prima: (s) => { s[0].buf = troncato(costruisci({ sop: SOP(1), serie: S1 }), 32) } })
  unIllegibile(m, await esegui(m))
})

caso('E5-1: un solo byte in meno basta', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = troncato(costruisci({ sop: SOP(4), serie: S2 }), 1) } })
  unIllegibile(m, await esegui(m))
})

caso('E5-1: file grande letto a pezzi (oltre la soglia del buffer) con il Pixel Data troncato: illeggibile', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = troncato(costruisci({ sop: SOP(4), serie: S2 }), 32) } })
  unIllegibile(m, await esegui(m, { soglie: SOGLIE_PEZZI }))
})

caso('E5-1: senza preambolo (Implicit VR, dataset grezzo) con il Pixel Data troncato: illeggibile', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = troncato(costruisci({ sop: SOP(4), serie: S2, part10: false, implicito: true }), 32) } })
  unIllegibile(m, await esegui(m))
})

caso('E5-1: controllo: file integri (Part10, senza preambolo, Deflated): nessun falso illeggibile', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[1].buf = costruisci({ sop: SOP(2), serie: S1, part10: false, implicito: true })
      s[2].buf = costruisci({ sop: SOP(3), serie: S2, deflated: true })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
  assert.equal(e.riepilogo.illeggibili, 0)
})

caso('E5-1: controllo: file integri letti a pezzi (definito e incapsulato): nessun falso illeggibile', [], async () => {
  const m = mondo({ prima: (s) => { s[2].buf = costruisci({ sop: SOP(3), serie: S2, frammenti: FRAMMENTI() }) } })
  const e = conclusa(await esegui(m, { soglie: SOGLIE_PEZZI }))
  assert.equal(e.riepilogo.copiati, 4)
  assert.equal(e.riepilogo.illeggibili, 0)
})

caso('E5-1: Pixel Data incapsulato integro (frammenti e delimitatore): conclude, e passa dalla verifica', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() }) } })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
  assert.equal(e.riepilogo.illeggibili, 0)
  verificaPubblicata(m)
})

for (const [nome, n] of [
  ['un frammento che sborda oltre la fine del file', 20],
  ['il delimitatore di sequenza mancante (il file finisce dopo l\'ultimo frammento)', 8],
  ['il delimitatore troncato a metà', 4],
  ['un\'intestazione di item di meno di 8 byte', 8 + 5 + 30]
] as const) {
  for (const grande of [false, true]) {
    caso(`E5-1: Pixel Data incapsulato, ${nome}${grande ? ' (file letto a pezzi)' : ''}: illeggibile, non copiato`, [], async () => {
      const m = mondo({ prima: (s) => { s[3].buf = troncato(costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() }), n) } })
      unIllegibile(m, await esegui(m, grande ? { soglie: SOGLIE_PEZZI } : {}))
    })
  }
}

caso('E5-1: Pixel Data incapsulato con un tag che non è un item né il delimitatore dopo i frammenti: illeggibile', [], async () => {
  const m = mondo({
    prima: (s) => {
      const b = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })
      // Il delimitatore (FFFE,E0DD) diventa (FFFE,E0AA): la sequenza non finisce mai.
      b.writeUInt16LE(0xe0aa, b.length - 8 + 2)
      s[3].buf = b
    }
  })
  unIllegibile(m, await esegui(m))
})

caso('E5-1: Pixel Data incapsulato con un item a lunghezza indefinita: illeggibile', [], async () => {
  const m = mondo({
    prima: (s) => {
      const b = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })
      // Il primo frammento (dopo il Basic Offset Table vuoto) dichiara lunghezza indefinita: non è valido.
      const primo = b.length - 8 - (8 + 30) - (8 + 40)
      b.writeUInt32LE(0xffffffff, primo + 4)
      s[3].buf = b
    }
  })
  unIllegibile(m, await esegui(m))
})

// La struttura della sequenza incapsulata.
caso('E5-1c: Pixel Data incapsulato con la sola tabella degli offset (nessun frammento): illeggibile, non copiato', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = costruisci({ sop: SOP(4), serie: S2, frammenti: [] }) } })
  unIllegibile(m, await esegui(m))
})

caso('E5-1c: Pixel Data incapsulato con il delimitatore che dichiara 128 byte e finisce lì: illeggibile, non copiato', [], async () => {
  const m = mondo({
    prima: (s) => {
      const b = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })
      b.writeUInt32LE(128, b.length - 4)
      s[3].buf = b
    }
  })
  unIllegibile(m, await esegui(m))
})

caso('E5-1c: la verifica D11 da sola: sequenza senza frammenti, o con delimitatore di lunghezza diversa da 0: fallita', [], async () => {
  assert.deepEqual(await verificaFileScritto(costruisci({ sop: SOP(4), serie: S2, frammenti: [] })), { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
  const b = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })
  b.writeUInt32LE(128, b.length - 4)
  assert.deepEqual(await verificaFileScritto(b), { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
})

/** Il file incapsulato con un frammento dispari e `pad` byte fuori dalla sua lunghezza, prima del frammento seguente. */
function conRiempimento(pad: number): Buffer {
  const base = costruisci({ sop: SOP(4), serie: S2, frammenti: [Buffer.alloc(41, 1), Buffer.alloc(30, 2)] })
  // Il primo frammento (41 byte) è seguito da `pad` byte in più, prima dell'item del secondo.
  const secondo = base.length - 8 - (8 + 30)
  return Buffer.concat([base.subarray(0, secondo), Buffer.alloc(pad, 0), base.subarray(secondo)])
}

caso('E5-1c: un frammento dispari con un byte di riempimento fuori dalla lunghezza (encoder noti): copiato, e la verifica D11 lo accetta', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = conRiempimento(1) } })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
  assert.equal(e.riepilogo.illeggibili, 0)
  verificaPubblicata(m)
  assert.notDeepEqual(await verificaFileScritto(conRiempimento(1)), { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
})

caso('E5-1c: due byte fuori dalla lunghezza di un frammento dispari non sono tollerati: illeggibile', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = conRiempimento(2) } })
  unIllegibile(m, await esegui(m))
})

// La verifica sul disco di destinazione fa lo stesso controllo, da sola: il lettore qui non c'è.
async function verificaFileScritto(dati: Buffer, prefisso?: number): Promise<Awaited<ReturnType<typeof verificaScritti>>> {
  const A = new VolumeFinto('A', 21)
  const f = new FsFinto()
  f.cartella(A, 'X')
  f.file(A, 'X/IM1', dati)
  f.monta('/mnt/E', A)
  return verificaScritti(
    f,
    '/mnt/E/X',
    [
      {
        percorso: '/mnt/E/X/IM1',
        byte: dati.length,
        atteso: {
          fileId: ['DICOM', 'SE000001', 'IM000001'],
          tipo: 'IMAGE',
          sopClassUid: SOP_CLASS,
          sopInstanceUid: SOP(4),
          transferSyntaxUid: TS_EXPLICIT,
          studyInstanceUid: STUDIO,
          seriesInstanceUid: S2
        }
      }
    ],
    { percorso: '/mnt/E/X/DICOMDIR', byte: 0, patientId: 'PAZ1' },
    { path: posix, prefisso }
  )
}

caso('E5-1: la verifica D11 da sola: Pixel Data troncato nel file scritto (dimensione uguale ai byte scritti): fallita', [], async () => {
  const r = await verificaFileScritto(troncato(costruisci({ sop: SOP(4), serie: S2 }), 32))
  assert.deepEqual(r, { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
})

caso('E5-1: la verifica D11 da sola: incapsulato senza delimitatore: fallita', [], async () => {
  const r = await verificaFileScritto(troncato(costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() }), 8))
  assert.deepEqual(r, { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
})

caso('E5-1: la verifica D11 da sola: file integri (definito, incapsulato) non cadono sul Pixel Data', [], async () => {
  for (const dati of [costruisci({ sop: SOP(4), serie: S2 }), costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })]) {
    const r = await verificaFileScritto(dati)
    // Il controllo dei file passa; si ferma dopo, sull'elenco, perché qui non c'è un DICOMDIR.
    assert.notEqual((r as { codice?: string }).codice, 'PIXEL_DATA_TRONCATO')
    assert.notEqual((r as { codice?: string }).codice, 'HEADER_DIVERSO')
  }
})

// Il Pixel Data che comincia esattamente al limite del prefisso. Il parse del prefisso finisce pulito prima
// del tag e non lo vede: senza il controllo il file troncato passava.
const POSIZIONI_LIMITE = [-2, -1, 0, 1, 2, 12] as const
const PIXEL_DEFINITO = 12 + 16 * 16 * 2
/** Dove comincia il tag (7FE0,0010) nel file, sapendo quanto è lungo l'elemento fino alla fine. */
const posizionePixel = (b: Buffer, elemento: Buffer | number): number => b.length - (typeof elemento === 'number' ? elemento : elemento.length)
const segno = (d: number): string => `${d >= 0 ? '+' : ''}${d}`

for (const d of POSIZIONI_LIMITE) {
  caso(`E5-1b: Pixel Data troncato col prefisso a ${segno(d)} byte dall'inizio del tag: illeggibile, non copiato`, [], async () => {
    const integro = costruisci({ sop: SOP(4), serie: S2 })
    const m = mondo({ prima: (s) => { s[3].buf = troncato(integro, 32) } })
    unIllegibile(m, await esegui(m, { soglie: { prefisso: posizionePixel(integro, PIXEL_DEFINITO) + d } }))
  })
  caso(`E5-1b: Pixel Data incapsulato senza delimitatore col prefisso a ${segno(d)} byte dall'inizio del tag: illeggibile`, [], async () => {
    const integro = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })
    const m = mondo({ prima: (s) => { s[3].buf = troncato(integro, 8) } })
    unIllegibile(m, await esegui(m, { soglie: { prefisso: posizionePixel(integro, pixelIncapsulato(FRAMMENTI())) + d } }))
  })
  caso(`E5-1b: controllo: file integri col prefisso a ${segno(d)} byte dall'inizio del tag: copiati tutti`, [], async () => {
    const definito = costruisci({ sop: SOP(4), serie: S2 })
    const incapsulato = costruisci({ sop: SOP(3), serie: S2, frammenti: FRAMMENTI() })
    const m = mondo({ prima: (s) => { s[3].buf = definito; s[2].buf = incapsulato } })
    const e = conclusa(await esegui(m, { soglie: { prefisso: posizionePixel(definito, PIXEL_DEFINITO) + d } }))
    assert.equal(e.riepilogo.copiati, 4)
    assert.equal(e.riepilogo.illeggibili, 0)
    verificaPubblicata(m)
  })
  caso(`E5-1b: la verifica D11 da sola, col prefisso a ${segno(d)} byte dall'inizio del tag: il troncato cade, l'integro passa`, [], async () => {
    const integro = costruisci({ sop: SOP(4), serie: S2 })
    const p = posizionePixel(integro, PIXEL_DEFINITO) + d
    assert.deepEqual(await verificaFileScritto(troncato(integro, 32), p), { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
    const inc = costruisci({ sop: SOP(4), serie: S2, frammenti: FRAMMENTI() })
    assert.deepEqual(await verificaFileScritto(troncato(inc, 8), posizionePixel(inc, pixelIncapsulato(FRAMMENTI())) + d), { ok: false, codice: 'PIXEL_DATA_TRONCATO' })
    const r = await verificaFileScritto(integro, p)
    assert.notEqual((r as { codice?: string }).codice, 'PIXEL_DATA_TRONCATO')
    assert.notEqual((r as { codice?: string }).codice, 'HEADER_DIVERSO')
  })
}

// ---------------------------------------------------------------------------------------------
// Il tipo del record dal file vero, non dal censimento

caso('E5-4: il DICOMDIR sorgente punta a un\'immagine al posto del PDF (censito referto): non rappresentabile, mai copiato, nessun record ENCAP DOC', [], async () => {
  const m = mondo({
    specs: specBase(true),
    prima: (s) => {
      // Il referto censito (tipo `referto`) è in realtà un'immagine dello stesso studio e paziente.
      s[4].buf = costruisci({ sop: SOP(5), serie: S1 })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.nonRappresentabili, 1, 'il referto che non c\'è è contato a parte')
  assert.equal(e.riepilogo.copiati, 4, 'e non fra i copiati')
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/DOC')).length, 0, 'nessuna cartella DOC')
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 4)
  const dicomdir = parseDicomdir(m.fs.contenuto(m.A, `Esporta/${NOME}/DICOMDIR`) as Buffer)
  assert.ok(dicomdir)
  const tipi = dicomdir.patients.flatMap((p) => p.studies.flatMap((st) => st.series.flatMap((se) => se.files.map((f) => f.recordType))))
  assert.ok(!tipi.includes('ENCAP DOC'), `record: ${tipi.join(',')}`)
  verificaPubblicata(m)
})

caso('E5-4: l\'inverso: un PDF dove il censimento dice immagine: non rappresentabile, non copiato come IMAGE', [], async () => {
  const m = mondo({
    prima: (s) => {
      s[3].buf = costruisci({ sop: SOP(4), sopClass: PDF_CLASS, serie: SD, pdf: Buffer.from('%PDF-1.4 x'), mime: 'application/pdf' })
    }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.nonRappresentabili, 1)
  assert.equal(e.riepilogo.copiati, 3)
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 3)
  verificaPubblicata(m)
})

caso('E5-4: referto e immagini coerenti col censimento: record ENCAP DOC con la classe del PDF (controllo)', [], async () => {
  const m = mondo({ specs: specBase(true) })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 5)
  assert.equal(e.riepilogo.nonRappresentabili, 0)
  const dicomdir = parseDicomdir(m.fs.contenuto(m.A, `Esporta/${NOME}/DICOMDIR`) as Buffer)
  assert.ok(dicomdir)
  const doc = dicomdir.patients.flatMap((p) => p.studies.flatMap((st) => st.series.flatMap((se) => se.files))).filter((f) => f.recordType === 'ENCAP DOC')
  assert.equal(doc.length, 1)
  assert.equal(doc[0].sopClassUID, PDF_CLASS)
})

async function verificaConTipo(dati: Buffer, tipo: 'IMAGE' | 'ENCAP DOC', sopClassUid: string): Promise<Awaited<ReturnType<typeof verificaScritti>>> {
  const A = new VolumeFinto('A', 21)
  const f = new FsFinto()
  f.cartella(A, 'X')
  f.file(A, 'X/IM1', dati)
  f.monta('/mnt/E', A)
  return verificaScritti(
    f,
    '/mnt/E/X',
    [
      {
        percorso: '/mnt/E/X/IM1',
        byte: dati.length,
        atteso: {
          fileId: ['DICOM', 'SE000001', 'IM000001'],
          tipo,
          sopClassUid,
          sopInstanceUid: SOP(4),
          transferSyntaxUid: TS_EXPLICIT,
          studyInstanceUid: STUDIO,
          seriesInstanceUid: S2
        }
      }
    ],
    { percorso: '/mnt/E/X/DICOMDIR', byte: 0, patientId: 'PAZ1' },
    { path: posix }
  )
}

caso('E5-4: la verifica D11 da sola: il tipo del record non corrisponde alla SOP Class del file scritto: fallita', [], async () => {
  // L'atteso è coerente col file (stessa classe) ma dice ENCAP DOC per un'immagine, come lo scriveva il motore.
  const immagine = costruisci({ sop: SOP(4), serie: S2 })
  assert.deepEqual(await verificaConTipo(immagine, 'ENCAP DOC', SOP_CLASS), { ok: false, codice: 'TIPO_FOGLIA' })
  const pdf = costruisci({ sop: SOP(4), sopClass: PDF_CLASS, serie: S2, pdf: Buffer.from('%PDF-1.4 x'), mime: 'application/pdf' })
  assert.deepEqual(await verificaConTipo(pdf, 'IMAGE', PDF_CLASS), { ok: false, codice: 'TIPO_FOGLIA' })
})

caso('E5-4: la verifica D11 da sola: tipo e classe coerenti non cadono su TIPO_FOGLIA (controllo)', [], async () => {
  const immagine = costruisci({ sop: SOP(4), serie: S2 })
  const pdf = costruisci({ sop: SOP(4), sopClass: PDF_CLASS, serie: S2, pdf: Buffer.from('%PDF-1.4 x'), mime: 'application/pdf' })
  for (const r of [await verificaConTipo(immagine, 'IMAGE', SOP_CLASS), await verificaConTipo(pdf, 'ENCAP DOC', PDF_CLASS)]) {
    assert.notEqual((r as { codice?: string }).codice, 'TIPO_FOGLIA')
    assert.notEqual((r as { codice?: string }).codice, 'HEADER_DIVERSO')
  }
})

// ---------------------------------------------------------------------------------------------
// Un record IMAGE solo per un'immagine vera, ENCAP DOC solo per il PDF

const CDA_CLASS = '1.2.840.10008.5.1.4.1.1.104.2'
const NON_IMMAGINI: Array<[string, Opz]> = [
  ['un CDA incapsulato (SOP Class 104.2)', { sopClass: CDA_CLASS, pdf: Buffer.from('<ClinicalDocument/>'), mime: 'text/xml' }],
  ['un oggetto con la classe di un\'immagine ma senza Pixel Data', { senzaPixel: true }],
  ['un oggetto con Pixel Data ma senza Rows e Columns', { senzaRighe: true }]
]

for (const [nome, opz] of NON_IMMAGINI) {
  caso(`E5-3b: ${nome} censito come immagine: non rappresentabile, non copiato, nessun record IMAGE`, [], async () => {
    const m = mondo({ prima: (s) => { s[3].buf = costruisci({ sop: SOP(4), serie: S2, ...opz }) } })
    const e = conclusa(await esegui(m))
    assert.equal(e.riepilogo.nonRappresentabili, 1, 'contato a parte')
    assert.equal(e.riepilogo.copiati, 3, 'non fra i copiati')
    assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/IM0')).length, 3)
    const dicomdir = parseDicomdir(m.fs.contenuto(m.A, `Esporta/${NOME}/DICOMDIR`) as Buffer)
    assert.ok(dicomdir)
    const sop = dicomdir.patients.flatMap((p) => p.studies.flatMap((st) => st.series.flatMap((se) => se.files.map((f) => f.sopInstanceUID))))
    assert.ok(!sop.includes(SOP(4)), 'il DICOMDIR non lo cita')
    verificaPubblicata(m)
  })

  caso(`E5-3b: la verifica D11 da sola: ${nome} scritto come record IMAGE: fallita`, [], async () => {
    const dati = costruisci({ sop: SOP(4), serie: S2, ...opz })
    assert.deepEqual(await verificaConTipo(dati, 'IMAGE', opz.sopClass ?? SOP_CLASS), { ok: false, codice: 'TIPO_FOGLIA' })
  })
}

caso('E5-3b: un referto censito il cui file è un CDA (non il PDF): non rappresentabile, nessun record ENCAP DOC', [], async () => {
  const m = mondo({
    specs: specBase(true),
    prima: (s) => { s[4].buf = costruisci({ sop: SOP(5), sopClass: CDA_CLASS, serie: S1, pdf: Buffer.from('<ClinicalDocument/>'), mime: 'text/xml' }) }
  })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.nonRappresentabili, 1)
  assert.equal(e.riepilogo.copiati, 4)
  assert.equal(m.fs.albero(m.A).filter((r) => r.includes('/DOC')).length, 0)
  verificaPubblicata(m)
})

caso('E5-3b: controllo: un\'immagine vera e il PDF vero restano IMAGE ed ENCAP DOC', [], async () => {
  const m = mondo({ specs: specBase(true) })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 5)
  assert.equal(e.riepilogo.nonRappresentabili, 0)
  for (const [dati, tipo, classe] of [
    [costruisci({ sop: SOP(4), serie: S2 }), 'IMAGE', SOP_CLASS],
    [costruisci({ sop: SOP(4), sopClass: PDF_CLASS, serie: S2, pdf: Buffer.from('%PDF-1.4 x'), mime: 'application/pdf' }), 'ENCAP DOC', PDF_CLASS]
  ] as const) {
    const r = await verificaConTipo(dati, tipo, classe)
    assert.notEqual((r as { codice?: string }).codice, 'TIPO_FOGLIA')
  }
})

// ---------------------------------------------------------------------------------------------
// «Annulla» e gli altri motivi interrompono anche la verifica a fine scrittura, nelle letture dei frammenti

const MOLTI_FRAMMENTI = (): Buffer[] => Array.from({ length: 200 }, () => Buffer.alloc(10, 4))
const lettureDestinazione = (m: Mondo): number => m.fs.log.filter((r) => r.startsWith('fh.read ')).length

for (const motivo of ['annullata', 'chiudi'] as const) {
  caso(`E5-5: ${motivo} durante la verifica D11 di un file con 200 frammenti: si smette di rileggerli, esito come prima della pubblicazione`, [], async () => {
    const m = mondo({ prima: (s) => { s[0].buf = costruisci({ sop: SOP(1), serie: S1, frammenti: MOLTI_FRAMMENTI() }) } })
    alla(m, (op) => op === 'fh.read', () => { m.fermo.motivo = motivo })
    const e = interrotta(await esegui(m), motivo, 'riuscita')
    assert.equal(e.vociRimaste, 0)
    intatta(m)
    senzaRename(m)
    assert.ok(lettureDestinazione(m) <= 4, `letture dopo l'annullo: ${lettureDestinazione(m)} in tutto`)
  })
}

caso('E5-5: annullo alla prima lettura della verifica: gli altri file non si aprono nemmeno', [], async () => {
  const m = mondo()
  alla(m, (op) => op === 'fh.read', () => { m.fermo.motivo = 'annullata' })
  interrotta(await esegui(m), 'annullata', 'riuscita')
  assert.ok(lettureDestinazione(m) <= 2, `letture in tutto: ${lettureDestinazione(m)}`)
})

caso('E5-5: controllo: senza annullo la verifica rilegge tutti i frammenti e conclude', [], async () => {
  const m = mondo({ prima: (s) => { s[0].buf = costruisci({ sop: SOP(1), serie: S1, frammenti: MOLTI_FRAMMENTI() }) } })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.copiati, 4)
  assert.ok(lettureDestinazione(m) >= 200, `la verifica ha letto i frammenti: ${lettureDestinazione(m)}`)
})

caso('E5-3c: un CDA con Pixel Data, Rows e Columns censito come immagine: non rappresentabile, le immagini sane si pubblicano', [], async () => {
  const m = mondo({ prima: (s) => { s[3].buf = costruisci({ sop: SOP(4), serie: S2, sopClass: CDA_CLASS }) } })
  const e = conclusa(await esegui(m))
  assert.equal(e.riepilogo.nonRappresentabili, 1, 'contato a parte')
  assert.equal(e.riepilogo.copiati, 3)
  verificaPubblicata(m)
})

caso('E5-5c: annullo durante la lettura del prefisso: la verifica non avvia la rilettura intera', [], async () => {
  const dati = costruisci({ sop: SOP(4), serie: S2 })
  const A = new VolumeFinto('A', 21)
  const f = new FsFinto()
  f.cartella(A, 'X')
  f.file(A, 'X/IM1', dati)
  f.monta('/mnt/E', A)
  const letture = (): number => f.log.filter((r) => r.startsWith('fh.read ')).length
  const r = await verificaScritti(
    f,
    '/mnt/E/X',
    [{ percorso: '/mnt/E/X/IM1', byte: dati.length, atteso: { fileId: ['DICOM', 'SE000001', 'IM000001'], tipo: 'IMAGE', sopClassUid: SOP_CLASS, sopInstanceUid: SOP(4), transferSyntaxUid: TS_EXPLICIT, studyInstanceUid: STUDIO, seriesInstanceUid: S2 } }],
    { percorso: '/mnt/E/X/DICOMDIR', byte: 0, patientId: 'PAZ1' },
    { path: posix, prefisso: 64, annullo: () => (letture() >= 1 ? 'annullata' : undefined) }
  )
  assert.equal((r as { codice?: string }).codice, 'ANNULLATA')
  assert.equal(letture(), 1, `letture dopo l'annullo: ${letture()}`)
})

// @@CASI

// ---------------------------------------------------------------------------------------------
// Il ciclo dei casi e dei rossi

async function main(): Promise<void> {
  let passati = 0
  let falliti = 0
  const nonVisti: string[] = []
  let rossiVisti = 0
  let rossiAttesi = 0
  const perManopola = new Map<string, { visti: number; attesi: number }>()
  for (const c of casi) {
    accese = {}
    try {
      await c.fn()
      passati++
      console.log(`ok   ${c.nome}`)
    } catch (err) {
      falliti++
      console.log(`FAIL ${c.nome}\n     ${(err as Error).stack?.split('\n').slice(0, 6).join('\n     ')}`)
      continue
    }
    for (const manopola of c.rosso) {
      rossiAttesi++
      const conta = perManopola.get(manopola) ?? { visti: 0, attesi: 0 }
      conta.attesi++
      perManopola.set(manopola, conta)
      accese = manopola === 'senzaAccumulo' ? {} : { [manopola]: true }
      manopoleGuardia.senzaAccumulo = manopola === 'senzaAccumulo'
      let caduto = false
      try {
        await c.fn()
      } catch (err) {
        caduto = true
        if (process.env.ROSSI_VERBOSE) console.log(`  [${manopola}] ${c.nome}\n      -> ${String((err as Error).message).split('\n')[0].slice(0, 220)}`)
      } finally {
        manopoleGuardia.senzaAccumulo = false
        accese = {}
      }
      if (caduto) {
        rossiVisti++
        conta.visti++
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
  if (falliti > 0 || nonVisti.length > 0) process.exit(1)
}

void main()
