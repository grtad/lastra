/**
 * Esiti di lettura delle immagini: le parti pure di `series-loader.ts` e `load-errors.ts`, senza
 * Cornerstone e senza stato, perché si possano provare da Node (`scripts/test-esiti-lettura.ts`).
 *
 * Nascono da una prova su Windows: su due dischi con viewer `EXPRESS` ogni serie perdeva
 * un'immagine che arrivava e non si decodificava, e a schermo si leggeva «1 immagini su 0 non sono
 * state lette (disco rovinato?)» — il denominatore era la coda rimasta dopo un salto di posizione,
 * e la diagnosi accusava un disco che aveva risposto. Qui si decide il testo; chi lo mostra resta
 * altrove. Il testo in barra viene dal catalogo (puro anch'esso); la riga del registro resta qui,
 * in italiano.
 */

import { tn } from '../../../shared/testi'
import { percorsoMascherato, type ProfonditaDisco } from '../../../shared/percorso-registro'

/** Quanto di un errore entra nel registro: serve a riconoscerlo, non a riprodurlo. */
export const MAX_TESTO_ERRORE = 300

/** Il necessario di una passata per dire com'è andata: gli stessi campi di `Passata`. */
export interface DatiPassata {
  descrizione: string
  imageIds: readonly string[]
  /** Coda ancora da leggere dopo l'ultimo salto di posizione: NON è il totale della serie. */
  ordine: readonly number[]
  caricate: number
  fallite: number
  /** Fallite con stato HTTP di lettura (404, 500): il disco non ha consegnato il file. */
  falliteDisco: number
  /** Fallite senza stato HTTP: il file è arrivato e non si è decodificato. */
  falliteSenzaStato: number
}

/** Le immagini della serie. Il denominatore dell'esito e dell'avanzamento: mai `ordine.length`. */
export function totaleSerie(p: Pick<DatiPassata, 'imageIds'>): number {
  return p.imageIds.length
}

/** La riga del registro a fine passata. */
export function rigaRegistroPassata(come: 'conclusa' | 'interrotta', p: DatiPassata): string {
  // fuori catalogo: riga del registro diagnostico
  return `passata di serie ${come}: "${p.descrizione}" ${p.caricate} lette, ${p.fallite} fallite su ${totaleSerie(p)}`
}

/** La passata fermata dalla chiusura di uno studio, senza la descrizione della serie. */
export function rigaRegistroPassataNumerica(p: DatiPassata): string {
  // fuori catalogo: riga del registro diagnostico
  return `passata di serie interrotta dalla chiusura dello studio: ${p.caricate} lette, ${p.fallite} fallite su ${totaleSerie(p)}`
}

/**
 * L'avviso in barra a fine passata con almeno una immagine fallita (il caso 409 sta altrove).
 * «Disco rovinato?» solo se almeno una lettura è stata respinta dal disco (404/500); se i
 * fallimenti sono tutti senza stato HTTP il file è arrivato e non si è decodificato, e il testo
 * non accusa il disco; negli altri casi (403, 422, miscele) resta neutro.
 */
export function messaggioBarraPassata(p: DatiPassata): string {
  const n = p.fallite
  const totale = totaleSerie(p)
  const valori = { serie: p.descrizione, totale }
  if (p.falliteDisco > 0) return tn('passata.nonLetteDisco', n, valori)
  if (p.falliteSenzaStato === n) return tn('passata.nonDecodificate', n, valori)
  return tn('passata.nonLette', n, valori)
}

const IMAGEID_DICOMFS = /^wadouri:dicomfs:\/\/[^/]+\//

/** Il percorso assoluto portato da `wadouri:dicomfs://<chiave>/<percorso url-encoded>[?frame=N]`. */
export function percorsoDaImageId(imageId: string): string | undefined {
  const m = IMAGEID_DICOMFS.exec(imageId)
  if (!m) return undefined
  let resto = imageId.slice(m[0].length)
  // `encodeURIComponent` codifica ogni `?` del percorso: il primo `?` rimasto apre `frame=N`.
  const q = resto.indexOf('?')
  if (q >= 0) resto = resto.slice(0, q)
  try {
    return decodeURIComponent(resto)
  } catch {
    return undefined
  }
}

export const FUORI_RADICE = '(fuori radice)' // fuori catalogo: per il registro

