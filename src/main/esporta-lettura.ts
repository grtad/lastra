/**
 * Il lettore dell'esportazione, sulle stesse primitive del gestore di
 * `dicomfs://`: `consenti`/`decidi` del registro, `stessoVolume`, `readPrefix`,
 * `leggiIntervallo`, `withIoRetry` (iniettato come fa `dicomfs-serve.ts`), `parseHeaderless`,
 * `identitaDi`. **Il gestore non si tocca**: qui c'è un percorso parallelo, e per non ripetere il
 * difetto storico delle guardie mancanti su un percorso parallelo `test:esporta-parita` lo fa
 * girare accanto al gestore sugli stessi scenari.
 *
 * Due modi d'uso, una sola strada:
 * - `leggiPrefissoEsportazione`: il **file di riferimento** dello studio (quello che dà il nome alla
 *   cartella). Passi 1-4 del lettore (e la guardia del SOP del passo 5, vedi sotto): niente copia,
 *   l'handle si chiude prima di rispondere;
 * - `copiaFileEsportazione`: la copia verso un consumatore iniettato (`scrivi(pezzo)`): la scrittura
 *   vera la fa il motore. Fra l'identità e il primo byte il lettore chiama `inizia`, dove il
 *   motore fa il riscontro dell'identità e crea il file di destinazione **a handle aperto**: la
 *   guardia del SOP (`sopCoerente`) viene sempre prima del riscontro dell'identità, e il file si legge
 *   una volta sola (si scrive ciò che si è verificato).
 *
 * Ordine vincolante: consenti, volume, prefisso, identità, `consenti` col SOP letto, **guardia del
 * SOP**, rappresentabilità, solo poi `inizia` (riscontro dell'identità). Il SOP del file di
 * riferimento passa dalla stessa guardia: anche il riferimento entra nel riscontro dell'identità, e
 * la guardia viene prima di qualunque suo uso.
 *
 * Una sola classificazione per ogni uscita che non è `ok`, in un ordine fisso (`classifica`): annullo
 * e `consenti`; per un errore di I/O, lettura corta compresa, `statDev` della radice (assente: supporto
 * perso; `dev` diverso: disco cambiato) e di nuovo `consenti`; solo allora **illeggibile**. Ogni
 * uscita, `ok` compreso, passa da `uscita`: l'handle si chiude (una sola promessa, attesa) e **dopo
 * l'ultimo `await`** si ricontrolla `consenti`, così un rifiuto non diventa mai un file illeggibile
 * né un file copiato.
 *
 * Nessuna scrittura nel registro: il lettore **legge** `attesa` e non fissa mai il primo contenuto né
 * registra SOP serviti.
 */
import type { FileHandle } from 'node:fs/promises'
import nodePath from 'node:path'
import dicomParser from 'dicom-parser'
import { isInside } from './path-guard'
import {
  stessoVolume,
  pulisci,
  normalizzaIdentificativo,
  MOTIVO_STUDIO_CHIUSO,
  type Apertura,
  type AttesaContenuto,
  type RegistroAperture
} from './dicomfs-guard'
import { DICOMFS_BUFFER_MAX, identitaDi, stessoStudio, type DicomfsIO, type Handle, type IdentitaFile } from './dicomfs-serve'
import { leggiIntervallo, readPrefix } from './read-prefix'
import {
  parseHeaderless,
  PIXEL_DATA_TAG,
  valutaRappresentabilita,
  wrapAsPart10Completo,
  type HeaderlessParse,
  type MotivoNonRappresentabile,
  type Rappresentabilita
} from './headerless-dicom'
import { ScanCancelledError } from './scan-support'
import { lunghezzaIndefinita, sequenzaIncapsulataCompleta, valoreDefinitoCompleto } from './pixel-data'
import type { IdentitaLetta } from './esporta-identita'
import type { MotivoInterruzione } from './esporta-registro'
import type { ValoriFile } from './dicomdir-scrittura'

/** Il motivo d'interruzione per questa guardia. */
export const MOTIVO_CONTENUTO_CAMBIATO = 'contenuto-cambiato'

export type EsitoSopCoerente =
  | { esito: 'passa' }
  /** SOP letto assente: il file non si copia, si conta a parte, qualunque sia l'atteso. */
  | { esito: 'non-rappresentabile' }
  | { esito: 'interruzione'; motivo: typeof MOTIVO_CONTENUTO_CAMBIATO }

