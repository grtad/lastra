// Dati di prova di «chiudi un solo studio».
// Modulo **puro**: costruisce in memoria i file di `testdata-coppia/` e `testdata-ambiguo/` e il
// manifesto che li descrive, senza toccare il disco. Lo scrive `make-test-chiusura.mjs`; lo rilegge
// `test-dati-chiusura.ts` per sapere che cosa deve trovare lo scanner vero.
//
// Tutto è deterministico: UID numerici fissi sotto una radice propria (niente Date.now, niente
// numeri casuali), pixel calcolati dalla posizione. Due esecuzioni producono file identici.
//
// Le `opzioni` esistono per le prove rosse del collaudo: ognuna rompe di proposito una proprietà
// che il collaudo deve riconoscere. A opzioni vuote escono i dati veri.
import { buildDicomdir } from './dicomdir-writer.mjs'

export const UID_ROOT = '1.2.826.0.1.3680043.9999.8'
const u = (...parti) => `${UID_ROOT}.${parti.join('.')}`

export const EXPLICIT_LE = '1.2.840.10008.1.2.1'
export const CT_SOP = '1.2.840.10008.5.1.4.1.1.2'
export const PDF_SOP = '1.2.840.10008.5.1.4.1.1.104.1'

// Lato delle immagini: abbastanza piccolo da non pesare, abbastanza grande per un riquadro.
const LATO = 64
// Una serie fino a dodici immagini lo scanner la legge per intero, oltre ne legge una
// (`SMALL_SERIES_FULL_READ` in src/main/scanner.ts). La serie lunga ne ha di più.
export const SOGLIA_SCANNER = 12

// ---------------------------------------------------------------------------------------------
// Codifica DICOM Part 10, Explicit VR Little Endian (stessa di make-test-dicom.mjs)
// ---------------------------------------------------------------------------------------------

export const el = (group, element, vr, value) => ({ group, element, vr, value })

