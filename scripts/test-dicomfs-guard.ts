// Registro delle aperture di `dicomfs://`: chiave sconosciuta, file fuori dalla radice della chiave,
// volume diverso, revoca. Semantica Windows verificata da macOS come in `test:paths`, perché il
// target reale è Windows.
//
// Con `--vecchia` gli stessi casi girano contro la regola della 1.1.4 (host ignorato, solo le
// radici autorizzate, nessuna identità del volume): ogni caso marcato "guardia" deve risultare
// ROSSO, cioè mostrare il difetto che la guardia chiude; i casi di regressione devono restare
// verdi anche lì. È la prova rossa del test, ripetibile a comando.
//
// Seconda parte: il **gestore vero**,
// `serveDicomFile` di `src/main/dicomfs-serve.ts`, su un filesystem finto che cambia contenuto
// nei momenti peggiori. Con `--vecchia` gli stessi casi girano contro un'imitazione fedele della
// prima versione del gestore (solo volume, file grandi riaperti dal percorso, nessun ricontrollo
// della chiave, errori dello stream muti); e i casi della redazione dei percorsi
// contro un registro che scrive il testo com'è.
import assert from 'node:assert/strict'
import { leggiPercorsiChiusura } from '../src/main/dicomfs-guard'
import { readFileSync } from 'node:fs'
import nodePath from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { isAllowedIn } from '../src/main/path-guard'
import {
  manopoleGuardia,
  MOTIVO_STUDIO_CHIUSO,
  parseDicomfsUrl,
  RegistroAperture,
  stessoVolume,
  percorsoPerRegistro,
  type Apertura
} from '../src/main/dicomfs-guard'
import {
  preparaAttesa,
  serveDicomFile,
  sopInstanceUIDOf,
  type AttesaServe,
  type DicomfsDiag,
  type DicomfsIO,
  type Handle,
  type ServeContext
} from '../src/main/dicomfs-serve'
import { dicom, DiscoFinto } from './banco-dicomfs'
import { unitaPerRegistro } from '../src/main/media'
import { CaricamentoCorrente, stessoUrl } from '../src/main/referto-caricamento'
import { rigaScansioneInterrotta } from '../src/main/registro-redazione'
import { rifiutoGestito } from '../src/renderer/src/viewer/rifiuti-dicomfs'
import { parseHeaderless, wrapAsPart10, PIXEL_DATA_TAG } from '../src/main/headerless-dicom'
import { redigiPercorsi } from '../src/main/registro-redazione'
import { estensionePerRegistro } from '../src/main/file-names'
import { radicePerRegistro } from '../src/shared/percorso-registro'
import { toImageId } from '../src/renderer/src/dicom/organize'
import { studyKeyOf } from '../src/shared/chiave-studio'
import {
  ammettiChiusuraStudio,
  confermaChiusuraStudio,
  decidiChiudi,
  nuovoStatoMain,
  registraSessione,
  type EsitoChiudi,
  type EsitoChiusuraStudio,
  type ManopoleProtocollo,
  type RifiutoChiusuraStudio
} from '../src/shared/protocollo-chiusura'

type PathApi = typeof nodePath.posix

/** Ciò che il protocollo decide per una richiesta: 200, 403 o 409. */
interface Guardia {
  apri(chiave: string, root: string, dev: number): void
  revoca(root: string): void
  chiudi(): void
  decidi(url: string, devDelFile: number): number
}

/** La regola di oggi: la stessa sequenza di controlli di `protocol.handle('dicomfs')`. */
function guardiaNuova(p: PathApi): Guardia {
  const radici = new Set<string>()
  const registro = new RegistroAperture(p)
  return {
    apri(chiave, root, dev) {
      radici.add(p.resolve(root))
      registro.registra(chiave, root, dev)
    },
    revoca(root) {
      radici.delete(p.resolve(root))
      registro.revocaRadice(root)
    },
    chiudi() {
      radici.clear()
      registro.svuota()
    },
    decidi(url, devDelFile) {
      const r = parseDicomfsUrl(url)
      if (!r) return 403
      const esito = registro.consenti(r.chiave, r.filePath, radici)
      if (esito.esito === 'rifiuto') return esito.status
      return stessoVolume(esito.apertura, devDelFile) ? 200 : 409
    }
  }
}

/** La regola della 1.1.4: l'host non contava (era sempre `local`) e il volume nemmeno. */
function guardiaVecchia(p: PathApi): Guardia {
  const radici = new Set<string>()
  return {
    apri(_chiave, root) {
      radici.add(p.resolve(root))
    },
    revoca(root) {
      radici.delete(p.resolve(root))
    },
    chiudi() {
      radici.clear()
    },
    decidi(url) {
      const u = new URL(url)
      const filePath = decodeURIComponent(u.pathname.replace(/^\//, ''))
      return isAllowedIn(radici, filePath, p) ? 200 : 403
    }
  }
}

const vecchia = process.argv.includes('--vecchia')
// Il contrario della regola nuova, cioè l'UID del solo DICOMDIR mai vincolante.
// Serve a provare rosso il caso "DICOMDIR coerente → 409", che con `--vecchia` passerebbe.
const maiVincolante = process.argv.includes('--dicomdir-mai-vincolante')
const crea = vecchia ? guardiaVecchia : guardiaNuova

/** URL come lo chiede il loader: l'imageId senza lo schema `wadouri:`. */
function url(chiave: string, filePath: string, frame?: number): string {
  return toImageId(chiave, filePath, frame).replace(/^wadouri:/, '')
}

const K_A = 'scan-0f3c2a10-aaaa-4bbb-8ccc-000000000001'
const K_B = 'scan-0f3c2a10-aaaa-4bbb-8ccc-000000000002'
const K_X = 'scan-0f3c2a10-aaaa-4bbb-8ccc-00000000ffff'
const K_C = 'scan-0f3c2a10-aaaa-4bbb-8ccc-000000000003'
const K_D = 'scan-0f3c2a10-aaaa-4bbb-8ccc-000000000004'

const casi: Array<{ nome: string; guardia: boolean; rossoMaiVincolante: boolean; fn: () => void | Promise<void> }> = []
function caso(nome: string, guardia: boolean, fn: () => void | Promise<void>, rossoMaiVincolante = false): void {
  casi.push({ nome, guardia, rossoMaiVincolante, fn })
}

caso('apertura regolare: file del disco aperto, volume invariato → 200', false, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\', 7)
  assert.equal(g.decidi(url(K_A, 'D:\\DICOM\\P1\\ST1\\SE1\\I1'), 7), 200)
})

caso('chiave sconosciuta → 403 anche se il percorso sta in una radice aperta', true, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\', 7)
  assert.equal(g.decidi(url(K_X, 'D:\\DICOM\\I1'), 7), 403)
})

caso('file fuori dalla radice della sua chiave (ma dentro un\'altra aperta) → 403', true, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\DICOM', 7)
  g.apri(K_B, 'E:\\', 9)
  // La chiave di A non deve servire un file di E:, aperto da un'altra scansione.
  assert.equal(g.decidi(url(K_A, 'E:\\DICOM\\I1'), 9), 403)
})

caso('file fuori radice per prefisso ingannevole (D:\\DICOM2 contro D:\\DICOM) → 403', false, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\DICOM', 7)
  assert.equal(g.decidi(url(K_A, 'D:\\DICOM2\\I1'), 7), 403)
  assert.equal(g.decidi(url(K_A, 'D:\\DICOM\\..\\segreto.dcm'), 7), 403)
})

caso('volume diverso sotto la stessa radice (CD cambiato nel lettore) → 409', true, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\', 0x1234abcd)
  // Stesso percorso, disco nuovo: il numero di serie del volume non è più quello registrato.
  assert.equal(g.decidi(url(K_A, 'D:\\DICOM\\P1\\ST1\\SE2\\I1'), 0x5678ef01), 409)
})

caso('due aperture della stessa radice: ognuna risponde col proprio volume', true, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\', 111) // disco del paziente A
  g.apri(K_B, 'D:\\', 222) // disco del paziente B, stesso lettore, "Apri CD" additiva
  const f = 'D:\\DICOM\\P1\\ST1\\SE1\\I1'
  assert.notEqual(url(K_A, f), url(K_B, f), 'stesso percorso, imageId diversi')
  assert.equal(g.decidi(url(K_B, f), 222), 200, 'le serie di B leggono B')
  assert.equal(g.decidi(url(K_A, f), 222), 409, 'le serie di A non leggono mai B')
})

caso('revoca: dopo "Chiudi" la stessa radice riaperta non riabilita le chiavi vecchie → 403', true, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\', 7)
  g.chiudi()
  g.apri(K_B, 'D:\\', 7)
  assert.equal(g.decidi(url(K_A, 'D:\\DICOM\\I1'), 7), 403)
  assert.equal(g.decidi(url(K_B, 'D:\\DICOM\\I1'), 7), 200)
})

caso('revoca della radice madre: la sua chiave cade, la sottocartella aperta per conto suo resta', true, () => {
  const g = crea(nodePath.win32)
  g.apri(K_A, 'D:\\', 7)
  g.apri(K_B, 'D:\\DICOM', 7)
  g.apri(K_X, 'E:\\', 9)
  g.revoca('D:\\')
  // Con la sola regola delle radici la chiave di D:\ continuerebbe a leggere dentro D:\DICOM,
  // che resta autorizzata per l'apertura di B.
  assert.equal(g.decidi(url(K_A, 'D:\\DICOM\\I1'), 7), 403)
  assert.equal(g.decidi(url(K_B, 'D:\\DICOM\\I1'), 7), 200, 'la sottocartella aperta da sé resta servita')
  assert.equal(g.decidi(url(K_X, 'E:\\I1'), 9), 200, "l'altra apertura resta servita")
})

caso('revoca mirata su una chiave la cui radice resta aperta da un\'altra apertura → 403', true, () => {
  const g = crea(nodePath.posix)
  g.apri(K_A, '/Volumes/CD', 7)
  g.apri(K_B, '/Volumes/CD/DICOM', 7)
  g.revoca('/Volumes/CD/DICOM')
  // `/Volumes/CD` resta autorizzata: con la sola regola delle radici la chiave revocata
  // continuerebbe a leggere, perché il file sta ancora dentro una radice aperta.
  assert.equal(g.decidi(url(K_B, '/Volumes/CD/DICOM/I1'), 7), 403)
  assert.equal(g.decidi(url(K_A, '/Volumes/CD/DICOM/I1'), 7), 200)
})

caso('multiframe: ?frame=N resta fuori dal percorso del file', false, () => {
  const g = crea(nodePath.posix)
  g.apri(K_A, '/Volumes/CD', 7)
  assert.equal(g.decidi(url(K_A, '/Volumes/CD/US/CINE1', 12), 7), 200)
  const r = parseDicomfsUrl(url(K_A, '/Volumes/CD/US/CINE1', 12))
  assert.deepEqual(r, { chiave: K_A, filePath: '/Volumes/CD/US/CINE1' })
})

caso('andata e ritorno dell\'imageId: percorso Windows con spazi, accenti e cancelletto', false, () => {
  const f = 'D:\\Esame TC — città\\SE#1\\I 1'
  const r = parseDicomfsUrl(url(K_A, f))
  assert.deepEqual(r, { chiave: K_A, filePath: f })
})

caso('registro: percorso relativo alla radice, mai assoluto', false, () => {
  if (vecchia) return // non esisteva: nulla da confrontare
  const ap: Apertura = { root: 'D:\\', dev: 7, sop: new Map(), discordanti: 0, primoContenuto: new Map(), profonditaDisco: 0 }
  assert.equal(percorsoPerRegistro(ap, 'D:\\DICOM\\I1', nodePath.win32), 'DICOM\\I1')
  assert.equal(percorsoPerRegistro(ap, 'E:\\PAZIENTE\\I1', nodePath.win32), '(fuori radice)')
  assert.equal(percorsoPerRegistro(undefined, 'D:\\PAZIENTE\\I1', nodePath.win32), '(fuori da ogni apertura)')
})

caso('registro (1.3.16, V2): la cartella col nome del paziente fra la radice e il disco non compare', false, () => {
  if (vecchia) return
  const ap: Apertura = { root: 'C:\\Esami', dev: 7, sop: new Map(), discordanti: 0, primoContenuto: new Map(), profonditaDisco: 1 }
  assert.equal(percorsoPerRegistro(ap, 'C:\\Esami\\ROSSI_MARIO\\IMAGES\\I1', nodePath.win32), '[cartella]\\IMAGES\\I1')
  // Finché la scansione non ha trovato la cartella del disco si maschera tutto.
  const ignota: Apertura = { ...ap, profonditaDisco: undefined }
  assert.equal(percorsoPerRegistro(ignota, 'C:\\Esami\\ROSSI_MARIO\\IMAGES\\I1', nodePath.win32), '[cartella]\\[cartella]\\[cartella]')
  // Dal registro delle aperture: la profondità arriva dalla scansione.
  const reg = new RegistroAperture()
  reg.registra('k-v2', '/Esami', 7)
  reg.fissaProfonditaDisco('k-v2', 1)
  assert.equal(percorsoPerRegistro(reg.get('k-v2'), '/Esami/ROSSI_MARIO/IMAGES/I1', nodePath.posix), '[cartella]/IMAGES/I1')
})

caso('registro (1.4.0, L12): profondità per ramo, e un ramo che la scansione non conosce si maschera tutto', false, () => {
  if (vecchia) return
  const rami = new Map([['', 0], ['ROSSI_MARIO', 2], ['CD1', 1]])
  const ap: Apertura = { root: 'C:\\Esami', dev: 7, sop: new Map(), discordanti: 0, primoContenuto: new Map(), profonditaDisco: rami }
  const riga = (f: string): string => percorsoPerRegistro(ap, f, nodePath.win32)
  assert.equal(riga('C:\\Esami\\IM_SCIOLTA'), 'IM_SCIOLTA')
  assert.equal(riga('C:\\Esami\\ROSSI_MARIO\\IMAGES\\I1'), '[cartella]\\[cartella]\\I1')
  assert.equal(riga('C:\\Esami\\CD1\\IMAGES\\I1'), '[cartella]\\IMAGES\\I1')
  for (const ignoto of ['BIANCHI_ANNA', 'rossi_mario', 'constructor', '__proto__']) {
    assert.equal(riga(`C:\\Esami\\${ignoto}\\I1`), '[cartella]\\[cartella]', ignoto)
  }
})

caso('registro: una cartella col nome fra parentesi non passa in chiaro', false, () => {
  if (vecchia) return
  const ap: Apertura = { root: 'C:\\Esami', dev: 7, sop: new Map(), discordanti: 0, primoContenuto: new Map(), profonditaDisco: 1 }
  assert.equal(percorsoPerRegistro(ap, 'C:\\Esami\\(ROSSI MARIO)\\IMAGES\\I1', nodePath.win32), '[cartella]\\IMAGES\\I1')
})