/**
 * Passo 5 del lettore: il SOP letto contro il registro, **la stessa matrice del gestore di
 * `dicomfs://`** (`serveDicomFile`, dopo `identitaDi`), ma che **legge** `attesa` e non fissa
 * mai il primo contenuto: l'esportazione non scrive nel registro. «Passa» vuol dire solo che la
 * guardia del SOP non interrompe: poi il riscontro dell'identità decide.
 *
 * | Atteso                                            | Letto uguale | Letto diverso                                |
 * |---------------------------------------------------|--------------|----------------------------------------------|
 * | `uid`, fonte `header` o `primo`                   | passa        | interruzione                                 |
 * | `uid`, fonte `dicomdir` (indice mai smentito)     | passa        | passa se `stessoStudio`, se no interruzione  |
 * | `uid` assente con voce (`primoContenuto`)         | —            | passa se lo studio del record manca o         |
 * |                                                   |              | `stessoStudio`, se no interruzione           |
 * | nessuna voce (record senza SOP)                   | —            | passa                                        |
 *
 * La riga con `uid` assente si riconosce da `primoContenuto: true`, non dall'assenza dell'`uid`
 * (che c'è anche senza voce). Un `uid` presente senza `fonte` vale come header, la lettura più
 * severa, come nel gestore.
 */
export function sopCoerente(attesa: AttesaContenuto, letto: IdentitaFile): EsitoSopCoerente {
  if (letto.sop === undefined) return { esito: 'non-rappresentabile' }
  const interruzione: EsitoSopCoerente = { esito: 'interruzione', motivo: MOTIVO_CONTENUTO_CAMBIATO }
  if (attesa.uid !== undefined) {
    if (letto.sop === attesa.uid) return { esito: 'passa' }
    // L'atteso del solo DICOMDIR può essere sbagliato su un file che nessun campione ha controllato:
    // se il file è dello stesso studio dello stesso paziente del record d'indice, sbaglia l'indice.
    if (attesa.fonte === 'dicomdir' && stessoStudio(attesa, letto)) return { esito: 'passa' }
    return interruzione
  }
  if (attesa.primoContenuto) {
    // Il gestore qui fisserebbe il primo contenuto, ma non se è di un altro studio del record.
    if (attesa.studio !== undefined && !stessoStudio(attesa, letto)) return interruzione
    return { esito: 'passa' }
  }
  return { esito: 'passa' }
}

// ---------------------------------------------------------------------------------------------
// Il lettore

/** Deflated Explicit VR Little Endian: dopo il meta-gruppo il dataset è compresso, e gli offset valgono sul dataset gonfiato. */
const TS_DEFLATED = '1.2.840.10008.1.2.1.99'

const PREFISSO_ESPORTAZIONE = 1024 * 1024
const PEZZO_ESPORTAZIONE = 1024 * 1024

/** `fs` come lo vede il lettore: l'I/O del gestore più `realpath` nativo (passo 1). */
export interface LetturaIO extends DicomfsIO {
  realpath(filePath: string): Promise<string>
}

export interface SoglieLettura {
  /** Byte letti per primi (identità): 1 MiB. */
  prefisso?: number
  /** Misura dei pezzi della copia: 1 MiB. */
  pezzo?: number
  /** Soglia sotto cui un file si può leggere per intero: 64 MB (`DICOMFS_BUFFER_MAX`). */
  buffer?: number
}

export interface ContestoLettura {
  io: LetturaIO
  registro: RegistroAperture
  /** Le radici autorizzate, per riferimento (come le legge `consenti` a ogni richiesta). */
  radici: Iterable<string>
  /** `withIoRetry` dello scanner in produzione: ritenta i soli errori transitori. */
  retry<T>(op: () => Promise<T>, isCancelled: () => boolean, onRetry: () => void): Promise<T>
  /**
   * L'attesa di precedenza della visualizzazione (`attendiPrecedenza` con i contatori veri): `'annullata'` se
   * l'esportazione è stata annullata mentre aspettava. Chiamata prima di ogni file e di ogni
   * ritentativo.
   */
  attendi(): Promise<'libera' | 'annullata'>
  /**
   * L'esportazione è stata fermata da fuori (annullata dall'utente, «Chiudi», sessione persa)? Il
   * motivo, o `undefined`. Controllato prima di ogni `consenti`, quindi prima di ogni decisione.
   */
  annullo(): MotivoInterruzione | undefined
  /** Un ritentativo di I/O (diagnostica). */
  ritentativo?(): void
  soglie?: SoglieLettura
  /** Solo per i test: semantica dei percorsi (`win32` da macOS). */
  path?: Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'resolve' | 'sep'>
  /** Solo per i test: confronto dei percorsi reali senza maiuscole (di norma su Windows e macOS). */
  insensibile?: boolean
}

