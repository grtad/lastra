// Il banco dei passi dell'autorun: ciò che `scenari-chiusura-dati.ts`, `scenari-chiusura-studio.ts` e
// `scenari-esporta.ts` ripetevano alla lettera: l'esito di un passo, la scadenza, la riga d'esito e il
// controllo negativo (`rosso`). Ogni scenario crea il **suo** banco: lo stato (`suiteFerma`, filtro dei
// passi) non si condivide, una scadenza in uno non ferma gli altri.
//
// Le tre copie non erano uguali, e le differenze sono opzioni, non una scelta: `OpzioniBanco` per ciò
// che vale per tutto lo scenario, `ProvaRosso` per ciò che vale per un solo rosso. Le righe d'esito
// escono come prima, alla lettera: il verificatore le confronta con gli esiti attesi.
import { closeAll } from '../app'
import { esito, sleep } from './util'

export interface Esito {
  ok: boolean
  /** Controlli non superati, per nome. */
  mancati: string[]
  /** Le precondizioni: se ne manca una il passo non ha provato ciò che dice. */
  precondizioniMancate: string[]
  /** Numeri del giro: finiscono in una riga `misura`, non nell'esito. */
  misura: unknown
}

/** Il terzo campo `'pre'` segna una precondizione: dice che il guasto è stato provocato davvero. */
export type Controlli = Array<[string, boolean, 'pre'?]>

const TEMPO_MASSIMO_PASSO_MS = 180_000

export interface OpzioniBanco {
  /**
   * `true` in `scenari-chiusura-dati.ts`: le precondizioni mancate stanno **anche** fra i `mancati`, e la
   * riga d'esito non ha il segmento «precondizioni mancate»; un guasto (`scaduto`, eccezione, passo non
   * eseguito) è insieme mancato e precondizione. `false` negli altri due: `mancati` ha i soli controlli,
   * le precondizioni stanno a parte e la riga le dice.
   */
  precondizioniFraMancati: boolean
  /** Lo stato pulito per il passo successivo, a fine di ogni passo, qualunque cosa sia successa. */
  ripulisci: () => Promise<void>
  /**
   * Come si accende (`true`) o si spegne (`false`) la manopola di un rosso. Chi la accende in modo sincrono
   * ritorna `void`: il banco non aspetta niente; chi ritorna una promessa è aspettato. Il nome è quello
   * della riga d'esito: `esporta` lo divide sul `+`, qui dentro.
   */
  imposta: (nomeManopola: string, valore: boolean) => void | Promise<void>
  /**
   * `true` in chiusura-dati e chiusura-studio: dopo ogni rosso si chiude tutto (le memorie che il passo
   * ha lasciato piene apposta si svuotano con il rimedio riacceso). `esporta` no: la sua pulizia sta già
   * in `ripulisci`.
   */
  chiudiTuttoDopoRosso: boolean
  /** Campi in coda alla riga `misura` di un rosso, letti dopo l'attesa (chiusura-dati: `postiMiniature`). */
  misuraRosso?: () => Record<string, unknown>
}

export interface ProvaRosso {
  /** Il tag completo della riga d'esito (`CHIUSURA-DATI-ROSSO-…`, `CHIUDI-STUDIO-ROSSO-…`, `ESPORTA-ROSSO-…`). */
  tag: string
  /** Il nome com'è nella riga d'esito, e come lo riceve `imposta`. */
  nomeManopola: string
  /** I controlli che devono risultare fra i mancati. */
  attesi: string[]
  f: () => Promise<Esito>
  tempoMassimo?: number
  /** Precondizioni che la manopola stessa spegne: la riga d'esito le dichiara. */
  ammesse?: string[]
  /**
   * Rosso di una prova in processo isolato (chiusura-studio, `solo=chiusura-isolata`): il processo lo
   * termina il banco con `autorunDone`, quindi niente filtro dei passi, niente manopola spenta, niente
   * ascoltatori tolti, niente chiusura né attesa; la riga `misura` porta anche la `misura` del passo.
   */
  processoIsolato?: boolean
}

