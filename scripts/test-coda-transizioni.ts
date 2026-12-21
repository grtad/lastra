// Test in memoria della coda delle transizioni di layout dell'MPR (`viewer/coda-transizioni.ts`). Le
// dipendenze sono finte e i fotogrammi si fanno avanzare a mano, così gli interleaving che
// l'autorun non può produrre in modo deterministico qui sono esatti.
//
// Con `--vecchia` gli stessi casi girano contro un modello fedele della logica precedente
// (un token per richiesta, il resize rende obsolete le richieste precedenti e applica il solo
// resize, dopo 50 attese si applica comunque, `garantito = inCoda() !== true`): i casi di guardia
// devono uscire rossi. Con `--vecchia` l'uscita è 1 se almeno uno fallisce, come i test del
// registro di dicomfs: è il modo di vedere il rosso, non un esito da correggere.
import { creaCodaTransizioni, type DipendenzeCoda } from '../src/renderer/src/viewer/coda-transizioni'

const vecchia = process.argv.includes('--vecchia')

type Stato = boolean | null
interface Applicazione {
  /** Il piano in primo piano nel DOM dopo l'applicazione (null: tre piani). */
  dom: string | null
  garantito: boolean
  motivo: string | null
}

/** Dipendenze finte: lo stato del motore e i fotogrammi sono sotto il controllo del test. */
function impianto() {
  let stato: Stato = false
  let t = 0
  const attese: Array<{ lento: boolean; sblocca: () => void }> = []
  const deps: DipendenzeCoda = {
    inCoda: () => stato,
    attendi: (lento) => new Promise<void>((r) => attese.push({ lento, sblocca: r })),
    ora: () => (t += 1)
  }
  const microtask = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  return {
    deps,
    set: (s: Stato) => (stato = s),
    /** Fa passare `n` attese (un fotogramma o un'attesa a tempo ciascuna). */
    async avanza(n = 1): Promise<void> {
      for (let i = 0; i < n; i++) {
        await microtask()
        attese.shift()?.sblocca()
      }
      await microtask()
    },
    inSospeso: () => attese.length,
    ultimeLente: () => attese.filter((a) => a.lento).length,
    microtask
  }
}

/** L'interfaccia comune ai due modelli: lo stato voluto sta fuori dalla coda e chi esegue lo rilegge. */
interface Modello {
  focus(piano: string | null): void
  resize(): void
  annulla(): void
  dom(): string | null
  applicazioni: Applicazione[]
  avvisi: number
}

function modelloNuovo(i: ReturnType<typeof impianto>): Modello {
  let voluto: string | null = null
  let dom: string | null = null
  const m: Modello = {
    focus: (p) => {
      voluto = p
      coda.richiedi()
    },
    resize: () => coda.richiedi(),
    annulla: () => {
      coda.annulla()
      voluto = null
      dom = null
    },
    dom: () => dom,
    applicazioni: [],
    avvisi: 0
  }
  const coda = creaCodaTransizioni(
    i.deps,
    (info) => {
      dom = voluto
      m.applicazioni.push({ dom, garantito: info.garantito, motivo: info.motivo })
    },
    { limiteAvviso: 50, inAttesaMotore: () => m.avvisi++ }
  )
  return m
}

/** Fedele alla logica precedente: `transizioneMpr` con il token condiviso fra focus e resize. */
function modelloVecchio(i: ReturnType<typeof impianto>): Modello {
  let token = 0
  let voluto: string | null = null
  let dom: string | null = null
  const m: Modello = {
    focus: (p) => {
      voluto = p
      void transizione(() => (dom = voluto))
    },
    resize: () => void transizione(() => undefined),
    annulla: () => {
      token++
      voluto = null
      dom = null
    },
    dom: () => dom,
    applicazioni: [],
    avvisi: 0
  }
  async function transizione(applica: () => void): Promise<void> {
    const mio = ++token
    let attesi = 0
    while (i.deps.inCoda() === true && attesi < 50) {
      await i.deps.attendi(false)
      if (mio !== token) return
      attesi++
    }
    const garantito = i.deps.inCoda() !== true
    applica()
    m.applicazioni.push({ dom, garantito, motivo: null })
  }
  return m
}

