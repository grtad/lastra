import type { DocumentInfo, SeriesInfo, StudyInfo } from '../types'
import { annunciaPrivato, on, posizioneSerie, setStatus, state, type StudiesUpdate } from '../viewer/state'
import { showSeriesInViewport } from '../viewer/display'
import { exitMpr } from '../viewer/mpr'
import { chiusuraStudioPossibile, closeStudy, openPath } from '../app'
import { contaMisure } from '../viewer/annotations'
import { runUi } from './async'
import { provaChiusuraStudio } from '../viewer/sessione-stato'
import { eventoDellaRichiestaCorrente, nuovaRichiestaReferto, richiestaCorrente } from './richieste-referto'
import { dueCifre, fmtDicomDate, nomeLeggibile, rigaNascita, titoloPaziente } from './format'
import { icons } from './icons'
import { elemento } from './elemento'
import { radicePerRegistro } from '../../../shared/percorso-registro'
import { t, tHtml } from '../../../shared/testi'
import { datiCoperti } from './copertura'
import { aggiornaEsportazione, initEsportaPannello, pulsanteEsporta } from './esporta-pannello'
import { esportazioneRiservata } from '../viewer/esporta'
import {
  cancelPendingThumbnails,
  ensureThumbnail,
  initThumbnails,
  pumpThumbnailQueue,
  unobserveThumbnail
} from './thumbnails'

interface StudyParts {
  patient: HTMLElement
  id: HTMLElement
  /** Data di nascita ed età alla data dello studio; nascosta se vuota */
  birth: HTMLElement
  /** Badge della modalità (della prima serie) e descrizione dello studio, nella stessa riga */
  modality: HTMLElement
  description: HTMLElement
  /** Riga dei referti PDF dello studio: un chip per documento, nascosta se vuota */
  docs: HTMLElement
  loading: HTMLElement
  /** La crocetta che chiude il solo studio: accesa o spenta da `aggiornaCrocette` */
  chiudi: HTMLButtonElement
}

interface SeriesParts {
  thumb: HTMLCanvasElement
  description: HTMLElement
  info: HTMLElement
  summary: Text
  /** Numero progressivo della serie dentro lo studio, in alto a destra */
  index: HTMLElement
  badge?: HTMLSpanElement
}

/**
 * Stato vuoto della sidebar: istruzione e riquadro di drop. Testo statico del catalogo
 * (`tHtml`, senza segnaposti), quindi `innerHTML` senza dati esterni. Mantiene la classe `empty-state` che la riconciliazione cerca
 * per toglierlo al primo studio.
 */
function emptyState(): HTMLElement {
  const empty = document.createElement('div')
  empty.className = 'empty-state sidebar-empty'
  empty.innerHTML =
    tHtml('sidebar.vuoto') + `<div class="sidebar-drop">${icons.trascinaCartella}${tHtml('sidebar.vuoto.trascina')}</div>`
  return empty
}

const studyCards = new Map<string, HTMLElement>()
const seriesElements = new Map<string, HTMLElement>()
const studyParts = new WeakMap<HTMLElement, StudyParts>()
const seriesParts = new WeakMap<HTMLElement, SeriesParts>()

/** Numero progressivo `01` della serie dentro il suo studio. */
function indiceSerie(series: SeriesInfo): string {
  const { index } = posizioneSerie(series)
  return index < 0 ? '' : dueCifre(index + 1)
}

/**
 * Riscrive il numero progressivo di tutte le serie di uno studio. Una serie che arriva (o cambia
 * ordine perché ha ricevuto il numero di serie) sposta le successive: aggiornare solo i nodi
 * toccati lascerebbe numeri doppi o saltati. Si scrive solo il testo diverso, i nodi restano.
 */
function aggiornaIndiciSerie(study: StudyInfo): void {
  study.series.forEach((series, i) => {
    const parts = seriesParts.get(seriesElements.get(series.seriesInstanceUID) as HTMLElement)
    const testo = dueCifre(i + 1)
    if (parts && parts.index.textContent !== testo) parts.index.textContent = testo
  })
}

