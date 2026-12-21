// Controllo di uno zip o di un dmg di Lastra (o di una cartella) prima della pubblicazione. Esce 1 se qualcosa non va.
//
//   node scripts/controlla-zip.mjs <zip|cartella>... [--parole <file.json>]
//
// Per uno zip: lo estrae in una cartella temporanea (e con `asar extract` anche app.asar), poi
//   1. i file di licenza: LICENSE.md, ADDITIONAL-TERMS.md e THIRD-PARTY-NOTICES.txt accanto a Lastra.exe
//      (Windows) o a Lastra.app (Mac) e, identici byte per byte, in <resources>/legale/; accanto
//      all'eseguibile ci sono anche LICENSE.electron.txt e LICENSES.chromium.html (su Mac anche in legale/);
//   2. ciò che non deve esserci: data/, registro diagnostico, .dcm, DICOMDIR, .iso, source map,
//      file di sistema (.DS_Store, ._*);
//   3. le tracce personali: percorsi di casa (/Users/…, C:\Users\…), indirizzi di posta diversi da quello
//      pubblico e le parole del file indicato da --parole (o dalla variabile LASTRA_PAROLE).
// Per una cartella solo i punti 2 e 3 (serve per src/, build/, scripts/, configurazione).
//
// Le parole cercate (cognomi, ente, reparti, etichette di CD) sono dati personali e NON stanno in questo
// file, che un giorno sarà pubblico: si leggono da un JSON non versionato, per esempio
//   { "parole": ["cognome", { "testo": "SIGLA", "maiuscole": true, "intera": true }],
//     "ammessi": [ { "file": "regex sul percorso", "parola": "cognome", "motivo": "falso positivo noto" } ],
//     "email": ["altri indirizzi pubblici ammessi oltre a quello del progetto"] }
// Una parola è cercata senza distinzione di maiuscole, come sottostringa, in chiaro e in UTF-16; con
// `maiuscole` rispetta le maiuscole, con `intera` vuole i confini di parola. «ammessi» elenca i falsi
// positivi già visti (per esempio un nome di lingua dentro i dati di Chromium): il controllo li mostra,
// con il motivo, ma non li conta come errori. Senza file di parole il controllo gira ugualmente sulle
// regole generali (percorsi di casa, posta, file vietati) e lo dice.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const radice = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const iParole = args.indexOf('--parole')
const fileParole = iParole >= 0 ? args[iParole + 1] : process.env.LASTRA_PAROLE
const obiettivi = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--parole')
if (obiettivi.length === 0) {
  console.error('uso: node scripts/controlla-zip.mjs <zip|cartella>... [--parole <file.json>]')
  process.exit(2)
}

const FILE_LICENZA = ['LICENSE.md', 'ADDITIONAL-TERMS.md', 'THIRD-PARTY-NOTICES.txt']
const EMAIL_PUBBLICHE = new Set(['contact@lastra.cc'])

let errori = 0
let ammessi = 0
const segnala = (gravita, quale, dettaglio) => {
  if (gravita === 'errore') errori++
  console.log(`  ${gravita === 'errore' ? 'ERRORE' : gravita === 'ammesso' ? 'ammesso' : 'nota  '} ${quale}${dettaglio ? ': ' + dettaglio : ''}`)
}

// ---- le parole ----
let config = { parole: [], ammessi: [], email: [] }
if (fileParole && !existsSync(fileParole)) {
  console.error(`ERRORE: il file di parole ${fileParole} non esiste`)
  process.exit(2)
}
if (fileParole) {
  config = { parole: [], ammessi: [], email: [], ...JSON.parse(readFileSync(fileParole, 'utf8')) }
} else {
  console.log(`ATTENZIONE: nessun file di parole (né --parole né LASTRA_PAROLE): la ricerca dei dati personali è ridotta alle regole generali`)
}
const parole = config.parole.map((p) => (typeof p === 'string' ? { testo: p } : p))
const emailAmmesse = new Set([...EMAIL_PUBBLICHE, ...config.email.map((e) => e.toLowerCase())])
const ammessiRegole = config.ammessi.map((a) => ({ ...a, re: new RegExp(a.file) }))

function eAmmesso(percorso, parola) {
  return ammessiRegole.find((a) => a.re.test(percorso) && (a.parola ?? parola).toLowerCase() === parola.toLowerCase())
}

