// Esegue le suite di collaudo. `npm test` le lancia tutte, una riga per suite, e esce con 1 se
// una sola è rossa (dopo averle eseguite tutte); `npm test -- --veloce` salta `protocollo`
// (156 s dei 199 totali). `npm run test:<nome>` (o `node scripts/test.mjs <nome> [argomenti]`)
// lancia una suite sola, con l'uscita in chiaro e gli argomenti in più passati alla suite.
// Ogni suite TypeScript è compilata con esbuild in node_modules/.cache/<file>.mjs e lanciata:
// alias, banner e define di ciascuna stanno nella tabella qui sotto.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const radice = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const esbuild = path.join(radice, 'node_modules/.bin/esbuild')

const MOCK_CS = '--alias:@cornerstonejs/core=./scripts/mock-cs-core.ts'
const MOCK_ELECTRON = '--alias:electron=./scripts/mock-electron.ts'
// Il bundle ESM non ha `require`: i moduli CommonJS dentro (dicom-parser, fs) lo chiedono.
const BANNER = "--banner:js=import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);"
const DEFINE_DIRNAME = '--define:__dirname="/nonexistent"'

// nome: file (senza scripts/ e senza .ts; se manca è test-<nome>), opzioni in più di esbuild,
// oppure `mjs` per le suite che girano senza bundle; `dati`: cartelle di prova fuori da git e il
// generatore che le crea, lanciato prima della suite se una manca (in un clone nuovo non ci sono).
const SUITE = {
  paths: { mjs: 'test-path-guard.mjs' },
  guard: { opzioni: [BANNER], file: 'test-dicomfs-guard' },
  impronta: {},
  index: {},
  chiusura: {},
  coda: { file: 'test-coda-transizioni' },
  display: { opzioni: [MOCK_CS], file: 'test-display-d4' },
  nascita: {},
  informazioni: {},
  versione: {},
  lingua: { opzioni: [MOCK_ELECTRON, DEFINE_DIRNAME, BANNER] },
  invio: { opzioni: [BANNER], file: 'test-invio-blocchi' },
  'registro-grafica': { opzioni: [MOCK_ELECTRON, BANNER] },
  passata: { opzioni: [MOCK_CS, BANNER] },
  esiti: { opzioni: [MOCK_CS, BANNER], file: 'test-esiti-lettura' },
  allineamento: {},
  tastiera: {},
  catalogo: {},
  eta: {},
  dicomdir: { opzioni: [BANNER] },
  'dicomdir-scrittura': { opzioni: [BANNER] },
  scan: { opzioni: [BANNER] },
  'dati-chiusura': { opzioni: [BANNER], dati: { cartelle: ['testdata-coppia', 'testdata-ambiguo'], generatore: 'make-test-chiusura.mjs' } },
  protocollo: { file: 'test-protocollo-chiusura' },
  'protocollo-renderer': {},
  'esporta-renderer': {},
  'esporta-lettura': { opzioni: [BANNER] },
  'esporta-decisione': { opzioni: [BANNER] },
  'esporta-registro': { opzioni: [BANNER] },
  'esporta-censimento': { opzioni: [BANNER] },
  'esporta-part10': { opzioni: [BANNER] },
  'esporta-nomi': { opzioni: [BANNER] },
  'esporta-identita': { opzioni: [BANNER] },
  'esporta-parita': { opzioni: [MOCK_ELECTRON, BANNER] },
  'esporta-ciclo': { opzioni: [MOCK_ELECTRON, DEFINE_DIRNAME, BANNER] },
  'esporta-motore': { opzioni: [MOCK_ELECTRON, BANNER] },
  verifica: { mjs: 'test-verifica-autorun.mjs' },
  banco: { mjs: 'test-banco.mjs' }
}

// Compila (se serve) e lancia una suite; `stdio` è 'inherit' per la suite singola, 'pipe' nel giro
// completo. Restituisce il codice d'uscita (1 se il processo è morto per un segnale).
function esegui(nome, argomenti, stdio) {
  const s = SUITE[nome]
  const passi = []
  if (s.dati && s.dati.cartelle.some((c) => !existsSync(path.join(radice, c)))) {
    passi.push([process.execPath, [path.join('scripts', s.dati.generatore)]])
  }
  if (s.mjs) {
    passi.push([process.execPath, [path.join('scripts', s.mjs), ...argomenti]])
  } else {
    const file = s.file ?? `test-${nome}`
    const bundle = path.join('node_modules/.cache', `${file}.mjs`)
    passi.push([esbuild, [
      `scripts/${file}.ts`, '--bundle', '--platform=node', '--format=esm',
      ...(s.opzioni ?? []), `--outfile=${bundle}`
    ]])
    passi.push([process.execPath, [bundle, ...argomenti]])
  }
  let uscita = ''
  for (const [comando, args] of passi) {
    const r = spawnSync(comando, args, { cwd: radice, stdio: stdio === 'pipe' ? 'pipe' : 'inherit', encoding: 'utf8' })
    if (stdio === 'pipe') uscita += (r.stdout ?? '') + (r.stderr ?? '')
    if (r.error) {
      // Il processo non è partito (eseguibile assente, come dopo un install senza gli script di esbuild).
      const motivo = `${comando}: ${r.error.message}\n`
      if (stdio === 'pipe') uscita += motivo
      else console.error(motivo)
    }
    if (r.status !== 0) return { codice: r.status ?? 1, uscita }
  }
  return { codice: 0, uscita }
}

const [primo, ...resto] = process.argv.slice(2)
if (primo && !primo.startsWith('--')) {
  if (!SUITE[primo]) {
    console.error(`Suite sconosciuta: ${primo}. Suite: ${Object.keys(SUITE).join(', ')}`)
    process.exit(2)
  }
  process.exit(esegui(primo, resto, 'inherit').codice)
}

const veloce = process.argv.includes('--veloce')
const nomi = Object.keys(SUITE).filter((n) => !(veloce && n === 'protocollo'))
const rosse = []
const inizio = Date.now()
for (const nome of nomi) {
  const t0 = Date.now()
  const { codice, uscita } = esegui(nome, [], 'pipe')
  const durata = ((Date.now() - t0) / 1000).toFixed(1)
  console.log(`${codice === 0 ? 'ok  ' : 'ROSSO'} ${nome.padEnd(20)} ${durata.padStart(6)} s`)
  if (codice !== 0) {
    rosse.push(nome)
    console.log(uscita.replace(/^/gm, '    '))
  }
}
const totale = ((Date.now() - inizio) / 1000).toFixed(1)
console.log(`${nomi.length} suite in ${totale} s, ${rosse.length} rosse${rosse.length ? `: ${rosse.join(', ')}` : ''}`)
process.exit(rosse.length ? 1 : 0)
