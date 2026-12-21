// Collaudo della scansione a flusso (src/main/scanner.ts) senza Electron e **senza scrivere
// un solo file su disco**: i metodi di `node:fs` promises usati dallo scanner (readdir, stat,
// open e il read del FileHandle) vengono sostituiti da un disco finto che serve header DICOM
// sintetici dalla memoria.
//
// Perché un disco finto e non una cartella vera:
//  - se il repository sta in una cartella sincronizzata (iCloud Drive), 2300 file veri verrebbero sincronizzati;
//  - un lettore ottico non si imita con file locali: quello che conta è la **latenza per
//    apertura** (una ricerca della testina per file), che qui si inietta a piacere;
//  - i guasti che hanno fatto sparire immagini sul campo — letture corte ed EIO intermittenti, che
//    lo scanner non deve mai trasformare in immagini perse in silenzio — su un disco vero non si
//    riproducono a comando, qui sì, e in modo deterministico (nessun test che passa a giorni
//    alterni: il guasto dipende da un hash del percorso, non dall'ordine dei worker).
import assert from 'node:assert/strict'
import { promises as fsp, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  scanDirectory,
  type FileDiag,
  type RawDocument,
  type RawInstance,
  type ScanProgress,
  type ScanResult
} from '../src/main/scanner'
import { buildDicomdir } from './dicomdir-writer.mjs'
import { righeCampioniIllegibili } from '../src/main/registro-redazione'
import { variabileDiProva } from '../src/main/variabili-prova'

type Caso = [nome: string, fn: () => Promise<void>]

const casi: Caso[] = []
function test(nome: string, fn: () => Promise<void>): void {
  casi.push([nome, fn])
}

// =================================================================================================
// 1. Generazione degli header DICOM sintetici (Part10, Explicit VR Little Endian)
//    Stessa codifica di scripts/make-test-dicom.mjs, ridotta all'osso: qui interessano solo i
//    tag che lo scanner legge, non i pixel.
// =================================================================================================

const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const CT_SOP = '1.2.840.10008.5.1.4.1.1.2'
const PDF_SOP = '1.2.840.10008.5.1.4.1.1.104.1'
const CDA_SOP = '1.2.840.10008.5.1.4.1.1.104.2'
const SR_SOP = '1.2.840.10008.5.1.4.1.1.88.22'
const UID_ROOT = '1.2.826.0.1.3680043.9999.77'

interface Elemento {
  group: number
  element: number
  vr: string
  value: string | number | Uint8Array
}

function el(group: number, element: number, vr: string, value: Elemento['value']): Elemento {
  return { group, element, vr, value }
}

function encodeValue(vr: string, value: Elemento['value']): Buffer {
  if (vr === 'US') {
    const b = Buffer.alloc(2)
    b.writeUInt16LE(value as number)
    return b
  }
  if (vr === 'UL') {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(value as number)
    return b
  }
  if (vr === 'OW' || vr === 'OB') return Buffer.from(value as Uint8Array)
  let s = String(value)
  if (s.length % 2 === 1) s += vr === 'UI' ? '\0' : ' '
  return Buffer.from(s, 'latin1')
}

function encodeElement(e: Elemento): Buffer {
  const val = encodeValue(e.vr, e.value)
  if (e.vr === 'OB' || e.vr === 'OW') {
    const head = Buffer.alloc(12)
    head.writeUInt16LE(e.group, 0)
    head.writeUInt16LE(e.element, 2)
    head.write(e.vr, 4, 2, 'latin1')
    head.writeUInt16LE(0, 6) // riservato
    head.writeUInt32LE(val.length, 8)
    return Buffer.concat([head, val])
  }
  const head = Buffer.alloc(8)
  head.writeUInt16LE(e.group, 0)
  head.writeUInt16LE(e.element, 2)
  head.write(e.vr, 4, 2, 'latin1')
  head.writeUInt16LE(val.length, 6)
  return Buffer.concat([head, val])
}

function buildDicom(sopInstanceUID: string, elementi: Elemento[], classe: string = CT_SOP): Buffer {
  const meta = [
    el(0x0002, 0x0002, 'UI', classe),
    el(0x0002, 0x0003, 'UI', sopInstanceUID),
    el(0x0002, 0x0010, 'UI', EXPLICIT_LE)
  ].map(encodeElement)
  const metaLength = meta.reduce((a, b) => a + b.length, 0)
  const groupLength = encodeElement(el(0x0002, 0x0000, 'UL', metaLength))

  const corpo = [...elementi]
    .sort((a, b) => a.group - b.group || a.element - b.element)
    .map(encodeElement)

  const preambolo = Buffer.alloc(132)
  preambolo.write('DICM', 128, 'latin1')
  return Buffer.concat([preambolo, groupLength, ...meta, ...corpo])
}

interface OpzioniIstanza {
  studyUID: string
  seriesUID: string
  seriesNumber: number
  seriesDescription: string
  forUID: string
  indice: number
  /** Byte di riempimento inseriti **prima** dei tag essenziali (gruppo 0009): servono a
   *  costruire un header che non entra nella prima sonda da 64 KB. */
  paddingBytes?: number
}

function istanzaCT(o: OpzioniIstanza): Buffer {
  const sopUID = `${o.seriesUID}.${o.indice + 1}`
  const pixel = new Uint8Array(512) // pixel data minimo: qui non serve un'immagine vera
  const elementi: Elemento[] = [
    el(0x0008, 0x0016, 'UI', CT_SOP),
    el(0x0008, 0x0018, 'UI', sopUID),
    el(0x0008, 0x0020, 'DA', '20260824'),
    el(0x0008, 0x0050, 'SH', 'ACC-BIG'),
    el(0x0008, 0x0060, 'CS', 'CT'),
    el(0x0008, 0x1030, 'LO', 'Studio finto da 2300 file'),
    el(0x0008, 0x103e, 'LO', o.seriesDescription),
    el(0x0010, 0x0010, 'PN', 'FINTO^DISCO'),
    el(0x0010, 0x0020, 'LO', 'FAKE001'),
    el(0x0018, 0x0050, 'DS', '1.0'),
    el(0x0020, 0x000d, 'UI', o.studyUID),
    el(0x0020, 0x000e, 'UI', o.seriesUID),
    el(0x0020, 0x0011, 'IS', String(o.seriesNumber)),
    el(0x0020, 0x0013, 'IS', String(o.indice + 1)),
    el(0x0020, 0x0032, 'DS', `-64.0\\-64.0\\${o.indice.toFixed(1)}`),
    el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
    el(0x0020, 0x0052, 'UI', o.forUID),
    el(0x0028, 0x0002, 'US', 1),
    el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    el(0x0028, 0x0010, 'US', 16),
    el(0x0028, 0x0011, 'US', 16),
    el(0x0028, 0x0030, 'DS', '0.5\\0.5'),
    el(0x0028, 0x0100, 'US', 16),
    el(0x0028, 0x0101, 'US', 16),
    el(0x0028, 0x0102, 'US', 15),
    el(0x0028, 0x0103, 'US', 1),
    el(0x7fe0, 0x0010, 'OW', pixel)
  ]
  if (o.paddingBytes) {
    elementi.push(el(0x0009, 0x0010, 'OB', new Uint8Array(o.paddingBytes)))
  }
  return buildDicom(sopUID, elementi)
}

// =================================================================================================
// 2. Il disco finto
// =================================================================================================

interface Voce {
  nome: string
  cartella: boolean
}

/** Dove si rompe un file troncato: dopo il preambolo e il magic, prima dei tag essenziali. */
const TRONCAMENTO_BYTES = 160

interface OpzioniGuasto {
  /** Byte massimi restituiti da una singola read: imita la lettura corta del lettore ottico
   *  (il guasto che faceva sparire una serie intera). */
  maxReadBytes: number
  /** Probabilità di un EIO **transitorio** su una singola read (0..1): il settore si aggancia
   *  al secondo o al terzo tentativo, ed è il caso che i ritentativi devono assorbire. */
  eioRate: number
  /**
   * Percorsi su cui ogni lettura fallisce sempre, tentativo dopo tentativo: il graffio vero.
   * Sono modellati a parte dal rumore casuale per due motivi. Primo, il conto atteso diventa
   * esatto (tante immagini perse quanti i file graffiati) invece che statistico. Secondo, con
   * un tasso casuale abbastanza alto da perdere qualcosa il test passerebbe la maggior parte
   * del tempo dentro i backoff dei ritentativi, e durerebbe minuti.
   */
  settoriGraffiati: Set<string>
  /**
   * Percorsi troncati: `stat` continua a dichiarare la dimensione intera ma la lettura finisce
   * prima (bytesRead = 0). È il file scritto a metà o il settore finale illeggibile senza EIO:
   * il magic 'DICM' c'è, i tag essenziali no, e senza un conteggio l'immagine sparirebbe
   * dall'indice senza che nulla lo dichiari.
   */
  troncati: Set<string>
  /**
   * Byte oltre i quali un file troncato restituisce EOF. Sopra i 132 del preambolo lo scanner
   * vede il magic e sa di avere in mano un DICOM rotto; **sotto**, il file si interrompe prima
   * ancora che si possa dire che cosa fosse — ed è lì che l'immagine spariva senza essere
   * contata fra gli illeggibili. Parametrico perché il caso corto va esercitato apposta.
   */
  troncaA: number
  /** Ritardo per **apertura** di file: su un lettore ottico il costo è quello, non i byte. */
  openDelayMs: number
  /** I guasti si iniettano solo sui percorsi che iniziano così: serve a fare i conti esatti
   *  (ogni immagine mancante deve risultare fra gli illeggibili, non sparire). */
  soloSotto: string
  seed: number
}

const SENZA_GUASTI: OpzioniGuasto = {
  maxReadBytes: Number.POSITIVE_INFINITY,
  eioRate: 0,
  settoriGraffiati: new Set<string>(),
  troncati: new Set<string>(),
  troncaA: TRONCAMENTO_BYTES,
  openDelayMs: 0,
  soloSotto: '',
  seed: 1
}

/** Hash deterministico: il guasto dipende dal percorso e dal numero di tentativo, mai
 *  dall'ordine con cui i 16 worker si incontrano. Senza questo il test passerebbe a giorni
 *  alterni e nessuno si fiderebbe più di un suo fallimento. */