/** Il file da leggere: la coppia (chiave dell'apertura, percorso) che manda il renderer. */
export interface VoceLettura {
  chiave: string
  file: string
}

/**
 * Che cosa il lettore ha trovato nel file. `letto` è la vista del gestore (`identitaDi`: SOP, studio e
 * PatientID, entrano in `consenti` e in `sopCoerente`); `identita` è la stessa cosa più nome e
 * (0008,0005), **byte grezzi** (un carattere per byte, come `ds.string`), pronta per `riscontraIdentita`
 * (il riscontro dell'identità, che il lettore non esegue).
 */
export interface LetturaFile {
  /** Byte del file secondo `fh.stat()`. */
  dimensione: number
  part10: boolean
  letto: IdentitaFile
  identita: IdentitaLetta
  sop: string
  /** (0020,000E): può mancare, e per un file oltre la soglia con l'header oltre il prefisso anche per taglio. */
  serie?: string
  sopClass?: string
  transferSyntax?: string
  /** I valori che alimentano le chiavi del DICOMDIR scritto, testi come byte originali. */
  valori: ValoriFile
  /** La rappresentabilità, sui byte letti; in copia un file non rappresentabile non arriva qui. */
  rappresentabilita: Rappresentabilita
  /**
   * Vero se il dataset si è fermato prima del Pixel Data e il file intero non si è potuto leggere
   * (oltre la soglia): `serie` e le chiavi dopo il taglio possono mancare in `valori`. Limite dichiarato.
   */
  valoriIncompleti: boolean
  /**
   * Il file è un'immagine: ha Pixel Data (7FE0,0010), Rows (0028,0010) e Columns (0028,0011). Il tipo di
   * un record IMAGE si decide da qui: un CDA o un oggetto senza pixel che il
   * censimento dava per immagine non è un'immagine. Affidabile in copia, dove un Pixel Data oltre il
   * prefisso fa rileggere il file intero (entro la soglia).
   */
  immagine: boolean
}

/** L'esportazione si ferma. `iniziato`: `inizia` è già stato chiamato (il motore pulisce il suo file). */
export interface EsitoInterruzione {
  esito: 'interruzione'
  motivo: MotivoInterruzione
  iniziato: boolean
  /** Byte già consegnati a `scrivi`. */
  consegnati: number
}

/** Guasto del file a supporto presente (lettura corta compresa). Mai un percorso o un testo libero. */
export interface EsitoIlleggibile {
  esito: 'illeggibile'
  /** `code` di `fs` nella forma del registro, o `LETTURA_CORTA`, o `ERRORE_SENZA_CODICE`. */
  codice: string
  corta: boolean
  iniziato: boolean
  consegnati: number
}

export type MotivoNonRappresentabileLettura =
  | MotivoNonRappresentabile
  /** Senza preambolo e oltre la soglia: il lettore non lo avvolge. */
  | 'senza-preambolo-oltre-soglia'
  /** Un UID del meta-gruppo che non ha la forma di un UID: `wrapAsPart10Completo` lo rifiuta. */
  | 'uid-non-valido'

/** Il file non si copia, si conta a parte. Mai dopo `inizia`. */
export interface EsitoNonRappresentabile {
  esito: 'non-rappresentabile'
  motivo: MotivoNonRappresentabileLettura
}

export type EsitoPrefisso =
  | { esito: 'ok'; lettura: LetturaFile }
  | EsitoInterruzione
  | EsitoIlleggibile
  | EsitoNonRappresentabile

export type EsitoCopia =
  | { esito: 'ok'; lettura: LetturaFile; consegnati: number }
  | EsitoInterruzione
  | EsitoIlleggibile
  | EsitoNonRappresentabile

/**
 * Il consumatore della copia. Per fermare la copia **lancia** (spazio esaurito, errore di scrittura,
 * identità: un `InterruzioneEsportazione` col suo motivo). Il lettore chiude l'handle e rilancia la stessa
 * eccezione: non diventa mai un file illeggibile.
 */
export interface ConsumatoreCopia {
  /**
   * Dopo identità, `consenti` e guardia del SOP, a handle aperto e **prima del primo byte**: qui il
   * motore esegue il riscontro dell'identità (`riscontraIdentita`) e crea il file di destinazione. `byteUscita` è la
   * dimensione che si scriverà (il file stesso per un Part10; meta completo più dataset per un senza
   * preambolo).
   */
  inizia(lettura: LetturaFile, byteUscita: number): Promise<void>
  /** Un pezzo, nell'ordine; la memoria dietro `pezzo` non si riusa dopo il ritorno. */
  scrivi(pezzo: Buffer): Promise<void>
}

