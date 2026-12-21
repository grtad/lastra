// Regressione del controllo di accesso di dicomfs://, con la semantica Windows verificata
// da macOS: il bug che rendeva inservibile "Apri CD" (radice unità `D:\`) si vedeva solo
// sul target reale, dove non c'è modo di eseguire la suite.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = join(here, '..')

// path-guard.ts è TypeScript: lo si transpila al volo con esbuild, già dipendenza del progetto.
const out = mkdtempSync(join(tmpdir(), 'dview-pathguard-'))
const bundle = join(out, 'path-guard.mjs')
execFileSync(join(root, 'node_modules/.bin/esbuild'), [
  join(root, 'src/main/path-guard.ts'),
  '--bundle',
  '--platform=node',
  '--format=esm',
  `--outfile=${bundle}`
])
const { isAllowedIn } = await import(bundle)

const casi = [
  // [flavour, radici autorizzate, file richiesto, accesso atteso]
  ['win32', ['D:\\'], 'D:\\DICOM\\IM000001', true, 'Apri CD sulla radice dell\'unità'],
  ['win32', ['D:\\'], 'D:\\IM000001', true, 'immagini alla radice del CD'],
  ['win32', ['D:\\'], 'D:\\', true, 'la radice stessa'],
  ['win32', ['D:\\DICOM'], 'D:\\DICOM\\S1\\IM1', true, 'Apri su sottocartella'],
  ['win32', ['D:\\DICOM'], 'D:\\DICOMX\\IM1', false, 'prefisso ingannevole'],
  ['win32', ['D:\\'], 'C:\\Windows\\notepad.exe', false, 'altro volume'],
  ['win32', ['D:\\DICOM'], 'D:\\DICOM\\..\\segreto.dcm', false, 'risalita fuori radice'],
  ['win32', [], 'D:\\DICOM\\IM1', false, 'dopo Chiudi: nessuna radice'],
  ['posix', ['/Volumes/CD'], '/Volumes/CD/DICOM/IM1', true, 'volume montato'],
  ['posix', ['/Volumes/CD'], '/Volumes/CD2/IM1', false, 'prefisso ingannevole'],
  ['posix', ['/Volumes/CD'], '/etc/passwd', false, 'fuori dal volume'],
  ['posix', [], '/Volumes/CD/IM1', false, 'dopo Chiudi: nessuna radice']
]

let falliti = 0
for (const [flavour, radici, file, atteso, nota] of casi) {
  const path = nodePath[flavour]
  const roots = radici.map((r) => path.resolve(r))
  const esito = isAllowedIn(roots, file, path)
  const ok = esito === atteso
  if (!ok) falliti++
  console.log(`${ok ? 'ok  ' : 'FAIL'} [${flavour}] ${nota}: ${file} → ${esito} (atteso ${atteso})`)
}

rmSync(out, { recursive: true, force: true })
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