function updateSeriesElement(item: HTMLElement, series: SeriesInfo): void {
  const parts = seriesParts.get(item)
  if (!parts) return

  ensureThumbnail(parts.thumb, series)
  parts.description.textContent = series.seriesDescription
  // I puntini dicono che la serie sta ancora crescendo: l'autorun legge solo `(\d+) img`.
  parts.summary.data = `${series.modality} · ${t('sidebar.immagini', { n: series.imageIds.length })}${series.complete ? '' : '…'}`
  parts.index.textContent = indiceSerie(series)

  // La geometria che decide l'MPR resta a portata di mouse: se il badge sembra sbagliato,
  // il tooltip dice su quali numeri è stata presa la decisione.
  if (series.mprNote) parts.info.title = series.mprNote
  else parts.info.removeAttribute('title')

  // Il badge ha tre stati, non due, perché la geometria ne ha tre. Con l'indice ricavato dal
  // DICOMDIR la sola cosa che si conosce è un header di campione: "MPR?" dichiara che quello è
  // un pronostico e non un giudizio, e il tooltip porta i numeri su cui è stato dato. La
  // classificazione deve restare verificabile a vista, senza aprire il debugger.
  const stimato = series.isVolumetric && series.geometry !== 'full'
  // Quarto stato: `coarse` (strato spesso rispetto al pixel) si ricostruisce,
  // ma a bassa risoluzione lungo la normale: il badge lo dice con il colore attenuato e il
  // tooltip con la cifra, così nessuno scambia una sagittale RM a 4 mm per un volume isotropo.
  const grezzo = series.isVolumetric && series.mprQuality === 'coarse'
  // Stesso segno per il volume fatto col solo tratto continuo: si ricostruisce, ma non è la serie intera.
  const parziale = series.isVolumetric && series.mprTratto !== undefined
  if (series.isVolumetric) {
    if (!parts.badge) {
      parts.badge = elemento('span', 'badge-mpr')
      parts.info.appendChild(parts.badge)
    }
    parts.badge.textContent = stimato ? 'MPR?' : 'MPR'
    parts.badge.classList.toggle('badge-mpr-stima', stimato)
    parts.badge.classList.toggle('badge-mpr-grezza', grezzo || parziale)
    const dettaglio = series.mprNote ? ` — ${series.mprNote}` : ''
    parts.badge.title = stimato
      ? t('sidebar.badge.stima', { dettaglio })
      : parziale
        ? t('sidebar.badge.tratto', { dettaglio })
        : grezzo
          ? t('sidebar.badge.grezza', { dettaglio })
          : t('sidebar.badge.volumetrica', { dettaglio })
  } else if (parts.badge) {
    parts.badge.remove()
    delete parts.badge
  }
}

function seriesItem(series: SeriesInfo): HTMLElement {
  const item = elemento('div', 'series-item')
  // Un `div` che fa da tasto: cliccabile e trascinabile come prima, ma raggiungibile da tastiera
  // e con lo stato attivo dichiarato. Le classi restano quelle di sempre.
  item.setAttribute('role', 'button')
  item.tabIndex = 0
  item.setAttribute('aria-pressed', 'false')
  // Questo attributo resta sullo stesso nodo per tutta la vita della serie: oltre al drag,
  // offre ai test E2E un aggancio stabile per verificarne l'identità DOM tra molti lotti.
  item.dataset.seriesUid = series.seriesInstanceUID
  item.draggable = true

  // Il riquadro è fisso (96×96), la canvas dentro prende il rapporto dell'immagine
  // (`imageAspect: true` in `pumpThumbnailQueue`) e il CSS la adatta al riquadro.
  const thumbBox = elemento('div', 'thumb-box')
  const thumb = elemento('canvas', 'thumb')
  thumb.width = 112
  thumb.height = 112
  thumbBox.appendChild(thumb)
  item.appendChild(thumbBox)

  const meta = elemento('div', 'series-meta')

  const description = elemento('div', 'series-desc')
  meta.appendChild(description)

  const info = elemento('div', 'series-info')
  const summary = document.createTextNode('')
  info.appendChild(summary)
  meta.appendChild(info)
  item.appendChild(meta)

  const index = elemento('span', 'series-index')
  item.appendChild(index)

  seriesParts.set(item, { thumb, description, info, summary, index })
  updateSeriesElement(item, series)

  item.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData('text/series-uid', series.seriesInstanceUID)
    e.dataTransfer!.effectAllowed = 'copy'
  })

  const mostra = (): void => {
    if (state.layout === 'mpr') exitMpr()
    void showSeriesInViewport(state.activeViewportId, series.seriesInstanceUID)
  }
  item.addEventListener('click', mostra)
  item.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    mostra()
  })

  // Nessun ascoltatore `dblclick`: il doppio clic su una serie è due clic, cioè la
  // serie in vista normale. L'MPR si apre solo dal pulsante della barra strumenti: su una serie
  // letta da CD un doppio clic dato per aprirla avviava la lettura dell'intero volume.

  return item
}

