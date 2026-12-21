// Genera un dataset DICOM sintetico per i test del viewer:
//  - serie CT volumetrica 80 slice 256x256 (fantoccio "testa" con cranio, lesione
//    sferica e barra di calibrazione lunga esattamente 50.0 mm)
//  - teleradiografia CR 512x1024 con "colonna" curva per la misura dell'angolo di Cobb
// Scrittura Part-10, Explicit VR Little Endian, senza dipendenze esterne.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildDicomdir } from './dicomdir-writer.mjs'

const OUT = join(import.meta.dirname, '..', 'testdata')
const UID_ROOT = '1.2.826.0.1.3680043.9999.7'
let uidCounter = 0
const uid = () => `${UID_ROOT}.${Date.now()}.${++uidCounter}`

const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const CT_SOP = '1.2.840.10008.5.1.4.1.1.2'
const CR_SOP = '1.2.840.10008.5.1.4.1.1.1'
const PDF_SOP = '1.2.840.10008.5.1.4.1.1.104.1' // Encapsulated PDF Storage
const CDA_SOP = '1.2.840.10008.5.1.4.1.1.104.2' // Encapsulated CDA Storage: il controllo negativo

function el(group, element, vr, value) {
  return { group, element, vr, value }
}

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
  if (vr === 'OW' || vr === 'OB') {
    return Buffer.from(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
  }
  let s = String(value)
  if (s.length % 2 === 1) s += vr === 'UI' ? '\0' : ' '
  return Buffer.from(s, 'latin1')
}

function encodeElement(e) {
  const val = encodeValue(e.vr, e.value)
  const head = Buffer.alloc(8)
  head.writeUInt16LE(e.group, 0)
  head.writeUInt16LE(e.element, 2)
  head.write(e.vr, 4, 2, 'latin1')
  if (e.vr === 'OB' || e.vr === 'OW') {
    const long = Buffer.alloc(12)
    head.copy(long, 0, 0, 6)
    long.writeUInt16LE(0, 6) // reserved
    long.writeUInt32LE(val.length, 8)
    return Buffer.concat([long, val])
  }
  head.writeUInt16LE(val.length, 6)
  return Buffer.concat([head, val])
}

// CD non conformi: dataset grezzo senza preambolo di 128 byte né magic 'DICM' (prassi di
// masterizzatori molto datati). Riusa encodeElement così com'è: la codifica del corpo resta
// Explicit VR Little Endian, cambia solo l'assenza del wrapper Part10.
function writeDicomHeaderless(filePath, dataElements) {
  const sorted = [...dataElements].sort((a, b) => a.group - b.group || a.element - b.element)
  writeFileSync(filePath, Buffer.concat(sorted.map(encodeElement)))
}

function writeDicom(filePath, sopClassUID, sopInstanceUID, dataElements) {
  const metaElements = [
    el(0x0002, 0x0001, 'OB', Buffer.from([0x00, 0x01])),
    el(0x0002, 0x0002, 'UI', sopClassUID),
    el(0x0002, 0x0003, 'UI', sopInstanceUID),
    el(0x0002, 0x0010, 'UI', EXPLICIT_LE),
    el(0x0002, 0x0012, 'UI', `${UID_ROOT}.1`)
  ].map(encodeElement)
  const metaLength = metaElements.reduce((a, b) => a + b.length, 0)
  const groupLength = encodeElement(el(0x0002, 0x0000, 'UL', metaLength))

  const sorted = [...dataElements].sort((a, b) => a.group - b.group || a.element - b.element)
  const body = sorted.map(encodeElement)

  const preamble = Buffer.alloc(132)
  preamble.write('DICM', 128, 'latin1')
  writeFileSync(filePath, Buffer.concat([preamble, groupLength, ...metaElements, ...body]))
}