/**
 * Il percorso di un file come va scritto nel registro: relativo alla radice più lunga che lo
 * contiene, mai assoluto (il registro nasce per essere spedito). Stesse parole del main
 * (`percorsoPerRegistro`, `dicomfs-guard.ts`) per ciò che non si può dire. Il confronto non
 * distingue le maiuscole sui percorsi di Windows (lettera di unità o UNC) e accetta i due
 * separatori; la radice può finire con un separatore (`D:\`) o no.
 */
export function percorsoRelativoPerRegistro(
  imageId: string,
  radici: readonly string[],
  profonditaDi: (radice: string) => ProfonditaDisco | undefined
): string {
  const assoluto = percorsoDaImageId(imageId)
  if (assoluto === undefined) return FUORI_RADICE
  const windows = /^[A-Za-z]:[\\/]|^\\\\|^\/\//.test(assoluto)
  const dritto = (p: string): string => p.replace(/\\/g, '/')
  const chiave = (p: string): string => (windows ? dritto(p).toLowerCase() : dritto(p))
  const a = dritto(assoluto)
  const ka = chiave(assoluto)
  let migliore = -1
  let radiceMigliore = ''
  for (const radice of radici) {
    const r = dritto(radice).replace(/\/+$/, '')
    if (ka.startsWith(`${chiave(r)}/`) && r.length > migliore) {
      migliore = r.length
      radiceMigliore = radice
    }
  }
  if (migliore < 0) return FUORI_RADICE
  const rel = a.slice(migliore + 1)
  if (rel === '' || rel.split('/').includes('..')) return FUORI_RADICE
  // Mascherato fino alla cartella del disco di quella radice (non nota: tutto).
  return percorsoMascherato(windows ? rel.replace(/\//g, '\\') : rel, profonditaDi(radiceMigliore))
}

/**
 * Il testo di un errore di lettura per il registro: nome e messaggio della prima eccezione che si
 * trova scendendo per `error` (come `httpStatusOf`), su una riga, con ogni URL `dicomfs://` — che
 * porta il percorso assoluto url-encoded, e la redazione del main non lo riconosce — e ogni
 * sequenza con separatori codificati sostituiti da `[url]`; poi tagliato a 300 caratteri (si redige
 * prima, così il taglio non può lasciare in chiaro un pezzo di URL). Un oggetto senza messaggio (una
 * `XMLHttpRequest`) non si stampa: ne esce solo il tipo, perché porta `responseURL`.
 */
export function testoErrore(err: unknown): string {
  // fuori catalogo: testo per il registro diagnostico
  let cur: unknown = err
  for (let i = 0; i < 4 && cur !== null && cur !== undefined; i++) {
    if (typeof cur === 'string') return ridotto(cur)
    if (typeof cur !== 'object') break
    const o = cur as { name?: unknown; message?: unknown; error?: unknown }
    if (typeof o.message === 'string' && o.message !== '') {
      const nome = typeof o.name === 'string' && o.name !== '' ? o.name : 'Error'
      return ridotto(`${nome}: ${o.message}`)
    }
    cur = o.error
  }
  const tipo = err === null || err === undefined ? String(err) : Object.prototype.toString.call(err).slice(8, -1)
  return `(errore senza messaggio: ${tipo})`
}

function ridotto(testo: string): string {
  const pulito = testo
    // Tutto fino allo spazio: apostrofi e parentesi di un nome di cartella non si codificano.
    .replace(/(?:wadouri:)?dicomfs:\/\/\S+/gi, '[url]')
    .replace(/\S*%(?:5c|2f)\S*/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
  return pulito.length > MAX_TESTO_ERRORE ? `${pulito.slice(0, MAX_TESTO_ERRORE)}…` : pulito
}

/**
 * La riga del registro per un'immagine fallita **senza stato HTTP**: il file è arrivato (o la
 * richiesta non ha avuto risposta) e non è diventato un'immagine. Percorso relativo e testo
 * dell'errore, niente altro: mai il contenuto del dataset.
 */
export function rigaImmagineNonLetta(
  imageId: string,
  err: unknown,
  radici: readonly string[],
  profonditaDi: (radice: string) => ProfonditaDisco | undefined
): string {
  // fuori catalogo: testo per il registro diagnostico
  return `immagine fallita senza stato HTTP: ${percorsoRelativoPerRegistro(imageId, radici, profonditaDi)} — ${testoErrore(err)}`
}
