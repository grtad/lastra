// Meta-gruppo completo e rappresentabilità. `wrapAsPart10` non si tocca (i
// suoi byte li vede l'autorun); `wrapAsPart10Completo` è la nuova, riletta con dicom-parser e con un
// camminatore di byte indipendente.
import assert from 'node:assert/strict'
import dicomParser from 'dicom-parser'
import {
  UID_IMPLEMENTAZIONE_LASTRA,
  VERSIONE_IMPLEMENTAZIONE_LASTRA,
  parseHeaderless,
  valutaRappresentabilita,
  wrapAsPart10,
  wrapAsPart10Completo
} from '../src/main/headerless-dicom'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const caso = (nome: string, fn: () => void): void => void casi.push([nome, fn])

const CT = '1.2.840.10008.5.1.4.1.1.2'
const SOP = '1.2.826.0.1.3680043.9999.41.7'
const EXPL = '1.2.840.10008.1.2.1'
const IMPL = '1.2.840.10008.1.2'

// -- costruttori di byte --------------------------------------------------------------------------

function pad(vr: string, v: string): Buffer {
  const b = Buffer.from(v, 'latin1')
  return b.length % 2 === 0 ? b : Buffer.concat([b, Buffer.from(vr === 'UI' ? [0] : [0x20])])
}
function esplicito(g: number, e: number, vr: string, valore: Buffer | string): Buffer {
  const v = typeof valore === 'string' ? pad(vr, valore) : valore
  const h = Buffer.alloc(8)
  h.writeUInt16LE(g, 0)
  h.writeUInt16LE(e, 2)
  h.write(vr, 4, 2, 'ascii')
  h.writeUInt16LE(v.length, 6)
  return Buffer.concat([h, v])
}
function implicito(g: number, e: number, valore: Buffer | string): Buffer {
  const v = typeof valore === 'string' ? pad('LO', valore) : valore
  const h = Buffer.alloc(8)
  h.writeUInt16LE(g, 0)
  h.writeUInt16LE(e, 2)
  h.writeUInt32LE(v.length, 4)
  return Buffer.concat([h, v])
}
const us = (n: number): Buffer => Buffer.from([n & 0xff, n >> 8])

interface Dati {
  classe?: string
  sop?: string
  paziente?: string
  studio?: string
}

/** Dataset grezzo (senza meta) con righe e colonne perché `parseHeaderless` lo trovi plausibile. */
function datasetGrezzo(d: Dati, esplicitoVR: boolean): Buffer {
  const el = (g: number, e: number, vr: string, v: Buffer | string): Buffer => (esplicitoVR ? esplicito(g, e, vr, v) : implicito(g, e, v))
  const parti: Buffer[] = []
  if (d.classe !== undefined) parti.push(el(0x0008, 0x0016, 'UI', d.classe))
  if (d.sop !== undefined) parti.push(el(0x0008, 0x0018, 'UI', d.sop))
  if (d.paziente !== undefined) parti.push(el(0x0010, 0x0020, 'LO', d.paziente))
  if (d.studio !== undefined) parti.push(el(0x0020, 0x000d, 'UI', d.studio))
  parti.push(el(0x0028, 0x0010, 'US', us(2)), el(0x0028, 0x0011, 'US', us(2)))
  return Buffer.concat(parti)
}

interface MetaOpz {
  senza?: number[] // elementi (gruppo 0002) da omettere
  classe?: string
  istanza?: string
}
/** Un Part10 Explicit VR LE con il meta-gruppo scelto (senza 0002,0001 né 0002,0012) e il dataset di `d`. */
function part10(d: Dati, m: MetaOpz = {}): Buffer {
  const el = (e: number, vr: string, v: string): Buffer | null => (m.senza?.includes(e) ? null : esplicito(0x0002, e, vr, v))
  const resto = Buffer.concat(
    [
      el(0x0002, 'UI', m.classe ?? d.classe ?? CT),
      el(0x0003, 'UI', m.istanza ?? d.sop ?? SOP),
      el(0x0010, 'UI', EXPL)
    ].filter((x): x is Buffer => x !== null)
  )
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(resto.length, 0)
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), esplicito(0x0002, 0x0000, 'UL', gl), resto, datasetGrezzo(d, true)])
}

