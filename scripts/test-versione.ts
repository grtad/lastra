// `npm run test:versione`: il controllo di versione nuova (1.4.1), senza rete. Confronto delle versioni, file del sito,
// risposte rotte, forma della richiesta, e quando l'avviso e il promemoria parlano o tacciono.
import { cercaVersioneNuova, INDIRIZZI_GUIDA, INDIRIZZO_VERSIONE, leggiFileVersione, piuRecente } from '../src/main/versione-nuova'
import { leggiRicordi, promemoriaDovuto, versioneZittita } from '../src/renderer/src/ui/aggiornamenti-calcolo'

let falliti = 0
function verifica(che: string, ok: boolean): void {
  console.log(`${ok ? 'ok  ' : 'NO  '} ${che}`)
  if (!ok) falliti++
}

// ---- Confronto ----
verifica('più nuova', piuRecente('1.4.2', '1.4.1') && piuRecente('1.5.0', '1.4.9') && piuRecente('2.0.0', '1.99.99'))
verifica('uguale', !piuRecente('1.4.1', '1.4.1'))
verifica('più vecchia', !piuRecente('1.4.0', '1.4.1'))
verifica('1.10.0 viene dopo 1.9.0, non prima', piuRecente('1.10.0', '1.9.0') && !piuRecente('1.9.0', '1.10.0'))
verifica('una copia di prova è più vecchia della sua versione', piuRecente('1.4.1', '1.4.1-prova.1') && !piuRecente('1.4.0', '1.4.1-prova.1'))
verifica('una versione che non si legge non è mai più nuova', !piuRecente('1.5', '1.4.1') && !piuRecente('v1.5.0', '1.4.1') && !piuRecente('1.5.0', '?'))

// ---- Il file ----
const buono = { schema: 1, versione: '1.4.2', novita: { it: 'Corregge', en: 'Fixes' } }
const leggi = (v: unknown): ReturnType<typeof leggiFileVersione> => leggiFileVersione(JSON.stringify(v))
verifica('file valido', leggi(buono)?.versione === '1.4.2' && leggi(buono)?.novita.en === 'Fixes')
verifica('campi sconosciuti ignorati', leggi({ ...buono, altro: [1], novita: { ...buono.novita, de: 'x' } })?.versione === '1.4.2')
verifica('senza novità è valido', leggi({ schema: 1, versione: '1.4.2' })?.novita.it === undefined)
verifica('novità di tipo sbagliato: si toglie quella', leggi({ ...buono, novita: { it: 3, en: 'ok' } })?.novita.it === undefined && leggi({ ...buono, novita: 'x' }) !== null)
verifica('schema diverso, versione storta, non un oggetto, non JSON', [leggi({ ...buono, schema: 2 }), leggi({ ...buono, versione: '1.4' }), leggi({ ...buono, versione: '1.4.2-prova' }), leggi({ ...buono, versione: '01.4.2' }), leggi(null), leggi([1]), leggiFileVersione('<html>')].every((x) => x === null))
const lunga = leggi({ ...buono, novita: { it: `a\n\tb\u202e${'è'.repeat(400)}` } })?.novita.it ?? ''
verifica('novità: una riga, senza caratteri di controllo, 200 caratteri', lunga.startsWith('a bè') && [...lunga].length === 200 && lunga.endsWith('…'))

// ---- La richiesta ----
type Opzioni = RequestInit & { headers: Record<string, string> }
const risposta = (testo: string, stato = 200): (() => Promise<Response>) => () => Promise.resolve(new Response(testo, { status: stato }))
const chiedi = (f: (i: string, o: RequestInit) => Promise<Response>, mia = '1.4.1', scadenzaMs = 200) => cercaVersioneNuova(mia, 'it', { fetch: f, scadenzaMs })

let viste: Array<[string, Opzioni]> = []
const nuova = await chiedi((i, o) => {
  viste.push([i, o as Opzioni])
  return risposta(JSON.stringify(buono))()
})
verifica('versione nuova, con la riga nella lingua dell\'app', nuova.esito.esito === 'nuova' && nuova.esito.versione === '1.4.2' && nuova.esito.novita === 'Corregge')
const [[indirizzo, o]] = viste
verifica('una sola richiesta, all\'indirizzo fisso, senza corpo', viste.length === 1 && indirizzo === INDIRIZZO_VERSIONE && indirizzo === 'https://lastra.cc/versione.json' && o.method === 'GET' && o.body === undefined)
verifica('senza cookie né cache, reindirizzamenti rifiutati, User-Agent fisso', o.credentials === 'omit' && o.cache === 'no-store' && o.redirect === 'error' && o.headers['User-Agent'] === 'Lastra')
verifica('nel registro le due versioni', nuova.riga === 'VERSIONE: controllo riuscito, disponibile 1.4.2, questa copia 1.4.1')
verifica('indirizzi delle guide', INDIRIZZI_GUIDA.it === 'https://lastra.cc/aggiornare-lastra/' && INDIRIZZI_GUIDA.en === 'https://lastra.cc/en/update-lastra/')
verifica('stessa versione e più vecchia: «ultima»', (await chiedi(risposta(JSON.stringify(buono)), '1.4.2')).esito.esito === 'ultima' && (await chiedi(risposta(JSON.stringify(buono)), '1.5.0')).esito.esito === 'ultima')