export function creaBanco(opzioni: OpzioniBanco): {
  chiudi: (controlli: Controlli, misura: unknown) => Esito
  guasto: (motivo: string) => Esito
  filtra: (espressione: string | undefined) => void
  entro: (f: () => Promise<Esito>, tempoMassimo?: number) => Promise<Esito>
  passo: (tag: string, cheCosa: string, f: () => Promise<Esito>, tempoMassimo?: number) => Promise<void>
  rosso: (prova: ProvaRosso) => Promise<void>
} {
  const { precondizioniFraMancati } = opzioni

  const chiudi = (controlli: Controlli, misura: unknown): Esito => {
    const mancati = controlli.filter(([, v, pre]) => !v && (precondizioniFraMancati || pre !== 'pre')).map(([n]) => n)
    const precondizioniMancate = controlli.filter(([, v, pre]) => !v && pre === 'pre').map(([n]) => n)
    const ok = precondizioniFraMancati ? mancati.length === 0 : mancati.length === 0 && precondizioniMancate.length === 0
    return { ok, mancati, precondizioniMancate, misura }
  }
  const guasto = (motivo: string): Esito =>
    precondizioniFraMancati
      ? { ok: false, mancati: [motivo], precondizioniMancate: [motivo], misura: null }
      : { ok: false, mancati: [], precondizioniMancate: [motivo], misura: null }

  // Dopo una scadenza il lavoro del passo scaduto può proseguire sotto i passi successivi: la suite si ferma.
  let suiteFerma = false
  // Con `solo=<scenario>/<espressione>` si eseguono i soli passi il cui tag la contiene (uso di lavoro).
  let filtroPassi: RegExp | null = null
  const filtra = (espressione: string | undefined): void => {
    filtroPassi = espressione ? new RegExp(espressione) : null
  }
  const daEseguire = (tag: string): boolean => filtroPassi === null || filtroPassi.test(tag)

  async function entro(f: () => Promise<Esito>, tempoMassimo = TEMPO_MASSIMO_PASSO_MS): Promise<Esito> {
    if (suiteFerma) return guasto('non eseguito: un passo precedente è scaduto')
    // Il timer della scadenza si spegne a passo finito: lasciato acceso,
    // scattava comunque dopo `tempoMassimo` dall'inizio di ogni passo e fermava la suite anche senza
    // scadenze, visto quando lo scenario della chiusura di uno studio ha spinto i controlli negativi oltre
    // quei 180 s.
    let timer: ReturnType<typeof setTimeout> | undefined
    const scadenza = new Promise<Esito>((risolvi) => {
      timer = setTimeout(() => {
        suiteFerma = true
        risolvi(guasto('scaduto'))
      }, tempoMassimo)
    })
    try {
      return await Promise.race([f(), scadenza])
    } catch (err) {
      return guasto(`eccezione: ${String((err as Error)?.message ?? err).slice(0, 120)}`)
    } finally {
      clearTimeout(timer)
      await opzioni.ripulisci()
    }
  }

  async function passo(tag: string, cheCosa: string, f: () => Promise<Esito>, tempoMassimo?: number): Promise<void> {
    if (!daEseguire(tag)) return
    const r = await entro(f, tempoMassimo)
    console.log(`misura ${tag}: ${JSON.stringify(r.misura)}`)
    const nonSuperati = r.mancati.length > 0 ? ` — non superati: ${r.mancati.join('; ')}` : ''
    const precondizioni = !precondizioniFraMancati && r.precondizioniMancate.length > 0 ? ` — precondizioni mancate: ${r.precondizioniMancate.join('; ')}` : ''
    console.log(`${tag}: ${cheCosa}${nonSuperati}${precondizioni} (${esito(r.ok)})`)
  }

  /**
   * Controllo negativo: con il rimedio spento, il controllo deve fallire su ciò che il rimedio cura.
   * Vale solo se le precondizioni del passo sono tutte soddisfatte (il guasto è stato provocato
   * davvero, salvo quelle `ammesse`) e se **ognuno** dei controlli attesi è fra i mancati.
   */
  async function rosso(prova: ProvaRosso): Promise<void> {
    const { tag, nomeManopola, attesi, ammesse = [] } = prova
    if (!prova.processoIsolato && !daEseguire(tag)) return
    // A rimedio spento i rigetti non raccolti sono attesi (visto con `senzaGuardiaLoader`: il
    // disegno di un'immagine conclusa a metadati svuotati fallisce in `buildMetadata`): si
    // assorbono qui, o la riga «Uncaught» farebbe fallire il verificatore per un guasto provocato apposta.
    // Lo stesso per gli errori sincroni negli ascoltatori (visto con `senzaVolumi`: due ingressi
    // sullo stesso id di volume, e il rendering del primo trova il volume già tolto).
    const assorbi = (e: Event): void => e.preventDefault()
    window.addEventListener('unhandledrejection', assorbi)
    window.addEventListener('error', assorbi)
    // `imposta` sta dentro il `try`: fuori, una manopola sconosciuta lanciava
    // con gli ascoltatori già aggiunti, che restavano e nascondevano ogni `Uncaught` successivo.
    // Nel processo isolato restano solo se il rosso arriva in fondo: il processo finisce lì.
    let r: Esito
    let arrivatoInFondo = false
    try {
      const accendi = opzioni.imposta(nomeManopola, true)
      if (accendi) await accendi
      if (prova.processoIsolato) {
        r = await entro(prova.f)
      } else {
        try {
          r = await entro(prova.f, prova.tempoMassimo)
        } finally {
          const spegni = opzioni.imposta(nomeManopola, false)
          if (spegni) await spegni
        }
        // Le memorie che il passo ha lasciato piene apposta si svuotano con il rimedio riacceso.
        if (opzioni.chiudiTuttoDopoRosso) await closeAll().catch(() => undefined)
        await sleep(300)
      }
      arrivatoInFondo = true
    } finally {
      if (!prova.processoIsolato || !arrivatoInFondo) {
        window.removeEventListener('unhandledrejection', assorbi)
        window.removeEventListener('error', assorbi)
      }
    }
    const visti = attesi.every((a) => r.mancati.some((m) => m.includes(a)))
    const provocato = r.precondizioniMancate.every((p) => ammesse.some((a) => p.includes(a)))
    const dichiarate = ammesse.length > 0 ? ` (precondizione spenta dalla manopola: ${ammesse.map((a) => `«${a}»`).join(', ')})` : ''
    const campi = prova.processoIsolato ? { misura: r.misura } : opzioni.misuraRosso?.()
    console.log(`misura ${tag}: ${JSON.stringify({ mancati: r.mancati, precondizioniMancate: r.precondizioniMancate, ...campi })}`)
    console.log(
      `${tag}: con ${nomeManopola} ${attesi.map((a) => `«${a}»`).join(' e ')} ${visti ? (attesi.length > 1 ? 'falliscono' : 'fallisce') : 'non fallisce'}${provocato ? '' : ', ma le precondizioni mancano'}${dichiarate} (${esito(visti && provocato)})`
    )
  }

  return { chiudi, guasto, filtra, entro, passo, rosso }
}