// ---- estrazione ----
const daPulire = []
function estrai(zip) {
  const cartella = mkdtempSync(join(tmpdir(), 'lastra-controllo-'))
  daPulire.push(cartella)
  if (process.platform === 'darwin') execFileSync('ditto', ['-x', '-k', zip, cartella])
  else execFileSync('unzip', ['-q', zip, '-d', cartella])
  return cartella
}

// Un dmg si monta in sola lettura e se ne copia il contenuto. Il suo .DS_Store (posizione delle icone) e lo
// sfondo ci devono essere: non si copiano, ma si guarda che non portino un percorso di casa.
function estraiDmg(dmg) {
  const base = mkdtempSync(join(tmpdir(), 'lastra-controllo-'))
  daPulire.push(base)
  const disco = join(base, 'disco')
  const copia = join(base, 'copia')
  mkdirSync(disco)
  mkdirSync(copia)
  execFileSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-mountpoint', disco, dmg])
  try {
    for (const nome of readdirSync(disco)) {
      const p = join(disco, nome)
      if (lstatSync(p).isSymbolicLink()) continue
      if (nome === '.DS_Store') {
        const buf = readFileSync(p)
        if (['latin1', 'utf16le'].some((c) => buf.includes(Buffer.from('/Users/', c))) || buf.includes(Buffer.from('/Users/', 'utf16le').swap16())) segnala('errore', nome, 'percorso di casa nella disposizione della finestra')
      } else if (nome === 'Lastra.app' || nome === 'Licences') execFileSync('ditto', [p, join(copia, nome)])
      else if (!['.background.tiff', '.background', '.VolumeIcon.icns', '.fseventsd', '.Trashes'].includes(nome)) segnala('errore', nome, 'non previsto nel dmg')
    }
  } finally {
    execFileSync('hdiutil', ['detach', '-quiet', disco])
  }
  return copia
}

function elencaFile(cartella) {
  const risultato = []
  const visita = (d) => {
    for (const nome of readdirSync(d)) {
      const p = join(d, nome)
      const s = lstatSync(p)
      if (s.isSymbolicLink()) continue
      if (s.isDirectory()) {
        risultato.push({ percorso: p, cartella: true })
        visita(p)
      } else risultato.push({ percorso: p, cartella: false })
    }
  }
  visita(cartella)
  return risultato
}

// ---- zone: i file di Electron e Chromium (dati binari non nostri) e il resto ----
const RUNTIME = /(\/Frameworks\/|\.pak$|\.dat$|\.bin$|\.dll$|\.dylib$|\.so$|\.exe$|\.node$|\/locales\/|LICENSES\.chromium\.html$|\/MacOS\/)/i
const eRuntime = (rel) => RUNTIME.test('/' + rel.replace(/\\/g, '/'))

// ---- ricerche ----
function cercaParole(percorso, rel, buf) {
  const latino = buf.toString('latin1')
  const minuscolo = latino.toLowerCase()
  for (const p of parole) {
    const t = p.testo
    const tracce = []
    const trova = (testo, haystack, confronta = (s) => s) => {
      const ago = confronta(testo)
      let i = haystack.indexOf(ago)
      while (i >= 0) {
        if (!p.intera || (!/\w/.test(haystack[i - 1] ?? '') && !/\w/.test(haystack[i + ago.length] ?? ''))) tracce.push(i)
        i = haystack.indexOf(ago, i + ago.length)
      }
    }
    if (p.maiuscole) trova(t, latino)
    else trova(t, minuscolo, (s) => s.toLowerCase())
    // UTF-16 (stringhe larghe di Windows e dei file di risorse)
    const largo = (s) => Buffer.from(s, 'utf16le')
    // UTF-8: una parola accentata in latin1 non si troverebbe (per le altre i byte sono gli stessi).
    if (/[^\x00-\x7f]/.test(t)) for (const v of [...new Set([t, t.toLowerCase(), t.toUpperCase()])]) if (buf.includes(v)) tracce.push(-1)
    const varianti = p.maiuscole ? [t] : [...new Set([t, t.toLowerCase(), t.toUpperCase(), t[0].toUpperCase() + t.slice(1).toLowerCase()])]
    for (const v of varianti) if (buf.indexOf(largo(v)) >= 0) tracce.push(-1)
    if (tracce.length === 0) continue
    const contesto = tracce[0] >= 0 ? latino.slice(Math.max(0, tracce[0] - 40), tracce[0] + t.length + 40).replace(/[^\x20-\x7e]/g, '.') : '(UTF-16)'
    const ammesso = eAmmesso(rel, t)
    if (ammesso) {
      ammessi++
      segnala('ammesso', `${rel}`, `«${t}» ×${tracce.length}, ${ammesso.motivo ?? 'falso positivo noto'}`)
    } else {
      segnala('errore', `${rel}`, `«${t}» ×${tracce.length}, contesto: …${contesto}…`)
    }
  }
}

