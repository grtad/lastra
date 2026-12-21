// Dati di prova dell'autorun dell'esportazione, in `testdata-esporta/`.
// Modulo **puro**, come `chiusura-dati.mjs` (che lo lancia da `make-test-chiusura.mjs`, quindi a ogni
// giro di `autorun-doppio.sh`): costruisce in memoria i file e li descrive, senza toccare il disco.
// `testdata/`, `testdata2/` e `testdata-coppia/` restano com'erano: un multiframe aggiunto lì
// cambierebbe sidebar, conteggi e screenshot dei passi vecchi.
//
// Ogni sottocartella è una **radice** a sé, aperta da un solo passo (o da pochi): uno studio con il suo
// paziente, UID fissi sotto una radice propria (nessun orologio, nessun numero casuale: due esecuzioni
// danno file identici). I passi che alterano la sorgente lavorano su una **copia** (`autorun:esporta copia`).
//
//   studio/               DICOMDIR; tre serie (6 e 4 slice, un multiframe da 3 frame) e un referto PDF
//   scansione/            senza DICOMDIR (la scansione legge gli header): un solo studio, 4 slice
//   senza-preambolo/      dataset grezzi, senza preambolo né meta-gruppo, 3 slice (Explicit VR LE)
//   non-rappresentabile/  DICOMDIR; 3 slice, un file senza SOP Instance UID e un Deflated
//   solo-referti/         senza DICOMDIR; due referti PDF e nessuna immagine
//   id-*/                 le identità di `ESPORTA-IDENTITA`, una radice per caso
//   spare/                un'immagine con un altro SOP dello studio di `scansione/` (per `ESPORTA-SOP-CAMBIATO`)
import zlib from 'node:zlib'
import { buildDicomdir } from './dicomdir-writer.mjs'
import { CT_SOP, EXPLICIT_LE, PDF_SOP, buildPdf, el, encodeElement, pixelSlice } from './chiusura-dati.mjs'

export const UID_ESPORTA = '1.2.826.0.1.3680043.9999.9'
const u = (...parti) => `${UID_ESPORTA}.${parti.join('.')}`
const posix = (...parti) => parti.join('/')

const DEFLATED = '1.2.840.10008.1.2.1.99'
const SC_MULTIFRAME_WORD = '1.2.840.10008.5.1.4.1.1.7.3'
const LATO = 32

/** Un file DICOM: Part 10 (con meta-gruppo), Deflated, oppure il dataset grezzo senza preambolo. */
function file({ classe, sop, ts = EXPLICIT_LE, elementi, grezzo = false, deflata = false }) {
  const corpo = Buffer.concat([...elementi].sort((a, b) => a.group - b.group || a.element - b.element).map(encodeElement))
  if (grezzo) return corpo
  const meta = [
    el(0x0002, 0x0001, 'OB', Buffer.from([0x00, 0x01])),
    el(0x0002, 0x0002, 'UI', classe),
    ...(sop === undefined ? [] : [el(0x0002, 0x0003, 'UI', sop)]),
    el(0x0002, 0x0010, 'UI', ts),
    el(0x0002, 0x0012, 'UI', u(0, 1))
  ].map(encodeElement)
  const lunghezzaMeta = meta.reduce((a, b) => a + b.length, 0)
  const preambolo = Buffer.alloc(132)
  preambolo.write('DICM', 128, 'latin1')
  return Buffer.concat([preambolo, encodeElement(el(0x0002, 0x0000, 'UL', lunghezzaMeta)), ...meta, deflata ? zlib.deflateRawSync(corpo) : corpo])
}

/** Un valore con i suoi byte (un carattere per byte): per i PatientID non ASCII scritti a mano. */
const inUtf8 = (testo) => Buffer.from(testo, 'utf8').toString('latin1')

