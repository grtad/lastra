// Test dell'impronta degli imageId (src/shared/impronta.ts): FNV-1a a 64 bit.
// Logica pura: i vettori sono quelli pubblicati dagli autori dell'algoritmo.
import assert from 'node:assert/strict'
import { improntaDi, improntaIdBase } from '../src/shared/impronta'

type Caso = [name: string, fn: () => void]
const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}

test('vettori pubblicati di FNV-1a a 64 bit', () => {
  assert.equal(improntaIdBase(''), 'cbf29ce484222325')
  assert.equal(improntaIdBase('a'), 'af63dc4c8601ec8c')
  assert.equal(improntaIdBase('foobar'), '85944171f73967e8')
})

test('sedici cifre esadecimali minuscole, anche con gli zeri iniziali', () => {
  for (const s of ['', 'a', 'foobar', 'wadouri:dicomfs://k/x%2Fy.dcm', 'è']) {
    assert.match(improntaIdBase(s), /^[0-9a-f]{16}$/, s)
  }
  // Un'impronta che comincia per zero: cercata fra molti input, deve restare lunga 16.
  let trovata = false
  for (let i = 0; i < 5000 && !trovata; i++) {
    const h = improntaIdBase(`id-${i}`)
    if (h.startsWith('0')) {
      assert.equal(h.length, 16)
      trovata = true
    }
  }
  assert.ok(trovata, 'nessuna impronta con lo zero iniziale fra 5000 id: il caso non è stato provato')
})

test('si calcola sui byte UTF-8, non sui caratteri', () => {
  // «è» sono due byte (c3 a8): FNV-1a a mano sui due byte.
  let h = 0xcbf29ce484222325n
  for (const b of [0xc3, 0xa8]) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  assert.equal(improntaIdBase('è'), h.toString(16).padStart(16, '0'))
  // Un carattere fuori dal piano base (quattro byte) non collassa su un solo codice.
  assert.notEqual(improntaIdBase('\u{1F600}'), improntaIdBase('\u{1F601}'))
})

test('?frame=3 e l\'id senza frame danno la stessa impronta; id diversi no', () => {
  const base = 'wadouri:dicomfs://chiave-1/DICOM%2FP1%2FI1'
  assert.equal(improntaDi(`${base}?frame=3`), improntaDi(base))
  assert.equal(improntaDi(`${base}?frame=12`), improntaIdBase(base))
  assert.notEqual(improntaDi(base), improntaDi('wadouri:dicomfs://chiave-1/DICOM%2FP1%2FI2'))
  // La chiave di scansione fa parte dell'id: stesso percorso, altra apertura, altra impronta.
  assert.notEqual(improntaDi(base), improntaDi('wadouri:dicomfs://chiave-2/DICOM%2FP1%2FI1'))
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
