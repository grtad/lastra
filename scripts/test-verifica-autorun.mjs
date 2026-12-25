// Prova di scripts/verifica-autorun.mjs su log fatti a mano.
// `npm run test:verifica`. Non lancia Electron: costruisce i log in una cartella temporanea,
// usa gli attesi, il manifest e gli screenshot di scripts/fixture-verifica/ e lancia il
// verificatore come processo figlio, controllando codice d'uscita e messaggio. Con la variabile
// VERIFICA_AUTORUN si prova un'altra copia del verificatore (serve alle mutazioni a mano).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const qui = path.dirname(fileURLToPath(import.meta.url))
const radice = path.resolve(qui, '..')
const fx = path.join(qui, 'fixture-verifica')
const verificatore = process.env.VERIFICA_AUTORUN ?? path.join(qui, 'verifica-autorun.mjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verifica-autorun-'))
const attesi = path.join(fx, 'esiti-attesi.txt')
const shots = path.join(fx, 'shots')
const manRossi = path.join(fx, 'manifest-rossi.txt')
const manSemplice = path.join(fx, 'manifest-semplice.txt')

// Una riga di console come la scrive Chromium con ELECTRON_ENABLE_LOGGING=1.
let progressivo = 0
const console_ = (msg) => `[4242:1209/101010.${String(++progressivo).padStart(6, '0')}:INFO:CONSOLE:${progressivo}] "${msg}", source: app://bundle/assets/index-X.js (${progressivo})`

const VECCHIE = ['TOOL-INIZIALE: ok (OK)', 'CLOSE-ALL: tutto chiuso (OK)', 'MISURA: prima 12 ms (OK)']
const A_ROSSO = 'CHIUDI-STUDIO-A: scenario base — non superati: X ancora servito; indice non svuotato (FALLITO)'
const B_ROSSO = 'CHIUDI-STUDIO-B: richiesta dopo la chiusura — non superati: 403 atteso (FALLITO)'
const C_VERDE = 'CHIUDI-STUDIO-C: proprietà superstiti (OK)'

// log conforme: vecchie in ordine, nuove in mezzo e in fondo, qualche riga di rumore
function logConforme({ vecchie = VECCHIE, nuove = [A_ROSSO, B_ROSSO, C_VERDE], rumore = [], screenshot = true } = {}) {
  const righe = ['[4242:1209/101010.000001:INFO:CONSOLE:1] "avvio dell\'autorun, nessun esito", source: app://bundle/assets/index-X.js (1)']
  righe.push(console_(vecchie[0]), console_(nuove[0] ?? 'rumore minuscolo'), console_(vecchie[1]))
  righe.push(...nuove.slice(1).map(console_), console_(vecchie[2]), ...rumore)
  // le righe del main a ogni screenshot scritto (1.3.16): senza, il verificatore li dà per non nominati
  if (screenshot) righe.push('autorun: screenshot scritto, file "/tmp/shots/uno.png"', 'autorun: screenshot scritto, file "/tmp/shots/due.png"')
  return righe.filter((r) => !r.includes('rumore minuscolo')).join('\n') + '\n'
}

function scrivi(nome, testo) {
  const f = path.join(tmp, nome)
  fs.writeFileSync(f, testo)
  return f
}

function esegui(args) {
  const r = spawnSync(process.execPath, [verificatore, ...args], { encoding: 'utf8' })
  return { codice: r.status, errore: r.stderr, uscita: r.stdout }
}

let falliti = 0
let n = 0
function caso(nome, args, atteso, frammento) {
  n++
  const r = esegui(args)
  const testo = r.errore + r.uscita
  const ok = r.codice === atteso && (frammento === undefined || testo.includes(frammento))
  if (!ok) {
    falliti++
    console.error(`FALLITO ${nome}: uscita ${r.codice} (attesa ${atteso})${frammento ? `, frammento atteso «${frammento}»` : ''}\n${testo.split('\n').map((x) => '    ' + x).join('\n')}`)
  } else console.log(`ok  ${nome}`)
}

const rossi = (log) => [log, shots, attesi, '--sottosequenza', manRossi, '--rossi-attesi']

