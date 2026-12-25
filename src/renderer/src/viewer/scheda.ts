// Che cosa regge la scheda video e che cosa le succede (1.4.1): il lato massimo di una texture 3D, che decide se
// una serie può diventare un volume, e la perdita e il ripristino dei contesti WebGL, raccolti per incidente.
import { Enums, eventTarget, getRenderingEngine } from '@cornerstonejs/core'
import { diagMpr } from './diagnostica-mpr'

/** Il minimo che ANGLE dà su Direct3D 11, e il valore da usare se la scheda non risponde. */
const LIMITE_3D_DI_RIPIEGO = 2048

/** Le manopole dell'autorun per la scheda video; in produzione restano così. */
export const provaScheda = {
  /** Un limite finto, per provare il rifiuto senza una serie da 2049 immagini. */
  limite3D: null as number | null,
  /** Rosso di `GPU-REGISTRO`: una riga per contesto invece che per incidente. */
  senzaRaccolta: false
}

let limiteLetto: number | null = null

/**
 * Il lato massimo di una texture 3D su questa scheda. Oltre, `texStorage3D` fallisce in silenzio e i tre piani escono
 * grigi con «MPR attiva» in barra: 2048 su Windows (Direct3D 11) e sul Mac con Metal.
 *
 * Si legge da un contesto di sonda, rilasciato subito: lasciato vivo si sommerebbe a quelli del motore, e oltre un
 * certo numero Chromium toglie il più vecchio. Si ricorda solo una lettura riuscita.
 */
export function limiteTexture3D(): number {
  if (provaScheda.limite3D !== null) return provaScheda.limite3D
  if (limiteLetto !== null) return limiteLetto
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (gl) {
      const letto = Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE))
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      if (Number.isFinite(letto) && letto > 0) {
        limiteLetto = letto
        return letto
      }
    }
  } catch {
    // vale il ripiego
  }
  return LIMITE_3D_DI_RIPIEGO
}

/** Il nome del sistema per il messaggio del limite: è lo strato grafico del sistema a imporlo. */
export function nomeSistema(): string {
  const ua = navigator.userAgent
  // fuori catalogo: nomi propri, uguali nelle due lingue
  return ua.includes('Windows') ? 'Windows' : ua.includes('Mac') ? 'macOS' : 'Linux'
}

/** Gli eventi dello stesso incidente arrivano insieme, uno per contesto (otto con le miniature aperte). */
const RACCOLTA_MS = 400

function raccogli(tag: string): () => void {
  let contesti = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const scrivi = (): void => {
    diagMpr(tag, { contesti })
    contesti = 0
    timer = null
  }
  return () => {
    contesti++
    if (provaScheda.senzaRaccolta) scrivi()
    else timer ??= setTimeout(scrivi, RACCOLTA_MS)
  }
}

let generazione = 0
let incidenteAperto = false
const interessati: Array<() => void> = []

/** Avanza a ogni caduta della grafica: ciò che è nato in una generazione di prima non ha più niente sulla scheda. */
export const generazioneGrafica = (): number => generazione

export function suPerditaGrafica(f: () => void): void {
  interessati.push(f)
}

/** Dalla prima perdita a quando `recupero.ts` ha rifatto i motori: le altre perdite, in mezzo, sono la stessa caduta. */
export const incidenteInCorso = (): boolean => incidenteAperto
export function chiudiIncidente(): void {
  incidenteAperto = false
}

/**
 * La grafica è caduta. Al primo segno, non a raccolta finita: nel frattempo nessuno deve credere valide le texture di
 * prima. Può accorgersene per primo l'invio del volume, che guarda il contesto prima che ne arrivi l'evento.
 */
export function segnalaPerdita(): void {
  if (incidenteAperto) return
  incidenteAperto = true
  generazione++
  for (const f of interessati) f()
}

function suContestoPerso(evento: Event): void {
  // Solo i contesti di un motore vero: `GPU-REGISTRO` manda eventi finti, che contano per il registro e basta.
  const { renderingEngineId } = (evento as CustomEvent<{ renderingEngineId?: string }>).detail ?? {}
  if (renderingEngineId && getRenderingEngine(renderingEngineId)) segnalaPerdita()
}

/** Vero se la scheda dà un contesto nuovo adesso. Il contesto di prova si rilascia subito. */
export function contestoDisponibile(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl || gl.isContextLost()) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}

/**
 * Una riga del registro per ogni perdita dei contesti WebGL e una per ogni ripristino.
 * CS-AGGANCIO(66): `WEBGL_CONTEXT_LOST` e `WEBGL_CONTEXT_RESTORED` sull'`eventTarget`, uno per contesto del pool — verifica: `core` `RenderingEngine/helpers/attachWebGLContextEvents.js`
 */
export function osservaScheda(): void {
  eventTarget.addEventListener(Enums.Events.WEBGL_CONTEXT_LOST, suContestoPerso)
  eventTarget.addEventListener(Enums.Events.WEBGL_CONTEXT_LOST, raccogli('GPU-CONTESTO-PERSO'))
  eventTarget.addEventListener(Enums.Events.WEBGL_CONTEXT_RESTORED, raccogli('GPU-CONTESTO-RIPRISTINATO'))
}
