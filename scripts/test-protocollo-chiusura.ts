// `npm run test:protocollo`: il protocollo di chiusura
// esplorato in tutti gli ordini di arrivo, entro bilanci fissati.
//
// Il modello: il main (stato del protocollo, avvii di scansione in corso, aperture con il momento
// in cui la loro scansione è stata chiesta), una finestra del renderer che si può ricaricare, la
// coda delle richieste al main (in ordine, come gli IPC di una finestra), le richieste ferme ai
// cancelli del main (in qualunque ordine: è ciò che fanno i cancelli delle prove) e le risposte in
// volo (in qualunque ordine: un cancello può trattenerne una). Ogni azione chiama le funzioni vere
// di `src/shared/protocollo-chiusura.ts`; il resto (aperture, generazione del renderer, ingressi)
// riproduce le regole dei gestori.
//
// Invarianti, controllate dopo ogni azione:
//   A  a «Chiudi» confermato e Lastra sbloccata, nessuna apertura chiesta prima del gesto è viva;
//   B  la revoca di un «Chiudi» non tocca un'apertura chiesta dopo il suo gesto;
//   C  la chiusura di uno studio non nega un'apertura chiesta dopo il suo gesto;
//   D  a chiusura di studio confermata, ogni apertura chiesta prima del gesto è negata o revocata;
//   E  al commit di una chiusura di studio nessun avvio di scansione è in corso;
//   F  dopo uno smontaggio fallito Lastra non si sblocca;
//   G  sbloccata, la finestra conosce la generazione delle aperture del main;
//   V  da ogni stato raggiunto, consegnando tutto e ritentando, il blocco si scioglie.
//
// Poi alcuni casi nominati, e il rosso: ogni manopola del protocollo, accesa da sola o insieme a quella che la
// rende ridondante, deve far trovare all'esploratore un controesempio.
import {
  ammettiChiusuraStudio,
  chiudiInCorso,
  confermaChiusuraStudio,
  decidiChiudi,
  esitoSmontaggio,
  imparaAvvio,
  ingressiAmmessi,
  iniziaChiudi,
  nuovoStatoMain,
  nuovoStatoRenderer,
  registraSessione,
  richiestaChiudiCorrente,
  rispostaChiudi,
  valutaEsitoStudio,
  type EsitoChiudi,
  type EsitoChiusuraStudio,
  type ManopoleProtocollo,
  type RichiestaChiudi,
  type RichiestaChiusuraStudio,
  type RispostaAvvio,
  type StatoMainChiusura,
  type StatoRendererChiusura
} from '../src/shared/protocollo-chiusura'

/** Manopole del solo modello: aggirano le regole che non stanno nel protocollo condiviso. */
interface ManopoleModello extends ManopoleProtocollo {
  /** Il renderer ammette gli ingressi durante una chiusura di studio. */
  ingressiInChiusura?: boolean
  /** La sessione la assegna il main a ogni lettura dell'avvio (un disegno precedente). */
  sessioneDalMain?: boolean
}

type Req =
  | { k: 'avvio'; fin: number; sess: string }
  | { k: 'scan'; fin: number; inviataA: number; genR: number; sid: number }
  | { k: 'chiudi'; fin: number; r: RichiestaChiudi; tent: number }
  | { k: 'studio'; fin: number; r: RichiestaChiusuraStudio; q: number }

type Fermo =
  | { k: 'scan'; fin: number; inviataA: number; genR: number; sid: number; chiusure: number }
  | { k: 'chiudi'; fin: number; r: RichiestaChiudi; tent: number }
  | { k: 'studio'; fin: number; r: RichiestaChiusuraStudio; q: number; bersagli: number[] | null }

type Resp =
  | { k: 'avvio'; fin: number; r: RispostaAvvio; id: number }
  | { k: 'scan'; fin: number; sid: number; genR: number; apertura: number | null }
  | { k: 'chiudi'; fin: number; r: EsitoChiudi; tent: number }
  | { k: 'studio'; fin: number; q: number; r: EsitoChiusuraStudio }

interface Ap {
  id: number
  inviataA: number
  viva: boolean
  negataX: boolean
}

