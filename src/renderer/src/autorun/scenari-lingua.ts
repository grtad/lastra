// Scenario LINGUA (dalla 1.4.0): l'app in inglese. Gira da solo (`solo=lingua` con `DVIEW_LINGUA=en`), perché
// il giro completo resta in italiano. Porta l'app per i suoi stati e raccoglie **ogni** testo che
// passa nella pagina, anche solo per un istante: nodi di testo, `title`, `aria-label`. Poi cerca fra quei testi
// le voci di `it.ts`: una sola è un testo che non cambia lingua. Le righe d'esito restano in italiano.
import { closeAll, openMedia, openPath } from '../app'
import { showSeriesInViewport } from '../viewer/display'
import { setStackLayout } from '../viewer/layout'
import { enterMpr, setMipSlab } from '../viewer/mpr'
import { setStatus, state } from '../viewer/state'
import { toggleSync } from '../viewer/sync'
import { getEngine } from '../viewer/engine'
import { CHIAVE_AVVERTENZA } from '../ui/esporta-avvertenza'
import { avviaAggiornamenti, CHIAVE_AGGIORNAMENTI, dimenticaSessione } from '../ui/aggiornamenti'
import { CHIAVE_PRIMO_AVVIO, mostraPrimoAvvio } from '../ui/informazioni'
import { REGIONE, linguaCorrente } from '../../../shared/testi'
import { en } from '../../../shared/testi/en'
import { it } from '../../../shared/testi/it'
import type { Contesto } from './contesto'
import { addMeasurement, biggestSeries, esito, larghezzeBarra, shot, sleep } from './util'

// ---- Le voci italiane da cercare ---------------------------------------------------------------

const forme = (v: string | { one: string; other: string }): string[] => (typeof v === 'string' ? [v] : [v.one, v.other])
const ESCAPE = /[.*+?^${}()|[\]\\]/g

const parole = (s: string): string[] => s.replace(/<[^>]+>|\{[^}]+\}/g, ' ').toLowerCase().match(/\p{L}+/gu) ?? []

/** Una ricerca per ogni testo italiano che in inglese è diverso; i segnaposti valgono qualunque cosa, «{n}» un numero. */
const VOCI: Array<{ chiave: string; cerca: RegExp }> = []
for (const chiave of Object.keys(it) as Array<keyof typeof it>) {
  const inglesi = new Set(forme(en[chiave]))
  const paroleInglesi = new Set(forme(en[chiave]).flatMap(parole))
  for (const forma of forme(it[chiave])) {
    if (inglesi.has(forma)) continue
    // Una voce con marcatura arriva nella pagina a pezzi: ogni pezzo si cerca da sé.
    for (const pezzo of forma.split(/<[^>]+>/)) {
      // Un pezzo fatto solo di parole che ha anche l'inglese («MPR», «{contenuto} {via} in {secondi} s») non prova niente.
      if (pezzo.replace(/\{[^}]+\}/g, '').replace(/[^\p{L}]/gu, '').length < 3 || parole(pezzo).every((p) => paroleInglesi.has(p))) continue
      // «{n}» è un numero: con un jolly «{n} file» combacerebbe con «indexed file by file».
      const corpo = pezzo.trim().split(/(\{[^}]+\})/).map((s) => (s === '{n}' ? '\\d[\\d.,]*' : /^\{[^}]+\}$/.test(s) ? '.+?' : s.replace(ESCAPE, '\\$&'))).join('')
      VOCI.push({ chiave, cerca: new RegExp(`(?<![\\p{L}])${corpo}(?![\\p{L}])`, 'u') })
    }
  }
}

function voceItaliana(testo: string): string | undefined {
  return VOCI.find((v) => v.cerca.test(testo))?.chiave
}

// ---- La raccolta -------------------------------------------------------------------------------

const ATTRIBUTI = ['title', 'aria-label', 'placeholder', 'alt']
const raccolti = new Map<string, string>()
let stazione = 'avvio'

function raccogli(testo: string | null | undefined): void {
  const s = testo?.trim()
  if (s && /\p{L}/u.test(s) && !raccolti.has(s)) raccolti.set(s, stazione)
}

function raccogliNodo(nodo: Node): void {
  if (nodo.nodeType === Node.TEXT_NODE) return raccogli(nodo.nodeValue)
  if (!(nodo instanceof Element) || nodo.tagName === 'SCRIPT' || nodo.tagName === 'STYLE') return
  for (const a of ATTRIBUTI) raccogli(nodo.getAttribute(a))
  nodo.childNodes.forEach(raccogliNodo)
}