/** Tag dello studio e del paziente; `nome` e `id` vuoti = Type 2 vuoto (studio senza anagrafica). */
function elStudio(s) {
  return [
    el(0x0008, 0x0020, 'DA', s.data ?? '20261101'),
    el(0x0008, 0x0030, 'TM', s.ora ?? '093000'),
    el(0x0008, 0x0050, 'SH', s.accession ?? 'ACC-E'),
    el(0x0008, 0x1030, 'LO', s.descrizione ?? 'Studio di esportazione'),
    ...(s.charset === undefined ? [] : [el(0x0008, 0x0005, 'CS', s.charset)]),
    el(0x0010, 0x0010, 'PN', s.nome ?? ''),
    el(0x0010, 0x0020, 'LO', s.id ?? ''),
    el(0x0010, 0x0030, 'DA', '19700101'),
    el(0x0010, 0x0040, 'CS', 'O'),
    el(0x0020, 0x000d, 'UI', s.studyUID),
    el(0x0020, 0x0010, 'SH', '1')
  ]
}

/** Un'immagine CT 32×32; `grezzo` toglie preambolo e meta-gruppo, `senzaSop` anche il SOP, `deflata` la comprime. */
function ct({ studio, sop, senzaSop, serie, forUID, indice, base, grezzo, deflata, z = indice * 1.0 }) {
  const elementi = [
    ...elStudio(studio),
    el(0x0008, 0x0016, 'UI', CT_SOP),
    ...(senzaSop ? [] : [el(0x0008, 0x0018, 'UI', sop)]),
    el(0x0008, 0x0060, 'CS', 'CT'),
    el(0x0008, 0x103e, 'LO', serie.desc),
    el(0x0018, 0x0050, 'DS', '1.0'),
    el(0x0020, 0x000e, 'UI', serie.uid),
    el(0x0020, 0x0011, 'IS', String(serie.numero)),
    el(0x0020, 0x0013, 'IS', String(indice + 1)),
    el(0x0020, 0x0032, 'DS', `-16.0\\-16.0\\${z.toFixed(1)}`),
    el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
    el(0x0020, 0x0052, 'UI', forUID),
    el(0x0028, 0x0002, 'US', 1),
    el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    el(0x0028, 0x0010, 'US', LATO),
    el(0x0028, 0x0011, 'US', LATO),
    el(0x0028, 0x0030, 'DS', '1.0\\1.0'),
    el(0x0028, 0x0100, 'US', 16),
    el(0x0028, 0x0101, 'US', 16),
    el(0x0028, 0x0102, 'US', 15),
    el(0x0028, 0x0103, 'US', 1),
    el(0x0028, 0x1050, 'DS', '1000'),
    el(0x0028, 0x1051, 'DS', '2000'),
    el(0x0028, 0x1052, 'DS', '0'),
    el(0x0028, 0x1053, 'DS', '1'),
    el(0x7fe0, 0x0010, 'OW', pixelSlice(base, indice, LATO))
  ]
  return file({ classe: CT_SOP, sop: senzaSop ? undefined : sop, elementi, grezzo, deflata, ts: deflata ? DEFLATED : EXPLICIT_LE })
}

/** Un multiframe (Secondary Capture a parole): un file solo, `frame` fotogrammi. */
function multiframe({ studio, sop, serie, forUID, frame, base }) {
  const pixel = Buffer.concat(Array.from({ length: frame }, (_, i) => Buffer.from(pixelSlice(base, i, LATO))))
  return file({
    classe: SC_MULTIFRAME_WORD,
    sop,
    elementi: [
      ...elStudio(studio),
      el(0x0008, 0x0016, 'UI', SC_MULTIFRAME_WORD),
      el(0x0008, 0x0018, 'UI', sop),
      el(0x0008, 0x0060, 'CS', 'OT'),
      el(0x0008, 0x103e, 'LO', serie.desc),
      el(0x0020, 0x000e, 'UI', serie.uid),
      el(0x0020, 0x0011, 'IS', String(serie.numero)),
      el(0x0020, 0x0013, 'IS', '1'),
      el(0x0020, 0x0052, 'UI', forUID),
      el(0x0028, 0x0002, 'US', 1),
      el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      el(0x0028, 0x0008, 'IS', String(frame)),
      el(0x0028, 0x0010, 'US', LATO),
      el(0x0028, 0x0011, 'US', LATO),
      el(0x0028, 0x0100, 'US', 16),
      el(0x0028, 0x0101, 'US', 16),
      el(0x0028, 0x0102, 'US', 15),
      el(0x0028, 0x0103, 'US', 1),
      el(0x7fe0, 0x0010, 'OW', pixel)
    ]
  })
}