interface Fin {
  id: number
  r: StatoRendererChiusura
  /** Generazione del renderer (avanza a ogni «Chiudi»). */
  gen: number
  /** Sessione proposta da questa finestra (o null se non ha ancora chiesto). */
  proposta: string | null
  avviiInviati: number
  ingressi: number[]
  /** Aperture da cui la finestra mostra lo studio X. */
  mostraX: number
  chiusuraStudio: { q: number; genAlGesto: number } | null
  /** Momento del gesto della chiusura di studio confermata (fino al «Chiudi» successivo). */
  studioChiusoAl: number | null
}

interface Bilancio {
  chiudi: number
  ritenta: number
  apri: number
  studio: number
  ricarica: number
  guasto: number
  avvio: number
}

interface Mondo {
  t: number
  main: StatoMainChiusura
  avvii: number
  chiusure: number
  aperture: Ap[]
  f: Fin
  prossimaFin: number
  req: Req[]
  fermi: Fermo[]
  resp: Resp[]
  gestiOp: Record<string, number>
  gestiStudio: Record<number, number>
  b: Bilancio
  n: { op: number; q: number; sid: number; sess: number; tent: number; avvio: number }
  violazione: string | null
}

function nuovaFinestra(id: number): Fin {
  return {
    id,
    r: nuovoStatoRenderer(),
    gen: 0,
    proposta: null,
    avviiInviati: 0,
    ingressi: [],
    mostraX: 0,
    chiusuraStudio: null,
    studioChiusoAl: null
  }
}

function mondoIniziale(b: Bilancio): Mondo {
  return {
    t: 0,
    main: nuovoStatoMain(),
    avvii: 0,
    chiusure: 0,
    aperture: [],
    f: nuovaFinestra(0),
    prossimaFin: 1,
    req: [],
    fermi: [],
    resp: [],
    gestiOp: {},
    gestiStudio: {},
    b: { ...b },
    n: { op: 0, q: 0, sid: 0, sess: 0, tent: 0, avvio: 0 },
    violazione: null
  }
}

function clona(w: Mondo): Mondo {
  return structuredClone(w)
}

function chiave(w: Mondo): string {
  return JSON.stringify(w, (_k, v) => (v instanceof Map ? [...v.entries()].sort() : v))
}

type Azione = [string, (w: Mondo) => void]

function viola(w: Mondo, msg: string): void {
  if (w.violazione === null) w.violazione = msg
}

/** «Chiudi» nel renderer: blocco, generazione avanzata, ingressi svuotati, smontaggio, invio. */
function premiChiudi(w: Mondo, m: ManopoleModello, guasto: boolean): void {
  const f = w.f
  const op = `o${w.n.op++}`
  w.t++
  w.gestiOp[op] = w.t
  if (!iniziaChiudi(f.r, op)) {
    viola(w, 'iniziaChiudi rifiutato con le precondizioni del modello')
    return
  }
  f.gen++
  f.ingressi = []
  f.chiusuraStudio = null
  f.mostraX = 0
  f.studioChiusoAl = null
  esitoSmontaggio(f.r, !guasto)
  const r = richiestaChiudiCorrente(f.r)
  if (r) w.req.push({ k: 'chiudi', fin: f.id, r, tent: w.n.tent++ })
  void m
}

