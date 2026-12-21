// Calcolo dell'allineamento manuale fra studi: le funzioni **pure** —
// ancore, passo lungo la normale, corrispondenza fra riquadri, guardia d'eco, testo del modo.
// Nessun import runtime (Cornerstone, DOM, `state`) salvo il catalogo dei testi, puro anch'esso:
// `scripts/test-allineamento.ts` le prova in Node, e `sync.ts` le chiama senza che `allineamento.ts`
// (che importa `sync.ts`) faccia da anello.

import { t } from '../../../shared/testi'

/**
 * L'immagine che l'utente aveva davanti in un riquadro quando ha premuto «Allinea qui». È lui che
 * riconosce il livello anatomico: l'ancora non è un calcolo.
 */
export interface Ancora {
  seriesUID: string
  /** Indice dell'immagine mostrata al momento dell'ancoraggio */
  indice: number
  /** Numero di immagini della pila allora: una serie che cresce non ha più le stesse ancore */
  n: number
  /** Passo regolare fra le slice (mm, mediana dei gap lungo la normale); null se non si conosce */
  passoMm: number | null
  /** Normale al piano (IOP riga × colonna); null se non si conosce */
  normale: number[] | null
}

/** La parte di `InstanceInfo` che serve al calcolo del passo. */
export interface IstanzaGeometrica {
  imagePositionPatient?: number[]
  imageOrientationPatient?: number[]
}

/**
 * Manopole **solo per i controlli negativi dell'autorun** (`ALLINEAMENTO-ROSSO-*`): rompono apposta
 * una correzione per vedere che l'oracolo se ne accorga, come `provaOverlay`. Mai toccate dal prodotto.
 */
export const provaAllineamento = {
  formulaPerIndice: false,
  senzaGuardiaEco: false,
  senzaInvalidazioni: false,
  /** L'ancora torna a essere l'indice richiesto, anche se l'immagine non è ancora mostrata. */
  ancoraSuIndiceRichiesto: false,
  /** Errore di lettura, gesto dell'utente e scadenza non disarmano più l'eco attesa. */
  senzaDisarmo: false,
  /** «Il bersaglio è già lì» si decide sull'indice richiesto e non sull'immagine mostrata. */
  bersaglioPerIndice: false
}

/** Due normali sono «parallele» (anche antiparallele) da |cos| ≥ 0,99, circa 8°. */
const COS_PARALLELE = 0.99
/** Tolleranza sulla regolarità del passo: la stessa di `computeVolumetric` (10 %, almeno 0,02 mm). */
const TOLLERANZA_RELATIVA = 0.1
const TOLLERANZA_MINIMA_MM = 0.02

const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

