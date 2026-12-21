// La lingua all'avvio e il formato delle date: la scelta dal sistema, il passaggio
// dal main al preload, il catalogo che la segue, le date nell'ordine del posto, e il vincolo che rende
// sicura la scelta tardiva del main: nessun suo modulo legge un testo mentre si importa.
import './env-ciclo'
import assert from 'node:assert/strict'
import { argomentiLingua, linguaDagliArgomenti, linguaDiProva, scegliLingua, SCELTA_PREDEFINITA } from '../src/shared/lingua'
import { en } from '../src/shared/testi/en'
import { it } from '../src/shared/testi/it'
import { impostaLingua, linguaCorrente, REGIONE, t, tn } from '../src/shared/testi'
import { componiData, etaAlloStudio } from '../src/renderer/src/ui/format'

type Caso = [name: string, fn: () => void | Promise<void>]
const casi: Caso[] = []
function test(name: string, fn: () => void | Promise<void>): void {
  casi.push([name, fn])
}

// Per primo: conta le letture del catalogo mentre il main vero si valuta.
test('il main non legge nessun testo mentre si importa, e passa la lingua alla finestra', async () => {
  let letture = 0
  const voci = it as unknown as Record<string, unknown>
  for (const k of Object.keys(voci)) {
    const v = voci[k]
    Object.defineProperty(voci, k, { configurable: true, enumerable: true, get: () => (letture++, v) })
  }
  t('dialogo.annulla')
  assert.equal(letture, 1, 'il contatore vede una lettura (prova del rosso)')
  letture = 0
  assert.equal(linguaCorrente(), 'it')
  await import('../src/main/index')
  assert.equal(letture, 0, 'un modulo del main chiama t() a livello di modulo: leggerebbe sempre l\'italiano')
  const { BrowserWindow } = await import('./mock-electron')
  for (let i = 0; i < 100 && BrowserWindow.getAllWindows().length === 0; i++) await new Promise((r) => setTimeout(r, 10))
  const finestra = BrowserWindow.getAllWindows()[0]
  assert.ok(finestra, 'la finestra non è nata')
  // `env-ciclo` gira sotto DVIEW_AUTORUN: lì la lingua è l'italiano, qualunque sia il sistema.
  assert.ok(process.env.DVIEW_AUTORUN, 'il banco gira in autorun')
  assert.deepEqual(finestra.opzioni.webPreferences?.additionalArguments, argomentiLingua(SCELTA_PREDEFINITA))
})

test('italiano se la lingua di Lastra comincia con «it», inglese in ogni altro caso', () => {
  for (const l of ['it', 'it-IT', 'it-CH', 'IT']) assert.equal(scegliLingua(l, 'it-IT').lingua, 'it', l)
  for (const l of ['en-US', 'en-GB', 'fr', 'de', 'ita', 'iu', '']) assert.equal(scegliLingua(l, 'it-IT').lingua, 'en', l)
})

test('il formato delle date è quello del sistema, non della lingua; se non è valido c\'è un ripiego', () => {
  assert.deepEqual(scegliLingua('en-US', 'it-IT'), { lingua: 'en', regione: 'it-IT' })
  assert.deepEqual(scegliLingua('it', 'en-US'), { lingua: 'it', regione: 'en-US' })
  for (const guasta of ['', 'C', 'it_IT@euro']) {
    assert.equal(scegliLingua('it', guasta).regione, 'it-IT', guasta)
    assert.equal(scegliLingua('en', guasta).regione, 'en-GB', guasta)
  }
})

test('in autorun vale DVIEW_LINGUA, e senza l\'italiano', () => {
  assert.deepEqual(linguaDiProva(undefined), { lingua: 'it', regione: 'it-IT' })
  assert.deepEqual(linguaDiProva('it'), { lingua: 'it', regione: 'it-IT' })
  assert.deepEqual(linguaDiProva('en'), { lingua: 'en', regione: 'en-US' })
})

test('dal main al preload: andata e ritorno negli argomenti della finestra', () => {
  const scelta = { lingua: 'en', regione: 'sr-Latn-RS' } as const
  assert.deepEqual(linguaDagliArgomenti(['electron', '--type=renderer', ...argomentiLingua(scelta), '--altro']), scelta)
  assert.deepEqual(linguaDagliArgomenti(['electron']), SCELTA_PREDEFINITA)
  assert.deepEqual(linguaDagliArgomenti(['--lastra-lingua=xx']), SCELTA_PREDEFINITA)
})

test('il catalogo segue la lingua, plurali compresi', () => {
  impostaLingua('en')
  try {
    assert.equal(linguaCorrente(), 'en')
    assert.equal(t('comando.apri'), en['comando.apri'])
    assert.equal(tn('eta.anni', 1), '1 year')
    assert.equal(tn('eta.anni', 68), '68 years')
    assert.equal(etaAlloStudio('20261023', '20261104'), '12 days')
  } finally {
    impostaLingua('it')
  }
  assert.equal(t('comando.apri'), 'Apri')
  assert.equal(tn('eta.anni', 68), '68 anni')
})

test('i tooltip hanno il seguito dopo « — » nelle stesse voci: lì entra la scorciatoia (titoloConTasto)', () => {
  const chiavi = (Object.keys(it) as Array<keyof typeof it>).filter((k) => /^(strumento|comando|layout|preset)\./.test(k))
  const separa = (v: unknown): boolean => typeof v === 'string' && v.includes(' — ')
  assert.ok(chiavi.some((k) => separa(it[k])))
  assert.deepEqual(chiavi.filter((k) => separa(it[k]) !== separa(en[k])), [])
})

test('le date nell\'ordine e coi separatori del posto, sempre a due cifre', () => {
  assert.equal(REGIONE, 'it-IT', 'senza un preload vale l\'italiano')
  const attese: Record<string, string> = {
    'it-IT': '07/03/1958',
    'en-GB': '07/03/1958',
    'en-US': '03/07/1958',
    'de-DE': '07.03.1958',
    'sv-SE': '1958-03-07',
    'ja-JP': '1958/03/07'
  }
  for (const [regione, attesa] of Object.entries(attese)) assert.equal(componiData(regione)('07', '03', '1958'), attesa, regione)
})

test('il calendario resta gregoriano e le cifre latine dove il sistema ne userebbe altri', () => {
  for (const regione of ['th-TH', 'fa-IR', 'ar-SA', 'ja-JP-u-ca-japanese']) {
    const data = componiData(regione)('07', '03', '1958')
    for (const pezzo of ['07', '03', '1958']) assert.ok(data.includes(pezzo), `${regione}: ${data}`)
  }
})

test('una data impossibile resta com\'è scritta, non diventa un\'altra data', () => {
  assert.equal(componiData('it-IT')('31', '02', '2026'), '31/02/2026')
  assert.equal(componiData('en-US')('99', '13', '0000'), '13/99/0000')
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(err as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