const nuovoModello = (i: ReturnType<typeof impianto>): Modello => (vecchia ? modelloVecchio(i) : modelloNuovo(i))

type Caso = [nome: string, fn: () => Promise<string | null>]
const casi: Caso[] = []
const caso = (nome: string, fn: () => Promise<string | null>): void => void casi.push([nome, fn])
const atteso = (cond: boolean, msg: string): string | null => (cond ? null : msg)
const primo = (...r: Array<string | null>): string | null => r.find((x) => x !== null) ?? null

// ------------------------------------------------------------------------------------------------
caso('motore libero: una richiesta di piano singolo si applica subito, garantita', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  m.focus('mpr-sagittal')
  await i.microtask()
  return primo(
    atteso(m.applicazioni.length === 1, `applicazioni ${m.applicazioni.length}`),
    atteso(m.dom() === 'mpr-sagittal', `dom ${m.dom()}`),
    atteso(m.applicazioni[0]?.garantito === true, 'non garantita')
  )
})

caso('fotogramma in coda: la richiesta aspetta il fotogramma e poi si applica', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  await i.microtask()
  const prima = m.applicazioni.length
  i.set(false)
  await i.avanza()
  return primo(atteso(prima === 0, 'applicata con il motore occupato'), atteso(m.dom() === 'mpr-sagittal', `dom ${m.dom()}`))
})

caso('RILIEVO 1 — un resize arrivato durante l\'attesa non cancella il piano singolo pendente', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  m.resize()
  await i.microtask()
  i.set(false)
  await i.avanza(2)
  return primo(
    atteso(m.dom() === 'mpr-sagittal', `dom ${m.dom()} dopo piano singolo + resize (atteso mpr-sagittal)`),
    atteso(!vecchia ? m.applicazioni.length === 1 : true, `esecuzioni ${m.applicazioni.length} (richieste accorpate: atteso 1)`)
  )
})

caso('RILIEVO 1 — un resize arrivato prima del piano singolo non lo perde (ordine inverso)', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.resize()
  m.focus('mpr-coronal')
  await i.microtask()
  i.set(false)
  await i.avanza(2)
  return atteso(m.dom() === 'mpr-coronal', `dom ${m.dom()} (atteso mpr-coronal)`)
})

caso('RILIEVO 1 — un resize arrivato durante l\'attesa non cancella il ritorno ai tre piani', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  m.focus('mpr-sagittal')
  await i.microtask()
  i.set(true)
  m.focus(null)
  m.resize()
  await i.microtask()
  i.set(false)
  await i.avanza(2)
  return atteso(m.dom() === null, `dom ${m.dom()} (atteso null: tre piani)`)
})

caso('due doppi clic ravvicinati (piano singolo e ritorno) prima del fotogramma: vince lo stato voluto più recente', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  m.focus(null)
  await i.microtask()
  i.set(false)
  await i.avanza(2)
  return atteso(m.dom() === null, `dom ${m.dom()} (atteso null)`)
})

caso('RILIEVO 2 — motore bloccato: la richiesta resta pendente, nessuna applicazione, avviso una volta', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  await i.avanza(200)
  return primo(
    atteso(m.applicazioni.length === 0, `applicate ${m.applicazioni.length} volte con il motore ancora bloccato (atteso 0)`),
    atteso(m.dom() === null, `dom toccato: ${m.dom()}`),
    atteso(!vecchia ? m.avvisi === 1 : true, `avvisi ${m.avvisi} (atteso 1)`)
  )
})

caso('RILIEVO 2 — motore bloccato e poi libero: si applica per intero, garantita', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  await i.avanza(120)
  i.set(false)
  await i.avanza(2)
  return primo(
    atteso(m.applicazioni.length === 1, `applicazioni ${m.applicazioni.length}`),
    atteso(m.applicazioni[0]?.garantito === true, 'applicata ma non garantita alla ripresa'),
    atteso(m.dom() === 'mpr-sagittal', `dom ${m.dom()}`)
  )
})