/** Un referto PDF incapsulato; `senzaSop` lo toglie dal file (il record del DICOMDIR non lo ha comunque). */
function referto({ studio, sop, serie, titolo, contentDate, righe }) {
  return file({
    classe: PDF_SOP,
    sop,
    elementi: [
      ...elStudio(studio),
      el(0x0008, 0x0016, 'UI', PDF_SOP),
      el(0x0008, 0x0018, 'UI', sop),
      el(0x0008, 0x0023, 'DA', contentDate),
      el(0x0008, 0x0033, 'TM', '130000'),
      el(0x0008, 0x0060, 'CS', 'DOC'),
      el(0x0020, 0x000e, 'UI', serie.uid),
      el(0x0020, 0x0011, 'IS', String(serie.numero)),
      el(0x0020, 0x0013, 'IS', '1'),
      el(0x0042, 0x0010, 'ST', titolo),
      el(0x0042, 0x0011, 'OB', buildPdf(righe)),
      el(0x0042, 0x0012, 'LO', 'application/pdf')
    ]
  })
}

/** Il File ID di un record è relativo alla cartella del DICOMDIR (la radice di prova): senza il primo componente di `rel`. */
const daRadice = (rel) => rel.split('/').slice(1)

/** Il record di un'immagine nel DICOMDIR. */
const recImg = (rel, sop, n, ts = EXPLICIT_LE, classe = CT_SOP) => ({
  path: daRadice(rel),
  sopClassUID: classe,
  ...(sop === undefined ? {} : { sopInstanceUID: sop }),
  transferSyntaxUID: ts,
  instanceNumber: n
})
/** Il record di un referto nel DICOMDIR (ENCAP DOC); `sop` assente = record senza SOP. */
const recDoc = (rel, sop, titolo, contentDate) => ({
  path: daRadice(rel),
  recordType: 'ENCAP DOC',
  sopClassUID: PDF_SOP,
  ...(sop === undefined ? {} : { sopInstanceUID: sop }),
  transferSyntaxUID: EXPLICIT_LE,
  documentTitle: titolo,
  mimeType: 'application/pdf',
  contentDate
})

const studioDicomdir = (s, serie) => ({ uid: s.studyUID, date: s.data ?? '20261101', time: s.ora ?? '093000', accession: s.accession ?? 'ACC-E', description: s.descrizione ?? 'Studio di esportazione', id: '1', series: serie })
const serieDicomdir = (s, files, modalita) => ({ uid: s.uid, number: s.numero, modality: modalita, files })
const paziente = (s, studi, opz = {}) => ({ name: opz.nome ?? s.nome, id: opz.id ?? s.id, birthDate: '19700101', sex: 'O', studies: studi })

/**
 * @returns {{ files: Map<string, Buffer>, voci: Array<Record<string, unknown>>, uid: Record<string, string> }}
 *   `files`: percorso relativo (con `/`) sotto `testdata-esporta/` → contenuto.
 */
