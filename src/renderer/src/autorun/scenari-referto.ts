// Scenario REFERTO dell'autorun (dalla 1.3.0): i referti PDF incapsulati dallo
// scanner alla sidebar, dal protocollo `dicomfs://?documento=pdf` alla finestra propria e alla
// sua chiusura. Sui dati di prova: `testdata/` ha un PDF **elencato** nel DICOMDIR (record
// ENCAP DOC), `testdata2/` un PDF trovato dall'header e un CDA di controllo, che resta fuori
// (entra solo l'Encapsulated PDF).
// Nessuno stato proprio salvo l'elenco degli eventi della finestra, che il canale del main
// consegna a chi ascolta e non si può togliere. Nessun effetto all'importazione.
import { closeAll, loadDirectory } from '../app'
import { setStackLayout } from '../viewer/layout'
import { showSeriesInViewport } from '../viewer/display'
import { on, state } from '../viewer/state'
import type { DocumentInfo, StudyInfo } from '../types'
import type { DocumentEvent } from '../../../preload'
import { biggestSeries, esito, sleep } from './util'
import type { Contesto } from './contesto'

// I titoli scritti da `make-test-dicom.mjs`. Il CDA ha un titolo diverso, e non deve comparire.
const TITOLO_DICOMDIR = 'Referto TC cranio (dati di prova)'
const TITOLO_HEADER = 'Referto di controllo (dati di prova)'
const TITOLO_CDA = 'CDA di prova (non deve comparire)'
/**
 * Il PNG della finestra col PDF reso deve pesare almeno così tante volte quello del visualizzatore
 * vuoto, fotografato dal main sulla stessa finestra subito dopo il caricamento (a 0 ms la cattura
 * mostrava ancora il visualizzatore senza il PDF). Una soglia in byte non regge: dipende dalla scala.
 */
const RAPPORTO_PNG_RESO_VUOTO = 1.3
const NOME_PNG = '21-referto.png'

const eventi: DocumentEvent[] = []
/** I messaggi della barra di stato, per il passo «soli referti» (un ascoltatore non si toglie: uno solo). */
const messaggiDiStato: string[] = []
let inAscolto = false
function ascolta(): void {
  if (inAscolto) return
  inAscolto = true
  window.api.onDocumentEvent((e) => eventi.push(e))
  on('status', (p) => messaggiDiStato.push((p as { message: string }).message))
}

async function attendi(condizione: () => boolean, ms = 10000): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (condizione()) return true
    await sleep(100)
  }
  return condizione()
}

/** Il PNG che il main scrive dopo `did-finish-load` + 600 ms: lo si aspetta, perché la cattura è asincrona. */
async function attendiPng(ms = 8000): Promise<{ width: number; height: number; bytes: number; vuoto: number | null } | null> {
  const t0 = Date.now()
  for (;;) {
    const png = await window.api.autorunPngSize(NOME_PNG)
    if (png !== null || Date.now() - t0 > ms) return png
    await sleep(200)
  }
}

/** Quante finestre aveva l'applicazione all'ultimo referto aperto (solo in autorun: la principale e quella del referto). */
const finestreAllUltimaApertura = (): number | undefined => {
  const aperta = eventi.filter((e) => e.esito === 'aperta').at(-1)
  return aperta?.esito === 'aperta' ? aperta.finestre : undefined
}

const conta = (tipo: DocumentEvent['esito']): number => eventi.filter((e) => e.esito === tipo).length

/** `dicomfs://<chiave>/<percorso>` del file di un'immagine o di un referto, senza query. */
const urlDi = (chiave: string, filePath: string): string => `dicomfs://${chiave}/${encodeURIComponent(filePath)}`

async function leggi(url: string): Promise<{ status: number; tipo: string | null; corpo: Uint8Array }> {
  const res = await fetch(url)
  return { status: res.status, tipo: res.headers.get('content-type'), corpo: new Uint8Array(await res.arrayBuffer()) }
}

const testoDi = (b: Uint8Array, da: number, a: number): string => String.fromCharCode(...b.subarray(da, a))

/** Il referto di uno studio per titolo, se c'è. */
const referti = (): DocumentInfo[] => state.studies.flatMap((s: StudyInfo) => s.documenti)

