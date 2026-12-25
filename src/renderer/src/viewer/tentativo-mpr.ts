// Un ingresso in MPR dall'inizio alla fine (1.4.1). `enterMpr` torna quando i tre piani sono montati, ma il volume si
// legge e va alla scheda dopo: qui si sa quando ha finito davvero, chi l'ha superato e come si annulla.
//
// `loadStatus.loaded` di Cornerstone non basta: è vero anche con immagini fallite, e non dice niente della scheda.
import { cache, Enums, getRenderingEngine, type RenderingEngine, type Types } from '@cornerstonejs/core'
import { ENGINE_ID, getEngine } from './engine'
import { annullaInvio, invioAgganciato, osservaInvio, statoInvio } from './invio-blocchi'
import { generazioneGrafica, segnalaPerdita, suPerditaGrafica } from './scheda'
import { numeroSessione } from './sessione-dati'

/**
 * `aperto`: il volume si legge o va alla scheda. `completo`: ogni strato è sulla scheda e i tre piani sono stati
 * ridisegnati. `incompleto`: non c'è altro da mandare, ma qualche immagine non è stata letta. `interrotto`: la scheda non
 * risponde. `annullato`: chi guardava è uscito.
 */
export type EsitoTentativo = 'aperto' | 'completo' | 'incompleto' | 'interrotto' | 'annullato'

export interface Tentativo {
  readonly seriesUID: string
  readonly volumeId: string
  readonly sessione: number
  /** L'oggetto, non il nome: `dview-engine` resta uguale anche per un motore ricreato. */
  readonly motore: RenderingEngine | undefined
  readonly generazione: number
  esito: EsitoTentativo
  volume: Types.IImageVolume | null
  suTermine: ((mancanti: number) => void) | null
  /** I piani che devono ancora ridisegnarsi dopo l'ultimo blocco. */
  daDisegnare: { mancano: Set<string>; stacca: AbortController } | null
}

/** La manopola dell'autorun; in produzione resta così. */
export const provaTentativo = {
  /** Rosso di `GPU-PROGRESSIVO`: letto vuol dire finito, come fino alla 1.4.0. */
  soloLetto: false
}

let corrente: Tentativo | null = null
/** Volumi arrivati per intero sulla scheda, e in quale generazione della grafica. */
const sullaScheda = new WeakMap<object, number>()
let suArresto: ((t: Tentativo, motivo: string) => void) | null = null

/** L'ingresso che si prende i tre piani, a riquadri montati: da qui quello di prima non conta più. */
export function prendiTentativo(seriesUID: string, volumeId: string): Tentativo {
  annullaTentativo()
  corrente = {
    seriesUID,
    volumeId,
    sessione: numeroSessione(),
    motore: getRenderingEngine(ENGINE_ID) as RenderingEngine | undefined,
    generazione: generazioneGrafica(),
    esito: 'aperto',
    volume: null,
    suTermine: null,
    daDisegnare: null
  }
  return corrente
}

/** Da ricontrollare dopo ogni attesa, in ogni callback e prima di scrivere in barra. */
export function tentativoVivo(t: Tentativo): boolean {
  return (
    corrente === t &&
    t.esito !== 'annullato' &&
    t.esito !== 'interrotto' &&
    t.sessione === numeroSessione() &&
    t.generazione === generazioneGrafica() &&
    t.motore === getRenderingEngine(ENGINE_ID)
  )
}

/** A volume montato sui tre piani: da qui si aspetta la fine, e `suTermine` riceve quante immagini mancano. */
export function seguiTentativo(t: Tentativo, volume: Types.IImageVolume, suTermine: (mancanti: number) => void): void {
  t.volume = volume
  t.suTermine = suTermine
  valuta(t, false)
}

/** La lettura del volume è finita, o la scheda ha preso un altro blocco. */
export function avanzaTentativo(): void {
  if (corrente) valuta(corrente, false)
}

