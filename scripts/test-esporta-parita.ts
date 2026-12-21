// Il lettore dell'esportazione sul banco del gestore di `dicomfs://`.
//
// 1. Sonda 1: il lettore su un Part10 piccolo e grande, senza preambolo Implicit ed
//    Explicit, un Deflated oltre 1 MiB la cui identità esce solo col file intero, un header lungo, una
//    lettura corta (280 dichiarati, 276 letti, nel prefisso e in un pezzo a metà file), un EIO a volume
//    presente e a volume assente.
// 2. Le regole del lettore una per una (ordine delle guardie, aggancio del riscontro dell'identità,
//    classificazione unica, una sola chiusura per handle, `consenti` dopo l'ultimo `await`).
// 3. Parità: gestore (`serveDicomFile`) e lettore sugli stessi scenari, con registri separati (il
//    gestore scrive nel registro, il lettore no). Dove il gestore rifiuta o dà 409 il lettore
//    interrompe; dove il gestore serve la guardia del lettore passa.
// 4. `attendiPrecedenza` col tempo finto.
// 5. `richiesteInVolo` dal vero `serviDicomfs` su una cartella temporanea (con `electron` finto).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import nodePath from 'node:path'
import { deflateRawSync } from 'node:zlib'
import dicomParser from 'dicom-parser'
import { DiscoFinto, dicom } from './banco-dicomfs'
import { RegistroAperture, type Apertura } from '../src/main/dicomfs-guard'
import { identitaDi, preparaAttesa, serveDicomFile, type Handle, type ServeContext } from '../src/main/dicomfs-serve'
import {
  copiaFileEsportazione,
  leggiPrefissoEsportazione,
  type ConsumatoreCopia,
  type ContestoLettura,
  type EsitoCopia,
  type LetturaFile,
  type SoglieLettura
} from '../src/main/esporta-lettura'
import { InterruzioneEsportazione } from '../src/main/esporta-scrittura'
import { attendiPrecedenza, type SegnaliPrecedenza, type TempoPrecedenza } from '../src/main/esporta-precedenza'
import type { MotivoInterruzione } from '../src/main/esporta-registro'
import { withIoRetry } from '../src/main/scan-support'
import {
  aperture,
  avvolgiRilascio,
  impostaOrologioDicomfs,
  provaServizio,
  richiesteInVolo,
  serviDicomfs,
  ultimoRilascioDicomfs
} from '../src/main/dicomfs'
import { UID_IMPLEMENTAZIONE_LASTRA } from '../src/main/headerless-dicom'

type Caso = [nome: string, fn: () => void | Promise<void>]
const casi: Caso[] = []
function caso(nome: string, fn: () => void | Promise<void>): void {
  casi.push([nome, fn])
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

import {
  ALTRO_STUDIO, MIB, SERIE, SOP_A, SOP_B, SOP_CLASS, STUDIO, TS_DEFLATED, TS_EXPLICIT, TS_IMPLICIT,
  costruisci, costruisciConPrivato, rumore, testo, trovaTag, type Opz
} from './banco-esporta'


// ---------------------------------------------------------------------------------------------
// Il banco: disco finto con un realpath, registro e contesto del lettore

const RADICE = '/Volumes/CD'
const FILE = '/Volumes/CD/DICOM/P1/ST1/SE1/I1'
const K_A = 'scan-0f3c2a10-aaaa-4bbb-8ccc-0000000000a1'

/** Il disco del gestore, con `realpath`, i byte letti, le chiusure contate e la dimensione dichiarabile. */
class DiscoLettore extends DiscoFinto {
  collegamenti = new Map<string, string>()
  dichiarata = new Map<string, number>()
  letture: Array<[pos: number, n: number]> = []
  bytesLetti = 0
  chiusure = 0

  async realpath(p: string): Promise<string> {
    return this.collegamenti.get(p) ?? p
  }

  async open(p: string): Promise<Handle> {
    const h = await super.open(p)
    const disco = this
    const dichiarata = this.dichiarata.get(p)
    return {
      stat: async () => {
        const st = await h.stat()
        return dichiarata === undefined ? st : { ...st, size: dichiarata }
      },
      read: async (buf: Buffer, off: number, len: number, pos: number) => {
        const r = await h.read(buf, off, len, pos)
        disco.letture.push([pos, r.bytesRead])
        disco.bytesLetti += r.bytesRead
        return r
      },
      close: async () => {
        disco.chiusure++
        return h.close()
      }
    } as unknown as Handle
  }
}

interface RecordCensito {
  sop?: string
  studio?: string
  paziente?: string
  fromHeader?: boolean
  sopDicomdir?: string
}

interface Banco {
  disco: DiscoLettore
  reg: RegistroAperture
  radici: Set<string>
  file: string
  /** L'apertura com'era all'inizio (il gestore la riceve così anche se la chiave poi cade). */
  apertura: Apertura
}

interface Preparazione {
  dati?: Buffer | null
  dev?: number
  record?: RecordCensito | null
  /** Altri record: rendono discordante l'indice (il primo contenuto vale per le istanze del solo DICOMDIR). */
  discordante?: boolean
  primoFissato?: string
  radiceDev?: number | null
  dopo?: (b: Banco) => void
}

const STANDARD: RecordCensito = { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1' }

function banco(p: Preparazione = {}): Banco {
  const disco = new DiscoLettore()
  if (p.dati !== null) disco.file.set(FILE, { dev: p.dev ?? 11, dati: p.dati ?? costruisci() })
  if (p.radiceDev !== null) disco.radici.set(RADICE, p.radiceDev ?? 11)
  const reg = new RegistroAperture(nodePath.posix, false)
  reg.registra(K_A, RADICE, 11)
  const ist: Array<Parameters<RegistroAperture['registraIstanze']>[1] extends Iterable<infer T> ? T : never> = []
  const rec = p.record === undefined ? STANDARD : p.record
  if (rec) {
    ist.push({
      filePath: FILE,
      sopInstanceUID: rec.sop,
      studyInstanceUID: rec.studio,
      patientId: rec.paziente,
      fromHeader: rec.fromHeader,
      sopInstanceUIDDicomdir: rec.sopDicomdir
    })
  }
  if (p.discordante) {
    ist.push({
      filePath: `${RADICE}/DICOM/P1/ST1/SE1/I9`,
      sopInstanceUID: SOP_B + '.9',
      sopInstanceUIDDicomdir: SOP_B + '.8',
      studyInstanceUID: STUDIO,
      fromHeader: true
    })
  }
  reg.registraIstanze(K_A, ist)
  if (p.primoFissato !== undefined) reg.fissaPrimoContenuto(K_A, FILE, p.primoFissato)
  const b: Banco = { disco, reg, radici: new Set([RADICE]), file: FILE, apertura: reg.get(K_A) as Apertura }
  p.dopo?.(b)
  return b
}

interface Strumenti {
  attendi: number
  ritentativi: number
  fermo: { motivo?: MotivoInterruzione }
  attendiRisposta?: () => 'libera' | 'annullata'
}

function contesto(b: Banco, s: Strumenti, soglie?: SoglieLettura, retry: ContestoLettura['retry'] = withIoRetry): ContestoLettura {
  return {
    io: b.disco,
    registro: b.reg,
    radici: b.radici,
    retry,
    attendi: async () => {
      s.attendi++
      return s.attendiRisposta ? s.attendiRisposta() : 'libera'
    },
    annullo: () => s.fermo.motivo,
    ritentativo: () => {
      s.ritentativi++
    },
    soglie,
    path: nodePath.posix,
    insensibile: false
  }
}

const nuoviStrumenti = (): Strumenti => ({ attendi: 0, ritentativi: 0, fermo: {} })

interface Registratore {
  consumatore: ConsumatoreCopia
  pezzi: Buffer[]
  inizia: number
  lettura?: LetturaFile
  byteUscita?: number
  byte(): Buffer
}

function registratore(
  inizia?: (l: LetturaFile) => void | Promise<void>,
  scrivi?: (pezzo: Buffer, indice: number) => void | Promise<void>
): Registratore {
  const r: Registratore = {
    pezzi: [],
    inizia: 0,
    byte: () => Buffer.concat(r.pezzi),
    consumatore: {
      async inizia(lettura, byteUscita) {
        r.inizia++
        r.lettura = lettura
        r.byteUscita = byteUscita
        if (inizia) await inizia(lettura)
      },
      async scrivi(pezzo) {
        const i = r.pezzi.length
        if (scrivi) await scrivi(pezzo, i)
        r.pezzi.push(Buffer.from(pezzo))
      }
    }
  }
  return r
}

async function copia(b: Banco, s: Strumenti = nuoviStrumenti(), soglie?: SoglieLettura, r: Registratore = registratore()): Promise<EsitoCopia & { r: Registratore }> {
  const e = await copiaFileEsportazione(contesto(b, s, soglie), { chiave: K_A, file: b.file }, r.consumatore)
  return { ...e, r }
}

function okCopia(e: EsitoCopia): Extract<EsitoCopia, { esito: 'ok' }> {
  assert.equal(e.esito, 'ok', JSON.stringify(e))
  return e as Extract<EsitoCopia, { esito: 'ok' }>
}

/** I byte sono quelli del file, e l'handle è chiuso una volta sola per ogni apertura. */
function chiusoBene(b: Banco): void {
  assert.equal(b.disco.handleAperti, 0, 'handle ancora aperti')
  assert.equal(b.disco.chiusure, b.disco.aperture, 'una sola chiusura per ogni handle aperto')
}

// ---------------------------------------------------------------------------------------------
// 1. Sonda 1: il lettore

caso('sonda 1, Part10 piccolo: copia al byte, identità completa, valori del DICOMDIR', async () => {
  const dati = costruisci({ nome: 'ROSSI^M\xc8', charset: 'ISO_IR 100', descrizione: 'TC ENCEFALO' })
  const b = banco({ dati })
  const e = okCopia(await copia(b))
  assert.ok(e.r.byte().equals(dati), 'un Part10 esce identico al byte (I9)')
  assert.equal(e.consegnati, dati.length)
  assert.equal(e.r.byteUscita, dati.length)
  assert.equal(e.r.inizia, 1)
  const l = e.lettura
  assert.equal(l.part10, true)
  assert.equal(l.sop, SOP_A)
  assert.equal(l.serie, SERIE)
  assert.equal(l.sopClass, SOP_CLASS)
  assert.equal(l.transferSyntax, TS_EXPLICIT)
  assert.deepEqual(l.identita, { studio: STUDIO, paziente: 'PAZ1', nome: 'ROSSI^M\xc8', charset: 'ISO_IR 100' })
  assert.deepEqual(l.letto, { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1' })
  assert.equal(l.rappresentabilita.rappresentabile, true)
  assert.equal(l.valoriIncompleti, false)
  assert.deepEqual(Array.from(l.valori.patientName as Uint8Array), Array.from(Buffer.from('ROSSI^M\xc8', 'latin1')), 'il nome è in byte originali')
  assert.deepEqual(Array.from(l.valori.studyDescription as Uint8Array), Array.from(Buffer.from('TC ENCEFALO')))
  assert.equal(l.valori.charset, 'ISO_IR 100')
  assert.equal(l.valori.rows, 16)
  assert.equal(l.valori.columns, 16)
  chiusoBene(b)
})

caso('sonda 1, Part10 grande (2,4 MB di pixel): prefisso e poi pezzi dallo stesso handle, file letto una volta, byte identici', async () => {
  const dati = costruisci({ lato: 1100 })
  assert.ok(dati.length > 2 * MIB)
  const b = banco({ dati })
  const e = okCopia(await copia(b))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(b.disco.bytesLetti, dati.length, 'il file si legge una sola volta')
  assert.deepEqual(
    b.disco.letture.map(([pos]) => pos),
    [0, MIB, 2 * MIB]
  )
  assert.deepEqual(e.r.pezzi.map((p) => p.length), [MIB, MIB, dati.length - 2 * MIB])
  chiusoBene(b)
})

caso('sonda 1, senza preambolo Implicit VR: meta completo più dataset intatto', async () => {
  const raw = costruisci({ part10: false, implicito: true })
  const b = banco({ dati: raw })
  const e = okCopia(await copia(b))
  assert.equal(e.lettura.part10, false)
  assert.equal(e.lettura.transferSyntax, TS_IMPLICIT)
  const uscita = e.r.byte()
  assert.equal(e.r.byteUscita, uscita.length)
  assert.ok(uscita.subarray(uscita.length - raw.length).equals(raw), 'il dataset esce intatto in coda (I9)')
  assert.equal(uscita.toString('latin1', 128, 132), 'DICM')
  const ds = dicomParser.parseDicom(uscita, { untilTag: 'x00080018' })
  assert.equal(ds.string('x00020002'), SOP_CLASS)
  assert.equal(ds.string('x00020003'), SOP_A)
  assert.equal(ds.string('x00020010'), TS_IMPLICIT)
  assert.equal(ds.string('x00020012'), UID_IMPLEMENTAZIONE_LASTRA)
  chiusoBene(b)
})

caso('sonda 1, senza preambolo Explicit VR: meta completo più dataset intatto', async () => {
  const raw = costruisci({ part10: false, implicito: false })
  const b = banco({ dati: raw })
  const e = okCopia(await copia(b))
  assert.equal(e.lettura.transferSyntax, TS_EXPLICIT)
  const uscita = e.r.byte()
  assert.ok(uscita.subarray(uscita.length - raw.length).equals(raw))
  assert.equal(dicomParser.parseDicom(uscita, { untilTag: 'x00080018' }).string('x00020010'), TS_EXPLICIT)
  chiusoBene(b)
})

caso('sonda 1, senza preambolo oltre 1 MiB (header lungo): il file intero dallo stesso handle, poi avvolto', async () => {
  const raw = costruisciConPrivato({ part10: false }, rumore(MIB + 5000))
  const b = banco({ dati: raw })
  const e = okCopia(await copia(b))
  const uscita = e.r.byte()
  assert.ok(uscita.subarray(uscita.length - raw.length).equals(raw))
  assert.equal(b.disco.bytesLetti, MIB + raw.length, 'il prefisso e poi il file intero')
  chiusoBene(b)
})

caso('sonda 1, Deflated oltre 1 MiB: l\'identità del solo prefisso è vuota, esce col file intero; byte identici', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  assert.ok(dati.length > MIB)
  // Il prefisso da solo non dà niente: è il motivo del file intero.
  const solo = identitaDi(dati.subarray(0, MIB), true)
  assert.equal(solo.sop, undefined)
  assert.equal(solo.studio, undefined)
  const b = banco({ dati })
  const e = okCopia(await copia(b))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(e.lettura.letto.studio, STUDIO)
  assert.equal(e.lettura.identita.nome, 'ROSSI^MARIO')
  assert.equal(e.lettura.transferSyntax, TS_DEFLATED)
  assert.equal(b.disco.bytesLetti, MIB + dati.length, 'prefisso e poi file intero, una lettura sola del file intero')
  chiusoBene(b)
})

caso('sonda 1, Deflated oltre 1 MiB e oltre la soglia del file intero: identità non letta, non rappresentabile', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  const b = banco({ dati })
  const e = await copia(b, nuoviStrumenti(), { buffer: 1000 * 1000 })
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'non-rappresentabile', motivo: 'identita-illeggibile' })
  assert.equal(e.r.inizia, 0)
  chiusoBene(b)
})