const reindirizzata = async (): Promise<Response> => Object.defineProperty(new Response(JSON.stringify(buono)), 'redirected', { value: true })
const guasti: Array<[string, (i: string, o: RequestInit) => Promise<Response>, string]> = [
  ['malformata', risposta('{"schema":1'), 'non valida'],
  ['pagina HTML', risposta('<!doctype html>'), 'non valida'],
  ['troppo grande', risposta(JSON.stringify({ ...buono, altro: 'x'.repeat(5000) })), 'troppo grande'],
  ['reindirizzata', reindirizzata, 'reindirizzata'],
  ['404', risposta('{}', 404), 'stato 404'],
  ['proxy che chiede le credenziali', risposta('', 407), 'stato 407'],
  ['rete assente', () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED')), 'net::ERR_INTERNET_DISCONNECTED'],
  ['errore con un indirizzo dentro', () => Promise.reject(new Error('connect ETIMEDOUT 10.1.2.3:443')), 'rete'],
  ['mai una risposta', () => new Promise<never>(() => undefined), 'scaduta'],
  ['corpo che non finisce', () => Promise.resolve(new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)) }))), 'scaduta']
]
for (const [nome, f, motivo] of guasti) {
  const r = await chiedi(f)
  verifica(`${nome}: non riuscito`, r.esito.esito === 'non-riuscito' && r.riga === `VERSIONE: controllo non riuscito (${motivo})`)
}
let interrotta = false
await chiedi((_i, op) => new Promise<never>(() => op.signal?.addEventListener('abort', () => (interrotta = true))))
verifica('alla scadenza la richiesta si interrompe', interrotta)
interrotta = false
await chiedi((_i, op) => {
  op.signal?.addEventListener('abort', () => (interrotta = true))
  return Promise.resolve(new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)) }), { status: 404 }))
})
verifica('un errore con un corpo che non finisce: la richiesta si interrompe', interrotta)

// ---- Quando si parla ----
const G = 86_400_000
const compilata = '2026-12-25'
const t0 = Date.parse(compilata)
verifica('promemoria: a 89 giorni no, a 91 sì', !promemoriaDovuto({}, compilata, t0 + 89 * G) && promemoriaDovuto({}, compilata, t0 + 91 * G))
verifica('promemoria: con l\'orologio indietro tace', !promemoriaDovuto({}, compilata, t0 - 400 * G))
verifica('promemoria: data illeggibile, tace', !promemoriaDovuto({}, '?', t0 + 400 * G))
verifica('promemoria: tace dopo un controllo recente, torna dopo 90 giorni', !promemoriaDovuto({ ultimoControllo: t0 + 50 * G }, compilata, t0 + 100 * G) && promemoriaDovuto({ ultimoControllo: t0 + 5 * G }, compilata, t0 + 100 * G))
verifica('promemoria: «Più tardi» vale 30 giorni', !promemoriaDovuto({ zittoPromemoria: t0 + 100 * G }, compilata, t0 + 129 * G) && promemoriaDovuto({ zittoPromemoria: t0 + 100 * G }, compilata, t0 + 131 * G))
verifica('promemoria: un «Più tardi» segnato nel futuro non zittisce per sempre', promemoriaDovuto({ zittoPromemoria: t0 + 900 * G }, compilata, t0 + 100 * G))
const zitto = { zittoVersione: { versione: '1.4.2', da: t0 } }
verifica('versione: «Più tardi» vale 7 giorni', versioneZittita(zitto, '1.4.2', t0 + 6 * G) && !versioneZittita(zitto, '1.4.2', t0 + 8 * G))
verifica('versione: una ancora più nuova si annuncia subito', !versioneZittita(zitto, '1.4.3', t0 + G))
verifica('ricordi rovinati: come mai chiesto', [null, '', '{', '3', 'null', '{"consenso":"forse"}'].every((x) => leggiRicordi(x).consenso === undefined))
const giro = { consenso: 'si' as const, ultimoControllo: 5, zittoVersione: { versione: '1.4.2', da: 7 }, zittoPromemoria: 9 }
verifica('ricordi: andata e ritorno', JSON.stringify(leggiRicordi(JSON.stringify(giro))) === JSON.stringify(giro))
verifica('ricordi: i pezzi sbagliati si tolgono, gli altri restano', leggiRicordi('{"consenso":"no","ultimoControllo":"x","zittoVersione":{"versione":3}}').consenso === 'no')

console.log(falliti === 0 ? 'versione: tutto a posto' : `versione: ${falliti} controlli non superati`)
process.exit(falliti === 0 ? 0 : 1)