function azioni(w: Mondo, m: ManopoleModello): Azione[] {
  const out: Azione[] = []
  const f = w.f

  // --- renderer
  if (f.r.sessione === null && w.b.avvio > 0 && (f.avviiInviati === 0 || f.avviiInviati < 2)) {
    out.push([
      `avvio(f${f.id})`,
      (x) => {
        x.b.avvio--
        if (m.sessioneDalMain || x.f.proposta === null) x.f.proposta = `s${x.n.sess++}`
        x.f.avviiInviati++
        x.req.push({ k: 'avvio', fin: x.f.id, sess: x.f.proposta as string })
      }
    ])
  }
  if (w.b.apri > 0 && ingressiAmmessi(f.r) && (f.chiusuraStudio === null || m.ingressiInChiusura)) {
    out.push([
      'apri',
      (x) => {
        x.b.apri--
        x.t++
        const sid = x.n.sid++
        x.f.ingressi.push(sid)
        x.req.push({ k: 'scan', fin: x.f.id, inviataA: x.t, genR: x.f.gen, sid })
      }
    ])
  }
  if (w.b.chiudi > 0 && !chiudiInCorso(f.r) && f.r.sessione !== null && !f.r.incompleta) {
    out.push([
      'chiudi',
      (x) => {
        x.b.chiudi--
        premiChiudi(x, m, false)
      }
    ])
    if (w.b.guasto > 0) {
      out.push([
        'chiudi-guasto',
        (x) => {
          x.b.chiudi--
          x.b.guasto--
          premiChiudi(x, m, true)
        }
      ])
    }
  }
  if (w.b.ritenta > 0 && chiudiInCorso(f.r)) {
    out.push([
      'ritenta',
      (x) => {
        x.b.ritenta--
        const r = richiestaChiudiCorrente(x.f.r)
        if (r) x.req.push({ k: 'chiudi', fin: x.f.id, r, tent: x.n.tent++ })
      }
    ])
  }
  if (
    w.b.studio > 0 &&
    ingressiAmmessi(f.r) &&
    f.ingressi.length === 0 &&
    f.chiusuraStudio === null &&
    f.mostraX > 0
  ) {
    out.push([
      'chiudi-studio',
      (x) => {
        x.b.studio--
        x.t++
        const q = x.n.q++
        x.gestiStudio[q] = x.t
        x.f.chiusuraStudio = { q, genAlGesto: x.f.gen }
        x.f.mostraX = 0
        x.req.push({
          k: 'studio',
          fin: x.f.id,
          r: { sessione: x.f.r.sessione as string, generazione: x.f.r.generazioneNota as number },
          q
        })
      }
    ])
  }
  if (f.chiusuraStudio !== null) {
    out.push([
      'scadenza-studio',
      (x) => {
        const cs = x.f.chiusuraStudio
        if (!cs) return
        if (valutaEsitoStudio(cs.genAlGesto, x.f.gen, undefined) !== 'ripiega') viola(x, 'scadenza non ripiega')
        x.f.chiusuraStudio = null
        premiChiudi(x, m, false)
      }
    ])
  }
  if (w.b.ricarica > 0) {
    out.push([
      'ricarica',
      (x) => {
        x.b.ricarica--
        x.f = nuovaFinestra(x.prossimaFin++)
      }
    ])
  }

  // --- main: ricezione in ordine
  if (w.req.length > 0) {
    const r0 = w.req[0]
    out.push([
      `ricevi:${r0.k}`,
      (x) => {
        const r = x.req.shift() as Req
        if (r.k === 'avvio') {
          const sess = m.sessioneDalMain ? `m${x.n.sess++}` : r.sess
          x.resp.push({ k: 'avvio', fin: r.fin, r: registraSessione(x.main, sess), id: x.n.avvio++ })
        } else if (r.k === 'scan') {
          x.avvii++
          x.fermi.push({ ...r, chiusure: x.chiusure })
        } else if (r.k === 'chiudi') {
          x.fermi.push(r)
        } else {
          const rif = ammettiChiusuraStudio(x.main, r.r, x.avvii === 0, m)
          if (rif) x.resp.push({ k: 'studio', fin: r.fin, q: r.q, r: rif })
          else {
            const bersagli = m.senzaGenerazione ? null : x.aperture.filter((a) => a.viva).map((a) => a.id)
            x.fermi.push({ ...r, bersagli })
          }
        }
      }
    ])
  }

  // --- main: richieste ferme ai cancelli, in qualunque ordine
  w.fermi.forEach((fe, i) => {
    const nome =
      fe.k === 'scan' ? `processa:scan#${fe.sid}` : fe.k === 'chiudi' ? `processa:chiudi#${fe.tent}(${fe.r.operazione})` : `processa:studio#${fe.q}`
    out.push([
      nome,
      (x) => {
        const p = x.fermi.splice(i, 1)[0]
        if (p.k === 'scan') {
          x.avvii--
          let apertura: number | null = null
          if (x.chiusure === p.chiusure) {
            apertura = x.aperture.length
            x.aperture.push({ id: apertura, inviataA: p.inviataA, viva: true, negataX: false })
          }
          x.resp.push({ k: 'scan', fin: p.fin, sid: p.sid, genR: p.genR, apertura })
        } else if (p.k === 'chiudi') {
          const { revoca, risposta } = decidiChiudi(x.main, p.r, m)
          if (revoca) {
            const gesto = x.gestiOp[p.r.operazione]
            for (const a of x.aperture) {
              if (!a.viva) continue
              if (a.inviataA > gesto) viola(x, `B: la revoca di ${p.r.operazione} toglie un'apertura chiesta dopo il gesto`)
              a.viva = false
            }
            x.chiusure++
          }
          x.resp.push({ k: 'chiudi', fin: p.fin, r: risposta, tent: p.tent })
        } else {
          const rif = confermaChiusuraStudio(x.main, p.r, x.avvii === 0, m)
          if (rif) {
            x.resp.push({ k: 'studio', fin: p.fin, q: p.q, r: rif })
            return
          }
          if (x.avvii !== 0) viola(x, 'E: chiusura di studio confermata con un avvio di scansione in corso')
          const gesto = x.gestiStudio[p.q]
          const bersagli = p.bersagli ?? x.aperture.filter((a) => a.viva).map((a) => a.id)
          let n = 0
          for (const id of bersagli) {
            const a = x.aperture[id]
            if (!a.viva) continue
            if (a.inviataA > gesto) viola(x, `C: la chiusura di studio #${p.q} nega un'apertura chiesta dopo il gesto`)
            a.negataX = true
            n++
          }
          x.resp.push({ k: 'studio', fin: p.fin, q: p.q, r: { esito: 'chiuso', aperture: n } })
        }
      }
    ])
  })

  // --- consegna delle risposte, in qualunque ordine
  w.resp.forEach((rs, i) => {
    const nome =
      rs.k === 'chiudi'
        ? `consegna:chiudi#${rs.tent}(${rs.r.esito})`
        : rs.k === 'studio'
          ? `consegna:studio#${rs.q}(${rs.r.esito})`
          : rs.k === 'scan'
            ? `consegna:scan#${rs.sid}`
            : `consegna:avvio#${rs.id}`
    out.push([
      nome,
      (x) => {
        const r = x.resp.splice(i, 1)[0]
        const fx = x.f
        if (r.fin !== fx.id) return // finestra sostituita: nessuno ascolta
        if (r.k === 'avvio') {
          if (fx.proposta !== null) imparaAvvio(fx.r, m.sessioneDalMain ? r.r.sessione : fx.proposta, r.r)
        } else if (r.k === 'scan') {
          if (r.genR !== fx.gen) return
          fx.ingressi = fx.ingressi.filter((s) => s !== r.sid)
          if (r.apertura !== null) fx.mostraX++
        } else if (r.k === 'chiudi') {
          rispostaChiudi(fx.r, r.r, m)
        } else {
          const cs = fx.chiusuraStudio
          if (!cs || cs.q !== r.q) return
          const v = valutaEsitoStudio(cs.genAlGesto, fx.gen, r.r)
          if (v === 'chiuso') {
            fx.studioChiusoAl = x.gestiStudio[r.q]
            fx.chiusuraStudio = null
          } else if (v === 'ripiega') {
            fx.chiusuraStudio = null
            premiChiudi(x, m, false)
          }
        }
      }
    ])
  })
  return out
}