caso('sonda 1, header lungo (privato di 1,2 MB fra SOP e PatientID, Explicit): identità col file intero, byte identici', async () => {
  const dati = costruisciConPrivato({}, Buffer.alloc(MIB + 200000, 0x5a))
  const solo = identitaDi(dati.subarray(0, MIB), true)
  assert.equal(solo.sop, SOP_A, 'il SOP è nel prefisso')
  assert.equal(solo.studio, undefined, 'lo studio no')
  const b = banco({ dati })
  const e = okCopia(await copia(b))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(e.lettura.letto.paziente, 'PAZ1')
  assert.equal(e.lettura.serie, SERIE)
  chiusoBene(b)
})

caso('sonda 1, lettura corta nel prefisso (280 dichiarati, 276 letti): illeggibile, corta, nessun inizio', async () => {
  const dati = costruisci().subarray(0, 276)
  const b = banco({ dati })
  b.disco.dichiarata.set(FILE, 280)
  const e = await copia(b)
  assert.equal(e.esito, 'illeggibile')
  assert.deepEqual({ ...e, r: undefined }, { esito: 'illeggibile', codice: 'LETTURA_CORTA', corta: true, iniziato: false, consegnati: 0, r: undefined })
  assert.equal(e.r.inizia, 0)
  chiusoBene(b)
})

caso('sonda 1, lettura corta nel prefisso, solo prefisso: illeggibile, corta', async () => {
  const b = banco({ dati: costruisci().subarray(0, 276) })
  b.disco.dichiarata.set(FILE, 280)
  const e = await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti()), { chiave: K_A, file: FILE })
  assert.equal(e.esito, 'illeggibile')
  assert.equal((e as { corta: boolean }).corta, true)
  chiusoBene(b)
})

caso('sonda 1, lettura corta in un pezzo a metà file: illeggibile, i byte già consegnati sono dichiarati', async () => {
  const dati = costruisci({ lato: 1100 })
  const b = banco({ dati })
  b.disco.dichiarata.set(FILE, dati.length + 4)
  const e = await copia(b)
  assert.equal(e.esito, 'illeggibile')
  const ill = e as Extract<EsitoCopia, { esito: 'illeggibile' }>
  assert.equal(ill.corta, true)
  assert.equal(ill.iniziato, true)
  assert.equal(ill.consegnati, 2 * MIB, 'prefisso e primo pezzo consegnati, il terzo era corto')
  assert.equal(e.r.pezzi.length, 2)
  chiusoBene(b)
})

