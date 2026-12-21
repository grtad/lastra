// Genera le cartelle di prova di «chiudi un solo studio» e dell'esportazione, accanto a testdata/:
//  - testdata-coppia/  una radice con DICOMDIR e due studi di due pazienti (X e Y), referti PDF,
//    copie, un file senza SOP, uno non censito, il file tollerante S1/S2, le sentinelle del registro;
//  - testdata-ambiguo/ due studi che dichiarano la stessa SeriesInstanceUID e uno senza
//    StudyInstanceUID;
//  - testdata-esporta/ le radici dell'autorun dell'esportazione: un multiframe, un referto,
//    file senza preambolo, senza SOP, Deflated, e le identità di `ESPORTA-IDENTITA` (`esporta-dati.mjs`);
//  - testdata-riordino/ quattro TC numerate dalla testa ai piedi, con DICOMDIR (stesso modulo).
// Deterministico: due esecuzioni danno file identici (UID fissi, nessun orologio). Tocca solo
// queste cartelle, togliendone i file estranei. Il contenuto è in `chiusura-dati.mjs`.
//
// Uso: node scripts/make-test-chiusura.mjs [--base <cartella>]   (default: radice del progetto)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { generaAmbiguo, generaCoppia } from './chiusura-dati.mjs'
import { generaEsporta, generaRiordino } from './esporta-dati.mjs'

const COPPIA = 'testdata-coppia'
const AMBIGUO = 'testdata-ambiguo'
const ESPORTA = 'testdata-esporta'
const RIORDINO = 'testdata-riordino'

/**
 * Porta `<base>/<nome>` a contenere esattamente i file della generazione. Non cancella e ricrea la
 * cartella: in una cartella sincronizzata (iCloud Drive) ogni ricreazione rimetteva i file di prima come
 * doppioni («IMG_01 2.dcm»), e i passi che aprono una cartella senza DICOMDIR li contavano
 * (`ESPORTA-IDENTITA` e `test:dati-chiusura` rossi su codice sano). Scrive i soli file cambiati
 * e toglie quelli estranei, doppioni compresi, solo dentro questa cartella.
 */
export function scrivi(base, nome, files) {
  const dir = join(base, nome)
  const attesi = new Set([...files.keys()].map((rel) => join(dir, ...rel.split('/'))))
  if (existsSync(dir)) {
    for (const voce of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const percorso = join(voce.parentPath, voce.name)
      if (!voce.isDirectory() && !attesi.has(percorso)) rmSync(percorso)
    }
  }
  for (const [rel, buf] of files) {
    const dest = join(dir, ...rel.split('/'))
    if (existsSync(dest) && readFileSync(dest).equals(Buffer.from(buf))) continue
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, buf)
  }
  return dir
}

export function riepilogo(titolo, voci) {
  console.log(`\n${titolo}`)
  for (const v of voci) {
    const sop = v.sop ?? ''
    const dich = v.sopDicomdir !== undefined && v.sopDicomdir !== v.sop ? ` (DICOMDIR: ${v.sopDicomdir})` : ''
    console.log(`  ${String(v.rel).padEnd(52)} ${String(v.ruolo).padEnd(24)} ${sop}${dich}`)
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)
if (isMain) {
  const i = process.argv.indexOf('--base')
  const base = i >= 0 ? resolve(process.argv[i + 1]) : join(import.meta.dirname, '..')

  const coppia = generaCoppia()
  scrivi(base, COPPIA, coppia.files)
  const ambiguo = generaAmbiguo()
  scrivi(base, AMBIGUO, ambiguo.files)

  // Le radici dell'autorun dell'esportazione (`esporta-dati.mjs`).
  const esporta = generaEsporta()
  scrivi(base, ESPORTA, esporta.files)
  console.log(`\n${ESPORTA}/ (${esporta.files.size} file)`)
  const riordino = generaRiordino()
  scrivi(base, RIORDINO, riordino)
  console.log(`${RIORDINO}/ (${riordino.size} file)`)

  riepilogo(`${COPPIA}/ (${coppia.files.size} file)`, coppia.voci)
  console.log('\n  UID')
  for (const [k, v] of Object.entries(coppia.uid)) console.log(`    ${k.padEnd(14)} ${v}`)
  console.log(`  Pazienti: X ${coppia.pazienti.X.nome} (${coppia.pazienti.X.id}), Y ${coppia.pazienti.Y.nome} (${coppia.pazienti.Y.id})`)
  console.log(`  FrameOfReference comune a XB e YB: ${coppia.uid.forComune}`)
  console.log(
    `  File tollerante: ${coppia.tollerante.rel} (indice ${coppia.tollerante.indice} su ${coppia.serieLunga.quante}; ` +
      `lo scanner ne legge uno solo per serie sopra ${coppia.serieLunga.soglia}, l'indice 0)`
  )
  riepilogo(`${AMBIGUO}/ (${ambiguo.files.size} file, senza DICOMDIR)`, ambiguo.voci)
  console.log(`\n  Serie condivisa da A e B: ${ambiguo.uid.serieComune}; studio A ${ambiguo.uid.studioA}, studio B ${ambiguo.uid.studioB}; studio C senza StudyInstanceUID`)
}
