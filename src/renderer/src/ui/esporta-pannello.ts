// Il pulsante «Esporta» e il pannello dell'esportazione nella card dello studio. Il pulsante
// ha le regole della crocetta (`sidebar.ts`): un `<button>` con
// `aria-disabled` e il motivo nel tooltip, visibile al passaggio del mouse e al fuoco, nascosto con la
// sola opacità. Il pannello sta **nel flusso della card**, sotto la testata, e si ridisegna dallo stato
// del controllo (`esporta-controllo.ts`): la card può sparire a metà esportazione («Chiudi», chiusura
// dello studio) e lo stato vive fuori, quindi niente qui è la fonte di niente.
//
// Quattro stati, `data-stato` sul pannello: `avvertenza` (la prima volta), `scelta` (serie e referti),
// `in-corso` (dal clic su «Scegli la cartella…» all'esito) e `fine` (il riepilogo, con
// `data-esito`). Non è un `.confirm`: `ui/tastiera.ts` cede **tutte** le scorciatoie finché ne esiste
// uno, e un pannello aperto per i minuti di un'esportazione le avrebbe spente. Il nome della cartella
// pubblicata sta solo qui, nel DOM del pannello: né in barra, né nel registro.

import type { DocumentInfo, SeriesInfo, StudyInfo } from '../types'
import { state } from '../viewer/state'
import { esportazionePossibile, exportStudy } from '../app'
import { esportazione } from '../viewer/esporta'
import {
  chiaveDocumento,
  costruisciVoci,
  riepilogoEsito,
  selezioneIntera,
  titoloPulsante,
  vociDellaSerie,
  type SelezioneEsportazione
} from '../viewer/esporta-calcolo'
import { avvertenzaVista, segnaAvvertenzaVista } from './esporta-avvertenza'
import { elemento } from './elemento'
import { fmtDicomDate } from './format'
import { icons } from './icons'
import { t, tn } from '../../../shared/testi'

type Passo = 'avvertenza' | 'scelta'
type Modo = Passo | 'in-corso' | 'fine'

/** Il pannello che l'utente ha aperto e che cosa ha spuntato; al più uno. */
let aperto: { uid: string; passo: Passo; scelta: { serie: Set<string>; referti: Set<string> } } | null = null

/** L'impronta con cui si decide se il pannello va ricostruito o basta aggiornarlo (il fuoco si conserva). */
const impronte = new WeakMap<HTMLElement, string>()

const trovaStudio = (uid: string): StudyInfo | undefined => state.studies.find((s) => s.studyInstanceUID === uid)

function trovaCard(uid: string): HTMLElement | null {
  for (const card of document.querySelectorAll<HTMLElement>('.study-card')) if (card.dataset.studyUid === uid) return card
  return null
}

// ---- Il pulsante ----------------------------------------------------------------------------------------

/** Un `<button>` come la crocetta, accanto a lei: l'ordine nella testata lascia la crocetta per prima. */
export function pulsanteEsporta(uid: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'study-export'
  b.innerHTML = icons.esporta
  b.setAttribute('aria-label', t('esporta.pulsante.titolo'))
  b.addEventListener('click', () => clicPulsante(uid))
  return b
}

/** Accesa se `esportazionePossibile`; tocca solo attributi (il fuoco non si perde). */
export function aggiornaPulsanteEsporta(b: HTMLButtonElement, study: StudyInfo): void {
  const decisione = esportazionePossibile(study)
  const titolo = titoloPulsante(decisione)
  if (b.title !== titolo) b.title = titolo
  if (decisione.possibile) b.removeAttribute('aria-disabled')
  else if (b.getAttribute('aria-disabled') !== 'true') b.setAttribute('aria-disabled', 'true')
  // Aperto lo resta visibile, come la crocetta con la conferma.
  b.classList.toggle('open', modoDi(study.studyInstanceUID) !== null)
}

function clicPulsante(uid: string): void {
  const studio = trovaStudio(uid)
  if (!studio) return
  const modo = modoDi(uid)
  if (modo === 'in-corso' || modo === 'fine') {
    // C'è già il pannello di un'esportazione: non si chiude da qui, ha i suoi «Fatto» e «Annulla».
    trovaCard(uid)?.querySelector<HTMLElement>('.export-panel [data-fuoco]')?.focus()
    return
  }
  if (modo !== null) {
    chiudiPannello(uid, true)
    return
  }
  if (!esportazionePossibile(studio).possibile) return
  const intera = selezioneIntera(studio)
  aperto = { uid, passo: avvertenzaVista() ? 'scelta' : 'avvertenza', scelta: { serie: new Set(intera.serie), referti: new Set(intera.referti) } }
  esportazione.chiudiRiepilogo()
  aggiornaEsportazione()
  trovaCard(uid)?.querySelector<HTMLElement>('.export-panel [data-fuoco]')?.focus()
}