// ---------- Serie CT volumetrica ----------
// `step` (passo fra le slice, mm) e `pixel` (PixelSpacing, mm) sono parametrici: servono
// a generare una serie a strato spesso (MPR grezza) accanto a quella isotropa.
function makeCtSeries(dir, forUID, studyEls, { n = 80, desc = 'CT cranio assiale 1mm', seriesNumber = '2', lesionR = 22, cartella, step = 1.0, pixel = 0.5 } = {}) {
  const seriesUID = uid()
  const files = []
  mkdirSync(dir, { recursive: true })

  const N = n
  const SIZE = 256
  const CX = 128
  const CY = 128

  for (let z = 0; z < N; z++) {
    const px = new Int16Array(SIZE * SIZE).fill(-1000)
    // Profilo del "cranio" lungo z (sfera schiacciata)
    const t = (z - N / 2) / (N / 2 + 5)
    const scale = Math.sqrt(Math.max(0.05, 1 - t * t))
    const rx = 95 * scale
    const ry = 110 * scale

    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const dx = (x - CX) / rx
        const dy = (y - CY) / ry
        const r = Math.sqrt(dx * dx + dy * dy)
        if (r <= 1) {
          const i = y * SIZE + x
          if (r > 0.92) px[i] = 1000 // teca cranica
          else px[i] = 40 // parenchima
        }
      }
    }

    // "Ventricoli": due ellissi ipodense
    for (const side of [-1, 1]) {
      const vcx = CX + side * 18 * scale
      const vcy = CY - 8
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const dx = (x - vcx) / (9 * scale)
          const dy = (y - vcy) / (26 * scale)
          if (dx * dx + dy * dy <= 1 && px[y * SIZE + x] === 40) px[y * SIZE + x] = 4
        }
      }
    }

    // Lesione sferica iperdensa (centro a metà serie)
    const lr = Math.sqrt(Math.max(0, lesionR * lesionR - (z - N / 2) * (z - N / 2) * 4))
    if (lr > 1) {
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const dx = x - 158
          const dy = y - 150
          if (dx * dx + dy * dy <= lr * lr && px[y * SIZE + x] >= 4) px[y * SIZE + x] = 90
        }
      }
    }

    // Barra di calibrazione ossea: da x=78 a x=178 (100 px = 50.0 mm) su y=228
    if (z >= N / 4 && z <= (3 * N) / 4) {
      for (let y = 226; y <= 230; y++) {
        for (let x = 78; x <= 178; x++) px[y * SIZE + x] = 1000
      }
    }

    const sopUID = uid()
    const nome = `ct_${String(z + 1).padStart(3, '0')}.dcm`
    files.push({
      path: cartella ? [cartella, nome] : [nome],
      sopClassUID: CT_SOP,
      sopInstanceUID: sopUID,
      transferSyntaxUID: EXPLICIT_LE,
      instanceNumber: z + 1
    })
    writeDicom(join(dir, nome), CT_SOP, sopUID, [
      ...studyEls(),
      el(0x0008, 0x0016, 'UI', CT_SOP),
      el(0x0008, 0x0018, 'UI', sopUID),
      el(0x0008, 0x0060, 'CS', 'CT'),
      el(0x0008, 0x103e, 'LO', desc),
      el(0x0018, 0x0050, 'DS', step.toFixed(1)),
      el(0x0020, 0x000e, 'UI', seriesUID),
      el(0x0020, 0x0011, 'IS', seriesNumber),
      el(0x0020, 0x0013, 'IS', String(z + 1)),
      el(0x0020, 0x0032, 'DS', `-64.0\\-64.0\\${(z * step).toFixed(1)}`),
      el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
      el(0x0020, 0x0052, 'UI', forUID),
      el(0x0020, 0x1041, 'DS', (z * step).toFixed(1)),
      el(0x0028, 0x0002, 'US', 1),
      el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      el(0x0028, 0x0010, 'US', SIZE),
      el(0x0028, 0x0011, 'US', SIZE),
      el(0x0028, 0x0030, 'DS', `${pixel}\\${pixel}`),
      el(0x0028, 0x0100, 'US', 16),
      el(0x0028, 0x0101, 'US', 16),
      el(0x0028, 0x0102, 'US', 15),
      el(0x0028, 0x0103, 'US', 1),
      el(0x0028, 0x1050, 'DS', '40'),
      el(0x0028, 0x1051, 'DS', '400'),
      el(0x0028, 0x1052, 'DS', '0'),
      el(0x0028, 0x1053, 'DS', '1'),
      el(0x7fe0, 0x0010, 'OW', new Uint8Array(px.buffer))
    ])
  }
  console.log(`CT: ${N} slice a passo ${step} mm in ${dir}`)
  return { uid: seriesUID, number: Number(seriesNumber), modality: 'CT', files }
}