function valuta(t: Tentativo, disegnati: boolean): void {
  const { volume, suTermine } = t
  if (!tentativoVivo(t) || t.esito !== 'aperto' || !volume || !suTermine || t.daDisegnare) return
  if (volume.loadStatus?.loaded !== true) return
  const invio = invioAgganciato() ? statoInvio(t.volumeId) : null
  if (invio?.inCorso) return
  if (!disegnati) {
    ridisegna(t)
    return
  }
  // Senza il ponte (sviluppo) l'invio non si vede, e si contano le immagini in memoria. Col ponte, nessun invio per un
  // volume letto vuol dire che la scheda non ha niente.
  const mancanti = provaTentativo.soloLetto
    ? 0
    : (invio?.mancanti ?? (invioAgganciato() ? volume.imageIds.length : volume.imageIds.filter((id) => !cache.isLoaded(id)).length))
  t.esito = mancanti === 0 ? 'completo' : 'incompleto'
  if (mancanti === 0) sullaScheda.set(volume, t.generazione)
  suTermine(mancanti)
}

/** Chiede un disegno dei tre piani e aspetta che ci siano stati tutti: solo allora si vede quello che è arrivato. */
function ridisegna(t: Tentativo): void {
  const motore = getEngine()
  const piani = t.motore?.getViewports().filter((vp) => vp.type === Enums.ViewportType.ORTHOGRAPHIC) ?? []
  const attesa = { mancano: new Set(piani.map((vp) => vp.id)), stacca: new AbortController() }
  if (attesa.mancano.size === 0) return
  t.daDisegnare = attesa
  for (const vp of piani) {
    vp.element.addEventListener(
      Enums.Events.IMAGE_RENDERED,
      () => {
        attesa.mancano.delete(vp.id)
        if (attesa.mancano.size > 0 || t.daDisegnare !== attesa) return
        attesa.stacca.abort()
        t.daDisegnare = null
        // Fuori dal disegno: chi ascolta scrive in barra.
        setTimeout(() => valuta(t, true), 0)
      },
      { signal: attesa.stacca.signal }
    )
  }
  motore.renderViewports([...attesa.mancano])
}

function lascia(t: Tentativo, esito: 'annullato' | 'interrotto'): void {
  t.daDisegnare?.stacca.abort()
  t.daDisegnare = null
  annullaInvio(t.volumeId)
  t.esito = esito
}

/** L'unico annullamento: uscita dall'MPR, «Chiudi», cambio di serie, distruzione. Ripetibile senza danni. */
export function annullaTentativo(): void {
  const t = corrente
  corrente = null
  if (t?.esito === 'aperto') lascia(t, 'annullato')
}

function interrompi(t: Tentativo, motivo: string): void {
  if (t !== corrente || t.esito !== 'aperto') return
  lascia(t, 'interrotto')
  suArresto?.(t, motivo)
}

/** Vero finché il volume si legge o va alla scheda. */
export const tentativoInCorso = (): boolean => corrente?.esito === 'aperto'

/** Vero se l'ingresso corrente, ancora aperto, è su questo volume. */
export const tentativoSu = (volumeId: string): boolean => tentativoInCorso() && corrente?.volumeId === volumeId

/** Il volume è tutto sulla scheda di adesso, non di prima di una caduta della grafica. */
export function volumeSullaScheda(volumeId: string): boolean {
  const volume = cache.getVolume(volumeId)
  return volume !== undefined && sullaScheda.get(volume) === generazioneGrafica()
}

/** Da chiamare una volta: chi riceve l'arresto torna alle pile e lo dice. */
export function installaTentativi(arresto: (t: Tentativo, motivo: string) => void): void {
  suArresto = arresto
  osservaInvio({
    avanzato: (volumeId) => {
      if (corrente?.volumeId === volumeId) valuta(corrente, false)
    },
    fermato: (volumeId, motivo) => {
      // Il contesto perso non è una scheda lenta: alle pile ci riporta `recupero.ts`, e lo dice lui.
      if (motivo === 'contesto') segnalaPerdita()
      else if (corrente?.volumeId === volumeId) interrompi(corrente, motivo)
    }
  })
  suPerditaGrafica(() => {
    if (corrente?.esito === 'aperto') lascia(corrente, 'interrotto')
  })
}