/** Chiude il pannello di scelta (e il rifiuto che mostrava); `rendiFuoco`: chi chiude da tastiera ritrova il pulsante. */
function chiudiPannello(uid: string, rendiFuoco: boolean): void {
  if (esportazione.riservata()) return
  if (aperto?.uid === uid) aperto = null
  if (esportazione.vista().studio === uid) esportazione.chiudiRiepilogo()
  aggiornaEsportazione()
  if (rendiFuoco) trovaCard(uid)?.querySelector<HTMLElement>('.study-export')?.focus()
}

// ---- Quale pannello, per quale studio ----------------------------------------------------------------

/** Che pannello va mostrato nella card di `uid`, se uno. */
function modoDi(uid: string): Modo | null {
  const v = esportazione.vista()
  if (v.studio === uid) {
    if (v.fase === 'avvio' || v.fase === 'attiva') return 'in-corso'
    if (v.fase === 'terminata') return 'fine'
    if (v.rifiuto !== null && aperto?.uid === uid) return 'scelta'
  }
  return aperto?.uid === uid ? aperto.passo : null
}

/** Tutti i pulsanti e tutti i pannelli, dallo stato: a ogni variazione di ciò che li accende o li mostra. */
export function aggiornaEsportazione(): void {
  // Uno studio sparito (chiuso, «Chiudi») non ha più card: il pannello che aveva aperto, o il suo riepilogo, cade.
  if (aperto && !trovaStudio(aperto.uid)) aperto = null
  const v = esportazione.vista()
  if (v.studio !== null && !trovaStudio(v.studio) && !esportazione.riservata()) esportazione.chiudiRiepilogo()
  for (const study of state.studies) {
    const card = trovaCard(study.studyInstanceUID)
    if (!card) continue
    const b = card.querySelector<HTMLButtonElement>('.study-export')
    if (b) aggiornaPulsanteEsporta(b, study)
    disegnaPannello(card, study)
  }
}

// ---- Il pannello -------------------------------------------------------------------------------------------

function bottone(id: string, testo: string, primario = false): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.id = id
  b.className = primario ? 'btn btn-primary' : 'btn'
  b.textContent = testo
  return b
}

/** Il nome di una serie nel pannello: la descrizione, o la modalità se non ce l'ha. */
const nomeSerie = (serie: SeriesInfo): string => (serie.seriesDescription !== '' ? serie.seriesDescription : serie.modality)

function nomeReferto(doc: DocumentInfo): string {
  const data = fmtDicomDate(doc.contentDate ?? doc.studyDate, false)
  return data === '' ? t('referto.chip') : t('referto.chipData', { data })
}

/** Chi ha il fuoco dentro il pannello, come chiave che sopravvive alla ricostruzione. */
function chiaveFuoco(panel: HTMLElement): string | null {
  const a = document.activeElement
  if (!(a instanceof HTMLElement) || !panel.contains(a)) return null
  if (a.id) return `#${a.id}`
  if (a instanceof HTMLInputElement && a.dataset.seriesUid) return `s:${a.dataset.seriesUid}`
  if (a instanceof HTMLInputElement && a.dataset.docKey) return `r:${a.dataset.docKey}`
  return ''
}

function ritrovaFuoco(panel: HTMLElement, chiave: string): HTMLElement | null {
  if (chiave.startsWith('#')) return panel.querySelector<HTMLElement>(`[id="${chiave.slice(1)}"]`)
  const [tipo, valore] = [chiave[0], chiave.slice(2)]
  for (const input of panel.querySelectorAll<HTMLInputElement>('input')) {
    if (tipo === 's' && input.dataset.seriesUid === valore) return input
    if (tipo === 'r' && input.dataset.docKey === valore) return input
  }
  return null
}