// ---------- Localizer sagittale (stesso FrameOfReference del CT assiale) ----------
// Serve al test delle repere di livello: scorrendo l'assiale, la linea del livello
// deve comparire e spostarsi su questa proiezione.
function makeSagittalLocalizer(dir, forUID, studyEls, cartella) {
  const seriesUID = uid()
  const files = []
  mkdirSync(dir, { recursive: true })

  const SIZE = 256 // 0.5 mm/px: y da -64 a +63.5, z da +79 in giù
  const N_CT = 80
  for (let s = 0; s < 3; s++) {
    const x0 = (s - 1) * 10 // piani sagittali a x = -10, 0, +10 mm
    const px = new Int16Array(SIZE * SIZE).fill(-1000)

    for (let r = 0; r < SIZE; r++) {
      const zWorld = 79 - 0.5 * r
      if (zWorld < 0 || zWorld > N_CT - 1) continue
      // Stesso profilo del cranio della serie assiale, sezionato sul piano x = x0
      const t = (zWorld - N_CT / 2) / (N_CT / 2 + 5)
      const scale = Math.sqrt(Math.max(0.05, 1 - t * t))
      const rxW = 47.5 * scale // 95 px * 0.5 mm
      const ryW = 55 * scale // 110 px * 0.5 mm
      if (Math.abs(x0) >= rxW) continue
      const halfY = ryW * Math.sqrt(1 - (x0 / rxW) * (x0 / rxW))
      const cMin = Math.round((-halfY + 64) / 0.5)
      const cMax = Math.round((halfY + 64) / 0.5)
      for (let c = Math.max(0, cMin); c <= Math.min(SIZE - 1, cMax); c++) {
        px[r * SIZE + c] = 40 // "encefalo"
      }
      // Teca cranica: bordi luminosi
      for (const c of [cMin, cMin + 1, cMax - 1, cMax]) {
        if (c >= 0 && c < SIZE) px[r * SIZE + c] = 1000
      }
      // Barra di calibrazione (y = +50 mm, z tra 20 e 60): riferimento visibile
      if (zWorld >= 20 && zWorld <= 60) {
        const cBar = Math.round((50 + 64) / 0.5)
        for (let c = cBar - 2; c <= cBar + 2; c++) px[r * SIZE + c] = 1000
      }
    }

    const sopUID = uid()
    const nome = `loc_${s + 1}.dcm`
    files.push({
      path: cartella ? [cartella, nome] : [nome],
      sopClassUID: CT_SOP,
      sopInstanceUID: sopUID,
      transferSyntaxUID: EXPLICIT_LE,
      instanceNumber: s + 1
    })
    writeDicom(join(dir, nome), CT_SOP, sopUID, [
      ...studyEls(),
      el(0x0008, 0x0016, 'UI', CT_SOP),
      el(0x0008, 0x0018, 'UI', sopUID),
      el(0x0008, 0x0060, 'CS', 'CT'),
      el(0x0008, 0x103e, 'LO', 'Localizer sagittale'),
      el(0x0018, 0x0050, 'DS', '10.0'),
      el(0x0020, 0x000e, 'UI', seriesUID),
      el(0x0020, 0x0011, 'IS', '1'),
      el(0x0020, 0x0013, 'IS', String(s + 1)),
      el(0x0020, 0x0032, 'DS', `${x0.toFixed(1)}\\-64.0\\79.0`),
      el(0x0020, 0x0037, 'DS', '0\\1\\0\\0\\0\\-1'),
      el(0x0020, 0x0052, 'UI', forUID),
      el(0x0028, 0x0002, 'US', 1),
      el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      el(0x0028, 0x0010, 'US', SIZE),
      el(0x0028, 0x0011, 'US', SIZE),
      el(0x0028, 0x0030, 'DS', '0.5\\0.5'),
      el(0x0028, 0x0100, 'US', 16),
      el(0x0028, 0x0101, 'US', 16),
      el(0x0028, 0x0102, 'US', 15),
      el(0x0028, 0x0103, 'US', 1),
      el(0x0028, 0x1050, 'DS', '40'),
      el(0x0028, 0x1051, 'DS', '400'),
      el(0x0028, 0x1052, 'DS', '0'),
      el(0x0028, 0x1053, 'DS', '1'),
      el(0x7fe0, 0x0010, 'OW', new Uint8Array(px.buffer))
    ])
  }
  console.log(`Localizer: 3 slice in ${dir}`)
  return { uid: seriesUID, number: 1, modality: 'CT', files }
}