const RE_CASA = /(\/Users\/(?!Shared\b)[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._ -]+\\|\/home\/[a-z_][a-z0-9_-]*\/)/g
const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g

function cercaGenerali(rel, buf) {
  if (eRuntime(rel)) return // i dati binari di Electron e Chromium non sono nostri: solo le parole
  if (buf.includes(0)) return // altri binari (immagini, icone)
  const testo = buf.toString('utf8')
  const terzi = /(^|\/)(node_modules|licenze-codec)\//.test(rel) || rel === 'THIRD-PARTY-NOTICES.txt' || rel === 'Licences/THIRD-PARTY-NOTICES.txt' || rel.endsWith('/legale/THIRD-PARTY-NOTICES.txt')
  for (const m of new Set(testo.match(RE_CASA) ?? [])) {
    if (eAmmesso(rel, m)) continue
    segnala('errore', rel, `percorso di casa «${m}»`)
  }
  if (terzi) return // gli indirizzi degli autori nelle librerie di terzi e negli avvisi sono di terzi
  for (const m of new Set(testo.match(RE_EMAIL) ?? [])) {
    if (emailAmmesse.has(m.toLowerCase())) continue
    if (eAmmesso(rel, m)) { ammessi++; continue }
    segnala('errore', rel, `indirizzo di posta «${m}»`)
  }
}

const VIETATI = [
  [/(^|\/)data(\/|$)/, 'cartella data/ (registro e dati dell\'uso)'],
  [/(^|\/)diagnostica(\/|$)/, 'cartella diagnostica/'],
  [/(^|\/)scansione-[^/]*\.(log|csv)$/, 'registro diagnostico'],
  [/\.dcm$/i, 'file DICOM'],
  [/(^|\/)DICOMDIR$/i, 'DICOMDIR'],
  [/\.iso$/i, 'immagine ISO'],
  [/\.map$/i, 'source map'],
  [/(^|\/)\.DS_Store$/, '.DS_Store'],
  [/(^|\/)\._/, 'file AppleDouble (._*)'],
  [/(^|\/)__MACOSX(\/|$)/, 'cartella __MACOSX'],
  [/(^|\/)\.git(\/|$)/, 'cartella .git']
]