/** Identità di un referto dentro la sua card: il SOPInstanceUID, o la chiave e il percorso se manca. */
function chiaveReferto(doc: DocumentInfo): string {
  return doc.sopInstanceUID ?? `${doc.chiave}|${doc.filePath}`
}

function chipReferto(doc: DocumentInfo): HTMLButtonElement {
  const chip = document.createElement('button')
  chip.type = 'button'
  chip.className = 'doc-chip'
  chip.dataset.docKey = chiaveReferto(doc)
  chip.innerHTML = icons.referto
  const testo = elemento('span')
  chip.appendChild(testo)
  // Il testo è «Referto · data»; il titolo, che lo scrive il masterizzatore e può essere il cognome,
  // sta nel solo tooltip. Mai nel registro: il clic scrive nel registro soltanto ciò che
  // dice il main.
  const data = fmtDicomDate(doc.contentDate ?? doc.studyDate, false)
  testo.textContent = data === '' ? t('referto.chip') : t('referto.chipData', { data })
  chip.title = doc.documentTitle ? t('referto.chipTitolo', { titolo: doc.documentTitle }) : t('referto.chipPdf')
  chip.addEventListener('click', () => richiediReferto(doc))
  return chip
}

/**
 * Apre un referto (il clic sul chip, e l'autorun per la stessa strada). Ogni richiesta
 * ha un identificativo opaco; in barra arriva solo l'esito della richiesta corrente e non
 * invalidata, su ogni via d'uscita (esito, evento, rigetto).
 */
export function richiediReferto(doc: DocumentInfo): void {
  // Chiusura incompleta (vedi `copertura.ts`): nessun referto dai dati rimasti a schermo.
  if (datiCoperti()) return
  {
    const richiesta = nuovaRichiestaReferto()
    const corrente = (): boolean => richiestaCorrente(richiesta)
    window.api.openDocument(doc.chiave, doc.filePath, richiesta).then(
      (esito) => {
        // Il cancello dell'autorun trattiene le sole scritture in barra: un esito che non scrive
        // non passa di lì (con `aperta` la scrittura la fa l'evento della finestra).
        if (esito.esito !== 'rifiutata') return
        consegnaReferto(() => {
          if (corrente()) setStatus(t('referto.nonAperto', { motivo: esito.motivo }), 'warn')
        })
      },
      (err: unknown) => {
        if (!corrente() && !provaChiusuraStudio.senzaTokenRigetto) return
        runUi(t('azione.aperturaReferto'), () => Promise.reject(err))
      }
    )
  }
}

/**
 * Riconcilia i chip dei referti di uno studio: aggiunge quelli nuovi e toglie quelli che non ci
 * sono più, **senza ricostruire** gli altri (come le card delle serie). I referti arrivano a lotti
 * e un lotto può portarne uno solo: ricostruire a ogni lotto farebbe sfarfallare i chip e
 * perderebbe il fuoco di chi sta navigando con Tab.
 */
function aggiornaReferti(parts: StudyParts, study: StudyInfo): void {
  const attesi = study.documenti.map(chiaveReferto)
  const presenti = new Map<string, HTMLElement>()
  for (const chip of parts.docs.querySelectorAll<HTMLElement>('.doc-chip')) presenti.set(chip.dataset.docKey ?? '', chip)
  for (const [chiave, chip] of presenti) if (!attesi.includes(chiave)) chip.remove()
  let precedente: Element | null = null
  for (const doc of study.documenti) {
    const chiave = chiaveReferto(doc)
    let chip = presenti.get(chiave)
    if (!chip) chip = chipReferto(doc)
    // Ordine dei chip = ordine dell'indice; si sposta un nodo solo se non sta già dove deve stare.
    const atteso: Element | null = precedente === null ? parts.docs.firstElementChild : precedente.nextElementSibling
    if (chip !== atteso) parts.docs.insertBefore(chip, atteso)
    precedente = chip
  }
  parts.docs.hidden = study.documenti.length === 0
}

