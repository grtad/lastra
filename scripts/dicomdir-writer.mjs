// Scrittura di un DICOMDIR sintetico (PS3.10 §8.6). Serve a due cose:
//  - `make-test-dicom.mjs`, per dare a testdata/ un indice vero, così l'autorun esercita il
//    percorso rapido sui dati sintetici invece che solo sui CD reali;
//  - `test-dicomdir.ts`, come oracolo del parser: si scrive un albero noto e si verifica che
//    quello riletto sia lo stesso.
//
// Il punto delicato — ed è il motivo per cui questo file esiste invece di un DICOMDIR salvato
// una volta e committato — è che la gerarchia di un DICOMDIR sta negli **offset di byte**
// (0004,1400 record successivo, 0004,1420 primo figlio), non nell'ordine dei record. Poterli
// scrivere a piacere permette di provare l'unica cosa che i due dischi reali non provano: che
// il parser segua gli offset e non l'ordine (`ordineFisico` qui sotto).
//
// Explicit VR Little Endian, come vuole lo standard per il DICOMDIR.

const MEDIA_STORAGE_DIRECTORY = '1.2.840.10008.1.3.10'
const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const ITEM_TAG = 0xfffee000

function encodeValue(vr, value) {
  if (vr === 'US') {
    const b = Buffer.alloc(2)
    b.writeUInt16LE(value)
    return b
  }
  if (vr === 'UL') {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(value >>> 0)
    return b
  }
  if (vr === 'OB') {
    const b = Buffer.from(value)
    return b.length % 2 === 0 ? b : Buffer.concat([b, Buffer.from([0])])
  }
  let s = String(value)
  if (s.length % 2 === 1) s += vr === 'UI' ? '\0' : ' '
  return Buffer.from(s, 'latin1')
}

/** Elemento in Explicit VR LE. OB usa la forma lunga, tutti gli altri VR qui usati la corta. */
function encodeElement(group, element, vr, value) {
  const val = encodeValue(vr, value)
  if (vr === 'OB' || vr === 'OW' || vr === 'SQ' || vr === 'UN') {
    const head = Buffer.alloc(12)
    head.writeUInt16LE(group, 0)
    head.writeUInt16LE(element, 2)
    head.write(vr, 4, 2, 'latin1')
    head.writeUInt16LE(0, 6)
    head.writeUInt32LE(val.length, 8)
    return Buffer.concat([head, val])
  }
  const head = Buffer.alloc(8)
  head.writeUInt16LE(group, 0)
  head.writeUInt16LE(element, 2)
  head.write(vr, 4, 2, 'latin1')
  head.writeUInt16LE(val.length, 6)
  return Buffer.concat([head, val])
}

function el(group, element, vr, value) {
  return { group, element, vr, value }
}

function encodeAll(elements) {
  const sorted = [...elements].sort((a, b) => a.group - b.group || a.element - b.element)
  return Buffer.concat(sorted.map((e) => encodeElement(e.group, e.element, e.vr, e.value)))
}

/** Elementi comuni a ogni record di direttorio; next e child si riempiono dopo, con gli offset. */
function recordElements(type, next, child, inUse, extra) {
  return [
    el(0x0004, 0x1400, 'UL', next),
    el(0x0004, 0x1410, 'US', inUse),
    el(0x0004, 0x1420, 'UL', child),
    el(0x0004, 0x1430, 'CS', type),
    ...extra
  ]
}

/**
 * Costruisce un DICOMDIR.
 *
 * `fileset` = { fileSetId, patients: [{ name, id, birthDate, sex, studies: [
 *   { uid, date, time, accession, description, id, series: [
 *     { uid, number, modality, files: [
 *       { path: ['DICOM','IM0001'], sopClassUID, sopInstanceUID, transferSyntaxUID,
 *         instanceNumber, recordType, inUse,
 *         documentTitle, mimeType, contentDate (solo per recordType 'ENCAP DOC') } ] } ] } ] }] }
 *
 * `opzioni.ordineFisico` riordina i record **nel file** lasciando intatti gli offset: serve a
 * verificare che il parser segua la gerarchia vera e non l'ordine di scrittura.
 * 'albero' (di serie) li scrive nell'ordine gerarchico, 'inverso' li ribalta.
 */
