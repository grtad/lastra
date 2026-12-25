// Il controllo di versione nuova (1.4.1), solo dopo il sì dell'utente: legge un file fisso su lastra.cc e lo confronta con
// questa copia. Non scarica e non installa niente. La pagina che legge i dischi resta senza rete: la richiesta parte da
// qui, e il renderer non passa indirizzi. Nessun effetto all'importazione; `fetch` si inietta (`test:versione`).
import type { EsitoVersione } from '../shared/ipc'
import type { Lingua } from '../shared/lingua'

/** Indirizzi permanenti: le copie distribuite li leggono per anni (PIANO_1.4.1_AVVISO_VERSIONE.md § 3.1). */
export const INDIRIZZO_VERSIONE = 'https://lastra.cc/versione.json'
export const INDIRIZZI_GUIDA: Readonly<Record<Lingua, string>> = {
  it: 'https://lastra.cc/aggiornare-lastra/',
  en: 'https://lastra.cc/en/update-lastra/'
}

const SCADENZA_MS = 5000
const MASSIMO_BYTE = 4096
const MASSIMO_NOVITA = 200

/** `X.Y.Z` senza zeri davanti; al più quattro cifre per numero, così il confronto resta fra interi piccoli. */
const VERSIONE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/

/**
 * Vero se `offerta` (`X.Y.Z`) è più recente di `mia`. Il confronto è fra numeri: 1.10.0 viene dopo 1.9.0. Una copia di prova
 * (`1.4.1-prova.1`) è più vecchia della versione da cui prende il nome.
 */
export function piuRecente(offerta: string, mia: string): boolean {
  const a = VERSIONE.exec(offerta)
  const [numeri, ...resto] = mia.split('-')
  const b = VERSIONE.exec(numeri)
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i])
    if (d !== 0) return d > 0
  }
  return resto.length > 0
}

export interface FileVersione {
  versione: string
  novita: Partial<Record<Lingua, string>>
}

/** Una riga sola, senza caratteri di controllo o di direzione, al più 200 caratteri. */
function unaRiga(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const riga = v.replace(/\s+/g, ' ').replace(/\p{C}/gu, '').trim()
  const caratteri = [...riga]
  if (caratteri.length === 0) return undefined
  return caratteri.length <= MASSIMO_NOVITA ? riga : `${caratteri.slice(0, MASSIMO_NOVITA - 1).join('')}…`
}

/** Il file del sito, o `null` se non è quello atteso. I campi sconosciuti si ignorano: se ne potranno aggiungere. */
export function leggiFileVersione(testo: string): FileVersione | null {
  let v: unknown
  try {
    v = JSON.parse(testo)
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null) return null
  const { schema, versione, novita } = v as Record<string, unknown>
  if (schema !== 1 || typeof versione !== 'string' || !VERSIONE.test(versione)) return null
  const n = (typeof novita === 'object' && novita !== null ? novita : {}) as Record<string, unknown>
  return { versione, novita: { it: unaRiga(n.it), en: unaRiga(n.en) } }
}

/** Il motivo di un controllo non riuscito, per il registro: mai un indirizzo IP né il testo della risposta. */
class NonRiuscito extends Error {}

async function corpo(r: Response): Promise<string> {
  if (r.redirected) throw new NonRiuscito('reindirizzata')
  if (r.status !== 200) throw new NonRiuscito(`stato ${r.status}`)
  const lettore = r.body?.getReader()
  if (!lettore) throw new NonRiuscito('vuota')
  const pezzi: Uint8Array[] = []
  let byte = 0
  for (;;) {
    const { done, value } = await lettore.read()
    if (done) break
    byte += value.byteLength
    if (byte > MASSIMO_BYTE) {
      void lettore.cancel().catch(() => undefined)
      throw new NonRiuscito('troppo grande')
    }
    pezzi.push(value)
  }
  return Buffer.concat(pezzi).toString('utf8')
}

export interface Rete {
  /** `net.fetch` di Electron, che usa il proxy del sistema. */
  fetch: (indirizzo: string, opzioni: RequestInit) => Promise<Response>
  scadenzaMs?: number
}

/**
 * Un controllo, senza ritentativi: la richiesta e la lettura del corpo stanno insieme entro 5 s. Non rigetta mai.
 * `riga` è ciò che va nel registro.
 */
export async function cercaVersioneNuova(mia: string, lingua: Lingua, rete: Rete): Promise<{ esito: EsitoVersione; riga: string }> {
  const interrompi = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const scaduta = new Promise<never>((_r, rigetta) => {
      timer = setTimeout(() => {
        rigetta(new NonRiuscito('scaduta'))
        interrompi.abort()
      }, rete.scadenzaMs ?? SCADENZA_MS)
    })
    const lettura = rete
      .fetch(INDIRIZZO_VERSIONE, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        // Quelli predefiniti di Electron portano versione, sistema e lingua del computer.
        headers: { 'User-Agent': 'Lastra', 'Accept-Language': 'en', Accept: 'application/json' },
        signal: interrompi.signal
      })
      .then(corpo)
    lettura.catch(() => undefined) // se vince la scadenza, il rigetto che segue non ha chi lo aspetta
    const file = leggiFileVersione(await Promise.race([lettura, scaduta]))
    if (!file) throw new NonRiuscito('non valida')
    if (!piuRecente(file.versione, mia)) return { esito: { esito: 'ultima' }, riga: `VERSIONE: controllo riuscito, sul sito ${file.versione}, questa copia ${mia}` }
    return {
      esito: { esito: 'nuova', versione: file.versione, novita: file.novita[lingua] },
      riga: `VERSIONE: controllo riuscito, disponibile ${file.versione}, questa copia ${mia}`
    }
  } catch (err) {
    const motivo = err instanceof NonRiuscito ? err.message : (/\b(?:net::)?ERR_[A-Z0-9_]+/.exec(String(err))?.[0] ?? 'rete')
    return { esito: { esito: 'non-riuscito' }, riga: `VERSIONE: controllo non riuscito (${motivo})` }
  } finally {
    clearTimeout(timer)
    // Un errore può arrivare con un corpo che non finisce: a esito deciso la richiesta si chiude comunque.
    interrompi.abort()
  }
}
