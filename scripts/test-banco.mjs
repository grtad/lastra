// Prova del banco dell'autorun (`src/renderer/src/autorun/banco.ts`).
// `npm run test:banco`. Il banco gira nel renderer e importa `closeAll` e gli aiuti dell'autorun:
// qui si compila con esbuild sostituendo quei due moduli con versioni finte, e `window` è un
// EventTarget. Con la variabile BANCO si prova un'altra copia del banco (serve al rosso sul codice
// di prima: `BANCO=<worktree della base>/src/renderer/src/autorun/banco.ts`).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const radice = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sorgente = process.env.BANCO ?? path.join(radice, 'src/renderer/src/autorun/banco.ts')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-banco-'))
const uscita = path.join(tmp, 'banco.mjs')

const finti = {
  '../app': 'export async function closeAll() {}',
  './util': "export const esito = (ok) => (ok ? 'OK' : 'FALLITO'); export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))"
}
await build({
  entryPoints: [sorgente],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: uscita,
  logLevel: 'silent',
  plugins: [{
    name: 'finti',
    setup(b) {
      b.onResolve({ filter: /^(\.\.\/app|\.\/util)$/ }, (a) => ({ path: a.path, namespace: 'finto' }))
      b.onLoad({ filter: /.*/, namespace: 'finto' }, (a) => ({ contents: finti[a.path], loader: 'js' }))
    }
  }]
})

globalThis.window = new EventTarget()
const righe = []
const logVero = console.log
console.log = (...a) => righe.push(a.join(' '))
const { creaBanco } = await import(pathToFileURL(uscita).href)

let falliti = 0
function controlla(nome, ok, dettaglio = '') {
  if (ok) logVero(`ok  ${nome}`)
  else {
    falliti++
    logVero(`FALLITO ${nome}${dettaglio ? `: ${dettaglio}` : ''}`)
  }
}
/** Un errore come quello che il browser annuncia per un'eccezione non presa: assorbito se qualcuno fa preventDefault. */
function erroreAssorbito() {
  const e = new Event('error', { cancelable: true })
  window.dispatchEvent(e)
  return e.defaultPrevented
}

const opzioni = (imposta) => ({ precondizioniFraMancati: false, ripulisci: async () => {}, imposta, chiudiTuttoDopoRosso: false })
const verde = async () => ({ ok: false, mancati: ['controllo A'], precondizioniMancate: [], misura: null })

// 1. Una manopola sconosciuta: `imposta` lancia. Il rosso solleva, ma gli ascoltatori non devono restare.
{
  const banco = creaBanco(opzioni((nome) => { if (nome === 'sconosciuta') throw new Error('manopola sconosciuta') }))
  let sollevato = false
  try {
    await banco.rosso({ tag: 'PROVA-ROSSO-SCONOSCIUTA', nomeManopola: 'sconosciuta', attesi: ['controllo A'], f: verde })
  } catch {
    sollevato = true
  }
  controlla('manopola sconosciuta: il rosso solleva', sollevato)
  controlla('manopola sconosciuta: un errore successivo non è assorbito', !erroreAssorbito(), 'gli ascoltatori del rosso sono rimasti')
}

// 2. Un rosso ordinario: durante il passo gli errori si assorbono, dopo no; la riga d'esito è quella di sempre.
{
  let assorbitoDurante = false
  const banco = creaBanco(opzioni(() => {}))
  await banco.rosso({
    tag: 'PROVA-ROSSO-ORDINARIO', nomeManopola: 'nota', attesi: ['controllo A'],
    f: async () => { assorbitoDurante = erroreAssorbito(); return verde() }
  })
  controlla('rosso ordinario: errori assorbiti durante il passo', assorbitoDurante)
  controlla('rosso ordinario: errori visibili dopo il passo', !erroreAssorbito())
  const riga = righe.find((r) => r.startsWith('PROVA-ROSSO-ORDINARIO:'))
  controlla('rosso ordinario: riga d\'esito', riga === 'PROVA-ROSSO-ORDINARIO: con nota «controllo A» fallisce (OK)', riga)
}

// 3. Processo isolato: arrivato in fondo gli ascoltatori restano (il processo finisce lì); se `imposta` lancia, no.
{
  const banco = creaBanco(opzioni((nome) => { if (nome === 'sconosciuta') throw new Error('x') }))
  await banco.rosso({ tag: 'PROVA-ROSSO-ISOLATO', nomeManopola: 'nota', attesi: ['controllo A'], f: verde, processoIsolato: true })
  controlla('isolato in fondo: gli ascoltatori restano', erroreAssorbito())
}
globalThis.window = new EventTarget()
{
  const banco = creaBanco(opzioni((nome) => { if (nome === 'sconosciuta') throw new Error('x') }))
  await banco.rosso({ tag: 'PROVA-ROSSO-ISOLATO-2', nomeManopola: 'sconosciuta', attesi: ['controllo A'], f: verde, processoIsolato: true }).catch(() => undefined)
  controlla('isolato con manopola sconosciuta: gli ascoltatori si tolgono', !erroreAssorbito())
}

fs.rmSync(tmp, { recursive: true, force: true })
logVero(falliti === 0 ? 'test-banco: tutto verde' : `test-banco: ${falliti} falliti`)
process.exit(falliti === 0 ? 0 : 1)