function updateStudyCard(card: HTMLElement, study: StudyInfo): void {
  const parts = studyParts.get(card)
  if (!parts) return

  // Il `^` del nome DICOM si legge come spazio, il valore grezzo resta nel tooltip (in passato
  // `patientName` arrivava già senza `^` e il tooltip non c'era quasi mai).
  parts.patient.textContent = nomeLeggibile(study.patientName)
  const titolo = titoloPaziente(study)
  if (titolo !== undefined) parts.patient.title = titolo
  else parts.patient.removeAttribute('title')
  parts.id.textContent = [t('sidebar.idPaziente', { id: study.patientId }), fmtDicomDate(study.studyDate, false)]
    .filter(Boolean)
    .join(' · ')
  // Età alla data dello studio, ricalcolata a ogni disegno: la nascita può arrivare tardi dal
  // campione di header (percorso DICOMDIR).
  parts.birth.textContent = rigaNascita(study.patientBirthDate, study.studyDate, false)
  parts.birth.hidden = parts.birth.textContent === ''
  // Il badge porta la modalità della prima serie; senza serie (studio appena nato) sparisce.
  const modalita = study.series[0]?.modality ?? ''
  parts.modality.textContent = modalita
  parts.modality.hidden = modalita === ''
  parts.description.textContent = study.studyDescription
  aggiornaReferti(parts, study)
  parts.loading.hidden = !study.series.some((series) => !series.complete)
}

// ---- La crocetta di uno studio ------------------------------------------------------------------

/**
 * Un `<button>` vero sulla testata della card, visibile al passaggio del mouse e al fuoco.
 * Spenta si dice con `aria-disabled`, non con `disabled`: resta raggiungibile con Tab e il motivo
 * resta nel tooltip, e un pulsante `disabled` che ha il fuoco lo perderebbe al cambio di stato.
 * Il gestore del clic ricontrolla da sé che la chiusura sia possibile.
 */
function crocetta(studyUID: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'study-close'
  b.innerHTML = icons.chiudiStudio
  b.setAttribute('aria-label', t('sidebar.chiudiStudio.titolo'))
  b.addEventListener('click', () => chiediChiusura(studyUID, b))
  return b
}

/** Accesa se `chiusuraStudioPossibile`: lettori fermi e studio non ambiguo. Tocca solo attributi. */
function aggiornaCrocetta(b: HTMLButtonElement, study: StudyInfo): void {
  const accesa = chiusuraStudioPossibile(study)
  const titolo = accesa
    ? t('sidebar.chiudiStudio.titolo')
    : study.ambiguo === true
      ? t('sidebar.chiudiStudio.ambiguo')
      : t('sidebar.chiudiStudio.attendi')
  if (b.title !== titolo) b.title = titolo
  if (accesa) b.removeAttribute('aria-disabled')
  else if (b.getAttribute('aria-disabled') !== 'true') b.setAttribute('aria-disabled', 'true')
  if (!accesa && conferma?.crocetta === b) chiudiConferma()
}

/**
 * Tutte le crocette, a ogni variazione di ciò che le accende: ingressi in volo, ingressi in MPR e
 * chiusure di studio (`attivita-changed`), scansioni (`scan-progress`), ricerca del disco
 * (`media-search`), studi arrivati o marcati ambigui da un altro studio (`studies-updated`). Sono
 * poche e il controllo costa qualche confronto.
 */
function aggiornaCrocette(): void {
  for (const study of state.studies) {
    const parts = studyParts.get(studyCards.get(study.studyInstanceUID) as HTMLElement)
    if (parts) aggiornaCrocetta(parts.chiudi, study)
  }
  // «Esporta» si accende e si spegne per le stesse ragioni della crocetta (più l'esportazione stessa).
  aggiornaEsportazione()
}

/** La conferma aperta: al più una, sotto la testata della sua card. */
let conferma: { box: HTMLElement; crocetta: HTMLButtonElement } | null = null

/** `ripristinaFuoco`: chi annulla da tastiera (Annulla, Esc) ritrova il fuoco sulla crocetta. */
function chiudiConferma(ripristinaFuoco = false): void {
  if (!conferma) return
  const { box, crocetta: b } = conferma
  conferma = null
  box.remove()
  b.classList.remove('open')
  if (ripristinaFuoco && b.isConnected) b.focus()
}

/**
 * Chiude lo studio dalla sua crocetta `b`. Se lo studio era l'ultimo la chiusura diventa «Chiudi»,
 * che ridisegna la sidebar vuota: il fuoco che stava sulla crocetta va su «Apri», come
 * dopo la chiusura dell'ultima card, invece di perdersi sul corpo della pagina.
 */
