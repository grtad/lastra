// Test della riga «data di nascita · età» (src/renderer/src/ui/format.ts).
// Logica pura: l'età è quella alla data dello studio, contata sulle stringhe DICOM AAAAMMGG.
import assert from 'node:assert/strict'
import { etaAlloStudio, rigaNascita } from '../src/renderer/src/ui/format'

type Caso = [name: string, fn: () => void]
const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}

test('compleanno raggiunto, non raggiunto e cadente il giorno dello studio', () => {
  assert.equal(rigaNascita('19580312', '20261104', false), '12/03/1958 · 68 anni')
  assert.equal(rigaNascita('19581212', '20261104', false), '12/12/1958 · 67 anni')
  assert.equal(rigaNascita('19581104', '20261104', false), '04/11/1958 · 68 anni')
  assert.equal(rigaNascita('19581105', '20261104', false), '05/11/1958 · 67 anni')
})

test('nato il 29 febbraio: in un anno non bisestile compie gli anni il 1° marzo', () => {
  assert.equal(etaAlloStudio('20000229', '20260228'), '25 anni')
  assert.equal(etaAlloStudio('20000229', '20260301'), '26 anni')
  assert.equal(etaAlloStudio('20000229', '20280229'), '28 anni') // anno bisestile: il giorno esiste
})

test('sotto i 2 anni si conta in mesi, sotto il mese in giorni', () => {
  assert.equal(etaAlloStudio('20241210', '20261109'), '22 mesi') // 1 anno e 11 mesi meno un giorno
  assert.equal(etaAlloStudio('20241210', '20261110'), '23 mesi') // 1 anno e 11 mesi
  assert.equal(etaAlloStudio('20241110', '20261109'), '23 mesi') // il giorno prima dei 2 anni
  assert.equal(etaAlloStudio('20241110', '20261110'), '2 anni')
  assert.equal(etaAlloStudio('20260801', '20261104'), '3 mesi')
  assert.equal(etaAlloStudio('20261023', '20261104'), '12 giorni')
  assert.equal(etaAlloStudio('20251104', '20261104'), '12 mesi') // un anno esatto: mesi, non «1 anno»
})

test('singolare', () => {
  assert.equal(etaAlloStudio('20261004', '20261104'), '1 mese')
  assert.equal(etaAlloStudio('20261103', '20261104'), '1 giorno')
})

test('mesi e giorni a cavallo di mesi di lunghezza diversa e di un anno', () => {
  assert.equal(etaAlloStudio('20260131', '20260228'), '28 giorni') // febbraio non ha il 31
  assert.equal(etaAlloStudio('20260131', '20260301'), '1 mese')
  assert.equal(etaAlloStudio('20251220', '20260105'), '16 giorni')
  assert.equal(etaAlloStudio('20251220', '20260120'), '1 mese')
})

test('nato il giorno dello studio', () => {
  assert.equal(rigaNascita('20261104', '20261104', false), '04/11/2026 · 0 giorni')
})

test('nascita dopo lo studio e oltre 120 anni: resta la sola data', () => {
  for (const raw of [true, false]) {
    assert.equal(rigaNascita('20270101', '20261104', raw), '01/01/2027')
    assert.equal(rigaNascita('19000101', '20261104', raw), '01/01/1900') // segnaposto degli anonimizzati
  }
  assert.equal(etaAlloStudio('19061104', '20261104'), '120 anni') // il limite è compreso
  assert.equal(etaAlloStudio('19061103', '20261104'), '120 anni')
  assert.equal(etaAlloStudio('19051104', '20261104'), null)
})

test('nascita non valida: nascosta in sidebar, grezza nell\'overlay, mai un\'età', () => {
  for (const cattiva of ['00000000', '19701301', '19700231', '1970', '1970-01-01', '197001011', 'ABCDEFGH']) {
    assert.equal(rigaNascita(cattiva, '20261104', false), '', cattiva)
    assert.equal(rigaNascita(cattiva, '20261104', true), cattiva, cattiva)
    assert.equal(etaAlloStudio(cattiva, '20261104'), null, cattiva)
  }
})

test('studio assente o non valido: la sola data di nascita', () => {
  for (const raw of [true, false]) {
    assert.equal(rigaNascita('19700101', undefined, raw), '01/01/1970')
    assert.equal(rigaNascita('19700101', '', raw), '01/01/1970')
    assert.equal(rigaNascita('19700101', '2026', raw), '01/01/1970')
    assert.equal(rigaNascita('19700101', '20261340', raw), '01/01/1970')
  }
})

test('nascita assente: nessuna riga', () => {
  for (const raw of [true, false]) {
    assert.equal(rigaNascita(undefined, '20261104', raw), '')
    assert.equal(rigaNascita('', '20261104', raw), '')
  }
})

test('i dati di prova: nato il 1° gennaio 1970, studi del 2026', () => {
  assert.equal(rigaNascita('19700101', '20260615', true), '01/01/1970 · 56 anni')
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(err as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
