import { RenderingEngine } from '@cornerstonejs/core'

export const ENGINE_ID = 'dview-engine'

let engine: RenderingEngine | null = null
let facciata: RenderingEngine | null = null

export function createEngine(): RenderingEngine {
  engine = new RenderingEngine(ENGINE_ID)
  facciata = null
  return engine
}

// **Identità nuova del viewport**. Ogni volta
// che un riquadro a stack si monta riceve nel motore un id nuovo (`vp-2·g7`), mentre Lastra continua
// a ragionare per **posto logico** (`vp-2`): `state.assignments`, `activeViewportId`, le celle del
// DOM (`data-viewport-id`), gli eventi propri. Senza, una `setStack` partita sul riquadro smontato e
// completata dopo il rimontaggio risolve il viewport per id nel `successCallback` di Cornerstone,
// trova quello nuovo con lo stesso id e gli cambia camera e pixel.
// Con l'id nuovo il callback vecchio non trova niente. I piani MPR non cambiano id: non hanno pile.
// CS-AGGANCIO(55): il `successCallback` di `StackViewport.setStack`/`_loadAndDisplayImage` risolve il viewport per id al completamento, non per oggetto — verifica: `core` `RenderingEngine/StackViewport.js`
//
// La traduzione sta tutta sul confine con Cornerstone. Verso il motore la fa la facciata di
// `getEngine()` (`getViewport`, `renderViewports`, `renderViewport` accettano il posto o l'id del
// motore); verso Lastra la fa chi riceve un id dal motore (`vp.id`, `viewportId` degli eventi e dei
// synchronizer) con `postoDelMotore`. Chi passa un id a Cornerstone fuori dalla facciata (gruppi di
// strumenti, synchronizer, sorgente delle repere, `enableElement`) usa `motoreDi`.

const motorePerPosto = new Map<string, string>()
const postoPerMotore = new Map<string, string>()
let montaggi = 0

/** Un id del motore nuovo per il posto: da qui `motoreDi(posto)` lo restituisce. */
export function nuovoIdMotore(posto: string): string {
  const id = `${posto}·g${++montaggi}` // fuori catalogo: id interno del motore
  motorePerPosto.set(posto, id)
  postoPerMotore.set(id, posto)
  return id
}

/** Solo per la manopola `senzaIdMotoreNuovo` (controllo negativo dell'autorun): il riquadro rimontato riprende l'id di prima. */
export function riusaIdMotore(posto: string, idMotore: string): string {
  motorePerPosto.set(posto, idMotore)
  postoPerMotore.set(idMotore, posto)
  return idMotore
}

/** Il viewport del motore `idMotore` è stato smontato: la corrispondenza se ne va con lui. */
export function dimenticaIdMotore(idMotore: string): void {
  const posto = postoPerMotore.get(idMotore)
  postoPerMotore.delete(idMotore)
  if (posto !== undefined && motorePerPosto.get(posto) === idMotore) motorePerPosto.delete(posto)
}

/** L'id del motore del posto; un id che non è un posto montato (piani MPR, id del motore) passa com'è. */
export function motoreDi(id: string): string {
  return motorePerPosto.get(id) ?? id
}

/** Il posto logico di un id del motore; un id che non è del motore (piani MPR, un posto) passa com'è. */
export function postoDelMotore(id: string): string {
  return postoPerMotore.get(id) ?? id
}

/**
 * Il motore visto da Lastra: le tre chiamate che ricevono id li traducono dal posto (vedi sopra),
 * tutto il resto è il motore vero. `createEngine` restituisce invece il motore vero.
 */
export function getEngine(): RenderingEngine {
  if (!engine) throw new Error('Rendering engine non inizializzato') // fuori catalogo: errore interno
  if (facciata) return facciata
  const vero = engine
  facciata = new Proxy(vero, {
    get(bersaglio, chiave) {
      if (chiave === 'getViewport') return (id: string) => bersaglio.getViewport(motoreDi(id))
      if (chiave === 'renderViewports') return (ids: string[]) => bersaglio.renderViewports(ids.map(motoreDi))
      if (chiave === 'renderViewport') return (id: string) => bersaglio.renderViewport(motoreDi(id))
      const v = Reflect.get(bersaglio, chiave, bersaglio) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(bersaglio) : v
    }
  })
  return facciata
}
