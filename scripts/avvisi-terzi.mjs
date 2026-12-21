// Genera THIRD-PARTY-NOTICES.txt (alla radice del progetto) dai moduli che il build mette davvero nei
// bundle: main, preload, renderer e worker. Non legge package.json per sapere che cosa c'è: lancia lo
// stesso build di `npm run build` (stessa configurazione, stessi plugin) in una cartella temporanea,
// con in più un plugin che si limita a leggere l'elenco dei moduli di ogni bundle. Il plugin non
// trasforma nulla: il bundle resta identico (si verifica con --uscita e un confronto byte per byte con out/).
//
//   node scripts/avvisi-terzi.mjs            scrive THIRD-PARTY-NOTICES.txt
//   node scripts/avvisi-terzi.mjs --verifica esce 1 se il file versionato non corrisponde al bundle
//   --salva-moduli <file.json>               salva l'elenco dei moduli raccolti dal build
//   --moduli-da <file.json>                  salta il build e usa un elenco salvato (prove)
//   --uscita <cartella>                      tiene il bundle prodotto qui (per confrontarlo con out/)
//
// Ogni modulo entra con nome, versione, licenza e testo completo. Un modulo senza licenza riconosciuta
// o senza testo della licenza fa uscire con errore. Per i codec wasm i testi dei sorgenti C/C++ da cui
// nascono stanno in scripts/licenze-codec/ (elenco.json li collega ai pacchetti npm), così lo script gira
// senza rete. Le licenze con condizioni particolari si segnalano a video, non si decidono qui.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const radice = resolve(dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(radice)
const CARTELLA_LICENZE = join(radice, 'scripts', 'licenze-codec')
const FILE_AVVISI = join(radice, 'THIRD-PARTY-NOTICES.txt')

const args = process.argv.slice(2)
const verifica = args.includes('--verifica')
const valoreDi = (nome) => (args.includes(nome) ? args[args.indexOf(nome) + 1] : null)
const salvaModuli = valoreDi('--salva-moduli')
const moduliDa = valoreDi('--moduli-da')
const uscitaFissa = valoreDi('--uscita')

function fallisci(messaggio) {
  console.error(`ERRORE: ${messaggio}`)
  process.exit(1)
}

// Identificatori SPDX riconosciuti. Quelli in DA_SEGNALARE hanno condizioni oltre alla sola
// conservazione dell'avviso (copyleft, riuso del file, clausole speciali): si elencano a video.
const RICONOSCIUTE = new Set([
  'MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0',
  'Unlicense', 'Zlib', 'MIT-0', 'Python-2.0', 'CC-BY-4.0', 'IJG', 'NCSA', 'LLVM-exception', 'BSL-1.0', 'WTFPL'
])
const DA_SEGNALARE = {
  'Apache-2.0': 'clausola di brevetti e obbligo di riportare le modifiche e gli eventuali NOTICE',
  'Python-2.0': 'licenza della PSF: riportare avviso e testo, nome PSF non usabile per promuovere',
  'CC-BY-4.0': 'attribuzione obbligatoria (licenza di contenuti, non di software)',
  IJG: 'la documentazione deve dire che il software si basa in parte sul lavoro dell\'Independent JPEG Group',
  NCSA: 'licenza dell\'Università dell\'Illinois: avviso e nome dei contribuenti non usabile per promuovere',
  'LLVM-exception': 'Apache-2.0 con eccezione LLVM',
  'BSL-1.0': 'Boost Software License: per i soli binari non richiede di riportare l\'avviso, per il codice sorgente sì',
  WTFPL: 'licenza permissiva senza testo di attribuzione (qui in alternativa MIT)'
}
const COPYLEFT = /^(A?GPL|LGPL|MPL|EPL|CDDL|EUPL|OSL|CC-BY-(NC|SA|ND))/

const elenco = JSON.parse(readFileSync(join(CARTELLA_LICENZE, 'elenco.json'), 'utf8'))
const leggiTesto = (file) => {
  const p = join(CARTELLA_LICENZE, file)
  if (!existsSync(p)) fallisci(`manca il testo di licenza ${p}`)
  const testo = readFileSync(p, 'utf8').replace(/\r\n/g, '\n').trim()
  if (!testo) fallisci(`il testo di licenza ${p} è vuoto`)
  return testo
}

