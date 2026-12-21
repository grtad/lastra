// Genera uno studio DICOM sintetico grande (≈680 slice su 5 serie) per il collaudo del
// caricamento progressivo. Stessa codifica di scripts/make-test-dicom.mjs (Part-10, Explicit VR
// Little Endian, nessuna dipendenza esterna), immagini piccole: qui non serve un fantoccio
// riconoscibile, serve **numero di file**, perché su un lettore ottico il costo è quello.
//
// La destinazione predefinita sta sotto /private/tmp e NON dentro il repository: se il progetto
// sta in una cartella sincronizzata (iCloud Drive), centinaia di file verrebbero sincronizzati uno a uno.
// Uso:  node scripts/make-big-study.mjs [cartella]
//
// Con `--volumi [n1,n2,…] [cartella]` genera invece uno studio per ogni volume, una sola serie assiale
// di n immagini 512×512 a 16 bit (di serie 1500, 2500, 4000: 0,75, 1,25 e 2 GB in memoria), per la prova su
// Windows del tetto delle immagini (memoria del processo, texture della scheda video, primo volume grigio). Sono
// gigabyte: la cartella predefinita è `/private/tmp/lastra-volumi`, mai il repository.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const VOLUMI = process.argv[2] === '--volumi'
const argVolumi = VOLUMI && /^[\d,]+$/.test(process.argv[3] ?? '') ? process.argv[3] : undefined
const OUT = VOLUMI
  ? (process.argv[argVolumi ? 4 : 3] ?? '/private/tmp/lastra-volumi')
  : (process.argv[2] ?? process.env.DVIEW_BIG_DIR ?? '/private/tmp/dicomviewer-bigstudy')

const UID_ROOT = '1.2.826.0.1.3680043.9999.8'
let uidCounter = 0
const uid = () => `${UID_ROOT}.${++uidCounter}`

const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const CT_SOP = '1.2.840.10008.5.1.4.1.1.2'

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

