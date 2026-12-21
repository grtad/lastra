import type { FileHandle } from 'node:fs/promises'

/**
 * Legge esattamente `length` byte dall'inizio del file, o quanti ne restano fino a EOF.
 *
 * `FileHandle.read()` può legittimamente restituire meno byte di quanti richiesti, e su
 * supporto ottico lo fa davvero: chi ignora `bytesRead` si ritrova la coda del buffer a zero,
 * il parse fallisce e il file sparisce senza un segno. Lo scanner aveva già il ciclo; il
 * protocollo `dicomfs://` e la sonda di rilevamento del disco no, e su una lettura corta
 * rispondevano rispettivamente "non è un DICOM" (immagine nera) e "nessun disco trovato".
 * Vive in un modulo suo proprio perché i chiamanti sono tre: il ciclo va scritto una volta,
 * o il quarto chiamante lo dimenticherà di nuovo.
 *
 * `beforeRead` viene invocata prima di ogni lettura e può sollevare per interrompere: lo
 * scanner la usa per controllare la cancellazione anche dentro un file grande, senza che
 * questo modulo debba sapere che cos'è una scansione.
 */
export async function readPrefix(
  fh: FileHandle,
  length: number,
  beforeRead?: () => void
): Promise<Buffer> {
  return readFrom(fh, Buffer.allocUnsafe(length), 0, beforeRead)
}

/**
 * Completa `buffer` con i byte del file dalla posizione `from` in poi, stesso ciclo e stessa
 * gestione dell'EOF di `readPrefix` (che è il caso `from = 0`). I primi `from` byte del buffer
 * sono del chiamante e restano come sono. Serve alle sonde crescenti dello scanner, che
 * continuano la sonda precedente invece di rileggere il file da capo.
 *
 * `onBytes` riceve i byte di ogni singola lettura riuscita, **mentre** avvengono: se una lettura
 * successiva solleva, quelli già letti sono comunque stati dichiarati. Contarli a ciclo finito li
 * perdeva (4 KB letti prima di un EIO spariti dal registro).
 */
export async function readFrom(
  fh: FileHandle,
  buffer: Buffer,
  from: number,
  beforeRead?: () => void,
  onBytes?: (n: number) => void
): Promise<Buffer> {
  const length = buffer.length
  let offset = from
  while (offset < length) {
    beforeRead?.()
    const { bytesRead } = await fh.read(buffer, offset, length - offset, offset)
    if (bytesRead === 0) break // EOF: il file è più corto di quanto dichiarato dallo stat
    onBytes?.(bytesRead)
    offset += bytesRead
  }
  return offset === length ? buffer : buffer.subarray(0, offset)
}

/**
 * Legge fino a `n` byte del file a partire dalla **posizione `pos` del file**, in un buffer nuovo
 * che comincia da zero (la copia di un file grande a pezzi, per l'esportazione).
 * Stesso ciclo e stesso EOF di `readFrom`, ma `readFrom` usa `from` sia come posizione nel file sia
 * come posizione nel buffer (le sonde crescenti dello scanner, dove il buffer è il file da capo):
 * per un pezzo a metà file in un buffer piccolo non serve. Quando il file finisce prima, il buffer
 * restituito è più corto di `n`: sta a chi chiama decidere se è una lettura corta.
 */
export async function leggiIntervallo(
  fh: FileHandle,
  pos: number,
  n: number,
  beforeRead?: () => void,
  onBytes?: (n: number) => void
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(n)
  let letti = 0
  while (letti < n) {
    beforeRead?.()
    const { bytesRead } = await fh.read(buffer, letti, n - letti, pos + letti)
    if (bytesRead === 0) break // EOF: il file finisce prima di pos + n
    onBytes?.(bytesRead)
    letti += bytesRead
  }
  return letti === n ? buffer : buffer.subarray(0, letti)
}