function controlla(w: Mondo): void {
  const f = w.f
  if (f.r.corrente?.conclusa && !f.r.bloccato) {
    const g = w.gestiOp[f.r.corrente.operazione]
    if (w.aperture.some((a) => a.viva && a.inviataA < g)) viola(w, `A: sbloccata dopo ${f.r.corrente.operazione} con un'apertura di prima ancora viva`)
  }
  if (f.studioChiusoAl !== null) {
    const g = f.studioChiusoAl
    if (w.aperture.some((a) => a.viva && !a.negataX && a.inviataA < g)) viola(w, 'D: studio dato per chiuso ma ancora servito')
  }
  if (f.r.corrente && !f.r.teardownRiuscito && !f.r.bloccato) viola(w, 'F: sbloccata dopo uno smontaggio fallito')
  if (!f.r.bloccato && f.r.generazioneNota !== null && w.main.sessione === f.r.sessione && f.r.generazioneNota !== w.main.generazione) {
    viola(w, `G: generazione nota ${f.r.generazioneNota}, del main ${w.main.generazione}`)
  }
}

/** V: consegnando tutto e ritentando, il blocco si scioglie (o resta la chiusura incompleta). */
function vivezza(w0: Mondo, m: ManopoleModello): string | null {
  const w = clona(w0)
  w.b.ritenta = 50
  w.b.avvio = 50
  for (let passo = 0; passo < 400; passo++) {
    const az = azioni(w, m).filter(([n]) => n.startsWith('ricevi') || n.startsWith('processa') || n.startsWith('consegna'))
    if (az.length > 0) {
      az[0][1](w)
      controlla(w)
      if (w.violazione) return `durante lo svuotamento: ${w.violazione}`
      continue
    }
    if (chiudiInCorso(w.f.r) && !w.f.r.incompleta) {
      const r = richiestaChiudiCorrente(w.f.r)
      if (r) w.req.push({ k: 'chiudi', fin: w.f.id, r, tent: w.n.tent++ })
      continue
    }
    if (w.f.r.sessione === null && w.f.proposta !== null) {
      w.req.push({ k: 'avvio', fin: w.f.id, sess: w.f.proposta })
      continue
    }
    break
  }
  if (w.f.r.bloccato && !w.f.r.incompleta) return 'V: bloccata senza uscita'
  if (w.f.chiusuraStudio !== null) return 'V: chiusura di studio senza esito'
  return null
}