/** Un motivo del registro per un rifiuto di `consenti`. */
function motivoDaRifiuto(motivo: string): MotivoInterruzione {
  return motivo === MOTIVO_STUDIO_CHIUSO ? 'studio-chiuso' : 'radice-revocata'
}

/** Il file è un Part10 se i byte 128-131 sono `DICM` (la stessa prova del gestore). */
function haMagic(buf: Buffer): boolean {
  return buf.length >= 132 && buf.toString('latin1', 128, 132) === 'DICM'
}

// Errori interni: nessuno esce dal modulo.
class AttesaAnnullata extends Error {}
class FuoriRadiceReale extends Error {}
class ErroreLetturaCorta extends Error {
  readonly code = 'LETTURA_CORTA'
}
/** Un'eccezione del consumatore: non è un guasto del file. */
class ErroreConsumatore extends Error {
  constructor(readonly causa: unknown) {
    super('errore-consumatore')
  }
}

const FORMA_CODICE = /^[A-Z][A-Z0-9_]{0,23}$/

export function codiceDi(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && FORMA_CODICE.test(code) ? code : 'ERRORE_SENZA_CODICE'
}

/** Il dataset e che cosa se ne è letto da un buffer (prefisso o file intero). */
interface Parse {
  ds: dicomParser.DataSet | undefined
  /** Il parse si è interrotto prima del Pixel Data (buffer troncato): `ds` è quello parziale. */
  troncato: boolean
  headerless: HeaderlessParse | null
}

/** Parse fino al Pixel Data; da un buffer troncato `dicom-parser` lancia, ma porta il dataset parziale. */
function parseDataset(buf: Buffer, part10: boolean): Parse {
  if (!part10) {
    const headerless = parseHeaderless(buf, PIXEL_DATA_TAG)
    return { ds: headerless?.dataSet, troncato: false, headerless }
  }
  try {
    return { ds: dicomParser.parseDicom(buf, { untilTag: PIXEL_DATA_TAG }), troncato: false, headerless: null }
  } catch (err) {
    const parziale = (err as { dataSet?: dicomParser.DataSet } | undefined)?.dataSet
    return { ds: parziale, troncato: true, headerless: null }
  }
}

function testoDi(ds: dicomParser.DataSet | undefined, tag: string): string | undefined {
  try {
    return pulisci(ds?.string(tag))
  } catch {
    return undefined
  }
}

/**
 * Un valore testuale **com'è nei byte** (un carattere per byte, come `ds.string`), senza il solo
 * padding: spazi 0x20 iniziali e finali, NUL finali. `ds.string` di dicom-parser fa
 * `trim()` e toglie anche A0 e tabulazioni: due PatientID che differiscono per quei byte
 * diventerebbero lo stesso. Si ferma al primo NUL, come `readFixedString`.
 */
function grezzoDi(ds: dicomParser.DataSet | undefined, tag: string): string | undefined {
  const el = ds?.elements[tag]
  if (!ds || !el || el.length === undefined || el.length === 0 || el.length === 0xffffffff) return undefined
  if (el.dataOffset + el.length > ds.byteArray.length) return undefined
  let fine = el.dataOffset
  while (fine < el.dataOffset + el.length && ds.byteArray[fine] !== 0) fine++
  return normalizzaIdentificativo(Buffer.from(ds.byteArray.buffer, ds.byteArray.byteOffset + el.dataOffset, fine - el.dataOffset).toString('latin1'))
}

/** I byte originali di un valore testuale, senza il riempimento finale (spazi e NUL). */
function byteDi(ds: dicomParser.DataSet | undefined, tag: string): Uint8Array | undefined {
  const el = ds?.elements[tag]
  if (!ds || !el || el.length === undefined || el.length === 0 || el.length === 0xffffffff) return undefined
  if (el.dataOffset + el.length > ds.byteArray.length) return undefined
  let fine = el.dataOffset + el.length
  while (fine > el.dataOffset && (ds.byteArray[fine - 1] === 0x20 || ds.byteArray[fine - 1] === 0x00)) fine--
  return fine === el.dataOffset ? undefined : Uint8Array.prototype.slice.call(ds.byteArray, el.dataOffset, fine)
}

function interoDi(ds: dicomParser.DataSet | undefined, tag: string): number | undefined {
  try {
    return ds?.elements[tag] ? ds.uint16(tag) : undefined
  } catch {
    return undefined
  }
}