function disegnaPannello(card: HTMLElement, study: StudyInfo): void {
  const uid = study.studyInstanceUID
  const modo = modoDi(uid)
  const esistente = card.querySelector<HTMLElement>(':scope > .export-panel')
  if (modo === null) {
    esistente?.remove()
    return
  }
  const v = esportazione.vista()
  const riepilogo = modo === 'fine' && v.evento ? riepilogoEsito(v.evento) : null
  const possibile = esportazionePossibile(study).possibile
  const impronta = [
    modo,
    possibile && modo === 'scelta' ? 'si' : 'no',
    v.rifiuto ?? '',
    riepilogo?.tipo ?? '',
    riepilogo?.nomeCartella ?? '',
    study.series.map((s) => s.seriesInstanceUID).join(','),
    study.documenti.map(chiaveDocumento).join(',')
  ].join('|')

  if (esistente && impronte.get(esistente) === impronta) {
    aggiornaTotale(esistente, study)
    return
  }
  const fuoco = esistente ? chiaveFuoco(esistente) : null
  const panel = costruisciPannello(study, modo, possibile, riepilogo)
  impronte.set(panel, impronta)
  if (esistente) esistente.replaceWith(panel)
  else card.querySelector('.study-head')?.after(panel)
  aggiornaTotale(panel, study)
  if (fuoco !== null) {
    // Il fuoco che stava nel pannello ricostruito torna dov'era, o sul primo comando del pannello nuovo, o sul pulsante.
    const dove = (fuoco !== '' ? ritrovaFuoco(panel, fuoco) : null) ?? panel.querySelector<HTMLElement>('[data-fuoco]') ?? card.querySelector<HTMLElement>('.study-export')
    dove?.focus()
  }
}

function costruisciPannello(study: StudyInfo, modo: Modo, possibile: boolean, riepilogo: ReturnType<typeof riepilogoEsito>): HTMLElement {
  const uid = study.studyInstanceUID
  const panel = elemento('section', 'export-panel')
  panel.id = 'export-panel'
  panel.dataset.stato = modo
  panel.setAttribute('role', 'region')
  panel.setAttribute('aria-label', t('esporta.pannello.etichetta'))
  const v = esportazione.vista()

  if (modo === 'avvertenza') {
    const ok = bottone('export-avvertenza-ok', t('esporta.avvertenza.continua'), true)
    ok.dataset.fuoco = '1'
    ok.addEventListener('click', () => {
      segnaAvvertenzaVista()
      if (aperto?.uid === uid) aperto.passo = 'scelta'
      aggiornaEsportazione()
    })
    const annulla = bottone('export-chiudi', t('dialogo.annulla'))
    annulla.addEventListener('click', () => chiudiPannello(uid, true))
    const azioni = elemento('div', 'actions')
    azioni.append(annulla, ok)
    panel.append(elemento('strong', undefined, t('esporta.avvertenza.titolo')), elemento('p', undefined, t('esporta.avvertenza.testo')), azioni)
    return panel
  }

  if (modo === 'scelta') {
    panel.append(elemento('strong', undefined, t('esporta.pannello.titolo')))
    const scelta = aperto?.uid === uid ? aperto.scelta : { serie: new Set<string>(), referti: new Set<string>() }
    const riga = (classe: string, nome: string, n: number, dati: Record<string, string>, attivo: boolean, alCambio: (on: boolean) => void): HTMLElement => {
      const label = elemento('label', 'export-riga')
      const input = elemento('input', classe)
      input.type = 'checkbox'
      input.checked = attivo
      Object.assign(input.dataset, dati)
      input.addEventListener('change', () => {
        alCambio(input.checked)
        aggiornaTotale(panel, study)
      })
      label.append(input, elemento('span', 'export-nome', nome), elemento('span', 'export-n', t('esporta.pannello.nFile', { n })))
      return label
    }
    const gruppoSerie = elemento('div', 'export-gruppo')
    gruppoSerie.append(elemento('span', 'export-intestazione', t('esporta.pannello.serie')))
    for (const serie of study.series) {
      gruppoSerie.append(
        riga('export-serie', nomeSerie(serie), vociDellaSerie(serie).length, { seriesUid: serie.seriesInstanceUID }, scelta.serie.has(serie.seriesInstanceUID), (on) => {
          if (on) scelta.serie.add(serie.seriesInstanceUID)
          else scelta.serie.delete(serie.seriesInstanceUID)
        })
      )
    }
    panel.append(gruppoSerie)
    if (study.documenti.length > 0) {
      const gruppoReferti = elemento('div', 'export-gruppo')
      gruppoReferti.append(elemento('span', 'export-intestazione', t('esporta.pannello.referti')))
      for (const doc of study.documenti) {
        const chiave = chiaveDocumento(doc)
        gruppoReferti.append(
          riga('export-referto', nomeReferto(doc), 1, { docKey: chiave }, scelta.referti.has(chiave), (on) => {
            if (on) scelta.referti.add(chiave)
            else scelta.referti.delete(chiave)
          })
        )
      }
      panel.append(gruppoReferti)
    }
    const totale = elemento('p', 'export-totale')
    totale.id = 'export-totale'
    panel.append(totale)
    if (v.studio === uid && v.rifiuto !== null) {
      const rifiuto = elemento('p', 'export-rifiuto', v.rifiuto)
      rifiuto.setAttribute('role', 'alert')
      panel.append(rifiuto)
    }
    const annulla = bottone('export-chiudi', t('dialogo.annulla'))
    annulla.addEventListener('click', () => chiudiPannello(uid, true))
    const scegli = bottone('export-scegli', t('esporta.pannello.scegli'), true)
    scegli.dataset.fuoco = '1'
    scegli.disabled = !possibile
    if (!possibile) scegli.title = titoloPulsante(esportazionePossibile(study))
    scegli.addEventListener('click', () => {
      const s = aperto?.uid === uid ? aperto.scelta : null
      if (s) void exportStudy(study, s).catch(() => undefined)
    })
    const azioni = elemento('div', 'actions')
    azioni.append(annulla, scegli)
    panel.append(azioni)
    return panel
  }

  if (modo === 'in-corso') {
    const p = elemento('p', undefined, t('esporta.pannello.attesa'))
    panel.append(elemento('strong', undefined, t('esporta.pannello.titolo')), p)
    return panel
  }

  // fine: il riepilogo di come è finita
  const corpo = elemento('div', 'export-riepilogo')
  corpo.id = 'export-riepilogo'
  corpo.setAttribute('role', 'status')
  const fatto = bottone('export-fatto', t('esporta.pannello.fatto'), true)
  fatto.dataset.fuoco = '1'
  fatto.addEventListener('click', () => chiudiPannello(uid, true))
  const azioni = elemento('div', 'actions')
  if (riepilogo) {
    panel.dataset.esito = riepilogo.tipo
    if (riepilogo.attenzione) panel.dataset.attenzione = '1'
    corpo.append(elemento('strong', undefined, riepilogo.titolo))
    for (const r of riepilogo.righe) corpo.append(elemento('p', undefined, r))
    if (riepilogo.nomeCartella !== undefined) corpo.append(elemento('p', 'export-cartella', t('esporta.pannello.cartella', { nome: riepilogo.nomeCartella })))
    if (riepilogo.tipo === 'conclusa') {
      const mostra = bottone('export-mostra', t('esporta.pannello.mostra'))
      mostra.addEventListener('click', () => void esportazione.mostra())
      azioni.append(mostra)
    }
  }
  azioni.append(fatto)
  panel.append(corpo, azioni)
  return panel
}