// I testi presi da fuori valgono per la versione da cui sono stati presi: a un aggiornamento si rileggono.
function controllaVersione(m) {
  const attesa = elenco.versioni?.[m.nome]
  if (attesa !== m.versione) fallisci(`${m.nome}@${m.versione}: i testi in scripts/licenze-codec/ sono della ${attesa ?? 'versione non dichiarata'}; rileggerli e aggiornare «versioni» in elenco.json`)
}

// ---- 1. i moduli che il build mette nei bundle ----

async function raccogliModuli() {
  const { build } = await import('electron-vite')
  const trovati = new Map() // percorso della cartella del pacchetto -> { dove:Set }
  const esterni = new Set()
  const base = join(radice, 'node_modules') + '/'
  const registra = (id, dove) => {
    const pulito = id.replace(/^\0/, '').replace(/\?.*$/, '')
    const i = pulito.lastIndexOf('/node_modules/')
    if (i < 0) return
    const resto = pulito.slice(i + '/node_modules/'.length).split('/')
    const nome = resto[0].startsWith('@') ? `${resto[0]}/${resto[1]}` : resto[0]
    const cartella = pulito.slice(0, i) + '/node_modules/' + nome
    if (!trovati.has(cartella)) trovati.set(cartella, new Set())
    trovati.get(cartella).add(dove)
  }
  const plugin = (dove) => ({
    name: `avvisi-terzi-${dove}`,
    generateBundle(_opzioni, bundle) {
      for (const pezzo of Object.values(bundle)) {
        if (pezzo.type === 'chunk') {
          // Solo i moduli che hanno lasciato codice nel bundle: gli altri sono stati potati.
          for (const [id, m] of Object.entries(pezzo.modules)) if (m.renderedLength > 0) registra(id, dove)
          for (const imp of [...pezzo.imports, ...pezzo.dynamicImports]) esterni.add(imp)
        } else {
          for (const o of pezzo.originalFileNames ?? []) registra(resolve(radice, o), dove)
        }
      }
    }
  })
  const uscita = uscitaFissa ? resolve(uscitaFissa) : mkdtempSync(join(tmpdir(), 'lastra-avvisi-'))
  try {
    // Lo stesso build di `npm run build`, ma in una cartella temporanea e con un plugin in più per
    // ogni destinazione (i worker hanno un build annidato con i propri plugin).
    await build({
      configFile: 'electron.vite.config.ts',
      logLevel: 'warn',
      plugins: [plugin('bundle')],
      worker: { plugins: () => [plugin('worker')] },
      build: { outDir: uscita }
    })
  } finally {
    if (!uscitaFissa) rmSync(uscita, { recursive: true, force: true })
  }
  // Moduli lasciati fuori dal bundle ma importati a runtime dal main e dal preload (`dependencies`,
  // che electron-builder mette in app.asar/node_modules): si prendono con le loro dipendenze.
  const radiciEsterne = [...esterni]
    .filter((m) => !m.startsWith('node:') && !m.startsWith('.') && !m.startsWith('/'))
    .filter((m) => m !== 'electron' && !builtinModules.includes(m.split('/')[0]))
  const moduli = new Map()
  const aggiungi = (cartella, dove) => {
    const pj = join(cartella, 'package.json')
    if (!existsSync(pj)) return
    const meta = JSON.parse(readFileSync(pj, 'utf8'))
    const chiave = `${meta.name}@${meta.version}`
    if (!moduli.has(chiave)) moduli.set(chiave, { nome: meta.name, versione: meta.version, cartella: cartella.slice(radice.length + 1), dove: new Set() })
    for (const d of dove) moduli.get(chiave).dove.add(d)
    return meta
  }
  for (const [cartella, dove] of trovati) aggiungi(cartella, dove)
  const visti = new Set()
  const scendi = (nome, dove) => {
    if (visti.has(nome)) return
    visti.add(nome)
    const meta = aggiungi(join(base, nome), dove)
    for (const d of Object.keys(meta?.dependencies ?? {})) scendi(d, dove)
  }
  for (const m of radiciEsterne) {
    const parti = m.split('/')
    scendi(m.startsWith('@') ? `${parti[0]}/${parti[1]}` : parti[0], ['esterno (app.asar/node_modules)'])
  }
  return [...moduli.values()]
    .map((m) => ({ ...m, dove: [...m.dove].sort() }))
    .sort((a, b) => (a.nome + a.versione).localeCompare(b.nome + b.versione))
}

