/**
 * Il lato main di `dicomfs://` dopo il controllo dell'URL: il registro delle aperture, i contatori
 * diagnostici delle letture di immagini e il cablaggio verso `dicomfs-serve.ts`.
 *
 * Proprietario dello stato: `aperture` (il `RegistroAperture`: chiave → radice, volume e UID
 * attesi), `scansInFlight`, `served`, `sessione`. `index.ts` resta proprietario di `allowedRoots`
 * e la passa per riferimento (`radiciAutorizzate`), perché `RegistroAperture.consenti` la legge
 * a ogni richiesta.
 *
 * Semantica conservata al byte da quando questo modulo è stato separato da `index.ts`:
 * - `resetServed()` a ogni avvio di scansione, anche se un'altra è in corso: `served` dice che
 *   cosa ha conteso la testina all'ultima scansione avviata, non è una statistica per scansione;
 * - `duringScan` è catturato all'INIZIO della richiesta (`scansInFlight > 0` in `serviDicomfs`),
 *   non ricalcolato a fine streaming;
 * - byte e durata si registrano a FINE streaming (`diag.servita`, chiamata dal `flush` del
 *   `TransformStream` in `dicomfs-serve.ts`), con la durata misurata da `t0` della richiesta;
 * - `served.errors` cresce in `rispostaFallita` (rifiuti prima della risposta e `diag.fallita`)
 *   e in `diag.flussoInterrotto`: gli stessi punti di prima;
 * - `scansInFlight` sale con `markScanStarted()` e scende con `markScanEnded()`, chiamata nel
 *   `finally` di `runScan` (`scan-runner.ts`), mai sotto zero;
 * - il rapporto di fine scansione legge `servedSnapshot()` nel momento in cui si stampa.
 * Dipendenze ammesse: `node:fs`, `./scanner` (withIoRetry), `./dicomfs-guard`, `./dicomfs-serve`,
 * `./diagnostics`. Nessun effetto all'importazione: qui nascono solo il registro e i contatori,
 * nessun protocollo né servizio (il `protocol.handle` resta in `index.ts`).
 */
import fs from 'node:fs'
import { withIoRetry } from './scanner'
import { manopoleGuardia, MOTIVO_STUDIO_CHIUSO, percorsoPerRegistro, RegistroAperture, type Apertura } from './dicomfs-guard'
import { preparaAttesa, serveDicomFile, type ServeContext } from './dicomfs-serve'
import { diagLine } from './diagnostics'
import { passaCancello } from './autorun-cancelli'

/**
 * Solo per i test (`CHIUDI-STUDIO-REGISTRO`): con `soglia` > 0 ogni file oltre quei byte esce
 * in streaming a pezzi di quella misura, così un file piccolo dei dati di prova ha uno stream da
 * tenere aperto. La accende la manopola `sogliaStream` del main, mai fuori dall'autorun.
 */
export const provaServizio = { soglia: 0 }

// Chiave di ogni scansione → radice e identità del volume.
// `dicomfs://` risponde solo alle chiavi registrate qui, e solo per file del volume registrato.
export const aperture = new RegistroAperture()

// Scansioni in corso: serve alla diagnostica per attribuire una lettura di immagine al
// periodo in cui contende la testina allo scanner (anteprime e prefetch) invece che al
// periodo di navigazione tranquilla.
let scansInFlight = 0

/** Una scansione è partita: le letture `dicomfs://` da ora si attribuiscono al periodo di scansione. */
export function markScanStarted(): void {
  scansInFlight++
}

/** Scansioni in corso, per `chiusuraAmmessa`. */
export function scansioniInCorso(): number {
  return scansInFlight
}

/** Una scansione è finita (anche per eccezione: va chiamata nel `finally`). Mai sotto zero. */
export function markScanEnded(): void {
  scansInFlight = Math.max(0, scansInFlight - 1)
}

