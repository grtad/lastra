// Le righe del registro dell'esportazione: solo numeri, codici e motivi. Nessun
// percorso, nome o testo d'errore di `fs` oltre al `code`, nemmeno se chi chiama sbaglia i tipi.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  MOTIVI_INTERRUZIONE,
  rigaEsportazioneAvviata,
  rigaEsportazioneConclusa,
  rigaEsportazioneInterrotta,
  rigaEsportazionePuliziaNonRiuscita,
  rigaEsportazioneResidui,
  type MotivoInterruzione
} from '../src/main/esporta-registro'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const caso = (nome: string, fn: () => void): void => void casi.push([nome, fn])

/** Un nome di paziente e un percorso di chiavetta che non devono mai comparire. */
const SENTINELLA = 'ROSSI_MARIO_SENTINELLA'
const PERCORSO = 'E:\\Esami\\ROSSI MARIO\\COGNOME_Nome_2024-01-01'
const ERRORE_FS = `ENOENT: no such file or directory, open '${PERCORSO}\\DICOM\\SE000001\\IM000001'`

caso('avviata: file e referti', () => {
  assert.equal(rigaEsportazioneAvviata(547, 2), 'ESPORTAZIONE avviata: 547 file, 2 referti')
})

caso('conclusa: copiati, illeggibili, non rappresentabili, MB, secondi, attese', () => {
  assert.equal(
    rigaEsportazioneConclusa({ copiati: 540, illeggibili: 3, nonRappresentabili: 4, mb: 312.46, secondi: 91.2, attesePrecedenza: 7.04 }),
    'ESPORTAZIONE conclusa: 540 copiati, 3 illeggibili, 4 non rappresentabili, 312.5 MB in 91.2 s, attese per precedenza 7.0 s'
  )
})

caso('interrotta: il motivo, e il solo code se c\'è', () => {
  assert.equal(rigaEsportazioneInterrotta('spazio-esaurito', 'ENOSPC'), 'ESPORTAZIONE interrotta: spazio-esaurito (ENOSPC)')
  assert.equal(rigaEsportazioneInterrotta('annullata'), 'ESPORTAZIONE interrotta: annullata')
})

caso('pulizia non riuscita e residui: solo il numero', () => {
  assert.equal(rigaEsportazionePuliziaNonRiuscita(3), 'ESPORTAZIONE pulizia non riuscita: 3 voci')
  assert.equal(rigaEsportazioneResidui(1), 'ESPORTAZIONE residui segnalati: 1')
})

caso('ogni motivo dell\'elenco dà una riga di sole parole d\'identificativo', () => {
  for (const m of MOTIVI_INTERRUZIONE) {
    assert.match(rigaEsportazioneInterrotta(m), /^ESPORTAZIONE interrotta: [a-z]+(-[a-z]+)*$/, m)
  }
})

caso('un motivo che non è dell\'elenco (un nome, un percorso) non entra: motivo-sconosciuto', () => {
  assert.equal(rigaEsportazioneInterrotta(SENTINELLA as MotivoInterruzione), 'ESPORTAZIONE interrotta: motivo-sconosciuto')
  assert.equal(rigaEsportazioneInterrotta(PERCORSO as MotivoInterruzione), 'ESPORTAZIONE interrotta: motivo-sconosciuto')
})

caso('un messaggio di errore di fs passato al posto del code non entra', () => {
  const r = rigaEsportazioneInterrotta('errore-scrittura', ERRORE_FS)
  assert.equal(r, 'ESPORTAZIONE interrotta: errore-scrittura')
  assert.ok(!r.includes('ROSSI') && !r.includes('E:\\') && !r.includes('IM000001'))
})

caso('un code con minuscole, spazi o troppo lungo non entra', () => {
  assert.equal(rigaEsportazioneInterrotta('chiudi', 'enoent'), 'ESPORTAZIONE interrotta: chiudi')
  assert.equal(rigaEsportazioneInterrotta('chiudi', 'E NOENT'), 'ESPORTAZIONE interrotta: chiudi')
  assert.equal(rigaEsportazioneInterrotta('chiudi', 'E'.repeat(40)), 'ESPORTAZIONE interrotta: chiudi')
  assert.equal(rigaEsportazioneInterrotta('chiudi', ''), 'ESPORTAZIONE interrotta: chiudi')
})

caso('numeri sbagliati (NaN, negativi, stringhe con un nome) valgono zero: mai testo libero', () => {
  const sporco = [NaN, -5, Infinity, SENTINELLA, PERCORSO, undefined, null] as unknown as number[]
  for (const v of sporco) {
    const righe = [
      rigaEsportazioneAvviata(v, v),
      rigaEsportazioneConclusa({ copiati: v, illeggibili: v, nonRappresentabili: v, mb: v, secondi: v, attesePrecedenza: v }),
      rigaEsportazionePuliziaNonRiuscita(v),
      rigaEsportazioneResidui(v)
    ]
    for (const r of righe) {
      assert.ok(!r.includes('ROSSI') && !r.includes('E:\\') && !r.includes('NaN') && !r.includes('undefined') && !r.includes('null'), r)
    }
  }
  assert.equal(rigaEsportazioneAvviata(NaN, -1), 'ESPORTAZIONE avviata: 0 file, 0 referti')
})

caso('nessuna riga, con nessun ingresso, porta la sentinella del nome o il percorso', () => {
  const tutte = [
    rigaEsportazioneAvviata(1, 1),
    rigaEsportazioneConclusa({ copiati: 1, illeggibili: 0, nonRappresentabili: 0, mb: 1, secondi: 1, attesePrecedenza: 0 }),
    ...MOTIVI_INTERRUZIONE.map((m) => rigaEsportazioneInterrotta(m, 'EIO')),
    rigaEsportazioneInterrotta(SENTINELLA as MotivoInterruzione, ERRORE_FS),
    rigaEsportazionePuliziaNonRiuscita(1),
    rigaEsportazioneResidui(1)
  ]
  for (const r of tutte) {
    assert.ok(r.startsWith('ESPORTAZIONE '), r)
    assert.ok(!/[\\/]/.test(r), `nessun separatore di percorso: ${r}`)
    assert.ok(!r.includes('SENTINELLA') && !r.includes('ROSSI'), r)
  }
})

// Un motivo che nessun punto del main emette è un testo morto (era «volume-cambiato»: i due guasti
// escono entrambi come «disco-cambiato»). Prova statica: ogni motivo dell'elenco compare come letterale in `src/main`.
caso('ogni motivo dell\'elenco compare come letterale in src/main (nessun motivo che il main non emette)', () => {
  const radice = path.resolve(process.cwd(), 'src', 'main')
  const sorgenti = readdirSync(radice, { recursive: true, withFileTypes: false })
    .map(String)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => readFileSync(path.join(radice, f), 'utf8'))
  assert.ok(sorgenti.length > 20, `letti ${sorgenti.length} sorgenti di src/main`)
  const mancanti = MOTIVI_INTERRUZIONE.filter((m) => !sorgenti.some((src) => src.includes(`'${m}'`)))
  assert.deepEqual(mancanti, [], `motivi mai emessi dal main: ${mancanti.join(', ')}`)
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (error) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(error as Error).stack ?? (error as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
