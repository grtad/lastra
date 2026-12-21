// Parte pura della lettura dell'esportazione: `leggiIntervallo` e `sopCoerente`. Nessun Electron, nessun filesystem vero.
import assert from 'node:assert/strict'
import type { FileHandle } from 'node:fs/promises'
import nodePath from 'node:path'
import { leggiIntervallo, readFrom } from '../src/main/read-prefix'
import { MOTIVO_CONTENUTO_CAMBIATO, sopCoerente } from '../src/main/esporta-lettura'
import { RegistroAperture } from '../src/main/dicomfs-guard'
import { lunghezzaIndefinita, sequenzaIncapsulataCompleta, valoreDefinitoCompleto } from '../src/main/pixel-data'
import { itemIncapsulato } from './banco-esporta'
import { identitaDi, preparaAttesa, serveDicomFile, type Handle, type ServeContext } from '../src/main/dicomfs-serve'

type Caso = [nome: string, fn: () => void | Promise<void>]
const casi: Caso[] = []
function caso(nome: string, fn: () => void | Promise<void>): void {
  casi.push([nome, fn])
}

// ---------------------------------------------------------------------------------------------
// leggiIntervallo

/** Un handle finto: `massimoPerLettura` simula le letture corte dei supporti ottici. */
function handleFinto(dati: Buffer, massimoPerLettura = Infinity): Pick<FileHandle, 'read'> & { letture: Array<[number, number, number]> } {
  const letture: Array<[number, number, number]> = []
  return {
    letture,
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      const n = Math.min(length, massimoPerLettura, Math.max(0, dati.length - position))
      if (n > 0) dati.copy(buffer, offset, position, position + n)
      letture.push([offset, length, position])
      return { bytesRead: n, buffer }
    }
  } as never
}

const DATI = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7 + 3) & 0xff))

caso('leggiIntervallo: posizione 1024, buffer da 64 byte: sono i byte 1024..1087 del file', async () => {
  const fh = handleFinto(DATI)
  const letto = await leggiIntervallo(fh as unknown as FileHandle, 1024, 64)
  assert.equal(letto.length, 64)
  assert.ok(letto.equals(DATI.subarray(1024, 1088)))
})

caso('leggiIntervallo: la posizione nel file e quella nel buffer sono distinte (lettura da 1024 a offset 0)', async () => {
  const fh = handleFinto(DATI)
  await leggiIntervallo(fh as unknown as FileHandle, 1024, 64)
  assert.deepEqual(fh.letture, [[0, 64, 1024]], 'offset nel buffer 0, posizione nel file 1024')
})

caso('leggiIntervallo: letture corte simulate (10 byte per volta) si completano', async () => {
  const fh = handleFinto(DATI, 10)
  const letto = await leggiIntervallo(fh as unknown as FileHandle, 1024, 64)
  assert.equal(letto.length, 64)
  assert.ok(letto.equals(DATI.subarray(1024, 1088)))
  assert.deepEqual(
    fh.letture.map(([o, , p]) => [o, p]),
    [[0, 1024], [10, 1034], [20, 1044], [30, 1054], [40, 1064], [50, 1074], [60, 1084]]
  )
})

caso('leggiIntervallo: il file finisce prima di pos + n: il buffer è più corto, senza zeri in coda', async () => {
  const fh = handleFinto(DATI.subarray(0, 1040), 10)
  const letto = await leggiIntervallo(fh as unknown as FileHandle, 1024, 64)
  assert.equal(letto.length, 16)
  assert.ok(letto.equals(DATI.subarray(1024, 1040)))
})

caso('leggiIntervallo: pos oltre la fine: buffer vuoto; n zero: buffer vuoto', async () => {
  const fh = handleFinto(DATI)
  assert.equal((await leggiIntervallo(fh as unknown as FileHandle, 5000, 64)).length, 0)
  assert.equal((await leggiIntervallo(fh as unknown as FileHandle, 1024, 0)).length, 0)
})

caso('leggiIntervallo: beforeRead può interrompere, onBytes riceve i byte di ogni lettura riuscita', async () => {
  const fh = handleFinto(DATI, 10)
  let prima = 0
  const visti: number[] = []
  await assert.rejects(
    leggiIntervallo(
      fh as unknown as FileHandle,
      1024,
      64,
      () => {
        if (++prima === 3) throw new Error('annullata')
      },
      (n) => visti.push(n)
    ),
    /annullata/
  )
  assert.deepEqual(visti, [10, 10], 'i byte già letti prima dell\'interruzione sono dichiarati')
})

