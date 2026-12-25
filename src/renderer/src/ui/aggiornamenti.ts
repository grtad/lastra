// Versioni nuove (1.4.1): la domanda, l'avviso, il promemoria e la sezione di «Informazioni». La richiesta la fa il main
// (`src/main/versione-nuova.ts`) e solo dopo un sì: da qui parte `controllaVersione` in un punto solo, `controlla`.
import { on, state } from '../viewer/state'
import { t } from '../../../shared/testi'
import type { EsitoVersione } from '../../../shared/ipc'
import { runUi } from './async'
import { elemento } from './elemento'
import { leggiRicordi, promemoriaDovuto, versioneZittita, type Ricordi } from './aggiornamenti-calcolo'

/** Chiave propria, non quella del primo avvio: chi viene dalla 1.4.0 l'ha già accettato e la domanda non la vedrebbe mai.
 * Le prove ne hanno un'altra: interrotte, lascerebbero un sì che nessuno ha dato. */
export const CHIAVE_AGGIORNAMENTI = window.api.inAutorun() ? 'lastra-aggiornamenti-prova' : 'lastra-aggiornamenti'

/** Solo per i test: orologio e data di compilazione, e i rimedi da spegnere nei rossi. */
export const provaAggiornamenti = {
  adesso: null as number | null,
  compilata: null as string | null,
  senzaConsenso: false,
  sopraGliStudi: false,
  senzaSilenzio: false,
  ignoraSolaLettura: false
}
const adesso = (): number => provaAggiornamenti.adesso ?? Date.now()

// ---- Ciò che si ricorda --------------------------------------------------------------------------

function ricordi(): Ricordi {
  try {
    return leggiRicordi(localStorage.getItem(CHIAVE_AGGIORNAMENTI))
  } catch {
    return {}
  }
}

function ricorda(cosa: Partial<Ricordi>): void {
  try {
    localStorage.setItem(CHIAVE_AGGIORNAMENTI, JSON.stringify({ ...ricordi(), ...cosa }))
  } catch {
    // profilo in sola lettura: vale per questa volta
  }
}

// ---- Stato della sessione ------------------------------------------------------------------------

/** Falso su una chiavetta in sola lettura: la scelta non resterebbe, quindi niente domanda e niente controllo. */
let conservabili = false
/** L'esito del controllo di questo avvio; `null` se non c'è stato. */
let ultimo: EsitoVersione | null = null
let rifaiSezione: (() => void) | null = null

/** Il solo punto da cui parte un controllo. Un avvio, un controllo: il main tiene l'esito e non ripete la richiesta. */
async function controlla(): Promise<void> {
  if (!provaAggiornamenti.senzaConsenso && (!conservabili || ricordi().consenso !== 'si')) return
  const esito = await window.api.controllaVersione().catch((): EsitoVersione => ({ esito: 'non-riuscito' }))
  // Chi ha detto no mentre la risposta era in viaggio non la vede.
  if (ricordi().consenso !== 'si') return
  ultimo = esito
  if (esito.esito !== 'non-riuscito') ricorda({ ultimoControllo: adesso() })
  rifaiSezione?.()
}

/** La risposta alla domanda, dal riquadro o dalla casella di «Informazioni»: chiude la domanda se è aperta. */
let rispostaData: (() => void) | null = null
function scegli(consenso: 'si' | 'no'): void {
  ricorda({ consenso })
  document.getElementById('domanda-versione')?.remove()
  if (consenso === 'no') {
    ultimo = null
    if (inAttesa?.tipo === 'versione') togliAvviso()
  }
  rispostaData?.()
  rispostaData = null
}

// ---- I riquadri ----------------------------------------------------------------------------------