function cross(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

const mm = (v: number): string => v.toFixed(v < 1 ? 2 : 1)

/** Arrotondamento «lontano da zero» (metà verso l'esterno), simmetrico fra i due versi di scorrimento. */
const arrotonda = (x: number): number => Math.sign(x) * Math.round(Math.abs(x) + 1e-9)

/**
 * Passo e normale di una serie, dalle `imagePositionPatient` proiettate sulla normale.
 * Entrambi `null` se la geometria non è `full` (le istanze senza header non hanno posizione) o
 * se l'orientamento non è uniforme; il solo passo è `null` se i gap non sono regolari entro il
 * 10 % o la serie ha una sola immagine. La normale si dà anche con passo ignoto: serve a dire
 * «orientamenti diversi» invece di «geometria incompleta».
 */
export function geometriaAncora(
  geometry: 'none' | 'sample' | 'full',
  istanze: readonly IstanzaGeometrica[]
): { passoMm: number | null; normale: number[] | null } {
  const nulla = { passoMm: null, normale: null }
  if (geometry !== 'full' || istanze.length === 0) return nulla
  const iop = istanze[0].imageOrientationPatient
  if (!iop || iop.length !== 6) return nulla
  const uniforme = istanze.every(
    (i) => i.imageOrientationPatient?.length === 6 && i.imageOrientationPatient.every((v, k) => Math.abs(v - iop[k]) < 1e-3)
  )
  if (!uniforme) return nulla
  const vettore = cross(iop.slice(0, 3), iop.slice(3, 6))
  const lunghezza = Math.hypot(vettore[0], vettore[1], vettore[2])
  if (!(lunghezza > 1e-6)) return nulla
  const normale = vettore.map((v) => v / lunghezza)
  if (istanze.length < 2 || istanze.some((i) => i.imagePositionPatient?.length !== 3)) return { passoMm: null, normale }
  const posizioni = istanze.map((i) => dot(i.imagePositionPatient as number[], normale))
  const gap: number[] = []
  for (let k = 1; k < posizioni.length; k++) gap.push(posizioni[k] - posizioni[k - 1])
  const ordinati = [...gap].sort((a, b) => a - b)
  const mediana = ordinati[Math.floor(ordinati.length / 2)]
  if (!(mediana > 1e-3)) return { passoMm: null, normale }
  const tolleranza = Math.max(TOLLERANZA_RELATIVA * mediana, TOLLERANZA_MINIMA_MM)
  if (!gap.every((g) => Math.abs(g - mediana) < tolleranza)) return { passoMm: null, normale }
  return { passoMm: mediana, normale }
}

/**
 * Una geometria arrivata dopo l'ancoraggio (la passata di serie legge gli header di un disco con
 * DICOMDIR mentre l'utente guarda): se l'ancora non aveva passo o normale e ora la serie è `full`,
 * si ricalcolano. Restituisce la stessa ancora se non cambia niente. L'indice non si tocca.
 */
export function completaAncora(
  ancora: Ancora,
  geometry: 'none' | 'sample' | 'full',
  istanze: readonly IstanzaGeometrica[]
): Ancora {
  if (ancora.passoMm !== null && ancora.normale !== null) return ancora
  const { passoMm, normale } = geometriaAncora(geometry, istanze)
  const stessaNormale =
    normale === ancora.normale || (normale !== null && ancora.normale !== null && normale.every((v, k) => Math.abs(v - (ancora.normale as number[])[k]) < 1e-9))
  if (passoMm === ancora.passoMm && stessaNormale) return ancora
  return { ...ancora, passoMm, normale }
}

/** Il motivo della corrispondenza per indice è un identificativo; il testo in barra viene dal catalogo. */
type ModoIndice = 'orientamenti diversi' | 'geometria incompleta'
const MOTIVO_INDICE: Readonly<Record<ModoIndice, 'allinea.motivo.orientamenti' | 'allinea.motivo.geometria'>> = {
  'orientamenti diversi': 'allinea.motivo.orientamenti',
  'geometria incompleta': 'allinea.motivo.geometria'
}

/** Come si corrispondono due riquadri ancorati. */
export type ModoCoppia =
  | { tipo: 'posizione' }
  | { tipo: 'indice'; motivo: 'orientamenti diversi' | 'geometria incompleta' }

/**
 * Per posizione (millimetri lungo la normale) se entrambe le serie hanno passo regolare e normali
 * parallele; altrimenti per indice, con il motivo. «Orientamenti diversi» ha la precedenza: se le
 * due normali si conoscono e non sono parallele, i millimetri non hanno senso comunque.
 */
export function modoCoppia(a: Ancora, b: Ancora): ModoCoppia {
  if (a.normale && b.normale && Math.abs(dot(a.normale, b.normale)) < COS_PARALLELE) {
    return { tipo: 'indice', motivo: 'orientamenti diversi' }
  }
  if (a.passoMm === null || b.passoMm === null || !a.normale || !b.normale) {
    return { tipo: 'indice', motivo: 'geometria incompleta' }
  }
  return { tipo: 'posizione' }
}

/**
 * L'indice del bersaglio che corrisponde a `indiceSorgente`:
 * `indiceB = ancoraB + segno · round((indiceA − ancoraA) · passoA / passoB)` per posizione, con
 * `segno` = segno del prodotto scalare delle normali (−1 se antiparallele); per indice lo stesso
 * scarto. Clamp a `[0, n − 1]`: il bersaglio che arriva in fondo resta all'ultima immagine.
 */
export function bersaglioDi(sorgente: Ancora, indiceSorgente: number, bersaglio: Ancora, n: number): number {
  const scarto = indiceSorgente - sorgente.indice
  let spostamento = scarto
  if (!provaAllineamento.formulaPerIndice && modoCoppia(sorgente, bersaglio).tipo === 'posizione') {
    const segno = Math.sign(dot(sorgente.normale as number[], bersaglio.normale as number[]))
    spostamento = segno * arrotonda((scarto * (sorgente.passoMm as number)) / (bersaglio.passoMm as number))
  }
  return Math.min(Math.max(bersaglio.indice + spostamento, 0), Math.max(n - 1, 0))
}

/** Vero se l'ancora è ancora quella di una pila: stessa serie e stesso numero di immagini. */
export function ancoraValida(ancora: Ancora, seriesUID: string | undefined, n: number | undefined): boolean {
  return seriesUID === ancora.seriesUID && n === ancora.n
}

/** Il modo di un insieme di ancore, per la barra di stato: «per posizione: passo 1.0 e 4.0 mm». */
export function descriviModo(ancore: readonly Ancora[]): string {
  const motivi = new Set<string>()
  let perPosizione = 0
  let coppie = 0
  for (let i = 0; i < ancore.length; i++) {
    for (let j = i + 1; j < ancore.length; j++) {
      coppie++
      const modo = modoCoppia(ancore[i], ancore[j])
      if (modo.tipo === 'posizione') perPosizione++
      else motivi.add(modo.motivo)
    }
  }
  if (coppie > 0 && perPosizione === coppie) {
    const passi = [...new Set(ancore.map((a) => mm(a.passoMm as number)))]
    const elenco = passi.length > 1 ? t('allinea.elenco', { primi: passi.slice(0, -1).join(', '), ultimo: passi[passi.length - 1] }) : passi[0]
    return t('allinea.perPosizione', { passi: elenco })
  }
  const perche = [...motivi].map((m) => t(MOTIVO_INDICE[m as ModoIndice])).join(', ')
  return perPosizione === 0 ? t('allinea.perIndice', { motivi: perche }) : t('allinea.misto', { motivi: perche })
}

/**
 * Quanto può restare armata un'eco senza che arrivi né l'evento né un errore (ultima difesa: un
 * disco lentissimo legge in qualche secondo, non in mezzo minuto). Scaduta, la voce è come assente.
 */
export const SCADENZA_ECO_MS = 30000

/**
 * L'immagine che un riquadro **mostra** (non quella richiesta): `imageIds.indexOf` dell'imageId
 * dell'immagine resa. `null` se il riquadro non ha ancora reso nulla di questa pila (nessuna
 * immagine, o ancora quella della pila precedente): non c'è un'immagine da ancorare né da confrontare.
 */
export function indiceMostrato(imageIds: readonly string[], imageIdMostrato: string | undefined): number | null {
  if (!imageIdMostrato) return null
  const indice = imageIds.indexOf(imageIdMostrato)
  return indice < 0 ? null : indice
}

/**
 * Vero se il riquadro ha una richiesta ancora aperta: l'indice richiesto (`getCurrentImageIdIndex`,
 * che Cornerstone aggiorna **prima** della lettura), quello che la prossima richiesta ha prenotato
 * (`getTargetImageIdIndex`, che parte 40 ms dopo con la rotella su un'immagine non in cache) e
 * quello mostrato non coincidono. Con una richiesta aperta «Allinea qui» non àncora: l'utente
 * vede ancora l'immagine precedente.
 */
export function richiestaAperta(mostrato: number | null, richiesto: number, prenotato: number): boolean {
  if (provaAllineamento.ancoraSuIndiceRichiesto) return false
  return mostrato === null || mostrato !== richiesto || mostrato !== prenotato
}

/** L'indice da ancorare per un riquadro: il mostrato, o quello richiesto con la manopola di prova accesa. */
export function indiceDaAncorare(mostrato: number | null, richiesto: number): number | null {
  return provaAllineamento.ancoraSuIndiceRichiesto ? richiesto : mostrato
}

/**
 * Cosa fa il callback con un bersaglio che dovrebbe stare su `voluto`. Se l'indice
 * richiesto **non** è `voluto` si richiede sempre: una lettura lenta verso un altro indice (A torna
 * indietro prima che B7 arrivi: voluto 5, mostrato 5, richiesto 7) va scavalcata, o la sua immagine
 * arriverebbe come eco e il bersaglio resterebbe sbagliato. Se `voluto` è già l'indice richiesto: niente
 * se lo **mostra** già o la lettura è ancora in corso (del callback o dell'utente: arriverà, e il suo
 * evento si tratterà come tale); una richiesta forzata se la lettura è **nota come persa** (`fallita`:
 * errore di lettura o attesa scaduta), perché `setImageIdIndex` da solo non fa nulla. Non si forza una
 * lettura che potrebbe essere solo lenta: darebbe due eventi per lo stesso indice, e il secondo
 * passerebbe per un gesto dell'utente.
 */
export function decisioneBersaglio(
  mostrato: number | null,
  richiesto: number,
  voluto: number,
  fallita: boolean
): 'niente' | 'richiedi' {
  if (provaAllineamento.bersaglioPerIndice) return richiesto === voluto ? 'niente' : 'richiedi'
  if (richiesto !== voluto) return 'richiedi'
  if (mostrato === voluto) return 'niente'
  // Nessuna immagine ancora resa: non c'è un'immagine da cui ritentare
  return fallita && mostrato !== null ? 'richiedi' : 'niente'
}

/**
 * La guardia d'eco. Il `Synchronizer` di Cornerstone sopprime l'eco solo
 * mentre il callback gira: lo `STACK_NEW_IMAGE` di un riquadro che il callback ha appena spostato
 * arriva **dopo** (le immagini passano da una promessa), e con passi diversi l'arrotondamento
 * riporterebbe indietro la sorgente (A a 42 → B a 6 → A a 44). Per ogni riquadro si tiene la
 * richiesta che il callback gli ha fatto (indice e imageId): un evento che porta proprio quell'indice
 * è l'eco e si consuma; qualunque altro evento dello stesso riquadro (l'utente ha scorso, o
 * l'immagine imposta è stata scavalcata e non arriverà) azzera la voce e conta come gesto dell'utente.
 *
 * Una richiesta che **non arriverà mai** non deve restare armata (poteva
 * consumare un gesto vero dell'utente che riportava sullo stesso indice). La voce si toglie quindi
 * anche su: errore di lettura di quell'imageId (`caricamentoFallito`), nuovo comando dell'utente sul
 * riquadro (`gestoUtente`: scorrimento con rotella o tastiera), e a tempo (`SCADENZA_ECO_MS`).
 *
 * Il verdetto è **uno per evento**: con più bersagli il callback gira una volta per bersaglio sullo
 * stesso evento, e la voce si consuma solo la prima volta (le altre rileggono il verdetto).
 */
export interface GuardiaEco {
  /** Il callback ha richiesto `imageId` (indice `indice`) a `viewportId`: l'evento che ne seguirà è un'eco. */
  imposta(viewportId: string, indice: number, imageId?: string): void
  /** Vero se `evento` (dell'indice `indice` su `viewportId`) è l'eco di uno spostamento imposto. */
  eEco(evento: object, viewportId: string, indice: number): boolean
  /** Vero se l'eco di `indice` su `viewportId` è ancora attesa (e non scaduta). */
  inAttesa(viewportId: string, indice: number): boolean
  /** Vero se la richiesta di `indice` a `viewportId` è nota come persa: errore di lettura o attesa scaduta. */
  fallita(viewportId: string, indice: number): boolean
  /** L'immagine imposta non si è caricata: nessuna eco arriverà, la voce non deve restare in attesa. */
  annulla(viewportId: string, indice: number): void
  /** Errore di lettura di `imageId`: toglie la voce di ogni riquadro che la attendeva; i riquadri toccati. */
  caricamentoFallito(imageId: string): string[]
  /** L'utente ha dato un comando a `viewportId`: la richiesta del callback è scavalcata, niente eco. */
  gestoUtente(viewportId: string): void
  azzera(): void
}

export function creaGuardiaEco(adesso: () => number = Date.now): GuardiaEco {
  const attesi = new Map<string, { indice: number; imageId?: string; da: number }>()
  /** Le richieste perse per riquadro: fino a una nuova richiesta, un evento o un gesto dell'utente. */
  const perse = new Map<string, number>()
  let ultimoEvento: object | null = null
  let ultimoVerdetto = false
  /** La voce di `viewportId`, o undefined se non c'è o è scaduta (e allora si toglie). */
  const voce = (viewportId: string): { indice: number; imageId?: string; da: number } | undefined => {
    const v = attesi.get(viewportId)
    if (v && !provaAllineamento.senzaDisarmo && adesso() - v.da > SCADENZA_ECO_MS) {
      attesi.delete(viewportId)
      perse.set(viewportId, v.indice)
      return undefined
    }
    return v
  }
  return {
    imposta(viewportId, indice, imageId) {
      perse.delete(viewportId)
      attesi.set(viewportId, { indice, imageId, da: adesso() })
    },
    eEco(evento, viewportId, indice) {
      if (evento === ultimoEvento) return ultimoVerdetto
      ultimoEvento = evento
      const atteso = voce(viewportId)
      attesi.delete(viewportId)
      perse.delete(viewportId) // un'immagine è arrivata: la richiesta di prima non è più il caso
      ultimoVerdetto = !provaAllineamento.senzaGuardiaEco && atteso?.indice === indice
      return ultimoVerdetto
    },
    inAttesa(viewportId, indice) {
      return voce(viewportId)?.indice === indice
    },
    fallita(viewportId, indice) {
      voce(viewportId) // porta a «persa» l'attesa scaduta
      return perse.get(viewportId) === indice
    },
    annulla(viewportId, indice) {
      if (attesi.get(viewportId)?.indice === indice) attesi.delete(viewportId)
    },
    caricamentoFallito(imageId) {
      if (provaAllineamento.senzaDisarmo) return []
      const toccati: string[] = []
      for (const [viewportId, v] of attesi) {
        if (v.imageId === imageId) {
          attesi.delete(viewportId)
          perse.set(viewportId, v.indice)
          toccati.push(viewportId)
        }
      }
      return toccati
    },
    gestoUtente(viewportId) {
      if (provaAllineamento.senzaDisarmo) return
      attesi.delete(viewportId)
      perse.delete(viewportId)
    },
    azzera() {
      attesi.clear()
      perse.clear()
      ultimoEvento = null
      ultimoVerdetto = false
    }
  }
}
