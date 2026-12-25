// Chi aggiorna su Windows estrae lo zip nuovo sopra la copia che ha (guida `/aggiornare-lastra/`): un file che c'era in una
// versione pubblicata e nella nuova non c'è più gli resta nella cartella. Qui si confrontano i nomi con quelli di tutte le
// versioni pubblicate, perché se ne può saltare una. Avvisa e non ferma: prima di pubblicare si prova la sovrascrittura.
//
//   node scripts/confronta-nomi-zip.mjs <zip>             confronta con scripts/nomi-zip/*.txt
//   node scripts/confronta-nomi-zip.mjs <zip> --pubblicata X.Y.Z   dopo la Release: conserva i suoi nomi
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const elenchi = join(dirname(fileURLToPath(import.meta.url)), 'nomi-zip')
const [zip, comando, versione] = process.argv.slice(2)
if (!zip || (comando && (comando !== '--pubblicata' || !/^\d+\.\d+\.\d+$/.test(versione ?? '')))) {
  console.error('uso: node scripts/confronta-nomi-zip.mjs <zip> [--pubblicata X.Y.Z]')
  process.exit(2)
}
const righe = (testo) => testo.split('\n').filter(Boolean)
const nomi = righe(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8', maxBuffer: 1 << 26 })).sort()
if (comando) {
  writeFileSync(join(elenchi, `${versione}.txt`), nomi.join('\n') + '\n')
  console.log(`Nomi della ${versione} conservati: ${nomi.length}`)
} else {
  const presenti = new Set(nomi)
  let spariti = 0
  for (const f of readdirSync(elenchi).filter((x) => x.endsWith('.txt')).sort()) {
    const persi = righe(readFileSync(join(elenchi, f), 'utf8')).filter((n) => !presenti.has(n))
    spariti += persi.length
    if (persi.length) console.log(`ATTENZIONE: della ${f.slice(0, -4)} resterebbero nella cartella di chi aggiorna: ${persi.join(', ')}`)
  }
  console.log(spariti ? 'Prima di pubblicare si prova Lastra estratta sopra quella versione.' : 'Aggiornamento sopra le versioni pubblicate: nessun file resterebbe indietro.')
}