function eseguiChiusura(studio: StudyInfo, b: HTMLButtonElement): void {
  runUi(t('azione.chiusuraStudio'), async () => {
    const dallaCrocetta = document.activeElement === b
    const esito = await closeStudy(studio)
    const perso = document.activeElement === null || document.activeElement === document.body
    if (esito === 'diventataChiudi' && dallaCrocetta && perso) document.getElementById('btn-open')?.focus()
  })
}

/**
 * Il clic sulla crocetta. Spenta, niente. Senza misure dello studio chiude subito; con misure apre
 * la conferma, che conta le sole misure di **quello** studio con lo stesso predicato che le
 * toglie. Vale anche per l'ultimo studio, che poi diventa «Chiudi»: chi lo chiude dalla
 * sua crocetta sa che perde le sue misure. Un secondo clic sulla crocetta chiude la conferma.
 */
function chiediChiusura(studyUID: string, b: HTMLButtonElement): void {
  if (conferma?.crocetta === b) {
    chiudiConferma()
    return
  }
  chiudiConferma()
  const studio = state.studies.find((s) => s.studyInstanceUID === studyUID)
  if (!studio || !chiusuraStudioPossibile(studio)) return
  const n = contaMisure(studio)
  if (n === 0) {
    eseguiChiusura(studio, b)
    return
  }
  const box = document.createElement('div')
  box.className = 'confirm confirm-studio'
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', t('sidebar.chiudiStudio.etichetta'))
  const titolo = elemento('strong', undefined, t('sidebar.chiudiStudio.domanda'))
  // L'ultimo studio diventa «Chiudi» (stesso criterio di `closeStudy`): non ci sono altri studi
  // le cui misure restano.
  const testo = elemento('p', undefined, t(state.studies.length === 1 ? 'sidebar.chiudiStudio.testoUltimo' : 'sidebar.chiudiStudio.testo'))
  const azioni = elemento('div', 'actions')
  const annulla = document.createElement('button')
  annulla.type = 'button'
  annulla.className = 'btn'
  annulla.textContent = t('dialogo.annulla')
  annulla.addEventListener('click', () => chiudiConferma(true))
  const chiudi = document.createElement('button')
  chiudi.type = 'button'
  chiudi.className = 'btn btn-danger'
  chiudi.textContent = t('sidebar.chiudiStudio.conferma')
  chiudi.addEventListener('click', () => {
    // Il fuoco torna sulla crocetta prima della chiusura: così, tolta la card, `togliStudi` lo
    // porta sulla crocetta vicina invece di lasciarlo sul corpo della pagina.
    chiudiConferma(true)
    // Le guardie si ripetono alla conferma: le rifà `closeStudy`.
    eseguiChiusura(studio, b)
  })
  azioni.append(annulla, chiudi)
  box.append(titolo, testo, azioni)
  // Nel flusso della card, sotto la testata: un popover assoluto nella lista che scorre si
  // taglierebbe, e sotto 1280 px la sidebar è più stretta della conferma della barra.
  b.closest('.study-head')?.after(box)
  conferma = { box, crocetta: b }
  b.classList.add('open')
  annulla.focus() // un Invio distratto non deve poter chiudere
}

function studyCard(study: StudyInfo): HTMLElement {
  const card = elemento('section', 'study-card')
  card.dataset.studyUid = study.studyInstanceUID

  const head = elemento('header', 'study-head')

  // Primo elemento della testata: è il primo che riceve il fuoco con Tab e quello su cui `togliStudi`
  // porta il fuoco dopo una chiusura.
  const chiudi = crocetta(study.studyInstanceUID)
  head.appendChild(chiudi)
  // «Esporta» subito dopo, mai prima: la crocetta resta il primo elemento della testata.
  head.appendChild(pulsanteEsporta(study.studyInstanceUID))

  const patient = elemento('div', 'study-patient')
  head.appendChild(patient)

  const id = elemento('div', 'study-id')
  head.appendChild(id)

  const birth = elemento('div', 'study-birth')
  head.appendChild(birth)

  const line = elemento('div', 'study-line')
  const modality = elemento('span', 'modality')
  line.appendChild(modality)
  const description = elemento('span', 'desc')
  line.appendChild(description)
  head.appendChild(line)

  const docs = elemento('div', 'study-docs')
  docs.hidden = true
  head.appendChild(docs)

  const loading = elemento('div', 'study-loading', t('sidebar.letturaInCorso'))
  head.appendChild(loading)

  card.appendChild(head)
  studyParts.set(card, { patient, id, birth, modality, description, docs, loading, chiudi })
  updateStudyCard(card, study)
  aggiornaCrocetta(chiudi, study)
  return card
}