caso('sonda 1, lettura corta con l\'identità già completa nel prefisso (file tagliato, 4 byte in meno): illeggibile, in copia e in solo prefisso', async () => {
  const intero = costruisci()
  const b = banco({ dati: intero.subarray(0, intero.length - 4) })
  b.disco.dichiarata.set(FILE, intero.length)
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, corta: (e as { corta?: boolean }).corta }, { esito: 'illeggibile', corta: true })
  assert.equal(e.r.inizia, 0, 'il prefisso corto si ferma prima di `inizia`')
  const c = banco({ dati: intero.subarray(0, intero.length - 4) })
  c.disco.dichiarata.set(FILE, intero.length)
  const p = await leggiPrefissoEsportazione(contesto(c, nuoviStrumenti()), { chiave: K_A, file: FILE })
  assert.deepEqual({ esito: p.esito, corta: (p as { corta?: boolean }).corta }, { esito: 'illeggibile', corta: true })
})

caso('sonda 1, EIO una volta nella lettura del file intero (Deflated oltre il prefisso): ritentato, con l\'attesa prima del ritentativo', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  const b = banco({ dati })
  let volte = 0
  b.disco.erroreLettura = (pos) => (pos === 0 && ++volte === 2 ? 'EIO' : undefined) // la seconda lettura da 0 è quella del file intero
  const s = nuoviStrumenti()
  const e = okCopia(await copia(b, s))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(s.ritentativi, 1)
  assert.equal(s.attendi, 2)
  chiusoBene(b)
})

caso('sonda 1, EIO a volume presente: dopo i ritentativi il file è illeggibile con il suo codice', async () => {
  const b = banco({})
  b.disco.erroreLettura = () => 'EIO'
  const s = nuoviStrumenti()
  const e = await copia(b, s)
  assert.deepEqual({ esito: e.esito, codice: (e as { codice?: string }).codice, corta: (e as { corta?: boolean }).corta }, { esito: 'illeggibile', codice: 'EIO', corta: false })
  assert.equal(s.ritentativi, 2, 'due ritentativi, poi la resa')
  assert.equal(s.attendi, 3, 'l\'attesa di precedenza prima del file e di ogni ritentativo')
  chiusoBene(b)
})

caso('sonda 1, EIO a volume assente: interruzione «supporto perso», non un illeggibile', async () => {
  const b = banco({ radiceDev: null })
  b.disco.erroreLettura = () => 'EIO'
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'supporto-perso' })
  chiusoBene(b)
})

caso('sonda 1, EIO con la radice su un altro volume: interruzione «disco cambiato»', async () => {
  const b = banco({ radiceDev: 42 })
  b.disco.erroreLettura = () => 'EIO'
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'disco-cambiato' })
})

caso('sonda 1, EIO transitorio una volta: ritentato, ok, con l\'attesa prima del ritentativo', async () => {
  const b = banco({})
  let volte = 0
  b.disco.erroreLettura = () => (volte++ === 0 ? 'EIO' : undefined)
  const s = nuoviStrumenti()
  const dati = b.disco.file.get(FILE)!.dati
  const e = okCopia(await copia(b, s))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(s.ritentativi, 1)
  assert.equal(s.attendi, 2)
  chiusoBene(b)
})

caso('sonda 1, un pezzo che dà EIO una volta a metà file: ritentato con l\'attesa, e il file esce intero', async () => {
  const dati = costruisci({ lato: 1100 })
  const b = banco({ dati })
  let volte = 0
  b.disco.erroreLettura = (pos) => (pos === MIB && volte++ === 0 ? 'EIO' : undefined)
  const s = nuoviStrumenti()
  const e = okCopia(await copia(b, s))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(s.ritentativi, 1)
  assert.equal(s.attendi, 2, 'file: 1; ritentativo del pezzo: 1; il primo tentativo di un pezzo non aspetta')
  chiusoBene(b)
})

// I tre punti in cui il lettore rilegge dallo stesso handle (il file intero, la sequenza incapsulata, il pezzo a
// metà file) hanno lo stesso comportamento: l'attesa di precedenza solo prima dei ritentativi, il controllo
// dell'annullo prima di ogni lettura, la lettura corta (un solo modo di rileggere).

/** Un Part10 con Pixel Data incapsulato, oltre il prefisso: il cammino della sequenza legge dall'handle. */
const incapsulatoGrande = (): Buffer => costruisci({ frammenti: [rumore(MIB + 300000), rumore(1000)] })

caso('rilettura, sequenza incapsulata oltre il prefisso: un EIO è ritentato, con l\'attesa prima del ritentativo', async () => {
  const dati = incapsulatoGrande()
  const b = banco({ dati })
  let volte = 0
  b.disco.erroreLettura = (pos) => (pos > 0 && volte++ === 0 ? 'EIO' : undefined) // la prima lettura dopo il prefisso è della sequenza
  const s = nuoviStrumenti()
  const e = okCopia(await copia(b, s))
  assert.ok(e.r.byte().equals(dati))
  assert.equal(s.ritentativi, 1)
  assert.equal(s.attendi, 2, 'file: 1; ritentativo della sequenza: 1')
  chiusoBene(b)
})

/** Un'attesa di precedenza che, alla seconda volta (prima di un ritentativo), porta l'annullo. */
function annulloAlRitentativo(s: Strumenti): void {
  s.attendiRisposta = () => {
    if (s.attendi === 2) s.fermo.motivo = 'annullata'
    return 'libera'
  }
}

caso('rilettura, file intero: l\'annullo arrivato durante l\'attesa del ritentativo ferma prima di rileggere', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  const b = banco({ dati })
  let volte = 0
  b.disco.erroreLettura = (pos) => (pos === 0 && ++volte === 2 ? 'EIO' : undefined)
  const s = nuoviStrumenti()
  annulloAlRitentativo(s)
  const e = await copia(b, s)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'annullata' })
  assert.equal(b.disco.letture.filter(([pos]) => pos === 0).length, 1, 'solo la lettura del prefisso: il file intero non è stato riletto')
  chiusoBene(b)
})

caso('rilettura, sequenza incapsulata: l\'annullo arrivato durante l\'attesa del ritentativo ferma prima di rileggere', async () => {
  const b = banco({ dati: incapsulatoGrande() })
  let volte = 0
  b.disco.erroreLettura = (pos) => (pos > 0 && volte++ === 0 ? 'EIO' : undefined)
  const s = nuoviStrumenti()
  annulloAlRitentativo(s)
  const e = await copia(b, s)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'annullata' })
  assert.deepEqual(b.disco.letture.filter(([pos]) => pos > 0), [], 'dopo il prefisso nessuna lettura riuscita')
  chiusoBene(b)
})

caso('rilettura, pezzo a metà file: l\'annullo arrivato durante l\'attesa del ritentativo ferma prima di rileggere', async () => {
  const b = banco({ dati: costruisci({ lato: 1100 }) })
  let volte = 0
  b.disco.erroreLettura = (pos) => (pos === MIB && volte++ === 0 ? 'EIO' : undefined)
  const s = nuoviStrumenti()
  annulloAlRitentativo(s)
  const e = await copia(b, s)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo, consegnati: (e as { consegnati?: number }).consegnati }, { esito: 'interruzione', motivo: 'annullata', consegnati: MIB })
  assert.equal(b.disco.letture.filter(([pos]) => pos === MIB).length, 0, 'il pezzo non è stato riletto')
  chiusoBene(b)
})

caso('rilettura, file intero: una lettura corta è illeggibile (corta), a `inizia` mai chiamato', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  const b = banco({ dati })
  b.disco.dichiarata.set(FILE, dati.length + 4)
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, codice: (e as { codice?: string }).codice, corta: (e as { corta?: boolean }).corta, iniziato: (e as { iniziato?: boolean }).iniziato }, { esito: 'illeggibile', codice: 'LETTURA_CORTA', corta: true, iniziato: false })
  assert.equal(e.r.inizia, 0)
  chiusoBene(b)
})

// ---------------------------------------------------------------------------------------------
// 2. Le regole del lettore

caso('solo prefisso: l\'identità completa del file di riferimento, nessuna copia, handle chiuso prima della risposta', async () => {
  const dati = costruisci({ lato: 1100, nome: 'ROSSI^MARIO', charset: 'ISO_IR 192' })
  const b = banco({ dati })
  const e = await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti()), { chiave: K_A, file: FILE })
  assert.equal(e.esito, 'ok')
  const l = (e as { lettura: LetturaFile }).lettura
  assert.equal(l.sop, SOP_A)
  assert.equal(l.identita.charset, 'ISO_IR 192')
  assert.equal(l.dimensione, dati.length)
  assert.equal(b.disco.bytesLetti, MIB, 'si legge il solo prefisso')
  chiusoBene(b)
})

caso('solo prefisso: un Deflated oltre il prefisso si legge per intero (D2 punto 3), ma non si copia', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  const b = banco({ dati })
  const e = await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti()), { chiave: K_A, file: FILE })
  assert.equal(e.esito, 'ok')
  assert.equal(b.disco.bytesLetti, MIB + dati.length)
  chiusoBene(b)
})

caso('solo prefisso: identità incompleta e file oltre la soglia: non rappresentabile (identità illeggibile)', async () => {
  const dati = costruisciConPrivato({ deflated: true }, rumore(MIB + 200000))
  const b = banco({ dati })
  const e = await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti(), { buffer: 1000 }), { chiave: K_A, file: FILE })
  assert.deepEqual(e, { esito: 'non-rappresentabile', motivo: 'identita-illeggibile' })
})

