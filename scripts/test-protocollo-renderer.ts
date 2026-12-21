// Il tempo del protocollo di chiusura nel renderer:
// `confermaChiudi` e `leggiAvvio` di `src/renderer/src/viewer/protocollo.ts` con un orologio finto.
// Ogni risposta, anche oltre il tempo massimo, passa dal filtro del protocollo; il tempo cadenza
// solo i reinvii; un rigetto non fa ritentare a raffica.
//
// Uso: npm run test:protocollo-renderer
import assert from 'node:assert/strict'
import {
  esitoSmontaggio,
  imparaAvvio,
  ingressiAmmessi,
  iniziaChiudi,
  nuovoStatoRenderer,
  rispostaChiudi,
  smontaggioFallitoDopo
} from '../src/shared/protocollo-chiusura'
import { ATTESA_PUBBLICAZIONE_MS, avvisoChiudiNonConfermato, confermaChiudi, leggiAvvio, type Pianifica } from '../src/renderer/src/viewer/protocollo'
import { readFileSync } from 'node:fs'
import { t } from '../src/shared/testi'

const TEMPO = 5000

class Orologio {
  ora = 0
  private timer: Array<{ a: number; fn: () => void; vivo: boolean }> = []
  pianifica: Pianifica = (fn, ms) => {
    const t = { a: this.ora + ms, fn, vivo: true }
    this.timer.push(t)
    return () => {
      t.vivo = false
    }
  }
  /** Fa scorrere il tempo fino a `fino`, eseguendo i timer in ordine e i microtask fra l'uno e l'altro. */
  async avanza(fino: number): Promise<void> {
    await svuota()
    for (;;) {
      const prossimi = this.timer.filter((t) => t.vivo && t.a <= fino).sort((x, y) => x.a - y.a)
      if (prossimi.length === 0) break
      const t = prossimi[0]
      t.vivo = false
      this.ora = t.a
      try {
        t.fn()
      } catch {
        // come un timer vero: l'eccezione esce dal timer, gli altri continuano
      }
      await svuota()
    }
    this.ora = fino
    await svuota()
  }
  /** Una promessa che si risolve con `v` dopo `ms` di tempo finto. */
  dopo<T>(ms: number, v: T): Promise<T> {
    return new Promise((r) => this.pianifica(() => r(v), ms))
  }
}