/** Le descrizioni scritte nel disco di prova, che sono in italiano e restano com'è: si tolgono prima di cercare. */
const datiDelDisco = new Set<string>()
function annotaDati(): void {
  for (const s of state.studies) {
    for (const d of [s.studyDescription, ...s.series.map((x) => x.seriesDescription), ...s.documenti.map((x) => x.documentTitle)]) if (d) datiDelDisco.add(d)
  }
}

/** Gli italiani fra i testi raccolti, con la stazione in cui sono comparsi. */
function italiani(): string[] {
  const dati = [...datiDelDisco].sort((a, b) => b.length - a.length)
  return [...raccolti].flatMap(([s, dove]) => {
    const chiave = voceItaliana(dati.reduce((testo, d) => testo.replaceAll(d, '§'), s))
    return chiave ? [`${chiave} («${s.slice(0, 60)}», ${dove})`] : []
  })
}

async function attendi(condizione: () => boolean, ms = 20000): Promise<boolean> {
  const t0 = Date.now()
  while (!condizione() && Date.now() - t0 < ms) await sleep(100)
  return condizione()
}

const clic = (sel: string): boolean => {
  const el = document.querySelector<HTMLElement>(sel)
  el?.click()
  return !!el
}
const tasto = (key: string): void => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

// ---- Lo scenario -------------------------------------------------------------------------------