caso('solo prefisso: studio chiuso dopo l\'apertura è un\'interruzione, non un illeggibile', async () => {
  const b = banco({ dopo: (x) => x.reg.chiudiStudio(STUDIO, [], [K_A]) })
  const e = await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti()), { chiave: K_A, file: FILE })
  assert.deepEqual(e, { esito: 'interruzione', motivo: 'studio-chiuso', iniziato: false, consegnati: 0 })
  assert.equal(b.disco.aperture, 0, 'nemmeno aperto: la decisione è prima dell\'I/O')
})

caso('ordine: la guardia del SOP viene PRIMA di D17 (`inizia`): un SOP discordante interrompe senza che `inizia` sia mai chiamato', async () => {
  const b = banco({ dati: costruisci({ sop: SOP_B }) }) // atteso da header SOP_A, stesso studio e paziente
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo, iniziato: (e as { iniziato?: boolean }).iniziato }, { esito: 'interruzione', motivo: 'contenuto-cambiato', iniziato: false })
  assert.equal(e.r.inizia, 0, 'D17 non si è mai aperta')
  assert.equal(e.r.pezzi.length, 0)
  chiusoBene(b)
})

caso('ordine: `consenti` col SOP letto viene prima della guardia del SOP: un SOP letto di uno studio chiuso è «studio chiuso»', async () => {
  // Il file è l'atteso (SOP_A, studio chiuso solo per SOP letto): la chiusura nega per SOP.
  const b = banco({
    record: { sop: SOP_A, studio: ALTRO_STUDIO, paziente: 'PAZ1' },
    dopo: (x) => {
      x.reg.chiudiStudio(STUDIO, [], [K_A])
    }
  })
  // Il file dice lo studio chiuso (STUDIO) sotto un percorso censito in un altro studio: negato per StudyInstanceUID letto.
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'studio-chiuso' })
  assert.equal(e.r.inizia, 0)
})

caso('aggancio: `inizia` può fermare l\'esportazione (D17) prima del primo byte, lanciando; niente è scritto', async () => {
  const b = banco({})
  const r = registratore(() => {
    throw new InterruzioneEsportazione('conflitto-identita')
  })
  await assert.rejects(
    copia(b, nuoviStrumenti(), undefined, r),
    (err: unknown) => err instanceof InterruzioneEsportazione && err.motivo === 'conflitto-identita' && err.codice === undefined
  )
  assert.equal(r.inizia, 1, '`inizia` è stato chiamato (la copia era cominciata)')
  assert.equal(r.pezzi.length, 0)
  chiusoBene(b)
})

caso('aggancio: `inizia` riceve l\'identità letta e i byte d\'uscita, a handle aperto (il file si legge una volta sola)', async () => {
  const b = banco({ dati: costruisci({ lato: 1100 }) })
  let apertiAllInizio = -1
  let letti = -1
  const r = registratore(() => {
    apertiAllInizio = b.disco.handleAperti
    letti = b.disco.bytesLetti
    return undefined
  })
  okCopia(await copia(b, nuoviStrumenti(), undefined, r))
  assert.equal(apertiAllInizio, 1, 'l\'handle è aperto quando D17 decide')
  assert.equal(letti, MIB, 'solo il prefisso è stato letto prima di `inizia`')
  assert.equal(b.disco.aperture, 1, 'una sola apertura del file')
})

caso('scrittura: un `scrivi` che lancia «spazio esaurito» a metà ferma la copia, e i byte consegnati sono quelli accettati', async () => {
  const b = banco({ dati: costruisci({ lato: 1100 }) })
  const r = registratore(undefined, (_p, i) => {
    if (i === 1) throw new InterruzioneEsportazione('spazio-esaurito', 'ENOSPC')
  })
  await assert.rejects(
    copia(b, nuoviStrumenti(), undefined, r),
    (err: unknown) => err instanceof InterruzioneEsportazione && err.motivo === 'spazio-esaurito' && err.codice === 'ENOSPC'
  )
  assert.equal(r.inizia, 1)
  assert.deepEqual(r.pezzi.map((p) => p.length), [MIB], 'un solo pezzo accettato: quello rifiutato non è consegnato')
  chiusoBene(b)
})

caso('scrittura: un `scrivi` che lancia non è un guasto di lettura: handle chiuso e la stessa eccezione risale', async () => {
  const b = banco({})
  const r = registratore(undefined, () => {
    throw Object.assign(new Error('ENOSPC simulato'), { code: 'ENOSPC' })
  })
  await assert.rejects(copia(b, nuoviStrumenti(), undefined, r), (err: Error) => err.message === 'ENOSPC simulato')
  chiusoBene(b)
})

caso('annullamento fra un pezzo e l\'altro: interruzione con il motivo dell\'annullo e i byte consegnati', async () => {
  const b = banco({ dati: costruisci({ lato: 1100 }) })
  const s = nuoviStrumenti()
  const r = registratore(undefined, (_p, i) => {
    if (i === 0) s.fermo.motivo = 'annullata'
    return undefined
  })
  const e = await copia(b, s, undefined, r)
  assert.deepEqual(
    { esito: e.esito, motivo: (e as { motivo?: string }).motivo, consegnati: (e as { consegnati?: number }).consegnati },
    { esito: 'interruzione', motivo: 'annullata', consegnati: MIB }
  )
  chiusoBene(b)
})

caso('ricontrollo fra i pezzi in memoria: la chiusura arrivata dopo il primo pezzo ferma gli altri', async () => {
  const b = banco({})
  const dati = b.disco.file.get(FILE)!.dati
  const r = registratore(undefined, (_p, i) => {
    if (i === 0) b.reg.chiudiStudio(STUDIO, [], [K_A])
    return undefined
  })
  const e = await copia(b, nuoviStrumenti(), { pezzo: 100 }, r)
  assert.ok(dati.length > 200)
  assert.deepEqual(
    { esito: e.esito, motivo: (e as { motivo?: string }).motivo, consegnati: (e as { consegnati?: number }).consegnati },
    { esito: 'interruzione', motivo: 'studio-chiuso', consegnati: 100 }
  )
})

caso('ricontrollo dopo la lettura di un pezzo: la chiusura arrivata mentre il disco risponde non consegna quel pezzo', async () => {
  const b = banco({ dati: costruisci({ lato: 1100 }) })
  let chiuso = false
  b.disco.dopoLettura = (pos) => {
    if (pos > MIB && !chiuso) {
      chiuso = true
      b.reg.chiudiStudio(STUDIO, [], [K_A])
    }
  }
  const e = await copia(b)
  assert.deepEqual(
    { esito: e.esito, motivo: (e as { motivo?: string }).motivo, consegnati: (e as { consegnati?: number }).consegnati },
    { esito: 'interruzione', motivo: 'studio-chiuso', consegnati: MIB },
    'il pezzo letto dopo la chiusura non arriva a `scrivi`'
  )
  chiusoBene(b)
})

caso('«Chiudi» come motivo: l\'annullo porta il suo motivo fino all\'esito', async () => {
  const b = banco({})
  const s = nuoviStrumenti()
  s.fermo.motivo = 'chiudi'
  const e = await copia(b, s)
  assert.equal((e as { motivo?: string }).motivo, 'chiudi')
  assert.equal(b.disco.aperture, 0)
})

caso('precedenza: l\'attesa viene prima di ogni file; se è annullata il file non si apre', async () => {
  const b = banco({})
  const s = nuoviStrumenti()
  s.attendiRisposta = () => {
    s.fermo.motivo = 'annullata'
    return 'annullata'
  }
  const e = await copia(b, s)
  assert.equal(e.esito, 'interruzione')
  assert.equal(s.attendi, 1)
  assert.equal(b.disco.aperture, 0, 'nessuna apertura mentre l\'attesa non è finita')
})

caso('precedenza: un\'attesa annullata senza motivo dell\'annullo vale «annullata»', async () => {
  const b = banco({})
  const s = nuoviStrumenti()
  s.attendiRisposta = () => 'annullata'
  const e = await copia(b, s)
  assert.equal((e as { motivo?: string }).motivo, 'annullata')
})

caso('precedenza: un\'attesa per file; due file, due attese', async () => {
  const s = nuoviStrumenti()
  for (let i = 0; i < 2; i++) okCopia(await copia(banco({}), s))
  assert.equal(s.attendi, 2)
})

caso('volume: il file su un altro volume (fh.stat) è «disco cambiato», handle chiuso', async () => {
  const b = banco({ dev: 99 })
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'disco-cambiato' })
  chiusoBene(b)
})

caso('file assente a volume presente: illeggibile (ENOENT), non un\'interruzione', async () => {
  const b = banco({ dati: null })
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, codice: (e as { codice?: string }).codice }, { esito: 'illeggibile', codice: 'ENOENT' })
})

caso('percorso reale: un collegamento che esce dalla radice è «contenuto cambiato», prima di aprire', async () => {
  const b = banco({})
  b.disco.collegamenti.set(FILE, '/Volumes/ALTRO/I1')
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'contenuto-cambiato' })
  assert.equal(b.disco.aperture, 0)
})