caso('leggiIntervallo: readFrom, con lo stesso scopo, sbaglia (motivo della funzione nuova)', async () => {
  // Con `from = 1024` e un buffer da 64 byte il ciclo di readFrom non legge niente (offset >= length).
  const fh = handleFinto(DATI)
  const buf = Buffer.alloc(64)
  const r = await readFrom(fh as unknown as FileHandle, buf, 1024)
  assert.equal(r.length, 64)
  assert.ok(!r.equals(DATI.subarray(1024, 1088)), 'readFrom restituisce il buffer com\'era')
})


// ---------------------------------------------------------------------------------------------
// Il Pixel Data è tutto nel file (pixel-data.ts)

/** Una sequenza di frammenti: tabella degli offset vuota, due frammenti, delimitatore; comincia a `inizio`. */
function sequenza(inizio: number, frammenti = [10, 6]): Buffer {
  return Buffer.concat([Buffer.alloc(inizio, 9), itemIncapsulato(Buffer.alloc(0)), ...frammenti.map((n) => itemIncapsulato(Buffer.alloc(n, 3))), itemIncapsulato('fine')])
}
const leggiDa = (b: Buffer) => async (pos: number, n: number): Promise<Buffer> => b.subarray(pos, pos + n)
const incapsulato = (dataOffset: number) => ({ dataOffset, length: 0xffffffff, hadUndefinedLength: true })

caso('pixel-data: lunghezza definita, il valore sta o non sta nei byte presenti (al byte)', () => {
  assert.equal(valoreDefinitoCompleto({ dataOffset: 100, length: 512 }, 612), true)
  assert.equal(valoreDefinitoCompleto({ dataOffset: 100, length: 512 }, 611), false)
  assert.equal(valoreDefinitoCompleto({ dataOffset: 100, length: 0 }, 100), true)
})

caso('pixel-data: lunghezza indefinita riconosciuta dal flag o da 0xFFFFFFFF', () => {
  assert.equal(lunghezzaIndefinita({ dataOffset: 0, length: 0xffffffff }), true)
  assert.equal(lunghezzaIndefinita({ dataOffset: 0, length: 4, hadUndefinedLength: true }), true)
  assert.equal(lunghezzaIndefinita({ dataOffset: 0, length: 4 }), false)
})

caso('pixel-data: sequenza incapsulata integra: completa; ogni taglio prima del delimitatore: no; con byte in più dopo: sì', async () => {
  const b = sequenza(20)
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(20), b.length, leggiDa(b)), true)
  for (let taglio = 1; taglio <= b.length - 20; taglio++) {
    const t = b.subarray(0, b.length - taglio)
    assert.equal(await sequenzaIncapsulataCompleta(incapsulato(20), t.length, leggiDa(t)), false, `tagliati ${taglio} byte`)
  }
  const dopo = Buffer.concat([b, Buffer.alloc(50, 1)])
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(20), dopo.length, leggiDa(dopo)), true)
})

caso('pixel-data: legge solo le intestazioni a 8 byte (mai il valore dei frammenti)', async () => {
  const b = sequenza(0, [1000, 2000])
  const richieste: Array<[number, number]> = []
  const ok = await sequenzaIncapsulataCompleta(incapsulato(0), b.length, async (pos, n) => {
    richieste.push([pos, n])
    return b.subarray(pos, pos + n)
  })
  assert.equal(ok, true)
  assert.ok(richieste.every(([, n]) => n === 8), JSON.stringify(richieste))
  assert.equal(richieste.length, 4, 'tabella, due frammenti, delimitatore')
})

caso('pixel-data: tag diverso da item e delimitatore, item a lunghezza indefinita, lettura corta: non integra', async () => {
  const b = sequenza(0)
  const altro = Buffer.from(b)
  altro.writeUInt16LE(0x7fe0, 0) // gruppo sbagliato
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), altro.length, leggiDa(altro)), false)
  const elementoSbagliato = Buffer.from(b)
  elementoSbagliato.writeUInt16LE(0xe0aa, 2)
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), elementoSbagliato.length, leggiDa(elementoSbagliato)), false)
  const indefinito = Buffer.from(b)
  indefinito.writeUInt32LE(0xffffffff, 4)
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), indefinito.length, leggiDa(indefinito)), false)
  // il file dice di avere più byte di quanti la lettura ne dà: lettura corta
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), b.length + 100, leggiDa(b.subarray(0, 12))), false)
})