/** Dal dataset ai valori delle chiavi del DICOMDIR scritto: quelli che ci sono e non sono vuoti. */
export function valoriDicomdirDi(ds: dicomParser.DataSet | undefined): ValoriFile {
  const v: ValoriFile = {}
  const t = (k: keyof ValoriFile, tag: string): void => {
    const x = testoDi(ds, tag)
    if (x !== undefined) (v as Record<string, unknown>)[k] = x
  }
  const b = (k: keyof ValoriFile, tag: string): void => {
    const x = byteDi(ds, tag)
    if (x !== undefined) (v as Record<string, unknown>)[k] = x
  }
  t('charset', 'x00080005')
  b('patientName', 'x00100010')
  b('patientId', 'x00100020')
  b('studyDescription', 'x00081030')
  b('studyId', 'x00200010')
  b('accessionNumber', 'x00080050')
  b('institutionName', 'x00080080')
  b('institutionAddress', 'x00080081')
  b('performingPhysiciansName', 'x00081050')
  b('documentTitle', 'x00420010')
  b('mimeType', 'x00420012')
  b('hl7InstanceIdentifier', 'x0040e001')
  t('patientBirthDate', 'x00100030')
  t('patientSex', 'x00100040')
  t('studyDate', 'x00080020')
  t('studyTime', 'x00080030')
  t('modality', 'x00080060')
  t('seriesNumber', 'x00200011')
  t('instanceNumber', 'x00200013')
  t('contentDate', 'x00080023')
  t('contentTime', 'x00080033')
  t('relatedGeneralSopClassUid', 'x0008001a')
  const righe = interoDi(ds, 'x00280010')
  if (righe !== undefined) v.rows = righe
  const colonne = interoDi(ds, 'x00280011')
  if (colonne !== undefined) v.columns = colonne
  t('imageType', 'x00080008')
  t('calibrationImage', 'x00500004')
  t('lossyImageCompressionRatio', 'x00282112')
  t('frameOfReferenceUid', 'x00200052')
  t('synchronizationFrameOfReferenceUid', 'x00200200')
  t('numberOfFrames', 'x00280008')
  t('acquisitionTimeSynchronized', 'x00181800')
  t('acquisitionDateTime', 'x0008002a')
  t('imagePositionPatient', 'x00200032')
  t('imageOrientationPatient', 'x00200037')
  t('pixelSpacing', 'x00280030')
  return v
}

/** Un handle aperto, con la sua chiusura che è **una sola promessa**, attesa da chi la chiede. */
interface Aperto {
  fh: Handle
  chiudi: () => Promise<void>
  dimensione: number
  prefisso: Buffer
}

/** Un guasto da classificare: un errore di I/O (anche la lettura corta), o il volume del file diverso. */
type Guasto = { tipo: 'errore'; err: unknown } | { tipo: 'volume-diverso' }

type Modo = 'prefisso' | 'copia'

