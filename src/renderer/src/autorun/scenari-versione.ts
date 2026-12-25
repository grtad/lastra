// L'avviso di versione nuova (1.4.1): domanda, avviso, promemoria e «Informazioni». La rete non si tocca: risponde il main
// con ciò che gli dice il passo, e le richieste si contano nel registro. `solo=versione[/<espressione>]` li esegue da soli.
import { closeAll, openPath } from '../app'
import { t } from '../../../shared/testi'
import { avviaAggiornamenti, CHIAVE_AGGIORNAMENTI, dimenticaSessione, provaAggiornamenti } from '../ui/aggiornamenti'
import { creaBanco, type Esito } from './banco'
import type { Contesto } from './contesto'
import { shot, sleep } from './util'

const GIORNO = 86_400_000
const OGGI = Date.parse('2027-06-01T10:00:00Z')
const trova = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel)
const giorniFa = (n: number): string => new Date(OGGI - n * GIORNO).toISOString().slice(0, 10)
const salvato = (): { consenso?: string } => JSON.parse(localStorage.getItem(CHIAVE_AGGIORNAMENTI) ?? '{}') as { consenso?: string }

/** Com'è l'app a un avvio: la data di oggi, quella di compilazione e ciò che lastra.cc risponde. */
async function prepara(o: { versione?: string; eta?: number; pulito?: boolean; giorno?: number }): Promise<void> {
  document.querySelector<HTMLElement>('#btn-info[aria-expanded="true"]')?.click()
  dimenticaSessione()
  if (o.pulito) localStorage.removeItem(CHIAVE_AGGIORNAMENTI)
  provaAggiornamenti.adesso = OGGI + (o.giorno ?? 0) * GIORNO
  provaAggiornamenti.compilata = giorniFa(o.eta ?? 10)
  const novita = { it: 'Riga di prova delle novità.', en: "Test line of what's new." }
  await window.api.autorunManopola('rispostaVersione', o.versione ? JSON.stringify({ schema: 1, versione: o.versione, novita }) : null)
}

let marche = 0
/** Un avvio: torna quando non succede più niente. `risposta` è il tasto da premere nella domanda, se compare. */
async function avvio(risposta?: 'si' | 'no'): Promise<{ domanda: boolean; richieste: number; primaDellaRisposta: number; avviso: string }> {
  const marca = `MARCA-VERSIONE-${++marche}`
  await window.api.diagMark(marca)
  const contate = async (): Promise<number> => ((await window.api.autorunRegistro(marca)) ?? []).filter((r) => r.includes('VERSIONE: controllo')).length
  void avviaAggiornamenti(Promise.resolve())
  await sleep(400)
  const domanda = trova('#domanda-versione')
  const primaDellaRisposta = await contate()
  if (domanda && risposta) {
    domanda.querySelectorAll<HTMLButtonElement>('.azioni button')[risposta === 'si' ? 0 : 1]?.click()
    await sleep(400)
  }
  return { domanda: domanda !== null, richieste: await contate(), primaDellaRisposta, avviso: avviso() }
}
const avviso = (): string => trova('#avviso-versione')?.textContent ?? ''
const premi = (quale: 0 | 1): void => document.querySelectorAll<HTMLButtonElement>('#avviso-versione button')[quale]?.click()

const TITOLO = (nuova: string): string => t('versione.avviso.titolo', { nuova, mia: __APP_VERSION__ })