interface Risultato {
  stati: number
  violazione: string | null
  traccia: string[]
}

function esplora(b: Bilancio, m: ManopoleModello, conVivezza = true): Risultato {
  const visti = new Set<string>()
  const pila: Array<{ w: Mondo; traccia: string[] }> = [{ w: mondoIniziale(b), traccia: [] }]
  while (pila.length > 0) {
    const { w, traccia } = pila.pop() as { w: Mondo; traccia: string[] }
    const k = chiave(w)
    if (visti.has(k)) continue
    visti.add(k)
    if (conVivezza) {
      const v = vivezza(w, m)
      if (v) return { stati: visti.size, violazione: v, traccia }
    }
    for (const [nome, fa] of azioni(w, m)) {
      const x = clona(w)
      fa(x)
      controlla(x)
      if (x.violazione) return { stati: visti.size, violazione: x.violazione, traccia: [...traccia, nome] }
      pila.push({ w: x, traccia: [...traccia, nome] })
    }
  }
  return { stati: visti.size, violazione: null, traccia: [] }
}

/** Esegue una sequenza nominata: ogni nome deve essere un'azione disponibile. */
function sequenza(b: Bilancio, nomi: string[], m: ManopoleModello = {}): Mondo {
  let w = mondoIniziale(b)
  for (const nome of nomi) {
    const az = azioni(w, m).find(([n]) => n === nome)
    if (!az) throw new Error(`azione non disponibile: ${nome}; disponibili: ${azioni(w, m).map(([n]) => n).join(', ')}`)
    const x = clona(w)
    az[1](x)
    controlla(x)
    w = x
    if (w.violazione) return w
  }
  return w
}

let falliti = 0
let passati = 0
function caso(nome: string, ok: boolean, dettaglio = ''): void {
  if (ok) passati++
  else falliti++
  console.log(`${ok ? 'OK     ' : 'FALLITO'} ${nome}${dettaglio ? ` — ${dettaglio}` : ''}`)
}

const BILANCIO: Bilancio = { chiudi: 2, ritenta: 1, apri: 2, studio: 1, ricarica: 1, guasto: 1, avvio: 2 }
const BILANCIO_LARGO: Bilancio = { chiudi: 3, ritenta: 1, apri: 2, studio: 1, ricarica: 0, guasto: 0, avvio: 1 }

// 1. Esplorazione completa senza manopole.
for (const [nome, b] of [
  ['bilancio di base', BILANCIO],
  ['tre «Chiudi» senza ricarica', BILANCIO_LARGO],
  ['due chiusure di studio', { chiudi: 1, ritenta: 1, apri: 2, studio: 2, ricarica: 1, guasto: 0, avvio: 2 }]
] as Array<[string, Bilancio]>) {
  const t0 = Date.now()
  const r = esplora(b, {})
  caso(`esplorazione, ${nome}: nessuna violazione`, r.violazione === null, `${r.stati} stati, ${Date.now() - t0} ms${r.violazione ? `; ${r.violazione}; traccia: ${r.traccia.join(' → ')}` : ''}`)
}

// 2. Casi nominati dei controlli mirati.
const AVVIO = ['avvio(f0)', 'ricevi:avvio', 'consegna:avvio#0']