async function leggiEsportazione(
  ctx: ContestoLettura,
  voce: VoceLettura,
  modo: Modo,
  consumatore?: ConsumatoreCopia
): Promise<EsitoCopia> {
  const soglia = ctx.soglie?.buffer ?? DICOMFS_BUFFER_MAX
  const lunghezzaPrefisso = ctx.soglie?.prefisso ?? PREFISSO_ESPORTAZIONE
  const pezzo = ctx.soglie?.pezzo ?? PEZZO_ESPORTAZIONE
  const path = ctx.path ?? nodePath
  const insensibile = ctx.insensibile ?? (process.platform === 'win32' || process.platform === 'darwin')
  const ritenta = (): void => ctx.ritentativo?.()

  // Il SOP e lo studio letti, una volta noti, entrano in ogni `consenti` successivo (come nel gestore).
  let sopLetto: string | undefined
  let studioLetto: string | undefined
  let iniziato = false
  let consegnati = 0
  let aperto: Aperto | undefined

  const ferma = (): MotivoInterruzione | undefined => {
    const a = ctx.annullo()
    if (a !== undefined) return a
    const e = ctx.registro.consenti(voce.chiave, voce.file, ctx.radici, sopLetto, studioLetto)
    return e.esito === 'ok' ? undefined : motivoDaRifiuto(e.motivo)
  }
  const fermo = (): boolean => ferma() !== undefined
  const interrotta = (motivo: MotivoInterruzione): EsitoInterruzione => ({ esito: 'interruzione', motivo, iniziato, consegnati })

  /**
   * Ogni uscita passa da qui: l'handle si chiude (una promessa sola, attesa), poi, **dopo l'ultimo
   * `await`**, `consenti`. Un esito diverso da un'interruzione che trova un rifiuto diventa
   * un'interruzione.
   */
  const uscita = async (esito: EsitoCopia): Promise<EsitoCopia> => {
    if (aperto) await aperto.chiudi()
    if (esito.esito === 'interruzione') return esito
    const m = ferma()
    return m === undefined ? esito : interrotta(m)
  }

  /** La classificazione unica dei guasti (vedi l'intestazione del modulo). */
  const classifica = async (guasto: Guasto, apertura: Apertura): Promise<EsitoCopia> => {
    let m = ferma()
    if (m !== undefined) return interrotta(m)
    if (guasto.tipo === 'volume-diverso') return interrotta('disco-cambiato')
    const err = guasto.err
    if (err instanceof AttesaAnnullata || err instanceof ScanCancelledError) return interrotta('annullata')
    if (err instanceof FuoriRadiceReale) return interrotta('contenuto-cambiato')
    let dev: number | undefined
    try {
      dev = await ctx.io.statDev(apertura.root)
    } catch {
      dev = undefined
    }
    m = ferma()
    if (m !== undefined) return interrotta(m)
    if (dev === undefined) return interrotta('supporto-perso')
    if (!stessoVolume(apertura, dev)) return interrotta('disco-cambiato')
    return {
      esito: 'illeggibile',
      codice: codiceDi(err),
      corta: err instanceof ErroreLetturaCorta,
      iniziato,
      consegnati
    }
  }

  /** Un'attesa di precedenza: se annullata, interrompe il tentativo. */
  const attesa = async (): Promise<void> => {
    if ((await ctx.attendi()) === 'annullata') throw new AttesaAnnullata()
  }
  /** Il controllo che ogni lettura fa fra un blocco e l'altro: un'interruzione già decisa ferma il tentativo. */
  const primaDiLeggere = (): void => {
    if (fermo()) throw new ScanCancelledError()
  }
  /** Una lettura dall'handle già aperto: i soli ritentativi aspettano la precedenza. */
  const rileggi = <T>(op: () => Promise<T>): Promise<T> => {
    let ritentato = false
    return ctx.retry(
      async () => {
        if (ritentato) await attesa()
        ritentato = true
        return op()
      },
      fermo,
      ritenta
    )
  }

  // 1. `consenti` e percorso reale sotto la radice reale.
  const primo = ctx.registro.consenti(voce.chiave, voce.file, ctx.radici)
  const m0 = ctx.annullo()
  if (m0 !== undefined) return interrotta(m0)
  if (primo.esito !== 'ok') return interrotta(motivoDaRifiuto(primo.motivo))
  const apertura = primo.apertura

  try {
    // 2-3. Attesa di precedenza, percorso reale, apertura, volume, prefisso: **un tentativo**, ritentato
    // sui soli errori transitori e con l'attesa prima di ogni tentativo.
    const tentativo = await ctx.retry<Aperto | 'volume-diverso'>(
      async () => {
        await attesa()
        const reale = await ctx.io.realpath(voce.file)
        const radiceReale = await ctx.io.realpath(apertura.root)
        const norm = (p: string): string => (insensibile ? p.toLowerCase() : p)
        if (!isInside(norm(radiceReale), norm(reale), path)) throw new FuoriRadiceReale()
        const fh = await ctx.io.open(voce.file)
        let chiusura: Promise<void> | undefined
        const chiudi = (): Promise<void> => (chiusura ??= fh.close().catch(() => undefined))
        let consegnato = false
        try {
          const st = await fh.stat()
          if (!stessoVolume(apertura, st.dev)) return 'volume-diverso'
          const lunghezza = Math.min(st.size, lunghezzaPrefisso)
          const prefisso = await readPrefix(fh as FileHandle, lunghezza, primaDiLeggere)
          if (prefisso.length < lunghezza) throw new ErroreLetturaCorta()
          consegnato = true
          return { fh, chiudi, dimensione: st.size, prefisso }
        } finally {
          if (!consegnato) await chiudi()
        }
      },
      fermo,
      ritenta
    )
    if (tentativo === 'volume-diverso') return await classifica({ tipo: 'volume-diverso' }, apertura)
    aperto = tentativo
    const dimensione = aperto.dimensione
    const fh = aperto.fh
    {
      const m = ferma()
      if (m !== undefined) return await uscita(interrotta(m))
    }

    // 3 (seguito). Identità; se è incompleta, o in copia il dataset è troncato, o senza preambolo, o il Pixel
    // Data non si vede (il parse del prefisso può finire pulito proprio prima del suo tag, e un file
    // troncato passerebbe), e il file sta nella soglia, il file intero dallo stesso handle e un secondo parse.
    let buf = aperto.prefisso
    let intero = buf.length === dimensione
    const part10 = haMagic(buf)
    let parse = parseDataset(buf, part10)
    let letto = identitaDi(buf, part10, parse.headerless?.dataSet)
    const completa = (l: IdentitaFile): boolean => l.sop !== undefined && l.studio !== undefined
    const serveIntero = (): boolean =>
      !intero &&
      dimensione <= soglia &&
      (!completa(letto) || (modo === 'copia' && (part10 ? parse.troncato || !parse.ds?.elements[PIXEL_DATA_TAG] : true)))
    if (serveIntero()) {
      buf = await rileggi(async () => {
        const letti = await readPrefix(fh as FileHandle, dimensione, primaDiLeggere)
        if (letti.length < dimensione) throw new ErroreLetturaCorta()
        return letti
      })
      intero = true
      parse = parseDataset(buf, part10)
      letto = identitaDi(buf, part10, parse.headerless?.dataSet)
    }
    sopLetto = letto.sop
    studioLetto = letto.studio

    // 4. Dopo l'ultimo `await` di lettura: `consenti` col SOP letto, poi la guardia del SOP.
    const m1 = ferma()
    if (m1 !== undefined) return await uscita(interrotta(m1))
    if (!completa(letto)) return await uscita({ esito: 'non-rappresentabile', motivo: 'identita-illeggibile' })

    // 5. La guardia del SOP contro il registro (legge `attesa`, non la scrive), PRIMA del riscontro
    // dell'identità.
    const guardia = sopCoerente(ctx.registro.attesa(voce.chiave, voce.file), letto)
    if (guardia.esito === 'interruzione') return await uscita(interrotta(guardia.motivo))
    if (guardia.esito === 'non-rappresentabile') return await uscita({ esito: 'non-rappresentabile', motivo: 'senza-sop-instance' })

    const rappresentabilita = valutaRappresentabilita(buf, part10, parse.headerless)
    const ds = parse.ds
    const emittente = grezzoDi(ds, 'x00100021')
    const lettura: LetturaFile = {
      dimensione,
      part10,
      letto,
      // PatientID e nome ai byte, senza `trim()`: `letto` resta la vista del gestore.
      identita: {
        studio: letto.studio,
        paziente: grezzoDi(ds, 'x00100020') ?? letto.paziente,
        ...(emittente !== undefined ? { emittente } : {}),
        nome: grezzoDi(ds, 'x00100010'),
        charset: testoDi(ds, 'x00080005')
      },
      sop: letto.sop as string,
      serie: testoDi(ds, 'x0020000e'),
      sopClass: testoDi(ds, 'x00080016'),
      transferSyntax: rappresentabilita.rappresentabile
        ? rappresentabilita.transferSyntax
        : part10
          ? undefined
          : parse.headerless?.transferSyntax,
      valori: valoriDicomdirDi(ds),
      rappresentabilita,
      valoriIncompleti: part10 ? parse.troncato : false,
      immagine: Boolean(ds?.elements[PIXEL_DATA_TAG] && ds.elements['x00280010'] && ds.elements['x00280011'])
    }
    // Il Pixel Data è tutto nel file? Un file la cui lunghezza dichiarata
    // supera i byte presenti è illeggibile, mai copiato né dichiarato copiato. Prima di `inizia`:
    // nessun file di destinazione, e un guasto passa da `classifica` (disco cambiato e supporto perso
    // hanno la precedenza). Il tronco della lunghezza definita non costa letture, ed è il solo che si
    // guarda per il riferimento; la sequenza incapsulata (lunghezza indefinita) si cammina solo in copia.
    const pixel = ds?.elements[PIXEL_DATA_TAG]
    if (ds && pixel) {
      const gonfiato = part10 && rappresentabilita.rappresentabile && rappresentabilita.transferSyntax === TS_DEFLATED
      const presenti = gonfiato ? ds.byteArray.length : dimensione
      if (!lunghezzaIndefinita(pixel)) {
        if (!valoreDefinitoCompleto(pixel, presenti)) throw new ErroreLetturaCorta()
      } else if (modo === 'copia') {
        const inMemoria = gonfiato ? ds.byteArray : intero ? buf : undefined
        const completa = await rileggi(() =>
          sequenzaIncapsulataCompleta(pixel, presenti, (pos, n) =>
            inMemoria
              ? Promise.resolve(Buffer.from(inMemoria.subarray(pos, pos + n)))
              : leggiIntervallo(fh as FileHandle, pos, n, primaDiLeggere)
          )
        )
        if (!completa) throw new ErroreLetturaCorta()
      }
    }
    if (modo === 'prefisso') return await uscita({ esito: 'ok', lettura, consegnati: 0 })

    // 6. Copia. Prima la rappresentabilità, poi il byte d'uscita.
    if (!rappresentabilita.rappresentabile) {
      return await uscita({ esito: 'non-rappresentabile', motivo: rappresentabilita.motivo })
    }
    let uscitaIntera: Buffer | undefined
    if (!part10) {
      if (!intero || dimensione > soglia) {
        return await uscita({ esito: 'non-rappresentabile', motivo: 'senza-preambolo-oltre-soglia' })
      }
      try {
        uscitaIntera = wrapAsPart10Completo(
          buf,
          rappresentabilita.transferSyntax,
          rappresentabilita.sopClassUID,
          rappresentabilita.sopInstanceUID
        )
      } catch (err) {
        if (err instanceof RangeError) return await uscita({ esito: 'non-rappresentabile', motivo: 'uid-non-valido' })
        throw err
      }
    }
    const byteUscita = uscitaIntera ? uscitaIntera.length : dimensione

    const destinatario = consumatore as ConsumatoreCopia
    const consegna = async (parte: Buffer): Promise<void> => {
      try {
        await destinatario.scrivi(parte)
      } catch (err) {
        throw new ErroreConsumatore(err)
      }
      consegnati += parte.length
    }

    iniziato = true
    try {
      await destinatario.inizia(lettura, byteUscita)
    } catch (err) {
      throw new ErroreConsumatore(err)
    }

    if (uscitaIntera || intero) {
      // In memoria (file senza preambolo avvolto, o già letto per intero): a pezzi, con i ricontrolli.
      const sorgente = uscitaIntera ?? buf
      for (let da = 0; da < sorgente.length; da += pezzo) {
        const m = ferma()
        if (m !== undefined) return await uscita(interrotta(m))
        await consegna(sorgente.subarray(da, Math.min(sorgente.length, da + pezzo)))
      }
    } else {
      // Un Part10 grande: il prefisso già letto, poi pezzi dallo stesso handle.
      let m = ferma()
      if (m !== undefined) return await uscita(interrotta(m))
      await consegna(aperto.prefisso)
      let posizione = aperto.prefisso.length
      while (posizione < dimensione) {
        m = ferma()
        if (m !== undefined) return await uscita(interrotta(m))
        const n = Math.min(pezzo, dimensione - posizione)
        const da = posizione
        const parte = await rileggi(() => leggiIntervallo(fh as FileHandle, da, n, primaDiLeggere))
        if (parte.length < n) throw new ErroreLetturaCorta()
        // Dopo la lettura, prima di consegnare: «Chiudi» può essere arrivato mentre il disco rispondeva.
        m = ferma()
        if (m !== undefined) return await uscita(interrotta(m))
        await consegna(parte)
        posizione += parte.length
      }
      // 7. Byte letti uguali alla dimensione del file, altrimenti lettura corta.
      if (posizione !== dimensione) throw new ErroreLetturaCorta()
    }
    if (consegnati !== byteUscita) throw new ErroreLetturaCorta()
    return await uscita({ esito: 'ok', lettura, consegnati })
  } catch (err) {
    // 8. L'handle si chiude (una promessa, attesa) prima di decidere l'esito.
    if (aperto) await aperto.chiudi()
    if (err instanceof ErroreConsumatore) throw err.causa
    return await uscita(await classifica({ tipo: 'errore', err }, apertura))
  }
}

