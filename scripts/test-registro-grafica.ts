// `npm run test:registro-grafica`: la caduta del processo grafico e il massimo di memoria nel registro (1.4.1).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, processi } from './mock-electron'
import { initDiagnostics, registroIntero, stopDiagnostics } from '../src/main/diagnostics'
import { chiudiMisuraGrafica, iniziaMisuraGrafica, osservaProcessi } from '../src/main/registro-grafica'

let falliti = 0
function verifica(che: string, ok: boolean): void {
  console.log(`${ok ? 'ok  ' : 'NO  '} ${che}`)
  if (!ok) falliti++
}
const pausa = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const righe = (): string[] => (registroIntero()?.log ?? '').split('\n').filter((r) => r.includes('GRAFICA:'))

const dati = fs.mkdtempSync(path.join(os.tmpdir(), 'lastra-registro-'))
process.env.LASTRA_MOCK_USERDATA = dati
initDiagnostics()
osservaProcessi()

const grafico = (mb: number, privata?: number): void => {
  processi.length = 0
  processi.push({ type: 'Tab', memory: { workingSetSize: 9_000_000, peakWorkingSetSize: 0 } })
  processi.push({ type: 'GPU', memory: { workingSetSize: mb * 1024, peakWorkingSetSize: 0, ...(privata ? { privateBytes: privata * 1024 } : {}) } })
}

verifica('chiudere senza una misura aperta non scrive', chiudiMisuraGrafica('uscita') === null && righe().length === 0)

grafico(200, 300)
iniziaMisuraGrafica()
grafico(2100, 2500)
await pausa(350)
grafico(400, 500)
await pausa(150)
const p = chiudiMisuraGrafica('completato')
verifica('il massimo è quello in mezzo, del solo processo grafico', p?.residente === 2100 * 1024 ** 2 && p?.privata === 2500 * 1024 ** 2)
verifica('una sola riga, col massimo e l\'esito', righe().length === 1 && /residente=2100MB privata=2500MB .*esito=completato/.test(righe()[0]))
verifica('una seconda chiusura non scrive', chiudiMisuraGrafica('uscita') === null && righe().length === 1)

grafico(100)
iniziaMisuraGrafica()
app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 34 })
verifica('la caduta si scrive con tipo, motivo e codice', righe()[1]?.includes('tipo=GPU motivo=crashed codice=34') === true)
verifica('e chiude la misura; i byte privati assenti sono un trattino', /privata=- .*esito=caduta/.test(righe()[2] ?? ''))
verifica('dopo la caduta non c\'è più niente da chiudere', chiudiMisuraGrafica('uscita') === null)

app.emit('child-process-gone', {}, { type: 'Utility', reason: 'clean-exit', exitCode: 0 })
verifica('un\'uscita regolare non è una caduta', righe().length === 3)

processi.length = 0
iniziaMisuraGrafica()
iniziaMisuraGrafica()
verifica('un nuovo inizio chiude la misura di prima; senza processo grafico il valore manca', /residente=- .*esito=sostituita/.test(righe()[3] ?? ''))
chiudiMisuraGrafica('uscita')

stopDiagnostics()
fs.rmSync(dati, { recursive: true, force: true })
console.log(falliti === 0 ? 'tutto a posto' : `${falliti} controlli non superati`)
process.exit(falliti === 0 ? 0 : 1)