/** `VERSIONE-DOMANDA`: senza un sì nessuna richiesta; la risposta resta, e si cambia da «Informazioni». */
async function domanda(): Promise<Esito> {
  await prepara({ versione: '99.0.0', pulito: true })
  const muta = await avvio()
  const box = trova('#domanda-versione')
  const tasti = [...(box?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
  const pari = tasti.length === 2 && tasti[0].className === tasti[1].className && !tasti.includes(document.activeElement as HTMLButtonElement)
  const cd = trova('#btn-open-cd')
  const r = cd?.getBoundingClientRect()
  const libero = !!cd && !!r && cd.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  await shot('34-domanda-versione')
  tasti[1]?.click()
  await sleep(300)
  await prepara({ versione: '99.0.0' })
  const colNo = await avvio()
  const no = salvato().consenso

  await prepara({ versione: '99.0.0', pulito: true })
  const colSi = await avvio('si')
  await prepara({ versione: '99.0.0' })
  const dopo = await avvio()

  // La stessa scelta da «Informazioni»: spenta, l'avviso sparisce e all'avvio dopo non si chiede; accesa, si controlla.
  trova('#btn-info')?.click()
  await sleep(200)
  const casella = trova('#aggiornamenti input') as HTMLInputElement | null
  const accesa = casella?.checked === true && !!trova('#aggiornamenti')?.textContent?.includes(t('versione.esito.nuova', { versione: '99.0.0' }))
  await shot('36-informazioni-versione')
  casella?.click()
  await sleep(100)
  const spenta = salvato().consenso === 'no' && avviso() === ''
  await prepara({ versione: __APP_VERSION__ })
  const daSpenta = await avvio()
  trova('#btn-info')?.click()
  await sleep(200)
  ;(trova('#aggiornamenti input') as HTMLInputElement | null)?.click()
  await sleep(400)
  const ultima = !!trova('#aggiornamenti')?.textContent?.includes(t('versione.esito.ultima'))
  await prepara({})
  const fallito = await avvio()
  trova('#btn-info')?.click()
  await sleep(200)
  const loDice = !!trova('#aggiornamenti')?.textContent?.includes(t('versione.esito.nonRiuscito'))
  trova('#btn-info')?.click()
  return banco.chiudi(
    [
      ['la domanda compare', muta.domanda && colSi.domanda, 'pre'],
      ['senza risposta nessuna richiesta', muta.richieste === 0 && colSi.primaDellaRisposta === 0],
      ['due tasti uguali, nessuno scelto, e «Apri CD» libero', pari && libero],
      ['col no nessuna richiesta, né domanda, né avviso', no === 'no' && !colNo.domanda && colNo.richieste === 0 && colNo.avviso === ''],
      ['col sì una richiesta per avvio, senza richiedere', colSi.richieste === 1 && dopo.richieste === 1 && !dopo.domanda && dopo.avviso.includes(TITOLO('99.0.0'))],
      ["«Informazioni» dice l'esito e spegne il controllo", accesa && spenta && daSpenta.richieste === 0],
      ['riaccesa, controlla e dice che è l\'ultima', ultima],
      ['senza rete nessun avviso: lo dice solo «Informazioni»', fallito.richieste === 1 && fallito.avviso === '' && loDice]
    ],
    { muta, colNo, no, colSi, dopo, pari, libero, accesa, spenta, daSpenta, ultima, fallito }
  )
}

/** `VERSIONE-AVVISO`: titolo e novità, la guida, «Più tardi» per sette giorni e solo per quella versione. */
async function avvisoNuova(): Promise<Esito> {
  localStorage.setItem(CHIAVE_AGGIORNAMENTI, JSON.stringify({ consenso: 'si' }))
  await prepara({ versione: '99.0.0', eta: 200 })
  const primo = await avvio()
  await shot('35-avviso-versione')
  const marca = 'MARCA-VERSIONE-GUIDA'
  await window.api.diagMark(marca)
  premi(0)
  await sleep(200)
  const guida = ((await window.api.autorunRegistro(marca)) ?? []).filter((r) => r.includes('VERSIONE: guida')).length
  premi(1)
  const tolto = avviso() === ''
  await prepara({ versione: '99.0.0', giorno: 6 })
  const zitto = await avvio()
  await prepara({ versione: '99.0.1', giorno: 6 })
  const altra = await avvio()
  await prepara({ versione: '99.0.0', giorno: 8 })
  const torna = await avvio()
  await prepara({ versione: '1.0.0' })
  const vecchia = await avvio()
  return banco.chiudi(
    [
      ['versione, versione propria e novità', primo.avviso.includes(TITOLO('99.0.0')) && primo.avviso.includes(t('versione.piuTardi')) && /prova delle novità|what's new/.test(primo.avviso)],
      ['«Come aggiornare» apre la guida una volta', guida === 1],
      ['«Più tardi» lo toglie e lo zittisce', tolto && zitto.richieste === 1 && zitto.avviso === ''],
      ['una versione ancora più nuova si annuncia subito', altra.avviso.includes(TITOLO('99.0.1'))],
      ['dopo sette giorni torna', torna.avviso.includes(TITOLO('99.0.0'))],
      ['una versione più vecchia non si annuncia', vecchia.richieste === 1 && vecchia.avviso === '']
    ],
    { primo, guida, zitto, altra, torna, vecchia }
  )
}

/** `VERSIONE-STUDI`: con uno studio aperto l'avviso non c'è; compare a schermo libero, e aprendo un disco se ne va. */
async function conStudi(ctx: Contesto): Promise<Esito> {
  localStorage.setItem(CHIAVE_AGGIORNAMENTI, JSON.stringify({ consenso: 'si' }))
  await openPath(ctx.dir)
  await prepara({ versione: '99.0.0' })
  const aperto = await avvio()
  await closeAll()
  await sleep(200)
  const libero = avviso()
  const apre = openPath(ctx.dir)
  await apre
  const riaperto = avviso()
  await closeAll()
  await sleep(200)
  const dopo = avviso()
  return banco.chiudi(
    [
      ['la versione nuova si conosce', aperto.richieste === 1, 'pre'],
      ['studio aperto: nessun avviso', aperto.avviso === ''],
      ['chiuso lo studio, compare', libero.includes(TITOLO('99.0.0'))],
      ['aperto un altro disco, se ne va', riaperto === ''],
      ['e non torna fino al prossimo avvio', dopo === '']
    ],
    { aperto, libero, riaperto, dopo }
  )
}

/** `VERSIONE-PROMEMORIA`: dopo tre mesi, senza rete e senza dire che c'è una versione nuova. */
async function promemoria(): Promise<Esito> {
  localStorage.setItem(CHIAVE_AGGIORNAMENTI, JSON.stringify({ consenso: 'no' }))
  await prepara({ eta: 89 })
  const presto = await avvio()
  await prepara({ eta: 91 })
  const dovuto = await avvio()
  premi(1)
  await prepara({ eta: 91, giorno: 29 })
  const zitto = await avvio()
  await prepara({ eta: 91, giorno: 31 })
  const torna = await avvio()
  await prepara({ versione: __APP_VERSION__, eta: 200, pulito: true })
  const controllata = await avvio('si')
  const testo = t('versione.promemoria.titolo') + t('versione.promemoria.testo')
  return banco.chiudi(
    [
      ['a 89 giorni tace', presto.avviso === ''],
      ['a 91 giorni compare, senza richieste', dovuto.avviso.startsWith(testo) && dovuto.richieste === 0],
      ['«Più tardi» lo zittisce per trenta giorni', zitto.avviso === '' && torna.avviso.startsWith(testo)],
      ['dopo un controllo riuscito tace', controllata.richieste === 1 && controllata.avviso === '']
    ],
    { presto, dovuto, zitto, torna, controllata }
  )
}

/** `VERSIONE-SOLA-LETTURA`: su una chiavetta protetta la scelta non resterebbe: niente domanda e niente rete. */
async function solaLettura(): Promise<Esito> {
  await window.api.autorunManopola('versioneSolaLettura', true)
  await prepara({ versione: '99.0.0', eta: 91, pulito: true })
  const a = await avvio()
  trova('#btn-info')?.click()
  await sleep(200)
  const sezione = trova('#aggiornamenti')
  const solaGuida = !!sezione && sezione.querySelector('input') === null && sezione.querySelectorAll('button').length === 1
  trova('#btn-info')?.click()
  return banco.chiudi(
    [
      ['nessuna domanda e nessuna richiesta', !a.domanda && a.richieste === 0],
      ['resta il promemoria', a.avviso.startsWith(t('versione.promemoria.titolo'))],
      ['in «Informazioni» la sola guida', solaGuida]
    ],
    { a, solaGuida }
  )
}

let primaDiTutto: string | null = null
const banco = creaBanco({
  precondizioniFraMancati: false,
  ripulisci: async () => {
    document.querySelector<HTMLElement>('#btn-info[aria-expanded="true"]')?.click()
    dimenticaSessione()
    if (primaDiTutto === null) localStorage.removeItem(CHIAVE_AGGIORNAMENTI)
    else localStorage.setItem(CHIAVE_AGGIORNAMENTI, primaDiTutto)
    Object.assign(provaAggiornamenti, { adesso: null, compilata: null })
    await window.api.autorunManopola('versioneSolaLettura', false)
    await window.api.autorunManopola('rispostaVersione', null)
    await closeAll()
  },
  imposta: (nome, valore) => {
    if (!(nome in provaAggiornamenti)) throw new Error(`manopola sconosciuta: ${nome}`)
    Object.assign(provaAggiornamenti, { [nome]: valore })
  },
  chiudiTuttoDopoRosso: true
})
export const filtraPassiVersione = banco.filtra

export async function scenarioVersione(ctx: Contesto): Promise<void> {
  primaDiTutto = localStorage.getItem(CHIAVE_AGGIORNAMENTI)
  await closeAll()
  await sleep(300)
  await banco.passo('VERSIONE-DOMANDA', 'nessuna richiesta senza un sì, e si cambia idea da «Informazioni»', domanda)
  await banco.rosso({ tag: 'VERSIONE-ROSSO-DOMANDA', nomeManopola: 'senzaConsenso', attesi: ['col no nessuna richiesta'], f: domanda })
  await banco.passo('VERSIONE-AVVISO', 'versione nuova annunciata, e «Più tardi»', avvisoNuova)
  await banco.rosso({ tag: 'VERSIONE-ROSSO-AVVISO', nomeManopola: 'senzaSilenzio', attesi: ['«Più tardi» lo toglie'], f: avvisoNuova })
  await banco.passo('VERSIONE-STUDI', "l'avviso non copre mai le immagini", () => conStudi(ctx))
  await banco.rosso({ tag: 'VERSIONE-ROSSO-STUDI', nomeManopola: 'sopraGliStudi', attesi: ['studio aperto'], f: () => conStudi(ctx) })
  await banco.passo('VERSIONE-PROMEMORIA', 'dopo tre mesi, senza rete', promemoria)
  await banco.rosso({ tag: 'VERSIONE-ROSSO-PROMEMORIA', nomeManopola: 'senzaSilenzio', attesi: ['«Più tardi» lo zittisce'], f: promemoria })
  await banco.passo('VERSIONE-SOLA-LETTURA', 'niente domanda e niente rete se la scelta non resta', solaLettura)
  await banco.rosso({ tag: 'VERSIONE-ROSSO-SOLA-LETTURA', nomeManopola: 'ignoraSolaLettura', attesi: ['nessuna domanda'], f: solaLettura })
}