// ---------------------------------------------------------------------------------------------
// Il gestore vero su un filesystem finto

interface Esito {
  status: number
  corpo: Buffer | null
  erroreCorpo: string | null
  flussi: string[]
  fallite: string[]
}

async function richiedi(
  disco: DiscoFinto,
  filePath: string,
  apertura: Apertura,
  atteso: string | undefined | AttesaServe,
  valida: () => boolean = () => true,
  opz: { sempreNuovo?: boolean; documento?: boolean } = {}
): Promise<Esito & { discordantiServiti: number; intestazioni: Headers }> {
  const flussi: string[] = []
  const fallite: string[] = []
  let discordantiServiti = 0
  const attesa: AttesaServe = typeof atteso === 'object' ? atteso : { uid: atteso }
  const ctx: ServeContext = {
    io: disco,
    documento: opz.documento,
    ancoraValida: () => (valida() ? { esito: 'ok' } : { esito: 'rifiuto', motivo: 'radice revocata' }),
    sogliaBuffer: 1000,
    pezzoStream: 64 * 1024,
    retry: async (op, isCancelled, onRetry) => {
      for (let tentativo = 0; ; tentativo++) {
        if (isCancelled()) throw new Error('annullata')
        try {
          return await op()
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (tentativo >= 2 || code !== 'EIO') throw err
          onRetry()
        }
      }
    },
    diag: {
      servita: () => undefined,
      ritentativo: () => undefined,
      uidDiscordanteServito: () => {
        discordantiServiti++
      },
      fallita: (status, codice, corpo) => {
        fallite.push(`${status} ${codice}`)
        return new Response(corpo ?? codice, { status })
      },
      flussoInterrotto: (esito, bytes, codice) => {
        flussi.push(`${esito} ${bytes}${codice ? ` ${codice}` : ''}`)
      }
    }
  }
  const res = await (vecchia && !opz.sempreNuovo ? serveVecchio : serveDicomFile)(filePath, apertura, attesa, ctx)
  let corpo: Buffer | null = null
  let erroreCorpo: string | null = null
  try {
    corpo = Buffer.from(await res.arrayBuffer())
  } catch (err) {
    erroreCorpo = String((err as Error).message)
  }
  return {
    status: res.status,
    corpo: res.status === 200 ? corpo : null,
    erroreCorpo,
    flussi,
    fallite,
    discordantiServiti,
    intestazioni: res.headers
  }
}

/**
 * Imitazione della prima versione del gestore, con lo stesso I/O: il file si
 * verifica sul volume e basta; i file grandi si chiudono dopo la sonda e si **riaprono** dal
 * percorso per lo streaming (era `net.fetch`) o per il ramo senza preambolo (era `readFile`);
 * nessun ricontrollo della chiave; lo stream che si interrompe non lascia traccia.
 */
async function serveVecchio(
  filePath: string,
  apertura: Apertura,
  _attesa: AttesaServe,
  ctx: ServeContext
): Promise<Response> {
  const leggiTutto = async (fh: Handle): Promise<Buffer> => {
    const { size } = await fh.stat()
    const buf = Buffer.alloc(size)
    let pos = 0
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, pos, size - pos, pos)
      if (bytesRead === 0) break
      pos += bytesRead
    }
    return buf.subarray(0, pos)
  }
  try {
    const l = await ctx.retry(
      async () => {
        const fh = await ctx.io.open(filePath)
        try {
          const st = await fh.stat()
          if (st.dev !== apertura.dev) return { tipo: 'volume' as const }
          if (st.size <= (ctx.sogliaBuffer ?? 0)) return { tipo: 'intero' as const, buf: await leggiTutto(fh) }
          const probe = Buffer.alloc(132)
          await fh.read(probe, 0, 132, 0)
          return { tipo: 'grande' as const, magic: probe.toString('latin1', 128, 132) === 'DICM' }
        } finally {
          await fh.close()
        }
      },
      () => false,
      () => undefined
    )
    if (l.tipo === 'volume') return ctx.diag.fallita(409, 'disco cambiato')
    if (l.tipo === 'grande' && l.magic) {
      const fh = await ctx.io.open(filePath)
      const { size } = await fh.stat()
      let pos = 0
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(c) {
            if (pos >= size) {
              await fh.close()
              c.close()
              return
            }
            const buf = Buffer.alloc(Math.min(64 * 1024, size - pos))
            const { bytesRead } = await fh.read(buf, 0, buf.length, pos)
            pos += bytesRead
            c.enqueue(buf.subarray(0, bytesRead))
          }
        })
      )
    }
    const whole = l.tipo === 'intero' ? l.buf : await leggiTutto(await ctx.io.open(filePath))
    if (whole.toString('latin1', 128, 132) === 'DICM') return new Response(whole)
    const h = parseHeaderless(whole, PIXEL_DATA_TAG)
    if (!h) return ctx.diag.fallita(422, 'non DICOM')
    return new Response(wrapAsPart10(whole, h.transferSyntax))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'errore'
    if (code === 'ENOENT') {
      try {
        if ((await ctx.io.statDev(apertura.root)) !== apertura.dev) return ctx.diag.fallita(409, 'disco cambiato')
      } catch {
        // resta 404
      }
      return ctx.diag.fallita(404, code)
    }
    return ctx.diag.fallita(500, code)
  }
}

const RADICE = '/Volumes/CD'
const FILE = '/Volumes/CD/DICOM/P1/ST1/SE1/I1'
const SOP_A = '1.2.826.0.1.3680043.9999.25.1'
const SOP_B = '1.2.826.0.1.3680043.9999.25.2'
const aperturaA = (): Apertura => ({ root: RADICE, dev: 11, sop: new Map(), discordanti: 0, primoContenuto: new Map() })
const sopDelCorpo = (corpo: Buffer | null): string | undefined => (corpo ? sopInstanceUIDOf(corpo) : undefined)
// Oltre soglia (1000 byte) **e** oltre il prefisso di 1 MB che il gestore legge per l'UID: così
// lo stream ha davvero pezzi da leggere dopo il prefisso.
const LATO_GRANDE = 800

caso('gestore: file regolare → 200 con il contenuto aperto', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, 16) })
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.equal(e.status, 200)
  assert.equal(sopDelCorpo(e.corpo), SOP_A)
})

caso('gestore: stesso volume, contenuto sostituito (cartella ricollegata) → 409', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_B, 16) }) // stesso dev, file del paziente B
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.equal(e.status, 409, `servito ${sopDelCorpo(e.corpo) ?? '-'} con la chiave di A`)
})

caso('gestore: volume diverso → 409', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 99, dati: dicom(SOP_A, 16) })
  assert.equal((await richiedi(d, FILE, aperturaA(), SOP_A)).status, 409)
})

caso('gestore: file oltre soglia, disco cambiato dopo lo stat → servito il contenuto verificato', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, LATO_GRANDE) })
  d.dopoStat = () => d.file.set(FILE, { dev: 11, dati: dicom(SOP_B, LATO_GRANDE) })
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.equal(e.status, 200)
  assert.equal(sopDelCorpo(e.corpo), SOP_A, 'lo stream deve uscire dallo stesso handle verificato')
  assert.equal(d.handleAperti, 0, 'handle chiuso a fine stream')
})

caso('gestore: oltre soglia senza preambolo, disco cambiato dopo lo stat → stesso handle', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, LATO_GRANDE, false) })
  d.dopoStat = () => d.file.set(FILE, { dev: 11, dati: dicom(SOP_B, LATO_GRANDE, false) })
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.equal(e.status, 200)
  assert.equal(sopDelCorpo(e.corpo), SOP_A)
})

caso('gestore: chiave revocata durante la lettura → 403, nessun byte al renderer', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, 16) })
  let valida = true
  d.dopoLettura = () => {
    valida = false // "Chiudi" arriva mentre il disco risponde
  }
  const e = await richiedi(d, FILE, aperturaA(), SOP_A, () => valida)
  assert.equal(e.status, 403)
})

caso('gestore: richiesta tardiva, chiave revocata a stream iniziato → stream fermato e registrato', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, LATO_GRANDE) })
  let valida = true
  d.dopoLettura = (pos) => {
    if (pos > 1024 * 1024) valida = false
  }
  const e = await richiedi(d, FILE, aperturaA(), SOP_A, () => valida)
  assert.ok(e.erroreCorpo !== null, 'il corpo non deve arrivare intero')
  assert.ok(e.flussi.some((f) => f.startsWith('revocato')), `registro: ${e.flussi.join('; ') || 'niente'}`)
})

caso('gestore: errore del disco a metà stream → registrato con i byte già trasferiti', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, LATO_GRANDE) })
  d.erroreLettura = (pos) => (pos > 1024 * 1024 ? 'EIO' : undefined)
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.ok(e.erroreCorpo !== null, 'il corpo deve interrompersi')
  const riga = e.flussi.find((f) => f.startsWith('errore'))
  assert.ok(riga, `registro: ${e.flussi.join('; ') || 'niente'}`)
  assert.ok(Number(riga.split(' ')[1]) >= 1024 * 1024, `byte trasferiti dichiarati: ${riga}`)
})

caso('gestore: EIO transitorio all\'apertura → ritentato, 200', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, 16) })
  d.erroreApertura = ['EIO']
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.equal(e.status, 200)
  assert.equal(d.aperture, 2)
})

caso('gestore: file assente e radice su un altro volume → 409', false, async () => {
  const d = new DiscoFinto()
  d.radici.set(RADICE, 42)
  assert.equal((await richiedi(d, FILE, aperturaA(), SOP_A)).status, 409)
})

caso('gestore: senza UID atteso resta il solo volume (limite dichiarato) → 200', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_B, 16) })
  assert.equal((await richiedi(d, FILE, aperturaA(), undefined)).status, 200)
})

caso('registro: SOPInstanceUID atteso per percorso, per chiave', false, () => {
  if (vecchia) return
  const r = new RegistroAperture(nodePath.win32)
  r.registra(K_A, 'D:\\', 7)
  r.registraIstanze(K_A, [{ filePath: 'D:\\DICOM\\I1', sopInstanceUID: SOP_A }, { filePath: 'D:\\DICOM\\I2' }])
  assert.equal(r.sopAtteso(K_A, 'D:\\DICOM\\I1'), SOP_A)
  assert.equal(r.attesa(K_A, 'D:\\DICOM\\I1').primoContenuto, false)
  assert.equal(r.sopAtteso(K_A, 'D:\\DICOM\\I2'), undefined)
  assert.equal(r.sopAtteso(K_B, 'D:\\DICOM\\I1'), undefined)
})

// ---------------------------------------------------------------------------------------------
// UID dal solo DICOMDIR, vincolante solo se l'indice non ha mai sbagliato

const FILE2 = '/Volumes/CD/DICOM/P1/ST1/SE1/I2'

/**
 * Il registro come lo riempie `runScan`: il campione I1 letto davvero (UID dell'header, e accanto
 * lo 0004,1511 che il DICOMDIR dichiarava per lui) e I2 noto dal solo DICOMDIR.
 */
function registroDaDicomdir(uidDicomdirDelCampione: string): RegistroAperture {
  const r = new RegistroAperture(nodePath.posix, false)
  r.registra(K_A, RADICE, 11)
  r.registraIstanze(K_A, [
    { filePath: FILE, sopInstanceUID: 'H1', sopInstanceUIDDicomdir: uidDicomdirDelCampione, studyInstanceUID: 'S', patientId: 'P' },
    { filePath: FILE2, sopInstanceUID: 'D2', fromHeader: false, studyInstanceUID: 'S', patientId: 'P' }
  ])
  return r
}

/** La richiesta come la fa `serviDicomfs`, con la regola del modo scelto. */
async function richiediDaRegistro(d: DiscoFinto, r: RegistroAperture, filePath: string): Promise<Esito> {
  const ap = r.get(K_A) as Apertura
  const rel = nodePath.posix.relative(ap.root, filePath)
  const voce = ap.sop.get(rel)
  // Il cablaggio vero di `serviDicomfs`.
  let a: AttesaServe = preparaAttesa(r, K_A, filePath)
  // La regola di prima (`--vecchia`): ogni UID atteso era vincolante, da qualunque fonte venisse.
  if (vecchia) a = { uid: voce?.uid }
  if (maiVincolante && voce?.fonte === 'dicomdir') {
    a = { fissaPrimoContenuto: (uid) => r.fissaPrimoContenuto(K_A, filePath, uid) }
    const primo = ap.primoContenuto.get(rel)
    if (primo !== undefined) a = { uid: primo }
  }
  return richiedi(d, filePath, ap, a, () => true, { sempreNuovo: true })
}

caso('DICOMDIR con un 0004,1511 sbagliato: nessun 409 alla prima lettura, 409 se il contenuto poi cambia', true, async () => {
  const r = registroDaDicomdir('X1') // il DICOMDIR diceva X1, il file dice H1
  assert.equal((r.get(K_A) as Apertura).discordanti, 1)
  const d = new DiscoFinto()
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S', paziente: 'P' }) }) // il file vero non è D2: disco sano, indice sbagliato
  const prima = await richiediDaRegistro(d, r, FILE2)
  assert.equal(prima.status, 200, 'un disco sano deve potersi guardare')
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 200, 'stesso contenuto, di nuovo')
  d.file.set(FILE2, { dev: 11, dati: dicom('Z2', 16, true, { studio: 'S', paziente: 'P' }) }) // ora il contenuto cambia davvero, anche nello stesso studio
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 409, 'il primo contenuto letto fa fede')
  // L'UID letto dall'header resta vincolante anche con un indice discordante.
  d.file.set(FILE, { dev: 11, dati: dicom('Z1', 16) })
  assert.equal((await richiediDaRegistro(d, r, FILE)).status, 409)
})

caso(
  'DICOMDIR coerente con gli header: l\'UID del solo DICOMDIR resta vincolante → 409 alla prima lettura',
  false,
  async () => {
    const r = registroDaDicomdir('H1') // il campione conferma l'indice
    assert.equal((r.get(K_A) as Apertura).discordanti, 0)
    const d = new DiscoFinto()
    d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'ALTRO', paziente: 'Q' }) }) // a I2 c'è un file di un altro studio
    assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 409)
  },
  true
)

// ---------------------------------------------------------------------------------------------
// Questi casi non hanno un "codice precedente" da imitare con i flag: sono stati provati rossi riportando a
// mano ogni correzione alla regola precedente. Con `--vecchia` e `--dicomdir-mai-vincolante` si limitano a
// passare.
const soloCodiceNuovo = (): boolean => vecchia || maiVincolante

/** Indice coerente sui campioni (I1 conferma il DICOMDIR) e un solo record sbagliato, I2. */
function registroUnSoloRecordSbagliato(): RegistroAperture {
  return registroDaDicomdir('H1')
}

