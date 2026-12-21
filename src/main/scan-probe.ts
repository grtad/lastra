/**
 * Lettura e interpretazione dell'header di un file: sonde crescenti, estrazione dei tag,
 * riconoscimento di Part10 e degli oggetti senza pixel. Fa I/O e misura tempi, quindi non è
 * "puro": è **senza stato di scansione**. `OPEN_DELAY_MS` si legge all'importazione, come prima.
 * Dipendenze ammesse: `node:fs`, `dicom-parser`, `headerless-dicom.ts`, `read-prefix.ts`,
 * `scan-support.ts`, i tipi di `scanner.ts`. Nessun effetto all'importazione.
 *
 * Vincolo del disco finto: `fs.open(...)` si chiama al momento dell'uso (vedi `scan-support.ts`).
 * (Estratto da `scanner.ts`.)
 */
import { promises as fs } from 'node:fs'
import dicomParser from 'dicom-parser'
import { haMagicDicm, parseHeaderless, PIXEL_DATA_TAG } from './headerless-dicom'
import { readFrom } from './read-prefix'
import { throwIfCancelled, waitForRetry } from './scan-support'
import { variabileDiProva } from './variabili-prova'
import type { RawInstance } from './scanner'
import type { RawDocument } from '../shared/ipc'

// Sonde crescenti. L'header di un DICOM sta quasi sempre entro 64 KB: leggerne 512 KB per
// ognuno dei 2000+ file di un CD significa quasi un gigabyte di letture ottiche inutili,
// lente e occasione in più di errori di lettura. Si sale di livello solo quando il parse
// non produce i tag essenziali, fino alla lettura del file intero.
export const PROBE_STEPS = [64 * 1024, 512 * 1024]
/** Prima sonda di serie, esportata perché il registro dichiari il valore effettivo dello scanner. */
export const DEFAULT_FIRST_PROBE_BYTES = PROBE_STEPS[0]
// Tetto alla lettura dell'header: nessun header reale arriva a tanto, e senza un limite un
// file enorme (un multiframe da centinaia di MB, o un binario che ha superato per caso il
// controllo di plausibilità) si sarebbe fatto rileggere per intero dal lettore ottico.
export const MAX_HEADER_BYTES = 8 * 1024 * 1024
// Sotto questa dimensione non ci può stare un'immagine DICOM.
export const MIN_FILE_BYTES = 200

// Solo per i test (come DVIEW_AUTORUN, DVIEW_MEDIA_ROOTS, DVIEW_SHOT_DIR): ritardo artificiale
// per **file aperto**, per simulare la ricerca della testina di un lettore ottico. Sui dati
// sintetici la scansione finisce in pochi millisecondi ed esce un lotto solo: senza rallentarla
// il caricamento progressivo non viene mai esercitato, e la barra di avanzamento non fa in tempo
// a comparire. Il ritardo sta sull'apertura e non sulla lettura perché è lì che sta il costo
// vero di un CD: una ricerca della testina per file, indipendentemente dai byte letti.
// A variabile assente, o senza DVIEW_AUTORUN (`variabileDiProva`), il valore è 0 e il codice di
// produzione non paga nulla.
export const OPEN_DELAY_MS = Number(variabileDiProva('DVIEW_SCAN_DELAY_MS')) || 0

export function num(ds: dicomParser.DataSet, tag: string): number | undefined {
  const s = ds.string(tag)
  if (s === undefined || s === '') return undefined
  const v = parseFloat(s.split('\\')[0])
  return Number.isFinite(v) ? v : undefined
}

export function nums(ds: dicomParser.DataSet, tag: string): number[] | undefined {
  const s = ds.string(tag)
  if (s === undefined || s === '') return undefined
  const parts = s.split('\\').map((p) => parseFloat(p))
  return parts.every((p) => Number.isFinite(p)) ? parts : undefined
}

