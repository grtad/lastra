// «Informazioni», segnalazioni e primo avvio (dalla 1.4.0): in coda a tutta la suite, ad app vuota, perché le
// righe d'esito di prima restino le stesse e nello stesso ordine. `solo=informazioni` li esegue da soli.
import { annotation } from '@cornerstonejs/tools'
import { closeAll, openPath } from '../app'
import { contaMisure } from '../viewer/annotations'
import { showSeriesInViewport } from '../viewer/display'
import type { Contesto } from './contesto'
import { CHIAVE_PRIMO_AVVIO, mostraPrimoAvvio } from '../ui/informazioni'
import { t } from '../../../shared/testi'
import { addMeasurement, biggestSeries, esito, larghezzeBarra, shot, sleep } from './util'

const FORMULA = 'Non è un dispositivo medico. Non per uso diagnostico: solo visualizzazione e consultazione.'

const el = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel)
const clicFuori = (): void => {
  document.getElementById('viewports')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
}
const tasto = (key: string): void => {
  ;(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

async function attendi(condizione: () => boolean, ms = 5000): Promise<boolean> {
  const t0 = performance.now()
  while (!condizione() && performance.now() - t0 < ms) await sleep(50)
  return condizione()
}

/** Apre una voce richiudibile e ne aspetta il testo. */
async function testoLegale(quale: string): Promise<string> {
  const d = el(`#pannello-info details[data-testo="${quale}"]`) as HTMLDetailsElement | null
  if (!d) return ''
  d.open = true
  const pre = d.querySelector('pre')
  await attendi(() => !!pre?.textContent)
  return pre?.textContent ?? ''
}

async function passoInformazioni(): Promise<void> {
  el('#btn-info')?.click()
  const aperto = await attendi(() => !!el('#pannello-info .indirizzo')?.textContent)
  const box = el('#pannello-info')
  const testo = box?.textContent ?? ''
  const [licenza, termini, avvisi] = [await testoLegale('licenza'), await testoLegale('termini'), await testoLegale('avvisi')]
  const r = box?.getBoundingClientRect()
  const dentro = !!r && r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight
  console.log(
    `INFO-RIQUADRO: aperto ${aperto ? 'sì' : 'NO'}, versione ${testo.includes(`Lastra ${__APP_VERSION__}`) ? 'sì' : 'NO'}, ` +
      `formula ${testo.includes(FORMULA) ? 'sì' : 'NO'}, indirizzo ${testo.includes('contact@lastra.cc') ? 'sì' : 'NO'}, dentro la finestra ${dentro ? 'sì' : 'NO'} ` +
      `(${esito(aperto && testo.includes(`Lastra ${__APP_VERSION__}`) && testo.includes(FORMULA) && testo.includes('contact@lastra.cc') && dentro)})`
  )
  const pieni = [licenza.includes('PolyForm Noncommercial License 1.0.0'), termini.includes('not a medical device'), avvisi.includes('@cornerstonejs/core')]
  console.log(`INFO-TESTI: licenza ${pieni[0] ? 'sì' : 'NO'}, termini aggiuntivi ${pieni[1] ? 'sì' : 'NO'}, avvisi di terzi ${pieni[2] ? 'sì' : 'NO'} (${esito(pieni.every(Boolean))})`)
  await shot('32-informazioni')
  // Tre chiusure: Esc (il fuoco torna sul tasto), secondo clic sul tasto, clic fuori.
  tasto('Escape')
  const conEsc = el('#pannello-info') === null && document.activeElement === el('#btn-info')
  el('#btn-info')?.click()
  el('#btn-info')?.click()
  const colTasto = el('#pannello-info') === null
  el('#btn-info')?.click()
  clicFuori()
  const fuori = el('#pannello-info') === null
  const registro = await window.api.apriRegistro()
  console.log(
    `INFO-CHIUSURA: Esc col fuoco sul tasto ${conEsc ? 'sì' : 'NO'}, secondo clic ${colTasto ? 'sì' : 'NO'}, clic fuori ${fuori ? 'sì' : 'NO'}, ` +
      `cartella del registro ${registro ? 'sì' : 'NO'} (${esito(conEsc && colTasto && fuori && registro)})`
  )
}

/** La barra deve stare: piena e compatta sopra la propria soglia, stretta in 1280 px. */
function passoBarra(): void {
  const { testo, sta } = larghezzeBarra()
  console.log(`barra: ${testo}`)
  console.log(`INFO-BARRA: ci sta piena, compatta e stretta ${sta ? 'sì' : 'NO'} (${esito(sta)})`)
}

async function passoSegnalazione(): Promise<void> {
  const { url = '', indirizzo } = await window.api.datiSegnalazione(true)
  const u = new URL(url)
  const corpo = u.searchParams.get('body') ?? ''
  const giusto =
    u.protocol === 'mailto:' &&
    u.pathname === 'contact@lastra.cc' &&
    indirizzo === 'contact@lastra.cc' &&
    [...u.searchParams.keys()].join() === 'subject,body' &&
    u.searchParams.get('subject') === `Lastra ${__APP_VERSION__} · segnalazione` &&
    corpo.includes('Non allegare immagini o referti e non scrivere nomi di pazienti.') &&
    corpo.includes('WebGL2 sì') &&
    !/[\\/](Users|Volumes|home)/.test(corpo)
  console.log(`SEGNALA-MAIL: indirizzo fisso, oggetto e corpo dal main, senza percorsi ${giusto ? 'sì' : 'NO'} (${esito(giusto)})`)

  // Il riquadro si legge senza che parta niente: la posta si apre solo dal clic sull'indirizzo (trovato in una prova a mano).
  const MARCA = 'MARCA-SEGNALA-CLIC'
  await window.api.diagMark(MARCA)
  const poste = async (): Promise<number> =>
    ((await window.api.autorunRegistro(MARCA)) ?? []).filter((r) => r.includes('SEGNALAZIONE: programma di posta')).length
  const soloUno = document.querySelectorAll('#aiuto button').length === 1
  el('#btn-info')?.click()
  await attendi(() => !!el('#segnalazioni .indirizzo')?.textContent)
  await sleep(300)
  const testo = el('#segnalazioni')?.textContent ?? ''
  const completo = ['contact@lastra.cc', `Lastra ${__APP_VERSION__}`, 'nomi di pazienti', t('segnala.copiaIndirizzo')].every((s) => testo.includes(s))
  const allApertura = await poste()
  el('#segnalazioni .indirizzo')?.click()
  const avviso = await attendi(() => el('#segnalazioni [role="status"]')?.textContent === t('segnala.seNonSiApre'))
  const alClic = await poste()
  tasto('Escape')
  console.log(
    `SEGNALA-CLIC: un solo tasto ${soloUno ? 'sì' : 'NO'}, indirizzo, dati e avvertenza ${completo ? 'sì' : 'NO'}, posta aperta col riquadro ${allApertura} volte, ` +
      `dopo il clic sull'indirizzo ${alClic}, invito a copiare ${avviso ? 'sì' : 'NO'} (${esito(soloUno && completo && allApertura === 0 && alClic === 1 && avviso)})`
  )
}

async function passoPrimoAvvio(): Promise<void> {
  const assente = el('#primo-avvio') === null
  const prima = localStorage.getItem(CHIAVE_PRIMO_AVVIO)
  localStorage.removeItem(CHIAVE_PRIMO_AVVIO)
  mostraPrimoAvvio()
  const box = el('#primo-avvio')
  const formula = !!box?.textContent?.includes(FORMULA)
  // Non copre la barra né la sidebar: «Apri CD» resta raggiungibile dal mouse.
  const cd = el('#btn-open-cd')
  const r = cd?.getBoundingClientRect()
  const libero = !!cd && !!r && cd.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  await shot('33-primo-avvio')
  box?.querySelector<HTMLButtonElement>('.btn-primario')?.click()
  const tolto = el('#primo-avvio') === null && localStorage.getItem(CHIAVE_PRIMO_AVVIO) === '1'
  mostraPrimoAvvio()
  const nonTorna = el('#primo-avvio') === null
  if (prima === null) localStorage.removeItem(CHIAVE_PRIMO_AVVIO)
  console.log(
    `PRIMO-AVVIO: assente in autorun ${assente ? 'sì' : 'NO'}, forzato con la formula ${formula ? 'sì' : 'NO'}, «Apri CD» libero ${libero ? 'sì' : 'NO'}, ` +
      `accettato ${tolto ? 'sì' : 'NO'}, non torna ${nonTorna ? 'sì' : 'NO'} (${esito(assente && formula && libero && tolto && nonTorna)})`
  )
}

/** Canc a riquadro aperto e avviso fuori dallo screenshot. */
async function passoRiquadri(ctx: Contesto): Promise<void> {
  await openPath(ctx.dir)
  const uid = biggestSeries(0)
  if (uid) await showSeriesInViewport('vp-1', uid)
  addMeasurement('Length', 'vp-1', [[100, 100], [200, 100]])
  const misura = annotation.state.getAllAnnotations().find((a) => a.metadata?.toolName === 'Length')?.annotationUID
  if (misura) annotation.selection.setAnnotationSelected(misura, true)
  const prima = contaMisure()
  el('#btn-info')?.click()
  tasto('Delete')
  const aperto = contaMisure()
  tasto('Escape')
  tasto('Delete')
  const dopo = contaMisure()
  const giusto = prima === 1 && aperto === 1 && dopo === 0
  console.log(`INFO-CANC: misure prima, Canc a riquadro aperto, Canc a riquadro chiuso ${prima}, ${aperto}, ${dopo} (${esito(giusto)})`)

  const prima1 = localStorage.getItem(CHIAVE_PRIMO_AVVIO)
  localStorage.removeItem(CHIAVE_PRIMO_AVVIO)
  mostraPrimoAvvio()
  const box = el('#primo-avvio')
  const visibile = (): boolean => !!box && getComputedStyle(box).visibility === 'visible'
  const fuori = visibile()
  document.getElementById('viewports')?.classList.add('capturing')
  const inCattura = visibile()
  document.getElementById('viewports')?.classList.remove('capturing')
  const torna = visibile()
  box?.remove()
  if (prima1 !== null) localStorage.setItem(CHIAVE_PRIMO_AVVIO, prima1)
  console.log(`PRIMO-AVVIO-CATTURA: visibile, tolto durante lo screenshot, di nuovo visibile ${fuori && !inCattura && torna ? 'sì' : 'NO'} (${esito(fuori && !inCattura && torna)})`)
  await closeAll()
}

export async function scenarioInformazioni(ctx: Contesto): Promise<void> {
  await closeAll()
  await sleep(300)
  await passoInformazioni()
  passoBarra()
  await passoSegnalazione()
  await passoPrimoAvvio()
  await passoRiquadri(ctx)
}