caso('rilievo 4: un solo record 0004,1511 sbagliato, stesso studio e paziente → 200, discordanza contata', false, async () => {
  if (soloCodiceNuovo()) return
  const r = registroUnSoloRecordSbagliato()
  const d = new DiscoFinto()
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S', paziente: 'P' }) })
  const e = await richiediDaRegistro(d, r, FILE2)
  assert.equal(e.status, 200, 'un disco sano con un solo record d\'indice sbagliato deve potersi guardare')
  assert.equal(e.discordantiServiti, 1)
})

caso('rilievo 4: un solo record sbagliato, studio diverso → 409', false, async () => {
  if (soloCodiceNuovo()) return
  const r = registroUnSoloRecordSbagliato()
  const d = new DiscoFinto()
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'ALTRO', paziente: 'P' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 409)
  // Stesso studio ma paziente diverso: non è lo stesso esame.
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S', paziente: 'Q' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 409)
  // L'UID dell'header resta vincolante anche a studio uguale.
  d.file.set(FILE, { dev: 11, dati: dicom('Z1', 16, true, { studio: 'S', paziente: 'P' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE)).status, 409)
})

caso('rilievo 4: file senza PatientID → basta lo StudyInstanceUID', false, async () => {
  if (soloCodiceNuovo()) return
  const r = registroUnSoloRecordSbagliato()
  const d = new DiscoFinto()
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 200)
})

// `ds.string` di dicom-parser toglie già gli spazi (anche U+00A0) e `pulisci` fa lo stesso sul
// lato dell'indice: i due lati vedono la stessa cosa. Un PatientID con U+00A0 finale nel file non è un
// altro paziente per il gestore di `dicomfs://` (la regola stretta vale solo per l'esportazione).
caso('V4: PatientID con U+00A0 finale nel file, stesso studio e paziente dell\'indice → 200, non 409', false, async () => {
  if (soloCodiceNuovo()) return
  const r = registroUnSoloRecordSbagliato()
  const d = new DiscoFinto()
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S', paziente: 'P\u00a0' }) })
  const e = await richiediDaRegistro(d, r, FILE2)
  assert.equal(e.status, 200, e.fallite.join('; '))
  // Un altro paziente resta un altro paziente, anche con lo stesso U+00A0 in coda.
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S', paziente: 'Q\u00a0' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 409)
})

caso('rilievo 3: UID illeggibile → 422 "non riconoscibile", non 409 "disco cambiato"', false, async () => {
  if (soloCodiceNuovo()) return
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(null, 16) })
  const e = await richiedi(d, FILE, aperturaA(), SOP_A)
  assert.equal(e.status, 422, e.fallite.join('; '))
})

caso('rilievo 5: primo contenuto di un altro studio → 409, dello stesso studio → fissato', false, async () => {
  if (soloCodiceNuovo()) return
  const r = registroDaDicomdir('X1') // indice discordante: vale il primo contenuto
  const d = new DiscoFinto()
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'ALTRO', paziente: 'Q' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 409, 'disco sostituito prima della prima lettura')
  assert.equal((r.get(K_A) as Apertura).primoContenuto.size, 0, 'niente fissato')
  d.file.set(FILE2, { dev: 11, dati: dicom('H2', 16, true, { studio: 'S', paziente: 'P' }) })
  assert.equal((await richiediDaRegistro(d, r, FILE2)).status, 200)
  assert.equal(r.attesa(K_A, FILE2).uid, 'H2')
})

caso('rilievo 7: chiavi del registro UID senza maiuscole su win32 e macOS, il percorso servito resta', false, () => {
  if (soloCodiceNuovo()) return
  const r = new RegistroAperture(nodePath.win32, true)
  r.registra(K_A, 'D:\\', 7)
  r.registraIstanze(K_A, [{ filePath: 'D:\\DICOM\\P1\\I1', sopInstanceUID: SOP_A }])
  assert.equal(r.sopAtteso(K_A, 'D:\\dicom\\p1\\i1'), SOP_A)
  const sensibile = new RegistroAperture(nodePath.posix, false)
  sensibile.registra(K_A, '/cd', 7)
  sensibile.registraIstanze(K_A, [{ filePath: '/cd/DICOM/I1', sopInstanceUID: SOP_A }])
  assert.equal(sensibile.sopAtteso(K_A, '/cd/dicom/i1'), undefined, 'su Linux i nomi si distinguono')
})

caso('rilievo 6: il rifiuto { error: xhr } di wadouri è riconosciuto come l\'XHR nudo', false, () => {
  if (soloCodiceNuovo()) return
  const xhr = (status: number, url = 'dicomfs://scan-0000-aaaa/x'): { status: number; responseURL: string } => ({ status, responseURL: url })
  const nessuna = (): boolean => false
  assert.equal(rifiutoGestito(xhr(409), nessuna), true)
  assert.equal(rifiutoGestito({ error: xhr(409) }, nessuna), true, 'avvolto da loadImageFromPromise')
  assert.equal(rifiutoGestito({ error: xhr(403) }, nessuna), true, '403 di una sessione chiusa')
  assert.equal(rifiutoGestito({ error: xhr(403) }, () => true), false, '403 a sessione aperta resta visibile')
  assert.equal(rifiutoGestito({ error: xhr(500) }, nessuna), false)
  assert.equal(rifiutoGestito({ error: xhr(409, 'https://altro/x') }, nessuna), false)
})

caso('rilievo 1: le righe RILEVAMENTO non portano l\'etichetta del volume', false, () => {
  if (soloCodiceNuovo()) return
  const riga = unitaPerRegistro([
    { root: 'D:\\', label: 'ROSSI^MARIO 12345' },
    { root: 'E:\\', label: 'ACC998877' }
  ])
  assert.equal(riga, 'D:\\, E:\\')
  assert.equal(unitaPerRegistro([{ root: '/tmp/prova/ROSSI', label: 'x' }]), '[percorso]')
  assert.equal(unitaPerRegistro([{ root: '/Volumes/Esami (ROSSI MARIO)', label: 'x' }]), '[percorso]')
})

caso('rilievo 2: la riga della scansione interrotta non porta percorsi', false, () => {
  if (soloCodiceNuovo()) return
  const riga = rigaScansioneInterrotta(3, new Error("EIO: i/o error, scandir 'C:\\Esami\\ROSSI MARIO\\DICOM'"))
  assert.ok(!riga.includes('ROSSI'), riga)
  assert.ok(riga.startsWith('SCANSIONE #3 interrotta da un errore:'), riga)
})

// ---------------------------------------------------------------------------------------------
// Redazione dei percorsi nel registro
const redigi = vecchia ? (t: string): string => t : redigiPercorsi

caso('registro: percorso assoluto di un avviso → segnaposto, la lettera dell\'unità resta', true, () => {
  const t = redigi(
    "avviso: Apertura non riuscita: Error: ENOENT: no such file or directory, stat 'C:\\Esami\\ROSSI MARIO\\x'"
  )
  assert.ok(!t.includes('ROSSI'), t)
  assert.ok(t.includes("stat 'C:\\[percorso]'"), t)
})

caso('registro: "apertura di" e "TRASCINAMENTO" senza percorsi, radice di volume conservata', true, () => {
  assert.equal(redigi('apertura di D:\\ (dopo 1.2 s di ricerca disco)'), 'apertura di D:\\ (dopo 1.2 s di ricerca disco)')
  assert.equal(
    redigi('apertura di C:\\Esami\\ROSSI MARIO (dopo 1.2 s di ricerca disco)'),
    'apertura di C:\\[percorso] (dopo 1.2 s di ricerca disco)'
  )
  assert.equal(redigi('TRASCINAMENTO: /Users/x/ROSSI/DICOMDIR → /Users/x/ROSSI'), 'TRASCINAMENTO: [percorso] → [percorso]')
  assert.equal(redigi('SCANSIONE #3 avviata su \\\\srv\\esami\\ROSSI'), 'SCANSIONE #3 avviata su [percorso]')
})

// L'apostrofo di un cognome non è la virgoletta che chiude il percorso.
caso('registro: un cognome con l\'apostrofo non esce dal segnaposto', true, () => {
  for (const riga of [
    'apertura di /Volumes/Esami/D\'ANGELO MARIO',
    'apertura di C:\\Esami\\D\'ANGELO MARIO (dopo 1.2 s di ricerca disco)',
    'SCANSIONE #3 avviata su \\\\srv\\esami\\DELL\u2019ACQUA D\'ANGELO',
    "stat 'C:\\Esami\\D'ANGELO MARIO\\x'",
    "scandir '/Esami/D'ANGELO MARIO/x'"
  ]) {
    const t = redigi(riga)
    assert.ok(!/ANGELO|ACQUA/.test(t), t)
  }
  assert.equal(redigi("copia da '/a/b c' a '/d/e'"), "copia da '[percorso]' a '[percorso]'")
})

caso("registro: l'indirizzo di un'immagine non porta fuori il percorso", false, () => {
  for (const i of ["wadouri:dicomfs://local/Users/x/D'ANGELO%20MARIO/I1?frame=2", 'dicomfs://local/C%3A/Esami/ROSSI/I1']) {
    const t = redigi(`avviso: MPR non riuscita: errore su ${i}`)
    assert.ok(!/ANGELO|ROSSI|dicomfs/.test(t), t)
    assert.ok(t.startsWith('avviso: MPR non riuscita: errore su [percorso]'), t)
  }
})

caso('registro: di un percorso intero resta la sola unità, qualunque nome contenga', false, () => {
  for (const p of ['/Esami/ROSSI (MARIO)', "/Esami/D'ANGELO, MARIO — TC", '\\\\srv\\esami\\ROSSI (MARIO)']) assert.equal(radicePerRegistro(p), '[percorso]')
  assert.equal(radicePerRegistro('C:\\Esami\\ROSSI (MARIO)'), 'C:\\[percorso]')
  assert.equal(radicePerRegistro('D:\\'), 'D:\\')
  assert.equal(radicePerRegistro('/'), '/')
})

caso("registro: il percorso dichiarato dall'errore si toglie per intero", false, () => {
  const p = "C:\\Esami\\D' AMICO (MARIO)\\DICOM"
  const err = Object.assign(new Error(`EIO: i/o error, scandir '${p}'`), { path: p })
  assert.equal(rigaScansioneInterrotta(3, err), "SCANSIONE #3 interrotta da un errore: Error: EIO: i/o error, scandir 'C:\\[percorso]'")
})

caso('registro: un nome col punto non passa per estensione', false, () => {
  assert.equal(estensionePerRegistro('referto.pdf'), 'pdf')
  assert.equal(estensionePerRegistro('IM1.dicom'), 'dicom')
  assert.equal(estensionePerRegistro('IM000001'), '')
  for (const n of ['TC.ROSSI MARIO', '1.2.840.2831183778', 'esame.BIANCHI', 'documento.LI', 'esame.A123']) assert.equal(estensionePerRegistro(n), 'altro', n)
})

caso('registro: testo senza percorsi invariato (frazioni, W/L, descrizioni)', false, () => {
  const t = 'serie aperta: n° 2 "CT T1/T2" (80 immagini), IM 1/4, W/L 400/40, passo 4.0 mm'
  assert.equal(redigi(t), t)
})

// ---------------------------------------------------------------------------------------------
// Referti PDF incapsulati: `?documento=pdf` passa da tutte le guardie
// delle immagini — chiave, contenimento, volume, UID atteso, stesso handle — e poi serve il solo
// (0042,0011). Con `--vecchia` i casi di guardia girano contro il gestore che non conosce il
// documento: servirebbe sempre il file DICOM intero, e devono uscire rossi.

const T_PDF = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'
const SOP_PDF = '1.2.826.0.1.3680043.9999.25.9'
const FILE_PDF = '/Volumes/CD/REFERTO/RF0001'

/** Un Encapsulated PDF finto, tag in ordine come li scrive un masterizzatore: il MIME **dopo** il documento. */
function dicomPdf(
  sop: string,
  opz: { pdf?: string | Buffer; mime?: string | null; part10?: boolean; troncaDocumento?: boolean; studio?: string; deflated?: boolean } = {}
): Buffer {
  const el = (g: number, e: number, vr: string, valore: Buffer): Buffer => {
    const lungo = vr === 'OW' || vr === 'OB'
    const h = Buffer.alloc(lungo ? 12 : 8)
    h.writeUInt16LE(g, 0)
    h.writeUInt16LE(e, 2)
    h.write(vr, 4, 'latin1')
    if (lungo) h.writeUInt32LE(valore.length, 8)
    else h.writeUInt16LE(valore.length, 6)
    return Buffer.concat([h, valore])
  }
  const pari = (v: Buffer, riempi: number): Buffer => (v.length % 2 ? Buffer.concat([v, Buffer.from([riempi])]) : v)
  const ui = (v: string): Buffer => pari(Buffer.from(v, 'latin1'), 0)
  const testo = (v: string): Buffer => pari(Buffer.from(v, 'latin1'), 0x20)
  const pdf = pari(typeof opz.pdf === 'object' ? opz.pdf : Buffer.from(opz.pdf ?? T_PDF, 'latin1'), 0)
  const documento = el(0x0042, 0x0011, 'OB', pdf)
  const corpo = Buffer.concat([
    el(0x0008, 0x0018, 'UI', ui(sop)),
    ...(opz.studio === undefined ? [] : [el(0x0020, 0x000d, 'UI', ui(opz.studio))]),
    el(0x0042, 0x0010, 'ST', testo('Referto di prova')),
    // Troncato: l'elemento dichiara tutta la lunghezza ma il file finisce prima.
    opz.troncaDocumento ? documento.subarray(0, documento.length - 10) : documento,
    ...(opz.mime === null ? [] : [el(0x0042, 0x0012, 'LO', testo(opz.mime ?? 'application/pdf'))])
  ])
  if (opz.part10 === false) return corpo
  // Deflated Explicit VR LE: dopo il meta-gruppo il dataset è un flusso deflate grezzo (PS3.5 A.5).
  const ts = el(0x0002, 0x0010, 'UI', ui(opz.deflated ? '1.2.840.10008.1.2.1.99' : '1.2.840.10008.1.2.1'))
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(ts.length)
  const meta = Buffer.concat([el(0x0002, 0x0000, 'UL', gl), ts])
  const preambolo = Buffer.alloc(132)
  preambolo.write('DICM', 128, 'latin1')
  return Buffer.concat([preambolo, meta, opz.deflated ? deflateRawSync(corpo) : corpo])
}