/** Cammina il meta-gruppo di `buf` byte per byte: [tag, vr, valore] di ogni elemento del gruppo 0002. */
function cammina(buf: Buffer): { elementi: Array<{ e: number; vr: string; valore: Buffer; lunghezzaHeader: number }>; fine: number } {
  assert.equal(buf.toString('latin1', 128, 132), 'DICM')
  let pos = 132
  const elementi: Array<{ e: number; vr: string; valore: Buffer; lunghezzaHeader: number }> = []
  while (pos < buf.length && buf.readUInt16LE(pos) === 0x0002) {
    const e = buf.readUInt16LE(pos + 2)
    const vr = buf.toString('ascii', pos + 4, pos + 6)
    const lungo = ['OB', 'OW', 'OF', 'SQ', 'UT', 'UN'].includes(vr)
    const lunghezza = lungo ? buf.readUInt32LE(pos + 8) : buf.readUInt16LE(pos + 6)
    const header = lungo ? 12 : 8
    elementi.push({ e, vr, valore: buf.subarray(pos + header, pos + header + lunghezza), lunghezzaHeader: header })
    pos += header + lunghezza
  }
  return { elementi, fine: pos }
}

// -- wrapAsPart10Completo -------------------------------------------------------------------------

for (const [nome, ts, esplicitoVR] of [['Implicit VR Little Endian', IMPL, false], ['Explicit VR Little Endian', EXPL, true]] as const) {
  const raw = datasetGrezzo({ classe: CT, sop: SOP, paziente: 'TEST-8', studio: '1.2.3.4' }, esplicitoVR)

  caso(`completo (${nome}): preambolo a zero, DICM, poi il meta-gruppo, poi il dataset intatto byte per byte (I9)`, () => {
    const out = wrapAsPart10Completo(raw, ts, CT, SOP)
    assert.ok(out.subarray(0, 128).every((b) => b === 0))
    assert.equal(out.toString('latin1', 128, 132), 'DICM')
    const { fine } = cammina(out)
    assert.equal(fine, out.length - raw.length, 'il gruppo 0002 finisce dove comincia il dataset')
    assert.ok(out.subarray(fine).equals(raw), 'il dataset esce identico')
  })

  caso(`completo (${nome}): tag in ordine crescente, VR giuste, versione 00 01 con header da 12 byte`, () => {
    const { elementi } = cammina(wrapAsPart10Completo(raw, ts, CT, SOP))
    assert.deepEqual(elementi.map((x) => x.e), [0x0000, 0x0001, 0x0002, 0x0003, 0x0010, 0x0012, 0x0013])
    assert.deepEqual(elementi.map((x) => x.vr), ['UL', 'OB', 'UI', 'UI', 'UI', 'UI', 'SH'])
    const versione = elementi[1]
    assert.equal(versione.lunghezzaHeader, 12)
    assert.deepEqual([...versione.valore], [0x00, 0x01])
  })

  caso(`completo (${nome}): la lunghezza di gruppo è esatta (somma dei byte dei sei elementi che seguono)`, () => {
    const out = wrapAsPart10Completo(raw, ts, CT, SOP)
    const { elementi, fine } = cammina(out)
    const dichiarata = elementi[0].valore.readUInt32LE(0)
    const dopoLunghezza = 132 + 8 + 4
    assert.equal(dichiarata, fine - dopoLunghezza)
    assert.equal(
      dichiarata,
      elementi.slice(1).reduce((s, x) => s + x.lunghezzaHeader + x.valore.length, 0)
    )
  })

  caso(`completo (${nome}): i valori: classe e istanza dal dataset, transfer syntax, UID d'implementazione e versione di Lastra`, () => {
    const { elementi } = cammina(wrapAsPart10Completo(raw, ts, CT, SOP))
    const v = (e: number): string => elementi.find((x) => x.e === e)!.valore.toString('latin1').replace(/[\0 ]+$/, '')
    assert.equal(v(0x0002), CT)
    assert.equal(v(0x0003), SOP)
    assert.equal(v(0x0010), ts)
    assert.equal(v(0x0012), UID_IMPLEMENTAZIONE_LASTRA)
    assert.equal(v(0x0013), 'LASTRA_139')
    assert.equal(VERSIONE_IMPLEMENTAZIONE_LASTRA, 'LASTRA_139')
    for (const x of elementi) assert.equal(x.valore.length % 2, 0, `lunghezza pari per ${x.e.toString(16)}`)
  })

  caso(`completo (${nome}): dicom-parser rilegge meta e dataset e la rappresentabilità è piena`, () => {
    const out = wrapAsPart10Completo(raw, ts, CT, SOP)
    const ds = dicomParser.parseDicom(out)
    assert.equal(ds.string('x00020002'), CT)
    assert.equal(ds.string('x00020003'), SOP)
    assert.equal(ds.string('x00020010'), ts)
    assert.equal(ds.string('x00020012'), UID_IMPLEMENTAZIONE_LASTRA)
    assert.equal(ds.string('x00020013'), 'LASTRA_139')
    assert.equal(ds.string('x00080018'), SOP)
    assert.equal(ds.string('x00100020'), 'TEST-8')
    assert.equal(ds.uint16('x00280010'), 2)
    assert.deepEqual(valutaRappresentabilita(out, true), { rappresentabile: true, sopClassUID: CT, sopInstanceUID: SOP, transferSyntax: ts })
  })

  caso(`completo (${nome}): il grezzo di partenza è letto da parseHeaderless e la rappresentabilità del grezzo è piena`, () => {
    const h = parseHeaderless(raw)
    assert.ok(h)
    assert.equal(h.transferSyntax, ts)
    assert.deepEqual(valutaRappresentabilita(raw, false, h), { rappresentabile: true, sopClassUID: CT, sopInstanceUID: SOP, transferSyntax: ts })
  })
}