{
  // «Chiudi» A fermo al cancello, ricaricamento, la finestra nuova
  // apre X e Y, A rilasciato, «Chiudi» B. A deve rispondere «sostituita» e non revocare; B revoca.
  const w = sequenza(BILANCIO, [
    ...AVVIO,
    'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0',
    'chiudi', 'ricevi:chiudi',
    'ricarica', 'avvio(f1)', 'ricevi:avvio', 'consegna:avvio#1',
    'apri', 'ricevi:scan', 'processa:scan#1', 'consegna:scan#1',
    'processa:chiudi#0(o0)', 'consegna:chiudi#0(sostituita)',
    'chiudi', 'ricevi:chiudi', 'processa:chiudi#1(o1)', 'consegna:chiudi#1(revocato)'
  ])
  caso(
    'RICARICA: il «Chiudi» della finestra vecchia è «sostituita», B revoca e sblocca',
    w.violazione === null && w.aperture.every((a) => !a.viva) && !w.f.r.bloccato && w.main.generazione === 1,
    w.violazione ?? `generazione ${w.main.generazione}, bloccata ${w.f.r.bloccato}`
  )
}
{
  // -ESITO-CHIUDI 8: tentativo 1 di A fermo prima della revoca; ritentativo di A che revoca e
  // conferma; chiusura B completa; apertura di Z; rilascio del tentativo 1 di A → «già revocato».
  const w = sequenza(BILANCIO_LARGO, [
    ...AVVIO,
    'chiudi', 'ricevi:chiudi', 'ritenta', 'ricevi:chiudi', 'processa:chiudi#1(o0)', 'consegna:chiudi#1(revocato)',
    'chiudi', 'ricevi:chiudi', 'processa:chiudi#2(o1)', 'consegna:chiudi#2(revocato)',
    'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0',
    'processa:chiudi#0(o0)', 'consegna:chiudi#0(già revocato)'
  ])
  caso(
    'ESITO-CHIUDI 8: il tentativo vecchio di A risponde «già revocato» e Z resta servita',
    w.violazione === null && w.aperture[0]?.viva === true && w.main.generazione === 2 && !w.f.r.bloccato,
    w.violazione ?? `generazione ${w.main.generazione}`
  )
}
{
  // -ESITO-RISPOSTA-VECCHIA 10: risposta del primo tentativo di A trattenuta dopo la revoca; A
  // confermato dal ritentativo; B completa; Z aperta; C fermo prima della revoca; consegna della
  // risposta vecchia di A → scartata, C resta bloccato; al rilascio di C, Z revocata e sblocco.
  const w = sequenza(BILANCIO_LARGO, [
    ...AVVIO,
    'chiudi', 'ricevi:chiudi', 'processa:chiudi#0(o0)',
    'ritenta', 'ricevi:chiudi', 'processa:chiudi#1(o0)', 'consegna:chiudi#1(già revocato)',
    'chiudi', 'ricevi:chiudi', 'processa:chiudi#2(o1)', 'consegna:chiudi#2(revocato)',
    'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0',
    'chiudi', 'ricevi:chiudi',
    'consegna:chiudi#0(revocato)'
  ])
  const bloccataDopoVecchia = w.f.r.bloccato && w.f.r.generazioneNota === 2 && w.aperture[0]?.viva === true
  const w2 = sequenza(BILANCIO_LARGO, [
    ...AVVIO,
    'chiudi', 'ricevi:chiudi', 'processa:chiudi#0(o0)',
    'ritenta', 'ricevi:chiudi', 'processa:chiudi#1(o0)', 'consegna:chiudi#1(già revocato)',
    'chiudi', 'ricevi:chiudi', 'processa:chiudi#2(o1)', 'consegna:chiudi#2(revocato)',
    'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0',
    'chiudi', 'ricevi:chiudi',
    'consegna:chiudi#0(revocato)',
    'processa:chiudi#3(o2)', 'consegna:chiudi#3(revocato)'
  ])
  caso(
    'ESITO-RISPOSTA-VECCHIA 10: risposta vecchia scartata, C sblocca solo dopo la revoca di Z',
    w.violazione === null && bloccataDopoVecchia && w2.violazione === null && !w2.f.r.bloccato && w2.aperture[0]?.viva === false,
    w.violazione ?? w2.violazione ?? `bloccata ${w.f.r.bloccato}, generazione nota ${w.f.r.generazioneNota}`
  )
}
{
  // -ESITO 6: chiusura di studio ferma prima della mutazione (dopo il fissaggio dei bersagli),
  // recupero con «Chiudi» confermato, riapertura di X, rilascio della vecchia invocazione →
  // «scaduto», la chiave nuova di X resta servita.
  const w = sequenza(BILANCIO, [
    ...AVVIO,
    'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0',
    'chiudi-studio', 'ricevi:studio', 'scadenza-studio',
    'ricevi:chiudi', 'processa:chiudi#0(o0)', 'consegna:chiudi#0(revocato)',
    'apri', 'ricevi:scan', 'processa:scan#1', 'consegna:scan#1',
    'processa:studio#0', 'consegna:studio#0(scaduto)'
  ])
  caso(
    'ESITO 6: la chiusura di studio vecchia è «scaduta» e la riapertura di X resta servita',
    w.violazione === null && w.aperture[1]?.viva === true && w.aperture[1]?.negataX === false,
    w.violazione ?? ''
  )
}
{
  // -ESITO-STESSA-GEN: chiusura di studio sospesa dopo il fissaggio dei bersagli; un'apertura
  // tentata durante la sospensione è rifiutata dal renderer (l'azione «apri» non è disponibile).
  const w = sequenza(BILANCIO, [...AVVIO, 'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0', 'chiudi-studio', 'ricevi:studio'])
  const apriDisponibile = azioni(w, {}).some(([n]) => n === 'apri')
  const w2 = sequenza(BILANCIO, [
    ...AVVIO, 'apri', 'ricevi:scan', 'processa:scan#0', 'consegna:scan#0', 'chiudi-studio', 'ricevi:studio',
    'processa:studio#0', 'consegna:studio#0(chiuso)', 'apri', 'ricevi:scan', 'processa:scan#1', 'consegna:scan#1'
  ])
  caso(
    'ESITO-STESSA-GEN: ingressi rifiutati durante la chiusura di studio, la riapertura dopo è servita',
    !apriDisponibile && w2.violazione === null && w2.aperture[0].negataX && !w2.aperture[1].negataX && w2.aperture[1].viva,
    w2.violazione ?? `apri disponibile durante la chiusura: ${apriDisponibile}`
  )
}
{
  // Lettura dell'avvio ripetuta: due risposte per la stessa sessione, consegnate al contrario.
  const w = sequenza(BILANCIO, ['avvio(f0)', 'avvio(f0)', 'ricevi:avvio', 'ricevi:avvio', 'consegna:avvio#1', 'consegna:avvio#0', 'chiudi', 'ricevi:chiudi', 'processa:chiudi#0(o0)', 'consegna:chiudi#0(revocato)'])
  caso('AVVIO ripetuto: risposte al contrario, «Chiudi» confermato', w.violazione === null && !w.f.r.bloccato, w.violazione ?? '')
}