caso('documento: URL con ?documento=pdf si legge; ogni altro valore rende l\'URL non valido (403)', true, () => {
  const g = crea(nodePath.posix)
  g.apri(K_A, RADICE, 11)
  const base = url(K_A, FILE_PDF)
  assert.equal(g.decidi(`${base}?documento=pdf`, 11), 200)
  for (const q of ['?documento=x', '?documento=', '?documento', '?documento=PDF', '?documento=pdf&documento=pdf', '?documento=pdf&documento=x']) {
    assert.equal(g.decidi(base + q, 11), 403, `${q} deve essere rifiutato`)
  }
  assert.equal(g.decidi(`${base}?frame=3`, 11), 200, '?frame=N resta ammesso come prima')
  assert.equal(g.decidi(`${base}?altro=1`, 11), 200, 'chiavi sconosciute ignorate come prima')
})

caso('documento: parseDicomfsUrl porta documento solo con ?documento=pdf', false, () => {
  if (vecchia) return
  assert.deepEqual(parseDicomfsUrl(`${url(K_A, FILE_PDF)}?documento=pdf`), { chiave: K_A, filePath: FILE_PDF, documento: true })
  assert.deepEqual(parseDicomfsUrl(url(K_A, FILE_PDF)), { chiave: K_A, filePath: FILE_PDF })
  assert.equal(parseDicomfsUrl(`${url(K_A, FILE_PDF)}?documento=x`), null)
})

caso('documento: il segmento finale Referto.pdf (titolo del visualizzatore) si toglie solo con ?documento=pdf', false, () => {
  const g = crea(nodePath.posix)
  g.apri(K_A, RADICE, 11)
  const base = url(K_A, FILE_PDF)
  assert.equal(g.decidi(`${base}/Referto.pdf?documento=pdf`, 11), 200, 'con la query il segmento è il titolo e non entra nel percorso')
  // Senza la query il segmento resta nel percorso: è un file che non esiste dentro la radice, non il referto.
  const senza = parseDicomfsUrl(`${base}/Referto.pdf`)
  assert.equal(senza?.documento, undefined)
  assert.equal(senza?.filePath, `${FILE_PDF}/Referto.pdf`)
  if (!vecchia) {
    assert.deepEqual(parseDicomfsUrl(`${base}/Referto.pdf?documento=pdf`), { chiave: K_A, filePath: FILE_PDF, documento: true })
    assert.deepEqual(parseDicomfsUrl(`${base}/Report.pdf?documento=pdf`), { chiave: K_A, filePath: FILE_PDF, documento: true }) // in inglese
    assert.equal(parseDicomfsUrl(`${base}/Altro.pdf?documento=pdf`)?.filePath, `${FILE_PDF}/Altro.pdf`, 'solo quel segmento')
  }
})

caso('documento: PDF incapsulato → 200 con i soli byte del PDF e le intestazioni del referto', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF) })
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.equal(e.status, 200)
  assert.equal(e.corpo?.toString('latin1'), T_PDF.length % 2 ? `${T_PDF}\0` : T_PDF, 'il corpo è il documento, non il file DICOM')
  assert.ok(e.corpo?.toString('latin1').startsWith('%PDF-'))
  assert.equal(e.intestazioni.get('content-type'), 'application/pdf')
  assert.equal(e.intestazioni.get('content-disposition'), 'inline')
  assert.equal(e.intestazioni.get('cache-control'), 'no-store')
  assert.equal(e.intestazioni.get('x-content-type-options'), 'nosniff')
  assert.equal(d.handleAperti, 0)
})

caso('documento: PDF in un dataset Deflated → 200 con i byte del PDF (gli offset valgono sul dataset decompresso)', true, async () => {
  // Con un Deflated dicom-parser decomprime e riferisce gli offset a
  // `ds.byteArray`, non ai byte del file. Due forme dello stesso errore: un PDF comprimibile fa
  // finire il file prima dell'offset (415 «troncato» su un documento integro); uno incomprimibile
  // lascia i limiti in pari e la risposta 200 porta byte che non sono il PDF.
  const comprimibile = '%PDF-1.4\n' + 'riga di prova del referto\n'.repeat(120) + '%%EOF\n'
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { pdf: comprimibile, deflated: true }) })
  assert.ok((d.file.get(FILE_PDF)?.dati.length ?? 0) < 400, 'il file compresso è molto più corto del documento')
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.equal(e.status, 200)
  assert.equal(e.corpo?.toString('latin1'), comprimibile.length % 2 ? `${comprimibile}\0` : comprimibile)
  assert.equal(d.handleAperti, 0)
})

caso('documento: PDF incomprimibile in un dataset Deflated → 200 con i byte del PDF, non quelli del file compresso', true, async () => {
  let x = 12345
  const casuali = Buffer.alloc(600)
  for (let i = 0; i < casuali.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    casuali[i] = x >>> 24
  }
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), casuali, Buffer.from('\n%%EOF\n', 'latin1')])
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { pdf, deflated: true }) })
  assert.ok((d.file.get(FILE_PDF)?.dati.length ?? 0) <= 1000, 'sotto la soglia del test: file intero in memoria')
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.equal(e.status, 200)
  const atteso = pdf.length % 2 ? Buffer.concat([pdf, Buffer.from([0])]) : pdf
  assert.ok(e.corpo !== null && Buffer.compare(e.corpo, atteso) === 0, 'il corpo è il PDF')
})

// La finestra del referto è una e si riusa; un esito
// tardivo del referto A (stato HTTP o errore di caricamento) non deve poter chiudere B, aperto dopo.
// Il registro dei caricamenti è puro (senza `electron`): le finestre qui sono segnaposto. Con
// `--vecchia` girano contro l'imitazione del gestore di prima (nessuna generazione: ogni esito
// della finestra corrente vale), e i casi marcati "guardia" devono uscire rossi.
const URL_A = 'dicomfs://scan-1/%2Fcd%2FREFERTO%2FRF0001/Referto.pdf?documento=pdf'
const URL_B = 'dicomfs://scan-1/%2Fcd%2FREFERTO%2FRF0002/Referto.pdf?documento=pdf'

/** Il registro come lo usa `referto.ts`; con `--vecchia` accetta ogni esito della finestra corrente (il gestore di prima). */
function registroCaricamenti(): Pick<CaricamentoCorrente<object>, 'avvia' | 'annulla' | 'consente'> {
  if (!vecchia) return new CaricamentoCorrente<object>()
  let corrente: object | null = null
  return {
    avvia: (w) => {
      corrente = w
      return 1
    },
    annulla: () => {
      corrente = null
    },
    // Il gestore di prima: `fallita` agiva sulla finestra globale, di chiunque fosse l'evento.
    consente: () => corrente !== null
  }
}

caso('referto: l\'esito tardivo di A, arrivato quando B è già in corso nella stessa finestra, si scarta; quello di B vale', true, () => {
  const win = {}
  const r = registroCaricamenti()
  r.avvia(win, URL_A)
  r.avvia(win, URL_B)
  assert.equal(r.consente(win, URL_A), false, 'il 415 di A arriva dopo: non chiude B')
  assert.equal(r.consente(win, URL_B), true, 'l\'esito di B è atteso')
})

caso('referto: A chiuso e B aperto in una finestra nuova: l\'esito tardivo della finestra di A si scarta', true, () => {
  const finestraA = {}
  const finestraB = {}
  const r = registroCaricamenti()
  r.avvia(finestraA, URL_A)
  r.annulla() // «Chiudi»: destroy() di A
  r.avvia(finestraB, URL_B)
  assert.equal(r.consente(finestraA, URL_A), false, 'evento tardivo dell\'emittente distrutta')
  assert.equal(r.consente(finestraA), false, 'anche senza URL: non è la finestra corrente')
  assert.equal(r.consente(finestraB, URL_B), true)
})

caso('referto: dopo «Chiudi» nessun esito è atteso', false, () => {
  const win = {}
  const r = registroCaricamenti()
  r.avvia(win, URL_A)
  r.annulla()
  assert.equal(r.consente(win, URL_A), false)
})

caso('referto: gli URL non dicomfs (pagina d\'errore di Chromium) non identificano la richiesta e non si scartano', false, () => {
  const win = {}
  const r = registroCaricamenti()
  r.avvia(win, URL_B)
  assert.equal(r.consente(win, 'chrome-error://chromewebdata/'), true, 'un guasto vero di B senza URL leggibile va dichiarato')
  assert.equal(r.consente(win), true)
})

caso('referto: lo stesso URL riscritto da Chromium (maiuscole, esadecimale) è la stessa richiesta', false, () => {
  assert.equal(stessoUrl(URL_A, URL_A.replace('%2Fcd', '%2fcd')), true)
  assert.equal(stessoUrl(URL_A, URL_A.replace('dicomfs://scan-1', 'dicomfs://SCAN-1')), true)
  assert.equal(stessoUrl(URL_A, URL_B), false)
  if (!vecchia) {
    const r = new CaricamentoCorrente<object>()
    const win = {}
    r.avvia(win, URL_A)
    assert.equal(r.consente(win, URL_A.replace('%2Fcd', '%2fcd')), true)
    assert.equal(r.generazione, 1)
    r.avvia(win, URL_B)
    assert.equal(r.generazione, 2, 'ogni apertura ha una generazione nuova')
    r.annulla()
    assert.equal(r.generazione, null)
  }
})

caso('documento: PDF chiesto come immagine (senza query) → servito come file DICOM intero', false, async () => {
  const d = new DiscoFinto()
  const dati = dicomPdf(SOP_PDF)
  d.file.set(FILE_PDF, { dev: 11, dati })
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF)
  assert.equal(e.status, 200)
  assert.deepEqual(e.corpo, dati, "un Part10 legittimo: il loader fallirà da solo, ma il protocollo non cambia")
})

caso('documento: un\'immagine chiesta come documento → 415, nessun byte', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE, { dev: 11, dati: dicom(SOP_A, 16) })
  const e = await richiedi(d, FILE, aperturaA(), SOP_A, () => true, { documento: true })
  assert.equal(e.status, 415)
  assert.equal(e.corpo, null)
  assert.ok(e.fallite.some((f) => f.startsWith('415')))
})

caso('documento: MIME diverso da application/pdf (un CDA) → 415', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { mime: 'text/xml' }) })
  assert.equal((await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })).status, 415)
})

caso('documento: MIME assente → 415 (nessun PDF per ipotesi)', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { mime: null }) })
  assert.equal((await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })).status, 415)
})

caso('documento: documento troncato (il file finisce prima della lunghezza dichiarata) → 415, non servito a metà', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { troncaDocumento: true, mime: null }) })
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.equal(e.status, 415)
})

caso('documento: file oltre la soglia → 413, handle chiuso, nessuno streaming', true, async () => {
  const d = new DiscoFinto()
  // La soglia del test è 1000 byte: un PDF di 5 KB la supera come uno da 64 MB supererebbe quella vera.
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { pdf: '%PDF-1.4\n' + 'x'.repeat(5000) + '\n%%EOF\n' }) })
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.equal(e.status, 413)
  assert.equal(e.corpo, null)
  assert.equal(d.handleAperti, 0, 'l\'handle del file grande si chiude')
})

caso('documento: UID diverso da quello atteso → 409, come per un\'immagine', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_B) })
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.equal(e.status, 409)
  assert.equal(e.corpo, null)
})

caso('documento: volume diverso → 409, come per un\'immagine', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 99, dati: dicomPdf(SOP_PDF) })
  assert.equal((await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })).status, 409)
})

caso('documento: chiave revocata durante la lettura → 403, nessun byte del referto', true, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF) })
  let valida = true
  d.dopoLettura = () => {
    valida = false
  }
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => valida, { documento: true })
  assert.equal(e.status, 403)
  assert.equal(e.corpo, null)
})

caso('documento: file senza preambolo → 422 "non riconoscibile", non servito come dataset grezzo', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { part10: false }) })
  const e = await richiedi(d, FILE_PDF, aperturaA(), undefined, () => true, { documento: true })
  assert.equal(e.status, 422)
})

caso('documento: nessuna riga del registro porta il titolo del referto', false, async () => {
  const d = new DiscoFinto()
  d.file.set(FILE_PDF, { dev: 11, dati: dicomPdf(SOP_PDF, { mime: 'text/xml' }) })
  const e = await richiedi(d, FILE_PDF, aperturaA(), SOP_PDF, () => true, { documento: true })
  assert.ok(!e.fallite.join('\n').includes('Referto di prova'), 'il titolo non entra nel registro (G4)')
})

// ---------------------------------------------------------------------------------------------
// Appartenenza e chiusura di uno studio.
//
// Il registro e il gestore di `dicomfs-serve.ts` sono quelli veri. I gestori IPC di `index.ts`
// (`dicom:close-all`, `dicom:close-study`) non si possono istanziare fuori da Electron: la classe
// `Banco` ne replica **solo il cablaggio** e chiama le stesse funzioni di `shared/protocollo-chiusura.ts`
// e lo stesso `RegistroAperture.chiudiStudio` che chiamano loro, con i `bersagli` fissati
// all'ingresso e le guardie ripetute al commit. Anche `diagRegistro` replica ciò che `dicomfs.ts` scrive
// nel registro (`dicomfs.ts` importa `electron` e non si può caricare qui). Ciò che vive solo in
// quel cablaggio (bersagli fissati, `svuota` alla revoca) è quindi provato sulla replica: dove
// manca una regola del prodotto che lo renda rosso, la prova vale per la sola replica.
//
// Ogni caso dichiara quali manopole lo fanno cadere (`--rosso=<manopola>`, sul modello di
// `--vecchia`): con la manopola accesa devono cadere esattamente quelli dichiarati e tutti gli
// altri restare verdi. `senzaAppartenenza`, `senzaSopGlobale` e `senzaSopServiti` sono quelle
// della guardia, `senzaSessione`, `senzaApplicate`, `senzaGenerazione` e `senzaGuardieAlCommit`
// quelle del protocollo. Le regole senza manopola si vedono rosse con una modifica temporanea
// del prodotto, annullata subito.

const STUDIO_X = '1.2.826.0.1.3680043.9999.38.1'
const STUDIO_Y = '1.2.826.0.1.3680043.9999.38.2'
const SOP_X1 = '1.2.826.0.1.3680043.9999.38.11'
const SOP_X2 = '1.2.826.0.1.3680043.9999.38.12'
const SOP_Y1 = '1.2.826.0.1.3680043.9999.38.21'
const SOP_Y2 = '1.2.826.0.1.3680043.9999.38.22'
const SOP_NUOVO = '1.2.826.0.1.3680043.9999.38.99'
const R2 = '/Volumes/CD2'
const F_X1 = `${RADICE}/DICOM/X/S1/I1`
const F_X2 = `${RADICE}/DICOM/X/S1/I2`
const F_Y1 = `${RADICE}/DICOM/Y/S1/I1`
const F_NUOVO = `${RADICE}/DICOM/Z/S1/I9`
/** Un nome di file che nomina il paziente: non deve mai comparire in una riga di registro per uno studio chiuso. */
const SENTINELLA = 'ROSSI_MARIO_SENTINELLA'