// ---- 2. licenza e testo di ogni modulo ----

function licenzaDichiarata(meta) {
  if (typeof meta.license === 'string') return meta.license
  if (meta.license?.type) return meta.license.type
  if (Array.isArray(meta.licenses)) return meta.licenses.map((l) => l.type ?? l).join(' OR ')
  return null
}

function identificatori(espressione) {
  return espressione.split(/[\s()]+/).filter((t) => t && !['AND', 'OR', 'WITH'].includes(t))
}

const FILE_LICENZA = /^(licen[cs]e|copying|unlicense|notice)([-._].*)?$/i

function testiDelPacchetto(cartella) {
  return readdirSync(cartella)
    .filter((f) => FILE_LICENZA.test(f) && !/\.(js|ts|json|mjs|cjs)$/i.test(f))
    .sort()
    .map((f) => ({ file: f, testo: readFileSync(join(cartella, f), 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '') }))
    .filter((t) => t.testo.length > 0)
}

function descrivi(moduli) {
  const segnalazioni = []
  const voci = []
  for (const m of moduli) {
    const cartella = join(radice, m.cartella)
    const meta = JSON.parse(readFileSync(join(cartella, 'package.json'), 'utf8'))
    const sostituto = elenco.pacchettiSenzaFile?.[m.nome]
    let licenza = licenzaDichiarata(meta)
    let testi = testiDelPacchetto(cartella)
    let nota = null
    if (sostituto) {
      controllaVersione(m)
      // Il pacchetto non porta il testo (o lo porta incompleto): si prende dal repository ufficiale.
      testi = [{ file: `from ${sostituto.fonte}`, testo: leggiTesto(sostituto.file) }]
      licenza = licenza ?? sostituto.licenza
      nota = sostituto.nota ?? null
    }
    if (!licenza) fallisci(`${m.nome}@${m.versione}: nessuna licenza dichiarata in package.json`)
    const ids = identificatori(licenza)
    const sconosciute = ids.filter((i) => !RICONOSCIUTE.has(i) && !COPYLEFT.test(i))
    if (sconosciute.length) fallisci(`${m.nome}@${m.versione}: licenza non riconosciuta «${licenza}»`)
    if (testi.length === 0) fallisci(`${m.nome}@${m.versione}: nessun testo di licenza nel pacchetto e nessun sostituto in scripts/licenze-codec/elenco.json`)
    const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url ?? meta.homepage ?? ''
    for (const i of ids) {
      if (COPYLEFT.test(i)) segnalazioni.push(`${m.nome}@${m.versione}: ${i} (copyleft o simile)`)
      else if (DA_SEGNALARE[i]) segnalazioni.push(`${m.nome}@${m.versione}: ${i}: ${DA_SEGNALARE[i]}`)
    }
    if (nota) segnalazioni.push(`${m.nome}@${m.versione}: ${nota}`)
    voci.push({
      titolo: `${m.nome} ${m.versione}`,
      licenza,
      fonte: repo.replace(/^git\+/, '').replace(/\.git$/, ''),
      testi,
      nota
    })
  }
  return { voci, segnalazioni }
}

function descriviCodec(moduli) {
  const presenti = new Set(moduli.map((m) => m.nome))
  const sospetti = [...presenti].filter((n) => n.startsWith('@cornerstonejs/codec-'))
  const coperti = new Set((elenco.componenti ?? []).flatMap((c) => c.pacchetti))
  for (const s of sospetti) if (!coperti.has(s)) fallisci(`${s} è nel bundle ma elenco.json non dice da quali sorgenti C/C++ nasce`)
  for (const m of moduli) if (sospetti.includes(m.nome)) controllaVersione(m)
  const voci = []
  const segnalazioni = []
  for (const c of elenco.componenti ?? []) {
    if (!c.pacchetti.some((p) => presenti.has(p))) continue
    voci.push({ titolo: `${c.nome} ${c.versione}`, licenza: c.licenza, fonte: c.fonte, testi: c.file.map((f) => ({ file: f, testo: leggiTesto(f) })), usatoDa: c.pacchetti.filter((p) => presenti.has(p)) })
    if (c.segnalazione) segnalazioni.push(`${c.nome}: ${c.segnalazione}`)
  }
  return { voci, segnalazioni }
}

// ---- 3. il testo del file ----

const LINEA = '-'.repeat(78)