caso('completo: UID d\'implementazione in radice 2.25, forma valida, al più 64 caratteri', () => {
  assert.match(UID_IMPLEMENTAZIONE_LASTRA, /^2\.25\.[1-9][0-9]*$/)
  assert.ok(UID_IMPLEMENTAZIONE_LASTRA.length <= 64)
})

caso('completo: un UID di lunghezza dispari è riempito con NUL, uno pari no', () => {
  const dispari = '1.2.3' // 5 caratteri
  const pari = '1.2.34' // 6
  const { elementi } = cammina(wrapAsPart10Completo(Buffer.alloc(0), EXPL, dispari, pari))
  assert.deepEqual([...elementi.find((x) => x.e === 0x0002)!.valore], [...Buffer.from('1.2.3\0', 'latin1')])
  assert.deepEqual([...elementi.find((x) => x.e === 0x0003)!.valore], [...Buffer.from('1.2.34', 'latin1')])
})

caso('completo: un UID vuoto, troppo lungo o con caratteri non ammessi lancia invece di scrivere un file sbagliato', () => {
  for (const uid of ['', '1.2.x', '1.2 3', '1'.repeat(65), '1.2.3\0']) {
    assert.throws(() => wrapAsPart10Completo(Buffer.alloc(0), EXPL, uid, SOP), RangeError, JSON.stringify(uid))
    assert.throws(() => wrapAsPart10Completo(Buffer.alloc(0), EXPL, CT, uid), RangeError)
    assert.throws(() => wrapAsPart10Completo(Buffer.alloc(0), uid, CT, SOP), RangeError)
  }
})

// -- wrapAsPart10 (l'esistente) non cambia ---------------------------------------------------------

caso('wrapAsPart10: i byte sono quelli del meta-gruppo minimo (0002,0000 e 0002,0010), come prima', () => {
  const raw = datasetGrezzo({ classe: CT, sop: SOP }, false)
  const out = wrapAsPart10(raw, IMPL)
  const ts = Buffer.concat([Buffer.from([2, 0, 0x10, 0, 0x55, 0x49, 18, 0]), Buffer.from(`${IMPL}\0`, 'latin1')])
  const gl = Buffer.from([2, 0, 0, 0, 0x55, 0x4c, 4, 0, ts.length, 0, 0, 0])
  const atteso = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), gl, ts, raw])
  assert.ok(out.equals(atteso))
})