caso('percorso reale: un collegamento interno alla radice, o una radice che è un collegamento, passa', async () => {
  const b = banco({})
  b.disco.collegamenti.set(FILE, '/Volumes/CD/DICOM/reale/I1')
  okCopia(await copia(b))
  const c = banco({})
  c.disco.collegamenti.set(RADICE, '/mnt/cd')
  c.disco.collegamenti.set(FILE, '/mnt/cd/DICOM/P1/ST1/SE1/I1')
  okCopia(await copia(c))
})

caso('chiusura: una sola promessa per handle, attesa prima dell\'esito (chiusura lenta)', async () => {
  const b = banco({})
  let chiusa = false
  b.disco.inChiusura = async () => {
    await sleep(40)
    chiusa = true
  }
  const e = await copia(b)
  assert.equal(e.esito, 'ok')
  assert.equal(chiusa, true, 'l\'esito non si risolve prima della chiusura')
  chiusoBene(b)
})

caso('chiusura lenta anche su un\'uscita d\'errore: l\'esito arriva a handle chiuso', async () => {
  const b = banco({ dati: costruisci({ sop: SOP_B }) })
  let chiusa = false
  b.disco.inChiusura = async () => {
    await sleep(40)
    chiusa = true
  }
  const e = await copia(b)
  assert.equal(e.esito, 'interruzione')
  assert.equal(chiusa, true)
  chiusoBene(b)
})

caso('consenti dopo l\'ultimo await: un rifiuto che arriva durante la chiusura dell\'handle trasforma un ok in interruzione', async () => {
  const b = banco({})
  b.disco.inChiusura = () => {
    b.radici.delete(RADICE) // «Chiudi» o revoca mentre il disco chiude
  }
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo, iniziato: (e as { iniziato?: boolean }).iniziato }, { esito: 'interruzione', motivo: 'radice-revocata', iniziato: true })
})

caso('consenti dopo l\'ultimo await: la stessa cosa su un non rappresentabile (non si conta se il supporto è stato revocato)', async () => {
  const b = banco({ dati: costruisci({ metaMonca: true }) })
  b.disco.inChiusura = () => {
    b.radici.delete(RADICE)
  }
  const e = await copia(b)
  assert.equal(e.esito, 'interruzione')
})

caso('consenti dopo l\'ultimo await: un illeggibile con la chiave caduta durante `statDev` è un\'interruzione (I5)', async () => {
  const b = banco({})
  b.disco.erroreLettura = () => 'EIO'
  b.disco.statDevHook = async () => {
    b.radici.delete(RADICE)
    return 11
  }
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'interruzione', motivo: 'radice-revocata' })
})

caso('non rappresentabile: Part10 col meta monco, meta discordante, senza SOP Class: contati a parte, mai `inizia`', async () => {
  const motivi: Array<[Opz, string]> = [
    [{ metaMonca: true }, 'meta-monco'],
    [{ metaSop: SOP_B }, 'meta-discordante'],
    [{ sopClass: null }, 'senza-sop-class']
  ]
  for (const [o, atteso] of motivi) {
    const b = banco({ dati: costruisci(o) })
    const e = await copia(b)
    assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'non-rappresentabile', motivo: atteso }, JSON.stringify(o))
    assert.equal(e.r.inizia, 0)
    chiusoBene(b)
  }
})

caso('non rappresentabile: file senza StudyInstanceUID o senza SOP (identità incompleta)', async () => {
  for (const o of [{ studio: null }, { sop: null }] as Opz[]) {
    const b = banco({ dati: costruisci(o), record: null })
    const e = await copia(b)
    assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'non-rappresentabile', motivo: 'identita-illeggibile' }, JSON.stringify(o))
  }
})

caso('non rappresentabile: senza preambolo oltre la soglia del file intero (il solo prefisso non basta ad avvolgerlo)', async () => {
  const raw = costruisci({ part10: false, lato: 40 })
  const b = banco({ dati: raw })
  const e = await copia(b, nuoviStrumenti(), { prefisso: 1024, buffer: 2000 })
  assert.ok(raw.length > 2000)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'non-rappresentabile', motivo: 'senza-preambolo-oltre-soglia' })
  assert.equal(e.r.inizia, 0)
})

caso('non rappresentabile: senza preambolo tutto nel prefisso ma oltre la soglia del file intero', async () => {
  const raw = costruisci({ part10: false, lato: 40 })
  const b = banco({ dati: raw })
  const e = await copia(b, nuoviStrumenti(), { buffer: 2000 })
  assert.ok(raw.length > 2000 && raw.length < MIB)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'non-rappresentabile', motivo: 'senza-preambolo-oltre-soglia' })
})

caso('non rappresentabile: un UID del dataset che non ha la forma di un UID non si avvolge (uid non valido)', async () => {
  const b = banco({ dati: costruisci({ part10: false, sop: 'ABC.DEF' }), record: null })
  const e = await copia(b)
  assert.deepEqual({ esito: e.esito, motivo: (e as { motivo?: string }).motivo }, { esito: 'non-rappresentabile', motivo: 'uid-non-valido' })
})

caso('valori: un PDF oltre il prefisso ha il MIME (che segue il documento) solo se il file si legge per intero', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), rumore(MIB + 100000)])
  const dati = costruisci({ pdf })
  // In copia il dataset è troncato e il file sta nella soglia: si legge per intero.
  const b = banco({ dati })
  const e = okCopia(await copia(b))
  assert.ok(e.r.byte().equals(dati))
  assert.deepEqual(Array.from(e.lettura.valori.mimeType as Uint8Array), Array.from(Buffer.from('application/pdf')))
  assert.equal(e.lettura.valoriIncompleti, false)
  assert.equal(b.disco.bytesLetti, MIB + dati.length)
  // Oltre la soglia il MIME manca e lo dichiara: limite accettato del lettore.
  const c = banco({ dati })
  const f = okCopia(await copia(c, nuoviStrumenti(), { buffer: 1000 }))
  assert.equal(f.lettura.valori.mimeType, undefined)
  assert.equal(f.lettura.valoriIncompleti, true)
  assert.ok(f.r.byte().equals(dati), 'la copia a pezzi resta intera')
})

caso('valori: in solo prefisso il PDF grande non si legge per intero (il riferimento non lo richiede)', async () => {
  const dati = costruisci({ pdf: Buffer.concat([Buffer.from('%PDF-1.4\n'), rumore(MIB + 100000)]) })
  const b = banco({ dati })
  const e = await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti()), { chiave: K_A, file: FILE })
  assert.equal(e.esito, 'ok')
  assert.equal(b.disco.bytesLetti, MIB)
  assert.equal((e as { lettura: LetturaFile }).lettura.valoriIncompleti, true)
})

caso('registro: il lettore non scrive mai nel registro (primo contenuto, SOP serviti, discordanze)', async () => {
  const b = banco({ record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false, sopDicomdir: SOP_A }, discordante: true, dati: costruisci({ sop: SOP_B }) })
  const prima = JSON.stringify([b.reg.attesa(K_A, FILE), b.apertura.primoContenuto.size, b.apertura.sopServiti.size, b.apertura.discordanti])
  assert.equal(b.reg.attesa(K_A, FILE).primoContenuto, true, 'indice discordante: primo contenuto non fissato')
  okCopia(await copia(b))
  await leggiPrefissoEsportazione(contesto(b, nuoviStrumenti()), { chiave: K_A, file: FILE })
  const dopo = JSON.stringify([b.reg.attesa(K_A, FILE), b.apertura.primoContenuto.size, b.apertura.sopServiti.size, b.apertura.discordanti])
  assert.equal(dopo, prima)
})

// ---------------------------------------------------------------------------------------------
// 3. Parità con il gestore

type Classe = 'serve' | 'interrompe' | 'non-rappresentabile' | 'illeggibile'

interface ScenarioParita {
  nome: string
  prep: Preparazione
  /** Il gestore: stato HTTP, o `flusso` per uno stream interrotto a metà. */
  gestore: 200 | 403 | 404 | 409 | 422 | 'flusso-interrotto'
  lettore: Classe
  soglia?: number
  motivo?: MotivoInterruzione
}

function ctxGestore(b: Banco, soglia?: number): ServeContext {
  return {
    io: b.disco,
    ancoraValida: (sopLetto, studioLetto) => {
      const e = b.reg.consenti(K_A, b.file, b.radici, sopLetto, studioLetto)
      return e.esito === 'ok' ? { esito: 'ok' } : { esito: 'rifiuto', motivo: e.motivo }
    },
    retry: (op, isCancelled, onRetry) => withIoRetry(op, isCancelled, onRetry),
    sogliaBuffer: soglia,
    diag: {
      servita: () => undefined,
      ritentativo: () => undefined,
      uidDiscordanteServito: () => undefined,
      fallita: (status, _codice, corpo) => new Response(corpo ?? '', { status }),
      flussoInterrotto: () => undefined,
      rifiutoStudioChiuso: () => new Response('forbidden', { status: 403 })
    }
  }
}

