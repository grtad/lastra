// «Informazioni», con le segnalazioni, e avviso al primo avvio. Riquadri dentro la finestra
// principale: nessuna finestra nuova, nessuna navigazione. Indirizzo, percorsi e testi legali li conosce il
// main (`src/main/informazioni.ts`): da qui partono solo richieste senza parametri liberi.
import { icons } from './icons'
import { elemento } from './elemento'
import { runUi } from './async'
import { sezioneAggiornamenti } from './aggiornamenti'
import { t } from '../../../shared/testi'
import type { TestiLegali } from '../../../shared/ipc'

/** L'avviso del primo avvio già accettato: accanto al tema, con lo stesso try/catch (`theme.ts`). */
export const CHIAVE_PRIMO_AVVIO = 'lastra-primo-avvio'

// ---- Il riquadro sotto la barra ------------------------------------------------------------------

let aperto: { id: string; box: HTMLElement; tasto: HTMLElement } | null = null

function chiudi(ripristinaFuoco = false): void {
  if (!aperto) return
  const { box, tasto } = aperto
  aperto = null
  box.remove()
  tasto.setAttribute('aria-expanded', 'false')
  if (ripristinaFuoco) tasto.focus()
}

function bottone(testo: string, onClick: () => void): HTMLButtonElement {
  const b = elemento('button', 'btn', testo)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

/** Apre il riquadro `id`; se è già quello, lo chiude. Uno alla volta. */
function apri(id: string, tasto: HTMLElement, titolo: string, contenuto: Node[]): void {
  chiudi()
  const box = elemento('div', 'pannello')
  box.id = id
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', titolo)
  const testa = elemento('div', 'sc-head')
  const x = bottone(t('comando.chiudi'), () => chiudi(true))
  testa.append(elemento('strong', undefined, titolo), x)
  box.append(testa, ...contenuto)
  document.getElementById('topbar')?.appendChild(box)
  tasto.setAttribute('aria-expanded', 'true')
  aperto = { id, box, tasto }
  x.focus()
}

// ---- Informazioni --------------------------------------------------------------------------------

/** Un testo lungo chiuso dentro una voce che si apre: si riempie alla prima apertura. */
function testoLungo(nome: string, testi: Promise<TestiLegali>, quale: keyof TestiLegali): HTMLElement {
  const d = elemento('details')
  d.dataset.testo = quale
  d.appendChild(elemento('summary', undefined, nome))
  const pre = elemento('pre', 'testo-legale')
  pre.tabIndex = 0 // si scorre anche da tastiera
  d.appendChild(pre)
  d.addEventListener('toggle', () => {
    if (!d.open || pre.textContent) return
    void testi.then(
      (x) => (pre.textContent = x[quale] ?? t('info.testoMancante')),
      () => (pre.textContent = t('info.testoMancante'))
    )
  })
  return d
}

function tastoRegistro(): HTMLElement {
  const riga = elemento('div', 'azioni')
  riga.appendChild(bottone(t('info.registro.apri'), () => runUi(t('azione.aperturaRegistro'), async () => {
    if (!(await window.api.apriRegistro())) throw new Error(t('info.registro.nonAperta'))
  })))
  return riga
}

let webgl2: boolean | undefined

function haWebgl2(): boolean {
  if (webgl2 !== undefined) return webgl2
  const gl = document.createElement('canvas').getContext('webgl2')
  gl?.getExtension('WEBGL_lose_context')?.loseContext()
  return (webgl2 = gl !== null)
}

/**
 * Le segnalazioni: prima si legge, poi si scrive. Il programma di posta si apre solo con un clic sull'indirizzo.
 * Dopo il clic l'invito a copiare compare sempre: su un PC senza posta il sistema può rispondere «fatto» e non
 * aprire niente.
 */
function sezioneSegnalazioni(): HTMLElement {
  const avviso = elemento('p', 'nota')
  avviso.setAttribute('role', 'status')
  const indirizzo = elemento('button', 'indirizzo')
  indirizzo.type = 'button'
  indirizzo.addEventListener('click', () =>
    runUi(t('azione.segnalazione'), async () => {
      await window.api.segnala()
      avviso.textContent = t('segnala.seNonSiApre')
    })
  )
  const dati = elemento('pre', 'dati-tecnici')
  const copia = (cosa: 'indirizzo' | 'dati') => (): void =>
    runUi(t('azione.copia'), async () => {
      avviso.textContent = (await window.api.copiaSegnalazione(cosa)) ? t('segnala.copiato') : ''
    })
  const azioni = elemento('div', 'azioni')
  azioni.append(bottone(t('segnala.copiaIndirizzo'), copia('indirizzo')), bottone(t('segnala.copiaDati'), copia('dati')))
  runUi(t('azione.segnalazione'), async () => {
    const s = await window.api.datiSegnalazione(haWebgl2())
    indirizzo.textContent = s.indirizzo
    dati.textContent = s.dati
  })
  const sezione = elemento('section')
  sezione.id = 'segnalazioni'
  sezione.append(
    elemento('strong', undefined, t('segnala.titolo')),
    elemento('p', undefined, t('segnala.istruzioni')),
    indirizzo,
    elemento('p', 'formula', t('segnala.avvertenza')),
    dati,
    azioni,
    avviso,
    elemento('p', 'nota', t('info.registro.nota')),
    tastoRegistro()
  )
  return sezione
}

function apriInformazioni(tasto: HTMLElement): void {
  const testi = window.api.testiLegali()
  testi.catch(() => undefined)
  apri('pannello-info', tasto, t('info.titolo'), [
    elemento('p', 'versione', `Lastra ${__APP_VERSION__}`),
    sezioneAggiornamenti(),
    elemento('p', 'formula', t('stato.avvertenzaAvvio')),
    sezioneSegnalazioni(),
    elemento('p', undefined, t('info.licenza.riga')),
    testoLungo(t('info.licenza'), testi, 'licenza'),
    testoLungo(t('info.termini'), testi, 'termini'),
    testoLungo(t('info.avvisi'), testi, 'avvisi')
  ])
}

// ---- Primo avvio ---------------------------------------------------------------------------------

function primoAvvioAccettato(): boolean {
  try {
    return localStorage.getItem(CHIAVE_PRIMO_AVVIO) === '1'
  } catch {
    return false
  }
}

/**
 * L'avviso con la destinazione d'uso, finché non è accettato. Non copre barra e sidebar: si può aprire un disco. La
 * promessa si conclude quando è accettato: la domanda sulle versioni nuove viene dopo.
 */
export function mostraPrimoAvvio(): Promise<void> {
  if (primoAvvioAccettato() || document.getElementById('primo-avvio')) return Promise.resolve()
  let accettato = (): void => undefined
  const attesa = new Promise<void>((r) => (accettato = r))
  const box = elemento('div', 'avviso-centrale')
  box.id = 'primo-avvio'
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', t('primoAvvio.titolo'))
  const capito = bottone(t('primoAvvio.capito'), () => {
    try {
      localStorage.setItem(CHIAVE_PRIMO_AVVIO, '1')
    } catch {
      // profilo in sola lettura: l'avviso torna al prossimo avvio
    }
    box.remove()
    accettato()
  })
  capito.classList.add('btn-primario')
  box.append(
    elemento('strong', undefined, t('primoAvvio.titolo')),
    elemento('p', 'formula', t('stato.avvertenzaAvvio')),
    elemento('p', undefined, t('primoAvvio.cheCosa')),
    elemento('p', undefined, t('primoAvvio.cheCosaNo')),
    capito
  )
  document.body.appendChild(box)
  capito.focus()
  return attesa
}

// ---- Avvio ---------------------------------------------------------------------------------------

export function initInformazioni(): void {
  const collega = (id: string, icona: string, riquadro: string, onApri: (tasto: HTMLElement) => void): void => {
    const b = document.getElementById(id)
    if (!b) return
    b.innerHTML = icona // icone statiche bundlate, contenuto fidato
    b.setAttribute('aria-haspopup', 'dialog')
    b.setAttribute('aria-expanded', 'false')
    b.addEventListener('click', () => (aperto?.id === riquadro ? chiudi(true) : onApri(b)))
  }
  collega('btn-info', icons.info, 'pannello-info', apriInformazioni)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') chiudi(true)
  })
  // Un clic fuori chiude, come per le scorciatoie (in cattura: Cornerstone ferma gli eventi dei riquadri).
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (aperto && !aperto.box.contains(e.target as Node) && !aperto.tasto.contains(e.target as Node)) chiudi()
    },
    true
  )
}