export function generaEsporta() {
  const files = new Map()
  const voci = []
  const aggiungi = (rel, buf, info = {}) => {
    files.set(rel, buf)
    voci.push({ rel, ...info })
  }

  // --- studio/: lo studio intero (ESPORTA-STUDIO e quasi tutti gli altri passi) ----------------------------
  {
    const S = { nome: 'ESPORTA^PROVA', id: 'ESP-001', studyUID: u(1), descrizione: 'Studio di esportazione' }
    const FOR = u(1, 9)
    const sA = { uid: u(1, 1), numero: 1, desc: 'CT A' }
    const sB = { uid: u(1, 2), numero: 2, desc: 'CT B' }
    const sM = { uid: u(1, 3), numero: 3, desc: 'Multiframe' }
    const sD = { uid: u(1, 4), numero: 90, desc: 'Referto' }
    const fA = []
    for (let i = 0; i < 6; i++) {
      const sop = u(1, 1, i + 1)
      const rel = posix('studio', 'SERIE_A', `IMG_${String(i + 1).padStart(3, '0')}.dcm`)
      aggiungi(rel, ct({ studio: S, sop, serie: sA, forUID: FOR, indice: i, base: 100 }), { ruolo: 'CT A', studio: 'studio', sop })
      fA.push(recImg(rel, sop, i + 1))
    }
    const fB = []
    for (let i = 0; i < 4; i++) {
      const sop = u(1, 2, i + 1)
      const rel = posix('studio', 'SERIE_B', `IMG_${String(i + 1).padStart(3, '0')}.dcm`)
      aggiungi(rel, ct({ studio: S, sop, serie: sB, forUID: FOR, indice: i, base: 400 }), { ruolo: 'CT B', studio: 'studio', sop })
      fB.push(recImg(rel, sop, i + 1))
    }
    const sopM = u(1, 3, 1)
    const relM = posix('studio', 'MULTIFRAME', 'MF_001.dcm')
    aggiungi(relM, multiframe({ studio: S, sop: sopM, serie: sM, forUID: FOR, frame: 3, base: 700 }), { ruolo: 'multiframe (3 frame)', studio: 'studio', sop: sopM })
    const fM = [recImg(relM, sopM, 1, EXPLICIT_LE, SC_MULTIFRAME_WORD)]
    const sopD = u(1, 4, 1)
    const relD = posix('studio', 'REFERTO', 'REFERTO_001.dcm')
    aggiungi(relD, referto({ studio: S, sop: sopD, serie: sD, titolo: 'Referto dello studio di esportazione', contentDate: '20261102', righe: ['REFERTO DI ESPORTAZIONE', 'Studio di esportazione', 'Dati sintetici: nessun paziente reale.'] }), { ruolo: 'referto PDF', studio: 'studio', sop: sopD })
    const fD = [recDoc(relD, sopD, 'Referto dello studio di esportazione', '20261102')]
    files.set(
      'studio/DICOMDIR',
      buildDicomdir({
        fileSetId: 'ESPORTA',
        patients: [paziente(S, [studioDicomdir(S, [serieDicomdir(sA, fA, 'CT'), serieDicomdir(sB, fB, 'CT'), serieDicomdir(sM, fM, 'OT'), serieDicomdir(sD, fD, 'DOC')])])]
      })
    )
  }

  // --- scansione/: senza DICOMDIR, per le prove che alterano il file (SOP atteso dall'header) ---------------
  const SCAN = { nome: 'ESPORTA^SCANSIONE', id: 'ESP-002', studyUID: u(2), descrizione: 'Studio da scansione' }
  const serieScan = { uid: u(2, 1), numero: 1, desc: 'CT scansione' }
  for (let i = 0; i < 4; i++) {
    const sop = u(2, 1, i + 1)
    aggiungi(posix('scansione', `IMG_${String(i + 1).padStart(3, '0')}.dcm`), ct({ studio: SCAN, sop, serie: serieScan, forUID: u(2, 9), indice: i, base: 200 }), { ruolo: 'scansione', sop })
  }
  // L'immagine di ricambio: stesso studio e stesso paziente, un altro SOP (fuori da `scansione/`).
  aggiungi(posix('spare', 'IMG_ALTRO_SOP.dcm'), ct({ studio: SCAN, sop: u(2, 1, 77), serie: serieScan, forUID: u(2, 9), indice: 1, base: 200 }), { ruolo: 'ricambio con un altro SOP', sop: u(2, 1, 77) })

  // --- senza-preambolo/: dataset grezzi ------------------------------------------------------------------------
  {
    const S = { nome: 'ESPORTA^NUDO', id: 'ESP-003', studyUID: u(3), descrizione: 'Studio senza preambolo' }
    const serie = { uid: u(3, 1), numero: 1, desc: 'CT senza preambolo' }
    for (let i = 0; i < 3; i++) {
      const sop = u(3, 1, i + 1)
      aggiungi(posix('senza-preambolo', `NUDO_${String(i + 1).padStart(3, '0')}.dcm`), ct({ studio: S, sop, serie, forUID: u(3, 9), indice: i, base: 300, grezzo: true }), { ruolo: 'senza preambolo', sop })
    }
  }

  // --- non-rappresentabile/: un file senza SOP e un Deflated (questo deve uscire) ------------------------------
  {
    const S = { nome: 'ESPORTA^MISTO', id: 'ESP-004', studyUID: u(4), descrizione: 'Studio con file particolari' }
    const serie = { uid: u(4, 1), numero: 1, desc: 'CT mista' }
    const f = []
    for (let i = 0; i < 3; i++) {
      const sop = u(4, 1, i + 1)
      const rel = posix('non-rappresentabile', `IMG_${String(i + 1).padStart(3, '0')}.dcm`)
      aggiungi(rel, ct({ studio: S, sop, serie, forUID: u(4, 9), indice: i, base: 100 }), { ruolo: 'normale', sop })
      f.push(recImg(rel, sop, i + 1))
    }
    const relSenza = posix('non-rappresentabile', 'IMG_SENZA_SOP.dcm')
    aggiungi(relSenza, ct({ studio: S, senzaSop: true, serie, forUID: u(4, 9), indice: 3, base: 100 }), { ruolo: 'senza SOP Instance UID' })
    f.push(recImg(relSenza, undefined, 4))
    const sopDef = u(4, 1, 5)
    const relDef = posix('non-rappresentabile', 'IMG_DEFLATED.dcm')
    aggiungi(relDef, ct({ studio: S, sop: sopDef, serie, forUID: u(4, 9), indice: 4, base: 100, deflata: true }), { ruolo: 'Deflated (esce)', sop: sopDef })
    f.push(recImg(relDef, sopDef, 5, DEFLATED))
    files.set('non-rappresentabile/DICOMDIR', buildDicomdir({ fileSetId: 'MISTO', patients: [paziente(S, [studioDicomdir(S, [serieDicomdir(serie, f, 'CT')])])] }))
  }

  // --- solo-referti/: due referti, nessuna immagine ----------------------------------------------------------------
  {
    const S = { nome: 'ESPORTA^REFERTI', id: 'ESP-005', studyUID: u(5), descrizione: 'Studio di soli referti' }
    for (let i = 0; i < 2; i++) {
      const sop = u(5, 4, i + 1)
      const serie = { uid: u(5, 4, 100 + i), numero: 90 + i, desc: 'Referto' }
      aggiungi(posix('solo-referti', `REFERTO_${i + 1}.dcm`), referto({ studio: S, sop, serie, titolo: `Referto ${i + 1} (dati di prova)`, contentDate: `2026110${i + 3}`, righe: [`REFERTO ${i + 1}`, 'Studio di soli referti', 'Dati sintetici.'] }), { ruolo: 'referto', sop })
    }
  }

  // --- id-*: le identità di ESPORTA-IDENTITA -------------------------------------------------------------------
  // Una radice per caso, ognuna con tre immagini e uno studio proprio; il riferimento è la prima, per SOP.
  const FANT = (n, id, nome, extra = {}) => ({ nome, id, studyUID: u(n), descrizione: `Identità ${n}`, ...extra })
  const tre = (cartella, S, ident, opz = {}) => {
    // `ident[i]` = { id, nome, charset? } dell'header della i-esima immagine; serie 1 per le prime due, serie 2 per le altre.
    // `opz.extra`: immagini in più nella serie 2 (con l'identità di `ident[2]`): oltre le dodici la serie non si legge più per
    // intero ma a campione (una sola immagine), e le altre restano con ciò che dice il DICOMDIR (fonte `dicomdir`).
    // `opz.ultimo`: l'identità dell'ultima immagine, solo con `extra`.
    const serie = [{ uid: u(S.n, 1), numero: 1, desc: 'Serie 1' }, { uid: u(S.n, 2), numero: 2, desc: 'Serie 2' }]
    const rec = [[], []]
    const totale = 3 + (opz.extra ?? 0)
    for (let i = 0; i < totale; i++) {
      const sop = u(S.n, 1, i + 1)
      const rel = posix(cartella, `IMG_${String(i + 1).padStart(2, '0')}.dcm`)
      const s = i < 2 ? 0 : 1
      const id = i === totale - 1 && opz.ultimo ? opz.ultimo : ident[Math.min(i, 2)]
      const studio = { ...S.base, ...(opz.studioDi?.[i] ?? {}), ...(i === totale - 1 && opz.ultimo?.studyUID ? { studyUID: opz.ultimo.studyUID } : {}), id: id.id, nome: id.nome, charset: id.charset }
      aggiungi(rel, ct({ studio, sop, serie: serie[s], forUID: u(S.n, 9), indice: i, base: 100 }), { ruolo: `identità ${cartella} #${i + 1}`, sop })
      rec[s].push(recImg(rel, sop, i + 1))
    }
    return { serie, rec }
  }

  // (a) un file censito sotto X con volume e SOP giusti ma header di Y: il DICOMDIR lo dà a X, l'header è di un altro studio e
  // paziente. È l'ultimo di una serie da tredici (le serie fino a dodici si leggono per intero e il censito sarebbe l'header).
  {
    const S = { n: 11, base: FANT(11, 'TEST-8', 'FANTOCCIO^A') }
    const { serie, rec } = tre('id-studio-altro', S, [{ id: 'TEST-8', nome: 'FANTOCCIO^A' }, { id: 'TEST-8', nome: 'FANTOCCIO^A' }, { id: 'TEST-8', nome: 'FANTOCCIO^A' }], { extra: 12, ultimo: { id: 'TEST-Y', nome: 'FANTOCCIO^Y', studyUID: u(11, 99) } })
    files.set('id-studio-altro/DICOMDIR', buildDicomdir({ fileSetId: 'IDA', patients: [paziente(S.base, [studioDicomdir(S.base, [serieDicomdir(serie[0], rec[0], 'CT'), serieDicomdir(serie[1], rec[1], 'CT')])])] }))
  }
  // (b) riferimento senza PatientID (ha il nome), poi due PatientID diversi: il primo presente vincola il seguente.
  {
    const S = { n: 12, base: FANT(12, '', 'FANTOCCIO^B') }
    tre('id-primo-paziente', S, [{ id: '', nome: 'FANTOCCIO^B' }, { id: 'TEST-8', nome: 'FANTOCCIO^B' }, { id: 'TEST-9', nome: 'FANTOCCIO^B' }])
  }
  // (c) stesso StudyInstanceUID: un file TEST-8 FANTOCCIO^A e uno senza PatientID FANTOCCIO^B.
  {
    const S = { n: 13, base: FANT(13, 'TEST-8', 'FANTOCCIO^A') }
    tre('id-nomi-diversi', S, [{ id: 'TEST-8', nome: 'FANTOCCIO^A' }, { id: '', nome: 'FANTOCCIO^B' }, { id: 'TEST-8', nome: 'FANTOCCIO^A' }])
  }
  // (d) PatientID letto diverso dal censito, a SOP e studio invariati: l'header è TEST-9 per tutti, ma il DICOMDIR elenca la
  // serie 2 (tredici immagini, quindi a campione) sotto un paziente TEST-8 dello stesso studio: salvo il campione (che l'header
  // sostituisce), le altre dodici immagini restano censite TEST-8 dal solo DICOMDIR.
  {
    const S = { n: 14, base: FANT(14, 'TEST-9', 'FANTOCCIO^D') }
    const { serie, rec } = tre('id-censito', S, [{ id: 'TEST-9', nome: 'FANTOCCIO^D' }, { id: 'TEST-9', nome: 'FANTOCCIO^D' }, { id: 'TEST-9', nome: 'FANTOCCIO^D' }], { extra: 12 })
    files.set(
      'id-censito/DICOMDIR',
      buildDicomdir({
        fileSetId: 'IDD',
        patients: [
          paziente(S.base, [studioDicomdir(S.base, [serieDicomdir(serie[0], rec[0], 'CT')])]),
          paziente(S.base, [studioDicomdir(S.base, [serieDicomdir(serie[1], rec[1], 'CT')])], { id: 'TEST-8' })
        ]
      })
    )
  }
  // (e) lo stesso referto senza SOP elencato due volte nel DICOMDIR (TEST-8, poi vuoto, e il contrario), l'header del referto TEST-9.
  for (const [ordine, n] of [['ab', 15], ['ba', 16]]) {
    const S = { n, base: FANT(n, 'TEST-9', 'FANTOCCIO^E') }
    const cartella = `id-doppio-${ordine}`
    const serie = { uid: u(n, 1), numero: 1, desc: 'Serie 1' }
    const rec = []
    for (let i = 0; i < 2; i++) {
      const sop = u(n, 1, i + 1)
      const rel = posix(cartella, `IMG_${i + 1}.dcm`)
      aggiungi(rel, ct({ studio: S.base, sop, serie, forUID: u(n, 9), indice: i, base: 100 }), { ruolo: `immagine ${cartella}`, sop })
      rec.push(recImg(rel, sop, i + 1))
    }
    const serieDoc = { uid: u(n, 4), numero: 90, desc: 'Referto' }
    const relDoc = posix(cartella, 'REFERTO.dcm')
    const sopDoc = u(n, 4, 1)
    aggiungi(relDoc, referto({ studio: S.base, sop: sopDoc, serie: serieDoc, titolo: 'Referto elencato due volte', contentDate: '20261102', righe: ['REFERTO DOPPIO', 'Dati sintetici.'] }), { ruolo: 'referto elencato due volte (senza SOP nei record)', sop: sopDoc })
    const doc = [recDoc(relDoc, undefined, 'Referto elencato due volte', '20261102')]
    const conId = paziente(S.base, [studioDicomdir(S.base, [serieDicomdir(serieDoc, doc, 'DOC')])], { id: 'TEST-8' })
    const senzaId = paziente(S.base, [studioDicomdir(S.base, [serieDicomdir(serieDoc, doc, 'DOC')])], { id: '' })
    files.set(`${cartella}/DICOMDIR`, buildDicomdir({ fileSetId: 'IDE', patients: [paziente(S.base, [studioDicomdir(S.base, [serieDicomdir(serie, rec, 'CT')])]), ...(ordine === 'ab' ? [conId, senzaId] : [senzaId, conId])] }))
  }
  // (f) studio senza PatientID né nome: l'identità non si può verificare.
  {
    const S = { n: 17, base: FANT(17, '', '') }
    tre('id-anonimo', S, [{ id: '', nome: '' }, { id: '', nome: '' }, { id: '', nome: '' }])
  }
  // (g) deve concludersi: referto del solo DICOMDIR senza SOP censito, PatientID non ASCII scritto nel DICOMDIR e negli header
  // in due codifiche diverse (immagini in ISO_IR 100, referto in ISO_IR 192), SOP leggibile nell'header.
  {
    const n = 18
    const idLatin = 'ÉRIC-8'
    const S = { nome: 'FANTOCCIO^G', id: idLatin, studyUID: u(n), descrizione: 'Identità 18' }
    const cartella = 'id-non-ascii'
    const serie = { uid: u(n, 1), numero: 1, desc: 'Serie 1' }
    const rec = []
    for (let i = 0; i < 2; i++) {
      const sop = u(n, 1, i + 1)
      const rel = posix(cartella, `IMG_${i + 1}.dcm`)
      aggiungi(rel, ct({ studio: { ...S, charset: 'ISO_IR 100' }, sop, serie, forUID: u(n, 9), indice: i, base: 100 }), { ruolo: 'immagine (ISO_IR 100)', sop })
      rec.push(recImg(rel, sop, i + 1))
    }
    const serieDoc = { uid: u(n, 4), numero: 90, desc: 'Referto' }
    const relDoc = posix(cartella, 'REFERTO.dcm')
    const sopDoc = u(n, 4, 1)
    aggiungi(relDoc, referto({ studio: { ...S, id: inUtf8(idLatin), charset: 'ISO_IR 192' }, sop: sopDoc, serie: serieDoc, titolo: 'Referto in UTF-8', contentDate: '20261102', righe: ['REFERTO UTF-8', 'Dati sintetici.'] }), { ruolo: 'referto (ISO_IR 192)', sop: sopDoc })
    const doc = [recDoc(relDoc, undefined, 'Referto in UTF-8', '20261102')]
    files.set(`${cartella}/DICOMDIR`, buildDicomdir({ fileSetId: 'IDG', patients: [paziente(S, [studioDicomdir(S, [serieDicomdir(serie, rec, 'CT'), serieDicomdir(serieDoc, doc, 'DOC')])])] }))
  }

  return {
    files,
    voci,
    uid: { studio: u(1), scansione: u(2), nudo: u(3), misto: u(4), soloReferti: u(5), sopRicambio: u(2, 1, 77) }
  }
}