caso('RILIEVO 2 — dopo il limite l\'attesa passa a tempo (non a fotogramma)', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  await i.avanza(60)
  await i.microtask()
  return atteso(i.ultimeLente() >= 1 || vecchia, `nessuna attesa a tempo dopo 60 attese (in sospeso ${i.inSospeso()})`)
})

caso('RILIEVO 2 — campo sparito (null): un fotogramma di prudenza, poi si applica NON garantita con il motivo', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(null)
  m.focus('mpr-sagittal')
  await i.avanza(2)
  const a = m.applicazioni[0]
  return primo(
    atteso(m.applicazioni.length === 1, `applicazioni ${m.applicazioni.length}`),
    atteso(a?.garantito === false, 'con il campo sparito la transizione si dichiara garantita'),
    atteso(vecchia ? true : a?.motivo === 'campo-assente', `motivo ${a?.motivo}`)
  )
})

caso('garanzia: fra la lettura «libero» e l\'esecuzione non c\'è nessuna attesa', async () => {
  const i = impianto()
  const log: string[] = []
  const deps: DipendenzeCoda = {
    inCoda: () => {
      const s = i.deps.inCoda()
      log.push(`inCoda:${s}`)
      return s
    },
    attendi: (l) => {
      log.push('attendi')
      return i.deps.attendi(l)
    },
    ora: i.deps.ora
  }
  if (vecchia) return null // il modello vecchio non è la coda: nessun senso confrontarne il registro
  const coda = creaCodaTransizioni(deps, () => log.push('esegui'), { limiteAvviso: 50 })
  i.set(true)
  coda.richiedi()
  await i.microtask()
  i.set(false)
  await i.avanza(1)
  const k = log.indexOf('esegui')
  return atteso(k > 0 && log[k - 1] === 'inCoda:false', `registro: ${log.join(', ')}`)
})

caso('uscita dall\'MPR durante l\'attesa: niente viene applicato', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  await i.microtask()
  m.annulla()
  i.set(false)
  await i.avanza(3)
  return atteso(m.applicazioni.length === 0, `applicazioni dopo l'annullamento ${m.applicazioni.length}`)
})

caso('sessione nuova durante la vecchia attesa: la richiesta nuova non va persa', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  i.set(true)
  m.focus('mpr-sagittal')
  await i.microtask()
  m.annulla()
  m.focus('mpr-coronal') // nuova sessione MPR, con la pompa vecchia ancora in attesa
  await i.microtask()
  i.set(false)
  await i.avanza(4)
  return primo(
    atteso(m.applicazioni.length === 1, `applicazioni ${m.applicazioni.length} (atteso 1: solo la richiesta nuova)`),
    atteso(m.dom() === 'mpr-coronal', `dom ${m.dom()}`)
  )
})

caso('richieste dopo un\'esecuzione: ognuna ne produce una nuova', async () => {
  const i = impianto()
  const m = nuovoModello(i)
  m.focus('mpr-sagittal')
  await i.microtask()
  m.resize()
  await i.microtask()
  m.focus(null)
  await i.microtask()
  return primo(atteso(m.applicazioni.length === 3, `applicazioni ${m.applicazioni.length}`), atteso(m.dom() === null, `dom ${m.dom()}`))
})

async function main(): Promise<void> {
  let passati = 0
  let falliti = 0
  for (const [nome, fn] of casi) {
    let errore: string | null
    try {
      errore = await fn()
    } catch (e) {
      errore = `eccezione ${String(e)}`
    }
    if (errore === null) {
      passati++
      console.log(`ok   ${nome}`)
    } else {
      falliti++
      console.log(`FALLITO ${nome}\n       ${errore}`)
    }
  }
  console.log(`\n${passati} casi passati${falliti > 0 ? `, ${falliti} FALLITI` : ''}${vecchia ? ' (modello della 9a2851c)' : ''}`)
  process.exit(falliti > 0 ? 1 : 0)
}
void main()
