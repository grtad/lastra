// Il processo grafico nel registro (1.4.1): se cade, perché, e quanta memoria ha preso durante un ingresso in MPR.
// Solo numeri: nessun percorso, nessun dato della serie. Nessun effetto all'importazione.
import { app } from 'electron'
import os from 'node:os'
import { diagLine, flushDiagnostics } from './diagnostics'

const CAMPIONE_MS = 100

export interface PiccoGrafica {
  /** Byte residenti e privati del processo grafico; `null` se il sistema non li dà (i privati, fuori da Windows). */
  residente: number | null
  privata: number | null
  /** Il minimo di RAM libera visto nello stesso tempo. */
  libera: number
  campioni: number
  ms: number
}

const mega = (byte: number | null): string => (byte === null ? '-' : `${Math.round(byte / 1024 / 1024)}MB`)

/** Una riga su file subito: se cade anche il resto, il registro deve averla già. Mai un errore al chiamante. */
function riga(testo: string): void {
  try {
    diagLine(`GRAFICA: ${testo}`)
    flushDiagnostics()
  } catch {
    // il registro non deve mai far fallire l'app
  }
}

/** La memoria del processo grafico adesso (`getAppMetrics` la dà in KB), o `null` se il processo non c'è. */
function leggi(): { residente: number; privata: number | null } | null {
  const m = app.getAppMetrics().find((p) => p.type === 'GPU')?.memory
  if (!m) return null
  return { residente: m.workingSetSize * 1024, privata: typeof m.privateBytes === 'number' ? m.privateBytes * 1024 : null }
}

const massimo = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b))

let timer: ReturnType<typeof setInterval> | null = null
let inizio = 0
let picco: PiccoGrafica | null = null

function campiona(): void {
  if (!picco) return
  try {
    const m = leggi()
    picco.residente = massimo(picco.residente, m?.residente ?? null)
    picco.privata = massimo(picco.privata, m?.privata ?? null)
    picco.libera = Math.min(picco.libera, os.freemem())
    picco.campioni++
  } catch {
    // un campione perso non conta
  }
}

/** Comincia a misurare; una misura ancora aperta si chiude e si scrive. */
export function iniziaMisuraGrafica(): void {
  chiudiMisuraGrafica('sostituita')
  inizio = Date.now()
  picco = { residente: null, privata: null, libera: os.freemem(), campioni: 0, ms: 0 }
  campiona()
  timer = setInterval(campiona, CAMPIONE_MS)
  timer.unref?.()
}

/** Chiude la misura e ne scrive il solo massimo. Senza una misura aperta non fa niente. */
export function chiudiMisuraGrafica(esito: string): PiccoGrafica | null {
  if (!picco) return null
  campiona()
  if (timer) clearInterval(timer)
  timer = null
  const p = { ...picco, ms: Date.now() - inizio }
  picco = null
  riga(
    `memoria durante l'ingresso in MPR, massimi: residente=${mega(p.residente)} privata=${mega(p.privata)} ` +
      `RAM libera minima=${mega(p.libera)} di ${mega(os.totalmem())}, ${p.ms} ms, esito=${esito}`
  )
  return p
}

/**
 * Registra la caduta di un processo figlio. Il codice si scrive e basta: non distingue la memoria esaurita da una
 * scheda bloccata.
 */
export function osservaProcessi(): void {
  app.on('child-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return
    riga(`processo caduto: tipo=${d.type} motivo=${d.reason} codice=${d.exitCode}`)
    if (d.type === 'GPU') chiudiMisuraGrafica('caduta')
  })
}