/**
 * `testdata-riordino/`: uno studio con DICOMDIR e quattro TC numerate **dalla testa ai piedi** (la posizione
 * scende mentre InstanceNumber sale), com'è su molte TC reali. Più di dodici immagini per serie, così
 * lo scanner ne legge una sola e la geometria delle altre arriva con la passata di lettura: è lì che la
 * serie si riordina. Per i passi `MPR-RIORDINO` e `MPR-VOLUMI`. Altre due sono incomplete sul disco, per
 * `MPR-TRATTO`: la 3 ha un tratto continuo di 16 immagini e 4 staccate, la 4 solo strati sparsi.
 */
export function generaRiordino() {
  const files = new Map()
  const S = { nome: 'RIORDINO^PROVA', id: 'RIO-001', studyUID: u(80), descrizione: 'Studio numerato dalla testa' }
  const piena = Array.from({ length: 16 }, (_, i) => i)
  const presenti = { 1: piena, 2: piena, 3: [...piena, 20, 31, 32, 45], 4: piena.map((i) => i * 3 + (i % 2)) }
  const serie = [1, 2, 3, 4].map((n) => {
    const voce = { uid: u(80, n), numero: n, desc: `TC testa-piedi ${n}` }
    const record = presenti[n].map((i) => {
      const sop = u(80, n, i + 1)
      const rel = posix('testdata-riordino', `SERIE_${n}`, `IMG_${String(i + 1).padStart(3, '0')}.dcm`)
      files.set(daRadice(rel).join('/'), ct({ studio: S, sop, serie: voce, forUID: u(80, 9), indice: i, base: 100 * n, z: 60 - i }))
      return recImg(rel, sop, i + 1)
    })
    return serieDicomdir(voce, record, 'CT')
  })
  files.set('DICOMDIR', buildDicomdir({ fileSetId: 'RIORDINO', patients: [paziente(S, [studioDicomdir(S, serie)])] }))
  return files
}