// Richieste `dicomfs://` in volo: salgono all'ingresso di `serviDicomfs` e scendono **una
// volta sola** (fine del corpo, errore, annullamento, o subito se la risposta non ha corpo). Le legge
// l'attesa di precedenza dell'esportazione (`esporta-precedenza.ts`); il gestore non le conosce.
let richiesteVolo = 0
// L'istante dell'ultima discesa del contatore (ms monotoni, `-Infinity` se mai): l'attesa di precedenza
// vede così anche una richiesta nata e finita fra due suoi campioni. L'orologio è iniettabile (test).
let ultimoRilascio = -Infinity
let orologio: () => number = () => performance.now()

/** Richieste `dicomfs://` ammesse a `serviDicomfs` la cui risposta non è ancora finita. */
export function richiesteInVolo(): number {
  return richiesteVolo
}

/** Istante dell'ultima richiesta `dicomfs://` finita, sullo stesso orologio di `performance.now()`. */
export function ultimoRilascioDicomfs(): number {
  return ultimoRilascio
}

/** Per i test: sostituisce l'orologio dell'istante di rilascio e lo azzera; senza argomento torna al reale. */
export function impostaOrologioDicomfs(fn?: () => number): void {
  orologio = fn ?? (() => performance.now())
  ultimoRilascio = -Infinity
}

/** Scende il contatore, mai sotto zero. L'unicità del rilascio la garantisce `avvolgiRilascio`. */
function rilasciaRichiesta(): void {
  richiesteVolo = Math.max(0, richiesteVolo - 1)
  ultimoRilascio = orologio()
}

/**
 * Avvolge una `Response` perché `rilascia` parta **una volta sola** alla fine del corpo, a un suo
 * errore o al suo annullamento (chi arriva per primo; gli altri non fanno niente), o subito se la
 * risposta non ha corpo. Stato e intestazioni restano quelli della risposta, e l'annullamento è
 * inoltrato alla sorgente (che chiude il suo handle). Il rilascio viene **prima** dell'inoltro: la
 * `cancel()` della sorgente può risolversi dopo, e l'esportazione non lo aspetta: è una chiusura
 * dell'handle, non una lettura in contesa.
 * Esportata perché il test la prova nei quattro modi.
 */
export function avvolgiRilascio(res: Response, rilascia: () => void): Response {
  let rilasciato = false
  const unico = (): void => {
    if (rilasciato) return
    rilasciato = true
    rilascia()
  }
  const sorgente = res.body
  if (sorgente === null) {
    unico()
    return res
  }
  const lettore = sorgente.getReader()
  const corpo = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await lettore.read()
          if (done) {
            unico()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (err) {
          unico()
          controller.error(err)
        }
      },
      cancel(motivo) {
        unico()
        return lettore.cancel(motivo)
      }
    },
    { highWaterMark: 0 }
  )
  return new Response(corpo, { status: res.status, statusText: res.statusText, headers: res.headers })
}

/**
 * Letture di immagini servite dal protocollo `dicomfs://`. Sono la seconda fonte di
 * movimento della testina, ed è per questo che vanno misurate insieme alla scansione: se le
 * anteprime della sidebar costano quanto una fetta consistente della scansione, la cura non
 * sta nello scanner.
 */
const served = {
  requests: 0,
  bytes: 0,
  ms: 0,
  errors: 0,
  headerless: 0,
  duringScan: 0,
  msDuringScan: 0,
  bytesDuringScan: 0
}

/**
 * Le stesse letture contate per **sessione**, cioè da un "Chiudi" all'altro. `served` si azzera a
 * ogni scansione e dice solo che cosa ha conteso la testina allo scanner: le immagini che l'utente
 * apre dopo, che su un disco reale a volte non si caricavano, non lasciavano traccia. A "Chiudi"
 * una riga le riassume, con gli errori divisi per stato.
 */
export const sessione = {
  requests: 0,
  bytes: 0,
  retries: 0,
  flussiInterrotti: 0,
  uidDiscordantiServiti: 0,
  errori: new Map<number, number>(),
  /**
   * I 403 per studio chiuso, contati e mai scritti con il percorso, nei tre casi: al
   * primo controllo del protocollo, al ricontrollo dopo un'attesa del gestore, a stream aperto.
   */
  studioChiuso: { primo: 0, attesa: 0, stream: 0 }
}