function currentSeriesUID(): string | null | undefined {
  return state.layout === 'mpr'
    ? state.mprSeriesUID
    : state.assignments.get(state.activeViewportId)
}

function segnaAttiva(item: HTMLElement, attiva: boolean): void {
  item.classList.toggle('active', attiva)
  item.setAttribute('aria-pressed', String(attiva))
}

function markActiveSeries(): void {
  const uid = currentSeriesUID()
  for (const [seriesUID, element] of seriesElements) segnaAttiva(element, seriesUID === uid)
}

/** Contatore STUDI (studi, non serie) e nota dei gesti, che serve solo con uno studio aperto. */
function aggiornaIntestazione(): void {
  const n = state.studies.length
  const count = document.getElementById('study-count')
  const testo = dueCifre(n)
  if (count && count.textContent !== testo) count.textContent = testo
  const nota = document.getElementById('sidebar-note')
  if (nota) nota.hidden = n === 0
}

function placeStudyCard(list: HTMLElement, study: StudyInfo): void {
  const card = studyCards.get(study.studyInstanceUID)
  if (!card) return

  const index = state.studies.findIndex((entry) => entry.studyInstanceUID === study.studyInstanceUID)
  let nextCard: HTMLElement | null = null
  for (let i = index + 1; i < state.studies.length; i++) {
    const candidate = studyCards.get(state.studies[i].studyInstanceUID)
    if (candidate) {
      nextCard = candidate
      break
    }
  }
  if (card.parentElement !== list || card.nextElementSibling !== nextCard) {
    list.insertBefore(card, nextCard)
  }
}

function placeSeriesElement(series: SeriesInfo): void {
  const item = seriesElements.get(series.seriesInstanceUID)
  const card = studyCards.get(series.studyInstanceUID)
  const { study, index } = posizioneSerie(series)
  if (!item || !card || !study) return

  let nextItem: HTMLElement | null = null
  for (let i = index + 1; i < study.series.length; i++) {
    const candidate = seriesElements.get(study.series[i].seriesInstanceUID)
    if (candidate) {
      nextItem = candidate
      break
    }
  }
  if (item.parentElement !== card || item.nextElementSibling !== nextItem) {
    card.insertBefore(item, nextItem)
  }
}

function clearRenderedStudies(list: HTMLElement): void {
  // Anche le canvas ancora fuori schermo vanno sganciate esplicitamente: altrimenti
  // l'IntersectionObserver conserva riferimenti a nodi rimossi dal DOM.
  for (const item of seriesElements.values()) {
    const parts = seriesParts.get(item)
    if (parts) unobserveThumbnail(parts.thumb)
  }
  cancelPendingThumbnails()
  chiudiConferma()
  studyCards.clear()
  seriesElements.clear()
  list.textContent = ''
}

function renderAllStudies(list: HTMLElement): void {
  clearRenderedStudies(list)
  aggiornaIntestazione()
  if (state.studies.length === 0) {
    list.appendChild(emptyState())
    // Anche a zero studi, perché un pannello o un riepilogo rimasto non riappaia con lo stesso studio.
    aggiornaEsportazione()
    return
  }

  for (const study of state.studies) {
    const card = studyCard(study)
    studyCards.set(study.studyInstanceUID, card)
    list.appendChild(card)
    for (const series of study.series) {
      const item = seriesItem(series)
      seriesElements.set(series.seriesInstanceUID, item)
      card.appendChild(item)
    }
  }
  markActiveSeries()
  aggiornaEsportazione()
}

/**
 * Toglie le card degli studi chiusi singolarmente, senza toccare le altre (stessi nodi,
 * miniature già disegnate). Se il fuoco era nella card tolta passa alla card successiva, o alla
 * precedente, o ad «Apri».
 */
function togliStudi(list: HTMLElement, studi: readonly StudyInfo[]): void {
  for (const study of studi) {
    const card = studyCards.get(study.studyInstanceUID)
    if (!card) continue
    if (conferma && card.contains(conferma.crocetta)) chiudiConferma()
    const aveva = card.contains(document.activeElement)
    const vicina = (card.nextElementSibling ?? card.previousElementSibling) as HTMLElement | null
    for (const series of study.series) {
      const item = seriesElements.get(series.seriesInstanceUID)
      const parts = item ? seriesParts.get(item) : undefined
      if (parts) unobserveThumbnail(parts.thumb)
      seriesElements.delete(series.seriesInstanceUID)
    }
    studyCards.delete(study.studyInstanceUID)
    card.remove()
    if (aveva) {
      // La crocetta della card vicina, non il primo pulsante che capita: un chip del referto
      // verrebbe prima delle serie ma dopo la crocetta.
      const bersaglio = vicina?.querySelector<HTMLElement>('.study-close') ?? document.getElementById('btn-open')
      bersaglio?.focus()
    }
  }
  if (state.studies.length === 0 && !list.querySelector('.empty-state')) list.appendChild(emptyState())
}

