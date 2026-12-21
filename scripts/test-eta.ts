// Test della logica pura di stima del tempo rimanente (src/renderer/src/ui/eta.ts).
// Tutto il tempo è simulato (i test passano `now` a mano): nessun sleep vero, esecuzione
// istantanea.
import assert from 'node:assert/strict'
import { createEtaState, formatEta, updateEta, type EtaState } from '../src/renderer/src/ui/eta'

type Caso = [name: string, fn: () => void]

const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}

/** Applica una sequenza di campioni (t, scanned) a uno stimatore fresco e restituisce, per
 *  ciascun campione, la stima mostrata (null se il cancello è ancora chiuso). La sessione parte
 *  sempre da t=0 (i campioni portano già tempi assoluti dall'inizio scansione): farla partire
 *  dal primo campione sposterebbe l'origine del ritardo dei 3s e falserebbe il test. */
function simula(
  campioni: Array<{ t: number; scanned: number; total: number | null }>
): Array<number | null> {
  let eta: EtaState = createEtaState(0)
  const risultati: Array<number | null> = []
  for (const { t, scanned, total } of campioni) {
    const { state, etaMs } = updateEta(eta, t, scanned, total)
    eta = state
    risultati.push(etaMs)
  }
  return risultati
}

// ---------------------------------------------------------------------------------------------
test('formatEta: le tre grane richieste dalla specifica', () => {
  assert.equal(formatEta(5_000), 'meno di 10 s')
  assert.equal(formatEta(9_999), 'meno di 10 s')
  assert.equal(formatEta(42_000), 'circa 40 s')
  assert.equal(formatEta(54_000), 'circa 50 s')
  assert.equal(formatEta(59_000), 'circa 1 min') // mai "circa 60 s"
  assert.equal(formatEta(125_000), 'circa 2 min')
  assert.equal(formatEta(3_600_000), 'circa 60 min')
})

// ---------------------------------------------------------------------------------------------
test('nessuna stima prima di 3 secondi, anche con frazione già alta', () => {
  const risultati = simula([
    { t: 500, scanned: 50, total: 1000 }, // 5% ma elapsed=500ms
    { t: 2_500, scanned: 300, total: 1000 }, // 30% ma elapsed=2500ms
    { t: 3_200, scanned: 320, total: 1000 } // elapsed=3200ms, 32% → qui deve sbloccarsi
  ])
  assert.equal(risultati[0], null, 'sotto i 3s deve restare null anche al 5%')
  assert.equal(risultati[1], null, 'sotto i 3s deve restare null anche al 30%')
  assert.notEqual(risultati[2], null, 'oltre i 3s e oltre il 5% la stima deve comparire')
})

// ---------------------------------------------------------------------------------------------
test('nessuna stima sotto il 5% dei file, anche dopo 3 secondi', () => {
  const risultati = simula([
    { t: 4_000, scanned: 1_000, total: 100_000 }, // elapsed ok, ma 1%
    { t: 6_000, scanned: 6_000, total: 100_000 } // 6% → qui deve sbloccarsi
  ])
  assert.equal(risultati[0], null, 'sotto il 5% deve restare null anche oltre i 3s')
  assert.notEqual(risultati[1], null, 'oltre il 5% e oltre i 3s la stima deve comparire')
})

// ---------------------------------------------------------------------------------------------
test('ritmo costante: la stima scende in modo monotono', () => {
  const total = 2_000
  const rate = 100 // file/s, esatto e costante
  const campioni = []
  for (let t = 0; t <= 10_000; t += 250) {
    campioni.push({ t, scanned: (rate * t) / 1000, total })
  }
  const risultati = simula(campioni).filter((v): v is number => v !== null)

  assert.ok(risultati.length >= 4, 'ci si aspettano più aggiornamenti mostrati nella finestra')
  for (let i = 1; i < risultati.length; i++) {
    assert.ok(
      risultati[i] <= risultati[i - 1],
      `la stima non deve mai salire con ritmo costante: ${risultati[i - 1]} → ${risultati[i]}`
    )
  }
  assert.ok(
    risultati[risultati.length - 1] < risultati[0],
    'nel complesso la stima deve essere scesa, non solo essere rimasta piatta'
  )
})

// ---------------------------------------------------------------------------------------------
test('ritmo che oscilla del ±10% non fa oscillare la stima mostrata', () => {
  const total = 5_000
  let scanned = 0
  const campioni: Array<{ t: number; scanned: number; total: number }> = []
  // Alterna 90 e 110 file/s ogni 100 ms: media 100 file/s, oscillazione ±10% attorno alla media.
  for (let i = 0, t = 0; t <= 15_000; i++, t += 100) {
    const rateIstante = i % 2 === 0 ? 90 : 110
    scanned += (rateIstante * 100) / 1000
    campioni.push({ t, scanned, total })
  }
  const risultati = simula(campioni).filter((v): v is number => v !== null)

  assert.ok(risultati.length >= 4, 'ci si aspettano più aggiornamenti mostrati nella finestra')
  for (let i = 1; i < risultati.length; i++) {
    assert.ok(
      risultati[i] <= risultati[i - 1],
      `un'oscillazione del ±10% non deve far salire la stima mostrata: ` +
        `${risultati[i - 1]} → ${risultati[i]}`
    )
  }
})

// ---------------------------------------------------------------------------------------------
test('un rallentamento oltre il 25% viene recepito (anche se la stima sale)', () => {
  const total = 10_000
  let eta: EtaState = createEtaState(0)
  let scanned = 0
  let ultimaStima: number | null = null

  // Fase A: ritmo veloce e costante (100 file/s) per 6s — porta oltre il cancello dei 3s/5%
  // e stabilizza una prima stima "bassa".
  for (let t = 250; t <= 6_000; t += 250) {
    scanned = (100 * t) / 1000
    const r = updateEta(eta, t, scanned, total)
    eta = r.state
    if (r.etaMs !== null) ultimaStima = r.etaMs
  }
  assert.notEqual(ultimaStima, null, 'la fase veloce deve aver prodotto una prima stima')
  const stimaPrimaDelRallentamento = ultimaStima as number

  // Fase B: crollo del ritmo a 5 file/s (20 volte più lento) per altri 10s — con la costante
  // di tempo di 2s la media converge quasi del tutto al nuovo ritmo, e il residuo/ritmo sale
  // di molto più del 25% rispetto alla stima mostrata in fase A.
  for (let t = 6_250; t <= 16_000; t += 250) {
    scanned += (5 * 250) / 1000
    const r = updateEta(eta, t, scanned, total)
    eta = r.state
    if (r.etaMs !== null) ultimaStima = r.etaMs
  }

  assert.ok(
    (ultimaStima as number) > stimaPrimaDelRallentamento * 1.25,
    `un crollo del ritmo di 20x deve far salire la stima di oltre il 25%: ` +
      `${stimaPrimaDelRallentamento} → ${ultimaStima}`
  )
})

// ---------------------------------------------------------------------------------------------
// Esecuzione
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