/** La parte della riga di registro sui 403 per studio chiuso (solo numeri). */
export function rigaStudioChiuso(): string {
  const c = sessione.studioChiuso
  // fuori catalogo: riga del registro
  return `DICOMFS 403 studio chiuso: al primo controllo ${c.primo}, dopo un'attesa ${c.attesa}, a stream aperto ${c.stream}`
}

/**
 * Un 403 per studio chiuso al primo controllo del protocollo: si conta come ogni risposta
 * non riuscita, ma nel registro non entra il percorso relativo, che può nominare il paziente.
 */
export function rifiutoStudioChiusoAlPrimoControllo(): Response {
  served.errors++
  sessione.errori.set(403, (sessione.errori.get(403) ?? 0) + 1)
  sessione.studioChiuso.primo++
  return new Response('forbidden', { status: 403 })
}

export function resetSessione(): void {
  sessione.requests = 0
  sessione.bytes = 0
  sessione.retries = 0
  sessione.flussiInterrotti = 0
  sessione.uidDiscordantiServiti = 0
  sessione.errori.clear()
  sessione.studioChiuso = { primo: 0, attesa: 0, stream: 0 }
}

export function resetServed(): void {
  served.requests = 0
  served.bytes = 0
  served.ms = 0
  served.errors = 0
  served.headerless = 0
  served.duringScan = 0
  served.msDuringScan = 0
  served.bytesDuringScan = 0
}

/** I contatori di `served` come li legge il rapporto di fine scansione. */
export type ServedSnapshot = Readonly<typeof served>

/** Copia dei contatori nel momento della chiamata: il rapporto la prende quando si stampa. */
export function servedSnapshot(): ServedSnapshot {
  return { ...served }
}

function recordServed(bytes: number, ms: number, duringScan: boolean, headerless: boolean): void {
  served.requests++
  served.bytes += bytes
  served.ms += ms
  sessione.requests++
  sessione.bytes += bytes
  if (headerless) served.headerless++
  if (duringScan) {
    served.duringScan++
    served.msDuringScan += ms
    served.bytesDuringScan += bytes
  }
}

/**
 * Una risposta `dicomfs://` non riuscita: si conta e si scrive, a scansione attiva o no. Prima il
 * `catch` di `serveDicomFile` contava l'errore e buttava via codice e percorso: le immagini che su
 * un PC Windows non si caricavano non hanno lasciato traccia, e non si è potuto dire se fosse il
 * disco. Il percorso è **relativo alla radice** dell'apertura: il
 * registro nasce per essere spedito.
 */
export function rispostaFallita(
  status: number,
  codice: string,
  apertura: Apertura | undefined,
  filePath: string,
  corpo = codice
): Response {
  served.errors++
  sessione.errori.set(status, (sessione.errori.get(status) ?? 0) + 1)
  diagLine(`DICOMFS ${status} ${codice}: ${percorsoPerRegistro(apertura, filePath)}`)
  return new Response(corpo, { status })
}

export function withCors(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  return new Response(response.body, { status: response.status, headers })
}

/**
 * Serve una richiesta `dicomfs://` già passata dal controllo di chiave e radice. La lettura, le
 * verifiche di volume e contenuto e lo streaming stanno in `dicomfs-serve.ts` con l'I/O
 * iniettato, perché i test provino il gestore vero; qui si collegano il filesystem
 * vero, i ritentativi dello scanner e il registro.
 */