function reconcileStudies(list: HTMLElement, update: StudiesUpdate): void {
  if (update.removedStudies && update.removedStudies.length > 0) {
    togliStudi(list, update.removedStudies)
    aggiornaIntestazione()
    markActiveSeries()
    // Arriva durante la chiusura (blocco 2 di `closeStudy`), che a quel punto è in corso: le crocette rimaste
    // si spengono fino al suo esito, che le riaccende con `attivita-changed`.
    aggiornaCrocette()
    return
  }
  list.querySelector('.empty-state')?.remove()

  for (const study of update.newStudies) {
    if (studyCards.has(study.studyInstanceUID)) continue
    const card = studyCard(study)
    studyCards.set(study.studyInstanceUID, card)
    placeStudyCard(list, study)
  }

  for (const series of update.newSeries) {
    if (seriesElements.has(series.seriesInstanceUID)) continue
    const item = seriesItem(series)
    seriesElements.set(series.seriesInstanceUID, item)
    placeSeriesElement(series)
    segnaAttiva(item, series.seriesInstanceUID === currentSeriesUID())
  }

  const changedSeries = new Set([...update.touchedSeries, ...update.completedSeries])
  // Gli studi completati da un lotto di soli referti: nessuna serie toccata, ma la testata cambia
  // (nascita ed età comprese) e la data può averne cambiato la posizione.
  const changedStudies = new Set<StudyInfo>([...update.newStudies, ...(update.touchedStudies ?? [])])
  for (const series of changedSeries) {
    const item = seriesElements.get(series.seriesInstanceUID)
    if (item) updateSeriesElement(item, series)
    const study = state.studies.find(
      (entry) => entry.studyInstanceUID === series.studyInstanceUID
    )
    if (study) changedStudies.add(study)
  }

  // Il numero di serie può arrivare tardi e cambiare l'ordine deciso dall'indice: spostiamo
  // soltanto i nodi toccati, mantenendo intatta la loro identità e quella di tutti gli altri.
  for (const series of update.newSeries) placeSeriesElement(series)
  for (const series of update.touchedSeries) placeSeriesElement(series)

  for (const study of changedStudies) {
    const card = studyCards.get(study.studyInstanceUID)
    if (card) updateStudyCard(card, study)
    placeStudyCard(list, study)
    aggiornaIndiciSerie(study)
  }
  // I referti di uno studio già noto arrivano senza toccare le sue serie, e `StudiesUpdate` (di
  // `viewer/state.ts`) non dice quali studi li hanno ricevuti: si
  // riconciliano tutti, che sono pochi e costano un confronto di chiavi.
  for (const study of state.studies) {
    if (changedStudies.has(study)) continue
    const parts = studyParts.get(studyCards.get(study.studyInstanceUID) as HTMLElement)
    if (parts) aggiornaReferti(parts, study)
  }
  aggiornaIntestazione()
  aggiornaCrocette()
}

/**
 * Solo per l'autorun (passi `-REFERTO-ESITO` e `-ULTIMO`): trattiene la consegna
 * alla barra di un esito del referto. Acceso, chi arriva aspetta; spento (`attivo = false`), chi
 * arriva passa e chi aspetta resta fermo fino a `rilasciaConsegnaReferto`. Spento di serie: nel
 * prodotto la consegna è immediata.
 */
export const cancelloConsegnaReferto = { attivo: false, attese: [] as Array<() => void> }
export function rilasciaConsegnaReferto(): number {
  const attese = cancelloConsegnaReferto.attese.splice(0)
  cancelloConsegnaReferto.attivo = false
  for (const f of attese) f()
  return attese.length
}
function consegnaReferto(f: () => void): void {
  if (cancelloConsegnaReferto.attivo) cancelloConsegnaReferto.attese.push(f)
  else f()
}