export function buildDicomdir(fileset, opzioni = {}) {
  const records = []
  /** Aggiunge un record e restituisce il suo indice; next e child si legano dopo. */
  const push = (type, extra, inUse = 0xffff) => {
    records.push({ type, extra, inUse, next: 0, child: 0 })
    return records.length - 1
  }
  /** Lega una lista di fratelli: ognuno punta al successivo, l'ultimo a 0. */
  const lega = (indici) => {
    for (let i = 0; i < indici.length - 1; i++) records[indici[i]].nextIndex = indici[i + 1]
  }

  const patientIdx = []
  for (const p of fileset.patients) {
    const pi = push('PATIENT', [
      ...(p.name === undefined ? [] : [el(0x0010, 0x0010, 'PN', p.name)]),
      ...(p.id === undefined ? [] : [el(0x0010, 0x0020, 'LO', p.id)]),
      ...(p.birthDate === undefined ? [] : [el(0x0010, 0x0030, 'DA', p.birthDate)]),
      ...(p.sex === undefined ? [] : [el(0x0010, 0x0040, 'CS', p.sex)])
    ])
    patientIdx.push(pi)

    const studyIdx = []
    for (const st of p.studies ?? []) {
      const si = push('STUDY', [
        ...(st.date === undefined ? [] : [el(0x0008, 0x0020, 'DA', st.date)]),
        ...(st.time === undefined ? [] : [el(0x0008, 0x0030, 'TM', st.time)]),
        ...(st.accession === undefined ? [] : [el(0x0008, 0x0050, 'SH', st.accession)]),
        ...(st.description === undefined ? [] : [el(0x0008, 0x1030, 'LO', st.description)]),
        ...(st.uid === undefined ? [] : [el(0x0020, 0x000d, 'UI', st.uid)]),
        ...(st.id === undefined ? [] : [el(0x0020, 0x0010, 'SH', st.id)])
      ])
      studyIdx.push(si)

      const seriesIdx = []
      for (const se of st.series ?? []) {
        const sei = push('SERIES', [
          ...(se.modality === undefined ? [] : [el(0x0008, 0x0060, 'CS', se.modality)]),
          ...(se.uid === undefined ? [] : [el(0x0020, 0x000e, 'UI', se.uid)]),
          ...(se.number === undefined ? [] : [el(0x0020, 0x0011, 'IS', String(se.number))])
        ])
        seriesIdx.push(sei)

        const fileIdx = []
        for (const f of se.files ?? []) {
          const fi = push(
            f.recordType ?? 'IMAGE',
            [
              ...(f.path === undefined ? [] : [el(0x0004, 0x1500, 'CS', f.path.join('\\'))]),
              ...(f.sopClassUID === undefined ? [] : [el(0x0004, 0x1510, 'UI', f.sopClassUID)]),
              ...(f.sopInstanceUID === undefined ? [] : [el(0x0004, 0x1511, 'UI', f.sopInstanceUID)]),
              ...(f.transferSyntaxUID === undefined
                ? []
                : [el(0x0004, 0x1512, 'UI', f.transferSyntaxUID)]),
              ...(f.instanceNumber === undefined
                ? []
                : [el(0x0020, 0x0013, 'IS', String(f.instanceNumber))]),
              // Record ENCAP DOC (PS3.3 F.5.31): titolo, tipo MIME e data del contenuto.
              ...(f.documentTitle === undefined ? [] : [el(0x0042, 0x0010, 'ST', f.documentTitle)]),
              ...(f.mimeType === undefined ? [] : [el(0x0042, 0x0012, 'LO', f.mimeType)]),
              ...(f.contentDate === undefined ? [] : [el(0x0008, 0x0023, 'DA', f.contentDate)])
            ],
            f.inUse ?? 0xffff
          )
          fileIdx.push(fi)
        }
        lega(fileIdx)
        if (fileIdx.length > 0) records[sei].childIndex = fileIdx[0]
      }
      lega(seriesIdx)
      if (seriesIdx.length > 0) records[si].childIndex = seriesIdx[0]
    }
    lega(studyIdx)
    if (studyIdx.length > 0) records[pi].childIndex = studyIdx[0]
  }
  lega(patientIdx)

  // Ordine fisico dei record nel file. Cambiarlo non cambia l'albero: è esattamente ciò che
  // il parser deve dimostrare di aver capito.
  let ordine = records.map((_, i) => i)
  if (opzioni.ordineFisico === 'inverso') ordine = ordine.reverse()

  // Testa del file: preambolo, meta, e i quattro elementi che precedono la sequenza. Le
  // dimensioni non dipendono dagli offset (UL è sempre 4 byte), quindi si possono calcolare
  // una volta sola e poi riempire i valori veri.
  const sopInstanceUID = fileset.sopInstanceUID ?? '1.2.826.0.1.3680043.9999.999.1'
  const metaElements = [
    el(0x0002, 0x0002, 'UI', MEDIA_STORAGE_DIRECTORY),
    el(0x0002, 0x0003, 'UI', sopInstanceUID),
    el(0x0002, 0x0010, 'UI', EXPLICIT_LE)
  ].map((e) => encodeElement(e.group, e.element, e.vr, e.value))
  const metaLength = metaElements.reduce((a, b) => a + b.length, 0)
  const groupLength = encodeElement(0x0002, 0x0000, 'UL', metaLength)
  const preamble = Buffer.alloc(132)
  preamble.write('DICM', 128, 'latin1')
  const head = Buffer.concat([preamble, groupLength, ...metaElements])

  const bodyDi = (i, next, child) =>
    encodeAll(recordElements(records[i].type, next, child, records[i].inUse, records[i].extra))

  // Primo giro: solo per le dimensioni (con offset a zero), da cui le posizioni di ogni item.
  const dimensioni = records.map((_, i) => 8 + bodyDi(i, 0, 0).length)

  const preSeq = encodeAll([
    el(0x0004, 0x1130, 'CS', fileset.fileSetId ?? 'TESTFS'),
    el(0x0004, 0x1200, 'UL', 0),
    el(0x0004, 0x1202, 'UL', 0),
    el(0x0004, 0x1212, 'US', 0)
  ])
  const seqContentStart = head.length + preSeq.length + 12

  const offset = new Array(records.length).fill(0)
  let pos = seqContentStart
  for (const i of ordine) {
    offset[i] = pos
    pos += dimensioni[i]
  }

  // Secondo giro: gli offset veri dentro i record.
  const items = []
  for (const i of ordine) {
    const next = records[i].nextIndex === undefined ? 0 : offset[records[i].nextIndex]
    const child = records[i].childIndex === undefined ? 0 : offset[records[i].childIndex]
    const body = bodyDi(i, next, child)
    const item = Buffer.alloc(8)
    item.writeUInt16LE(ITEM_TAG >>> 16, 0)
    item.writeUInt16LE(ITEM_TAG & 0xffff, 2)
    item.writeUInt32LE(body.length, 4)
    items.push(Buffer.concat([item, body]))
  }
  const seqContent = Buffer.concat(items)

  const primo = patientIdx.length > 0 ? offset[patientIdx[0]] : 0
  const ultimo = patientIdx.length > 0 ? offset[patientIdx[patientIdx.length - 1]] : 0
  const preSeqVero = encodeAll([
    el(0x0004, 0x1130, 'CS', fileset.fileSetId ?? 'TESTFS'),
    el(0x0004, 0x1200, 'UL', opzioni.rootOffset ?? primo),
    el(0x0004, 0x1202, 'UL', ultimo),
    el(0x0004, 0x1212, 'US', 0)
  ])
  const seqHead = Buffer.alloc(12)
  seqHead.writeUInt16LE(0x0004, 0)
  seqHead.writeUInt16LE(0x1220, 2)
  seqHead.write('SQ', 4, 2, 'latin1')
  seqHead.writeUInt16LE(0, 6)
  seqHead.writeUInt32LE(seqContent.length, 8)

  return Buffer.concat([head, preSeqVero, seqHead, seqContent])
}
