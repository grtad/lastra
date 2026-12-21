/**
 * Registro diagnostico della lettura da supporto ottico (ago 2026).
 *
 * Esiste per rispondere a una domanda che le misure sul campo non hanno saputo sciogliere:
 * due CD hanno richiesto quasi lo stesso tempo (347 s per 4500 immagini, 312 s per 869), il
 * che esclude che il costo sia per immagine. Le ipotesi in gioco sono tre e portano a
 * interventi opposti: (a) sul secondo disco si sono aperti molti più file di quante immagini
 * siano state trovate, (b) i file hanno richiesto sonde più grandi o riletture, (c) il
 * supporto era semplicemente più lento. Il registro misura ciascuna delle tre.
 *
 * Vincoli di progetto:
 * - **Non deve mai far fallire l'app**: ogni scrittura è protetta, e se la chiavetta è in
 *   sola lettura la diagnostica si disattiva da sola invece di sollevare.
 * - **Non deve falsare la misura**: le righe si accumulano in memoria e si scrivono a lotti
 *   fuori dal percorso critico, mai una `writeFileSync` per file letto.
 * - **Non deve contenere dati del paziente**: nel registro finiscono percorsi *relativi* alla
 *   radice della scansione e nessun tag anagrafico. Il file va spedito per posta: quello che
 *   non serve alla diagnosi non ci entra.
 */
import { app } from 'electron'
import { DEFAULT_CONCURRENCY, DEFAULT_FIRST_PROBE_BYTES } from './scanner'
import { radicePerRegistro } from '../shared/percorso-registro'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const startedAt = Date.now()

let logFile: string | null = null
let csvFile: string | null = null
let enabled = false
let logBuf: string[] = []
let csvBuf: string[] = []
let flushTimer: ReturnType<typeof setInterval> | null = null

/**
 * Numero progressivo della scansione nella sessione. Serve a legare le righe del CSV al
 * blocco del registro: in una sola sessione si possono scandire più supporti, e senza questo
 * numero le righe finirebbero in un unico mucchio.
 */
let scanOrdinal = 0

export function nextScanOrdinal(): number {
  return ++scanOrdinal
}

function stamp(): string {
  const s = ((Date.now() - startedAt) / 1000).toFixed(3).padStart(9, ' ')
  return `[+${s}s]`
}

function two(n: number): string {
  return String(n).padStart(2, '0')
}

