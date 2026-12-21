import type { FileHandle } from 'node:fs/promises'
import dicomParser from 'dicom-parser'
import { haMagicDicm, parseHeaderless, wrapAsPart10, PIXEL_DATA_TAG } from './headerless-dicom'
import { readPrefix } from './read-prefix'
import { MOTIVO_STUDIO_CHIUSO, pulisci, stessoVolume, type Apertura, type RegistroAperture } from './dicomfs-guard'

/**
 * Il lavoro di `dicomfs://` dopo il controllo di chiave e radice: leggere il file, verificare che
 * sia quello aperto, servirlo. Vive fuori da `index.ts`, con l'I/O iniettato, perché i test
 * sulle sole funzioni pure passavano mentre il gestore vero serviva ancora i byte del paziente B
 * con la chiave di A: qui `scripts/test-dicomfs-guard.ts` prova il gestore stesso, con un
 * filesystem finto che cambia disco nei momenti peggiori.
 *
 * Le garanzie:
 *
 * - **il contenuto è quello aperto**: il solo volume non basta — una cartella con i
 *   file sostituiti, o ricollegata altrove sullo stesso disco, ha lo stesso `dev`. Il registro
 *   conosce il SOPInstanceUID che la scansione ha trovato a quel percorso, e lo (0008,0018) del
 *   file davvero letto deve coincidere: se no **409 "contenuto cambiato"**. Senza UID atteso resta
 *   il solo controllo del volume, ed è un limite dichiarato;
 * - **ciò che si serve è ciò che si è verificato**: volume, UID e byte vengono
 *   dallo **stesso handle**, anche per i file oltre la soglia, che escono in streaming da quel
 *   handle invece di riaprire il percorso (prima `net.fetch` riapriva, e fra i due momenti il
 *   disco poteva cambiare); lo stesso per il ramo senza preambolo. L'apertura ritenta gli errori
 *   transitori, e ogni pezzo dello stream anche;
 * - **una chiave revocata non riceve più niente**: la validità si ricontrolla dopo la
 *   lettura e prima di rispondere, e fra un pezzo e l'altro dello stream. Una lettura accettata
 *   prima di "Chiudi" non consegna il dataset al renderer, dove finirebbe nella cache per URL di
 *   wadouri senza più un proprietario;
 * - **un errore a intestazioni già inviate non sparisce**: lo stato HTTP non si può
 *   più cambiare, ma errore, annullamento e revoca dello stream finiscono nel registro con i byte
 *   già trasferiti.
 */

/** Il sottoinsieme di `FileHandle` che serve qui (e che il test imita). */
export type Handle = Pick<FileHandle, 'stat' | 'read' | 'close'>

export interface DicomfsIO {
  open(filePath: string): Promise<Handle>
  statDev(filePath: string): Promise<number>
}

export interface DicomfsDiag {
  /** Una risposta riuscita (per lo stream: a trasferimento concluso). */
  servita(bytes: number, headerless: boolean): void
  /** Un ritentativo di I/O. */
  ritentativo(): void
  /**
   * Un file servito nonostante l'UID diverso da quello dell'indice, perché studio e paziente
   * coincidono: si conta e si scrive, senza dati del paziente.
   */
  uidDiscordanteServito(): void
  /** Una risposta non riuscita: conta, scrive nel registro e costruisce la risposta. */
  fallita(status: number, codice: string, corpo?: string): Response
  /** Uno stream interrotto dopo le intestazioni: niente più stato HTTP, solo il registro. */
  flussoInterrotto(esito: 'errore' | 'annullato' | 'revocato', bytes: number, codice?: string, motivo?: string): void
  /**
   * Un 403 per studio chiuso dopo un'attesa del gestore. Si **conta**, senza scrivere
   * il percorso relativo (che può nominare il paziente): costruisce la risposta.
   */
  rifiutoStudioChiuso(): Response
}

/** Esito del ricontrollo: lo stesso di `consenti`, con il motivo strutturato fino a ogni uscita. */
export type Validita = { esito: 'ok' } | { esito: 'rifiuto'; motivo: string }