async function dalGestore(sc: ScenarioParita): Promise<{ stato: number | 'flusso-interrotto'; byte: Buffer | null }> {
  const b = banco(sc.prep)
  const res = await serveDicomFile(b.file, b.apertura, preparaAttesa(b.reg, K_A, b.file), ctxGestore(b, sc.soglia))
  try {
    return { stato: res.status, byte: res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null }
  } catch {
    return { stato: 'flusso-interrotto', byte: null }
  }
}

function classeDelLettore(e: EsitoCopia): Classe {
  return e.esito === 'ok' ? 'serve' : e.esito === 'interruzione' ? 'interrompe' : e.esito
}

const GUASTO_DISCORDANTE = true
const scenari: ScenarioParita[] = [
  { nome: 'file regolare', prep: {}, gestore: 200, lettore: 'serve' },
  { nome: 'studio chiuso', prep: { dopo: (x) => x.reg.chiudiStudio(STUDIO, [], [K_A]) }, gestore: 403, lettore: 'interrompe', motivo: 'studio-chiuso' },
  { nome: 'radice revocata', prep: { dopo: (x) => x.radici.delete(RADICE) }, gestore: 403, lettore: 'interrompe', motivo: 'radice-revocata' },
  { nome: 'chiave scaduta (registro svuotato)', prep: { dopo: (x) => x.reg.svuota() }, gestore: 403, lettore: 'interrompe', motivo: 'radice-revocata' },
  { nome: 'volume diverso', prep: { dev: 99 }, gestore: 409, lettore: 'interrompe', motivo: 'disco-cambiato' },
  { nome: 'file assente con volume diverso', prep: { dati: null, radiceDev: 42 }, gestore: 409, lettore: 'interrompe', motivo: 'disco-cambiato' },
  { nome: 'file assente, stesso volume', prep: { dati: null }, gestore: 404, lettore: 'illeggibile' },
  { nome: 'file assente e radice assente (supporto perso)', prep: { dati: null, radiceDev: null }, gestore: 404, lettore: 'interrompe', motivo: 'supporto-perso' },
  {
    nome: 'SOP cambiato, stesso studio e paziente, atteso da header',
    prep: { dati: costruisci({ sop: SOP_B }) },
    gestore: 409,
    lettore: 'interrompe',
    motivo: 'contenuto-cambiato'
  },
  {
    nome: 'SOP cambiato, altro studio, atteso da header',
    prep: { dati: costruisci({ sop: SOP_B, studio: ALTRO_STUDIO }) },
    gestore: 409,
    lettore: 'interrompe',
    motivo: 'contenuto-cambiato'
  },
  {
    nome: 'SOP del solo DICOMDIR discordante, stesso studio e paziente: sbaglia l\'indice',
    prep: { record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false }, dati: costruisci({ sop: SOP_B }) },
    gestore: 200,
    lettore: 'serve'
  },
  {
    nome: 'SOP del solo DICOMDIR discordante, altro studio',
    prep: { record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false }, dati: costruisci({ sop: SOP_B, studio: ALTRO_STUDIO }) },
    gestore: 409,
    lettore: 'interrompe',
    motivo: 'contenuto-cambiato'
  },
  {
    nome: 'SOP del solo DICOMDIR discordante, stesso studio, altro PatientID',
    prep: { record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false }, dati: costruisci({ sop: SOP_B, paziente: 'PAZ2' }) },
    gestore: 409,
    lettore: 'interrompe',
    motivo: 'contenuto-cambiato'
  },
  {
    nome: 'primo contenuto non fissato di un altro studio (indice discordante)',
    prep: { record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false, sopDicomdir: SOP_A }, discordante: GUASTO_DISCORDANTE, dati: costruisci({ sop: SOP_B, studio: ALTRO_STUDIO }) },
    gestore: 409,
    lettore: 'interrompe',
    motivo: 'contenuto-cambiato'
  },
  {
    nome: 'primo contenuto non fissato dello stesso studio (il gestore lo fisserebbe, il lettore no)',
    prep: { record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false, sopDicomdir: SOP_A }, discordante: GUASTO_DISCORDANTE, dati: costruisci({ sop: SOP_B }) },
    gestore: 200,
    lettore: 'serve'
  },
  {
    nome: 'primo contenuto già fissato, letto diverso',
    prep: { record: { sop: SOP_A, studio: STUDIO, paziente: 'PAZ1', fromHeader: false, sopDicomdir: SOP_A }, discordante: GUASTO_DISCORDANTE, primoFissato: SOP_A, dati: costruisci({ sop: SOP_B }) },
    gestore: 409,
    lettore: 'interrompe',
    motivo: 'contenuto-cambiato'
  },
  { nome: 'record senza SOP: passa qualunque SOP letto', prep: { record: { studio: ALTRO_STUDIO, paziente: 'PAZ9' } }, gestore: 200, lettore: 'serve' },
  {
    nome: 'SOP illeggibile con atteso (il gestore dà 422)',
    prep: { dati: costruisci({ sop: null }) },
    gestore: 422,
    lettore: 'non-rappresentabile'
  },
  {
    nome: 'disco cambiato dopo lo stat: si legge dallo stesso handle verificato',
    prep: { dopo: (x) => { x.disco.dopoStat = () => x.disco.file.set(FILE, { dev: 11, dati: costruisci({ sop: SOP_B }) }) } },
    gestore: 200,
    lettore: 'serve'
  },
  {
    nome: 'chiave revocata durante la lettura',
    prep: { dopo: (x) => { x.disco.dopoLettura = () => x.radici.delete(RADICE) } },
    gestore: 403,
    lettore: 'interrompe',
    motivo: 'radice-revocata'
  },
  {
    nome: 'studio chiuso durante la lettura',
    prep: { dopo: (x) => { x.disco.dopoLettura = () => x.reg.chiudiStudio(STUDIO, [], [K_A]) } },
    gestore: 403,
    lettore: 'interrompe',
    motivo: 'studio-chiuso'
  },
  {
    nome: 'studio chiuso a metà di un file grande (stream interrotto)',
    prep: {
      dati: costruisci({ lato: 1100 }),
      dopo: (x) => {
        let chiuso = false
        x.disco.dopoLettura = (pos) => {
          if (pos > MIB && !chiuso) {
            chiuso = true
            x.reg.chiudiStudio(STUDIO, [], [K_A])
          }
        }
      }
    },
    soglia: 1000,
    gestore: 'flusso-interrotto',
    lettore: 'interrompe',
    motivo: 'studio-chiuso'
  }
]

for (const sc of scenari) {
  caso(`parità: ${sc.nome}`, async () => {
    const g = await dalGestore(sc)
    assert.equal(g.stato, sc.gestore, 'stato del gestore sullo stesso scenario')
    // Il lettore gira su un banco suo, con il suo registro: il gestore ha scritto nel proprio.
    const b = banco(sc.prep)
    const prima = JSON.stringify([b.reg.attesa(K_A, FILE), b.apertura.primoContenuto.size, b.apertura.sopServiti.size])
    const e = await copia(b)
    assert.equal(classeDelLettore(e), sc.lettore, JSON.stringify({ ...e, r: undefined }))
    if (sc.motivo) assert.equal((e as { motivo?: string }).motivo, sc.motivo)
    // La parità: dove il gestore rifiuta (403, 409, stream interrotto) il lettore interrompe; dove serve, il lettore passa.
    if (g.stato === 403 || g.stato === 409 || g.stato === 'flusso-interrotto') assert.equal(e.esito, 'interruzione')
    if (g.stato === 200) assert.equal(e.esito, 'ok', 'dove il gestore serve, la guardia del lettore passa')
    // Il lettore non ha scritto nel suo registro.
    assert.equal(JSON.stringify([b.reg.attesa(K_A, FILE), b.apertura.primoContenuto.size, b.apertura.sopServiti.size]), prima)
    // Per un Part10 che il gestore serve, i byte copiati sono gli stessi che il gestore servirebbe.
    if (g.stato === 200 && e.esito === 'ok' && g.byte && e.lettura.part10) assert.ok(e.r.byte().equals(g.byte), 'stessi byte del gestore')
    // E nessun handle resta aperto, né dalla parte del gestore né da quella del lettore.
    assert.equal(b.disco.handleAperti, 0)
  })
}

caso('parità: la copia di un file senza preambolo ha il dataset del gestore dopo il meta completo', async () => {
  const raw = costruisci({ part10: false })
  const sc: ScenarioParita = { nome: '', prep: { dati: raw, record: STANDARD }, gestore: 200, lettore: 'serve' }
  const g = await dalGestore(sc)
  const e = okCopia(await copia(banco(sc.prep)))
  assert.ok((g.byte as Buffer).subarray((g.byte as Buffer).length - raw.length).equals(raw))
  assert.ok(e.r.byte().subarray(e.r.byte().length - raw.length).equals(raw))
})

// ---------------------------------------------------------------------------------------------
// 4. attendiPrecedenza

interface Contatori {
  rich: number
  avvii: number
  scan: number
  /** Istante dell'ultimo rilascio di una richiesta (come `ultimoRilascioDicomfs`). */
  ult: number
}