/** Per ogni caso nuovo, le manopole che lo fanno cadere (vedi sopra). */
const rossoDi = new Map<string, readonly string[]>()
function casoS1(nome: string, rosso: readonly string[], fn: () => void | Promise<void>): void {
  rossoDi.set(nome, rosso)
  caso(nome, false, async () => {
    if (soloCodiceNuovo()) return // non c'era un codice precedente da imitare
    await fn()
  })
}

const rossoArg = process.argv.find((a) => a.startsWith('--rosso='))?.slice('--rosso='.length)
const manopoleP: ManopoleProtocollo = {}
if (rossoArg !== undefined) {
  if (rossoArg in manopoleGuardia) manopoleGuardia[rossoArg as keyof typeof manopoleGuardia] = true
  else if (['senzaSessione', 'senzaApplicate', 'senzaGenerazione', 'senzaGuardieAlCommit'].includes(rossoArg)) {
    manopoleP[rossoArg as keyof ManopoleProtocollo] = true
  } else throw new Error(`--rosso: manopola sconosciuta «${rossoArg}»`)
}

type Istanza = Parameters<RegistroAperture['registraIstanze']>[1] extends Iterable<infer T> ? T : never
const ist = (filePath: string, sop: string | undefined, studio: string | undefined, extra: Partial<Istanza> = {}): Istanza => ({
  filePath,
  sopInstanceUID: sop,
  studyInstanceUID: studio,
  patientId: 'P',
  ...extra
})

/** Un DICOM con SOP e studio dichiarati sul disco finto. */
function fileSu(d: DiscoFinto, p: string, sop: string | null, studio: string | undefined, lato = 16, dev = 11, part10 = true): void {
  d.file.set(p, { dev, dati: dicom(sop, lato, part10, { studio, paziente: 'P' }) })
}

/** Il main di prova: registro vero, stato del protocollo vero, e il cablaggio dei due gestori di chiusura. */
class Banco {
  readonly registro = new RegistroAperture(nodePath.posix, false)
  readonly stato = nuovoStatoMain()
  readonly disco = new DiscoFinto()
  radici = [RADICE, R2]
  avviiInCorso = 0
  scansioniInCorso = 0
  /** Quante volte il gestore ha chiuso la finestra del referto (solo dopo un commit riuscito). */
  refertiChiusi = 0
  sessione = 'sessione-1'

  constructor() {
    registraSessione(this.stato, this.sessione)
  }

  apri(chiave: string, istanze: Istanza[], opz: { root?: string; dev?: number } = {}): void {
    this.registro.registra(chiave, opz.root ?? RADICE, opz.dev ?? 11)
    // Come la scansione di un disco aperto alla sua radice: i percorsi del registro restano in chiaro.
    this.registro.fissaProfonditaDisco?.(chiave, 0)
    this.registro.registraIstanze(chiave, istanze)
  }

  /** Il renderer si ricarica: una sessione nuova, le aperture di prima restano. */
  ricarica(sessione: string): void {
    registraSessione(this.stato, sessione)
    this.sessione = sessione
  }

  /** `chiusuraAmmessa()` di `index.ts`: nessun avvio e nessuna scansione in corso. */
  ammessa(): boolean {
    return this.avviiInCorso === 0 && this.scansioniInCorso === 0
  }

  /**
   * L'ingresso di `dicom:close-study`: guardie, poi le aperture bersaglio fissate. Il `commit` è
   * la parte dopo il cancello (che in autorun sospende il gestore): guardie ripetute e negazioni.
   */
  apriChiusuraStudio(
    studio: string,
    percorsi: string[] = [],
    opz: { sessione?: string; generazione?: number } = {}
  ): { rifiuto: RifiutoChiusuraStudio } | { commit: () => EsitoChiusuraStudio } {
    const prot = { sessione: opz.sessione ?? this.sessione, generazione: opz.generazione ?? this.stato.generazione }
    const rifiuto = ammettiChiusuraStudio(this.stato, prot, this.ammessa(), manopoleP)
    if (rifiuto) return { rifiuto }
    const bersagli = manopoleP.senzaGenerazione ? null : this.registro.chiavi()
    return {
      commit: () => {
        const r2 = confermaChiusuraStudio(this.stato, prot, this.ammessa(), manopoleP)
        if (r2) return r2
        const esito = this.registro.chiudiStudio(studio, percorsi, bersagli ?? this.registro.chiavi())
        this.refertiChiusi++
        return { esito: 'chiuso', aperture: esito.aperture }
      }
    }
  }

  chiudiStudio(studio: string, percorsi: string[] = [], opz: { sessione?: string; generazione?: number } = {}): EsitoChiusuraStudio {
    const c = this.apriChiusuraStudio(studio, percorsi, opz)
    return 'rifiuto' in c ? c.rifiuto : c.commit()
  }

  /** `dicom:close-all`: la decisione del protocollo e, se revoca, lo svuotamento nello stesso blocco. */
  chiudiTutto(operazione: string, sessione: string = this.sessione): EsitoChiudi {
    const { revoca, risposta } = decidiChiudi(this.stato, { sessione, operazione }, manopoleP)
    if (revoca) this.registro.svuota()
    return risposta
  }

  /** Nessuna apertura ha mai negato niente. */
  nulladiNegato(): boolean {
    return this.registro.chiavi().every((k) => {
      const a = this.registro.get(k) as Apertura
      return a.chiusi.size === 0 && a.negatiPercorso.size === 0 && a.negatiSop.size === 0
    })
  }
}

/** X e Y nella stessa apertura, tutti sul disco finto. */
function scenarioXY(): Banco {
  const b = new Banco()
  b.apri(K_A, [ist(F_X1, SOP_X1, STUDIO_X), ist(F_X2, SOP_X2, STUDIO_X), ist(F_Y1, SOP_Y1, STUDIO_Y)])
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X)
  fileSu(b.disco, F_X2, SOP_X2, STUDIO_X)
  fileSu(b.disco, F_Y1, SOP_Y1, STUDIO_Y)
  return b
}

/** Ciò che `dicomfs.ts` scrive nel registro e conta, per una risposta (`righe` e `studioChiuso`). */
interface RegistroDiag {
  righe: string[]
  flussi: string[]
  studioChiuso: { primo: number; attesa: number; stream: number }
}

function diagRegistro(apertura: Apertura | undefined, filePath: string): { diag: DicomfsDiag; r: RegistroDiag } {
  const r: RegistroDiag = { righe: [], flussi: [], studioChiuso: { primo: 0, attesa: 0, stream: 0 } }
  const rel = (): string => percorsoPerRegistro(apertura, filePath, nodePath.posix)
  const diag: DicomfsDiag = {
    servita: () => undefined,
    ritentativo: () => undefined,
    uidDiscordanteServito: () => {
      r.righe.push(`DICOMFS UID discordante con l'indice, stesso studio: servito: ${rel()}`)
    },
    fallita: (status, codice, corpo) => {
      r.righe.push(`DICOMFS ${status} ${codice}: ${rel()}`)
      return new Response(corpo ?? codice, { status })
    },
    flussoInterrotto: (esito, bytes, codice, motivo) => {
      r.flussi.push(`${esito} ${bytes}`)
      if (motivo === MOTIVO_STUDIO_CHIUSO) {
        r.studioChiuso.stream++
        return
      }
      r.righe.push(`DICOMFS stream ${esito}${codice ? ` (${codice})` : ''} dopo ${bytes} byte: ${rel()}`)
    },
    rifiutoStudioChiuso: () => {
      r.studioChiuso.attesa++
      return new Response('forbidden', { status: 403 })
    }
  }
  return { diag, r }
}

const retryFinto: ServeContext['retry'] = async (op, isCancelled, onRetry) => {
  for (let tentativo = 0; ; tentativo++) {
    if (isCancelled()) throw new Error('annullata')
    try {
      return await op()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (tentativo >= 2 || code !== 'EIO') throw err
      onRetry()
    }
  }
}

interface Servita extends RegistroDiag {
  status: number
  res: Response
}

/**
 * La richiesta come la fa `protocol.handle('dicomfs')` più `serviDicomfs`: prima `consenti` (il
 * primo controllo, che per uno studio chiuso conta senza scrivere il percorso), poi il gestore vero
 * con un `ancoraValida` che richiama `consenti` **con il SOP letto**, come `dicomfs.ts`.
 */
async function servi(
  b: Banco,
  chiave: string,
  filePath: string,
  opz: { documento?: boolean; dopoControllo?: (ok: boolean) => void } = {}
): Promise<Servita> {
  const primo = b.registro.consenti(chiave, filePath, b.radici)
  const { diag, r } = diagRegistro(primo.esito === 'ok' ? primo.apertura : undefined, filePath)
  if (primo.esito === 'rifiuto') {
    if (primo.motivo === MOTIVO_STUDIO_CHIUSO) r.studioChiuso.primo++
    else r.righe.push(`DICOMFS ${primo.status} ${primo.motivo}`)
    return { status: 403, res: new Response('forbidden', { status: 403 }), ...r }
  }
  const ctx: ServeContext = {
    io: b.disco,
    documento: opz.documento,
    ancoraValida: (sopLetto, studioLetto) => {
      const e = b.registro.consenti(chiave, filePath, b.radici, sopLetto, studioLetto)
      opz.dopoControllo?.(e.esito === 'ok')
      return e.esito === 'ok' ? { esito: 'ok' } : { esito: 'rifiuto', motivo: e.motivo }
    },
    sogliaBuffer: 1000,
    pezzoStream: 64 * 1024,
    retry: retryFinto,
    diag
  }
  const res = await serveDicomFile(filePath, primo.apertura, preparaAttesa(b.registro, chiave, filePath), ctx)
  return { status: res.status, res, ...r }
}

/** Il codice HTTP di una richiesta, con il corpo consumato (gli handle si chiudono). */
async function codice(b: Banco, chiave: string, filePath: string, opz: { documento?: boolean } = {}): Promise<number> {
  const s = await servi(b, chiave, filePath, opz)
  await s.res.arrayBuffer().catch(() => undefined)
  return s.status
}

/** Un caso che aspetta un'attesa che non arriva cade con un messaggio, invece di lasciare il processo appeso. */
function attendi<T>(p: Promise<T>, perche: string, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout
  const scaduto = new Promise<never>((_, rifiuta) => {
    timer = setTimeout(() => rifiuta(new Error(`bloccato: ${perche}`)), ms)
  })
  return Promise.race([p, scaduto]).finally(() => clearTimeout(timer))
}

/** Un cancello sulle letture oltre `daPos`: il gestore resta sospeso dentro `fh.read` finché il test non rilascia. */
function sospendiLettura(d: DiscoFinto, daPos = 1024 * 1024): { dentro: Promise<void>; rilascia: () => void } {
  let entrata!: () => void
  let rilascio!: () => void
  const dentro = new Promise<void>((r) => (entrata = r))
  const via = new Promise<void>((r) => (rilascio = r))
  d.sospendiLettura = (pos) => {
    if (pos < daPos) return undefined
    d.sospendiLettura = undefined
    entrata()
    return via
  }
  return { dentro, rilascia: () => rilascio() }
}

/** Il disco di un lettore che risponde piano: `statDev` resta sospeso finché il test non lo rilascia. */
function sospendiStatDev(d: DiscoFinto, esito: 'stesso' | 'rigetta' | 'altro'): { dentro: Promise<void>; rilascia: () => void } {
  let entrata!: () => void
  let rilascio!: () => void
  const dentro = new Promise<void>((r) => (entrata = r))
  const via = new Promise<void>((r) => (rilascio = r))
  d.statDevHook = async () => {
    entrata()
    await via
    if (esito === 'rigetta') throw Object.assign(new Error('EIO'), { code: 'EIO' })
    return esito === 'stesso' ? 11 : 12
  }
  return { dentro, rilascia: () => rilascio() }
}

casoS1('S1 senza chiusure: un file mai censito dentro la radice → 200 (comportamento di oggi)', [], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_NUOVO, SOP_NUOVO, STUDIO_Y)
  assert.equal(await codice(b, K_A, F_NUOVO), 200)
  assert.equal((b.registro.get(K_A) as Apertura).chiusi.size, 0)
  assert.equal(await codice(b, K_A, F_X1), 200)
})

casoS1('S1 studio chiuso → 403 (anche al primo controllo, senza percorso nel registro); studio fratello sotto la stessa chiave → 200', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  assert.deepEqual(b.chiudiStudio(STUDIO_X), { esito: 'chiuso', aperture: 1 })
  const x1 = await servi(b, K_A, F_X1)
  assert.equal(x1.status, 403)
  assert.equal(x1.studioChiuso.primo, 1, 'il protocollo ha negato al primo controllo')
  assert.deepEqual(x1.righe, [], 'nessuna riga per uno studio chiuso')
  assert.equal(await codice(b, K_A, F_X2), 403)
  assert.equal(await codice(b, K_A, F_Y1), 200, 'lo studio fratello non è toccato')
})

casoS1('S1 due percorsi con lo stesso SOP, il secondo scartato dal renderer → 403 entrambi', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  const COPIA = `${RADICE}/DICOM/X/S1/I1-copia`
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X), ist(COPIA, SOP_X1, STUDIO_X)])
  fileSu(b.disco, COPIA, SOP_X1, STUDIO_X)
  // Il renderer ha tenuto il solo F_X1: la copia non gli è mai stata consegnata, ma il main l'ha censita.
  assert.equal(await codice(b, K_B, COPIA), 200, 'prima della chiusura la copia si serve')
  b.chiudiStudio(STUDIO_X, [F_X1])
  assert.equal(await codice(b, K_B, F_X1), 403)
  assert.equal(await codice(b, K_B, COPIA), 403)
})

casoS1('S1 copia con lo stesso SOP in un\'altra apertura, dichiarata sotto un altro studio → 403', ['senzaAppartenenza', 'senzaSopGlobale'], async () => {
  const b = scenarioXY()
  const COPIA = `${RADICE}/DICOM/COPIA/I1`
  const ALTRO = `${RADICE}/DICOM/COPIA/I2`
  b.apri(K_B, [ist(COPIA, SOP_X1, STUDIO_Y), ist(ALTRO, SOP_Y2, STUDIO_Y)])
  fileSu(b.disco, COPIA, SOP_X1, STUDIO_Y)
  fileSu(b.disco, ALTRO, SOP_Y2, STUDIO_Y)
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_B, COPIA), 403, 'il SOP di X è negato su tutte le aperture bersaglio')
  assert.equal(await codice(b, K_B, ALTRO), 200, 'un altro SOP dello studio Y resta servito')
})

casoS1('S1 file mai censito dopo una chiusura → 403', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_NUOVO, SOP_NUOVO, STUDIO_Y)
  assert.equal(await codice(b, K_A, F_NUOVO), 200)
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_A, F_NUOVO), 403, 'un file che nessuna scansione ha censito non passa più')
})