export interface ServeContext {
  io: DicomfsIO
  diag: DicomfsDiag
  /**
   * La chiave è ancora registrata, il file ancora autorizzato e non negato da una chiusura di
   * studio? Dalla 1.3.8 un esito strutturato: il motivo arriva a ogni uscita. `sopLetto`, una
   * volta letto dal file, si ripassa a ogni ricontrollo successivo della stessa risposta.
   */
  ancoraValida(sopLetto?: string, studioLetto?: string): Validita
  /**
   * Ritenta gli errori di I/O transitori: in produzione `withIoRetry` dello scanner (stessa
   * classificazione e stesse attese), annullato quando la chiave non è più valida.
   */
  retry<T>(op: () => Promise<T>, isCancelled: () => boolean, onRetry: () => void): Promise<T>
  /** Soglia sotto cui il file si legge per intero; iniettabile perché il test non scriva 64 MB. */
  sogliaBuffer?: number
  /** Misura dei pezzi dello stream (iniettabile per lo stesso motivo). */
  pezzoStream?: number
  /**
   * Solo per i test (`CHIUDI-STUDIO-REGISTRO`): un'attesa prima di ogni pezzo dopo il primo,
   * cioè a stream aperto; il ricontrollo che segue decide come per ogni altro pezzo.
   */
  traPezzi?: () => Promise<void>
  /**
   * `?documento=pdf`: si serve il solo PDF incapsulato (0042,0011) con `Content-Type:
   * application/pdf`, dopo tutte le verifiche che valgono per le immagini. Un file che non è un
   * Encapsulated PDF dà 415, oltre `DICOMFS_BUFFER_MAX` 413: nessun flusso nuovo.
   */
  documento?: boolean
}

/**
 * Che cosa pretendere dal file servito. `uid` vincolante; `fonte`, `studio` e `paziente` del
 * record d'indice per il confronto di riserva; `fissaPrimoContenuto` presente solo quando vale la
 * regola del **primo contenuto letto** (istanza nota dal solo DICOMDIR in una scansione dove il
 * DICOMDIR ha sbagliato almeno un UID): riceve l'UID del primo file servito.
 */
export interface AttesaServe {
  uid?: string
  fonte?: 'header' | 'dicomdir' | 'primo'
  studio?: string
  paziente?: string
  fissaPrimoContenuto?: (uid: string) => void
  /**
   * Un SOP effettivo accettato e servito (ramo tollerante, primo contenuto): la chiusura di uno studio
   * nega anche questi SOP, così la copia di un'immagine servita con un UID diverso dall'indice non sfugge.
   */
  registraServito?: (uid: string) => void
}

/**
 * Dal registro all'attesa di una richiesta. È il cablaggio che `serviDicomfs` usa e che il test
 * chiama tale e quale (prima il test lo reimplementava).
 */
export function preparaAttesa(registro: RegistroAperture, chiave: string, filePath: string): AttesaServe {
  const a = registro.attesa(chiave, filePath)
  const attesa: AttesaServe = { uid: a.uid, fonte: a.fonte, studio: a.studio, paziente: a.paziente }
  if (a.primoContenuto && a.uid === undefined) {
    attesa.fissaPrimoContenuto = (uid) => registro.fissaPrimoContenuto(chiave, filePath, uid)
  }
  attesa.registraServito = (uid) => registro.registraServito(chiave, filePath, uid)
  return attesa
}

/** SOPInstanceUID, StudyInstanceUID e PatientID del file letto. */
export interface IdentitaFile {
  sop?: string
  studio?: string
  paziente?: string
}

/**
 * L'identità del file dai byte già letti (file intero o prefisso da 1 MB). PatientID (0010,0020)
 * e StudyInstanceUID (0020,000D) seguono il SOPInstanceUID (0008,0018) nell'ordine dei tag: si
 * legge fino allo studio, e se il parse non ci arriva (prefisso troncato su un tag lungo) si
 * ripiega sul solo UID.
 */
export function identitaDi(buf: Buffer, part10: boolean, datasetSenzaHeader?: dicomParser.DataSet): IdentitaFile {
  const leggi = (ds: dicomParser.DataSet | undefined): IdentitaFile => ({
    sop: pulisci(ds?.string('x00080018')),
    studio: pulisci(ds?.string('x0020000d')),
    paziente: pulisci(ds?.string('x00100020'))
  })
  if (!part10) return leggi(datasetSenzaHeader)
  try {
    return leggi(dicomParser.parseDicom(buf, { untilTag: 'x0020000d' }))
  } catch {
    return { sop: sopInstanceUIDOf(buf) }
  }
}