function writeDicom(filePath, sopInstanceUID, dataElements) {
  const metaElements = [
    el(0x0002, 0x0001, 'OB', Buffer.from([0x00, 0x01])),
    el(0x0002, 0x0002, 'UI', CT_SOP),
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

let patient = { name: 'PROGRESSIVO^TEST', id: 'BIG001' }
let studyUID = uid()
let forUID = uid()
let studyDesc = 'Studio grande per caricamento progressivo'

function studyEls() {
  return [
    el(0x0008, 0x0020, 'DA', '20260824'),
    el(0x0008, 0x0030, 'TM', '101500'),
    el(0x0008, 0x0050, 'SH', 'ACC-BIG'),
    el(0x0008, 0x1030, 'LO', studyDesc),
    el(0x0010, 0x0010, 'PN', patient.name),
    el(0x0010, 0x0020, 'LO', patient.id),
    el(0x0010, 0x0030, 'DA', '19700101'),
    el(0x0010, 0x0040, 'CS', 'M'),
    el(0x0020, 0x000d, 'UI', studyUID),
    el(0x0020, 0x0010, 'SH', '1')
  ]
}

let SIZE = 96 // 96×96 a 16 bit = 18 KB per slice: leggere, ma vere immagini

/**
 * Una serie assiale. `z0` sposta la serie lungo l'asse per non far coincidere le geometrie
 * (le repere di livello e l'MPR devono restare sensati), `step` è la spaziatura fra slice:
 * con step 1.0 mm e pixel da 0.5 mm l'anisotropia è 2 e la serie prende il badge MPR;
 * con step 8.0 mm no, ed è il caso che deve restare escluso.
 */
function makeSeries(dir, { n, desc, seriesNumber, step = 1.0, z0 = 0 }) {
  mkdirSync(dir, { recursive: true })
  const seriesUID = uid()
  for (let z = 0; z < n; z++) {
    const px = new Int16Array(SIZE * SIZE).fill(-1000)
    const raggio = 34 + 6 * Math.sin((z / Math.max(1, n - 1)) * Math.PI)
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const dx = x - SIZE / 2
        const dy = y - SIZE / 2
        const r = Math.sqrt(dx * dx + dy * dy)
        if (r <= raggio) px[y * SIZE + x] = r > raggio - 4 ? 900 : 45
      }
    }
    // Barra chiara che scorre con l'indice: rende visibile a colpo d'occhio, su uno screenshot,
    // se il viewport mostra ancora la stessa slice di prima o è saltato altrove.
    const riga = 6 + (z % (SIZE - 12))
    for (let x = 10; x < SIZE - 10; x++) px[riga * SIZE + x] = 1400

    const sopUID = uid()
    const zPos = z0 + z * step
    writeDicom(join(dir, `IM${String(z + 1).padStart(5, '0')}.dcm`), sopUID, [
      ...studyEls(),
      el(0x0008, 0x0016, 'UI', CT_SOP),
      el(0x0008, 0x0018, 'UI', sopUID),
      el(0x0008, 0x0060, 'CS', 'CT'),
      el(0x0008, 0x103e, 'LO', desc),
      el(0x0018, 0x0050, 'DS', step.toFixed(1)),
      el(0x0018, 0x0088, 'DS', step.toFixed(1)),
      el(0x0020, 0x000e, 'UI', seriesUID),
      el(0x0020, 0x0011, 'IS', String(seriesNumber)),
      el(0x0020, 0x0013, 'IS', String(z + 1)),
      el(0x0020, 0x0032, 'DS', `${(-SIZE / 4).toFixed(1)}\\${(-SIZE / 4).toFixed(1)}\\${zPos.toFixed(1)}`),
      el(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
      el(0x0020, 0x0052, 'UI', forUID),
      el(0x0020, 0x1041, 'DS', zPos.toFixed(1)),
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
  console.log(`  ${desc}: ${n} slice in ${dir}`)
  return n
}

// La cartella si ricrea da zero: una generazione precedente con altri UID lascerebbe due studi
// invece di uno, e il collaudo conterebbe serie che non si aspetta.
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

if (VOLUMI) {
  SIZE = 512
  const numeri = (argVolumi ?? '1500,2500,4000').split(',').map(Number).filter((n) => n > 0)
  for (const n of numeri) {
    patient = { name: `VOLUME^${n}`, id: `VOL${n}` }
    studyUID = uid()
    forUID = uid()
    studyDesc = `Volume sintetico di ${n} immagini 512x512`
    makeSeries(join(OUT, `VOL${n}`, 'SER001_ASSIALE'), { n, desc: `CT assiale ${n} immagini`, seriesNumber: 1, step: 0.5 })
  }
  console.log(`Volumi pronti in ${OUT}: ${numeri.join(', ')} immagini 512×512, uno studio per cartella`)
  process.exit(0)
}

let totale = 0
// Serie 1: pochi piani, passo largo → nessun badge MPR. Serve al controllo che il gate MPR
// distingua "non ancora completa" da "non ricostruibile".
totale += makeSeries(join(OUT, 'SER001_SCOUT'), {
  n: 3,
  desc: 'Scout sagittale',
  seriesNumber: 1,
  step: 8.0
})
// Serie 2: la grande. È quella che si apre a metà scansione e che deve completarsi alla fine.
totale += makeSeries(join(OUT, 'SER002_ASSIALE'), {
  n: 300,
  desc: 'CT assiale 1mm',
  seriesNumber: 2,
  step: 1.0
})
totale += makeSeries(join(OUT, 'SER003_TARDIVA'), {
  n: 200,
  desc: 'CT fase tardiva 1mm',
  seriesNumber: 3,
  step: 1.0,
  z0: 400
})
totale += makeSeries(join(OUT, 'SER004_ARTERIOSA'), {
  n: 160,
  desc: 'CT fase arteriosa 1mm',
  seriesNumber: 4,
  step: 1.0,
  z0: 800
})
// Serie 5: volumetrica ma corta, così l'MPR a fine scansione si carica in fretta.
totale += makeSeries(join(OUT, 'SER005_BASSA_DOSE'), {
  n: 16,
  desc: 'CT bassa dose 1mm',
  seriesNumber: 5,
  step: 1.0,
  z0: 1200
})

console.log(`Studio grande pronto in ${OUT}: 5 serie, ${totale} immagini`)