/** Un evento: all'istante `t` (quello programmato, anche se il campione arriva dopo) modifica i contatori. */
type Evento = [t: number, fn: (c: Contatori, t: number) => void]

/** Una richiesta che finisce: il contatore scende e l'istante del rilascio è quello dell'evento. */
const finisce = (c: Contatori, t: number): void => {
  c.rich = 0
  c.ult = t
}

function mondoFinto(eventi: Evento[] = [], inizio: Partial<Contatori> = {}): {
  c: Contatori
  segnali: SegnaliPrecedenza
  tempo: TempoPrecedenza
  ora: () => number
  attese: number[]
} {
  const c: Contatori = { rich: 0, avvii: 0, scan: 0, ult: -Infinity, ...inizio }
  let t = 0
  const attese: number[] = []
  const coda = [...eventi].sort((a, b) => a[0] - b[0])
  const applica = (): void => {
    while (coda.length > 0 && coda[0][0] <= t) {
      const [te, fn] = coda.shift()!
      fn(c, te)
    }
  }
  applica()
  return {
    c,
    ora: () => t,
    attese,
    segnali: {
      richiesteInVolo: () => c.rich,
      avviiInCorso: () => c.avvii,
      scansioniInCorso: () => c.scan,
      ultimoRilascioRichieste: () => c.ult
    },
    tempo: {
      adesso: () => t,
      attendi: async (ms) => {
        attese.push(ms)
        t += ms
        applica()
      }
    }
  }
}

const libera = (m: ReturnType<typeof mondoFinto>, annullo: () => boolean = () => false, inAttesa?: (a: boolean) => void) =>
  attendiPrecedenza(m.segnali, annullo, { tempo: m.tempo, inAttesa })

caso('precedenza: nessuna attività da molto tempo, si parte subito (0 ms, nessuna attesa)', async () => {
  for (const inizio of [{}, { ult: -1000 }, { ult: -250 }]) {
    const m = mondoFinto([], inizio)
    const visti: boolean[] = []
    assert.equal(await libera(m, () => false, (a) => visti.push(a)), 'libera', JSON.stringify(inizio))
    assert.equal(m.ora(), 0, `${JSON.stringify(inizio)}: nessun tempo speso`)
    assert.equal(m.attese.length, 0)
    assert.deepEqual(visti, [], 'e nessun messaggio sulla barra')
  }
})

caso('precedenza: l\'ultimo rilascio è di 100 ms fa, si aspetta i 150 ms che mancano (non 250)', async () => {
  const m = mondoFinto([], { ult: -100 })
  assert.equal(await libera(m), 'libera')
  assert.equal(m.ora(), 150)
  assert.deepEqual(m.attese, [25, 25, 25, 25, 25, 25])
  const n = mondoFinto([], { ult: -90 })
  assert.equal(await libera(n), 'libera')
  assert.equal(n.ora(), 160, 'l\'ultimo passo è quello che manca, 10 ms')
  assert.equal(n.attese[n.attese.length - 1], 10)
})

caso('precedenza: una richiesta nata e finita fra due campioni si vede dall\'istante del rilascio', async () => {
  const m = mondoFinto(
    [
      [5, (c) => (c.rich = 1)],
      [15, finisce]
    ],
    { ult: -225 }
  )
  assert.equal(await libera(m), 'libera')
  assert.equal(m.attese[0], 25, 'a 0 mancano 25 ms alla quiete')
  assert.equal(m.ora(), 265, 'campione a 25: richiesta già finita (rilascio a 15), la vede solo l\'istante: mancano 240; senza, si partiva a 25')
})

caso('precedenza: la richiesta nata e finita mentre mancava poco alla quiete rimanda la partenza', async () => {
  const m = mondoFinto(
    [
      [10, (c) => (c.rich = 1)],
      [20, finisce]
    ],
    { ult: -200 }
  )
  assert.equal(await libera(m), 'libera')
  assert.equal(m.ora(), 270, 'senza il rilascio si sarebbe partiti a 50')
})

caso('precedenza: ciascuno dei tre contatori ferma l\'attesa, finché non scende, e poi servono 250 ms', async () => {
  for (const chi of ['rich', 'avvii', 'scan'] as const) {
    const m = mondoFinto(
      [[100, chi === 'rich' ? finisce : (c) => (c[chi] = 0)]],
      { [chi]: 1 }
    )
    assert.equal(await libera(m), 'libera', chi)
    assert.equal(m.ora(), 350, `${chi}: 250 ms dopo che il contatore è sceso a 100`)
  }
})

caso('precedenza: avvii e scansioni non hanno un istante di fine: la finestra parte dal primo campione a zero', async () => {
  const m = mondoFinto([[110, (c) => (c.scan = 0)]], { scan: 1, ult: -5000 })
  assert.equal(await libera(m), 'libera')
  assert.equal(m.ora(), 375, 'sceso a 110, visto a 125: da lì 250 ms')
  // Il rilascio più recente di quell'istante comanda ancora: vale il massimo dei due.
  const n = mondoFinto(
    [
      [100, (c) => (c.avvii = 0)],
      [120, (c) => (c.ult = 120)]
    ],
    { avvii: 1 }
  )
  assert.equal(await libera(n), 'libera')
  assert.equal(n.ora(), 370, 'avvii a zero visti a 100, rilascio a 120: la finestra riparte da 120 e finisce a 370')
})

caso('precedenza: un contatore che risale durante l\'attesa riporta la finestra a zero', async () => {
  const m = mondoFinto(
    [
      [100, (c) => (c.rich = 1)],
      [125, finisce]
    ],
    { ult: -100 }
  )
  assert.equal(await libera(m), 'libera')
  assert.equal(m.ora(), 375, '250 ms dopo il rilascio di 125; senza la risalita si partiva a 150')
  const n = mondoFinto([[100, (c) => (c.scan = 1)], [150, (c) => (c.scan = 0)]], { ult: -100 })
  assert.equal(await libera(n), 'libera')
  assert.equal(n.ora(), 400, 'scansione vista fra 100 e 125, a zero dal campione di 150: 250 ms da lì')
})

caso('precedenza: l\'annullamento interrompe l\'attesa, anche prima del primo campione', async () => {
  const m = mondoFinto([], { rich: 1 })
  assert.equal(await libera(m, () => true), 'annullata')
  assert.equal(m.attese.length, 0, 'nessuna attesa: l\'annullo è controllato per primo')
  const v = mondoFinto()
  assert.equal(await libera(v, () => true), 'annullata', 'anche con la via libera')
  const n = mondoFinto([], { avvii: 1 })
  assert.equal(await libera(n, () => n.ora() >= 200), 'annullata')
  assert.equal(n.ora(), 200)
})

caso('precedenza: l\'annullamento durante la quiete vale anche lui', async () => {
  const m = mondoFinto([], { ult: -100 })
  assert.equal(await libera(m, () => m.ora() >= 100), 'annullata')
  assert.equal(m.ora(), 100)
})

caso('precedenza: la barra sa quando si sta aspettando le immagini (una notifica per attesa, true poi false)', async () => {
  const m = mondoFinto([[100, finisce]], { rich: 2 })
  const visti: boolean[] = []
  await libera(m, () => false, (a) => visti.push(a))
  assert.deepEqual(visti, [true, false])
  const q = mondoFinto([], { ult: -100 })
  const quiete: boolean[] = []
  await libera(q, () => false, (a) => quiete.push(a))
  assert.deepEqual(quiete, [true, false], 'anche solo la quiete da completare è un\'attesa')
  const o = mondoFinto([], { scan: 1 })
  const annullata: boolean[] = []
  await libera(o, () => o.ora() >= 50, (a) => annullata.push(a))
  assert.deepEqual(annullata, [true, false], 'anche annullata, la barra torna libera')
  const p = mondoFinto([], { scan: 1 })
  const prima: boolean[] = []
  await libera(p, () => true, (a) => prima.push(a))
  assert.deepEqual(prima, [], 'annullata prima di aspettare: nessun messaggio')
})

// ---------------------------------------------------------------------------------------------
// 5. richiesteInVolo (il vero `serviDicomfs`, su una cartella temporanea)

const radiceTmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'lastra-e2a-'))
const fileTmp = nodePath.join(radiceTmp, 'P1.dcm')
fs.writeFileSync(fileTmp, dicom(SOP_A, 400, true, { studio: STUDIO, paziente: 'PAZ1' }))
let contatoreChiavi = 0

function nuovaApertura(): { chiave: string; apertura: Apertura; radici: Set<string> } {
  const chiave = `scan-0f3c2a10-aaaa-4bbb-8ccc-0000000e${String(++contatoreChiavi).padStart(4, '0')}`
  aperture.registra(chiave, radiceTmp, fs.statSync(radiceTmp).dev)
  aperture.registraIstanze(chiave, [{ filePath: fileTmp, sopInstanceUID: SOP_A, studyInstanceUID: STUDIO, patientId: 'PAZ1' }])
  return { chiave, apertura: aperture.get(chiave) as Apertura, radici: new Set([radiceTmp]) }
}