// ---------- Teleradiografia CR con "scoliosi" ----------
function makeCrImage(dir, studyEls, cartella) {
  const seriesUID = uid()
  mkdirSync(dir, { recursive: true })

  const W = 512
  const H = 1024
  const px = new Uint16Array(W * H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // fondo "tessuti molli" con vignettatura
      const d = Math.abs(x - 256) / 256
      px[y * W + x] = 250 + Math.round(120 * (1 - d))
    }
  }

  // Colonna curva: 17 "vertebre" lungo una curva scoliotica
  for (let i = 0; i < 17; i++) {
    const cy = 80 + i * 52
    const cx = 256 + Math.round(90 * Math.sin((i / 16) * Math.PI * 1.6 - 0.4))
    const vw = 46
    const vh = 20
    for (let y = cy - vh; y <= cy + vh; y++) {
      for (let x = cx - vw; x <= cx + vw; x++) {
        if (x >= 0 && x < W && y >= 0 && y < H) {
          px[y * W + x] = 1600
          // peduncoli più densi ai bordi
          if (Math.abs(x - cx) > vw - 10) px[y * W + x] = 2000
        }
      }
    }
  }

  const sopUID = uid()
  const nome = 'cr_rachide.dcm'
  writeDicom(join(dir, nome), CR_SOP, sopUID, [
    ...studyEls(),
    el(0x0008, 0x0016, 'UI', CR_SOP),
    el(0x0008, 0x0018, 'UI', sopUID),
    el(0x0008, 0x0060, 'CS', 'CR'),
    el(0x0008, 0x103e, 'LO', 'Teleradiografia rachide in toto'),
    el(0x0018, 0x1164, 'DS', '0.5\\0.5'),
    el(0x0020, 0x000e, 'UI', seriesUID),
    el(0x0020, 0x0011, 'IS', '1'),
    el(0x0020, 0x0013, 'IS', '1'),
    el(0x0028, 0x0002, 'US', 1),
    el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    el(0x0028, 0x0010, 'US', H),
    el(0x0028, 0x0011, 'US', W),
    el(0x0028, 0x0100, 'US', 16),
    el(0x0028, 0x0101, 'US', 12),
    el(0x0028, 0x0102, 'US', 11),
    el(0x0028, 0x0103, 'US', 0),
    el(0x0028, 0x1050, 'DS', '900'),
    el(0x0028, 0x1051, 'DS', '2200'),
    el(0x7fe0, 0x0010, 'OW', new Uint8Array(px.buffer))
  ])
  console.log(`CR: 1 immagine in ${dir}`)
  return {
    uid: seriesUID,
    number: 1,
    modality: 'CR',
    files: [
      {
        path: cartella ? [cartella, nome] : [nome],
        sopClassUID: CR_SOP,
        sopInstanceUID: sopUID,
        transferSyntaxUID: EXPLICIT_LE,
        instanceNumber: 1
      }
    ]
  }
}