casoS1('S1 file di X senza SOP nel censimento → 403', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  const SENZASOP = `${RADICE}/DICOM/X/S1/I8`
  b.registro.registraIstanze(K_A, [ist(SENZASOP, undefined, STUDIO_X)])
  fileSu(b.disco, SENZASOP, null, STUDIO_X)
  assert.equal(await codice(b, K_A, SENZASOP), 200, 'prima della chiusura: solo il volume')
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_A, SENZASOP), 403)
})

casoS1('S1 studio senza StudyInstanceUID (chiave sintetica) → 403, e nessuna riga di registro la contiene', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  const SENZAUID = `${RADICE}/DICOM/${SENTINELLA}/I1`
  const rec = ist(SENZAUID, '1.2.826.0.1.3680043.9999.38.31', undefined, { studyDate: '20260101' })
  const chiave = studyKeyOf(rec).key
  assert.ok(chiave.startsWith('senza-uid|'), chiave)
  b.registro.registraIstanze(K_A, [rec])
  fileSu(b.disco, SENZAUID, '1.2.826.0.1.3680043.9999.38.31', undefined)
  assert.equal(await codice(b, K_A, SENZAUID), 200)
  const esito = b.registro.chiudiStudio(chiave, [], b.registro.chiavi())
  const s = await servi(b, K_A, SENZAUID)
  assert.equal(s.status, 403)
  assert.equal(await codice(b, K_A, F_Y1), 200)
  const tutto = JSON.stringify([esito, s.righe, s.flussi])
  assert.ok(!tutto.includes('senza-uid') && !tutto.includes(SENTINELLA), `nel registro: ${tutto}`)
  assert.deepEqual(Object.keys(esito).sort(), ['aperture', 'file', 'sop'], 'l\'esito per il registro porta solo conteggi')
})

casoS1('S1 il gestore di dicom:close-study non scrive nel registro lo studio né i percorsi (lettura di index.ts)', [], () => {
  // Il gestore non si può istanziare fuori da Electron: si legge il sorgente. È il solo punto in cui
  // la riga del registro della chiusura viene scritta.
  const sorgente = readFileSync(nodePath.resolve('src/main/index.ts'), 'utf8')
  const da = sorgente.indexOf('ipcMain.handle(IPC.closeStudy')
  const a = sorgente.indexOf('function descriviRifiuto', da)
  assert.ok(da >= 0 && a > da, 'gestore non trovato')
  const righe = sorgente.slice(da, a).split('\n').filter((l) => l.includes('diagLine('))
  assert.ok(righe.length >= 3, `${righe.length} chiamate di diagLine nel gestore`)
  for (const l of righe) assert.ok(!/\$\{\s*(studio|percorsi|p\.)/.test(l), `riga con studio o percorsi: ${l.trim()}`)
})

casoS1('S1 dicomfs.ts: i tre rifiuti per studio chiuso (primo controllo, attesa, stream) non scrivono nel registro (lettura del sorgente)', [], () => {
  // `dicomfs.ts` importa `electron`: non si può caricare. I tre punti dove, per uno studio chiuso,
  // non si scrive il percorso si leggono dal sorgente, e `diag` di `diagRegistro` replica ciò che quei punti fanno.
  const sorgente = readFileSync(nodePath.resolve('src/main/dicomfs.ts'), 'utf8')
  const corpo = (inizio: string, fine: string): string => {
    const i = sorgente.indexOf(inizio)
    const f = sorgente.indexOf(fine, i + inizio.length)
    assert.ok(i >= 0 && f > i, `punto non trovato: ${inizio}`)
    return sorgente.slice(i, f)
  }
  const punti = [
    corpo('export function rifiutoStudioChiusoAlPrimoControllo', '\n}\n'),
    corpo('rifiutoStudioChiuso: () => {', 'flussoInterrotto:'),
    corpo('if (motivo === MOTIVO_STUDIO_CHIUSO) {', 'return')
  ]
  for (const p of punti) assert.ok(!/diagLine|percorsoPerRegistro|rispostaFallita/.test(p), `scrive nel registro: ${p.split('\n')[0]}`)
})

casoS1('S1 serie dichiarata sotto due studi: il file che il renderer ha collocato in X → 403 (secondo strato)', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  const SERIE = `${RADICE}/DICOM/Y/S1/I7`
  b.registro.registraIstanze(K_A, [ist(SERIE, '1.2.826.0.1.3680043.9999.38.27', STUDIO_Y)]) // il censimento lo vede sotto Y
  fileSu(b.disco, SERIE, '1.2.826.0.1.3680043.9999.38.27', STUDIO_Y)
  assert.equal(await codice(b, K_A, SERIE), 200)
  b.chiudiStudio(STUDIO_X, [SERIE]) // ...il renderer lo aveva messo in X
  assert.equal(await codice(b, K_A, SERIE), 403)
  assert.equal(await codice(b, K_A, F_Y1), 200, 'gli altri file di Y restano')
})

casoS1('S1 DICOMDIR discordante: il SOP letto di X sotto un percorso con atteso diverso → 403', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  const D5 = `${RADICE}/DICOM/Y/S1/I5`
  // Il DICOMDIR dice D5 (solo indice), il file è dello studio Y ma porta il SOP di un'immagine di X.
  b.registro.registraIstanze(K_A, [ist(D5, 'DICOMDIR-D5', STUDIO_Y, { fromHeader: false })])
  fileSu(b.disco, D5, SOP_X1, STUDIO_Y)
  assert.equal(await codice(b, K_A, D5), 200, 'ramo tollerante: stesso studio e paziente dell\'indice')
  b.chiudiStudio(STUDIO_X)
  const a = b.registro.get(K_A) as Apertura
  const relD5 = nodePath.posix.relative(RADICE, D5)
  assert.equal(a.studioDi.get(relD5), STUDIO_Y)
  assert.ok(!a.negatiPercorso.has(relD5) && !a.negatiSop.has('DICOMDIR-D5'), 'percorso, studio e atteso lo ammetterebbero')
  assert.equal(await codice(b, K_A, D5), 403, 'lo nega il solo SOP letto')
})

casoS1('S1 stream: negazione con fh.read sospeso → nessun pezzo accodato dopo', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, LATO_GRANDE)
  const cancello = sospendiLettura(b.disco)
  const s = await servi(b, K_A, F_X1)
  assert.equal(s.status, 200)
  const lettore = (s.res.body as ReadableStream<Uint8Array>).getReader()
  const prefisso = await lettore.read()
  assert.equal(prefisso.value?.length, 1024 * 1024, 'il prefisso esce prima della chiusura')
  const pendente = lettore.read().then(
    (v) => ({ pezzo: v.value?.length ?? 0 }),
    (e: Error) => ({ errore: e.message })
  )
  await attendi(cancello.dentro, 'il gestore non è arrivato dentro fh.read') // il gestore è dentro `fh.read` del secondo pezzo
  b.chiudiStudio(STUDIO_X)
  cancello.rilascia()
  const esito = await pendente
  assert.deepEqual(esito, { errore: 'chiave revocata' }, 'nessun pezzo accodato dopo la chiusura')
  assert.deepEqual(s.flussi, [`revocato ${1024 * 1024}`])
  assert.equal(s.studioChiuso.stream, 1)
  assert.equal(b.disco.handleAperti, 0, 'handle chiuso')
})

casoS1('S1 stream con il solo SOP letto rilevante (percorso, studio e atteso di Y): negazione con fh.read sospeso → nessun pezzo dopo', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  const G = `${RADICE}/DICOM/Y/S1/I9`
  b.registro.registraIstanze(K_A, [ist(G, 'DICOMDIR-G', STUDIO_Y, { fromHeader: false })])
  fileSu(b.disco, G, SOP_X1, STUDIO_Y, LATO_GRANDE) // di Y per percorso, studio e atteso; il contenuto è un'immagine di X
  const cancello = sospendiLettura(b.disco)
  const s = await servi(b, K_A, G)
  assert.equal(s.status, 200, 'ramo tollerante, in streaming')
  const lettore = (s.res.body as ReadableStream<Uint8Array>).getReader()
  assert.equal((await lettore.read()).value?.length, 1024 * 1024)
  const pendente = lettore.read().then(
    (v) => ({ pezzo: v.value?.length ?? 0 }),
    (e: Error) => ({ errore: e.message })
  )
  await attendi(cancello.dentro, 'il gestore non è arrivato dentro fh.read')
  b.chiudiStudio(STUDIO_X)
  cancello.rilascia()
  assert.deepEqual(await pendente, { errore: 'chiave revocata' })
  assert.equal(s.studioChiuso.stream, 1)
})

casoS1('S1 negazione durante statDev (stesso volume, rigetta, altro volume) → 403, non 404 né 409', ['senzaAppartenenza'], async () => {
  for (const [esito, senza] of [['stesso', 404], ['rigetta', 404], ['altro', 409]] as const) {
    const controllo = scenarioXY()
    controllo.disco.file.delete(F_X1) // il file manca: si va a chiedere il volume della radice
    const c = sospendiStatDev(controllo.disco, esito)
    const pc = servi(controllo, K_A, F_X1)
    await attendi(c.dentro, 'il gestore non è arrivato dentro statDev')
    c.rilascia()
    assert.equal((await pc).status, senza, `senza chiusura (${esito})`)
    const b = scenarioXY()
    b.disco.file.delete(F_X1)
    const g = sospendiStatDev(b.disco, esito)
    const p = servi(b, K_A, F_X1)
    await attendi(g.dentro, 'il gestore non è arrivato dentro statDev') // il gestore è sospeso dentro `statDev`, dopo il primo ricontrollo
    b.chiudiStudio(STUDIO_X)
    g.rilascia()
    const s = await p
    assert.equal(s.status, 403, `statDev ${esito}: ${s.righe.join('; ')}`)
    assert.equal(s.studioChiuso.attesa, 1)
    assert.deepEqual(s.righe, [])
  }
})

casoS1('S1 409 di volume diverso: negazione durante fh.stat → 403', ['senzaAppartenenza'], async () => {
  const controllo = scenarioXY()
  fileSu(controllo.disco, F_X1, SOP_X1, STUDIO_X, 16, 99)
  assert.equal(await codice(controllo, K_A, F_X1), 409)
  const b = scenarioXY()
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, 16, 99) // un altro disco nel lettore
  b.disco.dopoStat = () => {
    b.disco.dopoStat = undefined
    b.chiudiStudio(STUDIO_X)
  }
  const s = await servi(b, K_A, F_X1)
  assert.equal(s.status, 403, s.righe.join('; '))
  assert.equal(s.studioChiuso.attesa, 1)
})

casoS1('S1 409 di SOP diverso (identità discordante) dopo la chiusura dell\'handle: negazione avvenuta → 403', ['senzaAppartenenza'], async () => {
  const controllo = scenarioXY()
  fileSu(controllo.disco, F_X1, 'ALTRO', STUDIO_X, LATO_GRANDE)
  assert.equal(await codice(controllo, K_A, F_X1), 409)
  const b = scenarioXY()
  fileSu(b.disco, F_X1, 'ALTRO', STUDIO_X, LATO_GRANDE)
  b.disco.inChiusura = () => void b.chiudiStudio(STUDIO_X) // mentre l'handle si chiude
  const s = await servi(b, K_A, F_X1)
  assert.equal(s.status, 403, s.righe.join('; '))
  assert.equal(s.studioChiuso.attesa, 1)
  assert.equal(b.disco.handleAperti, 0)
})

casoS1('S1 409 di primo contenuto di un altro studio, dopo la chiusura dell\'handle: negazione avvenuta → 403', ['senzaAppartenenza'], async () => {
  const prepara = (): Banco => {
    const b = new Banco()
    b.apri(K_A, [
      ist(F_X1, 'H1', STUDIO_X, { sopInstanceUIDDicomdir: 'X1-indice' }), // indice discordante: vale il primo contenuto
      ist(F_X2, 'D2', STUDIO_X, { fromHeader: false }),
      ist(F_Y1, SOP_Y1, STUDIO_Y)
    ])
    fileSu(b.disco, F_X2, 'H2', 'ALTRO-STUDIO', LATO_GRANDE)
    return b
  }
  assert.equal(await codice(prepara(), K_A, F_X2), 409)
  const b = prepara()
  b.disco.inChiusura = () => void b.chiudiStudio(STUDIO_X)
  const s = await servi(b, K_A, F_X2)
  assert.equal(s.status, 403, s.righe.join('; '))
  assert.equal(s.studioChiuso.attesa, 1)
})

casoS1('S1 413 dopo l\'attesa (chiusura dell\'handle): negazione avvenuta → 403', ['senzaAppartenenza'], async () => {
  const prepara = (): Banco => {
    const b = scenarioXY()
    const pdf = '%PDF-1.4\n' + 'x'.repeat(5000) + '\n%%EOF\n'
    b.disco.file.set(F_X1, { dev: 11, dati: dicomPdf(SOP_X1, { pdf, studio: STUDIO_X }) })
    return b
  }
  assert.equal(await codice(prepara(), K_A, F_X1, { documento: true }), 413)
  const b = prepara()
  b.disco.inChiusura = () => void b.chiudiStudio(STUDIO_X)
  const s = await servi(b, K_A, F_X1, { documento: true })
  assert.equal(s.status, 403, s.righe.join('; '))
  assert.equal(s.studioChiuso.attesa, 1)
})

casoS1('S1 422 (SOP non leggibile) dopo la chiusura dell\'handle: negazione avvenuta → 403', ['senzaAppartenenza'], async () => {
  const prepara = (): Banco => {
    const b = scenarioXY()
    fileSu(b.disco, F_X1, null, STUDIO_X, LATO_GRANDE)
    return b
  }
  assert.equal(await codice(prepara(), K_A, F_X1), 422)
  const b = prepara()
  b.disco.inChiusura = () => void b.chiudiStudio(STUDIO_X)
  const s = await servi(b, K_A, F_X1)
  assert.equal(s.status, 403, s.righe.join('; '))
})

casoS1('S1 422 di un referto senza preambolo, dopo la chiusura dell\'handle: negazione avvenuta → 403', ['senzaAppartenenza'], async () => {
  const prepara = (): Banco => {
    const b = scenarioXY()
    fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, LATO_GRANDE, 11, false)
    return b
  }
  assert.equal(await codice(prepara(), K_A, F_X1, { documento: true }), 422)
  const b = prepara()
  b.disco.inChiusura = () => void b.chiudiStudio(STUDIO_X)
  assert.equal((await servi(b, K_A, F_X1, { documento: true })).status, 403)
})

