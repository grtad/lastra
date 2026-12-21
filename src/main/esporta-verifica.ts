/**
 * La verifica a fine scrittura dell'esportazione, prima della pubblicazione e
 * sul **disco di destinazione**: ciò che si è scritto si rilegge, non si dà per buono.
 *
 * - ogni file scritto: dimensione su disco uguale ai byte scritti; header riletto dal file con SOP
 *   Class, SOP Instance, Transfer Syntax, StudyInstanceUID e SeriesInstanceUID uguali a quelli attesi;
 *   **Pixel Data tutto nel file** (lunghezza definita contro i byte presenti, sequenza
 *   incapsulata camminata fino al delimitatore), da solo, senza fidarsi di ciò che il lettore ha detto;
 *   **il tipo del record** (IMAGE o ENCAP DOC) coerente con la SOP Class riletta dal file scritto;
 * - **l'elenco reale** della provvisoria (camminata di tutte le cartelle) uguale all'insieme dei file
 *   scritti più il DICOMDIR: un file in più, per esempio un parziale che non si è riusciti a togliere,
 *   sarebbe un file senza record;
 * - il DICOMDIR riletto dal disco passa dal verificatore sui byte (`dicomdir-verifica.ts`, indipendente
 *   dal parser di lettura) e da `main/dicomdir.ts` con `hierarchy === 'offsets'` e lo stesso insieme di SOP;
 * - i conteggi li controlla il chiamante.
 *
 * Una verifica fallita è un'interruzione. Il codice dell'errore è uno dei codici fissi del verificatore,
 * mai un testo: nel registro non entrano dati del paziente.
 */
import dicomParser from 'dicom-parser'
import { parseDicomdir } from './dicomdir'
import { tipoFogliaDaSopClass, verificaDicomdir, type FileAtteso } from './dicomdir-verifica'
import { lunghezzaIndefinita, sequenzaIncapsulataCompleta, valoreDefinitoCompleto } from './pixel-data'
import type { DestinazioneIO, HandleDestinazione, PercorsoEsportazione } from './esporta-scrittura'
import type { MotivoInterruzione } from './esporta-registro'

export interface FileDaVerificare {
  percorso: string
  /** Byte scritti. */
  byte: number
  atteso: FileAtteso
}

export interface DicomdirDaVerificare {
  percorso: string
  byte: number
  /** PatientID del file di riferimento, decodificato come lo decodifica il verificatore. */
  patientId: string
}

/** `annullata`: la verifica si è fermata perché `annullo()` ha dato un motivo, non perché il disco non regga. */
export type EsitoVerificaScritti = { ok: true } | { ok: false; codice: string; annullata?: MotivoInterruzione }

/** Le regole che i controlli negativi spengono. Solo prove. */
export interface ManopoleVerifica {
  /** La dimensione su disco non si confronta: `senzaLunghezza`. */
  senzaLunghezza?: boolean
  /** Il DICOMDIR riletto non passa da verificatore e parser: `senzaVerificatore`. */
  senzaVerificatore?: boolean
  /** L'elenco reale della provvisoria non si confronta con i file scritti: `senzaElencoProvvisoria`. */
  senzaElencoProvvisoria?: boolean
}

export interface OpzioniVerifica {
  path: PercorsoEsportazione
  /** Byte letti per primi per l'header di un file (1 MiB), e oltre cui un file si legge intero solo se sta nella soglia. */
  prefisso?: number
  soglia?: number
  m?: ManopoleVerifica
  /**
   * Il motivo per cui l'esportazione deve fermarsi, o `undefined`: si consulta fra un
   * file e l'altro e fra le letture dei frammenti, così «Annulla» e gli altri motivi non aspettano l'intera verifica.
   */
  annullo?: () => MotivoInterruzione | undefined
}

/** La verifica si ferma per un motivo d'annullo: non è un errore di lettura del disco. */
class AnnulloVerifica extends Error {
  constructor(readonly motivo: MotivoInterruzione) {
    super('annullo')
  }
}

const PREFISSO = 1024 * 1024
const SOGLIA = 64 * 1024 * 1024
const PIXEL_DATA = 'x7fe00010'
const TS_DEFLATED = '1.2.840.10008.1.2.1.99'