function bottone(testo: string, onClick: () => void): HTMLButtonElement {
  const b = elemento('button', 'btn', testo)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

const apriGuida = (): void => runUi(t('azione.guidaAggiornamento'), async () => {
  if (!(await window.api.apriGuidaAggiornamento())) throw new Error(t('versione.guidaNonAperta'))
})

/** La domanda, finché non ha risposta. I due tasti sono uguali e nessuno ha il fuoco: nessuna scelta è suggerita. */
export function mostraDomanda(): Promise<void> {
  if (ricordi().consenso !== undefined || document.getElementById('domanda-versione')) return Promise.resolve()
  const box = elemento('div', 'avviso-centrale')
  box.id = 'domanda-versione'
  box.tabIndex = -1
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', t('versione.domanda.titolo'))
  const tasti = elemento('div', 'azioni')
  tasti.append(bottone(t('versione.domanda.si'), () => scegli('si')), bottone(t('versione.domanda.no'), () => scegli('no')))
  box.append(
    elemento('strong', undefined, t('versione.domanda.titolo')),
    elemento('p', undefined, t('versione.domanda.testo')),
    elemento('p', undefined, t('versione.domanda.privacy')),
    elemento('p', 'nota', t('versione.domanda.nota')),
    tasti
  )
  document.body.appendChild(box)
  box.focus()
  return new Promise((r) => (rispostaData = r))
}

type Avviso = { tipo: 'versione'; versione: string; novita?: string } | { tipo: 'promemoria' }

/** L'avviso ancora da mostrare o a schermo. Uno solo: quello di versione vince sul promemoria. */
let inAttesa: Avviso | null = null

function togliAvviso(): void {
  inAttesa = null
  document.getElementById('avviso-versione')?.remove()
}

/** Nessuno studio aperto e nessuna lettura in corso: l'avviso non copre mai le immagini. */
const schermoLibero = (): boolean => state.studies.length === 0 && state.scans.size === 0

/** Aggancia l'avviso allo stato: compare al primo momento libero, e quando si apre un disco se ne va fino al prossimo avvio. */
function aggiornaAvviso(): void {
  const aSchermo = document.getElementById('avviso-versione')
  if (aSchermo) {
    if (!schermoLibero() && !provaAggiornamenti.sopraGliStudi) togliAvviso()
    return
  }
  if (!inAttesa || (!schermoLibero() && !provaAggiornamenti.sopraGliStudi)) return
  const avviso = inAttesa
  const box = elemento('div')
  box.id = 'avviso-versione'
  box.setAttribute('role', 'status')
  const titolo =
    avviso.tipo === 'versione'
      ? t('versione.avviso.titolo', { nuova: avviso.versione, mia: __APP_VERSION__ })
      : t('versione.promemoria.titolo')
  const testo = avviso.tipo === 'versione' ? avviso.novita : t('versione.promemoria.testo')
  const tasti = elemento('div', 'azioni')
  tasti.append(
    bottone(t('versione.comeAggiornare'), apriGuida),
    bottone(t('versione.piuTardi'), () => {
      if (avviso.tipo === 'versione') ricorda({ zittoVersione: { versione: avviso.versione, da: adesso() } })
      else ricorda({ zittoPromemoria: adesso() })
      togliAvviso()
    })
  )
  box.append(elemento('strong', undefined, titolo))
  if (testo) box.append(elemento('p', undefined, testo))
  box.append(tasti)
  document.body.appendChild(box)
}

/** Dopo il controllo (o senza): l'avviso di versione, altrimenti il promemoria se è dovuto. */
function decidiAvviso(): void {
  togliAvviso()
  const r = ricordi()
  if (ultimo?.esito === 'nuova') {
    if (!versioneZittita(r, ultimo.versione, adesso()) || provaAggiornamenti.senzaSilenzio)
      inAttesa = { tipo: 'versione', versione: ultimo.versione, novita: ultimo.novita }
  } else if (promemoriaDovuto(provaAggiornamenti.senzaSilenzio ? { ...r, zittoPromemoria: undefined } : r, provaAggiornamenti.compilata ?? __DATA_COMPILAZIONE__, adesso())) inAttesa = { tipo: 'promemoria' }
  aggiornaAvviso()
}

// ---- La sezione di «Informazioni» ----------------------------------------------------------------

function esitoInParole(): string {
  if (!ultimo) return ''
  if (ultimo.esito === 'nuova') return t('versione.esito.nuova', { versione: ultimo.versione })
  return ultimo.esito === 'ultima' ? t('versione.esito.ultima') : t('versione.esito.nonRiuscito')
}

/** Sotto la versione: la scelta, l'esito dell'ultimo controllo e la guida. In sola lettura resta la sola guida. */
export function sezioneAggiornamenti(): HTMLElement {
  const sezione = elemento('section')
  sezione.id = 'aggiornamenti'
  if (conservabili) {
    const riga = elemento('label')
    const casella = elemento('input')
    casella.type = 'checkbox'
    casella.addEventListener('change', () => {
      scegli(casella.checked ? 'si' : 'no')
      rifaiSezione?.()
      if (casella.checked) void controlla().then(decidiAvviso)
    })
    riga.append(casella, t('versione.casella'))
    const esito = elemento('p', 'nota')
    esito.setAttribute('role', 'status')
    rifaiSezione = () => {
      casella.checked = ricordi().consenso === 'si'
      esito.textContent = esitoInParole()
    }
    rifaiSezione()
    sezione.append(riga, esito)
  }
  const azioni = elemento('div', 'azioni')
  azioni.append(bottone(t('versione.comeAggiornare'), apriGuida))
  sezione.append(azioni)
  return sezione
}

// ---- Avvio ---------------------------------------------------------------------------------------

/**
 * Domanda se serve, controllo se permesso, poi avviso o promemoria. `dopo`: l'avviso del primo avvio, che viene prima.
 * A finestra già mostrata: l'avvio non aspetta la rete.
 */
export async function avviaAggiornamenti(dopo: Promise<void>): Promise<void> {
  const sola = !(await window.api.scelteConservabili().catch(() => false))
  conservabili = !sola || provaAggiornamenti.ignoraSolaLettura
  await dopo
  if (conservabili) {
    await mostraDomanda()
    await controlla()
  }
  decidiAvviso()
}

export function initAggiornamenti(): void {
  for (const evento of ['studies-changed', 'studies-updated', 'scan-progress'] as const) on(evento, aggiornaAvviso)
}

/** Solo per i test: come all'avvio. */
export function dimenticaSessione(): void {
  document.getElementById('domanda-versione')?.remove()
  togliAvviso()
  ultimo = null
  rispostaData = null
  conservabili = false
}