/**
 * Stesso studio dello stesso paziente? StudyInstanceUID deve esserci e coincidere; PatientID
 * deve coincidere se c'è da entrambe le parti (un file senza PatientID si giudica sul solo studio).
 */
export function stessoStudio(atteso: AttesaServe, letto: IdentitaFile): boolean {
  if (atteso.studio === undefined || letto.studio !== atteso.studio) return false
  if (atteso.paziente !== undefined && letto.paziente !== undefined && letto.paziente !== atteso.paziente) return false
  return true
}

export const DICOMFS_BUFFER_MAX = 64 * 1024 * 1024
// (0042,0011) Encapsulated Document e (0042,0012) MIME Type: nell'ordine dei tag il MIME **segue** il
// documento, quindi il parse non può fermarsi al documento se si vuole leggere anche il tipo.
const T_ENCAPSULATED_DOCUMENT = 'x00420011'
const T_MIME_TYPE = 'x00420012'
const MIME_PDF = 'application/pdf'

/**
 * Il PDF incapsulato di un file DICOM intero, o il motivo per cui non c'è. Il documento è il valore
 * di (0042,0011): si legge dal suo offset e dalla sua lunghezza, che devono stare nel file (un file
 * troncato non si serve a metà). Il MIME deve essere `application/pdf`. Nessun altro tipo si serve
 * da qui: CDA e il resto restano fuori.
 */
export function pdfIncapsulato(buf: Buffer): { pdf: Buffer } | { errore: string } {
  try {
    const ds = dicomParser.parseDicom(buf)
    const doc = ds.elements[T_ENCAPSULATED_DOCUMENT]
    if (!doc || doc.length === undefined || doc.length === 0xffffffff) return { errore: 'non è un PDF incapsulato' }
    // Gli offset valgono su `ds.byteArray`, non su `buf`: con la Deflated (1.2.840.10008.1.2.1.99) il
    // parser decomprime il dataset e `byteArray` è meta-gruppo più dataset decompresso. Limiti e
    // ritaglio vanno fatti lì.
    const dati = ds.byteArray
    if (doc.dataOffset + doc.length > dati.length) return { errore: 'documento troncato' }
    if (ds.string(T_MIME_TYPE) !== MIME_PDF) return { errore: 'non è un PDF incapsulato (MIME diverso)' }
    return { pdf: Buffer.from(dati.buffer, dati.byteOffset + doc.dataOffset, doc.length) }
  } catch {
    return { errore: 'non è un PDF incapsulato' }
  }
}
const PEZZO_STREAM = 1024 * 1024
// Lo (0008,0018) sta nel gruppo 0008, subito dopo il meta-gruppo: 1 MB lo contiene sempre, anche
// con i blocchi privati lunghi (il CSA di Siemens è nel gruppo 0029, dopo).
const PREFISSO_UID = 1024 * 1024

/** SOPInstanceUID letto dai byte di un file Part10. */
export function sopInstanceUIDOf(buf: Buffer): string | undefined {
  try {
    const ds = dicomParser.parseDicom(buf, { untilTag: 'x00080018' })
    const uid = ds.string('x00080018')?.replace(/\0/g, '').trim()
    return uid === '' ? undefined : uid
  } catch {
    return undefined
  }
}

type Lettura =
  | { tipo: 'volume-diverso' }
  | { tipo: 'intero'; buf: Buffer }
  | { tipo: 'grande'; fh: Handle; size: number; prefisso: Buffer }