function encodeValue(vr, value) {
  if (vr === 'US') {
    const b = Buffer.alloc(2)
    b.writeUInt16LE(value)
    return b
  }
  if (vr === 'UL') {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(value)
    return b
  }
  if (vr === 'OW' || vr === 'OB') return Buffer.from(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
  let s = String(value)
  if (s.length % 2 === 1) s += vr === 'UI' ? '\0' : ' '
  return Buffer.from(s, 'latin1')
}

export function encodeElement(e) {
  const val = encodeValue(e.vr, e.value)
  const head = Buffer.alloc(8)
  head.writeUInt16LE(e.group, 0)
  head.writeUInt16LE(e.element, 2)
  head.write(e.vr, 4, 2, 'latin1')
  if (e.vr === 'OB' || e.vr === 'OW') {
    const long = Buffer.alloc(12)
    head.copy(long, 0, 0, 6)
    long.writeUInt16LE(0, 6)
    long.writeUInt32LE(val.length, 8)
    return Buffer.concat([long, val])
  }
  head.writeUInt16LE(val.length, 6)
  return Buffer.concat([head, val])
}

/** Un file Part 10. `sopMeta` assente = file senza (0002,0003), come quello «senza SOP». */
function fileDicom(sopClassUID, sopMeta, elementi) {
  const meta = [
    el(0x0002, 0x0001, 'OB', Buffer.from([0x00, 0x01])),
    el(0x0002, 0x0002, 'UI', sopClassUID),
    ...(sopMeta === undefined ? [] : [el(0x0002, 0x0003, 'UI', sopMeta)]),
    el(0x0002, 0x0010, 'UI', EXPLICIT_LE),
    el(0x0002, 0x0012, 'UI', u(0, 1))
  ].map(encodeElement)
  const metaLength = meta.reduce((a, b) => a + b.length, 0)
  const groupLength = encodeElement(el(0x0002, 0x0000, 'UL', metaLength))
  const corpo = [...elementi].sort((a, b) => a.group - b.group || a.element - b.element).map(encodeElement)
  const preambolo = Buffer.alloc(132)
  preambolo.write('DICM', 128, 'latin1')
  return Buffer.concat([preambolo, groupLength, ...meta, ...corpo])
}

/** Tag dello studio e del paziente. Con `studyUID` indefinito il tag (0020,000D) manca del tutto. */
function elementiStudio({ studyUID, data, accession, descrizione, nome, id }) {
  return [
    el(0x0008, 0x0020, 'DA', data),
    el(0x0008, 0x0030, 'TM', '120000'),
    el(0x0008, 0x0050, 'SH', accession),
    el(0x0008, 0x1030, 'LO', descrizione),
    el(0x0010, 0x0010, 'PN', nome),
    el(0x0010, 0x0020, 'LO', id),
    el(0x0010, 0x0030, 'DA', '19700101'),
    el(0x0010, 0x0040, 'CS', 'O'),
    ...(studyUID === undefined ? [] : [el(0x0020, 0x000d, 'UI', studyUID)]),
    el(0x0020, 0x0010, 'SH', '1')
  ]
}

/**
 * Pixel distinguibili fra una slice e l'altra: valore di fondo che cresce con l'indice, una
 * rampa orizzontale e un quadrato chiaro che si sposta. Due imageId diversi danno pixel diversi
 * (la verifica del riquadro ricreato e il passo TRATTENUTA). `base` separa le serie fra loro (X da Y).
 */
export function pixelSlice(base, i, lato = LATO) {
  const px = new Int16Array(lato * lato)
  const fondo = base + 50 * i
  for (let y = 0; y < lato; y++) for (let x = 0; x < lato; x++) px[y * lato + x] = fondo + x
  const qx = (4 + 3 * i) % (lato - 8)
  const qy = (4 + 5 * i) % (lato - 8)
  for (let y = qy; y < qy + 6; y++) for (let x = qx; x < qx + 6; x++) px[y * lato + x] = 2500
  return new Uint8Array(px.buffer)
}

/**
 * Una immagine CT. `sop` può essere diverso da quello che il DICOMDIR dichiarerà (file
 * tollerante); `senzaSop` toglie sia (0008,0018) sia (0002,0003).
 */
function immagineCt({ studio, sop, senzaSop, serieUID, serieNumero, serieDescrizione, forUID, indice, base, passo = 1.0, lato = LATO }) {
  const z = indice * passo
  return fileDicom(CT_SOP, senzaSop ? undefined : sop, [
    ...elementiStudio(studio),
    el(0x0008, 0x0016, 'UI', CT_SOP),
    ...(senzaSop ? [] : [el(0x0008, 0x0018, 'UI', sop)]),
    el(0x0008, 0x0060, 'CS', 'CT'),
    el(0x0008, 0x103e, 'LO', serieDescrizione),
    el(0x0018, 0x0050, 'DS', passo.toFixed(1)),
    el(0x0020, 0x000e, 'UI', serieUID),
    el(0x0020, 0x0011, 'IS', String(serieNumero)),
    el(0x0020, 0x0013, 'IS', String(indice + 1)),
    el(0x0020, 0x0032, 'DS', `-32.0\\-32.0\\${z.toFixed(1)}`),
    el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
    el(0x0020, 0x0052, 'UI', forUID),
    el(0x0020, 0x1041, 'DS', z.toFixed(1)),
    el(0x0028, 0x0002, 'US', 1),
    el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    el(0x0028, 0x0010, 'US', lato),
    el(0x0028, 0x0011, 'US', lato),
    el(0x0028, 0x0030, 'DS', '1.0\\1.0'),
    el(0x0028, 0x0100, 'US', 16),
    el(0x0028, 0x0101, 'US', 16),
    el(0x0028, 0x0102, 'US', 15),
    el(0x0028, 0x0103, 'US', 1),
    el(0x0028, 0x1050, 'DS', '1000'),
    el(0x0028, 0x1051, 'DS', '2000'),
    el(0x0028, 0x1052, 'DS', '0'),
    el(0x0028, 0x1053, 'DS', '1'),
    el(0x7fe0, 0x0010, 'OW', pixelSlice(base, indice, lato))
  ])
}

/** PDF di una pagina scritto a mano (come in make-test-dicom.mjs): nessuna libreria, xref calcolata. */
export function buildPdf(righe) {
  const testo = [
    'BT /F1 22 Tf 60 760 Td (' + righe[0] + ') Tj ET',
    ...righe.slice(1).map((r, i) => 'BT /F1 13 Tf 60 ' + (715 - i * 22) + ' Td (' + r + ') Tj ET')
  ].join('\n')
  const oggetti = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${testo.length} >>\nstream\n${testo}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  let pdf = '%PDF-1.4\n'
  const offset = []
  oggetti.forEach((o, i) => {
    offset.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${oggetti.length + 1}\n0000000000 65535 f \n`
  for (const o of offset) pdf += `${String(o).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${oggetti.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  if (pdf.length % 2) pdf += '\n'
  return Buffer.from(pdf, 'latin1')
}

function refertoPdf({ studio, sop, serieUID, titolo, contentDate, righe }) {
  return fileDicom(PDF_SOP, sop, [
    ...elementiStudio(studio),
    el(0x0008, 0x0016, 'UI', PDF_SOP),
    el(0x0008, 0x0018, 'UI', sop),
    el(0x0008, 0x0023, 'DA', contentDate),
    el(0x0008, 0x0033, 'TM', '130000'),
    el(0x0008, 0x0060, 'CS', 'DOC'),
    el(0x0020, 0x000e, 'UI', serieUID),
    el(0x0020, 0x0011, 'IS', '90'),
    el(0x0020, 0x0013, 'IS', '1'),
    el(0x0042, 0x0010, 'ST', titolo),
    el(0x0042, 0x0011, 'OB', buildPdf(righe)),
    el(0x0042, 0x0012, 'LO', 'application/pdf')
  ])
}

const posix = (...parti) => parti.join('/')
const serieDicomdirDi = (s, files, modalita) => ({ uid: s.uid, number: s.numero, modality: modalita, files })

// ---------------------------------------------------------------------------------------------
// testdata-coppia/: una radice, due studi di due pazienti
// ---------------------------------------------------------------------------------------------

/**
 * @param {object} [opzioni] rotture volute per le prove rosse del collaudo.
 * @param {number} [opzioni.tolleranteIndice] posizione del file tollerante nella serie lunga di X
 *   (default 8; 0 = dentro il campione dello scanner).
 * @param {number} [opzioni.serieLungaSlice] slice della serie lunga (default 16; 12 = letta per intero).
 * @param {string} [opzioni.estensioneNonCensito] default `jpg` (esclusa dalla verifica); `raw` no.
 * @param {boolean} [opzioni.pazienteYComeX] Y con nome e ID di X.
 * @param {boolean} [opzioni.forYDiverso] la serie di Y non condivide il FrameOfReference con X.
 * @param {boolean} [opzioni.stessoStudio] Y con lo StudyInstanceUID di X.
 * @param {boolean} [opzioni.senzaDicomdir] non scrive il DICOMDIR.
 * @param {boolean} [opzioni.senzaSentinella] il file sentinella ha un nome normale.
 * @param {boolean} [opzioni.senzaCopie] niente copie di X (immagine e referto).
 * @param {boolean} [opzioni.descrizioneLungaNormale] la serie lunga senza SENTINELLA-SERIE.
 * @param {boolean} [opzioni.campioneTroncato] il campione della serie lunga è un file troncato.
 * @param {boolean} [opzioni.campioneDiscordante] il file di indice 0 della serie lunga ha nel
 *   contenuto un SOP diverso da quello del DICOMDIR (campione che smentisce l'indice).
 */
export function generaCoppia(opzioni = {}) {
  const nLunga = opzioni.serieLungaSlice ?? 16
  const idxTollerante = opzioni.tolleranteIndice ?? 8
  const estNonCensito = opzioni.estensioneNonCensito ?? 'jpg'
  const NB = 12 // serie breve MPR: 12 slice = «standard» e letta per intero dallo scanner

  /** @type {Map<string, Buffer>} */
  const files = new Map()
  /** @type {Array<Record<string, unknown>>} */
  const voci = []
  const aggiungi = (rel, buf, info) => {
    files.set(rel, buf)
    voci.push({ rel, ...info })
  }

  // --- Identità -----------------------------------------------------------------------------
  const X = {
    nome: 'PROVA^COPPIA-X',
    id: 'COPPIA-X-001',
    studyUID: u(1, 1),
    data: '20261001',
    accession: 'ACC-X',
    descrizione: 'Studio X di prova'
  }
  const Y = {
    nome: opzioni.pazienteYComeX ? X.nome : 'PROVA^COPPIA-Y',
    id: opzioni.pazienteYComeX ? X.id : 'COPPIA-Y-002',
    studyUID: opzioni.stessoStudio ? X.studyUID : u(2, 1),
    data: '20261002',
    accession: 'ACC-Y',
    descrizione: 'Studio Y di prova'
  }
  const FOR_COMUNE = u(9, 1)
  const FOR_LUNGA = u(1, 5)
  const FOR_Y = opzioni.forYDiverso ? u(2, 5) : FOR_COMUNE
  const S1 = u(1, 3, 901) // SOP che il DICOMDIR dichiara per il file tollerante
  const S2 = u(1, 3, 902) // SOP che il file tollerante porta davvero

  const serieXB = { uid: u(1, 2), numero: 2, desc: 'CT X breve (MPR)' }
  const serieXL = { uid: u(1, 3), numero: 3, desc: opzioni.descrizioneLungaNormale ? 'CT X lunga' : 'CT X lunga SENTINELLA-SERIE' }
  const serieXD = { uid: u(1, 4), numero: 90 }
  const serieYB = { uid: u(2, 2), numero: 2, desc: 'CT Y breve (MPR)' }
  const serieYD = { uid: u(2, 4), numero: 90 }

  // --- Studio X: serie breve (12 slice), per l'MPR e le misure ------------------------------
  const filesXB = []
  for (let i = 0; i < NB; i++) {
    const sop = u(1, 2, i + 1)
    const rel = posix('STUDIO_X', 'TC_BREVE', `ct_${String(i + 1).padStart(3, '0')}.dcm`)
    aggiungi(
      rel,
      immagineCt({ studio: { ...X, studyUID: X.studyUID }, sop, serieUID: serieXB.uid, serieNumero: serieXB.numero, serieDescrizione: serieXB.desc, forUID: FOR_COMUNE, indice: i, base: 100 }),
      { ruolo: 'X', studio: 'X', serie: 'XB', sop, forUID: FOR_COMUNE, nelDicomdir: true }
    )
    filesXB.push({ path: rel.split('/'), sopClassUID: CT_SOP, sopInstanceUID: sop, transferSyntaxUID: EXPLICIT_LE, instanceNumber: i + 1 })
  }

  // --- Studio X: serie lunga (più di dodici slice) ------------------------------------------
  // Campioni dello scanner: **solo** il record di indice 0 (vedi `quantiLeggerne` e il ciclo dei
  // campioni per serie in src/main/scanner.ts). Ogni altro indice è letto dal solo DICOMDIR.
  const filesXL = []
  const sopXL = (i) => u(1, 3, i + 1)
  const idxSenzaSop = Math.min(11, nLunga - 1)
  const idxSentinella = 5
  for (let i = 0; i < nLunga; i++) {
    let nome = `ct_${String(i + 1).padStart(3, '0')}.dcm`
    let ruolo = 'X'
    let sopDicomdir = sopXL(i)
    let sopFile = sopXL(i)
    let senzaSop = false
    if (i === idxTollerante) {
      ruolo = 'tollerante S1/S2'
      sopDicomdir = S1
      sopFile = S2
    } else if (i === idxSenzaSop) {
      ruolo = 'senza SOP'
      senzaSop = true
      sopDicomdir = undefined
      sopFile = undefined
    } else if (i === idxSentinella && !opzioni.senzaSentinella) {
      nome = `ct_${String(i + 1).padStart(3, '0')}_SENTINELLA-REGISTRO.dcm`
      ruolo = 'sentinella'
    }
    if (i === 0 && opzioni.campioneDiscordante) sopFile = u(1, 3, 777)
    const rel = posix('STUDIO_X', 'TC_LUNGA', nome)
    aggiungi(
      rel,
      immagineCt({ studio: X, sop: sopFile, senzaSop, serieUID: serieXL.uid, serieNumero: serieXL.numero, serieDescrizione: serieXL.desc, forUID: FOR_LUNGA, indice: i, base: 200 }),
      { ruolo, studio: 'X', serie: 'XL', indice: i, sop: sopFile, sopDicomdir, forUID: FOR_LUNGA, nelDicomdir: true }
    )
    filesXL.push({
      path: rel.split('/'),
      sopClassUID: CT_SOP,
      ...(sopDicomdir === undefined ? {} : { sopInstanceUID: sopDicomdir }),
      transferSyntaxUID: EXPLICIT_LE,
      instanceNumber: i + 1
    })
  }

  // --- Studio X: sei serie minime (passo CHIUDI-STUDIO-MINIATURE) ------------------------------
  // Due slice 32×32 ciascuna, SeriesNumber 11..16, descrizioni MINI_1..MINI_6, sotto STUDIO_X/MINI_n.
  // Le miniature di X devono occupare i quattro posti di lettura e lasciarne in coda. Sono serie
  // da due immagini: lo scanner le legge per intero (come XB e YB), non toccano i campioni della
  // lunga né il FrameOfReference comune (ognuna ha il suo).
  const serieMini = []
  for (let n = 1; n <= 6; n++) {
    const serie = { uid: u(1, 6, n), numero: 10 + n, desc: `MINI_${n}` }
    const forMini = u(1, 7, n)
    const filesMini = []
    for (let i = 0; i < 2; i++) {
      const sop = u(1, 6, n, i + 1)
      const rel = posix('STUDIO_X', `MINI_${n}`, `mini_${String(i + 1).padStart(2, '0')}.dcm`)
      aggiungi(
        rel,
        immagineCt({ studio: X, sop, serieUID: serie.uid, serieNumero: serie.numero, serieDescrizione: serie.desc, forUID: forMini, indice: i, base: 300 + 100 * n, lato: 32 }),
        { ruolo: 'X mini', studio: 'X', serie: `MINI${n}`, sop, forUID: forMini, nelDicomdir: true }
      )
      filesMini.push({ path: rel.split('/'), sopClassUID: CT_SOP, sopInstanceUID: sop, transferSyntaxUID: EXPLICIT_LE, instanceNumber: i + 1 })
    }
    serieMini.push(serieDicomdirDi(serie, filesMini, 'CT'))
  }

  // --- Studio X: referto PDF ----------------------------------------------------------------
  const sopRefX = u(1, 4, 1)
  const relRefX = posix('STUDIO_X', 'REFERTO', 'referto_x.dcm')
  const bufRefX = refertoPdf({
    studio: X, sop: sopRefX, serieUID: serieXD.uid, titolo: 'Referto studio X (dati di prova)', contentDate: '20261002',
    righe: ['REFERTO X', 'Studio X di prova', 'Dati sintetici: nessun paziente reale.']
  })
  aggiungi(relRefX, bufRefX, { ruolo: 'referto X', studio: 'X', serie: 'XD', sop: sopRefX, nelDicomdir: true })
  const filesXD = [
    {
      path: relRefX.split('/'), recordType: 'ENCAP DOC', sopClassUID: PDF_SOP, sopInstanceUID: sopRefX,
      transferSyntaxUID: EXPLICIT_LE, documentTitle: 'Referto studio X (dati di prova)', mimeType: 'application/pdf', contentDate: '20261002'
    }
  ]

  // --- Copie di X in un secondo percorso (stesso SOP dell'originale) -------------------------
  // Elencate nel DICOMDIR sotto lo studio di X (la scansione le censisce come X) ma **mai viste
  // dal renderer**: l'indice scarta un'istanza il cui SOP è già noto. L'immagine copiata è la
  // terza della serie lunga, il PDF è il referto di X; sono copie byte per byte.
  if (!opzioni.senzaCopie) {
    const relOrigImg = posix('STUDIO_X', 'TC_LUNGA', 'ct_003.dcm')
    const relCopiaImg = posix('COPIE', 'ct_003_copia.dcm')
    aggiungi(relCopiaImg, files.get(relOrigImg), { ruolo: 'copia immagine X', studio: 'X', serie: 'XL', sop: sopXL(2), copiaDi: relOrigImg, nelDicomdir: true })
    filesXL.push({ path: relCopiaImg.split('/'), sopClassUID: CT_SOP, sopInstanceUID: sopXL(2), transferSyntaxUID: EXPLICIT_LE, instanceNumber: 3 })
    const relCopiaRef = posix('COPIE', 'referto_x_copia.dcm')
    aggiungi(relCopiaRef, bufRefX, { ruolo: 'copia referto X', studio: 'X', serie: 'XD', sop: sopRefX, copiaDi: relRefX, nelDicomdir: true })
    filesXD.push({ ...filesXD[0], path: relCopiaRef.split('/') })
  }

  // --- Studio Y: serie breve, con la slice che porta il SOP S2 ---------------------------------
  // L'ultima slice (12ª) sta in un percorso distinto, ha SOP `S2` e lo studio **di Y**: è la
  // «copia di S2 sotto Y». Il DICOMDIR la dichiara con lo stesso `S2`, quindi il campione la
  // trova coerente. Studio e paziente di Y (non di X) servono perché la negazione, dopo la
  // chiusura di X, possa venire **solo** dal SOP servito (ramo tollerante) e non dallo studio
  // letto nell'header: con `senzaSopServiti` deve diventare 200.
  const filesYB = []
  for (let i = 0; i < NB; i++) {
    const ultima = i === NB - 1
    const sop = ultima ? S2 : u(2, 2, i + 1)
    const nome = ultima ? 'ct_012_s2.dcm' : `ct_${String(i + 1).padStart(3, '0')}.dcm`
    const rel = ultima ? posix('STUDIO_Y', 'ALTRO_PERCORSO', nome) : posix('STUDIO_Y', 'TC_BREVE', nome)
    aggiungi(
      rel,
      immagineCt({ studio: Y, sop, serieUID: serieYB.uid, serieNumero: serieYB.numero, serieDescrizione: serieYB.desc, forUID: FOR_Y, indice: i, base: 700 }),
      { ruolo: ultima ? 'copia S2 sotto Y' : 'Y', studio: 'Y', serie: 'YB', sop, forUID: FOR_Y, nelDicomdir: true }
    )
    filesYB.push({ path: rel.split('/'), sopClassUID: CT_SOP, sopInstanceUID: sop, transferSyntaxUID: EXPLICIT_LE, instanceNumber: i + 1 })
  }

  // --- Studio Y: referto PDF ----------------------------------------------------------------
  const sopRefY = u(2, 4, 1)
  const relRefY = posix('STUDIO_Y', 'REFERTO', 'referto_y.dcm')
  aggiungi(
    relRefY,
    refertoPdf({
      studio: Y, sop: sopRefY, serieUID: serieYD.uid, titolo: 'Referto studio Y (dati di prova)', contentDate: '20261003',
      righe: ['REFERTO Y', 'Studio Y di prova', 'Dati sintetici: nessun paziente reale.']
    }),
    { ruolo: 'referto Y', studio: 'Y', serie: 'YD', sop: sopRefY, nelDicomdir: true }
  )
  const filesYD = [
    {
      path: relRefY.split('/'), recordType: 'ENCAP DOC', sopClassUID: PDF_SOP, sopInstanceUID: sopRefY,
      transferSyntaxUID: EXPLICIT_LE, documentTitle: 'Referto studio Y (dati di prova)', mimeType: 'application/pdf', contentDate: '20261003'
    }
  ]

  // --- File DICOM non censito ----------------------------------------------------------------
  // Fuori dal DICOMDIR e con un'estensione che la verifica del DICOMDIR non apre mai
  // (`isNotDicomOnMedia`, src/main/file-names.ts): lo scanner non lo vede, `dicomfs://` lo serve
  // se il percorso si chiede a mano. Ha lo studio **di Y**, così dopo la chiusura di X l'unico
  // motivo per negarlo è che nessun censimento lo conosce (decidi: `studio === undefined`).
  const relNonCensito = posix('ALTRO', `NONCENSITO.${estNonCensito}`)
  const sopNonCensito = u(2, 9, 1)
  aggiungi(
    relNonCensito,
    immagineCt({ studio: Y, sop: sopNonCensito, serieUID: u(2, 9), serieNumero: 9, serieDescrizione: 'Non censita', forUID: FOR_Y, indice: 0, base: 900 }),
    { ruolo: 'non censito', studio: 'Y (solo nell\'header)', sop: sopNonCensito, nelDicomdir: false }
  )

  // --- DICOMDIR ------------------------------------------------------------------------------
    const dicomdir = buildDicomdir({
    fileSetId: 'COPPIA',
    patients: [
      {
        name: X.nome, id: X.id, birthDate: '19700101', sex: 'O',
        studies: [{
          uid: X.studyUID, date: X.data, time: '120000', accession: X.accession, description: X.descrizione, id: '1',
          series: [serieDicomdirDi(serieXB, filesXB, 'CT'), serieDicomdirDi(serieXL, filesXL, 'CT'), ...serieMini, serieDicomdirDi(serieXD, filesXD, 'DOC')]
        }]
      },
      {
        name: Y.nome, id: Y.id, birthDate: '19700101', sex: 'O',
        studies: [{
          uid: Y.studyUID, date: Y.data, time: '120000', accession: Y.accession, description: Y.descrizione, id: '1',
          series: [serieDicomdirDi(serieYB, filesYB, 'CT'), serieDicomdirDi(serieYD, filesYD, 'DOC')]
        }]
      }
    ]
  })
  if (opzioni.campioneTroncato) files.set(posix('STUDIO_X', 'TC_LUNGA', 'ct_001.dcm'), files.get(posix('STUDIO_X', 'TC_LUNGA', 'ct_001.dcm')).subarray(0, 200))
  if (!opzioni.senzaDicomdir) files.set('DICOMDIR', dicomdir)
  voci.unshift({ rel: 'DICOMDIR', ruolo: 'DICOMDIR', nelDicomdir: false })

  return {
    files,
    voci,
    uid: {
      studioX: X.studyUID, studioY: Y.studyUID,
      serieMini: Array.from({ length: 6 }, (_, k) => u(1, 6, k + 1)),
      serieXB: serieXB.uid, serieXL: serieXL.uid, serieXD: serieXD.uid, serieYB: serieYB.uid, serieYD: serieYD.uid,
      forComune: FOR_COMUNE, forLunga: FOR_LUNGA, forY: FOR_Y, S1, S2,
      sopRefX, sopRefY, sopNonCensito
    },
    pazienti: { X: { nome: X.nome, id: X.id }, Y: { nome: Y.nome, id: Y.id } },
    tollerante: { rel: posix('STUDIO_X', 'TC_LUNGA', `ct_${String(idxTollerante + 1).padStart(3, '0')}.dcm`), indice: idxTollerante, S1, S2 },
    serieLunga: { quante: nLunga, soglia: SOGLIA_SCANNER },
    nonCensito: relNonCensito
  }
}

// ---------------------------------------------------------------------------------------------
// testdata-ambiguo/: due studi con la stessa serie, uno studio senza StudyInstanceUID
// ---------------------------------------------------------------------------------------------

/**
 * Nessun DICOMDIR: la scansione completa legge ogni header e fa nascere gli studi dai tag.
 * Così l'ambiguità (studi che non si possono chiudere uno per uno) dipende solo da `addRecords`/`organize`
 * (src/renderer/src/dicom), non da un indice. Con un DICOMDIR varrebbe lo stesso: lo studio di ogni record
 * viene dall'indice.
 *
 * @param {object} [opzioni]
 * @param {boolean} [opzioni.serieDistinte] i due studi A e B non condividono la serie.
 * @param {boolean} [opzioni.conUidStudioC] lo studio C ha uno StudyInstanceUID.
 * @param {boolean} [opzioni.senzaStudioC] manca lo studio senza UID.
 * @param {boolean} [opzioni.pazienteBComeA] A e B con lo stesso paziente.
 */
export function generaAmbiguo(opzioni = {}) {
  const files = new Map()
  const voci = []
  const SERIE_COMUNE = u(9, 9)
  const N = 4

  const studi = [
    { cod: 'A', cartella: 'STUDIO_A', nome: 'PROVA^AMBIGUO-A', id: 'AMBIGUO-A-001', studyUID: u(3, 1), data: '20261011', serieUID: SERIE_COMUNE, base: 100 },
    { cod: 'B', cartella: 'STUDIO_B', nome: opzioni.pazienteBComeA ? 'PROVA^AMBIGUO-A' : 'PROVA^AMBIGUO-B', id: opzioni.pazienteBComeA ? 'AMBIGUO-A-001' : 'AMBIGUO-B-002', studyUID: u(4, 1), data: '20261012', serieUID: opzioni.serieDistinte ? u(4, 2) : SERIE_COMUNE, base: 400 },
    { cod: 'C', cartella: 'STUDIO_C_SENZA_UID', nome: 'PROVA^AMBIGUO-C', id: 'AMBIGUO-C-003', studyUID: opzioni.conUidStudioC ? u(5, 1) : undefined, data: '20261013', serieUID: u(5, 2), base: 700 }
  ]
  for (const s of studi) {
    if (s.cod === 'C' && opzioni.senzaStudioC) continue
    const n = s.cod === 'C' ? 3 : N
    for (let i = 0; i < n; i++) {
      const sop = u(s.cod === 'A' ? 3 : s.cod === 'B' ? 4 : 5, 1, i + 1)
      const rel = posix(s.cartella, `img_${String(i + 1).padStart(2, '0')}.dcm`)
      files.set(
        rel,
        immagineCt({
          studio: { studyUID: s.studyUID, data: s.data, accession: `ACC-${s.cod}`, descrizione: `Studio ${s.cod} ambiguo`, nome: s.nome, id: s.id },
          sop, serieUID: s.serieUID, serieNumero: 1, serieDescrizione: `Serie ${s.cod}`, forUID: u(s.cod === 'A' ? 3 : s.cod === 'B' ? 4 : 5, 5), indice: i, base: s.base
        })
      )
      voci.push({ rel, ruolo: `studio ${s.cod}${s.cod === 'C' ? ' (senza StudyInstanceUID)' : ''}`, studio: s.cod, serie: s.serieUID, sop })
    }
  }
  return { files, voci, uid: { studioA: u(3, 1), studioB: u(4, 1), serieComune: SERIE_COMUNE, serieC: u(5, 2) } }
}