function scansiona(base, etichetta, { saltaRuntimeVietati = false } = {}) {
  const file = elencaFile(base)
  let letti = 0
  for (const f of file) {
    const rel = relative(base, f.percorso).split('\\').join('/')
    for (const [re, quale] of VIETATI) if (re.test(rel + (f.cartella ? '/' : ''))) {
      // dentro node_modules di terzi (app.asar) i .map non esistono, ma una cartella `data` di un modulo sì: non conta
      if (/(^|\/)node_modules\//.test(rel) && quale.startsWith('cartella data')) continue
      segnala('errore', rel, `${quale} non deve entrare nel pacchetto`)
    }
    // le parole valgono anche per i nomi dei percorsi
    for (const p of parole) {
      const nome = p.maiuscole ? rel : rel.toLowerCase()
      if (nome.includes(p.maiuscole ? p.testo : p.testo.toLowerCase())) segnala('errore', rel, `«${p.testo}» nel nome del percorso`)
    }
    if (f.cartella) continue
    if (statSync(f.percorso).size > 600 * 1024 * 1024) { segnala('nota', rel, 'troppo grande per la ricerca'); continue }
    const buf = readFileSync(f.percorso)
    // Un DICOM senza estensione (IM000001) si riconosce dal contenuto, come fa Lastra.
    if (buf.toString('latin1', 128, 132) === 'DICM') segnala('errore', rel, 'file DICOM (dal contenuto)')
    cercaParole(f.percorso, rel, buf)
    cercaGenerali(rel, buf)
    letti++
  }
  console.log(`  [${etichetta}] ${file.filter((f) => !f.cartella).length} file letti`)
}

// ---- controllo di uno zip ----
function controllaZip(zip) {
  console.log(`\n== ${zip}`)
  if (!existsSync(zip)) { errori++; console.log('  ERRORE: file inesistente'); return }
  const dmg = zip.endsWith('.dmg')
  const estratto = dmg ? estraiDmg(zip) : estrai(zip)
  const radiceZip = [estratto, ...readdirSync(estratto).map((n) => join(estratto, n))]
    .filter((d) => lstatSync(d).isDirectory())
    .find((d) => existsSync(join(d, 'Lastra.exe')) || existsSync(join(d, 'Lastra.app')))
  // Fuori dall'app le licenze stanno accanto a Lastra.exe, nel dmg in Licences/.
  const fuori = dmg ? join(estratto, 'Licences') : radiceZip
  if (!radiceZip) { errori++; console.log('  ERRORE: né Lastra.exe né Lastra.app nello zip'); return }
  const mac = existsSync(join(radiceZip, 'Lastra.app'))
  console.log(`  tipo: ${mac ? 'macOS (Lastra.app)' : 'Windows (Lastra.exe)'}, cartella: ${relative(estratto, radiceZip) || '(radice dello zip)'}`)
  const risorse = mac ? join(radiceZip, 'Lastra.app', 'Contents', 'Resources') : join(radiceZip, 'resources')

  // 1. i file di licenza, accanto all'eseguibile e in <resources>/legale/
  for (const nome of FILE_LICENZA) {
    const accanto = join(fuori, nome)
    const dentro = join(risorse, 'legale', nome)
    if (!existsSync(accanto)) segnala('errore', nome, dmg ? 'manca nella cartella Licences del dmg' : 'manca accanto a ' + (mac ? 'Lastra.app' : 'Lastra.exe'))
    else if (!readFileSync(accanto).equals(readFileSync(join(radice, nome)))) segnala('errore', nome, 'accanto all\'eseguibile è diverso da quello del progetto')
    if (!existsSync(dentro)) segnala('errore', nome, `manca in ${relative(radiceZip, join(risorse, 'legale'))}/`)
    else if (existsSync(accanto) && !readFileSync(accanto).equals(readFileSync(dentro))) segnala('errore', nome, 'la copia in legale/ è diversa da quella accanto all\'eseguibile')
  }
  for (const nome of ['LICENSE.electron.txt', 'LICENSES.chromium.html']) {
    // Il testo di Chromium cambia da una piattaforma all'altra: si chiede che ci sia e non sia vuoto.
    const pieno = (p) => existsSync(p) && statSync(p).size > 500
    if (!pieno(join(fuori, nome))) segnala('errore', nome, 'manca o è vuoto (è l\'avviso di Electron e Chromium)')
    if (mac && !pieno(join(risorse, 'legale', nome))) segnala('errore', nome, 'manca o è vuoto in legale/ dentro l\'app')
  }
  if (existsSync(join(fuori, 'THIRD-PARTY-NOTICES.txt')) && statSync(join(fuori, 'THIRD-PARTY-NOTICES.txt')).size < 50_000) {
    segnala('errore', 'THIRD-PARTY-NOTICES.txt', 'troppo corto per contenere le licenze dei moduli')
  }

  // 2 e 3. il contenuto dello zip, poi quello di app.asar
  scansiona(estratto, dmg ? 'dmg' : 'zip')
  const asar = join(risorse, 'app.asar')
  if (!existsSync(asar)) segnala('errore', 'app.asar', 'manca')
  else {
    const dest = mkdtempSync(join(tmpdir(), 'lastra-asar-'))
    daPulire.push(dest)
    execFileSync(join(radice, 'node_modules', '.bin', 'asar'), ['extract', asar, dest])
    scansiona(dest, 'app.asar')
  }
}

function controllaCartella(cartella) {
  console.log(`\n== ${cartella}`)
  scansiona(cartella, basename(cartella))
}

try {
  for (const o of obiettivi) {
    const p = resolve(o)
    if (existsSync(p) && statSync(p).isDirectory()) controllaCartella(p)
    else controllaZip(p)
  }
} finally {
  for (const d of daPulire) rmSync(d, { recursive: true, force: true })
}

console.log(`\n${errori === 0 ? 'OK' : 'FALLITO'}: ${errori} errori, ${ammessi} ammessi`)
process.exit(errori === 0 ? 0 : 1)