/** Il totale dei file spuntati (con lo stesso conteggio che parte verso il main) e lo stato di «Scegli». */
function aggiornaTotale(panel: HTMLElement, study: StudyInfo): void {
  if (panel.dataset.stato !== 'scelta') return
  const totale = panel.querySelector<HTMLElement>('#export-totale')
  const scegli = panel.querySelector<HTMLButtonElement>('#export-scegli')
  const s: SelezioneEsportazione | null = aperto?.uid === study.studyInstanceUID ? aperto.scelta : null
  const n = s ? costruisciVoci(study, s).length : 0
  if (totale) totale.textContent = n === 0 ? t('esporta.pannello.nulla') : tn('esporta.pannello.selezionati', n)
  if (scegli) {
    const decisione = esportazionePossibile(study)
    scegli.disabled = n === 0 || !decisione.possibile
    if (!decisione.possibile) scegli.title = titoloPulsante(decisione)
    else scegli.removeAttribute('title')
  }
}

/** Esc chiude il pannello di scelta o l'avvertenza (non quello di un'esportazione in corso) e rende il fuoco. */
export function initEsportaPannello(): void {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !aperto || esportazione.riservata()) return
    const panel = trovaCard(aperto.uid)?.querySelector<HTMLElement>(':scope > .export-panel')
    if (!panel || !panel.contains(document.activeElement)) return
    if (panel.dataset.stato === 'fine') return
    e.preventDefault()
    chiudiPannello(aperto.uid, true)
  })
}