casoS1('S1 422 di un file non riconoscibile, dopo la lettura intera: negazione avvenuta → 403', ['senzaAppartenenza'], async () => {
  const prepara = (): Banco => {
    const b = scenarioXY()
    b.disco.file.set(F_X1, { dev: 11, dati: Buffer.alloc(3000, 0x41) })
    return b
  }
  assert.equal(await codice(prepara(), K_A, F_X1), 422)
  const b = prepara()
  b.disco.inChiusura = () => void b.chiudiStudio(STUDIO_X)
  assert.equal((await servi(b, K_A, F_X1)).status, 403)
})

casoS1('S1 415: negazione arrivata durante la lettura → 403 (nessun\'attesa fra il ricontrollo del SOP e il 415)', ['senzaAppartenenza'], async () => {
  const controllo = scenarioXY()
  assert.equal(await codice(controllo, K_A, F_X1, { documento: true }), 415)
  const b = scenarioXY()
  b.disco.dopoLettura = () => {
    b.disco.dopoLettura = undefined
    b.chiudiStudio(STUDIO_X)
  }
  assert.equal((await servi(b, K_A, F_X1, { documento: true })).status, 403)
})

casoS1('S1 diniego per solo SOP: seconda apertura, percorso distinto, censito sotto Y, con un SOP di X → 403', ['senzaAppartenenza', 'senzaSopGlobale'], async () => {
  const b = scenarioXY()
  const COPIA = `${RADICE}/DICOM/COPIA/I1`
  b.apri(K_B, [ist(COPIA, SOP_X1, STUDIO_Y)])
  fileSu(b.disco, COPIA, SOP_X1, STUDIO_Y)
  b.chiudiStudio(STUDIO_X)
  const a = b.registro.get(K_B) as Apertura
  // Studio e percorso lo ammetterebbero: solo il SOP lo nega.
  assert.ok(!a.chiusi.has(STUDIO_Y))
  assert.equal(a.negatiPercorso.size, 0)
  assert.ok(a.negatiSop.has(SOP_X1), 'il SOP di X è negato anche in un\'apertura che non ha file di X')
  const e = b.registro.consenti(K_B, COPIA, b.radici)
  assert.deepEqual(e, { esito: 'rifiuto', status: 403, motivo: MOTIVO_STUDIO_CHIUSO })
})

casoS1('S1 ramo tollerante: S2 entra in sopServiti senza passare da fissaPrimoContenuto; chiuso X, una copia con S2 in un\'altra apertura, sotto Y → 403', ['senzaAppartenenza', 'senzaSopGlobale', 'senzaSopServiti'], async () => {
  const S1 = '1.2.826.0.1.3680043.9999.38.41' // l'atteso dell'indice
  const S2 = '1.2.826.0.1.3680043.9999.38.42' // il contenuto che il file ha davvero
  const b = new Banco()
  b.apri(K_A, [ist(F_X1, S1, STUDIO_X, { fromHeader: false }), ist(F_Y1, SOP_Y1, STUDIO_Y)])
  fileSu(b.disco, F_X1, S2, STUDIO_X)
  fileSu(b.disco, F_Y1, SOP_Y1, STUDIO_Y)
  const s = await servi(b, K_A, F_X1)
  assert.equal(s.status, 200, 'UID discordante con l\'indice, stesso studio: servito')
  await s.res.arrayBuffer()
  const a = b.registro.get(K_A) as Apertura
  const rel = nodePath.posix.relative(RADICE, F_X1)
  assert.deepEqual([...(a.sopServiti.get(rel) ?? [])], [S2], 'S2 è fra i SOP serviti')
  assert.equal(a.primoContenuto.size, 0, 'senza passare da fissaPrimoContenuto')
  const COPIA = `${RADICE}/DICOM/COPIA/I1`
  b.apri(K_B, [ist(COPIA, S2, STUDIO_Y)])
  fileSu(b.disco, COPIA, S2, STUDIO_Y)
  assert.equal(await codice(b, K_B, COPIA), 200, 'prima della chiusura la copia si serve')
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_B, COPIA), 403)
  assert.equal(await codice(b, K_A, F_Y1), 200)
})

casoS1('S1 closeStudy con una generazione vecchia (un «Chiudi» in mezzo) → scaduto: nessuna negazione sulla chiave nuova, referto intatto', ['senzaGenerazione'], async () => {
  const b = scenarioXY()
  const generazioneAlGesto = b.stato.generazione
  assert.deepEqual(b.chiudiTutto('operazione-1'), { esito: 'revocato', operazione: 'operazione-1', generazione: 1 })
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X)]) // X riaperto dopo «Chiudi»
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X)
  assert.deepEqual(b.chiudiStudio(STUDIO_X, [], { generazione: generazioneAlGesto }), { esito: 'scaduto' })
  assert.ok(b.nulladiNegato())
  assert.equal(b.refertiChiusi, 0, 'la finestra del referto non si chiude')
  assert.equal(await codice(b, K_B, F_X1), 200)
})

casoS1('S1 closeStudy sospeso al cancello: un «Chiudi» passato nel frattempo → scaduto al commit, la chiave nuova intatta', ['senzaGenerazione'], async () => {
  const b = scenarioXY()
  const c = b.apriChiusuraStudio(STUDIO_X)
  assert.ok('commit' in c)
  b.chiudiTutto('operazione-1')
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X)])
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X)
  assert.deepEqual((c as { commit: () => EsitoChiusuraStudio }).commit(), { esito: 'scaduto' })
  assert.ok(b.nulladiNegato())
  assert.equal(b.refertiChiusi, 0)
  assert.equal(await codice(b, K_B, F_X1), 200)
})

casoS1('S1 closeStudy col numero corrente e un\'apertura più vecchia rimasta da un ricaricamento del renderer → chiuso, X negato anche lì', ['senzaAppartenenza'], async () => {
  const b = scenarioXY() // K_A: l'apertura di prima del ricaricamento
  b.ricarica('sessione-2')
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X)])
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X)
  assert.deepEqual(b.chiudiStudio(STUDIO_X), { esito: 'chiuso', aperture: 2 })
  assert.equal(b.refertiChiusi, 1)
  assert.equal(await codice(b, K_A, F_X1), 403, 'anche nell\'apertura più vecchia')
  assert.equal(await codice(b, K_A, F_X2), 403)
  assert.equal(await codice(b, K_B, F_X1), 403)
  assert.equal(await codice(b, K_A, F_Y1), 200)
})

casoS1('S1 closeStudy col numero corrente dopo la revoca di una radice → chiuso sulle aperture rimaste; la revoca non tocca lo stato del protocollo', ['senzaAppartenenza'], async () => {
  const b = new Banco()
  const X_R1 = `${RADICE}/DICOM/X/S1/I1`
  const X_R2 = `${R2}/DICOM/X/S1/I1`
  b.apri(K_A, [ist(X_R1, SOP_X1, STUDIO_X)], { root: RADICE })
  b.apri(K_B, [ist(X_R2, SOP_X1, STUDIO_X)], { root: R2 })
  fileSu(b.disco, X_R1, SOP_X1, STUDIO_X)
  fileSu(b.disco, X_R2, SOP_X1, STUDIO_X)
  b.chiudiTutto('operazione-1')
  // Chiavi nuove: dopo «Chiudi» una chiave non si riusa.
  b.apri(K_C, [ist(X_R1, SOP_X1, STUDIO_X)], { root: RADICE })
  b.apri(K_D, [ist(X_R2, SOP_X1, STUDIO_X)], { root: R2 })
  const prima = JSON.stringify({ ...b.stato, applicate: [...b.stato.applicate] })
  assert.equal(b.registro.revocaRadice(RADICE), 1, 'cade una sola apertura')
  assert.equal(JSON.stringify({ ...b.stato, applicate: [...b.stato.applicate] }), prima, 'sessione, generazione e operazioni non cambiano')
  assert.deepEqual(b.chiudiStudio(STUDIO_X), { esito: 'chiuso', aperture: 1 }, 'non è «scaduto»: la generazione è la stessa')
  assert.equal(await codice(b, K_D, X_R2), 403)
})

casoS1('S1 closeAll con un\'operazione nuova della sessione corrente → revoca, generazione avanzata, revocato', [], () => {
  const b = scenarioXY()
  assert.equal(b.stato.generazione, 0)
  assert.deepEqual(b.chiudiTutto('operazione-1'), { esito: 'revocato', operazione: 'operazione-1', generazione: 1 })
  assert.equal(b.registro.size, 0, 'le aperture sono tolte')
  assert.equal(b.stato.generazione, 1)
})

casoS1('S1 closeAll con un\'operazione già applicata (A rilasciato dopo che A e poi B hanno revocato) → nessuna revoca, già revocato con la generazione di A', ['senzaApplicate'], () => {
  const b = scenarioXY()
  assert.deepEqual(b.chiudiTutto('operazione-a'), { esito: 'revocato', operazione: 'operazione-a', generazione: 1 })
  assert.deepEqual(b.chiudiTutto('operazione-b'), { esito: 'revocato', operazione: 'operazione-b', generazione: 2 })
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X)]) // aperto dopo i due «Chiudi»
  assert.deepEqual(b.chiudiTutto('operazione-a'), { esito: 'già revocato', operazione: 'operazione-a', generazione: 1 })
  assert.equal(b.registro.size, 1, 'il tentativo vecchio non revoca la chiave nuova')
  assert.equal(b.stato.generazione, 2, 'e non avanza la generazione')
})

casoS1('S1 closeAll con la sessione sostituita da un ricaricamento → sostituita, nessuna revoca', ['senzaSessione'], () => {
  const b = scenarioXY()
  b.ricarica('sessione-2')
  assert.deepEqual(b.chiudiTutto('operazione-1', 'sessione-1'), { esito: 'sostituita' })
  assert.equal(b.registro.size, 1)
  assert.equal(b.stato.generazione, 0)
  assert.equal(b.stato.applicate.size, 0)
})

casoS1('S1 closeStudy con la sessione sostituita → sostituita, nessuna negazione', ['senzaSessione'], async () => {
  const b = scenarioXY()
  b.ricarica('sessione-2')
  assert.deepEqual(b.chiudiStudio(STUDIO_X, [], { sessione: 'sessione-1' }), { esito: 'sostituita' })
  assert.ok(b.nulladiNegato())
  assert.equal(b.refertiChiusi, 0)
  assert.equal(await codice(b, K_A, F_X1), 200)
})

casoS1('S1 closeStudy sospeso al cancello, sessione sostituita nel frattempo → sostituita al commit, nessuna negazione', ['senzaSessione', 'senzaGuardieAlCommit'], async () => {
  const b = scenarioXY()
  const c = b.apriChiusuraStudio(STUDIO_X)
  assert.ok('commit' in c)
  b.ricarica('sessione-2')
  assert.deepEqual((c as { commit: () => EsitoChiusuraStudio }).commit(), { esito: 'sostituita' })
  assert.ok(b.nulladiNegato())
  assert.equal(b.refertiChiusi, 0)
  assert.equal(await codice(b, K_A, F_X1), 200)
})

casoS1('S1 closeStudy sospeso al cancello con uno scanStart partito nel frattempo e fermo sullo stat → occupato al commit', ['senzaGuardieAlCommit'], async () => {
  const b = scenarioXY()
  const c = b.apriChiusuraStudio(STUDIO_X)
  assert.ok('commit' in c, 'all\'ingresso la chiusura era ammessa')
  b.avviiInCorso = 1 // uno scanStart è partito durante la sospensione e non ha ancora registrato la chiave
  assert.deepEqual((c as { commit: () => EsitoChiusuraStudio }).commit(), { esito: 'occupato' })
  assert.ok(b.nulladiNegato())
  assert.equal(b.refertiChiusi, 0)
  assert.equal(await codice(b, K_A, F_X1), 200)
})

casoS1('S1 closeStudy sospeso al cancello, apertura registrata nel frattempo nella stessa generazione → negazioni solo sulle aperture fissate', ['senzaAppartenenza', 'senzaGenerazione'], async () => {
  const b = scenarioXY()
  const c = b.apriChiusuraStudio(STUDIO_X) // bersagli fissati: K_A
  assert.ok('commit' in c)
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X)]) // possibile solo nel test: il renderer vieta gli ingressi
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X)
  assert.deepEqual((c as { commit: () => EsitoChiusuraStudio }).commit(), { esito: 'chiuso', aperture: 1 })
  assert.equal(await codice(b, K_A, F_X1), 403)
  assert.equal((b.registro.get(K_B) as Apertura).chiusi.size, 0, 'la nuova è intatta')
  assert.equal(await codice(b, K_B, F_X1), 200)
})

casoS1('S1 chiusuraAmmessa falsa (avvio in corso, scansione in corso) → occupato e nessuna mutazione', [], async () => {
  for (const motivo of ['avvio', 'scansione'] as const) {
    const b = scenarioXY()
    if (motivo === 'avvio') b.avviiInCorso = 1
    else b.scansioniInCorso = 1
    assert.deepEqual(b.chiudiStudio(STUDIO_X), { esito: 'occupato' }, motivo)
    assert.ok(b.nulladiNegato(), motivo)
    assert.equal(b.refertiChiusi, 0, motivo)
    assert.equal(await codice(b, K_A, F_X1), 200, motivo)
  }
})

casoS1('S1 apertura registrata dopo la chiusura sulla stessa radice → X servito di nuovo', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_A, F_X1), 403)
  b.apri(K_B, [ist(F_X1, SOP_X1, STUDIO_X)]) // una scansione avviata dopo la chiusura nasce pulita
  assert.equal(await codice(b, K_B, F_X1), 200)
  assert.equal((b.registro.get(K_B) as Apertura).chiusi.size, 0)
})

casoS1('S1 motivo strutturato: negazione durante l\'attesa e a stream aperto → nel registro solo i conteggi, il percorso assente', ['senzaAppartenenza'], async () => {
  const NOME = `${RADICE}/DICOM/${SENTINELLA}/I1`
  const prepara = (lato: number, dev = 11): Banco => {
    const b = scenarioXY()
    b.registro.registraIstanze(K_A, [ist(NOME, SOP_X1, STUDIO_X)])
    fileSu(b.disco, NOME, SOP_X1, STUDIO_X, lato, dev)
    return b
  }
  // Controllo positivo: una risposta non riuscita per un altro motivo il percorso lo scrive, e la sentinella si vede.
  const controllo = await servi(prepara(16, 99), K_A, NOME)
  assert.equal(controllo.status, 409)
  assert.ok(controllo.righe.join('\n').includes(SENTINELLA), 'la sentinella si vede in una riga di registro')
  // (a) dopo il primo `consenti`, durante l'attesa del disco.
  const a = prepara(16)
  a.disco.dopoStat = () => {
    a.disco.dopoStat = undefined
    a.chiudiStudio(STUDIO_X)
  }
  const sa = await servi(a, K_A, NOME)
  assert.equal(sa.status, 403)
  assert.deepEqual(sa.studioChiuso, { primo: 0, attesa: 1, stream: 0 })
  assert.deepEqual(sa.righe, [])
  // (b) a stream aperto, con la lettura sospesa.
  const b = prepara(LATO_GRANDE)
  const cancello = sospendiLettura(b.disco)
  const sb = await servi(b, K_A, NOME)
  const lettore = (sb.res.body as ReadableStream<Uint8Array>).getReader()
  await lettore.read()
  const pendente = lettore.read().catch(() => 'errore')
  await attendi(cancello.dentro, 'il gestore non è arrivato dentro fh.read')
  b.chiudiStudio(STUDIO_X)
  cancello.rilascia()
  assert.equal(await pendente, 'errore')
  assert.deepEqual(sb.studioChiuso, { primo: 0, attesa: 0, stream: 1 })
  assert.deepEqual(sb.righe, [], `nessuna riga: ${sb.righe.join('; ')}`)
  assert.ok(!JSON.stringify([sa, sb.flussi]).includes(SENTINELLA))
})