export async function serveDicomFile(
  filePath: string,
  apertura: Apertura,
  attesa: AttesaServe,
  ctx: ServeContext
): Promise<Response> {
  const soglia = ctx.sogliaBuffer ?? DICOMFS_BUFFER_MAX
  const revocata = (): boolean => ctx.ancoraValida().esito !== 'ok'
  const ritenta = (): void => ctx.diag.ritentativo()
  // Il ricontrollo dopo ogni attesa, con il SOP letto quando c'è. Il 403 di una chiave revocata
  // resta quello di sempre; quello di uno studio chiuso si conta senza scrivere il percorso, che può
  // nominare il paziente.
  const rifiutaSe = (sopLetto?: string, studioLetto?: string): Response | null => {
    const v = ctx.ancoraValida(sopLetto, studioLetto)
    if (v.esito === 'ok') return null
    return v.motivo === MOTIVO_STUDIO_CHIUSO
      ? ctx.diag.rifiutoStudioChiuso()
      : ctx.diag.fallita(403, 'chiave revocata durante la lettura', 'forbidden')
  }

  let lettura: Lettura
  try {
    lettura = await ctx.retry<Lettura>(
      async () => {
        const fh = await ctx.io.open(filePath)
        let consegnato = false
        try {
          const st = await fh.stat()
          if (!stessoVolume(apertura, st.dev)) return { tipo: 'volume-diverso' }
          if (st.size <= soglia) return { tipo: 'intero', buf: await readPrefix(fh as FileHandle, st.size) }
          const prefisso = await readPrefix(fh as FileHandle, Math.min(st.size, PREFISSO_UID))
          consegnato = true
          return { tipo: 'grande', fh, size: st.size, prefisso }
        } finally {
          if (!consegnato) await fh.close()
        }
      },
      revocata,
      ritenta
    )
  } catch (err) {
    const r0 = rifiutaSe()
    if (r0) return r0
    const code = (err as NodeJS.ErrnoException).code ?? 'errore senza codice'
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // Un file che manca può voler dire che il disco è un altro: se lo è anche la radice, la
      // risposta giusta è la stessa del volume diverso, perché il rimedio per l'utente è lo stesso.
      let volumeDiverso = false
      try {
        volumeDiverso = !stessoVolume(apertura, await ctx.io.statDev(apertura.root))
      } catch {
        // radice illeggibile: resta il 404 del file
      }
      // Dopo l'attesa su `statDev`, anche se ha rigettato, la decisione si ripete.
      const r1 = rifiutaSe()
      if (r1) return r1
      if (volumeDiverso) return ctx.diag.fallita(409, 'disco cambiato (file assente, volume diverso)')
      return ctx.diag.fallita(404, code, 'not found')
    }
    return ctx.diag.fallita(500, code, 'read error')
  }

  if (lettura.tipo === 'volume-diverso') {
    const r = rifiutaSe()
    if (r) return r
    return ctx.diag.fallita(409, 'disco cambiato (volume diverso da quello aperto)')
  }

  const chiudi = async (): Promise<void> => {
    if (lettura.tipo === 'grande') await lettura.fh.close().catch(() => undefined)
  }

  try {
    // "Chiudi" può essere arrivato mentre il disco rispondeva.
    if (revocata()) {
      await chiudi()
      return rifiutaSe() ?? ctx.diag.fallita(403, 'chiave revocata durante la lettura', 'forbidden')
    }

    // Il ramo senza preambolo ha bisogno del file intero: per un file grande si legge dallo
    // stesso handle, non dal percorso.
    let intero = lettura.tipo === 'intero' ? lettura.buf : null
    const part10 = haMagicDicm(intero ?? (lettura.tipo === 'grande' ? lettura.prefisso : Buffer.alloc(0)))

    // Il referto è un Part10 per definizione: senza preambolo non si serve come documento, e
    // si risponde come per ogni file che non si riconosce.
    if (ctx.documento && !part10) {
      await chiudi()
      return rifiutaSe() ?? ctx.diag.fallita(422, 'non riconoscibile come DICOM', 'not a recognizable DICOM file')
    }
    if (!part10 && lettura.tipo === 'grande') {
      const fh = lettura.fh
      intero = await ctx.retry(() => readPrefix(fh as FileHandle, lettura.size), revocata, ritenta)
      await chiudi()
      const r = rifiutaSe()
      if (r) return r
    }

    const sorgenteUid = intero ?? (lettura.tipo === 'grande' ? lettura.prefisso : Buffer.alloc(0))
    const headerless = part10 ? null : parseHeaderless(sorgenteUid, PIXEL_DATA_TAG)
    if (!part10 && !headerless) {
      await chiudi()
      return rifiutaSe() ?? ctx.diag.fallita(422, 'non riconoscibile come DICOM', 'not a recognizable DICOM file')
    }

    // Il SOP **letto** entra nella decisione, e resta legato a questa risposta per ogni
    // ricontrollo successivo (fra i pezzi dello stream compresi). Una copia di un'immagine di uno
    // studio chiuso sotto un percorso e un atteso di un altro studio è negata da qui.
    const letto = identitaDi(sorgenteUid, part10, headerless?.dataSet)
    const sopLetto = letto.sop
    const studioLetto = letto.studio
    {
      const r = rifiutaSe(sopLetto, studioLetto)
      if (r) {
        await chiudi()
        return r
      }
    }

    // Il file letto è quello che la scansione ha indicizzato?
    if (attesa.uid !== undefined || attesa.fissaPrimoContenuto) {
      if (letto.sop === undefined) {
        // Un UID che non si legge dice che il file non si interpreta,
        // non che il disco è cambiato. Col 409 il renderer avrebbe detto "disco cambiato".
        if (attesa.uid !== undefined) {
          await chiudi()
          return rifiutaSe() ?? ctx.diag.fallita(422, 'non riconoscibile come DICOM (SOPInstanceUID non leggibile)', 'not a recognizable DICOM file')
        }
      } else if (attesa.uid === undefined) {
        // Regola del primo contenuto: questo è il primo file servito, e da qui in poi fa fede lui
        // — ma non se è di un altro studio del record d'indice (disco sostituito prima della prima
        // lettura, sullo stesso volume).
        if (attesa.studio !== undefined && !stessoStudio(attesa, letto)) {
          await chiudi()
          return rifiutaSe(sopLetto, studioLetto) ?? ctx.diag.fallita(409, 'contenuto cambiato (primo contenuto di un altro studio)')
        }
        attesa.fissaPrimoContenuto?.(letto.sop)
        attesa.registraServito?.(letto.sop)
      } else if (letto.sop !== attesa.uid) {
        // L'atteso del solo DICOMDIR può essere sbagliato su un file che nessun
        // campione ha controllato. Se il file è dello stesso studio dello stesso paziente del
        // record d'indice, è l'indice che sbaglia e il file si serve; altrimenti è un altro disco.
        if (attesa.fonte === 'dicomdir' && stessoStudio(attesa, letto)) {
          ctx.diag.uidDiscordanteServito()
          // Il SOP effettivo entra in `sopServiti` **senza** passare da `fissaPrimoContenuto`: il
          // primo contenuto resta il valore della guardia d'integrità e non cambia significato.
          attesa.registraServito?.(letto.sop)
        } else {
          await chiudi()
          return rifiutaSe(sopLetto, studioLetto) ?? ctx.diag.fallita(409, 'contenuto cambiato (SOPInstanceUID diverso)')
        }
      }
    }

    // Referto: dopo il confronto dell'UID, che vale come per le immagini, si serve solo il PDF. Un file
    // oltre la soglia non è un referto: nessuno streaming nuovo, la risposta lo dichiara.
    if (ctx.documento) {
      if (lettura.tipo === 'grande') {
        await chiudi()
        return rifiutaSe(sopLetto, studioLetto) ?? ctx.diag.fallita(413, 'documento oltre 64 MB', 'document too large')
      }
      const contenuto = pdfIncapsulato(intero as Buffer)
      if ('errore' in contenuto) {
        return rifiutaSe(sopLetto, studioLetto) ?? ctx.diag.fallita(415, contenuto.errore, 'not an encapsulated PDF')
      }
      ctx.diag.servita(contenuto.pdf.byteLength, false)
      // `no-store` e `nosniff`: il referto è un dato del paziente e non resta nella cache di
      // Chromium, e il tipo dichiarato è quello che il visualizzatore deve rispettare.
      return new Response(contenuto.pdf, {
        status: 200,
        headers: {
          'Content-Type': MIME_PDF,
          'Content-Disposition': 'inline',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      })
    }

    if (intero !== null) {
      if (part10) {
        ctx.diag.servita(intero.byteLength, false)
        return new Response(intero)
      }
      ctx.diag.servita(intero.byteLength, true)
      return new Response(wrapAsPart10(intero, (headerless as NonNullable<typeof headerless>).transferSyntax))
    }

    // File grande, Part10: streaming dallo stesso handle verificato.
    return new Response(streamDaHandle(lettura as Extract<Lettura, { tipo: 'grande' }>, ctx, sopLetto, studioLetto), {
      status: 200,
      headers: { 'Content-Length': String((lettura as Extract<Lettura, { tipo: 'grande' }>).size) }
    })
  } catch (err) {
    await chiudi()
    return rifiutaSe() ?? ctx.diag.fallita(500, (err as NodeJS.ErrnoException).code ?? 'errore senza codice', 'read error')
  }
}

