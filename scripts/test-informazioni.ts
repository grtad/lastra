// Segnalazioni e testi legali, lato main: il `mailto:` ha l'indirizzo fisso e solo i dati
// tecnici, nelle due lingue, e un file legale che manca non fa cadere gli altri.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { leggiTestiLegali, mailtoSegnalazione, righeTecniche, type DatiTecnici } from '../src/main/informazioni'
import { impostaLingua } from '../src/shared/testi'

const DATI: DatiTecnici = { versione: '1.4.0', piattaforma: 'win32', versioneSistema: '10.0.22631', architettura: 'x64', webgl2: false }
const casi: Array<[string, () => void | Promise<void>]> = [
  ['mailto in italiano: indirizzo, oggetto, corpo, a capo CRLF', () => {
    const u = new URL(mailtoSegnalazione(DATI))
    assert.equal(u.protocol + u.pathname, 'mailto:contact@lastra.cc')
    assert.deepEqual([...u.searchParams.keys()], ['subject', 'body'])
    assert.equal(u.searchParams.get('subject'), 'Lastra 1.4.0 · segnalazione')
    const corpo = u.searchParams.get('body') ?? ''
    assert.ok(corpo.includes('Non allegare immagini o referti e non scrivere nomi di pazienti.'))
    assert.ok(corpo.includes('Lastra 1.4.0\r\nWindows 10.0.22631, x64\r\nlingua it\r\nWebGL2 no'))
    assert.ok(!/(^|[^\r])\n/.test(corpo), 'un a capo senza ritorno a capo')
  }],
  ['mailto in inglese: nessuna parola italiana', () => {
    impostaLingua('en')
    try {
      const u = new URL(mailtoSegnalazione({ ...DATI, webgl2: true }))
      assert.equal(u.searchParams.get('subject'), 'Lastra 1.4.0 · report')
      assert.ok(!/segnalazione|allegare|lingua| sì/.test(decodeURIComponent(u.href)))
    } finally {
      impostaLingua('it')
    }
  }],
  ['una piattaforma senza nome proprio si scrive com\'è', () => {
    assert.ok(righeTecniche({ ...DATI, piattaforma: 'linux' }).includes('linux 10.0.22631'))
  }],
  ['testi legali: i tre file alla radice del progetto, e null per quello che manca', async () => {
    const radice = process.cwd()
    const t = await leggiTestiLegali(radice)
    assert.ok(t.licenza?.includes('PolyForm Noncommercial'))
    assert.ok(t.termini?.includes('Lastra Additional Terms'))
    const vuota = fs.mkdtempSync(path.join(os.tmpdir(), 'lastra-legale-'))
    try {
      fs.writeFileSync(path.join(vuota, 'LICENSE.md'), 'x')
      assert.deepEqual(await leggiTestiLegali(vuota), { licenza: 'x', termini: null, avvisi: null })
    } finally {
      fs.rmSync(vuota, { recursive: true, force: true })
    }
  }]
]

let falliti = 0
for (const [nome, f] of casi) {
  try {
    await f()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FAIL ${nome}\n     ${(err as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