export async function scenarioReferto(ctx: Contesto): Promise<void> {
  ascolta()

  // 1 — dallo scanner all'indice. Il referto del DICOMDIR viene dal solo record (fromHeader falso),
  // quello di `testdata2/` dall'header letto; il CDA non compare da nessuna parte.
  const tutti = referti()
  const dalDicomdir = tutti.find((d) => d.documentTitle === TITOLO_DICOMDIR)
  const dalHeader = tutti.find((d) => d.documentTitle === TITOLO_HEADER)
  const indiceOk =
    tutti.length === 2 &&
    dalDicomdir?.fromHeader === false &&
    dalHeader !== undefined &&
    dalHeader.fromHeader !== false &&
    !tutti.some((d) => d.documentTitle === TITOLO_CDA || d.sopClassUID !== '1.2.840.10008.5.1.4.1.1.104.1') &&
    state.studies.every((s) => s.documenti.length === 1)
  console.log(
    `REFERTO-INDICE: ${tutti.length} referti, uno dal DICOMDIR (${dalDicomdir ? 'senza aprire il file' : 'assente'}) e uno ` +
      `dall'header, CDA escluso (${esito(indiceOk)})`
  )

  // 2 — la sidebar: una riga `Referti` sotto la testata di ogni studio, un chip per documento.
  const chip = [...document.querySelectorAll<HTMLButtonElement>('.study-card .study-docs .doc-chip')]
  const testi = chip.map((c) => c.textContent?.trim()).sort()
  const righeVisibili = [...document.querySelectorAll<HTMLElement>('.study-card .study-docs')].filter((r) => !r.hidden).length
  const sidebarOk =
    chip.length === 2 &&
    righeVisibili === 2 &&
    testi[0] === 'Referto · 17/07/2026' &&
    testi[1] === 'Referto · 19/07/2026' &&
    chip.some((c) => c.title.includes(TITOLO_DICOMDIR)) &&
    chip.some((c) => c.title.includes(TITOLO_HEADER))
  console.log(`REFERTO-SIDEBAR: ${chip.length} chip «${testi.join('», «')}» con il titolo nel tooltip (${esito(sidebarOk)})`)

  if (!dalDicomdir || !dalHeader) {
    // Senza referti nell'indice i passi che seguono non hanno niente su cui girare: si dichiara.
    for (const passo of ['FETCH', 'FINESTRA', 'SOSTITUZIONE', 'ERRORE', 'CHIUSURA']) {
      console.log(`REFERTO-${passo}: saltato, nessun referto nell'indice (FALLITO)`)
    }
    return
  }

  // 3 — il protocollo. Il PDF esce con le sue intestazioni, lo stesso file senza query resta un DICOM,
  // un'immagine chiesta come documento è 415, un valore sconosciuto della query è 403.
  const studioDicomdir = state.studies.find((s) => s.documenti.includes(dalDicomdir)) as StudyInfo
  const immagine = studioDicomdir.series[0].instances[0]
  const chiaveImmagine = /^wadouri:dicomfs:\/\/([^/]+)\//.exec(immagine.imageId)?.[1] ?? ''
  const urlPdf = urlDi(dalDicomdir.chiave, dalDicomdir.filePath)
  const pdf = await leggi(`${urlPdf}?documento=pdf`)
  const comeDicom = await leggi(urlPdf)
  const immagineComeDocumento = await leggi(`${urlDi(chiaveImmagine, immagine.filePath)}?documento=pdf`)
  const valoreSconosciuto = await leggi(`${urlPdf}?documento=x`)
  const corpoPdf = testoDi(pdf.corpo, 0, pdf.corpo.length).trimEnd().replace(/\0+$/, '')
  const fetchOk =
    pdf.status === 200 &&
    pdf.tipo === 'application/pdf' &&
    corpoPdf.startsWith('%PDF-') &&
    corpoPdf.endsWith('%%EOF') &&
    comeDicom.status === 200 &&
    testoDi(comeDicom.corpo, 128, 132) === 'DICM' &&
    immagineComeDocumento.status === 415 &&
    valoreSconosciuto.status === 403
  console.log(
    `REFERTO-FETCH: ?documento=pdf ${pdf.status} ${pdf.tipo} da %PDF- a %%EOF; senza query ${comeDicom.status} con DICM a 128; ` +
      `immagine come documento ${immagineComeDocumento.status} (atteso 415); documento=x ${valoreSconosciuto.status} (atteso 403) (${esito(fetchOk)})`
  )

  // 4 — la finestra: si apre, carica, e il suo PNG pesa quanto un PDF reso e non un visualizzatore vuoto.
  const aperte0 = conta('aperta')
  const apertura = await window.api.openDocument(dalDicomdir.chiave, dalDicomdir.filePath)
  const caricata = await attendi(() => conta('aperta') > aperte0)
  const pngRaggiunto = await attendiPng()
  const reso = pngRaggiunto !== null && pngRaggiunto.vuoto !== null && pngRaggiunto.bytes > pngRaggiunto.vuoto * RAPPORTO_PNG_RESO_VUOTO
  const finestraOk = apertura.esito === 'aperta' && caricata && reso
  console.log(
    `REFERTO-FINESTRA: openDocument ${apertura.esito}, caricata ${caricata ? 'sì' : 'NO'}, ` +
      `PNG ${pngRaggiunto === null ? 'assente' : reso ? 'molto più grande del visualizzatore vuoto' : 'non più grande del visualizzatore vuoto'} (${esito(finestraOk)})`
  )

  // 5 — un secondo referto sostituisce il primo: nessuna chiusura in mezzo, una finestra sola.
  const chiuse1 = conta('chiusa')
  const aperte1 = conta('aperta')
  const secondo = await window.api.openDocument(dalHeader.chiave, dalHeader.filePath)
  const sostituito = await attendi(() => conta('aperta') > aperte1)
  const finestre = finestreAllUltimaApertura()
  const sostituzioneOk = secondo.esito === 'aperta' && sostituito && conta('chiusa') === chiuse1 && finestre === 2
  console.log(
    `REFERTO-SOSTITUZIONE: il secondo referto ${sostituito ? 'si apre' : 'NON si apre'} con la finestra del primo, ` +
      `finestre ${finestre} (atteso 2: la principale e quella del referto), chiusure ${conta('chiusa') - chiuse1} (atteso 0) (${esito(sostituzioneOk)})`
  )

  // 6 — un file che non è un referto: la finestra lo dice e si chiude, senza lasciare il corpo dell'errore a schermo.
  const fallite0 = conta('fallita')
  const chiuse2 = conta('chiusa')
  const falso = await window.api.openDocument(chiaveImmagine, immagine.filePath)
  const fallita = await attendi(() => conta('fallita') > fallite0 && conta('chiusa') > chiuse2)
  const ultima = eventi.filter((e) => e.esito === 'fallita').at(-1)
  const fallitaOk = falso.esito === 'aperta' && fallita && ultima?.esito === 'fallita' && ultima.codice === 415
  console.log(
    `REFERTO-ERRORE: un'immagine aperta come referto → ${ultima?.esito === 'fallita' ? ultima.codice : 'nessun errore'} ` +
      `(atteso 415), finestra ${fallita ? 'chiusa' : 'ANCORA APERTA'} (${esito(fallitaOk)})`
  )

  // 7 — «Chiudi» con la finestra aperta: la finestra sparisce e lo stesso URL risponde 403.
  const aperte2 = conta('aperta')
  await window.api.openDocument(dalDicomdir.chiave, dalDicomdir.filePath)
  await attendi(() => conta('aperta') > aperte2)
  const chiuse3 = conta('chiusa')
  await closeAll()
  const chiusa = await attendi(() => conta('chiusa') > chiuse3)
  const dopo = await leggi(`${urlPdf}?documento=pdf`).catch(() => ({ status: -1, tipo: null, corpo: new Uint8Array() }))
  const ultimaChiusa = eventi.filter((e) => e.esito === 'chiusa').at(-1)
  const chiusuraOk = chiusa && ultimaChiusa?.esito === 'chiusa' && ultimaChiusa.motivo === 'Chiudi' && dopo.status === 403
  console.log(
    `REFERTO-CHIUSURA: «Chiudi» con il referto aperto → finestra ${chiusa ? 'chiusa' : 'ANCORA APERTA'} ` +
      `(${ultimaChiusa?.esito === 'chiusa' ? ultimaChiusa.motivo : 'nessun evento'}), lo stesso URL risponde ${dopo.status} (atteso 403) (${esito(chiusuraOk)})`
  )

  // 8 — una cartella con soli referti. Dopo «Chiudi»
  // la scena è vuota: `testdata2/REFERTO_PDF/` ha un solo PDF e nessuna immagine. L'apertura è
  // riuscita (radice in `loadedDirs`, `currentDir` assegnata, uno studio senza serie con il suo
  // referto) e la barra dice «1 referto, nessuna immagine», non «Nessun file DICOM trovato».
  if (ctx.dir2) {
    await window.api.autorunAllow()
    const radiceSoli = `${ctx.dir2}/REFERTO_PDF`
    const prima = messaggiDiStato.length
    await loadDirectory(radiceSoli)
    const messaggio = messaggiDiStato.slice(prima).at(-1) ?? ''
    const studio = state.studies[0]
    const soliOk =
      state.loadedDirs.includes(radiceSoli) &&
      state.currentDir === radiceSoli &&
      state.studies.length === 1 &&
      studio.series.length === 0 &&
      studio.documenti.length === 1 &&
      messaggio.includes('1 referto, nessuna immagine') &&
      !messaggio.includes('Nessun file DICOM')
    console.log(
      `REFERTO-SOLI: cartella con un solo referto e nessuna immagine → ${state.loadedDirs.includes(radiceSoli) ? 'aperta' : 'NON aperta'}, ` +
        `barra «${messaggio.includes('1 referto, nessuna immagine') ? '1 referto, nessuna immagine' : messaggio.split(' — ')[0].replace(/ in [\d.]+ s.*$/, '')}» (${esito(soliOk)})`
    )
    await closeAll()
  }

  // La scena torna com'era: lo scenario seguente (`passoMprGrezza`) vuole le due cartelle aperte e il
  // confronto 1×2 che `scenarioMultistudio` aveva lasciato.
  await window.api.autorunAllow()
  await loadDirectory(ctx.dir)
  if (ctx.dir2) await loadDirectory(ctx.dir2)
  if (ctx.dir2 && state.studies.length >= 2) {
    setStackLayout('1x2')
    const s1 = biggestSeries(0)
    const s2 = biggestSeries(1)
    if (s1) await showSeriesInViewport('vp-1', s1)
    if (s2) await showSeriesInViewport('vp-2', s2)
  }
  await sleep(1200)
}