async function leggiTutto(fh: HandleDestinazione, quanti: number): Promise<Buffer> {
  const buf = Buffer.alloc(quanti)
  let letti = 0
  while (letti < quanti) {
    const { bytesRead } = await fh.read(buf, letti, quanti - letti, letti)
    if (bytesRead <= 0) break
    letti += bytesRead
  }
  return letti === quanti ? buf : buf.subarray(0, letti)
}

function testo(ds: dicomParser.DataSet | undefined, tag: string): string | undefined {
  try {
    const v = ds?.string(tag)?.replace(/\0/g, '').trim()
    return v === undefined || v === '' ? undefined : v
  } catch {
    return undefined
  }
}

/** Dataset (anche parziale, se il buffer è troncato) fino al Pixel Data. */
function parseParziale(buf: Buffer): dicomParser.DataSet | undefined {
  try {
    return dicomParser.parseDicom(buf, { untilTag: PIXEL_DATA })
  } catch (err) {
    return (err as { dataSet?: dicomParser.DataSet } | undefined)?.dataSet
  }
}

/** Gli identificativi che il DICOMDIR cita, riletti dal file scritto. */
function identificativi(ds: dicomParser.DataSet | undefined): Omit<FileAtteso, 'fileId' | 'tipo'> {
  return {
    sopClassUid: testo(ds, 'x00080016') ?? '',
    sopInstanceUid: testo(ds, 'x00080018') ?? '',
    transferSyntaxUid: testo(ds, 'x00020010') ?? '',
    studyInstanceUid: testo(ds, 'x0020000d') ?? '',
    seriesInstanceUid: testo(ds, 'x0020000e') ?? ''
  }
}

/** Tutto il Pixel Data è nel file scritto? Letto dal disco di destinazione, mai dal lettore. */
async function pixelDataCompleto(
  fh: HandleDestinazione,
  ds: dicomParser.DataSet | undefined,
  size: number,
  transferSyntax: string,
  fermo: () => void
): Promise<boolean> {
  const pixel = ds?.elements[PIXEL_DATA]
  if (!ds || !pixel) return true // l'header non arriva al Pixel Data (o non c'è: un referto): niente da confrontare
  // Con la Deflated gli offset valgono sul dataset gonfiato, non sul file.
  const gonfiato = transferSyntax === TS_DEFLATED
  const presenti = gonfiato ? ds.byteArray.length : size
  if (!lunghezzaIndefinita(pixel)) return valoreDefinitoCompleto(pixel, presenti)
  return sequenzaIncapsulataCompleta(pixel, presenti, async (pos, n) => {
    fermo() // ogni lettura di un frammento è un punto in cui l'annullo si ascolta
    if (gonfiato) return Buffer.from(ds.byteArray.subarray(pos, pos + n))
    const buf = Buffer.alloc(n)
    let letti = 0
    while (letti < n) {
      const { bytesRead } = await fh.read(buf, letti, n - letti, pos + letti)
      if (bytesRead <= 0) break
      letti += bytesRead
    }
    return letti === n ? buf : buf.subarray(0, letti)
  })
}

async function elencoReale(io: DestinazioneIO, radice: string, path: PercorsoEsportazione): Promise<string[]> {
  const file: string[] = []
  const camminaDa = async (cartella: string): Promise<void> => {
    for (const v of await io.elenca(cartella)) {
      const figlio = path.join(cartella, v.nome)
      if (v.cartella) await camminaDa(figlio)
      else file.push(figlio)
    }
  }
  await camminaDa(radice)
  return file
}