function fileStamp(d: Date): string {
  return (
    `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}` +
    `-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
  )
}

/**
 * Apre i due file del registro accanto all'eseguibile (cartella `data/diagnostica`, cioè
 * sulla chiavetta). Se la cartella non è scrivibile si ripiega sulla temporanea di sistema:
 * meglio un registro nel posto sbagliato che nessun registro.
 */
export function initDiagnostics(): void {
  const stampName = fileStamp(new Date())
  const candidates = [
    path.join(app.getPath('userData'), 'diagnostica'),
    path.join(os.tmpdir(), 'dicomviewer-diagnostica')
  ]
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const log = path.join(dir, `scansione-${stampName}.log`)
      const csv = path.join(dir, `scansione-${stampName}-file.csv`)
      fs.writeFileSync(log, '')
      fs.writeFileSync(
        csv,
        'scansione;percorso_relativo;byte_file;byte_letti;sonde;esito;part10;ms_totali;ms_apertura;ms_lettura;ms_parse;ritentativi\n'
      )
      logFile = log
      csvFile = csv
      enabled = true
      break
    } catch {
      // cartella non scrivibile: si prova la successiva
    }
  }
  if (!enabled) return

  flushTimer = setInterval(flushDiagnostics, 2000)
  flushTimer.unref?.()

  diagLine(`Lastra ${app.getVersion()} — registro diagnostico di lettura`)
  diagLine(`avvio: ${new Date().toLocaleString()}`)
  diagLine(`sistema: ${os.platform()} ${os.release()} (${os.arch()}), ${os.cpus().length} CPU`)
  // Redatti (1.4.0): sotto `C:\Users\…` il percorso porta il nome di chi usa il PC, e questo file nasce
  // per essere spedito. Resta l'unità, che dice se l'app gira dal disco o da una chiavetta.
  diagLine(`eseguibile: ${app.isPackaged ? radicePerRegistro(app.getPath('exe')) : 'sviluppo'}`)
  diagLine(`registro: ${path.basename(logFile ?? '')}`)
  diagLine(`dettaglio per file: ${path.basename(csvFile ?? '')}`)
  diagLine(
    `impostazioni di serie: prima sonda ${Math.round(DEFAULT_FIRST_PROBE_BYTES / 1024)} KB, ` +
      `${DEFAULT_CONCURRENCY} worker paralleli`
  )
  diagLine('')
}

/** La cartella dei file del registro, per il tasto di «Informazioni» (1.4.0); `null` se il registro è spento. */
export function cartellaRegistro(): string | null {
  return logFile ? path.dirname(logFile) : null
}

/** Una riga nel registro leggibile. Marcata col tempo trascorso dall'avvio dell'app. */
export function diagLine(text: string): void {
  if (!enabled) return
  logBuf.push(text === '' ? '' : `${stamp()} ${text}`)
  if (logBuf.length > 400) flushDiagnostics()
}

/** Una riga nel dettaglio per file. Il percorso è già relativo alla radice della scansione. */
export function diagCsv(row: string): void {
  if (!enabled) return
  csvBuf.push(row)
  if (csvBuf.length > 500) flushDiagnostics()
}

export function flushDiagnostics(): void {
  if (!enabled) return
  if (logBuf.length > 0 && logFile) {
    const chunk = logBuf.join('\n') + '\n'
    logBuf = []
    try {
      fs.appendFileSync(logFile, chunk)
    } catch {
      // supporto scomparso (chiavetta estratta): si smette di provarci
      enabled = false
    }
  }
  if (csvBuf.length > 0 && csvFile) {
    const chunk = csvBuf.join('\n') + '\n'
    csvBuf = []
    try {
      fs.appendFileSync(csvFile, chunk)
    } catch {
      enabled = false
    }
  }
}

/**
 * Solo per i test (1.3.8, `CHIUDI-STUDIO-REGISTRO`): le righe del registro scritte dopo l'ultima che
 * contiene `marca`, dopo averlo scaricato su file. `null` se il registro è spento o la marca manca.
 */
export function righeDopoMarca(marca: string): string[] | null {
  if (!enabled || !logFile) return null
  flushDiagnostics()
  let righe: string[]
  try {
    righe = fs.readFileSync(logFile, 'utf8').split('\n')
  } catch {
    return null
  }
  let ultima = -1
  righe.forEach((r, i) => {
    if (r.includes(marca)) ultima = i
  })
  return ultima < 0 ? null : righe.slice(ultima + 1).filter((r) => r !== '')
}

/**
 * Solo per i test (1.3.9, `ESPORTA-REGISTRO`): il registro leggibile e il dettaglio per file di questo giro, interi, dopo
 * averli scaricati su file. `null` se il registro è spento.
 */
export function registroIntero(): { log: string; csv: string } | null {
  if (!enabled || !logFile || !csvFile) return null
  flushDiagnostics()
  try {
    return { log: fs.readFileSync(logFile, 'utf8'), csv: fs.readFileSync(csvFile, 'utf8') }
  } catch {
    return null
  }
}

export function stopDiagnostics(): void {
  if (flushTimer) clearInterval(flushTimer)
  flushTimer = null
  flushDiagnostics()
}

export function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Percentili su una serie di durate: la media nasconde proprio la coda che ci interessa. */
export function percentiles(values: number[]): { p50: number; p90: number; p99: number; max: number } {
  if (values.length === 0) return { p50: 0, p90: 0, p99: 0, max: 0 }
  const v = [...values].sort((a, b) => a - b)
  const at = (q: number): number => v[Math.min(v.length - 1, Math.floor(q * v.length))]
  return { p50: at(0.5), p90: at(0.9), p99: at(0.99), max: v[v.length - 1] }
}

/** Istogramma ordinato per frequenza, troncato: serve a riconoscere un pattern, non a censire. */
export function topEntries(hist: Record<string, number>, limit = 12): string {
  const entries = Object.entries(hist).sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return '(nessuno)'
  const shown = entries.slice(0, limit).map(([k, n]) => `${k || '(senza estensione)'}=${n}`)
  const rest = entries.length - shown.length
  return shown.join(', ') + (rest > 0 ? `, …e altre ${rest}` : '')
}