// 3. Il rosso: ogni regola spenta deve far trovare un controesempio all'esploratore.
const ROSSI: Array<[string, ManopoleModello, Bilancio]> = [
  ['senzaSessione', { senzaSessione: true }, BILANCIO],
  ['senzaApplicate', { senzaApplicate: true }, BILANCIO_LARGO],
  ['senzaFiltroRisposte', { senzaFiltroRisposte: true }, BILANCIO_LARGO],
  ['senzaTeardownNelloSblocco', { senzaTeardownNelloSblocco: true }, BILANCIO],
  ['senzaGenerazione (bersagli presi al commit)', { senzaGenerazione: true }, BILANCIO],
  ['senzaGuardieAlCommit', { senzaGuardieAlCommit: true }, BILANCIO],
  ['sessione assegnata dal main a ogni lettura (stesura del piano)', { sessioneDalMain: true }, BILANCIO]
]
for (const [nome, m, b] of ROSSI) {
  const r = esplora(b, m)
  caso(`rosso ${nome}: controesempio trovato`, r.violazione !== null, r.violazione ? `${r.violazione} (${r.traccia.length} passi: ${r.traccia.join(' → ')})` : `${r.stati} stati senza violazioni`)
}

// Ridondanza dichiarata (con `--ridondanze`, lunga): il divieto degli ingressi durante una chiusura di studio,
// spento da solo, non rompe un'invariante, perché i bersagli fissati all'ingresso del gestore coprono lo stesso
// caso (due ragioni indipendenti per lo stesso effetto). Il suo rosso è nell'autorun
// (`senzaIngressiInChiusura`: l'apertura riesce), non qui.
if (process.argv.includes('--ridondanze')) {
  const r = esplora(BILANCIO, { ingressiInChiusura: true })
  console.log(`INFO    ridondanza ingressiInChiusura: ${r.violazione ? `controesempio ${r.violazione}` : `nessun controesempio in ${r.stati} stati`}`)
}

console.log(`\n${passati} OK, ${falliti} FALLITO`)
if (falliti > 0) process.exit(1)