async function conStreaming<T>(fn: () => Promise<T>): Promise<T> {
  // `provaServizio.soglia` ha effetto solo con DVIEW_AUTORUN (i cancelli, senza cancelli accesi, non fermano niente).
  const prima = process.env.DVIEW_AUTORUN
  process.env.DVIEW_AUTORUN = '1'
  provaServizio.soglia = 64 * 1024
  try {
    return await fn()
  } finally {
    provaServizio.soglia = 0
    if (prima === undefined) delete process.env.DVIEW_AUTORUN
    else process.env.DVIEW_AUTORUN = prima
  }
}

caso('richiesteInVolo: sale all\'ingresso di serviDicomfs (nello stesso tratto sincrono) e scende alla fine del corpo', async () => {
  const k = nuovaApertura()
  assert.equal(richiesteInVolo(), 0)
  const p = serviDicomfs(k.chiave, fileTmp, k.apertura, k.radici)
  assert.equal(richiesteInVolo(), 1, 'su prima di qualunque await')
  const res = await p
  assert.equal(res.status, 200)
  assert.equal(richiesteInVolo(), 1, 'la risposta c\'è ma il corpo non è stato letto')
  const corpo = Buffer.from(await res.arrayBuffer())
  assert.ok(corpo.length > 300000)
  assert.equal(richiesteInVolo(), 0)
})

caso('richiesteInVolo: corpo a stream (file grande) finito: una discesa sola', async () => {
  await conStreaming(async () => {
    const k = nuovaApertura()
    const altra = nuovaApertura()
    const lunga = serviDicomfs(altra.chiave, fileTmp, altra.apertura, altra.radici)
    const res = await serviDicomfs(k.chiave, fileTmp, k.apertura, k.radici)
    assert.equal(richiesteInVolo(), 2)
    const lettore = res.body!.getReader()
    let n = 0
    for (;;) {
      const { done, value } = await lettore.read()
      if (done) break
      n += value.length
    }
    assert.ok(n > 300000)
    assert.equal(richiesteInVolo(), 1, 'scesa una volta sola: l\'altra richiesta è ancora in volo')
    await (await lunga).arrayBuffer()
    assert.equal(richiesteInVolo(), 0)
  })
})

caso('richiesteInVolo: corpo annullato a metà: scende subito, e l\'annullamento arriva alla sorgente (handle chiuso)', async () => {
  await conStreaming(async () => {
    const k = nuovaApertura()
    const res = await serviDicomfs(k.chiave, fileTmp, k.apertura, k.radici)
    const lettore = res.body!.getReader()
    const primo = await lettore.read()
    assert.equal(primo.done, false)
    assert.equal(richiesteInVolo(), 1)
    const annullo = lettore.cancel('prova')
    assert.equal(richiesteInVolo(), 0, 'scende subito, senza aspettare la sorgente')
    await annullo
    assert.equal(richiesteInVolo(), 0)
  })
})

caso('richiesteInVolo: corpo che va in errore (chiave revocata a stream aperto): scende una volta, l\'errore arriva a chi legge', async () => {
  await conStreaming(async () => {
    const k = nuovaApertura()
    const res = await serviDicomfs(k.chiave, fileTmp, k.apertura, k.radici)
    const lettore = res.body!.getReader()
    await lettore.read()
    assert.equal(richiesteInVolo(), 1)
    aperture.revocaRadice(radiceTmp)
    await assert.rejects(async () => {
      for (;;) {
        const { done } = await lettore.read()
        if (done) return
      }
    })
    assert.equal(richiesteInVolo(), 0)
  })
})

caso('richiesteInVolo: risposta di rifiuto (403 col suo corpo breve): sale e scende, nessun residuo', async () => {
  const k = nuovaApertura()
  const res = await serviDicomfs(k.chiave, fileTmp, k.apertura, new Set<string>())
  assert.equal(res.status, 403)
  await res.arrayBuffer()
  assert.equal(richiesteInVolo(), 0)
})

caso('richiesteInVolo: se serveDicomFile rigetta, la richiesta scende comunque', async () => {
  const k = nuovaApertura()
  // Radici non iterabili: `consenti` lancia dentro il gestore, nel ricontrollo della chiave.
  await assert.rejects(serviDicomfs(k.chiave, fileTmp, k.apertura, null as never))
  assert.equal(richiesteInVolo(), 0)
})

caso('ultimoRilascioDicomfs: -Infinity se mai, poi l\'istante di ogni discesa (fine corpo, annullamento, errore, rifiuto, rigetto)', async () => {
  let t = 1000
  impostaOrologioDicomfs(() => t)
  try {
    assert.equal(ultimoRilascioDicomfs(), -Infinity)
    const k = nuovaApertura()
    // Su una salita l'istante non cambia: conta la discesa.
    const p = serviDicomfs(k.chiave, fileTmp, k.apertura, k.radici)
    assert.equal(richiesteInVolo(), 1)
    assert.equal(ultimoRilascioDicomfs(), -Infinity, 'la salita non tocca l\'istante')
    t = 1100
    const res = await p
    await res.arrayBuffer()
    assert.equal(ultimoRilascioDicomfs(), 1100, 'fine del corpo')
    await conStreaming(async () => {
      const k2 = nuovaApertura()
      const r2 = await serviDicomfs(k2.chiave, fileTmp, k2.apertura, k2.radici)
      const lettore = r2.body!.getReader()
      await lettore.read()
      t = 1200
      assert.equal(ultimoRilascioDicomfs(), 1100, 'in volo: ancora quello vecchio')
      const annullo = lettore.cancel('prova')
      assert.equal(ultimoRilascioDicomfs(), 1200, 'annullamento: subito')
      await annullo
      t = 1300
      const k3 = nuovaApertura()
      const r3 = await serviDicomfs(k3.chiave, fileTmp, k3.apertura, k3.radici)
      const l3 = r3.body!.getReader()
      await l3.read()
      t = 1400
      aperture.revocaRadice(radiceTmp)
      await assert.rejects(async () => {
        for (;;) {
          const { done } = await l3.read()
          if (done) return
        }
      })
    })
    assert.equal(ultimoRilascioDicomfs(), 1400, 'errore a stream aperto')
    t = 1500
    const k4 = nuovaApertura()
    await assert.rejects(serviDicomfs(k4.chiave, fileTmp, k4.apertura, null as never))
    assert.equal(ultimoRilascioDicomfs(), 1500, 'rigetto')
    t = 1600
    const k5 = nuovaApertura()
    const r5 = await serviDicomfs(k5.chiave, fileTmp, k5.apertura, new Set<string>())
    assert.equal(r5.status, 403)
    await r5.arrayBuffer()
    assert.equal(ultimoRilascioDicomfs(), 1600, 'rifiuto col suo corpo breve')
    impostaOrologioDicomfs(() => t)
    assert.equal(ultimoRilascioDicomfs(), -Infinity, 'reimpostare l\'orologio azzera l\'istante')
  } finally {
    impostaOrologioDicomfs()
  }
})

caso('avvolgiRilascio: senza corpo scende subito, con stato e intestazioni intatti', () => {
  let rilasci = 0
  const res = avvolgiRilascio(new Response(null, { status: 204, headers: { 'X-Prova': '1' } }), () => rilasci++)
  assert.equal(rilasci, 1)
  assert.equal(res.status, 204)
  assert.equal(res.headers.get('X-Prova'), '1')
})

caso('avvolgiRilascio: stato, intestazioni e byte della risposta si conservano; rilascio alla fine', async () => {
  let rilasci = 0
  const res = avvolgiRilascio(new Response('contenuto', { status: 200, headers: { 'Content-Length': '9', 'X-Prova': '1' } }), () => rilasci++)
  assert.equal(rilasci, 0)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Length'), '9')
  assert.equal(res.headers.get('X-Prova'), '1')
  assert.equal(await res.text(), 'contenuto')
  assert.equal(rilasci, 1)
})

caso('avvolgiRilascio: un annullamento mentre una lettura è in attesa rilascia una volta sola (annullo e fine corpo non si sommano)', async () => {
  let rilasci = 0
  let sblocca: () => void = () => undefined
  const bloccata = new Promise<void>((r) => (sblocca = r))
  const sorgente = new ReadableStream<Uint8Array>({
    async pull(c) {
      await bloccata
      c.close()
    },
    cancel() {
      sblocca()
    }
  })
  const res = avvolgiRilascio(new Response(sorgente), () => rilasci++)
  const lettore = res.body!.getReader()
  const lettura = lettore.read() // in attesa sulla sorgente
  await sleep(10)
  await lettore.cancel()
  await lettura.catch(() => undefined)
  await sleep(10)
  assert.equal(rilasci, 1)
})

caso('avvolgiRilascio: un errore della sorgente rilascia una volta e arriva a chi legge', async () => {
  let rilasci = 0
  const sorgente = new ReadableStream<Uint8Array>({
    pull(c) {
      c.error(new Error('guasto'))
    }
  })
  const res = avvolgiRilascio(new Response(sorgente), () => rilasci++)
  await assert.rejects(res.arrayBuffer(), /guasto/)
  assert.equal(rilasci, 1)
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
fs.rmSync(radiceTmp, { recursive: true, force: true })
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