caso('wrapAsPart10: il suo output è un meta-gruppo monco per D3 (niente 0002,0002 e 0002,0003)', () => {
  const raw = datasetGrezzo({ classe: CT, sop: SOP }, false)
  assert.deepEqual(valutaRappresentabilita(wrapAsPart10(raw, IMPL), true), { rappresentabile: false, motivo: 'meta-monco' })
})

// -- rappresentabilità -----------------------------------------------------------------------------

caso('Part10 con meta senza (0002,0001), (0002,0012) e (0002,0013): rappresentabile (si esige solo ciò che serve al DICOMDIR)', () => {
  assert.equal(valutaRappresentabilita(part10({ classe: CT, sop: SOP }), true).rappresentabile, true)
})

for (const [nome, senza] of [['(0002,0002)', 0x0002], ['(0002,0003)', 0x0003], ['(0002,0010)', 0x0010]] as const) {
  caso(`Part10 senza ${nome}: non rappresentabile (meta-monco)`, () => {
    assert.deepEqual(valutaRappresentabilita(part10({ classe: CT, sop: SOP }, { senza: [senza] }), true), { rappresentabile: false, motivo: 'meta-monco' })
  })
}

caso('Part10 con (0002,0002) diversa da (0008,0016): non rappresentabile (meta-discordante)', () => {
  assert.deepEqual(valutaRappresentabilita(part10({ classe: CT, sop: SOP }, { classe: '1.2.840.10008.5.1.4.1.1.4' }), true), { rappresentabile: false, motivo: 'meta-discordante' })
})

caso('Part10 con (0002,0003) diversa da (0008,0018): non rappresentabile (meta-discordante)', () => {
  assert.deepEqual(valutaRappresentabilita(part10({ classe: CT, sop: SOP }, { istanza: SOP + '9' }), true), { rappresentabile: false, motivo: 'meta-discordante' })
})

caso('Part10 senza (0008,0016) o senza (0008,0018) nel dataset: non rappresentabile, qualunque sia il meta', () => {
  assert.deepEqual(valutaRappresentabilita(part10({ sop: SOP }), true), { rappresentabile: false, motivo: 'senza-sop-class' })
  assert.deepEqual(valutaRappresentabilita(part10({ classe: CT }), true), { rappresentabile: false, motivo: 'senza-sop-instance' })
})

caso('grezzo senza (0008,0016) o senza (0008,0018): non rappresentabile (non si può scrivere il meta)', () => {
  const solaIstanza = datasetGrezzo({ sop: SOP }, false)
  const solaClasse = datasetGrezzo({ classe: CT }, false)
  assert.deepEqual(valutaRappresentabilita(solaIstanza, false, parseHeaderless(solaIstanza)), { rappresentabile: false, motivo: 'senza-sop-class' })
  assert.deepEqual(valutaRappresentabilita(solaClasse, false, parseHeaderless(solaClasse)), { rappresentabile: false, motivo: 'senza-sop-instance' })
})

caso('identità illeggibile: un grezzo che non è un DICOM, un Part10 troncato', () => {
  assert.deepEqual(valutaRappresentabilita(Buffer.from('non un dicom'), false, parseHeaderless(Buffer.from('non un dicom'))), { rappresentabile: false, motivo: 'identita-illeggibile' })
  assert.deepEqual(valutaRappresentabilita(Buffer.from('non un dicom'), false, null), { rappresentabile: false, motivo: 'identita-illeggibile' })
  const troncato = part10({ classe: CT, sop: SOP }).subarray(0, 150)
  assert.deepEqual(valutaRappresentabilita(troncato, true), { rappresentabile: false, motivo: 'identita-illeggibile' })
})

caso('(0008,0016) o (0008,0018) di soli spazi o NUL valgono assenti', () => {
  assert.deepEqual(valutaRappresentabilita(part10({ classe: '  ', sop: SOP }, { senza: [] }), true), { rappresentabile: false, motivo: 'senza-sop-class' })
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (error) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(error as Error).stack ?? (error as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