function componi(moduli) {
  const npm = descrivi(moduli)
  const codec = descriviCodec(moduli)
  const righe = []
  righe.push('THIRD-PARTY NOTICES')
  righe.push('')
  righe.push('Lastra includes the third-party components listed below. Each is distributed under its own')
  righe.push('licence, reproduced in full; where a package ships no licence file, a note says which text is')
  righe.push('reproduced and where it comes from. The list is generated from the modules that the build actually')
  righe.push('puts in the application bundles (main process, preload, renderer and web workers), not from')
  righe.push('package.json. Lastra itself is licensed as described in LICENSE.md and ADDITIONAL-TERMS.md.')
  righe.push('')
  righe.push('Electron and Chromium ship with their own notices, kept as the Electron project distributes')
  righe.push('them: LICENSE.electron.txt and LICENSES.chromium.html next to Lastra.exe on Windows, and next')
  righe.push('to Lastra.app (and in Lastra.app/Contents/Resources/legale/) on macOS.')
  righe.push('')
  righe.push('PART 1. JavaScript modules in the application bundles')
  const sezione = (v) => {
    righe.push('')
    righe.push(LINEA)
    righe.push(v.titolo)
    righe.push(`Licence: ${v.licenza}`)
    if (v.fonte) righe.push(`Source: ${v.fonte}`)
    if (v.usatoDa) righe.push(`Used by: ${v.usatoDa.join(', ')}`)
    if (v.nota) righe.push(`Note: ${v.nota}`)
    for (const t of v.testi) {
      righe.push('')
      if (v.testi.length > 1 || t.file.startsWith('from ')) righe.push(`[${t.file}]`)
      righe.push(t.testo)
    }
  }
  for (const v of npm.voci) sezione(v)
  righe.push('')
  righe.push(LINEA)
  righe.push('')
  righe.push('PART 2. C and C++ sources compiled to WebAssembly')
  righe.push('')
  righe.push('The DICOM image codecs (the @cornerstonejs/codec-* packages above) are C and C++ libraries')
  righe.push('compiled to WebAssembly with Emscripten. Their licences, and those of the libraries they')
  righe.push('embed, are reproduced here, with the version or commit the packages were built from.')
  righe.push('')
  righe.push('This software is based in part on the work of the Independent JPEG Group.') // la chiede la licenza IJG
  for (const v of codec.voci) sezione(v)
  righe.push('')
  return { testo: righe.join('\n'), segnalazioni: [...npm.segnalazioni, ...codec.segnalazioni] }
}

// ---- 4. esecuzione ----

const moduli = moduliDa ? JSON.parse(readFileSync(moduliDa, 'utf8')) : await raccogliModuli()
if (salvaModuli) writeFileSync(salvaModuli, JSON.stringify(moduli, null, 1))
const { testo, segnalazioni } = componi(moduli)

console.log(`${moduli.length} moduli nei bundle:`)
for (const m of moduli) console.log(`  ${m.nome}@${m.versione}  [${m.dove.join(', ')}]`)
if (segnalazioni.length) {
  console.log('\nLicenze con condizioni particolari (da riferire, non decise qui):')
  for (const s of segnalazioni) console.log(`  - ${s}`)
}

if (verifica) {
  const attuale = existsSync(FILE_AVVISI) ? readFileSync(FILE_AVVISI, 'utf8') : ''
  if (attuale === testo) {
    console.log('\nTHIRD-PARTY-NOTICES.txt corrisponde al bundle')
  } else {
    const titoli = (t) => new Set(t.split('\n').filter((r, i, a) => a[i - 1] === LINEA && r !== LINEA))
    const a = titoli(attuale)
    const n = titoli(testo)
    const manca = [...n].filter((x) => !a.has(x))
    const inPiu = [...a].filter((x) => !n.has(x))
    console.error('\nERRORE: THIRD-PARTY-NOTICES.txt non corrisponde al bundle')
    if (manca.length) console.error(`  nel bundle e non nel file: ${manca.join('; ')}`)
    if (inPiu.length) console.error(`  nel file e non nel bundle: ${inPiu.join('; ')}`)
    if (!manca.length && !inPiu.length) console.error('  stessi moduli, ma i testi sono diversi')
    process.exit(1)
  }
} else {
  writeFileSync(FILE_AVVISI, testo)
  console.log(`\nScritto ${FILE_AVVISI} (${testo.length} caratteri)`)
}