// 1. tutto conforme, nei due ordini dei flag
const conforme = scrivi('conforme.txt', logConforme())
caso('1 conforme', rossi(conforme), 0)
caso('1b conforme, flag in ordine inverso', [conforme, shots, attesi, '--rossi-attesi', '--sottosequenza', manRossi], 0)

// 2. rosso atteso mancante: il tag non compare
caso('2 rosso atteso mancante', rossi(scrivi('mancante.txt', logConforme({ nuove: [A_ROSSO, C_VERDE] }))), 1, 'tag del manifest mai comparso: CHIUDI-STUDIO-B')

// 3. rosso atteso uscito verde
caso('3 rosso atteso uscito (OK)', rossi(scrivi('verde.txt', logConforme({ nuove: [A_ROSSO, 'CHIUDI-STUDIO-B: richiesta dopo la chiusura (OK)', C_VERDE] }))), 1, 'rosso atteso uscito verde')

// 4. ragione sbagliata: FALLITO senza uno dei frammenti
caso('4 ragione sbagliata', rossi(scrivi('ragione.txt', logConforme({ nuove: [A_ROSSO, 'CHIUDI-STUDIO-B: richiesta dopo la chiusura — non superati: un altro controllo (FALLITO)', C_VERDE] }))), 1, 'manca il frammento «403 atteso»')
caso('4b ragione sbagliata: ne manca uno su due', rossi(scrivi('ragione2.txt', logConforme({ nuove: ['CHIUDI-STUDIO-A: scenario base — non superati: X ancora servito (FALLITO)', B_ROSSO, C_VERDE] }))), 1, 'manca il frammento «indice non svuotato»')
caso('4c il nome del controllo nella descrizione non conta', rossi(scrivi('ragione3.txt', logConforme({ nuove: ['CHIUDI-STUDIO-A: X ancora servito e indice non svuotato, detto nella descrizione — non superati: un altro controllo (FALLITO)', B_ROSSO, C_VERDE] }))), 1, 'manca il frammento')

// 5. rosso estraneo: FALLITO su un tag senza righe rosso, e FALLITO in una riga non d'esito
caso('5 rosso estraneo su un tag verde', rossi(scrivi('estraneo.txt', logConforme({ nuove: [A_ROSSO, B_ROSSO, 'CHIUDI-STUDIO-C: proprietà superstiti — non superati: I5 (FALLITO)'] }))), 1, 'riga di errore')
caso('5b rosso estraneo in una riga di misura', rossi(scrivi('estraneo-misura.txt', logConforme({ rumore: [console_('misura del passo: FALLITA, 40 ms')] }))), 1, 'riga di errore')

// 6. FALLITO in una riga vecchia attesa (la riga è identica agli attesi di prima solo se normalizzata uguale: qui l'attesa ha lo stesso testo)
const attesiVecchiRossi = scrivi('esiti-attesi-rossi.txt', 'TOOL-INIZIALE: ok (OK)\nCLOSE-ALL: tutto chiuso (FALLITO)\nMISURA: prima N ms (OK)\n')
fs.copyFileSync(path.join(fx, 'screenshot-attesi.txt'), path.join(tmp, 'screenshot-attesi.txt'))
caso('6 FALLITO in una riga vecchia attesa', [scrivi('vecchia.txt', logConforme({ vecchie: ['TOOL-INIZIALE: ok (OK)', 'CLOSE-ALL: tutto chiuso (FALLITO)', 'MISURA: prima 12 ms (OK)'] })), shots, attesiVecchiRossi, '--sottosequenza', manRossi, '--rossi-attesi'], 1, 'riga di errore')
// 6b: una riga che, normalizzata, è uguale a una riga convalidata ma non viene dal log di console non è esentata
caso('6b copia della riga rossa fuori dalla console', rossi(scrivi('copia.txt', logConforme({ rumore: [A_ROSSO] }))), 1, 'riga di errore')

// 7. precondizioni mancate, anche con i frammenti presenti
caso('7 precondizioni mancate', rossi(scrivi('precond.txt', logConforme({ nuove: ['CHIUDI-STUDIO-A: scenario base — precondizioni mancate: X non popolato — non superati: X ancora servito; indice non svuotato (FALLITO)', B_ROSSO, C_VERDE] }))), 1, 'rosso senza precondizioni')

