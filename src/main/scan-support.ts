/**
 * Sostegno alla scansione senza stato di scansione: costanti di I/O e di lotto, cancellazione,
 * ritentativi, la coda limitata, il batcher dei record, la chiave di confronto dei percorsi e la
 * ricerca del DICOMDIR. Nessuno stato di modulo. Dipendenze ammesse: `node:fs`, `node:path`,
 * i tipi di `scanner.ts`. Nessun effetto all'importazione.
 *
 * Vincolo del disco finto: `scripts/test-scan.ts` sostituisce a runtime i metodi dell'oggetto
 * `fs.promises`, quindi si importa `{ promises as fs }` e si chiama `fs.readdir(...)` **al
 * momento dell'uso**: mai destrutturare né catturare i metodi all'importazione.
 * (Estratto da `scanner.ts`.)
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { RawInstance, ScanCounters } from './scanner'
import type { RawDocument } from '../shared/ipc'

// I lettori ottici falliscono singole letture in modo transitorio (settore lento da agganciare,
// disco appena inserito, testina sotto stress per la concorrenza). Senza ritentare, ogni
// fallimento faceva sparire un'immagine — o un'intera serie, se a fallire era una readdir —
// dall'indice, in silenzio.
export const IO_RETRIES = 2
export const IO_RETRY_DELAY_MS = 150
export const TRANSIENT_IO_CODES = new Set(['EIO', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'UNKNOWN'])
// Permesso negato o file sparito non sono guasti del supporto: succedono sui file di sistema
// del disco e non vanno conteggiati, o l'avviso "elementi illeggibili" suonerebbe sempre.
export const IGNORED_ERROR_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ELOOP', 'ENOTDIR'])

// La coda esiste per non tenere in memoria l'albero di un disco patologico, non per frenare il
// cammino: un percorso costa un centinaio di byte, ventimila costano un paio di MB. Con 512 il
// produttore restava bloccato dai worker e il **denominatore della barra** (che si conosce solo
// a cammino finito) arrivava a scansione quasi conclusa — misurato: al 77% su 2300 file.
export const PATH_QUEUE_CAPACITY = 20000
// Quanti "possibili DICOM" (vedi `verifica`) la verifica del DICOMDIR apre senza chiedersi altro.
// Ai costi per file non DICOM misurati nei registri di dischi reali (da 0,05 s in `IHE_PDI` di un
// disco a 0,44 s in quella di un altro) cinquanta aperture sono fra 3 e 22 s; la `jre` da 403
// file di un viewer di corredo sta sopra la soglia, un'immagine o una serie corta dimenticate dal
// masterizzatore sotto.
export const POSSIBILI_DICOM_DA_SONDARE = 50
export const BATCH_SIZE = 150
export const BATCH_MAX_WAIT_MS = 250
export const CANCEL_POLL_MS = 25

/**
 * Chiave con cui si confrontano due percorsi. Su Windows e macOS il filesystem non distingue
 * maiuscole e minuscole, e i produttori di CD non sono coerenti: un DICOMDIR che scrive
 * `DICOM\IM000001` su un disco i cui file si chiamano `dicom/im000001` descrive gli stessi file.
 * Confrontandoli alla lettera la verifica del DICOMDIR direbbe che **tutti** i file elencati mancano e che
 * **tutti** quelli sul disco sono in eccesso: si perderebbe il vantaggio del DICOMDIR e in più
 * si dichiarerebbero migliaia di illeggibili inesistenti. Il rischio opposto — due file che
 * differiscono solo per maiuscole trattati come uno — su un disco DICOM non si dà.
 */
export const confrontoInsensibile = process.platform === 'win32' || process.platform === 'darwin'
export function chiavePercorso(filePath: string): string {
  const risolto = path.resolve(filePath)
  return confrontoInsensibile ? risolto.toLowerCase() : risolto
}

export class ScanCancelledError extends Error {}

export function throwIfCancelled(isCancelled: () => boolean): void {
  if (isCancelled()) throw new ScanCancelledError()
}

/**
 * True se l'errore indica una lettura fallita del supporto (e quindi possibile perdita di dati).
 *
 * Un'eccezione **senza** `code` non viene da `fs`: è un difetto nostro (un tag letto male, un
 * `undefined` dereferenziato nel parse) travestito da disco graffiato. Contarla fra gli
 * illeggibili resta la scelta giusta — un'immagine che non arriva all'indice va dichiarata,
 * qualunque ne sia la causa — ma finiva nel conteggio e basta: la barra di stato annunciava
 * "n file illeggibili" e chiunque leggesse dava la colpa al CD, mentre il vero guasto era nel
 * codice e non lasciava traccia da nessuna parte. Da qui il `console.error`: il conteggio non
 * cambia, ma il bug smette di nascondersi dietro il supporto.
 */
export function isMediaFailure(err: unknown, contesto?: string): boolean {
  const code = (err as NodeJS.ErrnoException).code
  if (code === undefined) {
    console.error(`SCAN: eccezione non I/O su ${contesto ?? 'percorso ignoto'}`, err)
    return true
  }
  return !IGNORED_ERROR_CODES.has(code)
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** L'attesa spezzata evita che il lettore continui a lavorare per tutto il backoff dopo "Chiudi". */
export async function waitForRetry(ms: number, isCancelled: () => boolean): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    await sleep(Math.min(CANCEL_POLL_MS, end - Date.now()))
    throwIfCancelled(isCancelled)
  }
}