export async function verificaScritti(
  io: DestinazioneIO,
  provvisoria: string,
  scritti: readonly FileDaVerificare[],
  dicomdir: DicomdirDaVerificare,
  opz: OpzioniVerifica
): Promise<EsitoVerificaScritti> {
  const m = opz.m ?? {}
  const prefisso = opz.prefisso ?? PREFISSO
  const soglia = opz.soglia ?? SOGLIA
  const fallita = (codice: string): EsitoVerificaScritti => ({ ok: false, codice })
  const fermo = (): void => {
    const motivo = opz.annullo?.()
    if (motivo !== undefined) throw new AnnulloVerifica(motivo)
  }
  try {
    // Ogni file: dimensione e header, riletti dal disco.
    for (const f of scritti) {
      fermo()
      const fh = await io.apri(f.percorso, 'r')
      try {
        const { size } = await fh.stat()
        if (!m.senzaLunghezza && size !== f.byte) return fallita('DIMENSIONE_DIVERSA')
        let ds = parseParziale(await leggiTutto(fh, Math.min(size, prefisso)))
        let id = identificativi(ds)
        // Il file intero se l'header non basta, o se di un'immagine il prefisso non arriva al Pixel Data: il parse
        // finisce pulito proprio prima del suo tag e un file troncato passerebbe.
        const senzaPixel = f.atteso.tipo === 'IMAGE' && !ds?.elements[PIXEL_DATA]
        if ((id.seriesInstanceUid === '' || id.transferSyntaxUid === '' || senzaPixel) && size > prefisso && size <= soglia) {
          // Un annullo arrivato durante la lettura del prefisso non deve avviare la rilettura intera.
          fermo()
          ds = parseParziale(await leggiTutto(fh, size))
          id = identificativi(ds)
        }
        if (
          id.sopClassUid !== f.atteso.sopClassUid ||
          id.sopInstanceUid !== f.atteso.sopInstanceUid ||
          id.transferSyntaxUid !== f.atteso.transferSyntaxUid ||
          id.studyInstanceUid !== f.atteso.studyInstanceUid ||
          id.seriesInstanceUid !== f.atteso.seriesInstanceUid
        ) {
          return fallita('HEADER_DIVERSO')
        }
        // Il tipo del record si giudica dalla SOP Class riletta dal disco, non da ciò che il motore ha scelto.
        if (tipoFogliaDaSopClass(id.sopClassUid) !== f.atteso.tipo) return fallita('TIPO_FOGLIA')
        // Un record IMAGE vuole un'immagine vera nel file scritto: Pixel Data, Rows e Columns.
        if (f.atteso.tipo === 'IMAGE' && !(ds?.elements[PIXEL_DATA] && ds.elements['x00280010'] && ds.elements['x00280011'])) return fallita('TIPO_FOGLIA')
        if (!(await pixelDataCompleto(fh, ds, size, id.transferSyntaxUid, fermo))) return fallita('PIXEL_DATA_TRONCATO')
      } finally {
        await fh.close().catch(() => undefined)
      }
    }

    fermo()
    // L'elenco reale della provvisoria: i file scritti e il DICOMDIR, niente altro.
    if (!m.senzaElencoProvvisoria) {
      const attesi = new Set([...scritti.map((f) => f.percorso), dicomdir.percorso])
      const reali = await elencoReale(io, provvisoria, opz.path)
      if (reali.length !== attesi.size || reali.some((p) => !attesi.has(p))) return fallita('ELENCO_DIVERSO')
    }

    // Il DICOMDIR riletto dal disco.
    const fh = await io.apri(dicomdir.percorso, 'r')
    let bytes: Buffer
    try {
      const { size } = await fh.stat()
      if (!m.senzaLunghezza && size !== dicomdir.byte) return fallita('DIMENSIONE_DIVERSA')
      bytes = await leggiTutto(fh, size)
    } finally {
      await fh.close().catch(() => undefined)
    }
    if (!m.senzaVerificatore) {
      const esito = verificaDicomdir(bytes, { files: scritti.map((f) => f.atteso), patientId: dicomdir.patientId })
      if (!esito.ok) return fallita(esito.errori[0].codice)
      const indice = parseDicomdir(bytes)
      if (indice === null || indice.hierarchy !== 'offsets') return fallita('GERARCHIA_NON_OFFSET')
      const dalDicomdir = new Set<string>()
      for (const p of indice.patients) {
        for (const st of p.studies) for (const se of st.series) for (const fi of se.files) dalDicomdir.add(fi.sopInstanceUID ?? '')
      }
      const scritto = new Set(scritti.map((f) => f.atteso.sopInstanceUid))
      if (dalDicomdir.size !== scritto.size || [...scritto].some((s) => !dalDicomdir.has(s))) return fallita('INSIEME_SOP_DIVERSO')
    }
    return { ok: true }
  } catch (err) {
    if (err instanceof AnnulloVerifica) return { ok: false, codice: 'ANNULLATA', annullata: err.motivo }
    // Un errore di lettura dal disco appena scritto è una verifica che non regge.
    return fallita('LETTURA_FALLITA')
  }
}