// 8. Uncaught nel log
caso('8 Uncaught', rossi(scrivi('uncaught.txt', logConforme({ rumore: ['Uncaught (in promise) Error: boom'] }))), 1, 'riga di errore')
caso('8b Uncaught dentro una riga rossa convalidabile', rossi(scrivi('uncaught2.txt', logConforme({ nuove: ['CHIUDI-STUDIO-A: scenario base — non superati: X ancora servito; indice non svuotato; Uncaught TypeError (FALLITO)', B_ROSSO, C_VERDE] }))), 1, 'riga di errore')

// 9. un controllo mancato in più, non elencato: ammesso
caso('9 controllo mancato in più non elencato', rossi(scrivi('extra.txt', logConforme({ nuove: ['CHIUDI-STUDIO-A: scenario base — non superati: X ancora servito; altro controllo; indice non svuotato (FALLITO)', B_ROSSO, C_VERDE] }))), 0)

// regole del filtro e del manifest, ai margini
caso('b1 riga nuova con un tag fuori dall\'inventario', rossi(scrivi('fuori.txt', logConforme({ nuove: [A_ROSSO, B_ROSSO, C_VERDE, 'CHIUDI-STUDIO-Z: non previsto (OK)'] }))), 1, 'tag che non è nel manifest')
caso('b2 riga rossa senza esito', rossi(scrivi('senza-esito.txt', logConforme({ nuove: ['CHIUDI-STUDIO-A: scenario base — non superati: X ancora servito; indice non svuotato', B_ROSSO, C_VERDE] }))), 1, 'senza esito (FALLITO)')
caso('b2b riga di un tag verde senza esito (OK)', rossi(scrivi('verde-senza-esito.txt', logConforme({ nuove: [A_ROSSO, B_ROSSO, 'CHIUDI-STUDIO-C: proprietà superstiti'] }))), 1, 'riga nuova senza esito (OK)')
caso('b3 attesa vecchia mancante', rossi(scrivi('vecchia-mancante.txt', logConforme({ vecchie: ['TOOL-INIZIALE: ok (OK)', 'CLOSE-ALL: tutto chiuso (OK)', 'ALTRA: cosa (OK)'] }))), 1, 'riga fuori posto')
{
  // cartella senza gli screenshot attesi
  const vuota = path.join(tmp, 'shots-vuota')
  fs.mkdirSync(vuota)
  caso('b4 screenshot mancante', [conforme, vuota, attesi, '--sottosequenza', manRossi, '--rossi-attesi'], 1, 'screenshot mancante: uno.png')
}
caso('b4c screenshot presente ma non nominato nel log', rossi(scrivi('non-nominati.txt', logConforme({ screenshot: false }))), 1, 'screenshot non nominato nel log: uno.png')
caso('b4b ogni riga del tag rosso conta: una seconda riga (OK)', rossi(scrivi('doppia.txt', logConforme({ nuove: [A_ROSSO, B_ROSSO, C_VERDE, 'CHIUDI-STUDIO-A: ripetuto (OK)'] }))), 1, 'rosso atteso uscito verde')
caso('b5 saltato non atteso', rossi(scrivi('saltato.txt', logConforme({ nuove: [A_ROSSO, B_ROSSO, C_VERDE, 'CHIUDI-STUDIO-C: saltato per mancanza di dati (OK)'] }))), 1, 'saltato non atteso')
{
  // un tag con righe rosso che non sta nell'inventario, e un manifest senza rossi in modalità rossi
  caso('b6 rosso per un tag fuori inventario', rossi(conforme).map((a) => (a === manRossi ? scrivi('man-fuori.txt', 'prefisso CHIUDI-STUDIO-\nCHIUDI-STUDIO-A\nrosso CHIUDI-STUDIO-A: X ancora servito\nrosso CHIUDI-STUDIO-Q: x\n') : a)), 1, 'tag che non è nell\'inventario')
  caso('b7 modalità rossi senza righe rosso', [conforme, shots, attesi, '--sottosequenza', manSemplice, '--rossi-attesi'], 1, 'senza righe "rosso')
}