export function serviDicomfs(
  chiave: string,
  filePath: string,
  apertura: Apertura,
  radiciAutorizzate: Iterable<string>,
  documento = false
): Promise<Response> {
  // La richiesta è in volo da qui, nello stesso tratto sincrono dell'ingresso.
  richiesteVolo++
  const rilasciaERilancia = (err: unknown): never => {
    rilasciaRichiesta()
    throw err
  }
  let risposta: Promise<Response>
  try {
    risposta = serviDicomfsInterno(chiave, filePath, apertura, radiciAutorizzate, documento)
  } catch (err) {
    return rilasciaERilancia(err)
  }
  return risposta.then((res) => avvolgiRilascio(res, rilasciaRichiesta), rilasciaERilancia)
}

function serviDicomfsInterno(
  chiave: string,
  filePath: string,
  apertura: Apertura,
  radiciAutorizzate: Iterable<string>,
  documento: boolean
): Promise<Response> {
  const t0 = Date.now()
  const duringScan = scansInFlight > 0
  const ctx: ServeContext = {
    documento,
    // Solo per i test: cancello sull'apertura del file (dopo il primo controllo, prima del
    // ricontrollo) e fra un pezzo e l'altro dello stream. Senza DVIEW_AUTORUN non ci sono.
    ...(process.env.DVIEW_AUTORUN
      ? {
          traPezzi: () => passaCancello('dicomfs-pezzo', 0, filePath),
          ...(provaServizio.soglia > 0 ? { sogliaBuffer: provaServizio.soglia, pezzoStream: provaServizio.soglia } : {})
        }
      : {}),
    io: {
      open: async (p) => {
        if (process.env.DVIEW_AUTORUN) await passaCancello('dicomfs-lettura', 0, p)
        return fs.promises.open(p, 'r')
      },
      statDev: async (p) => (await fs.promises.stat(p)).dev
    },
    // La chiave può cadere mentre il disco risponde ("Chiudi", revoca mirata): i ritentativi si
    // fermano e la risposta diventa 403.
    // Esito strutturato, con il SOP letto della risposta quando c'è.
    ancoraValida: (sopLetto, studioLetto) => {
      const e = aperture.consenti(chiave, filePath, radiciAutorizzate, sopLetto, studioLetto)
      if (e.esito === 'ok') return { esito: 'ok' }
      return { esito: 'rifiuto', motivo: manopoleGuardia.senzaMotivo ? '' : e.motivo }
    },
    retry: (op, isCancelled, onRetry) => withIoRetry(op, isCancelled, onRetry),
    diag: {
      servita: (bytes, headerless) => recordServed(bytes, Date.now() - t0, duringScan, headerless),
      ritentativo: () => {
        sessione.retries++
      },
      uidDiscordanteServito: () => {
        sessione.uidDiscordantiServiti++
        diagLine(`DICOMFS UID discordante con l'indice, stesso studio: servito: ${percorsoPerRegistro(apertura, filePath)}`)
      },
      fallita: (status, codice, corpo) => {
        recordServed(0, Date.now() - t0, duringScan, false)
        return rispostaFallita(status, codice, apertura, filePath, corpo ?? codice)
      },
      rifiutoStudioChiuso: () => {
        recordServed(0, Date.now() - t0, duringScan, false)
        served.errors++
        sessione.errori.set(403, (sessione.errori.get(403) ?? 0) + 1)
        sessione.studioChiuso.attesa++
        return new Response('forbidden', { status: 403 })
      },
      flussoInterrotto: (esito, bytes, codice, motivo) => {
        // A intestazioni inviate lo stato HTTP non si può più cambiare: resta il registro, con i
        // byte già trasferiti.
        served.errors++
        sessione.flussiInterrotti++
        recordServed(bytes, Date.now() - t0, duringScan, false)
        // Uno stream interrotto da una chiusura di studio si conta, senza percorso.
        if (motivo === MOTIVO_STUDIO_CHIUSO) {
          sessione.studioChiuso.stream++
          return
        }
        diagLine(
          `DICOMFS stream ${esito}${codice ? ` (${codice})` : ''} dopo ${bytes} byte: ` +
            percorsoPerRegistro(apertura, filePath)
        )
      }
    }
  }
  return serveDicomFile(filePath, apertura, preparaAttesa(aperture, chiave, filePath), ctx)
}