casoS1('S1 un rifiuto «studio chiuso» al primo controllo non scrive il percorso relativo nel registro', ['senzaAppartenenza'], async () => {
  const NOME = `${RADICE}/DICOM/${SENTINELLA}/I1`
  const b = scenarioXY()
  b.registro.registraIstanze(K_A, [ist(NOME, SOP_X1, STUDIO_X)])
  fileSu(b.disco, NOME, SOP_X1, STUDIO_X)
  b.chiudiStudio(STUDIO_X)
  const s = await servi(b, K_A, NOME)
  assert.equal(s.status, 403)
  assert.deepEqual(s.studioChiuso, { primo: 1, attesa: 0, stream: 0 })
  assert.ok(!s.righe.join('\n').includes(SENTINELLA), s.righe.join('\n'))
  // Il motivo strutturato è quello del registro, non un testo con il percorso.
  assert.deepEqual(b.registro.consenti(K_A, NOME, b.radici), { esito: 'rifiuto', status: 403, motivo: MOTIVO_STUDIO_CHIUSO })
})

// ---------------------------------------------------------------------------------------------
// Copie in un'altra apertura, chiusura durante lo stream, annullamenti, chiavi che non si riusano.

casoS1('R1 copia di un file di X mai servito, SOP effettivo ignoto alla chiusura, catalogata sotto Y in un\'altra apertura → 403 per lo studio letto', ['senzaAppartenenza', 'senzaStudioLetto'], async () => {
  const b = new Banco()
  // In X l'indice attende S1 ma il file contiene S2 (studio X): mai servito, la chiusura non conosce S2.
  const FX = `${RADICE}/DICOM/X/S1/I1`
  b.apri(K_A, [ist(FX, SOP_X1, STUDIO_X)], { root: RADICE })
  fileSu(b.disco, FX, SOP_X2, STUDIO_X)
  // La copia byte per byte in un'altra apertura, catalogata sotto Y con atteso S2.
  const COPIA = `${R2}/DICOM/Y/S1/I7`
  b.apri(K_B, [ist(COPIA, SOP_X2, STUDIO_Y)], { root: R2 })
  fileSu(b.disco, COPIA, SOP_X2, STUDIO_X)
  assert.deepEqual(b.chiudiStudio(STUDIO_X), { esito: 'chiuso', aperture: 2 })
  const a = b.registro.get(K_B) as Apertura
  assert.ok(!a.negatiSop.has(SOP_X2), 'precondizione: S2 non è fra le negazioni')
  assert.equal(await codice(b, K_B, COPIA), 403, 'l\'header dice X: negato')
})

casoS1('R1 conseguenza sul limite L5: un file catalogato sotto Y con nell\'header lo studio di X, servito prima, dopo la chiusura di X → 403', ['senzaAppartenenza', 'senzaStudioLetto'], async () => {
  const b = new Banco()
  const FX = `${RADICE}/DICOM/X/S1/I1`
  const FY = `${RADICE}/DICOM/Y/S1/I3`
  b.apri(K_A, [ist(FX, SOP_X1, STUDIO_X), ist(FY, SOP_Y2, STUDIO_Y)])
  fileSu(b.disco, FX, SOP_X1, STUDIO_X)
  // L'indice dice Y, l'header dice X; il SOP coincide con l'atteso, quindi il file si serve.
  fileSu(b.disco, FY, SOP_Y2, STUDIO_X)
  assert.equal(await codice(b, K_A, FY), 200, 'prima della chiusura è servito')
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_A, FY), 403, 'dopo la chiusura di X lo nega lo studio letto')
})

casoS1('R1 lo studio letto non nega un file di Y: copia con header di Y → 200', [], async () => {
  const b = new Banco()
  const FX = `${RADICE}/DICOM/X/S1/I1`
  b.apri(K_A, [ist(FX, SOP_X1, STUDIO_X)], { root: RADICE })
  fileSu(b.disco, FX, SOP_X1, STUDIO_X)
  const FY = `${R2}/DICOM/Y/S1/I1`
  b.apri(K_B, [ist(FY, SOP_Y1, STUDIO_Y)], { root: R2 })
  fileSu(b.disco, FY, SOP_Y1, STUDIO_Y)
  b.chiudiStudio(STUDIO_X)
  assert.equal(await codice(b, K_B, FY), 200)
})

/** Spia sugli `enqueue` del solo controller dello stream del gestore (riconosciuto dal prefisso da 1 MB). */
function spiaEnqueue(eventi: string[]): () => void {
  const C = (globalThis as unknown as { ReadableStreamDefaultController: { prototype: { enqueue: (ch: unknown) => void } } })
    .ReadableStreamDefaultController
  const vero = C.prototype.enqueue
  let nostro: unknown = null
  C.prototype.enqueue = function (this: unknown, ch: unknown) {
    const n = (ch as { length?: number }).length
    if (nostro === null && n === 1024 * 1024) nostro = this
    if (this === nostro) eventi.push('pezzo')
    return vero.call(this, ch)
  }
  return () => {
    C.prototype.enqueue = vero
  }
}

casoS1('R2 stream: una chiusura in coda come microtask subito dopo il ricontrollo positivo non trova un pezzo accodato dopo di sé', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, LATO_GRANDE)
  const eventi: string[] = []
  const ripristina = spiaEnqueue(eventi)
  let armato = false
  b.disco.dopoLettura = (pos) => {
    if (pos > 1024 * 1024) armato = true
  }
  try {
    const s = await servi(b, K_A, F_X1, {
      dopoControllo: (ok) => {
        if (!ok || !armato) return
        armato = false
        // Il ricontrollo dopo `fh.read` del secondo pezzo è appena stato positivo: la chiusura
        // arriva al primo microtask libero, come un commit sospeso a un cancello dell'autorun.
        queueMicrotask(() => {
          b.chiudiStudio(STUDIO_X)
          eventi.push('chiusura')
        })
      }
    })
    const lettore = (s.res.body as ReadableStream<Uint8Array>).getReader()
    for (;;) {
      const r = await lettore.read().catch(() => null)
      if (r === null || r.done) break
    }
    assert.ok(eventi.includes('chiusura'), 'la chiusura è avvenuta')
    const dopo = eventi.slice(eventi.indexOf('chiusura') + 1).filter((e) => e === 'pezzo').length
    assert.equal(dopo, 0, `pezzi accodati dopo la chiusura: ${dopo} (${eventi.join(' ')})`)
  } finally {
    ripristina()
    b.disco.dopoLettura = undefined
  }
})

casoS1('R2 stream: chiusura durante fh.close a fine file → lo stream finisce in errore, non riuscito', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, LATO_GRANDE)
  const s = await servi(b, K_A, F_X1)
  assert.equal(s.status, 200)
  // La prima chiusura dell'handle è quella di fine file: lì dentro arriva la chiusura di X.
  b.disco.inChiusura = () => {
    b.chiudiStudio(STUDIO_X)
  }
  const esito = await s.res.arrayBuffer().then(
    () => 'riuscito',
    (e: Error) => `errore: ${e.message}`
  )
  assert.notEqual(esito, 'riuscito', 'a negazione avvenuta lo stream non si dichiara riuscito')
  assert.equal(s.studioChiuso.stream, 1)
  assert.equal(s.righe.filter((r) => r.includes('DICOM/X')).length, 0, 'nessun percorso nel registro')
})

casoS1('R11 stream annullato dal consumatore dopo una negazione → contato senza percorso', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, LATO_GRANDE)
  const s = await servi(b, K_A, F_X1)
  const lettore = (s.res.body as ReadableStream<Uint8Array>).getReader()
  await lettore.read() // il prefisso
  b.chiudiStudio(STUDIO_X)
  await lettore.cancel()
  await new Promise((r) => setTimeout(r, 50)) // un pull già partito finisce
  assert.equal(s.righe.filter((r) => r.includes('DICOM/X')).length, 0, `nessun percorso nel registro: ${s.righe.join(' | ')}`)
  assert.equal(s.studioChiuso.stream, 1, `contato una volta sola, senza percorso (flussi ${s.flussi.join(', ')})`)
})

casoS1('R11 annullamento mentre l\'handle si chiude a fine file, a studio negato → contato una volta', ['senzaAppartenenza'], async () => {
  const b = scenarioXY()
  fileSu(b.disco, F_X1, SOP_X1, STUDIO_X, LATO_GRANDE)
  const s = await servi(b, K_A, F_X1)
  const lettore = (s.res.body as ReadableStream<Uint8Array>).getReader()
  b.disco.inChiusura = async () => {
    b.chiudiStudio(STUDIO_X)
    void lettore.cancel().catch(() => undefined)
    await new Promise((r) => setTimeout(r, 10))
  }
  for (;;) {
    const r = await lettore.read().catch(() => null)
    if (r === null || r.done) break
  }
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.studioChiuso.stream, 1, `contato una volta (flussi ${s.flussi.join(', ')})`)
  assert.equal(s.righe.filter((r) => r.includes('DICOM/X')).length, 0, 'nessun percorso')
})

casoS1('R12 percorsi di close-study: solo assoluti, deduplicati, con tetto sul numero e sui caratteri', [], () => {
  const pp = nodePath.posix
  assert.deepEqual(leggiPercorsiChiusura(['/a/b', '/a/b', '/a/c'], 10, pp), ['/a/b', '/a/c'], 'deduplicati')
  assert.equal(leggiPercorsiChiusura(['DICOM/X/I1'], 10, pp), null, 'un relativo si rifiuta')
  assert.equal(leggiPercorsiChiusura(['/a', ''], 10, pp), null, 'una stringa vuota si rifiuta')
  assert.equal(leggiPercorsiChiusura(['/a', 3], 10, pp), null, 'un non-stringa si rifiuta')
  assert.equal(leggiPercorsiChiusura(['/a', '/b', '/c'], 2, pp), null, 'oltre il numero massimo')
  const lungo = '/' + 'x'.repeat(4000)
  assert.equal(leggiPercorsiChiusura(Array.from({ length: 2200 }, (_, i) => `${lungo}${i}`), 1e6, pp), null, 'oltre il tetto dei caratteri')
  assert.deepEqual(leggiPercorsiChiusura(['C:\\CD\\DICOM\\I1'], 10, nodePath.win32), ['C:\\CD\\DICOM\\I1'], 'Windows assoluto')
  assert.equal(leggiPercorsiChiusura(['\\DICOM\\I1'], 10, nodePath.win32), null, 'Windows senza unità si rifiuta')
  assert.deepEqual(leggiPercorsiChiusura(['\\\\srv\\cd\\I1'], 10, nodePath.win32), ['\\\\srv\\cd\\I1'], 'percorso di rete')
  assert.equal(leggiPercorsiChiusura(['///DICOM/I1'], 10, nodePath.win32), null, 'tre barre: senza unità')
  assert.equal(leggiPercorsiChiusura(['\\\\\\DICOM\\I1'], 10, nodePath.win32), null, 'tre barre rovesce: senza unità')
})

casoS1('R3 una chiave di scansione non si riusa, nemmeno dopo «Chiudi» o la revoca della radice', ['chiaviRiusabili'], async () => {
  const b = scenarioXY()
  assert.equal(b.registro.registra(K_A, RADICE, 11), false, 'la chiave è già registrata')
  b.chiudiStudio(STUDIO_X)
  b.chiudiTutto('operazione-1')
  assert.equal(b.registro.registra(K_A, RADICE, 11), false, 'dopo «Chiudi» la chiave resta usata')
  b.registro.registraIstanze(K_A, [ist(F_X1, SOP_X1, STUDIO_X)])
  assert.equal(await codice(b, K_A, F_X1), 403, 'il vecchio URL non torna servito')
  b.apri(K_C, [ist(F_Y1, SOP_Y1, STUDIO_Y)])
  b.registro.revocaRadice(RADICE)
  assert.equal(b.registro.registra(K_C, RADICE, 11), false, 'dopo la revoca della radice la chiave resta usata')
})


// ---------------------------------------------------------------------------------------------
// Esecuzione
let falliti = 0
const modo = vecchia ? 'vecchia' : maiVincolante ? 'mai-vincolante' : rossoArg !== undefined ? 'rosso' : null
for (const { nome, guardia, rossoMaiVincolante, fn } of casi) {
  let rosso = false
  let messaggio = ''
  try {
    await fn()
  } catch (err) {
    rosso = true
    messaggio = (err as Error).message.split('\n')[0]
  }
  if (modo === null) {
    if (rosso) falliti++
    console.log(`${rosso ? 'FAIL' : 'ok  '} ${nome}${rosso ? `\n     ${messaggio}` : ''}`)
    continue
  }
  // Codice precedente: i casi di guardia di quel modo devono cadere, gli altri restare in piedi.
  const deveCadere = modo === 'vecchia' ? guardia : modo === 'rosso' ? (rossoDi.get(nome) ?? []).includes(rossoArg as string) : rossoMaiVincolante
  const atteso = deveCadere ? rosso : !rosso
  if (!atteso) falliti++
  const etichetta = deveCadere ? (rosso ? 'ROSSO' : 'VERDE?') : rosso ? 'ROSSO?' : 'verde'
  console.log(`${etichetta.padEnd(6)} ${nome}${rosso ? `\n       ${messaggio}` : ''}`)
}

if (modo !== null) {
  const nGuardia = casi.filter((c) =>
    modo === 'vecchia' ? c.guardia : modo === 'rosso' ? (rossoDi.get(c.nome) ?? []).includes(rossoArg as string) : c.rossoMaiVincolante
  ).length
  const nome = modo === 'vecchia' ? 'codice precedente' : modo === 'rosso' ? `manopola ${rossoArg} accesa` : 'UID del solo DICOMDIR mai vincolante'
  console.log(
    falliti === 0
      ? `\n${nome}: ${nGuardia} casi di guardia ROSSI come atteso, ${casi.length - nGuardia} verdi`
      : `\n${nome}: ${falliti} casi non si comportano come atteso`
  )
} else {
  console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
}
process.exit(falliti === 0 ? 0 : 1)