function streamDaHandle(
  l: { fh: Handle; size: number; prefisso: Buffer },
  ctx: ServeContext,
  sopLetto: string | undefined,
  studioLetto: string | undefined
): ReadableStream<Uint8Array> {
  const pezzo = ctx.pezzoStream ?? PEZZO_STREAM
  let posizione = 0
  let chiuso = false
  /**
   * L'esito dello stream è già nel registro (riuscito o interrotto): una volta sola, chiunque
   * arrivi per primo fra `pull` e `cancel()`.
   */
  let registrato = false
  const interrotto: DicomfsDiag['flussoInterrotto'] = (esito, bytes, codice, motivo) => {
    if (registrato) return
    registrato = true
    ctx.diag.flussoInterrotto(esito, bytes, codice, motivo)
  }
  const chiudi = async (): Promise<void> => {
    if (chiuso) return
    chiuso = true
    await l.fh.close().catch(() => undefined)
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // La decisione con il SOP letto della risposta, prima di ogni pezzo **e** dopo ogni
      // `fh.read`. La decisione positiva e `enqueue` stanno nello **stesso tratto sincrono**: fra le
      // due non c'è un `await` in cui una chiusura accodata come microtask possa passare. Si attende
      // solo nel ramo del rifiuto.
      type Rifiuto = Extract<Validita, { esito: 'rifiuto' }>
      const negato = (): Rifiuto | null => {
        const v = ctx.ancoraValida(sopLetto, studioLetto)
        return v.esito === 'ok' ? null : v
      }
      const ferma = async (v: Rifiuto): Promise<void> => {
        interrotto('revocato', posizione, undefined, v.motivo)
        await chiudi()
        controller.error(new Error('chiave revocata'))
      }
      try {
        if (posizione > 0 && ctx.traPezzi) await ctx.traPezzi()
        let v = negato()
        if (v) return await ferma(v)
        if (posizione === 0 && l.prefisso.length > 0) {
          controller.enqueue(l.prefisso)
          posizione = l.prefisso.length
          return
        }
        if (posizione >= l.size) {
          await chiudi()
          // Dopo la chiusura dell'handle, prima di dichiarare riuscito: `controller.error` scarta
          // anche i pezzi ancora in coda non consegnati.
          v = negato()
          if (v) return await ferma(v)
          if (registrato) return
          registrato = true
          ctx.diag.servita(posizione, false)
          controller.close()
          return
        }
        const quanti = Math.min(pezzo, l.size - posizione)
        const buf = Buffer.alloc(quanti)
        const da = posizione
        const { bytesRead } = await ctx.retry(
          () => l.fh.read(buf, 0, quanti, da),
          () => ctx.ancoraValida(sopLetto, studioLetto).esito !== 'ok',
          () => ctx.diag.ritentativo()
        )
        v = negato()
        if (v) return await ferma(v)
        if (bytesRead === 0) {
          // Il file si è accorciato sotto i piedi: meglio fermarsi che promettere byte che non ci sono.
          interrotto('errore', posizione, 'EOF anticipato')
          await chiudi()
          controller.error(new Error('EOF anticipato'))
          return
        }
        posizione += bytesRead
        controller.enqueue(buf.subarray(0, bytesRead))
      } catch (err) {
        const v = ctx.ancoraValida(sopLetto, studioLetto)
        const revocato = v.esito !== 'ok'
        interrotto(
          revocato ? 'revocato' : 'errore',
          posizione,
          revocato ? undefined : (err as NodeJS.ErrnoException).code ?? 'errore senza codice',
          v.esito === 'rifiuto' ? v.motivo : undefined
        )
        await chiudi()
        controller.error(err)
      }
    },
    async cancel() {
      // Un consumatore che annulla dopo una negazione non deve far scrivere il
      // percorso: la decisione si rivaluta e un rifiuto «studio chiuso» si conta senza percorso.
      const v = ctx.ancoraValida(sopLetto, studioLetto)
      if (v.esito === 'ok') interrotto('annullato', posizione)
      else interrotto('revocato', posizione, undefined, v.motivo)
      await chiudi()
    }
  })
}