export function extract(filePath: string, ds: dicomParser.DataSet): RawInstance {
  return {
    filePath,
    sopClassUID: ds.string('x00080016'),
    sopInstanceUID: ds.string('x00080018'),
    studyInstanceUID: ds.string('x0020000d'),
    seriesInstanceUID: ds.string('x0020000e'),
    studyDate: ds.string('x00080020'),
    studyDescription: ds.string('x00081030'),
    accessionNumber: ds.string('x00080050'),
    seriesDescription: ds.string('x0008103e'),
    seriesNumber: num(ds, 'x00200011'),
    instanceNumber: num(ds, 'x00200013'),
    modality: ds.string('x00080060'),
    imageType: ds.string('x00080008')?.split('\\'),
    patientName: ds.string('x00100010'),
    patientId: ds.string('x00100020'),
    patientBirthDate: ds.string('x00100030'),
    patientSex: ds.string('x00100040'),
    rows: ds.uint16('x00280010'),
    columns: ds.uint16('x00280011'),
    numberOfFrames: num(ds, 'x00280008'),
    imagePositionPatient: nums(ds, 'x00200032'),
    imageOrientationPatient: nums(ds, 'x00200037'),
    pixelSpacing: nums(ds, 'x00280030'),
    imagerPixelSpacing: nums(ds, 'x00181164'),
    sliceThickness: num(ds, 'x00180050'),
    sliceLocation: num(ds, 'x00201041'),
    spacingBetweenSlices: num(ds, 'x00180088'),
    frameOfReferenceUID: ds.string('x00200052'),
    samplesPerPixel: ds.uint16('x00280002'),
    photometricInterpretation: ds.string('x00280004'),
    bitsAllocated: ds.uint16('x00280100'),
    bitsStored: ds.uint16('x00280101'),
    highBit: ds.uint16('x00280102'),
    pixelRepresentation: ds.uint16('x00280103'),
    windowCenter: num(ds, 'x00281050'),
    windowWidth: num(ds, 'x00281051'),
    rescaleIntercept: num(ds, 'x00281052'),
    rescaleSlope: num(ds, 'x00281053')
  }
}

/** Senza questi tag il record è inutilizzabile: non identifica un'immagine visualizzabile. */
export function hasEssentials(rec: RawInstance): boolean {
  return rec.sopInstanceUID !== undefined && !!rec.rows && !!rec.columns
}

// SOP Class di oggetti Part10 che per definizione non contengono pixel. I CD di reparto ne
// portano quasi sempre: il referto in PDF incapsulato è il caso comune.
export const NON_IMAGE_SOP_CLASS_PREFIXES = [
  '1.2.840.10008.5.1.4.1.1.88.', // Structured Report e Key Object Selection
  '1.2.840.10008.5.1.4.1.1.11.', // Presentation State
  '1.2.840.10008.5.1.4.1.1.104.', // documenti incapsulati (PDF, CDA, STL)
  '1.2.840.10008.5.1.4.1.1.9.' // Waveform (gli ECG dei CD di cardiologia)
]

/** L'unico documento incapsulato che entra: l'Encapsulated PDF. */
export const PDF_SOP_CLASS = '1.2.840.10008.5.1.4.1.1.104.1'
// (0042,0011) Encapsulated Document: il PDF vero. L'header che lo precede (titolo, MIME, studio,
// paziente) sta nei primi KB; il documento, anche di megabyte, non si legge per interpretarlo.
const ENCAPSULATED_DOCUMENT_TAG = 'x00420011'

/**
 * SOP Class dal meta-gruppo (0002,0002), o `undefined` se il meta-gruppo non si legge. Sta nei
 * primissimi byte e il buffer è già in mano: costa una lettura del meta-gruppo, non del disco.
 */
export function sopClassDelMeta(buf: Buffer): string | undefined {
  try {
    return dicomParser.readPart10Header(buf).string('x00020002')
  } catch {
    // Meta-gruppo illeggibile: non è un motivo per assolvere il file, decide il chiamante.
    return undefined
  }
}

/**
 * SOP Class senza pixel che si riconoscono solo per intero. Raw Data Storage è quella di un CD reale
 * di RM Philips Ingenia: un oggetto per serie, dichiarato `IMAGE` nel DICOMDIR. Non un
 * prefisso: `…1.1.66.` non prende la `.66`, e `…1.1.66` prenderebbe anche la `.66.4` (Segmentation), che i
 * pixel li ha.
 */
export const NON_IMAGE_SOP_CLASSES = new Set(['1.2.840.10008.5.1.4.1.1.66'])

export function isNonImageSopClass(sopClass: string | undefined): boolean {
  return sopClass !== undefined && (NON_IMAGE_SOP_CLASSES.has(sopClass) || NON_IMAGE_SOP_CLASS_PREFIXES.some((p) => sopClass.startsWith(p)))
}

/**
 * Il record di un Encapsulated PDF dai byte già letti dalla prima sonda: il parse si ferma
 * a (0042,0011), quindi un PDF di decine di MB non obbliga a leggere altro. Se l'header non
 * entra nella sonda (titolo lunghissimo: improbabile) o non si interpreta, il documento esce
 * lo stesso con ciò che dice il meta-gruppo — la SOP Class e l'UID dell'istanza — ma senza
 * studio né paziente né titolo: mai perso, al più in uno studio di ripiego.
 */