// uso: --rossi-attesi senza --sottosequenza, flag sconosciuti, manifest mancante, --genera con altro
caso('u1 --rossi-attesi senza --sottosequenza', [conforme, shots, attesi, '--rossi-attesi'], 2, 'uso:')
caso('u2 flag sconosciuto', [conforme, shots, attesi, '--sottosequenze', manRossi], 2, 'uso:')
caso('u3 --sottosequenza senza manifest', [conforme, shots, attesi, '--sottosequenza'], 2, 'uso:')
caso('u4 argomenti posizionali mancanti', [conforme, shots], 2, 'uso:')

// 10a. le tre modalità di oggi, su log costruiti a mano
const senzaRossi = scrivi('senza-rossi.txt', logConforme({ nuove: [C_VERDE] }))
caso('10a sottosequenza di oggi, conforme', [senzaRossi, shots, attesi, '--sottosequenza', manSemplice], 0)
caso('10b sottosequenza di oggi: un rosso resta un rosso', [conforme, shots, attesi, '--sottosequenza', manSemplice], 1, 'riga di errore')
{
  // Troppi contesti grafici: ammessi solo subito prima dell'esito della prova che li provoca.
  const TROPPI = 'WARNING: Too many active WebGL contexts. Oldest context will be lost.'
  const ROSSO = 'GPU-ROSSO-CADUTA-RIPETUTA: con senzaRilascio «i contesti vivi» fallisce (OK)'
  const man = scrivi('man-contesti.txt', 'prefisso GPU-\nGPU-ROSSO-CADUTA-RIPETUTA\n')
  const con = (nome, nuove) => [scrivi(nome, logConforme({ nuove })), shots, attesi, '--sottosequenza', man]
  caso('10f contesti nella prova che li perde apposta', con('contesti.txt', ['rumore minuscolo', TROPPI, TROPPI, ROSSO]), 0)
  caso('10g contesti fuori da quella prova', con('contesti-fuori.txt', [ROSSO, TROPPI]), 1, 'Too many active WebGL contexts')
}
caso('10c confronto completo, conforme', [scrivi('completo.txt', logConforme({ nuove: [] })), shots, attesi], 0)
caso('10d confronto completo, riga in più', [senzaRossi, shots, attesi], 1, 'riga 4')
{
  const dest = path.join(tmp, 'generati')
  fs.mkdirSync(dest)
  const f = path.join(dest, 'esiti-attesi.txt')
  caso('10e --genera', [senzaRossi, shots, f, '--genera'], 0, 'generati 4 esiti attesi')
  const generato = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
  n++
  if (generato.split('\n').filter(Boolean).length === 4 && generato.includes('MISURA: prima N ms (OK)')) console.log('ok  10e contenuto generato')
  else {
    falliti++
    console.error('FALLITO 10e contenuto generato:\n' + generato)
  }
}

// 10. i log reali, se ci sono
{
  const esiti = path.join(os.homedir(), 'Lastra-esiti-1.3.8', 'finale5') // il giro da cui sono stati rigenerati gli attesi
  const log = path.join(esiti, 'nativa.txt')
  const attesiReali = path.join(radice, '_STORIA', 'autorun-1.1.5', 'esiti-attesi-nativa.txt')
  const man138 = path.join(radice, '_STORIA', 'autorun-1.1.5', 'esiti-nuovi-1.3.8-S4.txt')
  if (!fs.existsSync(log) || !fs.existsSync(path.join(esiti, 'shots-nativa')) || !fs.existsSync(attesiReali)) {
    console.log('10 saltato: log reali non presenti (' + log + ')')
  } else {
    caso('10 log reale, confronto completo', [log, path.join(esiti, 'shots-nativa'), attesiReali], 0)
    if (fs.existsSync(man138)) caso('10 log reale, --sottosequenza 1.3.8', [log, path.join(esiti, 'shots-nativa'), attesiReali, '--sottosequenza', man138], 0)
    else console.log('10 saltato: manifest 1.3.8 non presente')
  }
}

fs.rmSync(tmp, { recursive: true, force: true })
if (falliti > 0) {
  console.error(`\ntest-verifica-autorun: ${falliti} casi falliti su ${n}`)
  process.exit(1)
}
console.log(`\ntest-verifica-autorun: ${n} casi tutti verdi`)