export function initSidebar(): void {
  const list = document.getElementById('study-list') as HTMLElement

  list.replaceChildren(emptyState())

  initThumbnails(list)
  on('studies-changed', () => renderAllStudies(list))
  on('studies-updated', (payload) => reconcileStudies(list, payload as StudiesUpdate))
  on('scan-progress', pumpThumbnailQueue)
  for (const evento of ['attivita-changed', 'scan-progress', 'media-search', 'esportazione-changed'] as const) on(evento, aggiornaCrocette)
  initEsportaPannello()
  // La conferma della crocetta: Esc la chiude e rende il fuoco, un clic fuori la chiude (in
  // cattura, come la conferma della barra: i riquadri fermano i loro eventi del puntatore).
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && conferma) chiudiConferma(true)
  })
  document.addEventListener(
    'pointerdown',
    (e) => {
      const bersaglio = e.target as Node
      if (conferma && !conferma.box.contains(bersaglio) && !conferma.crocetta.contains(bersaglio)) chiudiConferma()
    },
    true
  )
  on('assignment-changed', markActiveSeries)
  on('active-viewport-changed', markActiveSeries)
  on('layout-changed', markActiveSeries)
  // Che cosa racconta la finestra del referto: mai titolo né percorso, solo un codice.
  // Dal cancello dell'autorun passano solo gli eventi che scrivono in barra (`chiusa` non scrive).
  window.api.onDocumentEvent((e) => {
    if (e.esito !== 'aperta' && e.esito !== 'fallita') return
    consegnaReferto(() => {
      // Solo l'esito della richiesta corrente: il main riporta l'identificativo in ogni evento.
      if (!eventoDellaRichiestaCorrente(e.richiesta)) return
      if (e.esito === 'aperta') setStatus(t('referto.aperto'))
      else setStatus(t('referto.nonAperto', { motivo: t('referto.motivo.errore', { codice: e.codice }) }), 'warn')
    })
  })
}

/** Attivata a fine boot, quando motore e ascoltatori della scansione sono pronti. */
export function initDropZone(): void {
  const sidebar = document.getElementById('sidebar') as HTMLElement
  // Il riquadro «Rilascia per aprire» è un `::after` del CSS: il testo glielo dà l'attributo.
  sidebar.dataset.testoRilascio = t('sidebar.rilascia')
  const isFiles = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') === true
  const acceptFiles = (e: DragEvent): void => {
    if (!isFiles(e)) return
    e.preventDefault()
    // A esportazione riservata la sidebar non accetta: niente riquadro «Rilascia», cursore di
    // divieto e il motivo in barra (la zona non ha un tooltip). L'annuncio non passa dal registro.
    if (esportazioneRiservata()) {
      e.dataTransfer!.dropEffect = 'none'
      sidebar.classList.remove('drop-files')
      if (e.type === 'dragenter') annunciaPrivato(t('errore.esportazioneInCorso'), 'info')
      return
    }
    e.dataTransfer!.dropEffect = 'copy'
    sidebar.classList.add('drop-files')
  }
  sidebar.addEventListener('dragenter', acceptFiles)
  sidebar.addEventListener('dragover', acceptFiles)
  sidebar.addEventListener('dragleave', (e) => {
    if (!sidebar.contains(e.relatedTarget as Node | null)) sidebar.classList.remove('drop-files')
  })
  sidebar.addEventListener('drop', (e) => {
    e.preventDefault()
    sidebar.classList.remove('drop-files')
    const files = e.dataTransfer?.files
    if (!files || files.length === 0) return
    // Un rilascio arrivato lo stesso (il divieto di `dragover` non è garantito): niente apertura e niente
    // riga «trascinata …» nel registro, che porterebbe il percorso.
    if (esportazioneRiservata()) {
      annunciaPrivato(t('errore.esportazioneInCorso'), 'info')
      return
    }
    if (files.length > 1) {
      setStatus(t('stato.unaCartellaAllaVolta'), 'warn')
      return
    }
    const p = window.api.pathForDroppedFile(files[0])
    if (p === '') {
      setStatus(t('errore.trascinatoNonValido'), 'warn')
      return
    }
    void window.api.diagMark('trascinata ' + radicePerRegistro(p))
    runUi(t('azione.aperturaCartella'), () => openPath(p))
  })

  // Solo Files e solo fuori dalla sidebar; in bubbling non sovrascrivere il suo copy.
  const rejectOutside = (e: DragEvent): void => {
    if (!isFiles(e) || sidebar.contains(e.target as Node | null)) return
    e.preventDefault()
    e.dataTransfer!.dropEffect = 'none'
  }
  window.addEventListener('dragover', rejectOutside)
  window.addEventListener('drop', rejectOutside)
}