/**
 * Il **solo prefisso** di un file per il file di riferimento (passi 1-4 del lettore, più la guardia del SOP):
 * niente copia, l'handle è chiuso prima della risposta. L'esito `ok` porta l'identità completa.
 * Un file la cui identità non si legge è `non-rappresentabile` (`identita-illeggibile`): il chiamante
 * passa al candidato successivo, come per un guasto del file.
 */
export async function leggiPrefissoEsportazione(ctx: ContestoLettura, voce: VoceLettura): Promise<EsitoPrefisso> {
  const e = await leggiEsportazione(ctx, voce, 'prefisso')
  return e.esito === 'ok' ? { esito: 'ok', lettura: e.lettura } : e
}

/**
 * La copia di un file verso `consumatore` (passi 1-8 del lettore). Per un Part10, il prefisso e poi
 * pezzi dallo stesso handle, byte identici; per un senza preambolo, il meta-gruppo completo più il
 * dataset. Fra un pezzo e l'altro `consenti` e annullo sono ricontrollati. Su qualunque esito diverso da
 * `ok` l'handle è già chiuso e il chiamante rimuove il suo file se `iniziato`.
 */
export function copiaFileEsportazione(
  ctx: ContestoLettura,
  voce: VoceLettura,
  consumatore: ConsumatoreCopia
): Promise<EsitoCopia> {
  return leggiEsportazione(ctx, voce, 'copia', consumatore)
}