// ---------- Serie "senza header" (simula un CD non conforme, per il pulsante "Apri CD") ----------
function makeHeaderlessSeries(dir) {
  mkdirSync(dir, { recursive: true })
  const studyUID = uid()
  const seriesUID = uid()
  const forUID = uid()
  const N = 4
  const SIZE = 64

  for (let z = 0; z < N; z++) {
    const px = new Int16Array(SIZE * SIZE).fill(-1000)
    for (let y = 20; y < 44; y++) {
      for (let x = 20; x < 44; x++) px[y * SIZE + x] = 40 + z * 10
    }

    const sopUID = uid()
    writeDicomHeaderless(join(dir, `hl_${String(z + 1).padStart(3, '0')}.dcm`), [
      el(0x0008, 0x0016, 'UI', CT_SOP),
      el(0x0008, 0x0018, 'UI', sopUID),
      el(0x0008, 0x0020, 'DA', '20260810'),
      el(0x0008, 0x0030, 'TM', '090000'),
      el(0x0008, 0x0050, 'SH', 'ACC900'),
      el(0x0008, 0x0060, 'CS', 'CT'),
      el(0x0008, 0x103e, 'LO', 'CD non conforme senza header'),
      el(0x0010, 0x0010, 'PN', patient.name),
      el(0x0010, 0x0020, 'LO', patient.id),
      el(0x0010, 0x0030, 'DA', '19700101'),
      el(0x0010, 0x0040, 'CS', 'M'),
      el(0x0018, 0x0050, 'DS', '5.0'),
      el(0x0020, 0x000d, 'UI', studyUID),
      el(0x0020, 0x000e, 'UI', seriesUID),
      el(0x0020, 0x0010, 'SH', '1'),
      el(0x0020, 0x0011, 'IS', '9'),
      el(0x0020, 0x0013, 'IS', String(z + 1)),
      el(0x0020, 0x0032, 'DS', `-16.0\\-16.0\\${(z * 5.0).toFixed(1)}`),
      el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
      el(0x0020, 0x0052, 'UI', forUID),
      el(0x0028, 0x0002, 'US', 1),
      el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      el(0x0028, 0x0010, 'US', SIZE),
      el(0x0028, 0x0011, 'US', SIZE),
      el(0x0028, 0x0030, 'DS', '1.0\\1.0'),
      el(0x0028, 0x0100, 'US', 16),
      el(0x0028, 0x0101, 'US', 16),
      el(0x0028, 0x0102, 'US', 15),
      el(0x0028, 0x0103, 'US', 1),
      el(0x0028, 0x1050, 'DS', '40'),
      el(0x0028, 0x1051, 'DS', '400'),
      el(0x0028, 0x1052, 'DS', '0'),
      el(0x0028, 0x1053, 'DS', '1'),
      el(0x7fe0, 0x0010, 'OW', new Uint8Array(px.buffer))
    ])
  }
  console.log(`Headerless: ${N} slice in ${dir}`)
}