caso('pixel-data (secondo giro, punto 2): dopo la tabella degli offset serve almeno un frammento, e il delimitatore ha lunghezza 0', async () => {
  const soloTabella = sequenza(0, [])
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), soloTabella.length, leggiDa(soloTabella)), false, 'la sola tabella, poi il delimitatore')
  const soloDelimitatore = itemIncapsulato('fine')
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), soloDelimitatore.length, leggiDa(soloDelimitatore)), false, 'né tabella né frammenti')
  const unFrammento = sequenza(0, [10])
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), unFrammento.length, leggiDa(unFrammento)), true, 'la tabella e un frammento bastano')
  const lungo = Buffer.from(sequenza(0, [10, 6]))
  lungo.writeUInt32LE(128, lungo.length - 4) // il delimitatore dichiara 128 byte
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), lungo.length, leggiDa(lungo)), false, 'delimitatore con lunghezza diversa da 0')
  const conTabella = Buffer.concat([itemIncapsulato(Buffer.alloc(8, 5)), itemIncapsulato(Buffer.alloc(10, 3)), itemIncapsulato('fine')])
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), conTabella.length, leggiDa(conTabella)), true, 'tabella piena e frammento')
})

caso('pixel-data: la tabella degli offset ha lunghezza multipla di 4 e nessun byte di riempimento dopo di lei', async () => {
  const tabellaDispari = Buffer.concat([itemIncapsulato(Buffer.alloc(1, 5)), Buffer.alloc(1, 0), itemIncapsulato(Buffer.alloc(10, 3)), itemIncapsulato('fine')])
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), tabellaDispari.length, leggiDa(tabellaDispari)), false, 'tabella da 1 byte e un byte in più')
  const tabellaDa6 = Buffer.concat([itemIncapsulato(Buffer.alloc(6, 5)), itemIncapsulato(Buffer.alloc(10, 3)), itemIncapsulato('fine')])
  assert.equal(await sequenzaIncapsulataCompleta(incapsulato(0), tabellaDa6.length, leggiDa(tabellaDa6)), false, 'tabella da 6 byte')
})

caso('pixel-data (secondo giro, punto 6): un solo byte di riempimento fuori dalla lunghezza di un frammento dispari si accetta, nient\'altro', async () => {
  const dispari = (pad: Buffer, resto: Buffer[] = [itemIncapsulato('fine')]): Buffer =>
    Buffer.concat([itemIncapsulato(Buffer.alloc(0)), itemIncapsulato(Buffer.alloc(11, 3)), pad, ...resto])
  const ok = async (b: Buffer): Promise<boolean> => sequenzaIncapsulataCompleta(incapsulato(0), b.length, leggiDa(b))
  assert.equal(await ok(dispari(Buffer.alloc(0))), true, 'frammento dispari senza byte in più (la lunghezza dispari non è un errore)')
  assert.equal(await ok(dispari(Buffer.alloc(1))), true, 'un byte di riempimento prima del delimitatore')
  assert.equal(await ok(dispari(Buffer.alloc(1), [itemIncapsulato(Buffer.alloc(4, 1)), itemIncapsulato('fine')])), true, 'un byte di riempimento prima del frammento seguente')
  assert.equal(await ok(dispari(Buffer.alloc(2))), false, 'due byte non sono tollerati')
  assert.equal(await ok(dispari(Buffer.alloc(3))), false, 'tre byte nemmeno')
  const pari = Buffer.concat([itemIncapsulato(Buffer.alloc(0)), itemIncapsulato(Buffer.alloc(10, 3)), Buffer.alloc(1), itemIncapsulato('fine')])
  assert.equal(await ok(pari), false, 'un frammento pari con un byte in più non è tollerato')
  const finePrima = Buffer.concat([itemIncapsulato(Buffer.alloc(0)), itemIncapsulato(Buffer.alloc(11, 3)), Buffer.alloc(1)])
  assert.equal(await ok(finePrima), false, 'il file finisce dopo il byte di riempimento: senza delimitatore')
})

// ---------------------------------------------------------------------------------------------
// sopCoerente contro la regola del gestore di dicomfs://
//
// Ogni riga della matrice di `sopCoerente` gira due volte sullo stesso scenario: `serveDicomFile` (il
// gestore vero, su un file finto) e `sopCoerente` con `registro.attesa()` vero e `identitaDi` dei
// byte letti. Dove il gestore serve (200), la guardia del lettore passa; dove dà 409, interrompe;
// dove dà 422 (SOP illeggibile con atteso), il file è non rappresentabile.