function hash32(str: string, seed: number): number {
  let h = seed >>> 0
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  h ^= h >>> 16
  h = Math.imul(h, 2246822507) >>> 0
  h ^= h >>> 13
  h = Math.imul(h, 3266489909) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function erroreIO(codice: string, messaggio: string): NodeJS.ErrnoException {
  const err = new Error(messaggio) as NodeJS.ErrnoException
  err.code = codice
  return err
}

class DiscoFinto {
  readonly cartelle = new Map<string, Voce[]>()
  readonly file = new Map<string, Buffer>()
  guasti: OpzioniGuasto = SENZA_GUASTI

  /** Aperture di file eseguite: è la metrica che conta su un lettore ottico. */
  aperture = 0
  /** Quali file sono stati aperti: la verifica mirata si giudica su *dove* si apre. */
  readonly percorsiAperti = new Set<string>()
  letture = 0
  bytesLetti = 0
  /** Quante volte una read ha sollevato EIO (per dichiarare nel log che il guasto ha morso). */
  eioIniettati = 0
  /** File il cui header non entra nella prima sonda da 64 KB: costano una risalita in più e
   *  quindi, con letture corte, molte più read. Serve a classificare le perdite. */
  readonly headerLungo = new Set<string>()

  private readonly tentativiPerFile = new Map<string, number>()

  private assicuraCartella(dir: string): Voce[] {
    let voci = this.cartelle.get(dir)
    if (!voci) {
      voci = []
      this.cartelle.set(dir, voci)
      const padre = path.dirname(dir)
      if (padre !== dir) {
        this.assicuraCartella(padre).push({ nome: path.basename(dir), cartella: true })
      }
    }
    return voci
  }

  aggiungiFile(percorso: string, contenuto: Buffer): void {
    this.assicuraCartella(path.dirname(percorso)).push({
      nome: path.basename(percorso),
      cartella: false
    })
    this.file.set(percorso, contenuto)
  }

  azzeraContatori(): void {
    this.aperture = 0
    this.percorsiAperti.clear()
    this.letture = 0
    this.bytesLetti = 0
    this.eioIniettati = 0
    this.tentativiPerFile.clear()
  }

  private guastoAttivo(percorso: string): boolean {
    return this.guasti.soloSotto === '' || percorso.startsWith(this.guasti.soloSotto)
  }

  /** Vero se questa read deve fallire. Il numero di tentativo è per file, così i ritentativi
   *  dello scanner incontrano estrazioni diverse (altrimenti un file guasto lo sarebbe per
   *  sempre e i ritentativi non servirebbero a nulla). */
  private deveFallire(percorso: string, offset: number): boolean {
    if (!this.guastoAttivo(percorso)) return false
    if (this.guasti.settoriGraffiati.has(percorso)) return true
    if (this.guasti.eioRate <= 0) return false
    const n = this.tentativiPerFile.get(percorso) ?? 0
    return hash32(`${percorso}#${n}#${offset}`, this.guasti.seed) / 4294967296 < this.guasti.eioRate
  }

  rimuoviFile(percorso: string): void {
    const risolto = path.resolve(percorso)
    if (!this.file.delete(risolto)) return
    const voci = this.cartelle.get(path.dirname(risolto))
    if (!voci) return
    const i = voci.findIndex((v) => !v.cartella && v.nome === path.basename(risolto))
    if (i >= 0) voci.splice(i, 1)
  }

  /** Toglie una cartella intera con tutto quello che contiene, anche dall'elenco del padre. */
  rimuoviCartella(dir: string): void {
    const risolta = path.resolve(dir)
    for (const f of [...this.file.keys()]) if (f.startsWith(risolta + path.sep)) this.file.delete(f)
    for (const c of [...this.cartelle.keys()]) {
      if (c === risolta || c.startsWith(risolta + path.sep)) this.cartelle.delete(c)
    }
    const voci = this.cartelle.get(path.dirname(risolta))
    const i = voci?.findIndex((v) => v.cartella && v.nome === path.basename(risolta)) ?? -1
    if (voci && i >= 0) voci.splice(i, 1)
  }

  installa(): () => void {
    const originali = {
      readdir: fsp.readdir,
      stat: fsp.stat,
      open: fsp.open,
      readFile: fsp.readFile
    }
    const disco = this

    // Il DICOMDIR si legge tutto in un colpo, non a sonde: serve quindi anche readFile, che il
    // resto dello scanner non usa.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(fsp as any).readFile = async (percorso: string): Promise<Buffer> => {
      const buf = disco.file.get(path.resolve(percorso))
      if (!buf) throw erroreIO('ENOENT', `no such file: ${percorso}`)
      disco.aperture++
      disco.percorsiAperti.add(path.resolve(percorso))
      if (disco.guasti.openDelayMs > 0) await sleep(disco.guasti.openDelayMs)
      return buf
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(fsp as any).readdir = async (dir: string): Promise<unknown[]> => {
      const voci = disco.cartelle.get(path.resolve(dir))
      if (!voci) throw erroreIO('ENOENT', `no such directory: ${dir}`)
      return voci.map((v) => ({
        name: v.nome,
        isDirectory: () => v.cartella,
        isFile: () => !v.cartella
      }))
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(fsp as any).stat = async (percorso: string): Promise<unknown> => {
      const buf = disco.file.get(path.resolve(percorso))
      if (!buf) throw erroreIO('ENOENT', `no such file: ${percorso}`)
      return { size: buf.length, isFile: () => true, isDirectory: () => false }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(fsp as any).open = async (percorso: string): Promise<unknown> => {
      const risolto = path.resolve(percorso)
      const buf = disco.file.get(risolto)
      if (!buf) throw erroreIO('ENOENT', `no such file: ${percorso}`)
      disco.aperture++
      disco.percorsiAperti.add(risolto)
      disco.tentativiPerFile.set(risolto, (disco.tentativiPerFile.get(risolto) ?? 0) + 1)
      // La latenza sta qui e solo qui: è la ricerca della testina, il costo dominante di un CD.
      if (disco.guasti.openDelayMs > 0) await sleep(disco.guasti.openDelayMs)
      return {
        read: async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number
        ): Promise<{ bytesRead: number; buffer: Buffer }> => {
          disco.letture++
          if (disco.deveFallire(risolto, position)) {
            disco.eioIniettati++
            throw erroreIO('EIO', `input/output error on ${percorso}`)
          }
          // Lettura corta: il supporto restituisce meno byte di quanti richiesti. Il codice
          // che ignorava bytesRead lasciava a zero la coda del buffer, il parse falliva e
          // l'immagine spariva dall'indice senza un segnale.
          const consentiti = disco.guastoAttivo(risolto)
            ? Math.min(length, disco.guasti.maxReadBytes)
            : length
          // File troncato: oltre il punto di rottura la lettura restituisce 0 byte, cioè EOF,
          // mentre stat continua a dichiarare la dimensione intera.
          const limite = disco.guasti.troncati.has(risolto)
            ? Math.min(buf.length, disco.guasti.troncaA)
            : buf.length
          const fine = Math.min(limite, position + consentiti)
          const bytesRead = Math.max(0, fine - position)
          if (bytesRead > 0) buf.copy(buffer, offset, position, fine)
          disco.bytesLetti += bytesRead
          return { bytesRead, buffer }
        },
        close: async (): Promise<void> => undefined
      }
    }

    return () => {
      fsp.readdir = originali.readdir
      fsp.stat = originali.stat
      fsp.open = originali.open
      fsp.readFile = originali.readFile
    }
  }
}

// =================================================================================================
// 3. Il disco di prova: ~2300 file candidati, ~2000 immagini
//    Le proporzioni imitano un CD reale (2774 file, 2315 immagini): immagini in
//    cartelle di serie, file di servizio ambigui che vanno aperti per forza, ed eseguibili del
//    viewer di corredo che il filtro per nome deve scartare **senza** aprirli.
// =================================================================================================

const RADICE = '/finto/CD'
const CARTELLA_IMMAGINI = `${RADICE}/IMAGES`

const N_SERIE = 10
const SLICE_PER_SERIE = 200
const IMMAGINI_ATTESE = N_SERIE * SLICE_PER_SERIE // 2000
const N_AMBIGUI = 300 // candidati che non sono DICOM: si aprono e si scartano
const N_MAI_DICOM = 200 // .exe/.dll/.html: il filtro per nome li esclude dai candidati
const CANDIDATI_ATTESI = IMMAGINI_ATTESE + N_AMBIGUI // 2300
/** Slice per serie il cui header non entra nella sonda da 64 KB: obbligano lo scanner a
 *  risalire alla sonda successiva. Se la risalita si rompesse, sparirebbero in silenzio. */
const SLICE_HEADER_LUNGO = 2

// Copie dei due parametri dello scanner che entrano nei limiti temporali dei test. Sono qui e
// non importati perché lo scanner non li esporta (sono scelte interne, non contratto): se
// cambiano là e non qui, il test se ne accorge — la soglia diventa incoerente con la misura.
const CONCURRENCY_ATTESA = 4
const BATCH_MAX_WAIT_ATTESO = 250

function costruisciDisco(): DiscoFinto {
  const disco = new DiscoFinto()
  const studyUID = `${UID_ROOT}.1`
  const forUID = `${UID_ROOT}.2`

  for (let s = 0; s < N_SERIE; s++) {
    const seriesUID = `${UID_ROOT}.10.${s + 1}`
    const dir = `${CARTELLA_IMMAGINI}/SER${String(s + 1).padStart(3, '0')}`
    for (let i = 0; i < SLICE_PER_SERIE; i++) {
      const paddingBytes = i < SLICE_HEADER_LUNGO ? 100 * 1024 : undefined
      const percorso = `${dir}/IM${String(i + 1).padStart(5, '0')}`
      if (paddingBytes) disco.headerLungo.add(percorso)
      disco.aggiungiFile(
        percorso,
        istanzaCT({
          studyUID,
          seriesUID,
          seriesNumber: s + 1,
          seriesDescription: `CT serie ${s + 1}`,
          forUID,
          indice: i,
          paddingBytes
        })
      )
    }
  }

  // File di servizio con nome ambiguo (.dat, senza estensione): il filtro per nome non li può
  // escludere, quindi entrano nel denominatore e vanno aperti. Sono la differenza fra "file
  // candidati" e "immagini trovate" che la barra di avanzamento deve dichiarare.
  for (let i = 0; i < N_AMBIGUI; i++) {
    const nome = i % 2 === 0 ? `DATA${String(i).padStart(4, '0')}.dat` : `INDEX${String(i).padStart(4, '0')}`
    disco.aggiungiFile(`${RADICE}/SERVICE/${nome}`, Buffer.alloc(4096, 0x5a))
  }

  // Viewer di corredo: mai aperti, mai contati fra i candidati.
  const estensioni = ['exe', 'dll', 'html', 'txt', 'zip']
  for (let i = 0; i < N_MAI_DICOM; i++) {
    disco.aggiungiFile(
      `${RADICE}/VIEWER/app${String(i).padStart(4, '0')}.${estensioni[i % estensioni.length]}`,
      Buffer.alloc(2048, 0x11)
    )
  }
  disco.aggiungiFile(`${RADICE}/DICOMDIR`, Buffer.alloc(8192, 0x22))

  return disco
}

const disco = costruisciDisco()

/** n percorsi di immagini sparsi su tutte le serie: il graffio di un CD non sta mai tutto
 *  nello stesso punto dell'indice. */
function settoriGraffiati(n: number): Set<string> {
  const immagini = [...disco.file.keys()].filter((p) => p.startsWith(CARTELLA_IMMAGINI)).sort()
  const passo = Math.floor(immagini.length / n)
  const scelti = new Set<string>()
  for (let i = 0; i < n; i++) scelti.add(path.resolve(immagini[i * passo]))
  return scelti
}

// =================================================================================================
// 4. Esecuzione strumentata di una scansione
// =================================================================================================

interface Traccia {
  lotti: RawInstance[][]
  tempiLotti: number[]
  progressi: ScanProgress[]
  tempiProgressi: number[]
  /** Istante (ms dall'inizio) in cui `total` è diventato noto: prima la barra è indeterminata
   *  e la stima del tempo non può esistere. */
  totalNotoMs: number | null
  durataMs: number
  esito: ScanResult
  /** Lotti arrivati **dopo** che isCancelled() è diventato vero: devono essere zero. */
  lottiDopoCancellazione: number
  msDallaCancellazione: number | null
}

interface OpzioniScansione {
  guasti?: Partial<OpzioniGuasto>
  /** Chiamata a ogni lotto: restituisce true per chiedere la cancellazione. */
  cancellaQuando?: (traccia: { lotti: number; record: number }) => boolean
}

async function esegui(opts: OpzioniScansione = {}): Promise<Traccia> {
  disco.guasti = { ...SENZA_GUASTI, ...opts.guasti }
  disco.azzeraContatori()

  const t0 = Date.now()
  const lotti: RawInstance[][] = []
  const tempiLotti: number[] = []
  const progressi: ScanProgress[] = []
  const tempiProgressi: number[] = []
  let totalNotoMs: number | null = null
  let cancellato = false
  let istanteCancellazione: number | null = null
  let lottiDopoCancellazione = 0
  let recordConsegnati = 0

  const esito = await scanDirectory(RADICE, {
    isCancelled: () => cancellato,
    onProgress: (p) => {
      progressi.push({ ...p })
      tempiProgressi.push(Date.now() - t0)
      if (p.total !== null && totalNotoMs === null) totalNotoMs = Date.now() - t0
    },
    onBatch: (records) => {
      if (cancellato) lottiDopoCancellazione++
      lotti.push(records)
      tempiLotti.push(Date.now() - t0)
      recordConsegnati += records.length
      if (!cancellato && opts.cancellaQuando?.({ lotti: lotti.length, record: recordConsegnati })) {
        cancellato = true
        istanteCancellazione = Date.now()
      }
    }
  })

  return {
    lotti,
    tempiLotti,
    progressi,
    tempiProgressi,
    totalNotoMs,
    durataMs: Date.now() - t0,
    esito,
    lottiDopoCancellazione,
    msDallaCancellazione: istanteCancellazione === null ? null : Date.now() - istanteCancellazione
  }
}

function tutteLeIstanze(t: Traccia): RawInstance[] {
  return t.lotti.flat()
}

const numeri: string[] = []
function misura(riga: string): void {
  numeri.push(riga)
}

// Osservazioni che non sono fallimenti — il comportamento è quello che il codice descrive — ma che si scostano
// da quanto prometteva il progetto del caricamento progressivo. Fallire qui bloccherebbe il collaudo su una
// scelta di progetto; tacerle le farebbe dimenticare.
const avvertenze: string[] = []
function avviso(riga: string): void {
  avvertenze.push(riga)
}

// =================================================================================================
// 5. I casi
// =================================================================================================

test('nessuna istanza persa: la somma dei lotti è esattamente quella attesa', async () => {
  const t = await esegui()
  const istanze = tutteLeIstanze(t)

  assert.equal(
    istanze.length,
    IMMAGINI_ATTESE,
    `attese ${IMMAGINI_ATTESE} istanze nei lotti, arrivate ${istanze.length}`
  )
  assert.equal(t.esito.found, IMMAGINI_ATTESE, 'il contatore found deve coincidere con i lotti')
  assert.equal(t.esito.scanned, CANDIDATI_ATTESI, 'ogni file candidato deve essere stato esaminato')
  assert.equal(t.esito.unreadableFiles, 0)
  assert.equal(t.esito.unreadableDirs, 0)
  assert.equal(t.esito.cancelled, false)

  const uid = new Set(istanze.map((i) => i.sopInstanceUID))
  assert.equal(uid.size, IMMAGINI_ATTESE, 'nessuna istanza consegnata due volte')
  assert.ok(
    istanze.every((i) => !!i.rows && !!i.columns && i.sopInstanceUID !== undefined),
    'ogni record consegnato deve avere i tag essenziali'
  )

  // Le slice con header oltre i 64 KB devono esserci tutte: se la risalita alle sonde
  // successive si rompesse, sparirebbero senza alcun segnale.
  const conHeaderLungo = istanze.filter((i) => /IM0000[12]$/.test(i.filePath))
  assert.equal(
    conHeaderLungo.length,
    N_SERIE * SLICE_HEADER_LUNGO,
    'le slice con header oltre la prima sonda devono essere state recuperate'
  )

  // Il filtro per nome deve aver risparmiato le aperture del viewer di corredo.
  assert.equal(
    disco.aperture >= CANDIDATI_ATTESI && disco.aperture < CANDIDATI_ATTESI + N_MAI_DICOM,
    true,
    `aperture ${disco.aperture}: gli ${N_MAI_DICOM} file del viewer non devono essere aperti`
  )
  misura(`aperture di file: ${disco.aperture} (candidati ${CANDIDATI_ATTESI}, mai aperti ${N_MAI_DICOM} del viewer + DICOMDIR)`)
  misura(`byte letti: ${(disco.bytesLetti / 1024 / 1024).toFixed(1)} MB`)
})

test('denominatore: total conta i candidati, non i file del disco, e non cambia più', async () => {
  const t = await esegui()
  const conTotal = t.progressi.filter((p) => p.total !== null)
  assert.ok(conTotal.length > 0, 'il denominatore deve diventare noto prima della fine')

  const valori = new Set(conTotal.map((p) => p.total))
  assert.equal(valori.size, 1, `total è cambiato nel tempo: ${[...valori].join(', ')}`)
  assert.equal(
    conTotal[0].total,
    CANDIDATI_ATTESI,
    'il denominatore deve escludere il viewer di corredo e il DICOMDIR'
  )

  // Prima che il cammino sia finito il denominatore non esiste: la barra resta indeterminata
  // invece di inventarne uno.
  const indiceSvolta = t.progressi.findIndex((p) => p.total !== null)
  assert.ok(
    t.progressi.slice(0, indiceSvolta).every((p) => p.total === null),
    'total non deve comparire e sparire'
  )

  const ultimo = t.progressi[t.progressi.length - 1]
  assert.equal(ultimo.done, true, "l'ultimo avanzamento deve dichiarare done")
  assert.equal(
    ultimo.scanned,
    ultimo.total,
    'a fine scansione il denominatore deve valere quanto i file davvero esaminati'
  )
})

test('contatori di avanzamento monotoni', async () => {
  const t = await esegui({ guasti: { openDelayMs: 1 } })
  let scanned = -1
  let found = -1
  let unreadable = -1
  for (const p of t.progressi) {
    assert.ok(p.scanned >= scanned, `scanned è tornato indietro: ${scanned} → ${p.scanned}`)
    assert.ok(p.found >= found, `found è tornato indietro: ${found} → ${p.found}`)
    assert.ok(p.unreadable >= unreadable, `unreadable è tornato indietro`)
    assert.ok(p.found <= p.scanned, 'le immagini trovate non possono superare i file esaminati')
    scanned = p.scanned
    found = p.found
    unreadable = p.unreadable
  }
  assert.ok(t.progressi.length >= 10, `pochi eventi di avanzamento: ${t.progressi.length}`)
})

test('flusso: molti lotti e il primo molto prima della fine (lettore ottico simulato)', async () => {
  // 12 ms per apertura: due ordini di grandezza sotto un lettore vero, quanto basta perché la
  // scansione duri secondi e il comportamento progressivo si veda davvero.
  const t = await esegui({ guasti: { openDelayMs: 12 } })
  assert.equal(tutteLeIstanze(t).length, IMMAGINI_ATTESE, 'la latenza non deve perdere istanze')

  assert.ok(t.lotti.length >= 10, `attesi molti lotti, arrivati ${t.lotti.length}`)
  const primo = t.tempiLotti[0]
  // Il limite si ricava dai parametri della simulazione invece di restare un numero magico.
  // Il cammino DFS incontra i 300 file di servizio di SERVICE/ prima delle immagini, e sono
  // aperture che non producono record: con `concurrency` worker a 12 ms per apertura costano
  // (300 / concurrency) × 12 ms prima che esista un primo record, più i 250 ms del timer del
  // lotto. Portando i worker da 16 a 4 (stesso tempo totale, ma un'immagine chiesta durante la scansione
  // si legge molto prima) quel tratto passa da ~225 ms a ~900 ms: il limite di un secondo scritto qui in
  // origine era misurato a sedici.
  const apertureACuoto = (N_AMBIGUI / CONCURRENCY_ATTESA) * 12
  const limite = apertureACuoto + BATCH_MAX_WAIT_ATTESO + 400
  assert.ok(
    primo < limite,
    `il primo lotto è arrivato a ${primo} ms, oltre il limite ricavato di ${Math.round(limite)} ms`
  )
  assert.ok(
    t.durataMs / primo >= 3,
    `il primo lotto è arrivato a ${primo} ms su ${t.durataMs} ms totali: non è vero flusso`
  )
  // La promessa del progetto del caricamento progressivo era assoluta ("prima serie visibile entro
  // ~1 secondo"): su questo disco simulato non è più vera, e va detto invece che sparire dietro
  // una soglia allargata. Sul disco vero la domanda non si pone più — con il DICOMDIR la
  // sidebar è completa in pochi secondi senza aprire quasi nulla — ma senza DICOMDIR si ricade
  // qui, e allora questo è il comportamento.
  if (primo >= 1000) {
    avviso(
      `il primo lotto arriva a ${primo} ms, oltre il secondo dichiarato dal piano del caricamento ` +
        `progressivo: con ${CONCURRENCY_ATTESA} worker (erano 16) le ${N_AMBIGUI} aperture inutili ` +
        `che precedono le immagini nel cammino DFS costano ~${Math.round(apertureACuoto)} ms. ` +
        `Senza DICOMDIR è il prezzo della mediana per singola lettura scesa 4,5 volte.`
    )
  }
  assert.ok(t.lotti.every((l) => l.length > 0), 'nessun lotto vuoto')

  const rapporto = (t.durataMs / Math.max(1, primo)).toFixed(1)
  misura(
    `scansione simulata (12 ms per apertura): ${t.lotti.length} lotti, ` +
      `primo lotto a ${primo} ms su ${t.durataMs} ms totali (1/${rapporto} della scansione)`
  )
  const frazioneDenominatore = (t.totalNotoMs ?? 0) / t.durataMs
  misura(
    `denominatore noto a ${t.totalNotoMs} ms su ${t.durataMs} ms ` +
      `(${Math.round(frazioneDenominatore * 100)}% della scansione)`
  )
  // Il progetto del caricamento progressivo dà il denominatore per "disponibile appena il produttore ha finito di
  // camminare — tipicamente sotto il secondo". È quello che succede da quando la coda dei
  // percorsi è stata allargata a 20000: con una coda stretta il produttore restava fermo sulla
  // push finché i worker non consumavano, e su un disco grande e lento il cammino finiva quasi
  // insieme alla scansione. Finché total resta null la barra è indeterminata e la stima del
  // tempo non può nemmeno partire, quindi questa soglia va sorvegliata.
  if (frazioneDenominatore > 0.25) {
    avviso(
      `il denominatore della barra arriva al ${Math.round(frazioneDenominatore * 100)}% della ` +
        `scansione (${t.totalNotoMs} ms su ${t.durataMs} ms), non "sotto il secondo" come dice ` +
        `il piano §5.1: qualcosa sta di nuovo bloccando il produttore (la capacità della coda ` +
        `dei percorsi è il primo sospetto). Per quasi tutta la scansione la barra resta ` +
        `indeterminata e la stima del tempo assente.`
    )
  }
})

test('cancellazione: nessun lotto dopo lo stop e ritorno entro poche centinaia di ms', async () => {
  const t = await esegui({
    guasti: { openDelayMs: 12 },
    cancellaQuando: ({ lotti }) => lotti >= 3
  })

  assert.equal(t.esito.cancelled, true, 'la scansione deve dichiararsi annullata')
  assert.equal(t.lottiDopoCancellazione, 0, 'nessun lotto deve oltrepassare la cancellazione')
  assert.ok(
    (t.msDallaCancellazione as number) < 500,
    `la scansione ha impiegato ${t.msDallaCancellazione} ms a fermarsi (atteso < 500)`
  )
  assert.ok(
    t.esito.scanned < CANDIDATI_ATTESI,
    'annullata a metà, non deve aver esaminato tutto il disco'
  )
  // Il residuo del batcher va buttato, non consegnato: altrimenti dopo "Chiudi" tornerebbero in
  // sidebar le immagini del paziente appena chiuso. L'invariante è quella dell'asserzione qui
  // sopra (nessun lotto dopo lo stop); qui si controlla che i record trovati e non consegnati
  // siano davvero rimasti indietro, cioè che il residuo esistesse e sia stato buttato.
  assert.ok(
    tutteLeIstanze(t).length <= t.esito.found,
    'non si possono consegnare più istanze di quante ne siano state trovate'
  )
  // Il residuo si misura e si dichiara, non si pretende: il batcher svuota da solo ogni 250 ms,
  // quindi al momento dello stop può benissimo essere vuoto. L'invariante che conta — nessun
  // lotto dopo lo stop — è quella dell'asserzione precedente.
  numeri.push(
    `residuo buttato alla cancellazione: ${t.esito.found - tutteLeIstanze(t).length} istanze trovate e non consegnate`
  )
  misura(
    `cancellazione: ferma dopo ${t.msDallaCancellazione} ms, ` +
      `${t.esito.scanned}/${CANDIDATI_ATTESI} file esaminati, ${t.lottiDopoCancellazione} lotti oltre lo stop`
  )
})

test('cancellazione immediata: si ferma prima ancora del primo lotto', async () => {
  disco.guasti = { ...SENZA_GUASTI, openDelayMs: 12 }
  disco.azzeraContatori()
  let annullata = false
  const t0 = Date.now()
  const timer = setTimeout(() => {
    annullata = true
  }, 60)
  const lotti: RawInstance[][] = []
  const esito = await scanDirectory(RADICE, {
    isCancelled: () => annullata,
    onProgress: () => undefined,
    onBatch: (r) => lotti.push(r)
  })
  clearTimeout(timer)
  const durata = Date.now() - t0

  assert.equal(esito.cancelled, true)
  assert.equal(lotti.length, 0, 'annullata prima del primo flush: nessun lotto')
  assert.ok(durata < 600, `ritorno in ${durata} ms (atteso < 600)`)
  misura(`cancellazione immediata (a 60 ms): ritorno a ${durata} ms, ${esito.scanned} file esaminati`)
})

test('letture corte: nessuna immagine sparisce in silenzio', async () => {
  // 256 byte per read su header da ~1 KB e da ~100 KB: il ciclo di readPrefix deve ricomporre
  // il buffer. Il codice che ignorava bytesRead qui perdeva serie intere.
  const t = await esegui({
    guasti: { maxReadBytes: 256, soloSotto: CARTELLA_IMMAGINI }
  })
  assert.equal(
    tutteLeIstanze(t).length,
    IMMAGINI_ATTESE,
    `letture da 256 byte: attese ${IMMAGINI_ATTESE} immagini, arrivate ${tutteLeIstanze(t).length}`
  )
  assert.equal(t.esito.unreadableFiles, 0)
  misura(`letture corte (256 byte): ${t.esito.found} immagini su ${IMMAGINI_ATTESE}, ${disco.letture} read`)
})

test('EIO intermittenti al 2%: i ritentativi li assorbono tutti', async () => {
  const t = await esegui({
    guasti: { eioRate: 0.02, soloSotto: CARTELLA_IMMAGINI, seed: 20260824 }
  })
  assert.ok(disco.eioIniettati > 0, 'il guasto non ha morso: test inutile')
  assert.equal(
    t.esito.found,
    IMMAGINI_ATTESE,
    `con il 2% di EIO le immagini devono esserci tutte, trovate ${t.esito.found}`
  )
  assert.equal(t.esito.unreadableFiles, 0)
  misura(`EIO 2%: ${disco.eioIniettati} letture fallite, ${t.esito.found}/${IMMAGINI_ATTESE} immagini recuperate`)
})

test('settori graffiati: quello che si perde viene dichiarato, non taciuto', async () => {
  const graffiati = settoriGraffiati(40)
  const t = await esegui({
    guasti: { settoriGraffiati: graffiati, soloSotto: CARTELLA_IMMAGINI }
  })
  const perse = IMMAGINI_ATTESE - t.esito.found
  assert.equal(perse, graffiati.size, `attese ${graffiati.size} immagini perse, perse ${perse}`)
  assert.equal(
    t.esito.found + t.esito.unreadableFiles,
    IMMAGINI_ATTESE,
    `${perse} immagini perse ma ${t.esito.unreadableFiles} dichiarate illeggibili: la differenza ` +
      `sparirebbe in silenzio e l'utente scambierebbe una serie monca per una serie corta`
  )
  assert.equal(tutteLeIstanze(t).length, t.esito.found)
  misura(
    `settori graffiati: ${perse} immagini perse, tutte dichiarate illeggibili ` +
      `(${t.esito.unreadableFiles}), ${t.esito.found}/${IMMAGINI_ATTESE} indicizzate`
  )
})

test('file troncati: il magic c\'è ma l\'header no, e va dichiarato', async () => {
  // Un file che si dichiara DICOM e finisce prima dei tag essenziali non solleva alcun errore
  // di I/O: la lettura restituisce semplicemente EOF. Prima veniva scartato in silenzio come
  // se non fosse un DICOM, ed è il caso del CD masterizzato male o del settore finale rovinato.
  const troncati = settoriGraffiati(25)
  const t = await esegui({ guasti: { troncati, soloSotto: CARTELLA_IMMAGINI } })
  const perse = IMMAGINI_ATTESE - t.esito.found
  assert.equal(perse, troncati.size, `attese ${troncati.size} immagini perse, perse ${perse}`)
  assert.equal(
    t.esito.found + t.esito.unreadableFiles,
    IMMAGINI_ATTESE,
    `${perse} immagini troncate ma ${t.esito.unreadableFiles} dichiarate illeggibili: la ` +
      `differenza sparirebbe in silenzio`
  )
  misura(
    `file troncati: ${perse} persi, ${t.esito.unreadableFiles} dichiarati illeggibili, ` +
      `${t.esito.found}/${IMMAGINI_ATTESE} indicizzate`
  )
})

test('troncati prima del magic: nemmeno qui si può perdere in silenzio', async () => {
  // Il caso gemello del precedente, e quello che sfuggiva. Se la lettura finisce **prima** dei
  // 132 byte del preambolo, lo scanner non fa nemmeno in tempo a vedere il magic: non può dire
  // che cosa fosse quel file. Ma `stat` aveva dichiarato una dimensione ben più grande, quindi
  // qualcosa è andato storto nella lettura, e con esso può essersene andata un'immagine dello
  // studio. Prima usciva con `corrupt: false` — il flag `part10` viene assegnato solo dopo il
  // controllo — e il file svaniva dall'indice senza comparire fra gli illeggibili: esattamente
  // la serie corta scambiata per una serie breve che questo collaudo esiste per impedire.
  const troncati = settoriGraffiati(25)
  const t = await esegui({
    guasti: { troncati, troncaA: 100, soloSotto: CARTELLA_IMMAGINI }
  })
  const perse = IMMAGINI_ATTESE - t.esito.found
  assert.equal(perse, troncati.size, `attese ${troncati.size} immagini perse, perse ${perse}`)
  assert.equal(
    t.esito.found + t.esito.unreadableFiles,
    IMMAGINI_ATTESE,
    `${perse} immagini troncate sotto i 132 byte ma ${t.esito.unreadableFiles} dichiarate ` +
      `illeggibili: la differenza sparirebbe in silenzio`
  )
  misura(
    `troncati a 100 byte (prima del magic): ${perse} persi, ` +
      `${t.esito.unreadableFiles} dichiarati illeggibili`
  )
})

test('letture corte + EIO transitori insieme: niente sparisce in silenzio', async () => {
  // È la combinazione peggiore, ed è quella che il collaudo ha usato per far emergere un
  // limite del ritentativo: `withIoRetry` riprova l'**intero file** (stat + apertura + tutte
  // le sonde), non la singola lettura. Con letture da 512 byte un header da 100 KB costa
  // centinaia di read, e basta che una qualsiasi fallisca perché il tentativo intero riparta
  // da zero: la probabilità di perdere il file cresce col numero di letture, non col tasso di
  // errore del supporto. I file grandi diventano così molto più fragili dei piccoli.
  // L'invariante che il test difende resta però quella che conta per l'utente: ogni immagine
  // mancante deve comparire fra gli illeggibili dichiarati in barra di stato.
  const t = await esegui({
    guasti: { maxReadBytes: 512, eioRate: 0.03, soloSotto: CARTELLA_IMMAGINI, seed: 99 }
  })
  assert.equal(
    t.esito.found + t.esito.unreadableFiles,
    IMMAGINI_ATTESE,
    'ogni immagine deve essere o trovata o dichiarata illeggibile'
  )
  assert.equal(tutteLeIstanze(t).length, t.esito.found, 'i lotti devono contenere tutto il found')

  const consegnati = new Set(tutteLeIstanze(t).map((i) => i.filePath))
  const perse = [...disco.file.keys()].filter(
    (p) => p.startsWith(CARTELLA_IMMAGINI) && !consegnati.has(p)
  )
  const perseHeaderLungo = perse.filter((p) => disco.headerLungo.has(p)).length
  misura(
    `letture corte (512 byte) + EIO 3%: ${perse.length} immagini perse su ${IMMAGINI_ATTESE}, ` +
      `tutte dichiarate illeggibili; di queste ${perseHeaderLungo} su ${disco.headerLungo.size} ` +
      `hanno l'header oltre la prima sonda (il ritentativo è per file, non per lettura)`
  )
})

test('cartella illeggibile: conta come perdita, non come cartella vuota', async () => {
  // Il disco finto è già installato: si avvolge la sua readdir, non quella vera di node:fs.
  const readdirFinta = fsp.readdir
  const rotta = path.resolve(`${CARTELLA_IMMAGINI}/SER003`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(fsp as any).readdir = async (dir: string, opzioni: unknown): Promise<unknown> => {
    if (path.resolve(dir) === rotta) throw erroreIO('EIO', 'unreadable directory')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (readdirFinta as any)(dir, opzioni)
  }
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()

  const lotti: RawInstance[][] = []
  let esito: ScanResult
  try {
    esito = await scanDirectory(RADICE, {
      isCancelled: () => false,
      onProgress: () => undefined,
      onBatch: (r) => lotti.push(r)
    })
  } finally {
    fsp.readdir = readdirFinta
  }

  assert.equal(esito.unreadableDirs, 1, 'una cartella persa su un CD è una serie intera persa')
  assert.equal(
    esito.found,
    IMMAGINI_ATTESE - SLICE_PER_SERIE,
    'le altre serie devono essere tutte lì'
  )
  assert.equal(lotti.flat().length, esito.found)
  misura(`cartella illeggibile: 1 dichiarata, ${esito.found} immagini sulle altre serie`)
})

test('eccezione senza code: contata fra gli illeggibili e denunciata sul registro', async () => {
  // Un'eccezione priva di `code` non viene da `fs`: è un difetto nostro. Contarla fra gli
  // illeggibili resta giusto (l'immagine non c'è, va dichiarata), ma fino a ieri finiva lì:
  // in barra di stato compariva "1 file illeggibile" e la colpa andava al CD, mentre il guasto
  // era nel codice e non lasciava traccia da nessuna parte. Qui si verificano entrambe le cose.
  const statFinta = fsp.stat
  const rotto = path.resolve(`${CARTELLA_IMMAGINI}/SER001/IM00007`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(fsp as any).stat = async (percorso: string): Promise<unknown> => {
    if (path.resolve(percorso) === rotto) throw new Error('difetto applicativo, non del supporto')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (statFinta as any)(percorso)
  }
  const errorVero = console.error
  const righeErrore: string[] = []
  console.error = (...args: unknown[]): void => {
    righeErrore.push(args.map((a) => String(a)).join(' '))
  }
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()

  const lotti: RawInstance[][] = []
  let esito: ScanResult
  try {
    esito = await scanDirectory(RADICE, {
      isCancelled: () => false,
      onProgress: () => undefined,
      onBatch: (r) => lotti.push(r)
    })
  } finally {
    fsp.stat = statFinta
    console.error = errorVero
  }

  assert.equal(esito.unreadableFiles, 1, "l'immagine persa va dichiarata comunque")
  assert.equal(esito.found, IMMAGINI_ATTESE - 1, 'tutte le altre devono esserci')
  const denuncia = righeErrore.find((r) => r.includes('SCAN: eccezione non I/O'))
  assert.ok(denuncia, `nessun console.error per l'eccezione senza codice: ${righeErrore.length} righe`)
  assert.ok(
    (denuncia as string).includes(rotto) || righeErrore.some((r) => r.includes('IM00007')),
    'la denuncia deve dire su quale file è successo'
  )
  misura(
    `eccezione senza code: 1 illeggibile dichiarato, ${esito.found} immagini indicizzate, ` +
      `${righeErrore.length} riga/e di denuncia sul registro`
  )
})


// =================================================================================================
// 5. Percorso DICOMDIR
//    Sul lettore ottico il costo è il numero di file che la testina deve raggiungere: aprire i
//    2300 candidati di questo disco finto, o leggere un indice e poi un file per serie, sono due
//    ordini di grandezza diversi. Qui si verifica l'unica cosa che conta davvero: che le due
//    strade producano lo **stesso indice**, e che tutto ciò che la strada corta non trova venga
//    dichiarato invece che perso.
// =================================================================================================

const PERCORSO_DICOMDIR = `${RADICE}/DICOMDIR`

/** Firma dell'indice: serie, e per ognuna i SOPInstanceUID ordinati. È l'oracolo del confronto. */
function firmaIndice(istanze: RawInstance[]): Map<string, string[]> {
  const perSerie = new Map<string, string[]>()
  for (const rec of istanze) {
    const uid = rec.seriesInstanceUID ?? '?'
    if (!perSerie.has(uid)) perSerie.set(uid, [])
    ;(perSerie.get(uid) as string[]).push(rec.sopInstanceUID ?? '?')
  }
  for (const lista of perSerie.values()) lista.sort()
  return perSerie
}

/**
 * Costruisce un DICOMDIR che descrive le immagini di questo disco finto. `ometti` lascia fuori
 * file che sul disco ci sono (li deve trovare la verifica del DICOMDIR); `fantasma` referenzia file che
 * sul disco non ci sono (vanno dichiarati fra gli illeggibili, mai taciuti).
 */
function dicomdirDelDisco({
  ometti = new Set<string>(),
  fantasma = [] as string[],
  /** Record aggiunti alla prima serie così come sono (referti SR, per esempio). */
  extra = [] as Array<Record<string, unknown>>
} = {}): Buffer {
  const serie = []
  for (let s = 0; s < N_SERIE; s++) {
    const seriesUID = `${UID_ROOT}.10.${s + 1}`
    const cartella = `SER${String(s + 1).padStart(3, '0')}`
    const files = []
    for (let i = 0; i < SLICE_PER_SERIE; i++) {
      const nome = `IM${String(i + 1).padStart(5, '0')}`
      if (ometti.has(`${CARTELLA_IMMAGINI}/${cartella}/${nome}`)) continue
      files.push({
        path: ['IMAGES', cartella, nome],
        sopClassUID: CT_SOP,
        sopInstanceUID: `${seriesUID}.${i + 1}`,
        transferSyntaxUID: EXPLICIT_LE,
        instanceNumber: i + 1
      })
    }
    if (s === 0) {
      files.push(...extra)
      for (const nome of fantasma) {
        files.push({
          path: ['IMAGES', cartella, nome],
          sopClassUID: CT_SOP,
          sopInstanceUID: `${seriesUID}.fantasma.${nome}`,
          transferSyntaxUID: EXPLICIT_LE,
          instanceNumber: 9000
        })
      }
    }
    serie.push({ uid: seriesUID, number: s + 1, modality: 'CT', files })
  }
  return buildDicomdir({
    fileSetId: 'FINTO',
    patients: [
      {
        name: 'FINTO^DISCO',
        id: 'FD001',
        studies: [
          { uid: `${UID_ROOT}.1`, date: '20260824', accession: 'ACC-BIG', series: serie }
        ]
      }
    ]
  })
}

/** Esegue una scansione con un DICOMDIR sul disco, e lo toglie comunque alla fine. */
async function eseguiConDicomdir(
  dicomdir: Buffer,
  opts: OpzioniScansione = {}
): Promise<Traccia> {
  disco.aggiungiFile(PERCORSO_DICOMDIR, dicomdir)
  try {
    return await esegui(opts)
  } finally {
    disco.rimuoviFile(PERCORSO_DICOMDIR)
  }
}

test('DICOMDIR: stesso indice della scansione completa, con due ordini di grandezza di aperture in meno', async () => {
  const completa = await esegui()
  const apertureComplete = disco.aperture
  const rapida = await eseguiConDicomdir(dicomdirDelDisco())

  assert.equal(rapida.esito.usedDicomdir, true, 'con un DICOMDIR valido va usato il percorso rapido')
  assert.deepEqual(
    firmaIndice(tutteLeIstanze(rapida)),
    firmaIndice(tutteLeIstanze(completa)),
    "l'indice dal DICOMDIR deve coincidere con quello della scansione completa: serie e SOPInstanceUID"
  )
  assert.equal(rapida.esito.found, completa.esito.found, 'stesso numero di istanze consegnate')
  assert.equal(rapida.esito.unreadableFiles, 0, 'niente da dichiarare: il DICOMDIR è esatto')

  // Le aperture sono la metrica vera: un campione per serie e il DICOMDIR, nient'altro. I 300
  // file di servizio non elencati stanno in `SERVICE/`, una cartella di primo livello dove il
  // DICOMDIR non ha file, e hanno nomi che potrebbero essere DICOM (.dat, senza estensione):
  // sono oltre la soglia dei 50 possibili, quindi la verifica non li apre e si dichiara
  // parziale. Prima li sondava tutti.
  const attese = N_SERIE + 1 // +1 = il DICOMDIR stesso
  assert.equal(
    disco.aperture,
    attese,
    `aperture ${disco.aperture}: attese ${attese}, non ${apertureComplete}`
  )
  assert.equal(rapida.esito.uncheckedFiles, N_AMBIGUI, 'i file di servizio non controllati, dichiarati')
  assert.deepEqual(rapida.esito.uncheckedFolders, ['SERVICE'])
  misura(
    `DICOMDIR: ${disco.aperture} aperture contro ${apertureComplete} della scansione completa ` +
      `(${(apertureComplete / Math.max(1, disco.aperture)).toFixed(1)}× in meno), stesso indice`
  )
})

test('DICOMDIR: la geometria è di un campione per serie, mai inventata per le altre', async () => {
  const t = await eseguiConDicomdir(dicomdirDelDisco())
  const perSerie = new Map<string, RawInstance[]>()
  for (const rec of tutteLeIstanze(t)) {
    const uid = rec.seriesInstanceUID as string
    if (!perSerie.has(uid)) perSerie.set(uid, [])
    ;(perSerie.get(uid) as RawInstance[]).push(rec)
  }
  assert.equal(perSerie.size, N_SERIE)
  for (const [uid, istanze] of perSerie) {
    const conHeader = istanze.filter((r) => r.fromHeader !== false)
    assert.equal(conHeader.length, 1, `serie ${uid}: un solo header di campione letto davvero`)
    assert.ok(conHeader[0].rows && conHeader[0].columns, 'il campione porta la geometria vera')
    for (const rec of istanze) {
      if (rec.fromHeader !== false) continue
      // Il punto delicato di tutto il percorso DICOMDIR: un record senza header non deve dichiarare una
      // geometria assente, o il provider dei metadati spegnerebbe quello del loader — che la
      // geometria ce l'ha, perché ha in mano il file.
      assert.equal(rec.rows, undefined, 'nessuna geometria inventata per le istanze non lette')
      assert.equal(rec.imagePositionPatient, undefined)
      assert.equal(rec.pixelSpacing, undefined)
      // La descrizione della serie invece sì: è di serie, e il DICOMDIR non ce l'ha.
      assert.ok(rec.seriesDescription, 'la descrizione va propagata dal campione a tutta la serie')
    }
  }
  misura('DICOMDIR: 1 header di campione per serie, 0 geometrie inventate sulle altre istanze')
})

test('DICOMDIR che elenca un file assente: dichiarato, non taciuto', async () => {
  const t = await eseguiConDicomdir(dicomdirDelDisco({ fantasma: ['IM99998', 'IM99999'] }))
  assert.equal(t.esito.usedDicomdir, true)
  assert.equal(
    t.esito.unreadableFiles,
    2,
    'i file promessi dal DICOMDIR e assenti sul disco vanno dichiarati'
  )
  misura('DICOMDIR con 2 file inesistenti: 2 dichiarati illeggibili, indice per il resto intatto')
})

test('file presenti sul disco e non elencati nel DICOMDIR: sondati, non persi', async () => {
  // Un DICOMDIR che dimentica un pezzo di serie è il caso peggiore: senza la verifica del DICOMDIR quelle
  // immagini sparirebbero dall'indice, ed è esattamente ciò che questo progetto non tollera.
  const dimenticate = new Set<string>()
  for (let i = 0; i < 30; i++) {
    dimenticate.add(`${CARTELLA_IMMAGINI}/SER002/IM${String(i + 1).padStart(5, '0')}`)
  }
  const t = await eseguiConDicomdir(dicomdirDelDisco({ ometti: dimenticate }))
  assert.equal(t.esito.usedDicomdir, true)
  assert.equal(
    tutteLeIstanze(t).length,
    IMMAGINI_ATTESE,
    'le immagini non elencate devono comunque finire nell\'indice'
  )
  assert.equal(t.esito.unreadableFiles, 0, 'non sono perdite: sono state trovate e lette')
  misura(`DICOMDIR incompleto (30 immagini non elencate): ${t.esito.found}/${IMMAGINI_ATTESE} indicizzate`)
})

test('DICOMDIR illeggibile o corrotto: si ricade sulla scansione completa senza perdere nulla', async () => {
  const corrotto = await eseguiConDicomdir(Buffer.alloc(8192, 0x37))
  assert.equal(corrotto.esito.usedDicomdir, false, 'byte casuali non sono un indice')
  assert.equal(
    tutteLeIstanze(corrotto).length,
    IMMAGINI_ATTESE,
    'il ripiego è la scansione di sempre: nessuna immagine persa'
  )

  // Part10 valido, ma con la sequenza di direttorio vuota: interpretabile e inutile.
  const vuoto = await eseguiConDicomdir(buildDicomdir({ fileSetId: 'VUOTO', patients: [] }))
  assert.equal(vuoto.esito.usedDicomdir, false)
  assert.equal(tutteLeIstanze(vuoto).length, IMMAGINI_ATTESE)
  misura('DICOMDIR corrotto e DICOMDIR vuoto: ripiego sulla scansione completa, 2000/2000 immagini')
})

test('DICOMDIR che scrive i percorsi in maiuscolo su un disco in minuscolo', async () => {
  // Windows e macOS non distinguono maiuscole e minuscole, e i produttori di CD non sono
  // coerenti. Confrontando alla lettera, la verifica del DICOMDIR direbbe che **tutti** i file elencati
  // mancano e che tutti quelli sul disco sono in eccesso: niente vantaggio dal DICOMDIR e
  // migliaia di illeggibili inventati.
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    misura('confronto insensibile alle maiuscole: non applicabile su questa piattaforma')
    return
  }
  const dicomdir = dicomdirDelDisco()
  // Si riscrive lo stesso indice con i percorsi in maiuscolo: gli stessi file, scritti diversi.
  const maiuscolo = buildDicomdir({
    fileSetId: 'MAIUSCOLO',
    patients: [
      {
        name: 'FINTO^DISCO',
        id: 'FD001',
        studies: [
          {
            uid: `${UID_ROOT}.1`,
            date: '20260824',
            accession: 'ACC-BIG',
            series: Array.from({ length: N_SERIE }, (_, s) => ({
              uid: `${UID_ROOT}.10.${s + 1}`,
              number: s + 1,
              modality: 'CT',
              files: Array.from({ length: SLICE_PER_SERIE }, (_, i) => ({
                path: ['images', `ser${String(s + 1).padStart(3, '0')}`, `im${String(i + 1).padStart(5, '0')}`],
                sopClassUID: CT_SOP,
                sopInstanceUID: `${UID_ROOT}.10.${s + 1}.${i + 1}`,
                transferSyntaxUID: EXPLICIT_LE,
                instanceNumber: i + 1
              }))
            }))
          }
        ]
      }
    ]
  })
  assert.notEqual(dicomdir.length, 0)
  const t = await eseguiConDicomdir(maiuscolo)
  assert.equal(t.esito.usedDicomdir, true)
  assert.equal(t.esito.unreadableFiles, 0, 'nessun illeggibile inventato dal solo cambio di caso')
  assert.equal(
    tutteLeIstanze(t).length,
    IMMAGINI_ATTESE,
    'gli stessi file scritti con maiuscole diverse restano gli stessi file'
  )
  misura('DICOMDIR in maiuscolo su disco in minuscolo: 0 illeggibili inventati, indice completo')
})

test('DICOMDIR con percorsi che escono dalla radice: rifiutati dal contenimento', async () => {
  // Un DICOMDIR malformato — o malevolo — non deve poter far leggere file fuori dal disco.
  const dicomdir = buildDicomdir({
    fileSetId: 'CATTIVO',
    patients: [
      {
        name: 'X',
        id: 'X',
        studies: [
          {
            uid: `${UID_ROOT}.1`,
            series: [
              {
                uid: `${UID_ROOT}.10.1`,
                number: 1,
                modality: 'CT',
                files: [
                  { path: ['..', '..', 'etc', 'passwd'], sopInstanceUID: 'fuori.1' },
                  { path: ['IMAGES', 'SER001', 'IM00001'], sopInstanceUID: `${UID_ROOT}.10.1.1` }
                ]
              }
            ]
          }
        ]
      }
    ]
  })
  const t = await eseguiConDicomdir(dicomdir)
  const percorsi = tutteLeIstanze(t).map((r) => r.filePath)
  assert.ok(
    percorsi.every((f) => path.resolve(f).startsWith(path.resolve(RADICE))),
    'nessun percorso deve uscire dalla radice autorizzata'
  )
  misura('DICOMDIR con percorso `../../etc/passwd`: rifiutato dal contenimento, il resto indicizzato')
})

// =================================================================================================
// 6. Verifica mirata, disco perso, sonde che continuano
//    Ogni caso è stato provato anche rosso, con la correzione disattivata.
// =================================================================================================

test('verifica mirata (S1): IHE_PDI, jre e nomi con estensione non si aprono, il DICOM non elencato sì', async () => {
  // Un disco tipico: accanto alle immagini, la cartella del profilo IHE PDI piena di
  // miniature JPEG (fino a 261 s di sole aperture su un disco) e un viewer Java con i file
  // della JRE, molti senza estensione.
  const ihe = `${RADICE}/IHE_PDI`
  const jre = `${RADICE}/JRE`
  for (let i = 0; i < 50; i++) disco.aggiungiFile(`${ihe}/THUMBS/T${String(i).padStart(4, '0')}.JPG`, Buffer.alloc(4096, 0x33))
  disco.aggiungiFile(`${ihe}/INDEX.HTM`, Buffer.alloc(2048, 0x33)) // escluso già dal filtro per nome
  // Un file senza estensione dentro IHE_PDI: escluso per la regola (b), non per la (c).
  disco.aggiungiFile(`${ihe}/IMAGES/IM000001`, Buffer.alloc(4096, 0x33))
  for (let i = 0; i < 40; i++) disco.aggiungiFile(`${jre}/LIB/L${String(i).padStart(5, '0')}`, Buffer.alloc(4096, 0x44))
  // Dentro la cartella delle immagini, ma con un'estensione che un file DICOM di CD non ha.
  const anteprima = `${CARTELLA_IMMAGINI}/SER001/ANTEPR.JPG`
  disco.aggiungiFile(anteprima, Buffer.alloc(4096, 0x33))
  // Un'immagine vera che il DICOMDIR dimentica, in una cartella di primo livello dove il
  // DICOMDIR ha file: la rete di sicurezza (la verifica del DICOMDIR) la deve trovare come sempre.
  const dimenticata = `${CARTELLA_IMMAGINI}/EXTRA/IM00001`
  disco.aggiungiFile(
    dimenticata,
    istanzaCT({
      studyUID: `${UID_ROOT}.1`,
      seriesUID: `${UID_ROOT}.10.999`,
      seriesNumber: 999,
      seriesDescription: 'serie dimenticata dal DICOMDIR',
      forUID: `${UID_ROOT}.2`,
      indice: 0
    })
  )
  let t: Traccia
  try {
    t = await eseguiConDicomdir(dicomdirDelDisco())
  } finally {
    disco.rimuoviCartella(ihe)
    disco.rimuoviCartella(jre)
    disco.rimuoviFile(anteprima)
    disco.rimuoviCartella(`${CARTELLA_IMMAGINI}/EXTRA`)
  }
  assert.equal(t.esito.usedDicomdir, true)
  const fuoriPosto = [...disco.percorsiAperti].filter(
    (p) => p.includes('/IHE_PDI/') || p.includes('/JRE/') || p.includes('/SERVICE/') || p.endsWith('.JPG')
  )
  assert.deepEqual(fuoriPosto, [], 'nessuna apertura dove un DICOM di questo disco non può stare')
  assert.ok(disco.percorsiAperti.has(path.resolve(dimenticata)), "l'immagine non elencata va sondata")
  assert.equal(t.esito.found, IMMAGINI_ATTESE + 1, "e deve finire nell'indice")
  assert.equal(disco.aperture, N_SERIE + 1 + 1, 'un campione per serie, il DICOMDIR e la dimenticata')
  assert.equal(t.esito.unreadableFiles, 0, 'gli esclusi non sono illeggibili')
  const d = t.esito.stats.dicomdir
  assert.equal(d?.verificaMancanti, 0, 'né mancanti')
  // Certamente non DICOM: 50 JPEG e 1 senza estensione in IHE_PDI, più l'anteprima JPG.
  assert.equal(d?.verificaEsclusi, 50 + 1 + 1, 'gli esclusi si contano a parte')
  // Possibili DICOM, oltre la soglia dei 50: i 300 di servizio e i 40 della JRE, dichiarati.
  assert.equal(t.esito.uncheckedFiles, N_AMBIGUI + 40, 'verifica parziale dichiarata')
  assert.deepEqual(t.esito.uncheckedFolders, ['SERVICE', 'JRE'])
  misura(
    `verifica mirata: ${disco.aperture} aperture, ${d?.verificaEsclusi} file esclusi dalla sonda ` +
      `[${Object.entries(d?.verificaEsclusiPerCartella ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')}], ` +
      `l'immagine non elencata trovata`
  )
})

test('referto SR elencato nel DICOMDIR (S2): contato come elencato, non risondato', async () => {
  const referto = `${CARTELLA_IMMAGINI}/SER001/SR000001`
  disco.aggiungiFile(referto, Buffer.alloc(4096, 0x55))
  let t: Traccia
  try {
    t = await eseguiConDicomdir(
      dicomdirDelDisco({
        extra: [
          {
            path: ['IMAGES', 'SER001', 'SR000001'],
            recordType: 'SR DOCUMENT',
            sopClassUID: '1.2.840.10008.5.1.4.1.1.88.22',
            sopInstanceUID: `${UID_ROOT}.99.1`,
            transferSyntaxUID: EXPLICIT_LE
          }
        ]
      })
    )
  } finally {
    disco.rimuoviFile(referto)
  }
  assert.equal(t.esito.usedDicomdir, true)
  assert.equal(disco.percorsiAperti.has(path.resolve(referto)), false, 'il referto elencato non si riapre')
  assert.equal(t.esito.stats.dicomdir?.verificaInEccesso, 0, 'e non è "in eccesso"')
  assert.equal(t.esito.stats.dicomdir?.nonImmagine, 1)
  assert.equal(t.esito.unreadableFiles, 0)
  assert.equal(t.esito.found, IMMAGINI_ATTESE)
  misura(`referto SR elencato: 0 aperture sul referto, ${disco.aperture} aperture in tutto`)
})

for (const codice of ['UNKNOWN', 'ENOENT']) {
  test(`radice illeggibile dopo il percorso rapido (S3, ${codice}): disco perso, zero mancanti`, async () => {
    // Un CD reale: DICOMDIR e quattro campioni letti, poi ogni apertura fallita in
    // 0 ms, cartella radice compresa. Il codice vero non è noto (UNKNOWN sul primo file, poi
    // errori senza ritentativi): si provano un codice transitorio e uno "ignorato".
    const readdirFinta = fsp.readdir
    const radice = path.resolve(RADICE)
    let letturaRadice = 0
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(fsp as any).readdir = async (dir: string, opzioni: unknown): Promise<unknown> => {
      // La prima lettura della radice è quella che trova il DICOMDIR: riesce. Poi il disco sparisce.
      if (path.resolve(dir) === radice && ++letturaRadice > 1) throw erroreIO(codice, 'drive gone')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (readdirFinta as any)(dir, opzioni)
    }
    let t: Traccia
    try {
      t = await eseguiConDicomdir(dicomdirDelDisco())
    } finally {
      fsp.readdir = readdirFinta
    }
    assert.equal(t.esito.usedDicomdir, true)
    assert.equal(t.esito.mediaLost, true, 'il disco che smette di rispondere è un evento a sé')
    assert.equal(t.esito.unreadableFiles, 0, 'non "2429 mancanti": i file non si sa se manchino')
    assert.equal(t.esito.unreadableDirs, 0, 'la radice fallita è lo stesso evento, non una perdita in più')
    assert.equal(t.esito.found, IMMAGINI_ATTESE, 'le istanze già indicizzate restano')
    assert.equal(t.esito.stats.dicomdir?.verificaMancanti, undefined, 'confronto non eseguito')
    assert.equal(t.esito.stats.dicomdir?.verificaCartelleFallite, 1)
    assert.equal(t.esito.stats.dirsVisited, 1, 'la radice tentata conta fra le visitate')
    misura(
      `radice illeggibile (${codice}) dopo il DICOMDIR: mediaLost, 0 mancanti, ${t.esito.found} istanze tenute`
    )
  })
}

test('seconda sonda che continua la prima (S4): 512 KB letti, non 64 + 512', async () => {
  // Un header Siemens con il blocco privato CSA da ~100 KB: i tag essenziali stanno oltre la
  // prima sonda. Il file è più grande della seconda, così la seconda si ferma a 512 KB.
  const radice = '/finto/SONDA'
  const file = `${radice}/IM00001`
  const contenuto = Buffer.concat([
    istanzaCT({
      studyUID: `${UID_ROOT}.1`,
      seriesUID: `${UID_ROOT}.10.777`,
      seriesNumber: 777,
      seriesDescription: 'header lungo',
      forUID: `${UID_ROOT}.2`,
      indice: 0,
      paddingBytes: 100 * 1024
    }),
    Buffer.alloc(700 * 1024) // coda del file dopo il pixel data: non si deve leggere
  ])
  disco.aggiungiFile(file, contenuto)
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const diag: FileDiag[] = []
  const lotti: RawInstance[][] = []
  let esito: ScanResult
  try {
    esito = await scanDirectory(radice, {
      isCancelled: () => false,
      onProgress: () => undefined,
      onBatch: (r) => lotti.push(r),
      onFileDiag: (d) => diag.push(d)
    })
  } finally {
    disco.rimuoviCartella(radice)
  }
  assert.equal(esito.found, 1, "l'header lungo non deve far sparire l'immagine")
  assert.equal(lotti.flat()[0].rows, 16)
  assert.equal(diag.length, 1)
  assert.equal(diag[0].probes, 2, 'due sonde')
  assert.equal(disco.bytesLetti, 512 * 1024, 'la seconda sonda legge solo i byte che mancano')
  assert.equal(diag[0].bytesRead, 512 * 1024, 'byte_letti del CSV = byte davvero letti')
  assert.equal(esito.stats.bytesRead, 512 * 1024)
  misura(`seconda sonda che continua: ${disco.bytesLetti / 1024} KB letti su 2 sonde (prima: 576)`)
})

test('serie corta da 10 immagini (S5a): letta per intero dal percorso DICOMDIR', async () => {
  // Il localizer a tre piani di un disco Siemens reale: 10 immagini, nessun marcatore
  // LOCALIZER. Con la soglia a 8 ne usciva un campione e la stima "MPR?"; a 12 si legge tutta e
  // il giudizio vero (orientamenti diversi) arriva già in sidebar.
  const radice = '/finto/CORTA'
  const seriesUID = `${UID_ROOT}.10.555`
  const files = []
  for (let i = 0; i < 10; i++) {
    const nome = `IM${String(i + 1).padStart(5, '0')}`
    disco.aggiungiFile(
      `${radice}/DICOM/${nome}`,
      istanzaCT({ studyUID: `${UID_ROOT}.5`, seriesUID, seriesNumber: 1, seriesDescription: 'localizer', forUID: `${UID_ROOT}.6`, indice: i })
    )
    files.push({ path: ['DICOM', nome], sopClassUID: CT_SOP, sopInstanceUID: `${seriesUID}.${i + 1}`, transferSyntaxUID: EXPLICIT_LE, instanceNumber: i + 1 })
  }
  disco.aggiungiFile(
    `${radice}/DICOMDIR`,
    buildDicomdir({
      fileSetId: 'CORTA',
      patients: [{ name: 'FINTO^CORTO', id: 'FC1', studies: [{ uid: `${UID_ROOT}.5`, series: [{ uid: seriesUID, number: 1, modality: 'CT', files }] }] }]
    })
  )
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const lotti: RawInstance[][] = []
  let esito: ScanResult
  try {
    esito = await scanDirectory(radice, { isCancelled: () => false, onProgress: () => undefined, onBatch: (r) => lotti.push(r) })
  } finally {
    disco.rimuoviCartella(radice)
  }
  assert.equal(esito.usedDicomdir, true)
  const istanze = lotti.flat()
  assert.equal(istanze.length, 10)
  assert.equal(istanze.filter((r) => r.fromHeader !== false).length, 10, 'tutte e dieci con l\'header vero')
  misura(`serie corta da 10 immagini dal DICOMDIR: 10/10 lette per intero (${disco.aperture} aperture)`)
})

/**
 * Il DICOMDIR può dichiarare in 0004,1511 un UID diverso
 * da quello del file. Lo scanner non decide niente: confronta l'header letto con l'indice, lo
 * conta (`uidDiscordanti`) e porta l'UID dell'indice accanto a quello dell'header, così il main
 * sa se l'UID del solo DICOMDIR può essere vincolante per `dicomfs://`.
 */
async function discoConUidDelCampione(radice: string, uidNelDicomdir: (vero: string) => string): Promise<{ esito: ScanResult; istanze: RawInstance[] }> {
  const seriesUID = `${UID_ROOT}.30.1`
  const files = []
  for (let i = 0; i < 20; i++) {
    const nome = `IM${String(i + 1).padStart(5, '0')}`
    disco.aggiungiFile(
      `${radice}/DICOM/${nome}`,
      istanzaCT({ studyUID: `${UID_ROOT}.30`, seriesUID, seriesNumber: 1, seriesDescription: 'uid', forUID: `${UID_ROOT}.31`, indice: i })
    )
    const vero = `${seriesUID}.${i + 1}`
    files.push({ path: ['DICOM', nome], sopClassUID: CT_SOP, sopInstanceUID: i === 0 ? uidNelDicomdir(vero) : vero, transferSyntaxUID: EXPLICIT_LE, instanceNumber: i + 1 })
  }
  disco.aggiungiFile(
    `${radice}/DICOMDIR`,
    buildDicomdir({
      fileSetId: 'UID',
      patients: [{ name: 'FINTO^UID', id: 'FU1', studies: [{ uid: `${UID_ROOT}.30`, series: [{ uid: seriesUID, number: 1, modality: 'CT', files }] }] }]
    })
  )
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const lotti: RawInstance[][] = []
  try {
    const esito = await scanDirectory(radice, { isCancelled: () => false, onProgress: () => undefined, onBatch: (r) => lotti.push(r) })
    return { esito, istanze: lotti.flat() }
  } finally {
    disco.rimuoviCartella(radice)
  }
}

test('DICOMDIR con uno 0004,1511 diverso dall\'UID del campione: contato e portato accanto all\'header', async () => {
  const { esito, istanze } = await discoConUidDelCampione('/finto/UIDSBAGLIATO', () => '1.2.3.sbagliato')
  assert.equal(esito.usedDicomdir, true)
  assert.equal(esito.stats.dicomdir?.uidDiscordanti, 1)
  const campione = istanze.find((r) => r.fromHeader !== false)
  assert.ok(campione, 'il campione letto davvero')
  assert.equal(campione.sopInstanceUIDDicomdir, '1.2.3.sbagliato')
  assert.notEqual(campione.sopInstanceUID, campione.sopInstanceUIDDicomdir)
  assert.equal(istanze.filter((r) => r.fromHeader === false).length, 19, 'le altre dal solo DICOMDIR')
})

test('DICOMDIR coerente con il campione: nessuna discordanza', async () => {
  const { esito, istanze } = await discoConUidDelCampione('/finto/UIDGIUSTO', (vero) => vero)
  assert.equal(esito.stats.dicomdir?.uidDiscordanti, 0)
  const campione = istanze.find((r) => r.fromHeader !== false)
  assert.equal(campione?.sopInstanceUIDDicomdir, campione?.sopInstanceUID)
})

// =================================================================================================
// 7. Controesempi (i casi «rilievo 6, 7, 8»): immagini non elencate fuori dalle cartelle del DICOMDIR,
//    cartelle illeggibili, letture parziali. Ogni caso è stato provato rosso sul codice precedente.
// =================================================================================================

/**
 * Disco minimo con un DICOMDIR che elenca le immagini date (percorsi relativi alla radice) e,
 * sul disco, anche i file `extra`. Restituisce esito e istanze consegnate, e toglie tutto alla fine.
 */
async function discoMinimo(
  radice: string,
  elencate: string[][],
  extra: Array<[relPath: string, contenuto: Buffer]>,
  opzioni: { presentiSulDisco?: boolean } = {}
): Promise<{ esito: ScanResult; istanze: RawInstance[] }> {
  const seriesUID = `${UID_ROOT}.20.1`
  const files = elencate.map((parti, i) => {
    if (opzioni.presentiSulDisco !== false) {
      disco.aggiungiFile(
        `${radice}/${parti.join('/')}`,
        istanzaCT({ studyUID: `${UID_ROOT}.20`, seriesUID, seriesNumber: 1, seriesDescription: 'elencata', forUID: `${UID_ROOT}.21`, indice: i })
      )
    }
    return { path: parti, sopClassUID: CT_SOP, sopInstanceUID: `${seriesUID}.${i + 1}`, transferSyntaxUID: EXPLICIT_LE, instanceNumber: i + 1 }
  })
  for (const [rel, contenuto] of extra) disco.aggiungiFile(`${radice}/${rel}`, contenuto)
  disco.aggiungiFile(
    `${radice}/DICOMDIR`,
    buildDicomdir({
      fileSetId: 'MINIMO',
      patients: [{ name: 'FINTO^MINIMO', id: 'FM1', studies: [{ uid: `${UID_ROOT}.20`, series: [{ uid: seriesUID, number: 1, modality: 'CT', files }] }] }]
    })
  )
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const lotti: RawInstance[][] = []
  try {
    const esito = await scanDirectory(radice, { isCancelled: () => false, onProgress: () => undefined, onBatch: (r) => lotti.push(r) })
    return { esito, istanze: lotti.flat() }
  } finally {
    disco.rimuoviCartella(radice)
  }
}

/** Un'immagine vera che il DICOMDIR non elenca: quella che non deve mai sparire in silenzio. */
function immagineNonElencata(indice: number): Buffer {
  return istanzaCT({ studyUID: `${UID_ROOT}.20`, seriesUID: `${UID_ROOT}.20.9`, seriesNumber: 9, seriesDescription: 'non elencata', forUID: `${UID_ROOT}.21`, indice })
}

for (const dove of ['OTHER/IM2', 'IM2', 'DICOM/IM2.dat']) {
  test(`rilievo 6: immagine vera non elencata in ${dove}, pochi possibili DICOM → sondata e trovata`, async () => {
    // I tre controesempi: fuori dalle cartelle del DICOMDIR, nella radice, con
    // un'estensione ambigua. Con la prima verifica mirata la scansione completa trovava 2
    // immagini e la rapida 1, senza un avviso. Accanto, file certamente non DICOM che non si
    // devono aprire comunque.
    const { esito, istanze } = await discoMinimo('/finto/C6', [['DICOM', 'IM1']], [
      [dove, immagineNonElencata(0)],
      ['IHE_PDI/THUMBS/T0001.JPG', Buffer.alloc(4096, 0x33)],
      ['IHE_PDI/IMAGES/IM000001', Buffer.alloc(4096, 0x33)],
      ['DICOM/ANTEPR.PNG', Buffer.alloc(4096, 0x33)]
    ])
    assert.equal(esito.usedDicomdir, true)
    assert.equal(istanze.length, 2, "l'immagine non elencata deve finire nell'indice")
    assert.equal(esito.uncheckedFiles, 0, 'nessun file lasciato senza controllo')
    const aperti = [...disco.percorsiAperti]
    assert.ok(!aperti.some((p) => p.includes('/IHE_PDI/') || p.endsWith('.PNG')), `aperti fuori posto: ${aperti.join(', ')}`)
    misura(`rilievo 6, ${dove}: 2/2 immagini, ${disco.aperture} aperture, niente IHE_PDI né PNG`)
  })
}

test('rilievo 6: oltre 50 possibili DICOM → non sondati, verifica dichiarata parziale con cartelle', async () => {
  const extra: Array<[string, Buffer]> = [['OTHER/IM2', immagineNonElencata(0)]]
  for (let i = 0; i < 60; i++) extra.push([`OTHER/X${String(i).padStart(4, '0')}`, Buffer.alloc(4096, 0x5a)])
  for (let i = 0; i < 5; i++) extra.push([`TOOLS/T${i}.BIN`, Buffer.alloc(4096, 0x5a)])
  const { esito, istanze } = await discoMinimo('/finto/C6', [['DICOM', 'IM1']], extra)
  assert.equal(istanze.length, 1, 'oltre la soglia i possibili DICOM non si aprono')
  assert.equal(disco.aperture, 2, 'il DICOMDIR e il campione, nient\'altro')
  assert.equal(esito.uncheckedFiles, 66, "ma si dice quanti file non sono stati controllati")
  assert.deepEqual(esito.uncheckedFolders, ['OTHER', 'TOOLS'], 'e dove stanno')
  assert.equal(esito.unreadableFiles, 0, 'non sono illeggibili: la verifica è parziale, non il disco')
  assert.equal(esito.mediaLost, false)
  misura(`rilievo 6, oltre soglia: ${esito.uncheckedFiles} file non controllati in ${esito.uncheckedFolders.join(', ')}, dichiarati`)
})

test('rilievo 7: EACCES su una cartella estranea con DICOMDIR sbagliato → niente disco perso, mancanti tenuti', async () => {
  // DICOMDIR che elenca percorsi inesistenti e una cartella del viewer con accesso negato: la
  // radice si legge, il disco c'è. Prima: `mediaLost` e zero mancanti.
  const radice = path.resolve('/finto/C7')
  const jre = path.join(radice, 'JRE')
  const readdirFinta = fsp.readdir
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(fsp as any).readdir = async (dir: string, opzioni: unknown): Promise<unknown> => {
    if (path.resolve(dir) === jre) throw erroreIO('EACCES', 'permission denied')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (readdirFinta as any)(dir, opzioni)
  }
  let r: { esito: ScanResult; istanze: RawInstance[] }
  try {
    r = await discoMinimo(
      radice,
      [['SBAGLIATA', 'IM1'], ['SBAGLIATA', 'IM2'], ['SBAGLIATA', 'IM3']],
      [['JRE/LIB/RT', Buffer.alloc(4096, 0x44)], ['DICOM/IM1', immagineNonElencata(0)]],
      { presentiSulDisco: false }
    )
  } finally {
    fsp.readdir = readdirFinta
  }
  assert.equal(r.esito.mediaLost, false, 'una cartella negata non è un disco perso')
  assert.equal(r.esito.unreadableFiles, 3, 'i tre file promessi e assenti restano dichiarati')
  assert.equal(r.esito.stats.dicomdir?.verificaMancanti, 3)
  assert.equal(r.esito.unreadableDirs, 0, 'e la cartella negata non è una perdita')
  misura('rilievo 7: EACCES su JRE con DICOMDIR sbagliato → mediaLost falso, 3 mancanti dichiarati')
})

test('rilievo 7: EIO su una cartella che contiene i file elencati → disco perso', async () => {
  // Il caso che il riconoscimento del disco perso deve continuare a riconoscere quando la radice si legge
  // ancora (cache del sistema) ma la cartella delle immagini no.
  const rotta = path.resolve(CARTELLA_IMMAGINI)
  const readdirFinta = fsp.readdir
  let t: Traccia
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(fsp as any).readdir = async (dir: string, opzioni: unknown): Promise<unknown> => {
    if (path.resolve(dir) === rotta) throw erroreIO('EIO', 'drive not ready')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (readdirFinta as any)(dir, opzioni)
  }
  try {
    t = await eseguiConDicomdir(dicomdirDelDisco())
  } finally {
    fsp.readdir = readdirFinta
  }
  assert.equal(t.esito.mediaLost, true)
  assert.equal(t.esito.unreadableFiles, 0)
  assert.equal(t.esito.found, IMMAGINI_ATTESE)
  misura('rilievo 7: EIO sulla cartella antenata delle immagini → mediaLost, istanze tenute')
})

test('rilievo 8: EIO dopo una lettura parziale nella seconda sonda → byte contati esatti', async () => {
  // La seconda sonda legge 4 KB e poi riceve EIO; il ritentativo rilegge il file e riesce. Byte
  // letti davvero: 64 + 4 al primo tentativo, 512 al secondo = 580 KB. Prima ne risultavano 576:
  // i 4 KB prima dell'errore sparivano dal conto.
  const radice = '/finto/SONDA8'
  const file = path.resolve(`${radice}/IM00001`)
  disco.aggiungiFile(
    file,
    Buffer.concat([
      istanzaCT({ studyUID: `${UID_ROOT}.1`, seriesUID: `${UID_ROOT}.10.888`, seriesNumber: 888, seriesDescription: 'header lungo', forUID: `${UID_ROOT}.2`, indice: 0, paddingBytes: 100 * 1024 }),
      Buffer.alloc(700 * 1024)
    ])
  )
  const openFinta = fsp.open
  let aperture = 0
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(fsp as any).open = async (percorso: string, flags: unknown): Promise<unknown> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fh = await (openFinta as any)(percorso, flags)
    if (path.resolve(percorso) !== file || ++aperture > 1) return fh
    return {
      ...fh,
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        if (position >= 64 * 1024 + 4096) throw erroreIO('EIO', 'sector')
        // Letture da 4 KB al massimo: la seconda sonda ne fa una e poi incontra l'errore.
        return fh.read(buffer, offset, Math.min(length, 4096), position)
      }
    }
  }
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const diag: FileDiag[] = []
  let esito: ScanResult
  try {
    esito = await scanDirectory(radice, {
      isCancelled: () => false,
      onProgress: () => undefined,
      onBatch: () => undefined,
      onFileDiag: (d) => diag.push(d)
    })
  } finally {
    fsp.open = openFinta
    disco.rimuoviCartella(radice)
  }
  assert.equal(esito.found, 1)
  assert.equal(diag[0].retries, 1, 'un ritentativo')
  assert.equal(disco.bytesLetti, 580 * 1024, 'premessa del caso: byte davvero letti dal disco finto')
  assert.equal(diag[0].bytesRead, disco.bytesLetti, 'byte_letti del CSV = byte davvero letti')
  assert.equal(esito.stats.bytesRead, disco.bytesLetti)
  misura(`rilievo 8: EIO a metà della seconda sonda → ${diag[0].bytesRead / 1024} KB dichiarati, ${disco.bytesLetti / 1024} letti`)
})

// =================================================================================================
// 8. Referti PDF incapsulati e campioni illeggibili
//    Un PDF su un disco finto si trova sia dal percorso DICOMDIR (dal solo record `ENCAP DOC`,
//    senza aprire il file) sia dalla scansione completa (dall'header già letto): il record deve
//    essere lo stesso. CDA, SR e presentation state restano scartati, un PDF assente è dichiarato.
// =================================================================================================

const STUDIO_DOC = `${UID_ROOT}.30`
const SERIE_DOC = `${UID_ROOT}.30.90`

/** Un Encapsulated PDF finto: header di paziente e studio, titolo, MIME, data e `byteDocumento` byte di PDF. */
function pdfIncapsulato(
  indice: number,
  { byteDocumento = 2000, paddingPrima = 0, classe = PDF_SOP, titolo = 'Referto di prova' } = {}
): Buffer {
  const documento = Buffer.alloc(byteDocumento, 0x20)
  documento.write('%PDF-1.4\n', 0, 'latin1')
  documento.write('%%EOF\n', byteDocumento - 6, 'latin1')
  const elementi: Elemento[] = [
    el(0x0008, 0x0016, 'UI', classe),
    el(0x0008, 0x0018, 'UI', `${SERIE_DOC}.${indice}`),
    el(0x0008, 0x0020, 'DA', '20260824'),
    el(0x0008, 0x0023, 'DA', '20260825'),
    el(0x0008, 0x0050, 'SH', 'ACC-DOC'),
    el(0x0008, 0x0060, 'CS', 'DOC'),
    el(0x0008, 0x1030, 'LO', 'Studio con referto'),
    el(0x0010, 0x0010, 'PN', 'FINTO^REFERTO'),
    el(0x0010, 0x0020, 'LO', 'FR001'),
    el(0x0010, 0x0030, 'DA', '19700101'),
    el(0x0010, 0x0040, 'CS', 'F'),
    el(0x0020, 0x000d, 'UI', STUDIO_DOC),
    el(0x0020, 0x000e, 'UI', SERIE_DOC),
    el(0x0042, 0x0010, 'ST', titolo),
    el(0x0042, 0x0011, 'OB', documento),
    el(0x0042, 0x0012, 'LO', classe === PDF_SOP ? 'application/pdf' : 'text/xml')
  ]
  if (paddingPrima) elementi.push(el(0x0009, 0x0010, 'OB', new Uint8Array(paddingPrima)))
  return buildDicom(`${SERIE_DOC}.${indice}`, elementi, classe)
}

/** Il record del PDF `indice` come lo scrive il DICOMDIR: gli stessi valori dell'header del file. */
function recordPdfDicomdir(indice: number, percorso: string[], titolo = 'Referto di prova'): Record<string, unknown> {
  return {
    path: percorso,
    recordType: 'ENCAP DOC',
    sopClassUID: PDF_SOP,
    sopInstanceUID: `${SERIE_DOC}.${indice}`,
    transferSyntaxUID: EXPLICIT_LE,
    documentTitle: titolo,
    mimeType: 'application/pdf',
    contentDate: '20260825'
  }
}

/** DICOMDIR del disco dei referti: un'immagine CT, più i record dei referti (e di altri non-immagine). */
function dicomdirReferti(altriRecord: Array<Record<string, unknown>>): Buffer {
  const serieImmagini = {
    uid: `${UID_ROOT}.30.1`,
    number: 1,
    modality: 'CT',
    files: [
      {
        path: ['DICOM', 'IM1'],
        sopClassUID: CT_SOP,
        sopInstanceUID: `${UID_ROOT}.30.1.1`,
        transferSyntaxUID: EXPLICIT_LE,
        instanceNumber: 1
      }
    ]
  }
  return buildDicomdir({
    fileSetId: 'REFERTI',
    patients: [
      {
        name: 'FINTO^REFERTO',
        id: 'FR001',
        birthDate: '19700101',
        sex: 'F',
        studies: [
          {
            uid: STUDIO_DOC,
            date: '20260824',
            accession: 'ACC-DOC',
            description: 'Studio con referto',
            series: [serieImmagini, { uid: SERIE_DOC, number: 90, modality: 'DOC', files: altriRecord as never[] }]
          }
        ]
      }
    ]
  })
}

/** Disco con un'immagine e i file dati; con `conDicomdir` anche l'indice. Restituisce lotti ed esito. */
async function discoReferti(
  radice: string,
  file: Array<[relPath: string, contenuto: Buffer]>,
  dicomdir: Buffer | null,
  opzioni: Partial<OpzioniGuasto> & {
    onFileDiag?: (d: FileDiag) => void
    cancellaAlPrimoLotto?: boolean
    onProgressoBatch?: (p: { unreadable: number }) => void
  } = {}
): Promise<{ esito: ScanResult; istanze: RawInstance[]; documenti: RawDocument[]; lotti: number; lottiDopoCancellazione: number }> {
  disco.aggiungiFile(
    `${radice}/DICOM/IM1`,
    istanzaCT({ studyUID: STUDIO_DOC, seriesUID: `${UID_ROOT}.30.1`, seriesNumber: 1, seriesDescription: 'immagine', forUID: `${UID_ROOT}.31`, indice: 0 })
  )
  for (const [rel, contenuto] of file) disco.aggiungiFile(`${radice}/${rel}`, contenuto)
  if (dicomdir) disco.aggiungiFile(`${radice}/DICOMDIR`, dicomdir)
  const { onFileDiag, cancellaAlPrimoLotto, onProgressoBatch, ...guasti } = opzioni
  disco.guasti = { ...SENZA_GUASTI, ...guasti }
  disco.azzeraContatori()
  const istanze: RawInstance[] = []
  const documenti: RawDocument[] = []
  let lotti = 0
  let cancellato = false
  let lottiDopoCancellazione = 0
  try {
    const esito = await scanDirectory(radice, {
      isCancelled: () => cancellato,
      onProgress: () => undefined,
      onFileDiag,
      onBatch: (r, p, d) => {
        onProgressoBatch?.(p)
        if (cancellato) lottiDopoCancellazione++
        lotti++
        istanze.push(...r)
        if (d) documenti.push(...d)
        if (cancellaAlPrimoLotto) cancellato = true
      }
    })
    return { esito, istanze, documenti, lotti, lottiDopoCancellazione }
  } finally {
    disco.rimuoviCartella(radice)
  }
}

// `mimeType` resta fuori dal confronto: (0042,0012) viene **dopo** (0042,0011) nell'ordine dei tag, cioè
// dopo il documento, e il parse che si ferma al documento non lo raggiunge. Lo scrive solo il
// record del DICOMDIR; il protocollo lo controlla comunque sul file intero prima di servire.
const senzaFromHeader = (d: RawDocument): string => {
  const { fromHeader: _f, mimeType: _m, ...resto } = d
  return JSON.stringify(Object.fromEntries(Object.entries(resto).sort(([a], [b]) => a.localeCompare(b))))
}

test('referto PDF (R3): dal DICOMDIR e dalla scansione completa esce lo stesso record, a meno di fromHeader', async () => {
  const radice = '/finto/R3'
  const pdf: [string, Buffer] = ['REFERTO/RF0001', pdfIncapsulato(1)]
  const rapida = await discoReferti(radice, [pdf], dicomdirReferti([recordPdfDicomdir(1, ['REFERTO', 'RF0001'])]))
  const apertureRapida = disco.aperture
  const apertiRapida = [...disco.percorsiAperti]
  const completa = await discoReferti(radice, [pdf], null)

  assert.equal(rapida.esito.usedDicomdir, true)
  assert.equal(completa.esito.usedDicomdir, false)
  assert.equal(rapida.documenti.length, 1)
  assert.equal(completa.documenti.length, 1)
  assert.equal(rapida.documenti[0].fromHeader, false, 'dal solo DICOMDIR')
  assert.notEqual(completa.documenti[0].fromHeader, false, "dall'header letto")
  assert.equal(
    senzaFromHeader(rapida.documenti[0]),
    senzaFromHeader(completa.documenti[0]),
    'stesso record, a meno di fromHeader e mimeType'
  )
  assert.equal(rapida.documenti[0].mimeType, 'application/pdf', 'il record del DICOMDIR lo porta')
  assert.equal(completa.documenti[0].mimeType, undefined, "l'header letto fino al documento no: il tag sta dopo")
  const d = completa.documenti[0]
  assert.equal(d.sopClassUID, PDF_SOP)
  assert.equal(d.documentTitle, 'Referto di prova')
  assert.equal(d.contentDate, '20260825')
  assert.equal(d.studyInstanceUID, STUDIO_DOC)
  assert.equal(d.patientId, 'FR001')
  assert.equal(d.studyDate, '20260824')
  // Il referto non è un'immagine: `found` conta la sola immagine, in entrambe le vie.
  assert.equal(rapida.esito.found, 1)
  assert.equal(completa.esito.found, 1)
  assert.equal(rapida.istanze.length, 1)
  assert.equal(completa.istanze.length, 1)
  assert.equal(rapida.esito.stats.documenti, 1)
  assert.equal(completa.esito.stats.documenti, 1)
  // Dal DICOMDIR **nessun file** si apre per il referto (il DICOMDIR e il campione dell'immagine).
  assert.equal(apertureRapida, 2, `aperture ${apertureRapida}: DICOMDIR e campione, non il referto`)
  assert.ok(!apertiRapida.some((p) => p.endsWith('RF0001')), 'il referto elencato non si apre')
  assert.equal(rapida.esito.stats.dicomdir?.nonImmagine, 0, 'un referto PDF non conta fra i non-immagine scartati')
  assert.equal(rapida.esito.stats.dicomdir?.verificaInEccesso, 0)
  assert.equal(rapida.esito.unreadableFiles, 0)
  assert.equal(completa.esito.unreadableFiles, 0, 'e la scansione completa non lo dichiara illeggibile')
  misura(`referto PDF: stesso record dal DICOMDIR (${apertureRapida} aperture, referto non aperto) e dalla scansione completa`)
})

test('referto PDF molto più grande della sonda: titolo e studio letti dal solo prefisso, una sonda', async () => {
  const radice = '/finto/R3G'
  const diag: FileDiag[] = []
  const { documenti, esito } = await discoReferti(radice, [['REFERTO/RF0001', pdfIncapsulato(1, { byteDocumento: 3 * 1024 * 1024 })]], null, {
    onFileDiag: (d) => diag.push(d)
  })
  assert.equal(documenti.length, 1)
  assert.equal(documenti[0].documentTitle, 'Referto di prova')
  assert.equal(documenti[0].studyInstanceUID, STUDIO_DOC)
  const dellPdf = diag.find((d) => d.relPath.endsWith('RF0001'))
  assert.ok(dellPdf)
  assert.equal(dellPdf?.probes, 1, 'una sonda sola: il documento non si rilegge')
  assert.equal(dellPdf?.bytesRead, 64 * 1024, 'si leggono 64 KB, non 3 MB')
  assert.equal(dellPdf?.outcome, 'documento')
  assert.equal(esito.stats.bytesReadNonDicom, 0, 'un referto non è un\'apertura inutile')
  misura(`referto PDF da 3 MB: ${dellPdf?.bytesRead} byte letti, 1 sonda, nessuna apertura inutile`)
})

test('referto PDF con l\'header oltre la sonda: esce lo stesso, con ciò che dice il meta-gruppo', async () => {
  const radice = '/finto/R3H'
  const { documenti, esito } = await discoReferti(radice, [['REFERTO/RF0001', pdfIncapsulato(1, { paddingPrima: 100 * 1024 })]], null)
  // Il padding (gruppo 0009) precede (0042,0011) e spinge l'header oltre i 64 KB della prima sonda.
  assert.equal(documenti.length, 1, 'mai perso')
  assert.equal(documenti[0].sopClassUID, PDF_SOP)
  assert.equal(documenti[0].sopInstanceUID, `${SERIE_DOC}.1`, "l'UID dell'istanza viene dal meta-gruppo")
  assert.equal(documenti[0].studyInstanceUID, undefined, 'senza studio: finirà in uno studio di ripiego')
  assert.equal(esito.unreadableFiles, 0)
})

test('CDA, SR e presentation state: scartati e contati come prima, nessun referto', async () => {
  const radice = '/finto/R1'
  const cda = pdfIncapsulato(2, { classe: CDA_SOP })
  const sr = buildDicom(`${SERIE_DOC}.3`, [el(0x0008, 0x0016, 'UI', SR_SOP), el(0x0008, 0x0018, 'UI', `${SERIE_DOC}.3`), el(0x0020, 0x000d, 'UI', STUDIO_DOC)], SR_SOP)
  const file: Array<[string, Buffer]> = [['REFERTO/CDA0001', cda], ['REFERTO/SR0001', sr]]
  // Scansione completa
  const completa = await discoReferti(radice, file, null)
  assert.equal(completa.documenti.length, 0)
  assert.equal(completa.esito.stats.documenti, 0)
  assert.equal(completa.esito.found, 1)
  assert.equal(completa.esito.unreadableFiles, 0, 'non sono file persi')
  // Percorso DICOMDIR: stessi record non-immagine, contati dove sono sempre stati contati
  const rapida = await discoReferti(
    radice,
    file,
    dicomdirReferti([
      { path: ['REFERTO', 'CDA0001'], recordType: 'ENCAP DOC', sopClassUID: CDA_SOP, sopInstanceUID: `${SERIE_DOC}.2`, transferSyntaxUID: EXPLICIT_LE, documentTitle: 'CDA', mimeType: 'text/xml' },
      { path: ['REFERTO', 'SR0001'], recordType: 'SR DOCUMENT', sopClassUID: SR_SOP, sopInstanceUID: `${SERIE_DOC}.3`, transferSyntaxUID: EXPLICIT_LE }
    ])
  )
  assert.equal(rapida.esito.usedDicomdir, true)
  assert.equal(rapida.documenti.length, 0, 'un ENCAP DOC non PDF non è un referto')
  assert.equal(rapida.esito.stats.dicomdir?.nonImmagine, 2, 'CDA e SR contati come non-immagine')
  assert.equal(rapida.esito.stats.dicomdir?.verificaInEccesso, 0, 'e non riaperti')
  assert.equal(rapida.esito.unreadableFiles, 0)
  misura('CDA e SR: 0 referti, scartati in entrambe le vie, 0 illeggibili')
})

// =================================================================================================
// V1: oggetti senza pixel dichiarati IMAGE (un CD reale di una RM Philips Ingenia)
// =================================================================================================

const RAW_SOP = '1.2.840.10008.5.1.4.1.1.66'
/** Segmentation: comincia come Raw Data ma i pixel li ha. Il controllo negativo di V1. */
const SEG_SOP = '1.2.840.10008.5.1.4.1.1.66.4'
const STUDIO_V1 = `${UID_ROOT}.40`
const SERIE_V1 = `${UID_ROOT}.40.1`
const SERIE_V1_GREZZI = `${UID_ROOT}.40.2`

/** Un oggetto di classe `classe` nello studio V1: con `conRighe` porta Rows e Columns, `byteDati` di dati privati. */
function oggettoV1(sopUID: string, classe: string, o: { seriesUID?: string; instanceNumber?: number; conRighe?: boolean; byteDati?: number } = {}): Buffer {
  const elementi: Elemento[] = [
    el(0x0008, 0x0016, 'UI', classe),
    el(0x0008, 0x0018, 'UI', sopUID),
    el(0x0008, 0x0060, 'CS', 'MR'),
    el(0x0010, 0x0010, 'PN', 'FINTO^GREZZI'),
    el(0x0010, 0x0020, 'LO', 'FG001'),
    el(0x0020, 0x000d, 'UI', STUDIO_V1),
    el(0x0020, 0x000e, 'UI', o.seriesUID ?? SERIE_V1),
    el(0x0020, 0x0011, 'IS', '1'),
    el(0x0020, 0x0013, 'IS', String(o.instanceNumber ?? 1))
  ]
  if (o.conRighe) elementi.push(el(0x0028, 0x0010, 'US', 16), el(0x0028, 0x0011, 'US', 16))
  if (o.byteDati) elementi.push(el(0x0019, 0x1010, 'OB', new Uint8Array(o.byteDati)))
  return buildDicom(sopUID, elementi, classe)
}

/** `n` immagini CT della serie V1, in `IMAGES/IM0000k`, con InstanceNumber da 2 (l'1 è del Raw Data). */
function immaginiV1(n: number): Array<[string, Buffer]> {
  return Array.from({ length: n }, (_, i): [string, Buffer] => [
    `IMAGES/IM${String(i + 2).padStart(5, '0')}`,
    istanzaCT({ studyUID: STUDIO_V1, seriesUID: SERIE_V1, seriesNumber: 1, seriesDescription: 'TC', forUID: `${UID_ROOT}.41`, indice: i + 1 })
  ])
}
const recordImmaginiV1 = (n: number): Array<Record<string, unknown>> =>
  Array.from({ length: n }, (_, i) => ({
    path: ['IMAGES', `IM${String(i + 2).padStart(5, '0')}`],
    sopClassUID: CT_SOP,
    sopInstanceUID: `${SERIE_V1}.${i + 2}`,
    transferSyntaxUID: EXPLICIT_LE,
    instanceNumber: i + 2
  }))
const recordV1 = (parti: string[], sopUID: string, classe: string, instanceNumber = 1, recordType = 'IMAGE'): Record<string, unknown> => ({
  path: parti,
  recordType,
  sopClassUID: classe,
  sopInstanceUID: sopUID,
  transferSyntaxUID: EXPLICIT_LE,
  instanceNumber
})
function dicomdirV1(serie: Array<{ uid: string; number: number; files: Array<Record<string, unknown>> }>): Buffer {
  return buildDicomdir({
    fileSetId: 'GREZZI',
    patients: [{ name: 'FINTO^GREZZI', id: 'FG001', studies: [{ uid: STUDIO_V1, date: '20261217', series: serie.map((s) => ({ ...s, modality: 'MR', files: s.files as never[] })) }] }]
  })
}

/** Scansione di un disco fatto dei soli `file` (e del DICOMDIR, se c'è). */
async function scansioneV1(
  radice: string,
  file: Array<[string, Buffer]>,
  dicomdir: Buffer | null
): Promise<{ esito: ScanResult; istanze: RawInstance[]; documenti: RawDocument[] }> {
  for (const [rel, contenuto] of file) disco.aggiungiFile(`${radice}/${rel}`, contenuto)
  if (dicomdir) disco.aggiungiFile(`${radice}/DICOMDIR`, dicomdir)
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const istanze: RawInstance[] = []
  const documenti: RawDocument[] = []
  try {
    const esito = await scanDirectory(radice, {
      isCancelled: () => false,
      onProgress: () => undefined,
      onBatch: (r, _p, d) => {
        istanze.push(...r)
        if (d) documenti.push(...d)
      }
    })
    return { esito, istanze, documenti }
  } finally {
    disco.rimuoviCartella(radice)
  }
}
const uidDi = (istanze: RawInstance[]): string[] => istanze.map((r) => r.sopInstanceUID ?? '?').sort()

test('V1: un Raw Data con Rows e Columns in una serie corta letta per intero non entra nell\'indice, nelle due vie', async () => {
  // La serie del CD Philips: dieci immagini e un Raw Data con InstanceNumber 1, dichiarato IMAGE con (0004,1510) = .66.
  const grezzo = `${SERIE_V1}.900`
  const file: Array<[string, Buffer]> = [['IMAGES/RAW00001', oggettoV1(grezzo, RAW_SOP, { conRighe: true })], ...immaginiV1(10)]
  const completa = await scansioneV1('/finto/V1A', file, null)
  assert.ok(!uidDi(completa.istanze).includes(grezzo), 'scansione completa: il Raw Data è finito nell\'indice')
  assert.equal(completa.istanze.length, 10)
  assert.equal(completa.esito.unreadableFiles, 0)
  const rapida = await scansioneV1('/finto/V1A', file, dicomdirV1([{ uid: SERIE_V1, number: 1, files: [recordV1(['IMAGES', 'RAW00001'], grezzo, RAW_SOP), ...recordImmaginiV1(10)] }]))
  assert.equal(rapida.esito.usedDicomdir, true)
  assert.ok(!uidDi(rapida.istanze).includes(grezzo), 'DICOMDIR: il Raw Data è finito nell\'indice')
  assert.deepEqual(uidDi(rapida.istanze), uidDi(completa.istanze), 'le due vie danno lo stesso indice')
  assert.equal(rapida.esito.stats.dicomdir?.nonImmagine, 1, 'il Raw Data contato fra i non-immagine')
  assert.equal(rapida.esito.stats.dicomdir?.campioniFalliti, 0)
  assert.equal(rapida.esito.stats.dicomdir?.verificaInEccesso, 0, 'elencato, quindi non risondato')
  assert.equal(rapida.esito.unreadableFiles, 0)
  misura('V1, serie corta: 10 immagini nelle due vie, Raw Data fuori, 1 non-immagine, 0 campioni falliti')
})

test('V1: un record IMAGE con (0004,1510) = Raw Data in una serie lunga, non campionato, si scarta dal DICOMDIR', async () => {
  const grezzo = `${SERIE_V1}.901`
  const file: Array<[string, Buffer]> = [...immaginiV1(20), ['IMAGES/RAW00001', oggettoV1(grezzo, RAW_SOP, { conRighe: true })]]
  const rapida = await scansioneV1('/finto/V1B', file, dicomdirV1([{ uid: SERIE_V1, number: 1, files: [...recordImmaginiV1(20), recordV1(['IMAGES', 'RAW00001'], grezzo, RAW_SOP)] }]))
  assert.equal(rapida.esito.usedDicomdir, true)
  assert.ok(!uidDi(rapida.istanze).includes(grezzo), 'il Raw Data non campionato è finito nell\'indice')
  assert.equal(rapida.istanze.length, 20)
  assert.equal(rapida.esito.stats.dicomdir?.nonImmagine, 1)
  assert.equal(rapida.esito.stats.dicomdir?.verificaInEccesso, 0)
  misura('V1, serie lunga: il Raw Data elencato e non campionato si ferma al solo (0004,1510)')
})

test('V1: un campione che risulta Raw Data con (0004,1510) sbagliato non si consegna; conteggio e riga del registro restano', async () => {
  const grezzo = `${SERIE_V1}.902`
  const file: Array<[string, Buffer]> = [['IMAGES/RAW00001', oggettoV1(grezzo, RAW_SOP)], ...immaginiV1(20)]
  const rapida = await scansioneV1('/finto/V1C', file, dicomdirV1([{ uid: SERIE_V1, number: 1, files: [recordV1(['IMAGES', 'RAW00001'], grezzo, CT_SOP), ...recordImmaginiV1(20)] }]))
  assert.equal(rapida.esito.usedDicomdir, true)
  assert.ok(!uidDi(rapida.istanze).includes(grezzo), 'il record del solo DICOMDIR è stato consegnato')
  assert.equal(rapida.istanze.length, 20)
  assert.equal(rapida.esito.stats.dicomdir?.campioniFalliti, 1, 'il campione resta contato')
  assert.equal(rapida.esito.stats.dicomdir?.campioniIllegibili[0]?.sopClass, RAW_SOP, 'e la sua riga del registro dice la classe')
  misura('V1, (0004,1510) sbagliato: il campione Raw Data non dà una «Serie 0», resta nel registro')
})

test('V1: una serie di soli Raw Data senza Rows non diventa una serie («Serie 0»)', async () => {
  const grezzi: Array<[string, Buffer]> = [0, 1, 2].map((i): [string, Buffer] => [`RAW/R000${i}`, oggettoV1(`${SERIE_V1_GREZZI}.${i + 1}`, RAW_SOP, { seriesUID: SERIE_V1_GREZZI, instanceNumber: i + 1 })])
  const file = [...immaginiV1(10), ...grezzi]
  const rapida = await scansioneV1(
    '/finto/V1D',
    file,
    dicomdirV1([
      { uid: SERIE_V1, number: 1, files: recordImmaginiV1(10) },
      { uid: SERIE_V1_GREZZI, number: 0, files: [0, 1, 2].map((i) => recordV1(['RAW', `R000${i}`], `${SERIE_V1_GREZZI}.${i + 1}`, RAW_SOP, i + 1)) }
    ])
  )
  assert.equal(rapida.esito.usedDicomdir, true)
  assert.ok(!rapida.istanze.some((r) => r.seriesInstanceUID === SERIE_V1_GREZZI), 'la serie dei Raw Data è nell\'indice')
  assert.equal(rapida.esito.stats.dicomdir?.nonImmagine, 3)
  assert.equal(rapida.esito.stats.dicomdir?.campioniFalliti, 0)
  assert.equal(rapida.esito.unreadableFiles, 0)
  misura('V1, serie di soli Raw Data: nessuna serie, 3 non-immagine, 0 campioni falliti')
})

test('V1: un Raw Data da 9 MB senza Rows nella scansione completa non è un file corrotto', async () => {
  const file: Array<[string, Buffer]> = [...immaginiV1(10), ['RAW/GRANDE', oggettoV1(`${SERIE_V1}.903`, RAW_SOP, { byteDati: 9 * 1024 * 1024 })]]
  const completa = await scansioneV1('/finto/V1E', file, null)
  assert.equal(completa.istanze.length, 10)
  assert.equal(completa.esito.unreadableFiles, 0, 'il Raw Data grande è finito fra gli illeggibili (sourceLossy su tutto il disco)')
  misura(`V1, Raw Data da 9 MB: 0 illeggibili, ${disco.aperture} aperture`)
})

test('V1, controllo negativo: una Segmentation (.66.4) con i pixel resta un\'immagine, nelle due vie', async () => {
  const seg = `${SERIE_V1}.904`
  const file: Array<[string, Buffer]> = [['IMAGES/SEG00001', oggettoV1(seg, SEG_SOP, { conRighe: true })], ...immaginiV1(10)]
  const completa = await scansioneV1('/finto/V1F', file, null)
  assert.ok(uidDi(completa.istanze).includes(seg), 'scansione completa: la Segmentation è sparita')
  const rapida = await scansioneV1('/finto/V1F', file, dicomdirV1([{ uid: SERIE_V1, number: 1, files: [recordV1(['IMAGES', 'SEG00001'], seg, SEG_SOP), ...recordImmaginiV1(10)] }]))
  assert.ok(uidDi(rapida.istanze).includes(seg), 'DICOMDIR: la Segmentation è sparita')
  assert.equal(rapida.esito.stats.dicomdir?.nonImmagine, 0)
  misura('V1, Segmentation .66.4: resta immagine nelle due vie')
})

test('V1: un PDF incapsulato dichiarato IMAGE dal DICOMDIR esce come referto', async () => {
  const radice = '/finto/V1G'
  const rapida = await discoReferti(radice, [['REFERTO/PDF0001', pdfIncapsulato(5)]], dicomdirReferti([{ ...recordPdfDicomdir(5, ['REFERTO', 'PDF0001']), recordType: 'IMAGE' }]))
  assert.equal(rapida.esito.usedDicomdir, true)
  assert.equal(rapida.documenti.length, 1, 'il PDF dichiarato IMAGE non è uscito come referto')
  assert.equal(rapida.documenti[0]?.sopInstanceUID, `${SERIE_DOC}.5`)
  assert.ok(!rapida.istanze.some((r) => r.sopInstanceUID === `${SERIE_DOC}.5`), 'il PDF è finito fra le immagini')
  assert.equal(rapida.esito.stats.dicomdir?.verificaInEccesso, 0)
  misura('V1: PDF dichiarato IMAGE → referto')
})

// =================================================================================================
// V2: niente nome della cartella del paziente nel registro (regola strutturale)
// =================================================================================================

/** Scansione con le righe per file raccolte: quelle che diventano il CSV del registro. */
async function scansioneConRighe(
  radice: string,
  file: Array<[string, Buffer]>
): Promise<{ esito: ScanResult; righe: FileDiag[]; istanze: RawInstance[] }> {
  for (const [rel, contenuto] of file) disco.aggiungiFile(`${radice}/${rel}`, contenuto)
  disco.guasti = SENZA_GUASTI
  disco.azzeraContatori()
  const righe: FileDiag[] = []
  const istanze: RawInstance[] = []
  try {
    const esito = await scanDirectory(radice, {
      isCancelled: () => false,
      onProgress: () => undefined,
      onFileDiag: (d) => righe.push(d),
      onBatch: (r) => istanze.push(...r)
    })
    return { esito, righe, istanze }
  } finally {
    disco.rimuoviCartella(radice)
  }
}

test('V2: aprendo la cartella madre di una cartella col nome del paziente, il nome non entra nel registro', async () => {
  const file: Array<[string, Buffer]> = [
    ...immaginiV1(4).map(([rel, b]): [string, Buffer] => [`ROSSI_MARIO/${rel}`, b]),
    ['ROSSI_MARIO/ROSSI_MARIO.txt', Buffer.alloc(4096, 0x41)],
    ['ROSSI_MARIO/IMAGES/ROTTO', buildDicom(`${SERIE_V1}.950`, [el(0x0008, 0x0016, 'UI', CT_SOP)]).subarray(0, 300)]
  ]
  const { esito, righe, istanze } = await scansioneConRighe('/finto/V2', file)
  assert.equal(istanze.length, 4)
  assert.ok(righe.length >= 5, `righe per file: ${righe.length}`)
  const tutte = [...righe.map((d) => d.relPath), ...esito.stats.slowest.map((d) => d.relPath), ...esito.uncheckedFolders]
  const conNome = tutte.filter((p) => p.includes('ROSSI'))
  assert.deepEqual(conNome, [], 'il nome della cartella del paziente è nel registro')
  assert.ok(righe.some((d) => d.relPath === path.join('[cartella]', '[cartella]', 'IM00002')), `forma attesa: ${righe.map((d) => d.relPath).join(', ')}`)
  misura(`V2: ${righe.length} righe per file, nessuna col nome; per esempio ${righe[0]?.relPath}`)
})

// L12: la cartella del disco si conta **per ramo**, cioè per ogni cartella di primo livello sotto la radice
// aperta. Fino alla 1.3.16 la profondità era una sola, e un DICOM sciolto nella radice la portava a 0 lasciando
// in chiaro le cartelle sorelle, anche col nome del paziente.
test('L12: un DICOM sciolto nella radice aperta non lascia in chiaro le cartelle sorelle', async () => {
  const immagini = immaginiV1(5)
  const file: Array<[string, Buffer]> = [
    ...immagini.slice(0, 4).map(([rel, b]): [string, Buffer] => [`ROSSI_MARIO/${rel}`, b]),
    ['IM_SCIOLTA', immagini[4][1]]
  ]
  const { esito, righe, istanze } = await scansioneConRighe('/finto/V2L12', file)
  assert.equal(istanze.length, 5)
  const percorsi = righe.map((d) => d.relPath)
  const tutti = [...percorsi, ...esito.stats.slowest.map((d) => d.relPath)]
  assert.deepEqual(tutti.filter((p) => p.includes('ROSSI')), [], 'il nome della cartella sorella è nel registro')
  assert.ok(percorsi.includes('IM_SCIOLTA'), 'il file sciolto resta in chiaro')
  assert.ok(percorsi.includes(path.join('[cartella]', '[cartella]', 'IM00002')), `righe: ${percorsi.join(', ')}`)
  misura(`L12: con un file sciolto nella radice le righe sono ${percorsi.join(', ')}`)
})

test('L12: due pazienti a profondità diverse e un file sciolto, ogni ramo con la sua cartella del disco', async () => {
  const immagini = immaginiV1(5)
  const file: Array<[string, Buffer]> = [
    ['ROSSI_MARIO/IM1', immagini[0][1]],
    ['ROSSI_MARIO/SERIE/IM2', immagini[1][1]],
    ['BIANCHI_ANNA/CD1/DICOM/IM3', immagini[2][1]],
    ['IM_SCIOLTA', immagini[3][1]],
    ['VERDI_LUCA/appunti.xyz', Buffer.alloc(4096, 0x41)]
  ]
  const { esito, righe, istanze } = await scansioneConRighe('/finto/V2L12B', file)
  assert.equal(istanze.length, 4)
  const percorsi = righe.map((d) => d.relPath).sort()
  const tutti = [...percorsi, ...esito.stats.slowest.map((d) => d.relPath)]
  assert.deepEqual(tutti.filter((p) => /ROSSI|BIANCHI|VERDI|CD1/.test(p)), [], 'un nome di cartella è nel registro')
  const c = '[cartella]'
  assert.deepEqual(
    percorsi,
    [path.join(c, 'IM1'), path.join(c, 'SERIE', 'IM2'), path.join(c, c, c, 'IM3'), 'IM_SCIOLTA', path.join(c, c)].sort(),
    'un ramo senza immagini si maschera per intero, nome del file compreso'
  )
  assert.ok(esito.profonditaDisco instanceof Map)
  assert.deepEqual([...(esito.profonditaDisco as Map<string, number>)].sort(), [['', 0], ['BIANCHI_ANNA', 3], ['ROSSI_MARIO', 1]])
})

test('L12: un file sciolto sotto un ramo conta per quel ramo, e senza immagini nella radice i file sciolti restano mascherati', async () => {
  const immagini = immaginiV1(3)
  const file: Array<[string, Buffer]> = [
    ['ROSSI_MARIO/IM_SCIOLTA', immagini[0][1]],
    ['ROSSI_MARIO/IMAGES/IM2', immagini[1][1]],
    ['constructor/IM3', immagini[2][1]],
    ['ROSSI_MARIO.xyz', Buffer.alloc(4096, 0x41)]
  ]
  const { righe } = await scansioneConRighe('/finto/V2L12C', file)
  const c = '[cartella]'
  assert.deepEqual(righe.map((d) => d.relPath).sort(), [path.join(c, 'IM_SCIOLTA'), path.join(c, 'IMAGES', 'IM2'), path.join(c, 'IM3'), c].sort())
})

test('V2: con il DICOMDIR nella radice aperta i percorsi restano in chiaro, come prima', async () => {
  const grezzo = `${SERIE_V1}.960`
  const file: Array<[string, Buffer]> = [['IMAGES/RAW00001', oggettoV1(grezzo, RAW_SOP, { conRighe: true })], ...immaginiV1(4)]
  for (const [rel, contenuto] of file) disco.aggiungiFile(`/finto/V2B/${rel}`, contenuto)
  disco.aggiungiFile('/finto/V2B/DICOMDIR', dicomdirV1([{ uid: SERIE_V1, number: 1, files: recordImmaginiV1(4) }]))
  disco.guasti = SENZA_GUASTI
  const righe: FileDiag[] = []
  try {
    const esito = await scanDirectory('/finto/V2B', { isCancelled: () => false, onProgress: () => undefined, onFileDiag: (d) => righe.push(d), onBatch: () => undefined })
    assert.equal(esito.usedDicomdir, true)
    assert.ok(righe.length > 0)
    assert.ok(righe.every((d) => !d.relPath.includes('[cartella]')), `mascherati: ${righe.map((d) => d.relPath).join(', ')}`)
    assert.ok(righe.some((d) => d.relPath === path.join('IMAGES', 'IM00002')))
  } finally {
    disco.rimuoviCartella('/finto/V2B')
  }
})

test('referto PDF elencato nel DICOMDIR e assente sul disco: contatore a parte, nessuna immagine persa', async () => {
  // In origine un referto assente stava «fra gli illeggibili, come un'immagine». Non più: un referto assente
  // non è una perdita di immagini, e fra gli illeggibili marcava `sourceLossy` ogni serie del disco (avviso MPR
  // «incompleta» con tutte le immagini al loro posto). Si dichiara lo stesso, ma con un contatore suo.
  const radice = '/finto/R3A'
  const progressi: Array<{ unreadable: number }> = []
  const { esito, documenti } = await discoReferti(radice, [], dicomdirReferti([recordPdfDicomdir(1, ['REFERTO', 'RF0001'])]), {
    onProgressoBatch: (p) => progressi.push(p)
  })
  assert.equal(esito.usedDicomdir, true)
  assert.equal(documenti.length, 1, "l'indice lo dichiara: arriva alla sidebar, e aprirlo dirà 404")
  assert.equal(esito.documenti, 1, 'consegnato: serve alla barra per dire «N referti» anche senza immagini')
  assert.equal(esito.documentiMancanti, 1, 'ma la scansione dichiara che non lo ha trovato')
  assert.equal(esito.unreadableFiles, 0, 'non è un file illeggibile: nessuna immagine è persa')
  assert.equal(esito.unreadableDirs, 0)
  assert.equal(esito.stats.dicomdir?.verificaMancanti, 0, 'i «mancanti» sono le sole immagini')
  assert.equal(esito.stats.dicomdir?.verificaDocumentiMancanti, 1)
  assert.ok(progressi.every((p) => p.unreadable === 0), 'nemmeno i contatori dei lotti lo contano fra gli illeggibili')
  misura('referto elencato e assente: contatore a parte, 0 illeggibili')
})

test('referto PDF elencato e presente: nessun referto mancante, e i referti consegnati sono contati', async () => {
  const radice = '/finto/R3P'
  const { esito } = await discoReferti(radice, [['REFERTO/RF0001', pdfIncapsulato(1)]], dicomdirReferti([recordPdfDicomdir(1, ['REFERTO', 'RF0001'])]))
  assert.equal(esito.documenti, 1)
  assert.equal(esito.documentiMancanti, 0)
  assert.equal(esito.unreadableFiles, 0)
})

test('referto PDF presente e non elencato dal DICOMDIR: sondato e trovato, non perso', async () => {
  const radice = '/finto/R3N'
  const { esito, documenti } = await discoReferti(radice, [['DICOM/RF0002', pdfIncapsulato(2)]], dicomdirReferti([recordPdfDicomdir(1, ['REFERTO', 'RF0001'])]))
  // Il DICOMDIR elenca RF0001 (assente); su disco c'è RF0002, che nessuno elenca: DICOM/ è una
  // cartella dove il DICOMDIR ha file, quindi la verifica lo sonda.
  assert.equal(esito.usedDicomdir, true)
  assert.equal(documenti.length, 2, 'uno dal DICOMDIR e uno dalla verifica')
  assert.equal(documenti.filter((d) => d.fromHeader === false).length, 1)
  assert.equal(esito.stats.dicomdir?.verificaInEccesso, 1)
  assert.equal(esito.stats.documenti, 2)
})

test('cancellazione a metà con referti in coda: nessun lotto dopo lo stop, nemmeno uno di soli referti', async () => {
  const radice = '/finto/R9'
  const file: Array<[string, Buffer]> = []
  for (let i = 0; i < 400; i++) file.push([`REFERTO/RF${String(i).padStart(4, '0')}`, pdfIncapsulato(100 + i, { byteDocumento: 300 })])
  const { esito, lotti, lottiDopoCancellazione, documenti } = await discoReferti(radice, file, null, {
    openDelayMs: 1,
    cancellaAlPrimoLotto: true
  })
  assert.equal(esito.cancelled, true)
  assert.equal(lottiDopoCancellazione, 0, 'nessun lotto dopo la cancellazione')
  assert.ok(lotti >= 1 && documenti.length < 400, `si è fermata a metà: ${documenti.length} referti su 400 in ${lotti} lotti`)
  misura(`cancellazione con referti: ${documenti.length}/400 consegnati, 0 lotti dopo lo stop`)
})

// ---- Campioni illeggibili del percorso DICOMDIR ----

test('campioni illeggibili: percorso relativo, SOP Class del meta-gruppo e byte letti, uno per campione', async () => {
  // Serie 1: campione troncato dopo il meta-gruppo (il magic c'è, i tag essenziali no).
  // Serie 2: campione con ogni lettura in EIO. Serie 3: un SR elencato come IMAGE.
  const troncato = path.resolve(`${CARTELLA_IMMAGINI}/SER001/IM00001`)
  const graffiato = path.resolve(`${CARTELLA_IMMAGINI}/SER002/IM00001`)
  const comeImmagine = path.resolve(`${CARTELLA_IMMAGINI}/SER003/IM00001`)
  const originale = disco.file.get(comeImmagine) as Buffer
  disco.file.set(
    comeImmagine,
    buildDicom(`${UID_ROOT}.10.3.1`, [el(0x0008, 0x0016, 'UI', SR_SOP), el(0x0008, 0x0018, 'UI', `${UID_ROOT}.10.3.1`)], SR_SOP)
  )
  let t: Traccia
  try {
    t = await eseguiConDicomdir(dicomdirDelDisco(), {
      guasti: { troncati: new Set([troncato]), troncaA: 300, settoriGraffiati: new Set([graffiato]) }
    })
  } finally {
    disco.file.set(comeImmagine, originale)
  }
  assert.equal(t.esito.usedDicomdir, true)
  const c = t.esito.stats.dicomdir?.campioniIllegibili ?? []
  assert.equal(t.esito.stats.dicomdir?.campioniFalliti, 3)
  assert.equal(c.length, 3, 'uno per campione fallito')
  const per = (rel: string) => c.find((x) => x.relPath === path.join('IMAGES', rel))
  assert.equal(per('SER001/IM00001')?.esito, 'corrotto')
  assert.equal(per('SER001/IM00001')?.sopClass, CT_SOP, 'il meta-gruppo c\'è anche se i tag essenziali no')
  assert.equal(per('SER001/IM00001')?.bytesRead, 300)
  assert.equal(per('SER001/IM00001')?.codice, undefined)
  assert.equal(per('SER002/IM00001')?.esito, 'errore')
  assert.equal(per('SER002/IM00001')?.codice, 'EIO')
  assert.equal(per('SER002/IM00001')?.sopClass, undefined, 'senza lettura il meta-gruppo non si conosce')
  assert.equal(per('SER002/IM00001')?.bytesRead, 0)
  assert.equal(per('SER003/IM00001')?.esito, 'non-dicom')
  assert.equal(per('SER003/IM00001')?.sopClass, SR_SOP)
  // Il campione è un SR, quindi il record del solo DICOMDIR non si consegna.
  assert.ok(!tutteLeIstanze(t).some((r) => r.sopInstanceUID === `${UID_ROOT}.10.3.1`), "l'SR dichiarato IMAGE è nell'indice")
  // Le righe del registro: nessun dato del paziente, solo ciò che serve a capire.
  const righe = righeCampioniIllegibili(c, 30)
  assert.equal(righe.length, 3)
  assert.ok(righe[0].includes(path.join('IMAGES', 'SER001', 'IM00001')))
  assert.ok(righe[0].includes(`SOP Class ${CT_SOP}`) && righe[0].includes('300 byte letti'))
  assert.ok(righe[1].includes('SOP Class non leggibile') && righe[1].includes('(EIO)'))
  assert.ok(!righe.join('\n').includes('FINTO'), 'niente nome del paziente')
  assert.ok(!righe.join('\n').includes(RADICE), 'niente percorsi assoluti')
  // Il tetto: oltre `tetto` righe, una sola riga dice quanti altri.
  const molte = righeCampioniIllegibili(Array.from({ length: 35 }, (_, i) => ({ relPath: `IMAGES/S${i}/I1`, esito: 'corrotto', bytesRead: 10 })), 30)
  assert.equal(molte.length, 31)
  assert.ok(molte[30].endsWith('e altri 5'))
  misura(`campioni illeggibili: ${c.length} righe (corrotto, errore EIO, non-dicom con SOP Class), tetto a 30 più «e altri N»`)
})

test('campioni illeggibili: un disco senza guasti non ne scrive nessuno', async () => {
  const t = await eseguiConDicomdir(dicomdirDelDisco())
  assert.equal(t.esito.stats.dicomdir?.campioniFalliti, 0)
  assert.deepEqual(t.esito.stats.dicomdir?.campioniIllegibili, [])
})

// =================================================================================================
// Variabili di prova: agiscono solo con DVIEW_AUTORUN
// =================================================================================================

const VARIABILI_DI_PROVA = ['DVIEW_SHOT_DIR', 'DVIEW_MEDIA_ROOTS', 'DVIEW_SCAN_DELAY_MS', 'DVIEW_LINGUA'] as const

/** Imposta le variabili dell'ambiente per la durata di `fn` e le rimette com'erano (anche se `fn` fallisce). */
function conAmbiente(valori: Record<string, string | undefined>, fn: () => void): void {
  const prima: Record<string, string | undefined> = {}
  for (const nome of Object.keys(valori)) prima[nome] = process.env[nome]
  try {
    for (const [nome, valore] of Object.entries(valori)) {
      if (valore === undefined) delete process.env[nome]
      else process.env[nome] = valore
    }
    fn()
  } finally {
    for (const [nome, valore] of Object.entries(prima)) {
      if (valore === undefined) delete process.env[nome]
      else process.env[nome] = valore
    }
  }
}

const AMBIENTE_DI_PROVA = { DVIEW_SHOT_DIR: '/prova/shot', DVIEW_MEDIA_ROOTS: '/prova/disco', DVIEW_SCAN_DELAY_MS: '100', DVIEW_LINGUA: 'en' }

test('variabili di prova: senza DVIEW_AUTORUN nessuna agisce, anche se impostate', async () => {
  conAmbiente({ DVIEW_AUTORUN: undefined, ...AMBIENTE_DI_PROVA }, () => {
    for (const nome of VARIABILI_DI_PROVA) assert.equal(variabileDiProva(nome), undefined, nome)
  })
})

test('variabili di prova: con DVIEW_AUTORUN valgono quanto nell\'ambiente, vuote comprese; se mancano, undefined', async () => {
  conAmbiente({ DVIEW_AUTORUN: '/dati/prova', ...AMBIENTE_DI_PROVA }, () => {
    assert.equal(variabileDiProva('DVIEW_SHOT_DIR'), '/prova/shot')
    assert.equal(variabileDiProva('DVIEW_MEDIA_ROOTS'), '/prova/disco')
    assert.equal(variabileDiProva('DVIEW_SCAN_DELAY_MS'), '100')
  })
  conAmbiente({ DVIEW_AUTORUN: 'solo=ciclo', DVIEW_SHOT_DIR: '', DVIEW_MEDIA_ROOTS: undefined, DVIEW_SCAN_DELAY_MS: '0' }, () => {
    assert.equal(variabileDiProva('DVIEW_SHOT_DIR'), '', 'una variabile vuota resta vuota')
    assert.equal(variabileDiProva('DVIEW_MEDIA_ROOTS'), undefined)
    assert.equal(variabileDiProva('DVIEW_SCAN_DELAY_MS'), '0')
  })
})

test('variabili di prova: un DVIEW_AUTORUN vuoto vale spento (come i controlli `if (process.env.DVIEW_AUTORUN)` del main)', async () => {
  conAmbiente({ DVIEW_AUTORUN: '', ...AMBIENTE_DI_PROVA }, () => {
    for (const nome of VARIABILI_DI_PROVA) assert.equal(variabileDiProva(nome), undefined, nome)
  })
})

/** Gli accessi alle variabili di prova in un sorgente: le letture dirette e le scritture (assegnazione o `delete`). */
function accessiVariabiliDiProva(testo: string): { letture: string[]; scritture: string[] } {
  const accesso = new RegExp(`process\\.env(?:\\.|\\[\\s*['"\`])(${VARIABILI_DI_PROVA.join('|')})`, 'g')
  const letture: string[] = []
  const scritture: string[] = []
  for (const m of testo.matchAll(accesso)) {
    const inizio = m.index as number
    const dopo = testo.slice(inizio + m[0].length, inizio + m[0].length + 8)
    const prima = testo.slice(Math.max(0, inizio - 8), inizio)
    if (/^['"`\]\s]*=(?!=)/.test(dopo) || /delete\s+$/.test(prima)) scritture.push(m[1])
    else letture.push(m[1])
  }
  return { letture, scritture }
}

test('variabili di prova: nessun file del main le legge da sé (lettura dei sorgenti); le sole scritture sono quelle di index.ts', async () => {
  // Prova del rosso: sul testo di un file che legge da sé il controllo trova la lettura e distingue le scritture.
  const finto = 'const dir = process.env.DVIEW_SHOT_DIR\nprocess.env.DVIEW_MEDIA_ROOTS = x\ndelete process.env.DVIEW_MEDIA_ROOTS\nif (process.env.DVIEW_SCAN_DELAY_MS == 1) {}\n'
  assert.deepEqual(accessiVariabiliDiProva(finto), { letture: ['DVIEW_SHOT_DIR', 'DVIEW_SCAN_DELAY_MS'], scritture: ['DVIEW_MEDIA_ROOTS', 'DVIEW_MEDIA_ROOTS'] })

  const cartella = path.resolve('src/main')
  const file = readdirSync(cartella).filter((f) => f.endsWith('.ts') && f !== 'variabili-prova.ts')
  assert.ok(file.length > 20, `${file.length} file del main trovati`)
  const letture: string[] = []
  const scritture: string[] = []
  for (const f of file) {
    const testo = readFileSync(path.join(cartella, f), 'utf8')
    const a = accessiVariabiliDiProva(testo)
    letture.push(...a.letture.map((n) => `${f}: ${n}`))
    scritture.push(...a.scritture.map((n) => `${f}: ${n}`))
    // Nessun accesso con nome dinamico, né copia dell'intero ambiente.
    assert.ok(!/process\.env\s*\[(?!\s*['"`])/.test(testo), `${f}: process.env con nome dinamico`)
    assert.ok(!/=\s*process\.env\s*$/m.test(testo) && !/\}\s*=\s*process\.env\b/.test(testo), `${f}: copia dell'intero ambiente`)
  }
  assert.deepEqual(letture, [], `letture dirette: ${letture.join(', ')}`)
  assert.deepEqual(scritture, ['index.ts: DVIEW_MEDIA_ROOTS', 'index.ts: DVIEW_MEDIA_ROOTS', 'index.ts: DVIEW_MEDIA_ROOTS'], 'le sole scritture sono le tre della manopola radiciDisco')
})

// =================================================================================================
// Esecuzione
// =================================================================================================

const disinstallaDisco = disco.installa()
let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(err as Error).stack ?? (err as Error).message}`)
  }
}
disinstallaDisco()

console.log('\nmisure:')
for (const riga of numeri) console.log(`  ${riga}`)

if (avvertenze.length > 0) {
  console.log('\navvertenze (non fallimenti):')
  for (const riga of avvertenze) console.log(`  ! ${riga}`)
}

console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