// ---------- Referti incapsulati ----------
// Un PDF di una pagina scritto a mano — nessuna libreria, la tabella xref si calcola qui — dentro
// un Encapsulated PDF Storage (SOP Class .104.1) con i tag dello studio, titolo (0042,0010), data
// del contenuto (0008,0023) e MIME (0042,0012). Il MIME segue il documento nell'ordine dei tag,
// come in un file vero. La lunghezza del PDF è pari: (0042,0011) è un OB e un valore dispari
// andrebbe riempito con un NUL.
function buildPdf(righe) {
  const testo = [
    'BT /F1 22 Tf 60 760 Td (' + righe[0] + ') Tj ET',
    ...righe.slice(1).map((r, i) => 'BT /F1 13 Tf 60 ' + (715 - i * 22) + ' Td (' + r + ') Tj ET'),
    '0.2 0.4 0.8 RG 2 w 60 740 m 535 740 l S',
    '0.9 0.93 0.98 rg 60 330 475 120 re f'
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

function makeDocumento(dir, studyEls, { cartella, nome, classe = PDF_SOP, titolo, contentDate, contenuto, mime = 'application/pdf', seriesNumber = '90' }) {
  mkdirSync(dir, { recursive: true })
  const seriesUID = uid()
  const sopUID = uid()
  writeDicom(join(dir, nome), classe, sopUID, [
    ...studyEls(),
    el(0x0008, 0x0016, 'UI', classe),
    el(0x0008, 0x0018, 'UI', sopUID),
    el(0x0008, 0x0023, 'DA', contentDate),
    el(0x0008, 0x0033, 'TM', '130000'),
    el(0x0008, 0x0060, 'CS', 'DOC'),
    el(0x0020, 0x000e, 'UI', seriesUID),
    el(0x0020, 0x0011, 'IS', seriesNumber),
    el(0x0020, 0x0013, 'IS', '1'),
    el(0x0042, 0x0010, 'ST', titolo),
    el(0x0042, 0x0011, 'OB', contenuto),
    el(0x0042, 0x0012, 'LO', mime)
  ])
  console.log(`Documento ${mime}: ${contenuto.length} byte in ${join(dir, nome)}`)
  return {
    uid: seriesUID,
    number: Number(seriesNumber),
    modality: 'DOC',
    files: [
      {
        path: cartella ? [cartella, nome] : [nome],
        recordType: 'ENCAP DOC',
        sopClassUID: classe,
        sopInstanceUID: sopUID,
        transferSyntaxUID: EXPLICIT_LE,
        documentTitle: titolo,
        mimeType: mime,
        contentDate
      }
    ]
  }
}

// ---------- Studi ----------
const patient = { name: 'FANTOCCIO^TEST', id: 'TEST001' }

function studyElsFor(studyUID, { date, accession, description }) {
  return () => [
    el(0x0008, 0x0020, 'DA', date),
    el(0x0008, 0x0030, 'TM', '120000'),
    el(0x0008, 0x0050, 'SH', accession),
    el(0x0008, 0x1030, 'LO', description),
    el(0x0010, 0x0010, 'PN', patient.name),
    el(0x0010, 0x0020, 'LO', patient.id),
    el(0x0010, 0x0030, 'DA', '19700101'),
    el(0x0010, 0x0040, 'CS', 'M'),
    el(0x0020, 0x000d, 'UI', studyUID),
    el(0x0020, 0x0010, 'SH', '1')
  ]
}

// Studio principale (testdata/): CT assiale + localizer sagittale (stesso FoR) + CR
const studyUID = uid()
const forUID = uid()
const studyEls = studyElsFor(studyUID, {
  date: '20260716',
  accession: 'ACC001',
  description: 'Studio fantoccio di verifica'
})
mkdirSync(OUT, { recursive: true })
const serieCt = makeCtSeries(join(OUT, 'CT_TESTA'), forUID, studyEls, { cartella: 'CT_TESTA' })
const serieLoc = makeSagittalLocalizer(join(OUT, 'LOCALIZER_SAG'), forUID, studyEls, 'LOCALIZER_SAG')
const serieCr = makeCrImage(join(OUT, 'CR_RACHIDE'), studyEls, 'CR_RACHIDE')
// Il referto dello studio principale è **elencato** nel DICOMDIR (record ENCAP DOC, con titolo e
// data): l'autorun lo trova dal percorso rapido, senza che nessun file si apra.
const serieReferto = makeDocumento(join(OUT, 'REFERTO'), studyEls, {
  cartella: 'REFERTO',
  nome: 'referto_pdf.dcm',
  titolo: 'Referto TC cranio (dati di prova)',
  contentDate: '20260717',
  contenuto: buildPdf(['REFERTO DI PROVA', 'Studio fantoccio di verifica', 'TC cranio senza mezzo di contrasto', 'Dati sintetici: nessun paziente reale.'])
})

// DICOMDIR dello studio principale: senza, il percorso rapido (la lettura del solo indice)
// non verrebbe mai esercitato sui dati sintetici, e resterebbe collaudato solo sui due CD
// reali — cioè su due dischi, a mano, una volta ogni tanto.
// Il DICOMDIR è **esatto**: il caso del file referenziato e assente sta in `npm run test:scan`,
// dove si può affermare il conteggio esatto degli illeggibili invece di leggerlo in un log.
writeFileSync(
  join(OUT, 'DICOMDIR'),
  buildDicomdir({
    fileSetId: 'FANTOCCIO',
    patients: [
      {
        name: patient.name,
        id: patient.id,
        birthDate: '19700101',
        sex: 'M',
        studies: [
          {
            uid: studyUID,
            date: '20260716',
            time: '120000',
            accession: 'ACC001',
            description: 'Studio fantoccio di verifica',
            id: '1',
            series: [serieLoc, serieCt, serieCr, serieReferto]
          }
        ]
      }
    ]
  })
)
console.log(`DICOMDIR: ${serieLoc.files.length + serieCt.files.length + serieCr.files.length} immagini e 1 referto referenziati in ${OUT}`)
console.log('Dataset di test pronto in', OUT)

// Studio di controllo (testdata2/): stesso paziente, data e FoR diversi, 20 slice.
// Serve al test del multi-studio (confronto pre/post).
const OUT2 = join(import.meta.dirname, '..', 'testdata2')
const studyUID2 = uid()
const forUID2 = uid()
const studyEls2 = studyElsFor(studyUID2, {
  date: '20260718',
  accession: 'ACC002',
  description: 'Studio fantoccio di controllo'
})
mkdirSync(OUT2, { recursive: true })
// Lo studio di controllo resta **senza** DICOMDIR di proposito: aprendo le due cartelle in
// sequenza l'autorun esercita nella stessa sessione tutte e due le vie, il percorso rapido e la
// scansione completa, e verifica che l'indice risultante sia lo stesso oggetto per entrambe.
makeCtSeries(join(OUT2, 'CT_TESTA_CONTROLLO'), forUID2, studyEls2, {
  n: 20,
  desc: 'CT cranio controllo 1mm',
  lesionR: 12
})
// Serie a strato spesso: 10 slice a 4 mm su pixel da 0.5 mm, rapporto 8:1 e
// sotto le 12 slice — con la politica precedente era rifiutata, ora è MPR **grezza**
// (`mprQuality: 'coarse'`) e l'autorun la esercita nel passo MPR-GREZZA. Dieci slice e non
// undici: i passi che cercano "la volumetrica" con `imageIds.length > 10` devono continuare a
// trovare la serie da 20.
makeCtSeries(join(OUT2, 'CT_TESTA_SPESSA'), forUID2, studyEls2, {
  n: 10,
  desc: 'CT cranio strato spesso 4mm',
  seriesNumber: '3',
  lesionR: 12,
  cartella: 'CT_TESTA_SPESSA',
  step: 4.0
})
// Referti dello studio di controllo: il PDF si trova dall'header (scansione completa), il CDA è il
// controllo negativo — Encapsulated CDA Storage, lasciato fuori perché entrano solo i PDF: non deve
// comparire da nessuna parte.
makeDocumento(join(OUT2, 'REFERTO_PDF'), studyEls2, {
  cartella: 'REFERTO_PDF',
  nome: 'referto_pdf.dcm',
  titolo: 'Referto di controllo (dati di prova)',
  contentDate: '20260719',
  contenuto: buildPdf(['REFERTO DI CONTROLLO', 'Studio fantoccio di controllo', 'TC cranio di controllo a due giorni', 'Dati sintetici: nessun paziente reale.'])
})
makeDocumento(join(OUT2, 'REFERTO_CDA'), studyEls2, {
  cartella: 'REFERTO_CDA',
  nome: 'referto_cda.dcm',
  classe: CDA_SOP,
  mime: 'text/xml',
  titolo: 'CDA di prova (non deve comparire)',
  contentDate: '20260719',
  seriesNumber: '91',
  contenuto: Buffer.from('<?xml version="1.0"?>\n<ClinicalDocument xmlns="urn:hl7-org:v3"><title>CDA di prova</title></ClinicalDocument>\n', 'latin1')
})
console.log('Dataset di controllo pronto in', OUT2, '(senza DICOMDIR: esercita la scansione completa)')

// Cartella "CD non conforme" (testdata-headerless/): stessa forma di un disco reale privo
// di preambolo Part10, per il collaudo del pulsante "Apri CD" e del fallback senza header.
const OUT3 = join(import.meta.dirname, '..', 'testdata-headerless')
makeHeaderlessSeries(OUT3)
console.log('Dataset senza header pronto in', OUT3)

// ---------- Due "CD" con gli stessi nomi di file (passo DISCO-CAMBIATO dell'autorun) ----------
// Due dischi di pazienti diversi con i nomi generici di molti masterizzatori
// (`DICOM/P1/ST1/SE1/I1`…) aperti uno dopo l'altro nello stesso lettore. Il disco
// A ha immagini 320×320, il B 224×224 — le misure di un caso reale riprodotto — così l'autorun
// riconosce dalle sole dimensioni quale disco sta mostrando. Il "lettore" è il collegamento
// simbolico `testdata-disco/lettore`, che l'autorun fa puntare ad A o a B.
function makeDisco(dir, { size, name, id, desc, figura }) {
  const cartella = join(dir, 'DICOM', 'P1', 'ST1', 'SE1')
  mkdirSync(cartella, { recursive: true })
  const studyUID = uid()
  const seriesUID = uid()
  const forUID = uid()
  const N = 4
  for (let z = 0; z < N; z++) {
    const px = new Int16Array(size * size).fill(-1000)
    const c = size / 2
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // A: un quadrato pieno; B: un anello. Riconoscibili a vista negli screenshot.
        const dentro =
          figura === 'quadrato'
            ? Math.abs(x - c) < size * 0.3 && Math.abs(y - c) < size * 0.3
            : Math.abs(Math.hypot(x - c, y - c) - size * 0.3) < size * 0.06
        if (dentro) px[y * size + x] = 60 + z * 20
      }
    }
    const sopUID = uid()
    writeDicom(join(cartella, `I${z + 1}`), CT_SOP, sopUID, [
      el(0x0008, 0x0016, 'UI', CT_SOP),
      el(0x0008, 0x0018, 'UI', sopUID),
      el(0x0008, 0x0020, 'DA', '20260925'),
      el(0x0008, 0x0030, 'TM', '100000'),
      el(0x0008, 0x0050, 'SH', `ACC-${id}`),
      el(0x0008, 0x0060, 'CS', 'CT'),
      el(0x0008, 0x1030, 'LO', `Disco ${id}`),
      el(0x0008, 0x103e, 'LO', desc),
      el(0x0010, 0x0010, 'PN', name),
      el(0x0010, 0x0020, 'LO', id),
      el(0x0010, 0x0030, 'DA', '19700101'),
      el(0x0010, 0x0040, 'CS', 'F'),
      el(0x0018, 0x0050, 'DS', '5.0'),
      el(0x0020, 0x000d, 'UI', studyUID),
      el(0x0020, 0x000e, 'UI', seriesUID),
      el(0x0020, 0x0010, 'SH', '1'),
      el(0x0020, 0x0011, 'IS', '2'),
      el(0x0020, 0x0013, 'IS', String(z + 1)),
      el(0x0020, 0x0032, 'DS', `${-size / 4}\\${-size / 4}\\${(z * 5.0).toFixed(1)}`),
      el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
      el(0x0020, 0x0052, 'UI', forUID),
      el(0x0028, 0x0002, 'US', 1),
      el(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      el(0x0028, 0x0010, 'US', size),
      el(0x0028, 0x0011, 'US', size),
      el(0x0028, 0x0030, 'DS', '0.5\\0.5'),
      el(0x0028, 0x0100, 'US', 16),
      el(0x0028, 0x0101, 'US', 16),
      el(0x0028, 0x0102, 'US', 15),
      el(0x0028, 0x0103, 'US', 1),
      el(0x0028, 0x1050, 'DS', '40'),
      el(0x0028, 0x1051, 'DS', '400'),
      el(0x0028, 0x1052, 'DS', '0'),
      el(0x0028, 0x1053, 'DS', '1'),
      el(0x7fe0, 0x0010, 'OW', new Uint8Array(px.buffer))
    ])
  }
  console.log(`Disco ${id}: ${N} immagini ${size}×${size} in ${dir}`)
}

const OUT4 = join(import.meta.dirname, '..', 'testdata-disco')
makeDisco(join(OUT4, 'A'), { size: 320, name: 'DISCO^A', id: 'A', desc: 'Disco A 320', figura: 'quadrato' })
makeDisco(join(OUT4, 'B'), { size: 224, name: 'DISCO^B', id: 'B', desc: 'Disco B 224', figura: 'anello' })
console.log('Dischi con gli stessi nomi di file pronti in', OUT4, '(il lettore lo crea l\'autorun)')