const W = nodePath.win32
const CHIAVE = 'scan-0001'
const FILE = 'D:\\DICOM\\X\\S1\\I1'
const STUDIO_X = '1.2.826.0.1.3680043.9999.40.1'
const STUDIO_Y = '1.2.826.0.1.3680043.9999.40.2'
const SOP_A = '1.2.826.0.1.3680043.9999.40.11'
const SOP_B = '1.2.826.0.1.3680043.9999.40.12'
const SOP_C = '1.2.826.0.1.3680043.9999.40.13'

function elemento(g: number, e: number, vr: string, valore: string): Buffer {
  const v = Buffer.from(valore.length % 2 === 0 ? valore : valore + (vr === 'UI' ? '\0' : ' '), 'latin1')
  const h = Buffer.alloc(8)
  h.writeUInt16LE(g, 0)
  h.writeUInt16LE(e, 2)
  h.write(vr, 4, 2, 'ascii')
  h.writeUInt16LE(v.length, 6)
  return Buffer.concat([h, v])
}

/** Un Part10 Explicit VR Little Endian minimo con SOP, PatientID e StudyInstanceUID. */
function part10(o: { sop?: string; studio?: string; paziente?: string }): Buffer {
  const ts = elemento(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1')
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(ts.length, 0)
  const meta = Buffer.concat([elemento(0x0002, 0x0000, 'UL', gl.toString('latin1')).subarray(0, 8), gl, ts])
  const parti: Buffer[] = []
  if (o.sop !== undefined) parti.push(elemento(0x0008, 0x0018, 'UI', o.sop))
  if (o.paziente !== undefined) parti.push(elemento(0x0010, 0x0020, 'LO', o.paziente))
  if (o.studio !== undefined) parti.push(elemento(0x0020, 0x000d, 'UI', o.studio))
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), meta, ...parti])
}

function contestoFinto(dati: Buffer): ServeContext {
  const handle = (): Handle =>
    ({
      async stat() {
        return { dev: 11, size: dati.length }
      },
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        const n = Math.min(length, Math.max(0, dati.length - position))
        if (n > 0) dati.copy(buffer, offset, position, position + n)
        return { bytesRead: n, buffer }
      },
      async close() {}
    }) as unknown as Handle
  return {
    io: { open: async () => handle(), statDev: async () => 11 },
    diag: {
      servita() {},
      ritentativo() {},
      uidDiscordanteServito() {},
      fallita: (status: number) => new Response(null, { status }),
      flussoInterrotto() {},
      rifiutoStudioChiuso: () => new Response(null, { status: 403 })
    },
    ancoraValida: () => ({ esito: 'ok' }),
    retry: (op) => op()
  }
}

interface Scenario {
  /** I record che la scansione consegna al registro (un solo file, `FILE`). */
  record?: { sop?: string; studio?: string; paziente?: string; fromHeader?: boolean; sopDicomdir?: string }
  /** Altri record della stessa scansione (per far diventare l'indice «discordante»). */
  altri?: Array<{ file: string; sop: string; sopDicomdir: string; studio?: string }>
  /** Il primo contenuto già fissato per `FILE` (fonte `primo`). */
  primoFissato?: string
  /** Che cosa c'è davvero nel file. */
  file: { sop?: string; studio?: string; paziente?: string }
}

async function confronta(sc: Scenario): Promise<{ http: number; guardia: ReturnType<typeof sopCoerente>; attesa: ReturnType<RegistroAperture['attesa']> }> {
  const reg = new RegistroAperture(W, true)
  reg.registra(CHIAVE, 'D:\\', 11)
  const ist: Array<Parameters<RegistroAperture['registraIstanze']>[1] extends Iterable<infer T> ? T : never> = []
  if (sc.record) {
    ist.push({
      filePath: FILE,
      sopInstanceUID: sc.record.sop,
      studyInstanceUID: sc.record.studio,
      patientId: sc.record.paziente,
      fromHeader: sc.record.fromHeader,
      sopInstanceUIDDicomdir: sc.record.sopDicomdir
    })
  }
  for (const a of sc.altri ?? []) {
    ist.push({ filePath: a.file, sopInstanceUID: a.sop, sopInstanceUIDDicomdir: a.sopDicomdir, studyInstanceUID: a.studio, fromHeader: true })
  }
  reg.registraIstanze(CHIAVE, ist)
  if (sc.primoFissato !== undefined) reg.fissaPrimoContenuto(CHIAVE, FILE, sc.primoFissato)
  const dati = part10(sc.file)
  const apertura = reg.get(CHIAVE)!
  const attesaPrima = reg.attesa(CHIAVE, FILE)
  const guardia = sopCoerente(attesaPrima, identitaDi(dati, true))
  // Il gestore gira DOPO la guardia: la guardia non deve aver cambiato il registro.
  assert.deepEqual(reg.attesa(CHIAVE, FILE), attesaPrima, 'sopCoerente non fissa il primo contenuto')
  const r = await serveDicomFile(FILE, apertura, preparaAttesa(reg, CHIAVE, FILE), contestoFinto(dati))
  return { http: r.status, guardia, attesa: attesaPrima }
}

