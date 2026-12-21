// L'ammissione di un'esportazione, funzione pura. Ogni regola ha una
// manopola: con la manopola accesa devono cadere esattamente i casi che la dichiarano (rosso
// provato dal test stesso, come i controlli negativi dell'autorun).
import assert from 'node:assert/strict'
import {
  ammettiEsportazione,
  type EsitoAmmissioneEsportazione,
  type ManopoleAmmissioneEsportazione,
  type RichiestaAmmissioneEsportazione,
  type StatoAmmissioneEsportazione
} from '../src/main/esporta-decisione'

const LIBERO: StatoAmmissioneEsportazione = {
  sessione: 'sessione-1',
  generazione: 4,
  finestra: 7,
  esportazioneRiservata: false,
  chiudiInCorso: false,
  ingressiInCorso: 0,
  avviiInCorso: 0,
  scansioniInCorso: 0
}
const BUONA: RichiestaAmmissioneEsportazione = { sessione: 'sessione-1', generazione: 4, mittente: 7 }

type Manopola = keyof ManopoleAmmissioneEsportazione
interface Caso {
  nome: string
  rosso: Manopola[]
  stato?: Partial<StatoAmmissioneEsportazione>
  richiesta?: Partial<Record<keyof RichiestaAmmissioneEsportazione, unknown>> | unknown
  atteso: EsitoAmmissioneEsportazione
}

const casi: Caso[] = [
  { nome: 'tutto libero: ammessa', rosso: [], atteso: { esito: 'ammessa' } },
  {
    nome: 'mittente diverso dalla finestra principale: invalida',
    rosso: ['senzaMittente'],
    richiesta: { mittente: 8 },
    atteso: { esito: 'invalida' }
  },
  {
    nome: 'nessuna finestra principale: invalida',
    rosso: ['senzaMittente'],
    stato: { finestra: null },
    atteso: { esito: 'invalida' }
  },
  {
    nome: 'sessione sostituita: sostituita',
    rosso: ['senzaSessione'],
    richiesta: { sessione: 'sessione-0' },
    atteso: { esito: 'sostituita' }
  },
  {
    nome: 'prima del primo avvio (sessione null): sostituita',
    rosso: ['senzaSessione'],
    stato: { sessione: null },
    atteso: { esito: 'sostituita' }
  },
  {
    nome: 'generazione vecchia (un «Chiudi» è passato in mezzo): scaduto',
    rosso: ['senzaGenerazione'],
    richiesta: { generazione: 3 },
    atteso: { esito: 'scaduto' }
  },
  {
    nome: 'esportazione già riservata: occupato (esportazione)',
    rosso: ['senzaRiserva'],
    stato: { esportazioneRiservata: true },
    atteso: { esito: 'occupato', motivo: 'esportazione' }
  },
  {
    nome: '«Chiudi» in corso: occupato (chiudi)',
    rosso: ['senzaChiudi'],
    stato: { chiudiInCorso: true },
    atteso: { esito: 'occupato', motivo: 'chiudi' }
  },
  {
    nome: 'un ingresso già partito (cartella, trascinamento, Apri CD): occupato (ingressi)',
    rosso: ['senzaIngressi'],
    stato: { ingressiInCorso: 1 },
    atteso: { esito: 'occupato', motivo: 'ingressi' }
  },
  {
    nome: 'un avvio di scansione in corso: occupato (avvii)',
    rosso: ['senzaAvviiScansioni'],
    stato: { avviiInCorso: 1 },
    atteso: { esito: 'occupato', motivo: 'avvii' }
  },
  {
    nome: 'una scansione in corso: occupato (scansioni)',
    rosso: ['senzaAvviiScansioni'],
    stato: { scansioniInCorso: 2 },
    atteso: { esito: 'occupato', motivo: 'scansioni' }
  },
  {
    nome: 'sessione di forma sbagliata: invalida (prima di ogni altra informazione)',
    rosso: [],
    richiesta: { sessione: 'MAIUSCOLE E SPAZI' },
    atteso: { esito: 'invalida' }
  },
  {
    nome: 'generazione non intera: invalida',
    rosso: [],
    richiesta: { generazione: 1.5 },
    atteso: { esito: 'invalida' }
  },
  {
    nome: 'generazione negativa: invalida',
    rosso: [],
    richiesta: { generazione: -1 },
    atteso: { esito: 'invalida' }
  },
  {
    nome: 'generazione stringa: invalida',
    rosso: [],
    richiesta: { generazione: '4' },
    atteso: { esito: 'invalida' }
  },
  { nome: 'richiesta nulla: invalida', rosso: [], richiesta: null, atteso: { esito: 'invalida' } },
  { nome: 'richiesta non oggetto: invalida', rosso: [], richiesta: 'x', atteso: { esito: 'invalida' } },
  {
    nome: 'mittente sbagliato e sessione sostituita insieme: invalida (il mittente vince)',
    rosso: ['senzaMittente'],
    richiesta: { mittente: 9, sessione: 'sessione-0' },
    atteso: { esito: 'invalida' }
  },
  {
    nome: 'sessione sostituita e generazione vecchia insieme: sostituita',
    rosso: ['senzaSessione'],
    richiesta: { sessione: 'sessione-0', generazione: 1 },
    atteso: { esito: 'sostituita' }
  },
  {
    nome: 'generazione vecchia e occupato insieme: scaduto (la richiesta vecchia non dice altro)',
    rosso: ['senzaGenerazione'],
    richiesta: { generazione: 1 },
    stato: { scansioniInCorso: 1 },
    atteso: { esito: 'scaduto' }
  },
  {
    nome: 'riserva e ingressi insieme: occupato col motivo della riserva',
    rosso: ['senzaRiserva'],
    stato: { esportazioneRiservata: true, ingressiInCorso: 3 },
    atteso: { esito: 'occupato', motivo: 'esportazione' }
  }
]