export function documentoDa(buf: Buffer, filePath: string): RawDocument {
  let sopInstanceUID: string | undefined
  try {
    sopInstanceUID = dicomParser.readPart10Header(buf).string('x00020003')
  } catch {
    sopInstanceUID = undefined
  }
  try {
    const ds = dicomParser.parseDicom(buf, { untilTag: ENCAPSULATED_DOCUMENT_TAG })
    return {
      filePath,
      sopClassUID: PDF_SOP_CLASS,
      sopInstanceUID: ds.string('x00080018') ?? sopInstanceUID,
      studyInstanceUID: ds.string('x0020000d'),
      seriesInstanceUID: ds.string('x0020000e'),
      studyDate: ds.string('x00080020'),
      studyDescription: ds.string('x00081030'),
      accessionNumber: ds.string('x00080050'),
      patientName: ds.string('x00100010'),
      patientId: ds.string('x00100020'),
      patientBirthDate: ds.string('x00100030'),
      patientSex: ds.string('x00100040'),
      documentTitle: ds.string('x00420010'),
      contentDate: ds.string('x00080023'),
      mimeType: ds.string('x00420012')
    }
  } catch {
    return { filePath, sopClassUID: PDF_SOP_CLASS, sopInstanceUID }
  }
}

export function parseBuffer(filePath: string, buf: Buffer): RawInstance | null {
  if (haMagicDicm(buf)) {
    try {
      return extract(filePath, dicomParser.parseDicom(buf, { untilTag: PIXEL_DATA_TAG }))
    } catch {
      return null // header più lungo della sonda, oppure file corrotto: decide il chiamante
    }
  }
  // Nessun preambolo/magic: possibile CD non conforme (dataset grezzo).
  const headerless = parseHeaderless(buf, PIXEL_DATA_TAG)
  return headerless ? extract(filePath, headerless.dataSet) : null
}

export interface HeaderResult {
  rec: RawInstance | null
  /**
   * Presente quando il file è un Encapsulated PDF: non è un'immagine (`rec` è `null`) e non
   * è un file perso (`corrupt` è falso), è un referto da consegnare a parte.
   */
  doc?: RawDocument
  /**
   * File con magic 'DICM' verificato che nessuna sonda è riuscita a interpretare: troncato o
   * con byte alterati. Va dichiarato illeggibile, non scartato in silenzio, perché è il caso
   * del CD graffiato. Attenzione a non allargare la condizione a "Part10 senza Rows/Columns":
   * SR, Presentation State e PDF incapsulati sono Part10 legittimi senza pixel, e farebbero
   * suonare l'avviso su ogni disco.
   */
  corrupt: boolean
}

/** Misure raccolte su un singolo file mentre lo si legge, destinate al registro. */
export interface FileTiming {
  openMs: number
  readMs: number
  parseMs: number
  bytesRead: number
  probes: number
  part10: boolean
  /**
   * SOP Class del meta-gruppo, letta alla prima sonda dei file Part10. Sta qui e non nel
   * risultato perché deve sopravvivere a un'eccezione: è il dato che il registro scrive per un
   * campione illeggibile del percorso DICOMDIR, e quel file può
   * essere fallito proprio dopo.
   */
  sopClass?: string
}

/**
 * Legge l'header con sonde crescenti e si ferma appena i tag essenziali ci sono. Un header
 * che non entra nella sonda non deve mai far sparire l'immagine dall'indice: si rilegge più
 * a fondo, fino al file intero. Un file che alla prima sonda non è riconoscibile come DICOM
 * viene invece scartato subito, senza riletture: è il caso della gran parte dei file di un
 * disco (eseguibili del viewer di corredo, documenti, file di sistema).
 */