async function svuota(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

function statoConChiudi(operazione: string) {
  const s = nuovoStatoRenderer()
  assert.ok(imparaAvvio(s, 'sess-1', { sessione: 'sess-1', generazione: 0 }))
  assert.ok(iniziaChiudi(s, operazione))
  esitoSmontaggio(s, true)
  return s
}

const casi: Array<[string, () => Promise<void>]> = []
const caso = (nome: string, fn: () => Promise<void>): void => {
  casi.push([nome, fn])
}

caso('il main risponde sempre dopo 6 s (tempo massimo 5 s): la prima risposta tardiva conferma', async () => {
  const o = new Orologio()
  const s = statoConChiudi('op-a')
  let invii = 0
  const p = confermaChiudi(
    s,
    (c) => {
      invii++
      return o.dopo(6000, { esito: invii === 1 ? 'revocato' : 'già revocato', operazione: c.operazione, generazione: 1 })
    },
    undefined,
    { pianifica: o.pianifica, tempo: TEMPO }
  )
  let fatto = false
  void p.then(() => (fatto = true))
  await o.avanza(30_000)
  assert.ok(fatto, 'confermaChiudi deve risolvere con una risposta arrivata dopo il tempo massimo')
  assert.equal(s.corrente?.conclusa, true)
  assert.equal(s.bloccato, false)
  assert.equal(s.generazioneNota, 1)
  assert.equal(invii, 2, 'un reinvio a 5 s, la conferma a 6 s')
})

caso('rigetto immediato a ogni invio: i reinvii seguono il tempo, niente raffica', async () => {
  const o = new Orologio()
  const s = statoConChiudi('op-a')
  let invii = 0
  void confermaChiudi(
    s,
    () => {
      invii++
      // Tetto di sicurezza: un ciclo a raffica non deve appendere il test.
      if (invii > 100) return new Promise(() => undefined)
      return Promise.reject(new Error('main occupato'))
    },
    undefined,
    { pianifica: o.pianifica, tempo: TEMPO }
  )
  await o.avanza(20_000)
  assert.ok(invii <= 5, `in 20 s al più 5 invii, fatti ${invii}`)
  assert.equal(s.bloccato, true)
})

caso('una risposta di un\'altra operazione si scarta, quella giusta conferma', async () => {
  const o = new Orologio()
  const s = statoConChiudi('op-c')
  let invii = 0
  let fatto = false
  void confermaChiudi(
    s,
    (c) => {
      invii++
      return invii === 1
        ? o.dopo(100, { esito: 'già revocato', operazione: 'op-a', generazione: 2 })
        : o.dopo(100, { esito: 'revocato', operazione: c.operazione, generazione: 3 })
    },
    undefined,
    { pianifica: o.pianifica, tempo: TEMPO }
  ).then(() => (fatto = true))
  await o.avanza(1000)
  assert.equal(fatto, false, 'la risposta di op-a non conclude op-c')
  assert.equal(s.generazioneNota, 0, 'la risposta di op-a non tocca la generazione nota')
  assert.equal(s.bloccato, true)
  await o.avanza(6000)
  assert.equal(fatto, true)
  assert.equal(s.generazioneNota, 3)
  assert.equal(s.bloccato, false)
})

caso('due risposte per la stessa operazione: conta la prima, la seconda non cambia niente', async () => {
  const o = new Orologio()
  const s = statoConChiudi('op-a')
  let invii = 0
  void confermaChiudi(
    s,
    (c) => {
      invii++
      return o.dopo(invii === 1 ? 7000 : 5500, { esito: invii === 1 ? 'revocato' : 'già revocato', operazione: c.operazione, generazione: invii === 1 ? 1 : 9 })
    },
    undefined,
    { pianifica: o.pianifica, tempo: TEMPO }
  )
  await o.avanza(20_000)
  assert.equal(s.corrente?.conclusa, true)
  assert.equal(s.generazioneNota, 1, 'la prima risposta arrivata (a 7 s) è quella che conta')
})

caso('lettura dell\'avvio: risposta sempre dopo 7 s, imparata alla prima', async () => {
  const o = new Orologio()
  const s = nuovoStatoRenderer()
  let chieste = 0
  let fatto = false
  void leggiAvvio(
    s,
    'sess-1',
    (p) => {
      chieste++
      return o.dopo(7000, { sessione: p, generazione: 4 })
    },
    undefined,
    { pianifica: o.pianifica, tempo: TEMPO }
  ).then(() => (fatto = true))
  await o.avanza(30_000)
  assert.equal(fatto, true)
  assert.equal(s.sessione, 'sess-1')
  assert.equal(s.generazioneNota, 4)
  assert.equal(chieste, 2)
})

caso('lettura dell\'avvio: rigetti immediati, niente raffica, poi riesce', async () => {
  const o = new Orologio()
  const s = nuovoStatoRenderer()
  let chieste = 0
  let fallimenti = 0
  void leggiAvvio(
    s,
    'sess-1',
    (p) => {
      chieste++
      if (chieste > 100) return new Promise(() => undefined)
      return chieste < 3 ? Promise.reject(new Error('banco')) : Promise.resolve({ sessione: p, generazione: 0 })
    },
    () => fallimenti++,
    { pianifica: o.pianifica, tempo: TEMPO }
  )
  await o.avanza(30_000)
  assert.equal(s.sessione, 'sess-1')
  assert.equal(chieste, 3, 'due rigetti e un successo, uno per turno')
  assert.equal(fallimenti, 2)
})

caso('un avviso diagnostico che solleva non ferma i reinvii', async () => {
  const o = new Orologio()
  const s = statoConChiudi('op-a')
  let invii = 0
  let fatto = false
  void confermaChiudi(
    s,
    (c) => {
      invii++
      return invii < 3 ? new Promise(() => undefined) : Promise.resolve({ esito: 'revocato', operazione: c.operazione, generazione: 1 })
    },
    () => {
      throw new Error('diagnostica rotta')
    },
    { pianifica: o.pianifica, tempo: TEMPO }
  ).then(() => (fatto = true))
  await o.avanza(20_000).catch(() => undefined)
  assert.equal(fatto, true, `confermato al terzo invio (invii ${invii})`)
  const a = nuovoStatoRenderer()
  let chieste = 0
  void leggiAvvio(
    a,
    'sess-2',
    (p) => (++chieste < 3 ? new Promise(() => undefined) : Promise.resolve({ sessione: p, generazione: 0 })),
    () => {
      throw new Error('diagnostica rotta')
    },
    { pianifica: o.pianifica, tempo: TEMPO }
  )
  await o.avanza(40_000).catch(() => undefined)
  assert.equal(a.sessione, 'sess-2', `avvio imparato al terzo tentativo (tentativi ${chieste})`)
})

caso('ritorno all\'1×1 fallito dopo la conferma: la chiusura diventa incompleta e gli ingressi restano chiusi', async () => {
  const s = statoConChiudi('op-a')
  assert.equal(rispostaChiudi(s, { esito: 'revocato', operazione: 'op-a', generazione: 1 }), 'conferma')
  assert.equal(ingressiAmmessi(s), true, 'precondizione: confermato e smontaggio riuscito, sbloccato')
  smontaggioFallitoDopo(s)
  assert.equal(s.incompleta, true)
  assert.equal(ingressiAmmessi(s), false, 'un guasto dopo la conferma non lascia gli ingressi aperti')
})

// Durante la pubblicazione il main trattiene la risposta a «Chiudi» fino a 30 s. L'avviso
// fisso dice che si aspetta l'esportazione, non che la chiusura non è confermata, finché l'attesa del main può
// ancora finire; oltre, torna il testo di sempre. Il testo è un letterale: oracolo indipendente dal catalogo.
caso('V10: «Chiudi» non confermato in pubblicazione dice che aspetta l\'esportazione, oltre l\'attesa del main no', () => {
  // Dalla cartella di `npm run`: il bundle sta in `node_modules/.cache`, che può essere di un altro albero.
  const sorgente = readFileSync(`${process.cwd()}/src/main/esporta-ciclo.ts`, 'utf8')
  const delMain = Number((/ATTESA_MASSIMA_MS = ([\d_]+)/.exec(sorgente)?.[1] ?? 'NaN').replace(/_/g, ''))
  assert.ok(delMain > 0, 'ATTESA_MASSIMA_MS letto nel main')
  assert.ok(ATTESA_PUBBLICAZIONE_MS > delMain, `l'attesa del renderer (${ATTESA_PUBBLICAZIONE_MS}) va oltre quella del main (${delMain})`)
  const attesa = 'Chiusura in attesa della fine dell\'esportazione'
  assert.equal(t(avvisoChiudiNonConfermato(true, TEMPO)), attesa, 'primo tentativo scaduto in pubblicazione')
  assert.equal(t(avvisoChiudiNonConfermato(true, delMain)), attesa, 'allo scadere dell\'attesa del main')
  assert.equal(t(avvisoChiudiNonConfermato(true, ATTESA_PUBBLICAZIONE_MS)), t('stato.chiusuraNonConfermata'), 'oltre: il testo di sempre')
  assert.equal(t(avvisoChiudiNonConfermato(false, TEMPO)), t('stato.chiusuraNonConfermata'), 'senza pubblicazione: il testo di sempre')
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (e) {
    falliti++
    console.log(`FAIL ${nome}\n     ${(e as Error).message.split('\n')[0]}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