function applica(c: Caso, m: ManopoleAmmissioneEsportazione): EsitoAmmissioneEsportazione {
  const stato = { ...LIBERO, ...c.stato }
  const r = c.richiesta
  const richiesta = r === undefined ? BUONA : r !== null && typeof r === 'object' ? { ...BUONA, ...(r as object) } : r
  return ammettiEsportazione(stato, richiesta as RichiestaAmmissioneEsportazione, m)
}

function esegui(m: ManopoleAmmissioneEsportazione): string[] {
  const falliti: string[] = []
  for (const c of casi) {
    try {
      assert.deepEqual(applica(c, m), c.atteso)
    } catch {
      falliti.push(c.nome)
    }
  }
  return falliti
}

let problemi = 0
const verde = esegui({})
for (const c of casi) console.log(`${verde.includes(c.nome) ? 'FAIL' : 'ok  '} ${c.nome}`)
problemi += verde.length

// Una volta sola per manopola: cadono esattamente i casi che la dichiarano.
const manopole = [...new Set(casi.flatMap((c) => c.rosso))]
let rossi = 0
for (const m of manopole) {
  const cadono = esegui({ [m]: true })
  const dichiarati = casi.filter((c) => c.rosso.includes(m)).map((c) => c.nome)
  const ok = cadono.length === dichiarati.length && dichiarati.every((n) => cadono.includes(n))
  console.log(`${ok ? 'ok  ' : 'FAIL'} manopola ${m}: ${cadono.length} casi rossi su ${dichiarati.length} dichiarati`)
  if (ok) rossi++
  else problemi++
}
console.log(`\nControlli visti rossi da almeno una prova: ${rossi}/${manopole.length}`)
console.log(problemi === 0 ? `${casi.length} casi passati` : `${problemi} problemi`)
process.exit(problemi === 0 ? 0 : 1)