const PASSA = { esito: 'passa' }
const INTERRUZIONE = { esito: 'interruzione', motivo: MOTIVO_CONTENUTO_CAMBIATO }
const NON_RAPPRESENTABILE = { esito: 'non-rappresentabile' }

interface Riga {
  nome: string
  sc: Scenario
  http: 200 | 409 | 422
  atteso: object
}

const DISCORDANTE = [{ file: 'D:\\DICOM\\X\\S1\\I9', sop: SOP_C, sopDicomdir: SOP_C + '.9', studio: STUDIO_X }]

const righe: Riga[] = [
  // riga 1: uid presente, fonte header o primo
  { nome: 'riga 1, header: letto uguale', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1' }, file: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1' } }, http: 200, atteso: PASSA },
  { nome: 'riga 1, header: letto diverso, stesso studio e paziente → contenuto cambiato (il caso riprodotto l\'11 dic)', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1' }, file: { sop: SOP_B, studio: STUDIO_X, paziente: 'P1' } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 1, header: letto diverso, altro studio → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1' }, file: { sop: SOP_B, studio: STUDIO_Y, paziente: 'P1' } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 1, primo contenuto fissato (indice discordante): letto uguale', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, primoFissato: SOP_B, file: { sop: SOP_B, studio: STUDIO_X, paziente: 'P1' } }, http: 200, atteso: PASSA },
  { nome: 'riga 1, primo contenuto fissato: letto diverso, stesso studio → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, primoFissato: SOP_B, file: { sop: SOP_C, studio: STUDIO_X, paziente: 'P1' } }, http: 409, atteso: INTERRUZIONE },
  // riga 2: uid del solo DICOMDIR, indice mai smentito
  { nome: 'riga 2, solo DICOMDIR: letto uguale', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false }, file: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1' } }, http: 200, atteso: PASSA },
  { nome: 'riga 2, solo DICOMDIR: letto diverso, stesso studio e paziente → passa (sbaglia l\'indice)', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false }, file: { sop: SOP_B, studio: STUDIO_X, paziente: 'P1' } }, http: 200, atteso: PASSA },
  { nome: 'riga 2, solo DICOMDIR: letto diverso, stesso studio, file senza PatientID → passa', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false }, file: { sop: SOP_B, studio: STUDIO_X } }, http: 200, atteso: PASSA },
  { nome: 'riga 2, solo DICOMDIR: letto diverso, altro studio → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false }, file: { sop: SOP_B, studio: STUDIO_Y, paziente: 'P1' } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 2, solo DICOMDIR: letto diverso, stesso studio, altro PatientID → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false }, file: { sop: SOP_B, studio: STUDIO_X, paziente: 'P2' } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 2, solo DICOMDIR: letto diverso, record senza studio → contenuto cambiato (stessoStudio vuole lo studio)', sc: { record: { sop: SOP_A, fromHeader: false }, file: { sop: SOP_B, studio: STUDIO_X } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 2, solo DICOMDIR: letto diverso, file senza studio → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, fromHeader: false }, file: { sop: SOP_B } }, http: 409, atteso: INTERRUZIONE },
  // riga 3: uid assente con voce (indice discordante, primo contenuto non fissato)
  { nome: 'riga 3, primo contenuto non fissato: stesso studio → passa (e la guardia non fissa niente)', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, file: { sop: SOP_B, studio: STUDIO_X, paziente: 'P1' } }, http: 200, atteso: PASSA },
  { nome: 'riga 3, primo contenuto non fissato: altro studio → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, file: { sop: SOP_B, studio: STUDIO_Y, paziente: 'P1' } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 3, primo contenuto non fissato: altro PatientID, stesso studio → contenuto cambiato', sc: { record: { sop: SOP_A, studio: STUDIO_X, paziente: 'P1', fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, file: { sop: SOP_B, studio: STUDIO_X, paziente: 'P2' } }, http: 409, atteso: INTERRUZIONE },
  { nome: 'riga 3, primo contenuto non fissato: record senza studio → passa', sc: { record: { sop: SOP_A, fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, file: { sop: SOP_B, studio: STUDIO_Y } }, http: 200, atteso: PASSA },
  // riga 4: nessuna voce
  { nome: 'riga 4, record senza SOP: qualunque SOP letto passa', sc: { record: { studio: STUDIO_X, paziente: 'P1' }, file: { sop: SOP_B, studio: STUDIO_Y, paziente: 'P2' } }, http: 200, atteso: PASSA },
  { nome: 'riga 4, file non censito: qualunque SOP letto passa', sc: { file: { sop: SOP_B, studio: STUDIO_X } }, http: 200, atteso: PASSA },
  // SOP letto assente
  { nome: 'SOP letto assente con atteso da header: non rappresentabile (il gestore dà 422)', sc: { record: { sop: SOP_A, studio: STUDIO_X }, file: { studio: STUDIO_X } }, http: 422, atteso: NON_RAPPRESENTABILE },
  { nome: 'SOP letto assente con atteso del solo DICOMDIR: non rappresentabile (il gestore dà 422)', sc: { record: { sop: SOP_A, studio: STUDIO_X, fromHeader: false }, file: { studio: STUDIO_X } }, http: 422, atteso: NON_RAPPRESENTABILE },
  { nome: 'SOP letto assente senza voce: non rappresentabile, ANCHE se il gestore servirebbe il file (D3 è più severo)', sc: { record: { studio: STUDIO_X }, file: { studio: STUDIO_X } }, http: 200, atteso: NON_RAPPRESENTABILE },
  { nome: 'SOP letto assente con indice discordante e primo non fissato: non rappresentabile (il gestore servirebbe)', sc: { record: { sop: SOP_A, studio: STUDIO_X, fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, file: { studio: STUDIO_X } }, http: 200, atteso: NON_RAPPRESENTABILE }
]

for (const r of righe) {
  caso(`sopCoerente ${r.nome}`, async () => {
    const e = await confronta(r.sc)
    assert.deepEqual(e.guardia, r.atteso, 'esito della guardia')
    assert.equal(e.http, r.http, 'stato del gestore sullo stesso scenario')
  })
}

caso('sopCoerente: parità con il gestore sulle guardie: dove il gestore serve (200) con SOP letto, la guardia passa; dove dà 409, interrompe', async () => {
  for (const r of righe) {
    const e = await confronta(r.sc)
    if (r.sc.file.sop === undefined) continue // il SOP letto assente («D3» nel nome) è più severo, dichiarato sopra
    if (e.http === 200) assert.equal(e.guardia.esito, 'passa', r.nome)
    if (e.http === 409) assert.equal(e.guardia.esito, 'interruzione', r.nome)
  }
})

caso('sopCoerente: la riga 3 si riconosce da primoContenuto, non da uid assente (la riga 4 ha uid assente e passa sempre)', async () => {
  const riga3 = await confronta({ record: { sop: SOP_A, studio: STUDIO_X, fromHeader: false, sopDicomdir: SOP_A }, altri: DISCORDANTE, file: { sop: SOP_B, studio: STUDIO_Y } })
  assert.equal(riga3.attesa.uid, undefined)
  assert.equal(riga3.attesa.primoContenuto, true)
  assert.equal(riga3.guardia.esito, 'interruzione')
  const riga4 = await confronta({ record: { studio: STUDIO_X }, file: { sop: SOP_B, studio: STUDIO_Y } })
  assert.equal(riga4.attesa.uid, undefined)
  assert.equal(riga4.attesa.primoContenuto, false)
  assert.equal(riga4.guardia.esito, 'passa')
})

caso('sopCoerente: un uid presente senza `fonte` vale come header (la lettura più severa)', () => {
  const e = sopCoerente({ uid: SOP_A, primoContenuto: false, studio: STUDIO_X }, { sop: SOP_B, studio: STUDIO_X })
  assert.deepEqual(e, INTERRUZIONE)
})

caso('sopCoerente: il motivo è quello di D10 «contenuto cambiato»', () => {
  assert.equal(MOTIVO_CONTENUTO_CAMBIATO, 'contenuto-cambiato')
})

// ---------------------------------------------------------------------------------------------

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (error) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(error as Error).stack ?? (error as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