export async function scenarioLingua(ctx: Contesto): Promise<void> {
  const inglese = linguaCorrente() === 'en' && window.api.lingua === 'en' && document.documentElement.lang === 'en'
  console.log(`LINGUA-AVVIO: catalogo ${linguaCorrente()}, preload ${window.api.lingua}, pagina ${document.documentElement.lang}, date ${REGIONE} (${esito(inglese && REGIONE === 'en-US')})`)

  // Controllo negativo: la ricerca vede l'italiano, anche con la scorciatoia in coda o un valore in mezzo.
  const visti = [it['comando.apri.titolo'], `${it['comando.inverti.titolo']} (I)`, it['stato.avvioNonRiuscito'].replace('{messaggio}', 'x')]
  console.log(`LINGUA-ROSSO: ${VOCI.length} voci da cercare, testi italiani riconosciuti ${visti.filter(voceItaliana).length} su ${visti.length} (${esito(visti.every(voceItaliana))})`)

  const barra = larghezzeBarra()
  console.log(`LINGUA-BARRA: ${barra.testo} (${esito(barra.sta)})`)

  const osservatore = new MutationObserver((eventi) => {
    for (const e of eventi) {
      if (e.type === 'childList') e.addedNodes.forEach(raccogliNodo)
      else if (e.type === 'characterData') raccogli(e.target.nodeValue)
      else if (e.target instanceof Element && e.attributeName) raccogli(e.target.getAttribute(e.attributeName))
    }
  })
  osservatore.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTI })
  raccogliNodo(document.documentElement)

  const passi: Array<[string, () => Promise<boolean>]> = [
    ['errori', async () => {
      // Un errore scritto dal main arriva in barra.
      await openPath('/percorso/che/non/esiste').catch(() => undefined)
      await sleep(200)
      return true
    }],
    ['apertura', async () => {
      await openPath(ctx.dir)
      if (ctx.dir2) await openPath(ctx.dir2)
      return state.studies.length > 0
    }],
    ['riquadro', async () => {
      const uid = biggestSeries(0)
      if (!uid) return false
      await showSeriesInViewport('vp-1', uid)
      return attendi(() => (document.querySelector('.ov-tl')?.textContent ?? '') !== '')
    }],
    ['strumenti', async () => {
      for (const b of document.querySelectorAll<HTMLButtonElement>('.tb-btn[data-tool]')) {
        b.click()
        await sleep(60)
      }
      return true
    }],
    ['menu', async () => {
      const aperto = clic('#btn-more') && document.querySelector('.tb-more.open') !== null
      await sleep(100)
      clic('#btn-more')
      return aperto
    }],
    ['scorciatoie', async () => {
      tasto('?')
      await sleep(100)
      const aperte = document.getElementById('shortcuts-pop') !== null
      tasto('?')
      return aperte
    }],
    ['misure', async () => {
      const vp = getEngine().getViewport('vp-1')
      addMeasurement('Length', 'vp-1', [[100, 100], [200, 100]])
      vp.render()
      await sleep(200)
      clic('#btn-clear')
      const domanda = document.querySelector('.confirm') !== null
      await sleep(100)
      clic('.confirm .btn-danger')
      return domanda
    }],
    ['confronto', async () => {
      setStackLayout('1x2')
      const uid = biggestSeries(state.studies.length - 1)
      if (uid) await showSeriesInViewport('vp-2', uid)
      toggleSync()
      clic('#btn-align')
      await sleep(300)
      clic('#btn-align')
      toggleSync()
      setStackLayout('1x1')
      return true
    }],
    ['mpr', async () => {
      // Le serie piccole o miste provano i rifiuti, la grande l'ingresso.
      for (const s of state.studies.flatMap((x) => x.series)) if (!s.isVolumetric) await enterMpr(s.seriesInstanceUID)
      const uid = biggestSeries(0)
      if (!uid) return false
      await enterMpr(uid)
      const dentro = await attendi(() => state.layout === 'mpr')
      await sleep(1000)
      setMipSlab(20)
      await sleep(200)
      return dentro
    }],
    ['esportazione', async () => {
      setStackLayout('1x1')
      localStorage.removeItem(CHIAVE_AVVERTENZA)
      const aperta = clic('.study-export')
      await sleep(300)
      raccogliNodo(document.body)
      tasto('Escape')
      return aperta
    }],
    ['disco', async () => {
      await openMedia()
      return true
    }],
    ['avvisi', async () => {
      clic('.study-close')
      await sleep(500)
      return true
    }],
    ['informazioni', async () => {
      clic('#btn-info')
      const aperto = await attendi(() => !!document.querySelector('#segnalazioni .indirizzo')?.textContent)
      clic('#segnalazioni .indirizzo')
      await attendi(() => !!document.querySelector('#segnalazioni [role="status"]')?.textContent)
      await sleep(100)
      await shot('32-lingua-en-info')
      clic('#btn-info')
      localStorage.removeItem(CHIAVE_PRIMO_AVVIO)
      mostraPrimoAvvio()
      await sleep(100)
      clic('#primo-avvio .btn-primario')
      return aperto
    }],
    ['versioni', async () => {
      const chiave = localStorage.getItem(CHIAVE_AGGIORNAMENTI)
      localStorage.removeItem(CHIAVE_AGGIORNAMENTI)
      await closeAll()
      await window.api.autorunManopola('rispostaVersione', JSON.stringify({ schema: 1, versione: '99.0.0', novita: { it: 'Riga di prova', en: 'A test line' } }))
      void avviaAggiornamenti(Promise.resolve())
      const domanda = await attendi(() => document.getElementById('domanda-versione') !== null)
      await sleep(100)
      clic('#domanda-versione .azioni button')
      const avviso = await attendi(() => !!document.getElementById('avviso-versione')?.textContent?.includes('A test line'))
      await shot('35-lingua-en-avviso-versione')
      clic('#btn-info')
      await sleep(200)
      raccogliNodo(document.body)
      clic('#btn-info')
      dimenticaSessione()
      await window.api.autorunManopola('rispostaVersione', null)
      if (chiave === null) localStorage.removeItem(CHIAVE_AGGIORNAMENTI)
      else localStorage.setItem(CHIAVE_AGGIORNAMENTI, chiave)
      return domanda && avviso
    }],
    ['chiusura', async () => {
      await closeAll()
      return attendi(() => state.studies.length === 0)
    }]
  ]
  const nonRiusciti: string[] = []
  for (const [nome, f] of passi) {
    stazione = nome
    const ok = await f().catch((err: unknown) => {
      console.error(`LINGUA: ${nome}:`, err)
      return false
    })
    if (!ok) nonRiusciti.push(nome)
    annotaDati()
    await sleep(150)
    if (nome === 'riquadro') await shot('30-lingua-en')
    if (nome === 'mpr') await shot('31-lingua-en-mpr')
  }
  osservatore.disconnect()
  const trovati = italiani()
  for (const x of trovati) console.log(`lingua: testo italiano ${x}`)
  console.log(
    `LINGUA-PAGINA: ${passi.length} stati attraversati, non raggiunti ${nonRiusciti.length ? nonRiusciti.join(', ') : 'nessuno'}, ` +
      `${raccolti.size} testi raccolti, italiani ${trovati.length} (${esito(trovati.length === 0 && nonRiusciti.length === 0 && raccolti.size > 150)})`
  )

  const dialogo = await window.api.autorunTesti()
  const dialogoItaliano = dialogo.filter(voceItaliana)
  console.log(`LINGUA-DIALOGO: «Apri CD» con studi aperti, ${dialogo.length} testi dal main, italiani ${dialogoItaliano.length} (${esito(dialogo.length === 6 && dialogoItaliano.length === 0)})`)
  setStatus('')
}