/** Ritenta l'operazione sui soli errori di I/O transitori; gli altri risalgono subito. */
export async function withIoRetry<T>(
  op: () => Promise<T>,
  isCancelled: () => boolean,
  onRetry?: (code: string) => void
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    throwIfCancelled(isCancelled)
    try {
      return await op()
    } catch (err) {
      if (err instanceof ScanCancelledError) throw err
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= IO_RETRIES || code === undefined || !TRANSIENT_IO_CODES.has(code)) throw err
      onRetry?.(code)
      throwIfCancelled(isCancelled)
      await waitForRetry(IO_RETRY_DELAY_MS * (attempt + 1), isCancelled)
    }
  }
}

/**
 * La coda resta limitata perché un CD può contenere decine di migliaia di file. L'attesa del
 * produttore controlla periodicamente la cancellazione: se i worker si fermano a coda piena,
 * il produttore non deve restare bloccato per sempre in attesa di spazio.
 */
export class BoundedAsyncQueue<T> {
  private readonly values: T[] = []
  private readonly readers: Array<(value: T | undefined) => void> = []
  private readonly spaceWaiters = new Set<() => void>()
  private closed = false

  constructor(private readonly capacity: number) {}

  async push(value: T, isCancelled: () => boolean): Promise<boolean> {
    while (!this.closed && this.values.length >= this.capacity) {
      if (isCancelled()) return false
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout>
        const wake = (): void => {
          clearTimeout(timer)
          this.spaceWaiters.delete(wake)
          resolve()
        }
        timer = setTimeout(wake, CANCEL_POLL_MS)
        this.spaceWaiters.add(wake)
      })
    }
    if (this.closed || isCancelled()) return false

    const reader = this.readers.shift()
    if (reader) reader(value)
    else this.values.push(value)
    return true
  }

  async take(): Promise<T | undefined> {
    if (this.values.length > 0) {
      const value = this.values.shift() as T
      this.wakeProducer()
      return value
    }
    if (this.closed) return undefined
    return new Promise((resolve) => this.readers.push(resolve))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const reader of this.readers.splice(0)) reader(undefined)
    for (const wake of [...this.spaceWaiters]) wake()
  }

  private wakeProducer(): void {
    const wake = this.spaceWaiters.values().next().value
    if (wake) wake()
  }
}

export class RecordBatcher {
  private records: RawInstance[] = []
  /** I referti PDF: escono con lo stesso flush delle immagini, sullo stesso canale. */
  private documenti: RawDocument[] = []
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly onBatch: (records: RawInstance[], progress: ScanCounters, documenti?: RawDocument[]) => void,
    private readonly isCancelled: () => boolean,
    /** Contatori al momento del flush: viaggiano col lotto, vedi ScanOptions.onBatch. */
    private readonly counters: () => ScanCounters
  ) {}

  add(record: RawInstance): void {
    if (this.isCancelled()) return
    this.records.push(record)
    this.dopoAggiunta()
  }

  addDocument(documento: RawDocument): void {
    if (this.isCancelled()) return
    this.documenti.push(documento)
    this.dopoAggiunta()
  }

  private dopoAggiunta(): void {
    if (this.records.length + this.documenti.length >= BATCH_SIZE) {
      this.flush()
    } else if (this.timer === null) {
      // Il timer parte dal primo record del lotto, così una serie piccola non aspetta la fine
      // del cammino del disco prima di diventare visibile.
      this.timer = setTimeout(() => this.flush(), BATCH_MAX_WAIT_MS)
    }
  }

  finish(cancelled: boolean): void {
    if (cancelled) this.discard()
    else this.flush()
  }

  private flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.isCancelled()) {
      this.records = []
      this.documenti = []
      return
    }
    if (this.records.length === 0 && this.documenti.length === 0) return
    const records = this.records
    const documenti = this.documenti
    this.records = []
    this.documenti = []
    // Il terzo argomento c'è solo se c'è qualcosa da dire: chi non conosce i referti (i test, i
    // chiamanti di prima) vede esattamente le chiamate di prima.
    if (documenti.length > 0) this.onBatch(records, this.counters(), documenti)
    else this.onBatch(records, this.counters())
  }

  private discard(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.records = []
    this.documenti = []
  }
}

/**
 * Cerca il DICOMDIR nella radice del fileset. Per lo standard sta lì e solo lì (PS3.10 §8.6):
 * cercarlo altrove significherebbe camminare l'albero, cioè pagare la ricerca della testina
 * che il DICOMDIR serve proprio a evitare. Una sola `readdir`.
 */
export async function findDicomdir(root: string, isCancelled: () => boolean): Promise<string | null> {
  try {
    const entries = await withIoRetry(() => fs.readdir(root, { withFileTypes: true }), isCancelled)
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (entry.name.toUpperCase() === 'DICOMDIR') return path.join(root, entry.name)
    }
  } catch {
    // radice illeggibile: se ne accorgerà la scansione completa, che è il ripiego di tutto
  }
  return null
}