export async function parseHeader(
  filePath: string,
  size: number,
  isCancelled: () => boolean,
  probeSteps: number[],
  t: FileTiming
): Promise<HeaderResult> {
  throwIfCancelled(isCancelled)
  // L'attesa passa da waitForRetry, che controlla la cancellazione ogni 25 ms: con un ritardo
  // lungo, dopo "Chiudi" il worker non deve restare fermo a simulare una testina per niente.
  if (OPEN_DELAY_MS > 0) await waitForRetry(OPEN_DELAY_MS, isCancelled)
  const tOpen = Date.now()
  const fh = await fs.open(filePath, 'r')
  t.openMs += Date.now() - tOpen
  try {
    const steps = [...probeSteps, Math.min(size, MAX_HEADER_BYTES)]
    let best: RawInstance | null = null
    let read = 0
    /** I byte già letti dalle sonde precedenti: la successiva li continua, non li rilegge. */
    let giaLetti: Buffer | null = null
    let part10 = false
    for (let i = 0; i < steps.length; i++) {
      // Ogni sonda può muovere la testina e leggere centinaia di KB: dopo "Chiudi" non va
      // iniziata quella successiva, anche se il worker è ancora dentro lo stesso file.
      throwIfCancelled(isCancelled)
      const want = Math.min(size, steps[i])
      if (want <= read) break // il file è già stato letto fin dove serve
      // Oltre la seconda sonda si insiste solo sui file con il magic 'DICM' verificato:
      // per un file senza header l'ipotesi "dataset grezzo" è troppo debole per giustificare
      // la lettura di megabyte da un lettore ottico.
      if (i > 1 && !part10) break

      const tRead = Date.now()
      // La sonda successiva **continua** la precedente: si leggono solo i byte che mancano e si
      // accodano a quelli già in mano. Prima ogni gradino rileggeva da capo: un header Siemens con
      // il blocco privato CSA da ~100 KB costava 64 + 512 KB invece di 512, su 17-20 file per disco
      // nei registri di dischi reali.
      // I byte si contano lettura per lettura (`onBytes`), non a sonda conclusa: un EIO a metà
      // sonda fa ripartire il file dal ritentativo, ma quello che è già passato sotto la testina
      // è stato letto e va nel registro.
      const esteso = Buffer.allocUnsafe(want)
      if (giaLetti !== null) giaLetti.copy(esteso, 0, 0, read)
      const probe = await readFrom(
        fh,
        esteso,
        read,
        () => throwIfCancelled(isCancelled),
        (n) => (t.bytesRead += n)
      )
      t.readMs += Date.now() - tRead
      t.probes++
      // Meno di 132 byte quando ne erano stati chiesti almeno MIN_FILE_BYTES: il supporto ha
      // dato meno di quanto `stat` dichiarava. Non è un file corto — quelli sono già esclusi —
      // è una lettura finita male, cioè una possibile immagine persa: va dichiarata. Prima
      // usciva con `corrupt: false` perché `part10` viene assegnato solo alla riga dopo, e
      // alla prima sonda è ancora falso: il file spariva dall'indice senza un segno.
      if (probe.length < 132) return { rec: best, corrupt: best === null }
      if (i === 0) {
        part10 = haMagicDicm(probe)
        t.part10 = part10
        // Referti, presentation state e PDF incapsulati non hanno Rows/Columns e non
        // interessano alle serie: riconoscerli subito evita sia il falso allarme sia le sonde
        // successive, cioè megabyte di letture ottiche per un documento. Il meta-gruppo sta nei
        // primissimi byte e dichiara la SOP Class, quindi non costa una lettura in più, e
        // distingue "referto" da "immagine illeggibile", cioè tacere da dare l'allarme: un
        // referto PDF più grande dell'ultima sonda, non riconosciuto, finiva fra i file corrotti
        // e da solo bastava a marcare `sourceLossy` **ogni** serie del disco, facendo avvisare
        // l'MPR di una ricostruzione incompleta su un CD perfettamente sano. Solo l'Encapsulated
        // PDF diventa un referto: gli altri si scartano.
        if (part10) {
          const sopClass = sopClassDelMeta(probe)
          t.sopClass = sopClass
          if (isNonImageSopClass(sopClass)) {
            if (sopClass === PDF_SOP_CLASS) return { rec: null, corrupt: false, doc: documentoDa(probe, filePath) }
            return { rec: null, corrupt: false }
          }
        }
      }

      const tParse = Date.now()
      const rec = parseBuffer(filePath, probe)
      t.parseMs += Date.now() - tParse
      if (rec) {
        best = rec
        if (hasEssentials(rec)) return { rec, corrupt: false }
      } else if (i === 0 && !part10) {
        // Non è un DICOM: nessuna sonda più grande lo renderà tale, e non è una perdita.
        return { rec: null, corrupt: false }
      }

      if (probe.length < want) break // EOF anticipato: non c'è altro da leggere
      read = probe.length
      giaLetti = probe
    }
    return { rec: best, corrupt: part10 && best === null }
  } finally {
    await fh.close()
  }
}

