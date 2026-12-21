// Collaudo dello scrittore di DICOMDIR del prodotto (src/main/dicomdir-scrittura.ts) e del suo
// verificatore sui byte (src/main/dicomdir-verifica.ts), più lo script Python
// scripts/verifica-esportazione.py.
//
// Tre fonti di verità distinte, che non si guardano fra loro:
//  - il verificatore (cammino sui byte, scritto a parte);
//  - `dicom-parser`, che qui serve da lettore indipendente delle chiavi e degli offset;
//  - pydicom, nello script Python, su una cartella vera scritta in una directory temporanea.
// Le chiavi attese sono scritte qui a mano dallo standard (PS3.3 Annex F: F.5.1-F.5.4 e F.5.32),
// non lette dal codice che si collauda.
//
// I «rossi» sono costruiti alterando i **byte** di un DICOMDIR giusto, uno per guasto, e ognuno
// deve dare il suo codice d'errore. Per ogni rosso si prova anche la regola tolta
// (`disattiva: [codice]`): dove la regola era l'unica a vedere il guasto l'esito torna verde.
//
// Nessun dato di paziente vero: nomi e identificativi sono inventati.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import dicomParser from 'dicom-parser'
import { parseDicomdir } from '../src/main/dicomdir'
import {
  assemblaDicomdir,
  costruisciAlbero,
  scriviDicomdir,
  type FileScritto,
  type IngressoDicomdir,
  type ValoriFile
} from '../src/main/dicomdir-scrittura'
import {
  leggiStrutturaDicomdir,
  verificaDicomdir,
  CODICI_ERRORE,
  type AttesoDicomdir,
  type CodiceErrore,
  type RecordFisico
} from '../src/main/dicomdir-verifica'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const misure: string[] = []
function test(nome: string, fn: () => void): void {
  casi.push([nome, fn])
}
function misura(riga: string): void {
  misure.push(riga)
}

const CT = '1.2.840.10008.5.1.4.1.1.2'
const MR = '1.2.840.10008.5.1.4.1.1.4'
const PDF = '1.2.840.10008.5.1.4.1.1.104.1'
const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const FILE_SET_UID = '2.25.123456789012345678901234567890123456789'
const UID_IMPL = '2.25.987654321098765432109876543210987654321'
// Il test gira da bundle in node_modules/.cache (npm lo lancia dalla radice del progetto).
const SCRIPT_PY = path.resolve(process.cwd(), 'scripts', 'verifica-esportazione.py')

// =================================================================================================
// Un mini-scrittore di file Part10, indipendente dallo scrittore del DICOMDIR

const CAMPI: Record<string, [number, string]> = {
  patientName: [0x00100010, 'PN'],
  patientId: [0x00100020, 'LO'],
  patientBirthDate: [0x00100030, 'DA'],
  patientSex: [0x00100040, 'CS'],
  studyDate: [0x00080020, 'DA'],
  studyTime: [0x00080030, 'TM'],
  accessionNumber: [0x00080050, 'SH'],
  studyDescription: [0x00081030, 'LO'],
  studyId: [0x00200010, 'SH'],
  modality: [0x00080060, 'CS'],
  seriesNumber: [0x00200011, 'IS'],
  instanceNumber: [0x00200013, 'IS'],
  institutionName: [0x00080080, 'LO'],
  institutionAddress: [0x00080081, 'ST'],
  performingPhysiciansName: [0x00081050, 'PN'],
  contentDate: [0x00080023, 'DA'],
  contentTime: [0x00080033, 'TM'],
  documentTitle: [0x00420010, 'ST'],
  mimeType: [0x00420012, 'LO'],
  hl7InstanceIdentifier: [0x0040e001, 'ST'],
  relatedGeneralSopClassUid: [0x0008001a, 'UI'],
  rows: [0x00280010, 'US'],
  columns: [0x00280011, 'US'],
  imageType: [0x00080008, 'CS'],
  calibrationImage: [0x00500004, 'CS'],
  lossyImageCompressionRatio: [0x00282112, 'DS'],
  frameOfReferenceUid: [0x00200052, 'UI'],
  synchronizationFrameOfReferenceUid: [0x00200200, 'UI'],
  numberOfFrames: [0x00280008, 'IS'],
  acquisitionTimeSynchronized: [0x00181800, 'CS'],
  acquisitionDateTime: [0x0008002a, 'DT'],
  imagePositionPatient: [0x00200032, 'DS'],
  imageOrientationPatient: [0x00200037, 'DS'],
  pixelSpacing: [0x00280030, 'DS'],
  charset: [0x00080005, 'CS']
}

function el(t: number, vr: string, v: Buffer): Buffer {
  const pad = v.length % 2 === 1 ? Buffer.from([vr === 'UI' || vr === 'OB' ? 0 : 0x20]) : Buffer.alloc(0)
  const val = Buffer.concat([v, pad])
  const lungo = ['OB', 'OW', 'SQ', 'UN', 'UT'].includes(vr)
  const testa = Buffer.alloc(lungo ? 12 : 8)
  testa.writeUInt16LE(t >>> 16, 0)
  testa.writeUInt16LE(t & 0xffff, 2)
  testa.write(vr, 4, 'latin1')
  if (lungo) testa.writeUInt32LE(val.length, 8)
  else testa.writeUInt16LE(val.length, 6)
  return Buffer.concat([testa, val])
}

function valoreDi(chiave: string, v: unknown, charset: string | undefined): Buffer {
  const [, vr] = CAMPI[chiave]
  if (vr === 'US') return Buffer.from([(v as number) & 0xff, ((v as number) >> 8) & 0xff])
  if (typeof v === 'string') {
    const utf8 = (charset ?? '').split('\\').includes('ISO_IR 192')
    return Buffer.from(v, utf8 ? 'utf8' : 'latin1')
  }
  if (typeof v === 'number') return Buffer.from(String(v), 'latin1')
  return Buffer.from(v as Uint8Array)
}

/** Il Part10 di un file: gli elementi dal ValoriFile più gli identificativi di FileScritto. */
function part10(f: FileScritto): Buffer {
  const els: [number, Buffer][] = [
    [0x00080016, el(0x00080016, 'UI', Buffer.from(f.sopClassUid, 'latin1'))],
    [0x00080018, el(0x00080018, 'UI', Buffer.from(f.sopInstanceUid, 'latin1'))],
    [0x0020000d, el(0x0020000d, 'UI', Buffer.from(f.studyInstanceUid, 'latin1'))],
    [0x0020000e, el(0x0020000e, 'UI', Buffer.from(f.seriesInstanceUid, 'latin1'))]
  ]
  for (const [k, v] of Object.entries(f.valori)) {
    if (v === undefined) continue
    const [t, vr] = CAMPI[k]
    els.push([t, el(t, vr, valoreDi(k, v, f.valori.charset))])
  }
  if (f.tipo === 'ENCAP DOC') els.push([0x00420011, el(0x00420011, 'OB', Buffer.from('%PDF-1.4 finto'))])
  els.sort((a, b) => a[0] - b[0])
  const meta = Buffer.concat([
    el(0x00020001, 'OB', Buffer.from([0, 1])),
    el(0x00020002, 'UI', Buffer.from(f.sopClassUid, 'latin1')),
    el(0x00020003, 'UI', Buffer.from(f.sopInstanceUid, 'latin1')),
    el(0x00020010, 'UI', Buffer.from(f.transferSyntaxUid, 'latin1')),
    el(0x00020012, 'UI', Buffer.from(UID_IMPL, 'latin1'))
  ])
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(meta.length)
  return Buffer.concat([
    Buffer.alloc(128),
    Buffer.from('DICM'),
    el(0x00020000, 'UL', gl),
    meta,
    ...els.map((e) => e[1])
  ])
}

// =================================================================================================
// Scenari

const STUDIO = '1.2.826.0.1.3680043.9.1'
const SERIE1 = `${STUDIO}.1`
const SERIE2 = `${STUDIO}.2`
const SERIE3 = `${STUDIO}.3`

function img(id: string[], n: number, serie: string, valori: ValoriFile, classe = CT): FileScritto {
  return {
    fileId: id,
    tipo: 'IMAGE',
    sopClassUid: classe,
    sopInstanceUid: `${serie}.${n}`,
    transferSyntaxUid: EXPLICIT_LE,
    studyInstanceUid: STUDIO,
    seriesInstanceUid: serie,
    valori
  }
}

function doc(id: string[], n: number, serie: string, valori: ValoriFile): FileScritto {
  return {
    fileId: id,
    tipo: 'ENCAP DOC',
    sopClassUid: PDF,
    sopInstanceUid: `${serie}.${n}`,
    transferSyntaxUid: EXPLICIT_LE,
    studyInstanceUid: STUDIO,
    seriesInstanceUid: serie,
    valori
  }
}

const L1 = (s: string): Buffer => Buffer.from(s, 'latin1')
const U8 = (s: string): Buffer => Buffer.from(s, 'utf8')

interface Scenario {
  ing: IngressoDicomdir
  atteso: AttesoDicomdir
}

function atteso(files: FileScritto[], patientId: string): AttesoDicomdir {
  return {
    patientId,
    files: files.map((f) => ({
      fileId: f.fileId,
      tipo: f.tipo,
      sopClassUid: f.sopClassUid,
      sopInstanceUid: f.sopInstanceUid,
      transferSyntaxUid: f.transferSyntaxUid,
      studyInstanceUid: f.studyInstanceUid,
      seriesInstanceUid: f.seriesInstanceUid
    }))
  }
}

/**
 * Studio completo: tre immagini CT, un multiframe e un'immagine MR (senza numero di serie), un
 * referto PDF. Riferimento in ISO_IR 100 con lettere accentate; data e ora dello studio,
 * data di nascita e istituzione solo in alcuni file (non testuali: da un'altra istanza; testuali:
 * dal solo file di riferimento o dal primo della serie).
 */
function scenarioCompleto(): Scenario {
  const cs = 'ISO_IR 100'
  const rif: ValoriFile = {
    charset: cs,
    patientName: L1('Müller^Éric'),
    patientId: L1('PAZ-ÉÈ1'),
    studyDescription: L1('TC encefalo àèì'),
    accessionNumber: 'ACC9'
  }
  const base = { charset: cs, rows: 512, columns: 512, patientId: L1('PAZ-ÉÈ1') }
  const files: FileScritto[] = [
    img(['DICOM', 'SE000001', 'IM000001'], 1, SERIE1, {
      ...base,
      studyDate: '20260101',
      studyTime: '101500',
      modality: 'CT',
      seriesNumber: 3,
      instanceNumber: 7,
      institutionName: L1('OSPEDALE DI CITTÀ'),
      institutionAddress: L1('Via Roma 1, Città'),
      performingPhysiciansName: L1('Rossi^Mario'),
      calibrationImage: 'NO',
      lossyImageCompressionRatio: '10.5',
      synchronizationFrameOfReferenceUid: '1.2.3.88',
      acquisitionTimeSynchronized: 'N',
      imageType: 'ORIGINAL\\PRIMARY\\AXIAL',
      frameOfReferenceUid: '1.2.3.77',
      imagePositionPatient: '-100.5\\-100.5\\12',
      imageOrientationPatient: '1\\0\\0\\0\\1\\0',
      pixelSpacing: '0.45\\0.45',
      relatedGeneralSopClassUid: '1.2.840.10008.5.1.4.1.1.2.1'
    }),
    img(['DICOM', 'SE000001', 'IM000002'], 2, SERIE1, {
      ...base,
      modality: 'CT',
      institutionName: L1('ALTRA SEDE') // non è il primo file della serie: non entra
    }),
    img(['DICOM', 'SE000001', 'IM000003'], 3, SERIE1, { ...base, patientBirthDate: '19700202', patientSex: 'F' }),
    img(['DICOM', 'SE000002', 'IM000001'], 1, SERIE2, { ...base, numberOfFrames: 20, acquisitionDateTime: '20260101101500' }, MR),
    img(['DICOM', 'SE000002', 'IM000002'], 2, SERIE2, { ...base, modality: 'MR' }, MR),
    doc(['DICOM', 'DOC', 'DOC00001'], 1, SERIE3, {
      charset: cs,
      patientId: L1('PAZ-ÉÈ1'),
      modality: 'DOC',
      seriesNumber: 9,
      instanceNumber: 1,
      contentDate: '20260102',
      contentTime: '083000',
      documentTitle: L1('Referto di Città'),
      mimeType: 'application/pdf'
    })
  ]
  return {
    ing: { fileSetUid: FILE_SET_UID, uidImplementazione: UID_IMPL, riferimento: rif, files },
    atteso: atteso(files, 'PAZ-ÉÈ1')
  }
}

/** Studio di soli referti, in UTF-8, con PatientID non ASCII. */
function scenarioSoliReferti(): Scenario {
  const cs = 'ISO_IR 192'
  const rif: ValoriFile = { charset: cs, patientName: U8('Łukasz^Ñandú'), patientId: U8('ŁÑ-77'), studyDescription: U8('Dimissione') }
  const files = [
    doc(['DICOM', 'DOC', 'DOC00001'], 1, SERIE3, {
      charset: cs,
      patientId: U8('ŁÑ-77'),
      modality: 'DOC',
      seriesNumber: 1,
      instanceNumber: 1,
      documentTitle: U8('Lettera di dimissione — è'),
      mimeType: 'application/pdf',
      contentDate: '20260105',
      contentTime: '120000',
      hl7InstanceIdentifier: 'HL7.1^EXT'
    }),
    doc(['DICOM', 'DOC', 'DOC00002'], 2, `${STUDIO}.4`, {
      charset: cs,
      patientId: U8('ŁÑ-77'),
      modality: 'DOC',
      seriesNumber: 2,
      instanceNumber: 1,
      documentTitle: U8('Consulenza'),
      mimeType: 'application/pdf'
    })
  ]
  return { ing: { fileSetUid: FILE_SET_UID, uidImplementazione: UID_IMPL, riferimento: rif, files }, atteso: atteso(files, 'ŁÑ-77') }
}

/** Studio senza i Type 1 che il file potrebbe non portare: nessuno li ha. */
function scenarioType1Mancanti(): Scenario {
  const v: ValoriFile = { rows: 64, columns: 64, modality: 'CT' }
  const files = [
    img(['DICOM', 'SE000001', 'IM000001'], 1, SERIE1, v),
    img(['DICOM', 'SE000001', 'IM000002'], 2, SERIE1, v),
    img(['DICOM', 'SE000002', 'IM000001'], 1, SERIE2, v),
    img(['DICOM', 'SE000003', 'IM000001'], 1, SERIE3, v),
    img(['DICOM', 'SE000003', 'IM000002'], 2, SERIE3, v),
    img(['DICOM', 'SE000003', 'IM000003'], 3, SERIE3, v)
  ]
  return { ing: { fileSetUid: FILE_SET_UID, uidImplementazione: UID_IMPL, riferimento: {}, files }, atteso: atteso(files, '') }
}

// =================================================================================================
// Lettura indipendente con dicom-parser

interface RecordLetto {
  tipo: string
  ds: dicomParser.DataSet
  offset: number
}

function leggiRecord(bytes: Uint8Array): { ds: dicomParser.DataSet; records: RecordLetto[] } {
  const ds = dicomParser.parseDicom(Buffer.from(bytes))
  const seq = ds.elements['x00041220']
  const records = (seq.items ?? []).map((it) => ({
    tipo: (it.dataSet as dicomParser.DataSet).string('x00041430') as string,
    ds: it.dataSet as dicomParser.DataSet,
    offset: it.dataOffset - 8
  }))
  return { ds, records }
}

/** Byte grezzi di un valore testuale, senza riempimento (dicom-parser li dà come latin1). */
function grezzo(ds: dicomParser.DataSet, t: string): Buffer | undefined {
  const e = ds.elements[t]
  if (!e) return undefined
  let fine = e.dataOffset + e.length
  while (fine > e.dataOffset && (ds.byteArray[fine - 1] === 0x20 || ds.byteArray[fine - 1] === 0x00)) fine--
  return Buffer.from(ds.byteArray.subarray(e.dataOffset, fine))
}

const tipoRec = (rs: RecordLetto[], tipo: string): RecordLetto[] => rs.filter((r) => r.tipo === tipo)
const lunghezza = (ds: dicomParser.DataSet, t: string): number | undefined => ds.elements[t]?.length

/** Ogni codice uscito in un esito entra qui: l'ultimo caso pretende che nessuno resti senza rosso. */
const codiciVisti = new Set<CodiceErrore>()

function esito(b: Uint8Array, a: AttesoDicomdir, disattiva?: CodiceErrore[]): { ok: boolean; codici: CodiceErrore[] } {
  const e = verificaDicomdir(b, a, { disattiva })
  if (!disattiva) for (const x of e.errori) codiciVisti.add(x.codice)
  return { ok: e.ok, codici: e.errori.map((x) => x.codice) }
}

// =================================================================================================
// Scrittura giusta: verificatore, parser di lettura, chiavi

test('studio completo: il verificatore lo passa, main/dicomdir.ts lo legge per offset con gli stessi SOP', () => {
  const s = scenarioCompleto()
  const b = scriviDicomdir(s.ing)
  const e = verificaDicomdir(b, s.atteso)
  assert.deepEqual(e.errori, [], 'nessun errore dal verificatore')
  const letto = parseDicomdir(b)
  assert.ok(letto, 'interpretabile dal parser di lettura')
  assert.equal(letto.hierarchy, 'offsets')
  assert.equal(letto.brokenOffsets, 0)
  assert.equal(letto.orphanRecords, 0)
  assert.equal(letto.filesWithoutId, 0)
  const sopLetti: string[] = []
  const idLetti: string[] = []
  for (const p of letto.patients) {
    for (const st of p.studies) {
      for (const se of st.series) {
        for (const f of se.files) {
          sopLetti.push(f.sopInstanceUID as string)
          idLetti.push(f.fileIdComponents.join('\\'))
        }
      }
    }
  }
  assert.deepEqual(sopLetti.sort(), s.ing.files.map((f) => f.sopInstanceUid).sort())
  assert.deepEqual(idLetti.sort(), s.ing.files.map((f) => f.fileId.join('\\')).sort())
  assert.equal(letto.fileCount, 6)
  misura(`studio completo: ${b.length} byte, ${letto.totalRecords} record, gerarchia da ${letto.hierarchy}`)
})

test('meta e testa: preambolo, DICM, (0002,0000) esatto, SOP Class del DICOMDIR, File-set UID, Explicit VR LE, File-set ID LASTRA', () => {
  const b = scriviDicomdir(scenarioCompleto().ing)
  assert.equal(Buffer.from(b.subarray(0, 128)).every((x) => x === 0), true)
  assert.equal(Buffer.from(b.subarray(128, 132)).toString('latin1'), 'DICM')
  const { ds } = leggiRecord(b)
  assert.equal(ds.string('x00020002'), '1.2.840.10008.1.3.10')
  assert.equal(ds.string('x00020003'), FILE_SET_UID)
  assert.equal(ds.string('x00020010'), EXPLICIT_LE)
  assert.equal(ds.string('x00020012'), UID_IMPL)
  assert.equal(ds.string('x00020013'), 'LASTRA_139')
  assert.deepEqual([...(ds.elements['x00020001'] && ds.byteArray.subarray(ds.elements['x00020001'].dataOffset, ds.elements['x00020001'].dataOffset + 2))], [0, 1])
  assert.equal(ds.string('x00041130'), 'LASTRA')
  assert.equal(ds.uint16('x00041212'), 0)
  // (0002,0000) deve dire esattamente quanti byte seguono nel gruppo: il primo elemento fuori è del gruppo 0004.
  const gl = ds.uint32('x00020000') as number
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  assert.equal(dv.getUint16(144 + gl, true), 0x0004, 'dopo il meta comincia il gruppo 0004')
  assert.equal(dv.getUint16(144 + gl + 2, true), 0x1130, 'e il primo elemento è (0004,1130)')
})

test('offset: il cammino del verificatore e dicom-parser vedono gli stessi item, dal byte 0 del file', () => {
  const b = scriviDicomdir(scenarioCompleto().ing)
  const mio = leggiStrutturaDicomdir(b).struttura
  assert.ok(mio)
  const loro = leggiRecord(b).records
  assert.deepEqual(
    mio.records.map((r) => r.offset),
    loro.map((r) => r.offset)
  )
  const { ds } = leggiRecord(b)
  assert.equal(ds.uint32('x00041200'), loro[0].offset, '(0004,1200) è il primo item')
  assert.equal(ds.uint32('x00041202'), loro[0].offset, '(0004,1202): un solo paziente, primo e ultimo coincidono')
  // Ogni offset di navigazione diverso da zero è l'inizio esatto di un item, preambolo compreso.
  const inizi = new Set(loro.map((r) => r.offset))
  for (const r of loro) {
    for (const t of ['x00041400', 'x00041420']) {
      const v = r.ds.uint32(t) as number
      assert.ok(v === 0 || inizi.has(v), `${r.tipo}: ${t} = ${v}`)
    }
    assert.equal(r.ds.uint16('x00041410'), 0xffff, 'flag FFFF')
  }
})

test('chiavi di PATIENT, STUDY, SERIES (F.5-1, F.5-2, F.5-3 e H.3-2): presenti, dal file giusto', () => {
  const { records } = leggiRecord(scriviDicomdir(scenarioCompleto().ing))
  const [p] = tipoRec(records, 'PATIENT')
  assert.equal(grezzo(p.ds, 'x00080005')?.toString(), 'ISO_IR 100', 'PATIENT porta la (0008,0005) del riferimento')
  assert.deepEqual(grezzo(p.ds, 'x00100010'), L1('Müller^Éric'), 'nome: byte originali, non ricodificati')
  assert.deepEqual(grezzo(p.ds, 'x00100020'), L1('PAZ-ÉÈ1'))
  assert.equal(grezzo(p.ds, 'x00100030')?.toString(), '19700202', 'data di nascita da un altro file (non testuale)')
  assert.equal(grezzo(p.ds, 'x00100040')?.toString(), 'F')

  const [st] = tipoRec(records, 'STUDY')
  assert.equal(grezzo(st.ds, 'x00080005')?.toString(), 'ISO_IR 100')
  assert.equal(grezzo(st.ds, 'x00080020')?.toString(), '20260101', 'Study Date da un altro file dello studio')
  assert.equal(grezzo(st.ds, 'x00080030')?.toString(), '101500')
  assert.deepEqual(grezzo(st.ds, 'x00081030'), L1('TC encefalo àèì'))
  assert.equal(grezzo(st.ds, 'x0020000d')?.toString(), STUDIO)
  assert.equal(grezzo(st.ds, 'x00080050')?.toString(), 'ACC9')
  assert.equal(lunghezza(st.ds, 'x00200010'), 0, 'Study ID (tipo 1) presente e vuoto: nessun file lo porta')

  const serie = tipoRec(records, 'SERIES')
  assert.equal(serie.length, 3)
  assert.equal(grezzo(serie[0].ds, 'x00200011')?.toString(), '3', 'Series Number dal file')
  assert.equal(grezzo(serie[0].ds, 'x00080060')?.toString(), 'CT')
  assert.equal(grezzo(serie[0].ds, 'x0020000e')?.toString(), SERIE1)
  assert.deepEqual(grezzo(serie[0].ds, 'x00080080'), L1('OSPEDALE DI CITTÀ'), 'Institution Name dal primo file della serie')
  assert.equal(grezzo(serie[0].ds, 'x00080005')?.toString(), 'ISO_IR 100')
  assert.deepEqual(grezzo(serie[0].ds, 'x00080081'), L1('Via Roma 1, Città'), 'Institution Address (1C) presente nel primo file')
  assert.deepEqual(grezzo(serie[0].ds, 'x00081050'), L1('Rossi^Mario'), "Performing Physicians' Name (1C)")
  assert.equal(grezzo(serie[1].ds, 'x00080081'), undefined, 'Institution Address assente: 1C non incluso')
  assert.equal(grezzo(serie[1].ds, 'x00081050'), undefined)
  assert.equal(grezzo(serie[1].ds, 'x00080080'), undefined)
  assert.equal(grezzo(serie[1].ds, 'x00200011')?.toString(), '2', 'nessun file lo porta: posizione della serie nello studio')
  assert.equal(grezzo(serie[1].ds, 'x00080060')?.toString(), 'MR', 'Modality da un altro file della serie')
  assert.equal(grezzo(serie[1].ds, 'x00080005'), undefined, 'nessun testo nel record: nessun set di caratteri')
  assert.equal(grezzo(serie[2].ds, 'x00200011')?.toString(), '9')
})

test('chiavi di IMAGE (F.5-4 e H.3-2): Rows e Columns sempre, 1C solo se il file le porta, 151A solo con (0008,001A)', () => {
  const { records } = leggiRecord(scriviDicomdir(scenarioCompleto().ing))
  const imm = tipoRec(records, 'IMAGE')
  assert.equal(imm.length, 5)
  const a = imm[0].ds
  assert.equal(grezzo(a, 'x00041500')?.toString(), 'DICOM\\SE000001\\IM000001')
  assert.equal(grezzo(a, 'x00041510')?.toString(), CT)
  assert.equal(grezzo(a, 'x00041511')?.toString(), `${SERIE1}.1`)
  assert.equal(grezzo(a, 'x00041512')?.toString(), EXPLICIT_LE)
  assert.equal(grezzo(a, 'x0004151a')?.toString(), '1.2.840.10008.5.1.4.1.1.2.1')
  assert.equal(grezzo(a, 'x00200013')?.toString(), '7')
  assert.equal(a.uint16('x00280010'), 512)
  assert.equal(a.uint16('x00280011'), 512)
  assert.equal(grezzo(a, 'x00080008')?.toString(), 'ORIGINAL\\PRIMARY\\AXIAL')
  assert.equal(grezzo(a, 'x00200052')?.toString(), '1.2.3.77')
  assert.equal(grezzo(a, 'x00200032')?.toString(), '-100.5\\-100.5\\12')
  assert.equal(grezzo(a, 'x00200037')?.toString(), '1\\0\\0\\0\\1\\0')
  assert.equal(grezzo(a, 'x00280030')?.toString(), '0.45\\0.45')
  assert.equal(grezzo(a, 'x00500004')?.toString(), 'NO')
  assert.equal(grezzo(a, 'x00282112')?.toString(), '10.5')
  assert.equal(grezzo(a, 'x00200200')?.toString(), '1.2.3.88')
  assert.equal(grezzo(a, 'x00181800')?.toString(), 'N')
  assert.equal(grezzo(a, 'x00080005'), undefined, 'il record IMAGE non ha chiavi testuali')
  const b = imm[1].ds
  assert.equal(grezzo(b, 'x00200013')?.toString(), '2', 'Instance Number progressivo nella serie (il file non lo porta)')
  assert.equal(grezzo(b, 'x0004151a'), undefined, '151A assente senza (0008,001A)')
  for (const t of ['x00080008', 'x00500004', 'x00282112', 'x00200200', 'x00181800', 'x00200052', 'x00200032', 'x00200037', 'x00280030', 'x00280008', 'x0008002a']) {
    assert.equal(b.elements[t], undefined, `${t} assente: il file non lo porta`)
  }
  assert.equal(b.uint16('x00280010'), 512)
  const multi = imm[3].ds
  assert.equal(grezzo(multi, 'x00280008')?.toString(), '20', 'Number of Frames del multiframe')
  assert.equal(grezzo(multi, 'x0008002a')?.toString(), '20260101101500')
  assert.equal(grezzo(multi, 'x00041510')?.toString(), MR)
  assert.equal(grezzo(imm[4].ds, 'x00200013')?.toString(), '2')
})

test('chiavi di ENCAP DOC (F.5-32): tipo 2 sempre presenti, MIME, sequenza vuota, 1500-1512', () => {
  const { records } = leggiRecord(scriviDicomdir(scenarioCompleto().ing))
  const [d] = tipoRec(records, 'ENCAP DOC')
  assert.equal(grezzo(d.ds, 'x00041500')?.toString(), 'DICOM\\DOC\\DOC00001')
  assert.equal(grezzo(d.ds, 'x00041510')?.toString(), PDF)
  assert.equal(grezzo(d.ds, 'x00080005')?.toString(), 'ISO_IR 100')
  assert.equal(grezzo(d.ds, 'x00080023')?.toString(), '20260102')
  assert.equal(grezzo(d.ds, 'x00080033')?.toString(), '083000')
  assert.equal(grezzo(d.ds, 'x00200013')?.toString(), '1')
  assert.deepEqual(grezzo(d.ds, 'x00420010'), L1('Referto di Città'))
  assert.equal(grezzo(d.ds, 'x00420012')?.toString(), 'application/pdf')
  assert.equal(lunghezza(d.ds, 'x0040a043'), 0, 'Concept Name Code Sequence: presente e vuota')
  assert.equal(d.ds.elements['x0040e001'], undefined, 'HL7 Instance Identifier assente (1C)')
  assert.equal(d.ds.elements['x00280010'], undefined, 'Rows non si scrive sui documenti')
})

test('valori testuali: tutti dal file di riferimento con la sua (0008,0005), mai mescolati con quelli di altri file', () => {
  const s = scenarioCompleto()
  // Gli altri file portano un nome, un PatientID e una descrizione in UTF-8: non devono entrare.
  for (const f of s.ing.files) {
    f.valori = {
      ...f.valori,
      charset: 'ISO_IR 192',
      patientName: U8('Altro^Nome'),
      patientId: U8('ALTRO-ÀÉ'),
      studyDescription: U8('Altra descrizione'),
      accessionNumber: 'ALTRO',
      studyId: 'S99'
    }
  }
  const { records } = leggiRecord(scriviDicomdir(s.ing))
  const [p] = tipoRec(records, 'PATIENT')
  assert.equal(grezzo(p.ds, 'x00080005')?.toString(), 'ISO_IR 100')
  assert.deepEqual(grezzo(p.ds, 'x00100010'), L1('Müller^Éric'))
  assert.deepEqual(grezzo(p.ds, 'x00100020'), L1('PAZ-ÉÈ1'))
  const [st] = tipoRec(records, 'STUDY')
  assert.equal(grezzo(st.ds, 'x00080005')?.toString(), 'ISO_IR 100')
  assert.deepEqual(grezzo(st.ds, 'x00081030'), L1('TC encefalo àèì'))
  assert.equal(grezzo(st.ds, 'x00080050')?.toString(), 'ACC9')
  assert.equal(lunghezza(st.ds, 'x00200010'), 0, 'Study ID (testuale) non si prende da un altro file: resta vuoto')
  // IMAGE e SERIES hanno ciascuno il proprio file: il documento porta il suo UTF-8 e il suo set.
  const [d] = tipoRec(records, 'ENCAP DOC')
  assert.equal(grezzo(d.ds, 'x00080005')?.toString(), 'ISO_IR 192')
})

test('Type 2 sempre presenti, vuoti se il file non li ha', () => {
  const { records } = leggiRecord(scriviDicomdir(scenarioType1Mancanti().ing))
  const [p] = tipoRec(records, 'PATIENT')
  assert.equal(lunghezza(p.ds, 'x00100010'), 0, 'Patient Name vuoto ma presente')
  const [st] = tipoRec(records, 'STUDY')
  for (const t of ['x00081030', 'x00080050']) assert.equal(lunghezza(st.ds, t), 0, `${t} vuoto ma presente`)
})

test('Type 1 che nessun file porta: Series e Instance Number progressivi, Patient ID e Study Date/Time/ID vuoti', () => {
  const { records } = leggiRecord(scriviDicomdir(scenarioType1Mancanti().ing))
  const [p] = tipoRec(records, 'PATIENT')
  assert.equal(lunghezza(p.ds, 'x00100020'), 0, 'Patient ID presente e vuoto (scostamento dichiarato)')
  const [st] = tipoRec(records, 'STUDY')
  for (const t of ['x00080020', 'x00080030', 'x00200010']) assert.equal(lunghezza(st.ds, t), 0, `${t} presente e vuoto`)
  assert.equal(p.ds.elements['x00080005'], undefined, 'nessun testo, nessun charset')
  const serie = tipoRec(records, 'SERIES').map((r) => grezzo(r.ds, 'x00200011')?.toString())
  assert.deepEqual(serie, ['1', '2', '3'], 'posizione della serie nello studio')
  const istanze = tipoRec(records, 'IMAGE').map((r) => grezzo(r.ds, 'x00200013')?.toString())
  assert.deepEqual(istanze, ['1', '2', '1', '1', '2', '3'], 'posizione dell\'istanza nella serie, nell\'ordine d\'ingresso')
  assert.equal(esito(scriviDicomdir(scenarioType1Mancanti().ing), scenarioType1Mancanti().atteso).ok, true)
})

test('ISO_IR 192: byte UTF-8 del riferimento intatti e charset nel record; il verificatore decodifica il PatientID', () => {
  const s = scenarioSoliReferti()
  const b = scriviDicomdir(s.ing)
  const { records } = leggiRecord(b)
  const [p] = tipoRec(records, 'PATIENT')
  assert.equal(grezzo(p.ds, 'x00080005')?.toString(), 'ISO_IR 192')
  assert.deepEqual(grezzo(p.ds, 'x00100010'), U8('Łukasz^Ñandú'))
  assert.deepEqual(grezzo(p.ds, 'x00100020'), U8('ŁÑ-77'))
  assert.equal(esito(b, s.atteso).ok, true)
  assert.deepEqual(esito(b, { ...s.atteso, patientId: 'LN-77' }).codici.includes('PAZIENTE_NON_CORRISPONDE'), true)
})

test('ISO_IR 100 e ISO_IR 192 con stringhe JS: codificate nella codifica del file', () => {
  for (const [charset, attesi] of [
    ['ISO_IR 100', L1('Città')],
    ['ISO_IR 192', U8('Città')]
  ] as const) {
    const s = scenarioSoliReferti()
    s.ing.riferimento = { charset, patientName: 'Città^Ñ', patientId: 'X1' }
    const { records } = leggiRecord(scriviDicomdir(s.ing))
    const nome = grezzo(tipoRec(records, 'PATIENT')[0].ds, 'x00100010') as Buffer
    assert.deepEqual(nome.subarray(0, attesi.length), attesi, charset)
  }
})

test('studio di soli referti: PATIENT, STUDY, due SERIES, due ENCAP DOC; passa il verificatore e il parser lo legge', () => {
  const s = scenarioSoliReferti()
  const b = scriviDicomdir(s.ing)
  assert.deepEqual(verificaDicomdir(b, s.atteso).errori, [])
  const letto = parseDicomdir(b)
  assert.ok(letto)
  assert.equal(letto.hierarchy, 'offsets')
  const serie = letto.patients[0].studies[0].series
  assert.equal(serie.length, 2)
  assert.deepEqual(serie.map((x) => x.files[0].recordType), ['ENCAP DOC', 'ENCAP DOC'])
  assert.equal(serie[0].files[0].mimeType, 'application/pdf')
  const { records } = leggiRecord(b)
  const [d1] = tipoRec(records, 'ENCAP DOC')
  assert.deepEqual(grezzo(d1.ds, 'x0040e001'), Buffer.from('HL7.1^EXT'), 'HL7 Instance Identifier presente quando il file lo porta')
  assert.equal(tipoRec(records, 'IMAGE').length, 0)
})

test('input non valido: File ID, duplicati, studi diversi, elenco vuoto', () => {
  const base = (): IngressoDicomdir => scenarioCompleto().ing
  const prova = (muta: (i: IngressoDicomdir) => void, parte: string): void => {
    const i = base()
    muta(i)
    assert.throws(() => scriviDicomdir(i), (e: Error) => e.message.includes(parte), parte)
  }
  prova((i) => (i.files[0].fileId = ['DICOM', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']), 'componenti')
  prova((i) => (i.files[0].fileId = ['DICOM', 'SE0000001']), 'non valido')
  prova((i) => (i.files[0].fileId = ['DICOM', 'se000001']), 'non valido')
  prova((i) => (i.files[0].fileId = ['DICOM', 'IM.0001']), 'non valido')
  prova((i) => (i.files[0].fileId = ['DICOM', '']), 'non valido')
  prova((i) => (i.files[0].fileId = ['DICOMDIR']), 'DICOMDIR')
  prova((i) => (i.files[1].fileId = [...i.files[0].fileId]), 'File ID ripetuto')
  prova((i) => (i.files[1].sopInstanceUid = i.files[0].sopInstanceUid), 'SOP Instance UID ripetuto')
  prova((i) => (i.files[2].studyInstanceUid = '9.9.9'), 'studi diversi')
  prova((i) => (i.files = []), 'nessun file')
  assert.doesNotThrow(() => scriviDicomdir({ ...base(), files: base().files.map((f, k) => ({ ...f, fileId: ['A1', 'B2', 'C3', 'D4', 'E5', 'F6', 'G7', String(k + 1)] })) }), 'otto componenti sono ammessi')
})

// =================================================================================================
// I rossi: byte del DICOMDIR giusto alterati, uno per guasto

function rec(b: Uint8Array, tipo: string, n = 0): RecordFisico {
  const r = (leggiStrutturaDicomdir(b).struttura as { records: RecordFisico[] }).records.filter((x) => x.tipo === tipo)[n]
  assert.ok(r, `record ${tipo}#${n}`)
  return r
}
const T = (g: number, e: number): number => g * 0x10000 + e
function leggiUL(b: Uint8Array, r: RecordFisico, t: number): number {
  const v = r.valori.get(t)
  assert.ok(v, `elemento ${t.toString(16)}`)
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(v.pos, true)
}
function scriviUL(b: Uint8Array, r: RecordFisico, t: number, n: number): void {
  const v = r.valori.get(t)
  assert.ok(v)
  new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(v.pos, n, true)
}
function scriviPrincipaleUL(b: Uint8Array, t: number, n: number): void {
  const v = (leggiStrutturaDicomdir(b).struttura as { principale: Map<number, { pos: number }> }).principale.get(t)
  assert.ok(v)
  new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(v.pos, n, true)
}
function leggiPrincipaleUL(b: Uint8Array, t: number): number {
  const v = (leggiStrutturaDicomdir(b).struttura as { principale: Map<number, { pos: number }> }).principale.get(t)
  assert.ok(v)
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(v.pos, true)
}
function copiaCampo(b: Uint8Array, da: RecordFisico, a: RecordFisico, t: number): void {
  const vd = da.valori.get(t)
  const va = a.valori.get(t)
  assert.ok(vd && va && vd.len === va.len, 'campi della stessa lunghezza')
  b.set(b.slice(vd.pos, vd.pos + vd.len), va.pos)
}
function scambiaCampo(b: Uint8Array, x: RecordFisico, y: RecordFisico, t: number): void {
  const tmp = Uint8Array.from(b.subarray(x.valori.get(t)!.pos, x.valori.get(t)!.pos + x.valori.get(t)!.len))
  copiaCampo(b, y, x, t)
  b.set(tmp, y.valori.get(t)!.pos)
}

interface Rosso {
  nome: string
  codice: CodiceErrore
  /** Se la regola è l'unica a vedere il guasto, tolta l'esito torna verde. */
  solo: boolean
  muta: (b: Uint8Array, s: Scenario) => AttesoDicomdir | void
}

const rossi: Rosso[] = [
  {
    nome: 'due File ID scambiati fra due immagini',
    codice: 'SOP_ISTANZA_DIVERSA',
    solo: true,
    muta: (b) => scambiaCampo(b, rec(b, 'IMAGE', 0), rec(b, 'IMAGE', 1), T(4, 0x1500))
  },
  {
    nome: 'offset di radice guasto: (0004,1200) spostato di un byte',
    codice: 'RADICE_PRIMO_NON_ITEM',
    solo: false,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1200), leggiPrincipaleUL(b, T(4, 0x1200)) + 1)
  },
  {
    nome: 'offset di radice guasto: (0004,1202) spostato di un byte',
    codice: 'RADICE_ULTIMO_NON_ITEM',
    solo: true,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1202), leggiPrincipaleUL(b, T(4, 0x1202)) + 1)
  },
  {
    nome: 'offset che punta all\'inizio del valore invece che dell\'item: (0004,1420) di una serie +8',
    codice: 'FIGLIO_NON_ITEM',
    solo: false,
    muta: (b) => scriviUL(b, rec(b, 'SERIES', 0), T(4, 0x1420), leggiUL(b, rec(b, 'SERIES', 0), T(4, 0x1420)) + 8)
  },
  {
    nome: 'offset che punta all\'inizio del valore: (0004,1400) di una serie +8',
    codice: 'NEXT_NON_ITEM',
    solo: false,
    muta: (b) => scriviUL(b, rec(b, 'SERIES', 0), T(4, 0x1400), leggiUL(b, rec(b, 'SERIES', 0), T(4, 0x1400)) + 8)
  },
  {
    nome: 'offset che punta all\'inizio del valore: (0004,1200) +8',
    codice: 'RADICE_PRIMO_NON_ITEM',
    solo: false,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1200), leggiPrincipaleUL(b, T(4, 0x1200)) + 8)
  },
  {
    nome: 'foglia sotto la serie sbagliata: figli delle serie 1 e 2 scambiati',
    codice: 'SERIE_NON_CORRISPONDE',
    solo: true,
    muta: (b) => {
      const a = rec(b, 'SERIES', 0)
      const c = rec(b, 'SERIES', 1)
      const x = leggiUL(b, a, T(4, 0x1420))
      scriviUL(b, a, T(4, 0x1420), leggiUL(b, c, T(4, 0x1420)))
      scriviUL(b, c, T(4, 0x1420), x)
    }
  },
  {
    nome: 'due record con lo stesso SOP (e due file scritti con quel SOP)',
    codice: 'SOP_RIPETUTO',
    solo: true,
    muta: (b, s) => {
      copiaCampo(b, rec(b, 'IMAGE', 0), rec(b, 'IMAGE', 1), T(4, 0x1511))
      const files = s.atteso.files.map((f) => ({ ...f }))
      files[1].sopInstanceUid = files[0].sopInstanceUid
      return { ...s.atteso, files }
    }
  },
  {
    nome: 'due record con lo stesso SOP, un solo file con quel SOP',
    codice: 'SOP_RIPETUTO',
    solo: false,
    muta: (b) => copiaCampo(b, rec(b, 'IMAGE', 0), rec(b, 'IMAGE', 1), T(4, 0x1511))
  },
  {
    nome: '(0004,1202) punta all\'inizio di uno STUDY',
    codice: 'ULTIMO_RADICE_DIVERSO',
    solo: true,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1202), rec(b, 'STUDY').offset)
  },
  {
    nome: '(0004,1202) a zero con la catena di radice piena',
    codice: 'ULTIMO_RADICE_DIVERSO',
    solo: true,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1202), 0)
  },
  {
    nome: 'ciclo nella catena di radice con tutti gli item raggiungibili (il PATIENT punta a se stesso)',
    codice: 'CICLO',
    solo: true,
    muta: (b) => scriviUL(b, rec(b, 'PATIENT'), T(4, 0x1400), rec(b, 'PATIENT').offset)
  },
  {
    nome: 'ciclo nella catena delle serie con tutti gli item raggiungibili (l\'ultima serie torna alla prima)',
    codice: 'CICLO',
    solo: true,
    muta: (b) => scriviUL(b, rec(b, 'SERIES', 2), T(4, 0x1400), rec(b, 'SERIES', 0).offset)
  },
  {
    nome: 'un item raggiunto da due catene (le serie 1 e 2 hanno lo stesso primo figlio)',
    codice: 'ITEM_RIFERITO_DUE_VOLTE',
    solo: false,
    muta: (b) => scriviUL(b, rec(b, 'SERIES', 1), T(4, 0x1420), leggiUL(b, rec(b, 'SERIES', 0), T(4, 0x1420)))
  },
  {
    nome: 'ramo staccato: la serie 2 e i suoi figli non sono più raggiungibili',
    codice: 'IRRAGGIUNGIBILE',
    solo: false,
    muta: (b) => scriviUL(b, rec(b, 'SERIES', 0), T(4, 0x1400), rec(b, 'SERIES', 2).offset)
  },
  {
    nome: 'flag (0004,1410) a 0000 (record «cancellato»)',
    codice: 'FLAG_NON_FFFF',
    solo: true,
    muta: (b) => {
      const v = rec(b, 'IMAGE', 2).valori.get(T(4, 0x1410)) as { pos: number }
      b[v.pos] = 0
      b[v.pos + 1] = 0
    }
  },
  {
    nome: 'tipo del record alterato: una SERIES diventa STUDY',
    codice: 'GERARCHIA',
    solo: false,
    muta: (b) => {
      const v = rec(b, 'SERIES', 1).valori.get(T(4, 0x1430)) as { pos: number }
      b.set(Buffer.from('STUDY '), v.pos)
    }
  },
  {
    nome: '(0004,1200) punta all\'inizio dello STUDY: la catena di radice ha un record che non è PATIENT',
    codice: 'RADICE_NON_PATIENT',
    solo: false,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1200), rec(b, 'STUDY').offset)
  },
  {
    nome: '(0004,1200) a zero con i record presenti',
    codice: 'RADICE_VUOTA_CON_RECORD',
    solo: false,
    muta: (b) => scriviPrincipaleUL(b, T(4, 0x1200), 0)
  },
  {
    nome: 'tipo del record alterato: un IMAGE diventa IMAGX',
    codice: 'TIPO_SCONOSCIUTO',
    solo: false,
    muta: (b) => {
      const v = rec(b, 'IMAGE', 4).valori.get(T(4, 0x1430)) as { pos: number }
      b.set(Buffer.from('IMAGX '), v.pos)
    }
  },
  {
    nome: 'record IMAGE senza (0004,1500): l\'elemento cambia tag',
    codice: 'FILEID_MANCANTE',
    solo: false,
    muta: (b) => {
      const v = rec(b, 'IMAGE', 4).valori.get(T(4, 0x1500)) as { pos: number }
      b[v.pos - 8 + 2] = 0x01 // (0004,1500) diventa (0004,1501)
    }
  },
  {
    nome: 'due serie con lo stesso SeriesInstanceUID nel DICOMDIR',
    codice: 'SERIE_UID_RIPETUTA',
    solo: false,
    muta: (b) => copiaCampo(b, rec(b, 'SERIES', 0), rec(b, 'SERIES', 1), T(0x20, 0x0e))
  }
]

test('rossi sui byte: ogni guasto è visto, col suo codice; tolta la regola, torna verde dove era l\'unica', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  assert.equal(verificaDicomdir(giusto, s.atteso).ok, true, 'il DICOMDIR giusto passa')
  for (const r of rossi) {
    const b = Uint8Array.from(giusto)
    const a = r.muta(b, s) ?? s.atteso
    const e = esito(b, a)
    assert.equal(e.ok, false, `${r.nome}: deve essere rosso`)
    assert.ok(e.codici.includes(r.codice), `${r.nome}: atteso ${r.codice}, dati ${[...new Set(e.codici)].join(',')}`)
    const senza = esito(b, a, [r.codice])
    if (r.solo) assert.equal(senza.ok, true, `${r.nome}: tolto ${r.codice} deve tornare verde, resta ${senza.codici.join(',')}`)
    else assert.ok(senza.codici.length < e.codici.length, `${r.nome}: tolto ${r.codice} deve vedere meno errori`)
    misura(`rosso «${r.nome}»: ${[...new Set(e.codici)].join(', ')}${r.solo ? ' | tolta la regola: verde' : ` | tolta ${r.codice}: restano ${[...new Set(senza.codici)].join(', ') || 'nessuno'}`}`)
  }
})

test('rosso: ramo irraggiungibile con gli offset di radice aggiornati (due pazienti, il secondo staccato dalla catena)', () => {
  const a = scenarioCompleto()
  const altro = scenarioSoliReferti()
  altro.ing.files.forEach((f, i) => {
    f.studyInstanceUid = '1.2.826.0.1.3680043.9.77'
    f.seriesInstanceUid = `1.2.826.0.1.3680043.9.77.${i + 1}`
    f.sopInstanceUid = `${f.seriesInstanceUid}.1`
    f.fileId = ['DICOM', 'ALTRO', `DOC0000${i + 1}`]
  })
  const par = { fileSetUid: FILE_SET_UID, uidImplementazione: UID_IMPL }
  const due = assemblaDicomdir(par, [costruisciAlbero(a.ing), costruisciAlbero(altro.ing)])
  // I due pazienti: catena di radice intera e raggiungibile, ma l'attesa elenca solo i file del primo.
  const comp = esito(due, a.atteso)
  assert.deepEqual([...new Set(comp.codici)], ['RECORD_SENZA_FILE'], 'prima del guasto, il secondo ramo è un ramo in più ma raggiungibile')
  const b = Uint8Array.from(due)
  const p1 = rec(b, 'PATIENT', 0)
  scriviUL(b, p1, T(4, 0x1400), 0) // il primo paziente non ha più successivo
  scriviPrincipaleUL(b, T(4, 0x1202), p1.offset) // e gli offset di radice sono coerenti con la catena accorciata
  const e = esito(b, a.atteso)
  assert.equal(e.ok, false)
  assert.deepEqual([...new Set(e.codici)], ['IRRAGGIUNGIBILE'], 'solo l\'irraggiungibilità vede il ramo staccato')
  assert.equal(e.codici.length, 1 + 1 + 2 + 2, 'PATIENT, STUDY, due SERIES e due ENCAP DOC non raggiungibili: 6 item')
  assert.equal(esito(b, a.atteso, ['IRRAGGIUNGIBILE']).ok, true, 'tolta la regola, verde')
  misura(`rosso «ramo irraggiungibile, offset di radice aggiornati»: ${e.codici.length} item fisici non raggiungibili, codice IRRAGGIUNGIBILE | tolta la regola: verde`)
})

test('rossi dal lato dei file scritti: tipo di foglia, studio, serie, PatientID, classe, sintassi, file mancante, file in più', () => {
  const s = scenarioCompleto()
  const b = scriviDicomdir(s.ing)
  const con = (muta: (a: AttesoDicomdir) => void): { ok: boolean; codici: CodiceErrore[] } => {
    const a: AttesoDicomdir = { patientId: s.atteso.patientId, files: s.atteso.files.map((f) => ({ ...f })) }
    muta(a)
    return esito(b, a)
  }
  const atteso1 = (nome: string, e: { ok: boolean; codici: CodiceErrore[] }, codice: CodiceErrore, resto = false): void => {
    assert.ok(!e.ok && e.codici.includes(codice), `${nome}: ${codice}, dati ${e.codici.join(',')}`)
    if (!resto) assert.deepEqual([...new Set(e.codici)], [codice], `${nome}: nessun altro codice`)
    misura(`rosso «${nome}»: ${[...new Set(e.codici)].join(', ')}`)
  }
  atteso1('foglia IMAGE per un file che è un documento', con((a) => (a.files[0].tipo = 'ENCAP DOC')), 'TIPO_FOGLIA')
  atteso1('StudyInstanceUID del file diverso da quello degli antenati', con((a) => (a.files[2].studyInstanceUid = '9.9')), 'STUDY_NON_CORRISPONDE')
  atteso1('SeriesInstanceUID del file diverso da quello della serie', con((a) => (a.files[3].seriesInstanceUid = '9.9')), 'SERIE_NON_CORRISPONDE')
  atteso1('PatientID del riferimento diverso da quello del PATIENT', con((a) => (a.patientId = 'ALTRO')), 'PAZIENTE_NON_CORRISPONDE')
  atteso1('PatientID atteso vuoto ma il PATIENT ne ha uno', con((a) => (a.patientId = '')), 'PAZIENTE_NON_CORRISPONDE')
  atteso1('SOP Class del file diversa', con((a) => (a.files[0].sopClassUid = MR)), 'SOP_CLASSE_DIVERSA')
  atteso1('Transfer Syntax del file diversa', con((a) => (a.files[0].transferSyntaxUid = '1.2.840.10008.1.2.4.70')), 'SINTASSI_DIVERSA')
  atteso1('SOP Instance del file diverso', con((a) => (a.files[0].sopInstanceUid = '9.9.9')), 'SOP_ISTANZA_DIVERSA')
  atteso1('file scritto senza record', con((a) => a.files.push({ ...a.files[0], fileId: ['DICOM', 'ZZ', 'ZZ'], sopInstanceUid: '5.5.5' })), 'FILE_SENZA_RECORD')
  atteso1('record senza il file scritto', con((a) => a.files.pop()), 'RECORD_SENZA_FILE')
  atteso1('due file scritti con lo stesso File ID', con((a) => a.files.push({ ...a.files[0], sopInstanceUid: '5.5.5' })), 'FILEID_RIPETUTO', true)
})

test('E5-4: il tipo del record deve corrispondere alla SOP Class scritta nel record stesso (anche con l\'atteso coerente col record)', () => {
  const s = scenarioCompleto()
  const pid = s.atteso.patientId
  const files = s.ing.files
  // Un ENCAP DOC con la SOP Class di un'immagine, e un IMAGE con quella del PDF: record e file attesi concordano
  // fra loro, ma record e SOP Class no (come scriveva il motore con il tipo preso dal censimento).
  const docConClasseImmagine = files.map((f) => (f.tipo === 'ENCAP DOC' ? { ...f, sopClassUid: CT } : f))
  const immagineConClassePdf = files.map((f, i) => (i === 0 ? { ...f, sopClassUid: PDF } : f))
  for (const [nome, lista] of [['ENCAP DOC con la classe di un\'immagine', docConClasseImmagine], ['IMAGE con la classe del PDF', immagineConClassePdf]] as const) {
    const b = scriviDicomdir({ ...s.ing, files: lista })
    const e = esito(b, atteso(lista, pid))
    assert.ok(!e.ok && e.codici.includes('TIPO_FOGLIA'), `${nome}: TIPO_FOGLIA, dati ${e.codici.join(',')}`)
    assert.equal(esito(b, atteso(lista, pid), ['TIPO_FOGLIA']).ok, true, `${nome}: tolta la regola, verde`)
    misura(`rosso «${nome}»: ${[...new Set(e.codici)].join(', ')} | tolta la regola: verde`)
  }
})

test('E5-3b: un record IMAGE con la classe di un documento incapsulato (CDA, STL, OBJ, MTL) non vale, anche con l\'atteso coerente col record', () => {
  const s = scenarioCompleto()
  const pid = s.atteso.patientId
  const files = s.ing.files
  for (const classe of ['1.2.840.10008.5.1.4.1.1.104.2', '1.2.840.10008.5.1.4.1.1.104.3', '1.2.840.10008.5.1.4.1.1.104.4', '1.2.840.10008.5.1.4.1.1.104.5']) {
    const lista = files.map((f, i) => (i === 0 ? { ...f, sopClassUid: classe } : f))
    const b = scriviDicomdir({ ...s.ing, files: lista })
    const e = esito(b, atteso(lista, pid))
    assert.ok(!e.ok && e.codici.includes('TIPO_FOGLIA'), `${classe}: TIPO_FOGLIA, dati ${e.codici.join(',')}`)
    assert.equal(esito(b, atteso(lista, pid), ['TIPO_FOGLIA']).ok, true, `${classe}: tolta la regola, verde`)
  }
})

test('rossi sui byte, altri: File ID non valido, File ID ripetuto fra due record, struttura troncata, meta guasto', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  // File ID non valido: minuscole.
  let b = Uint8Array.from(giusto)
  const v = rec(b, 'IMAGE', 0).valori.get(T(4, 0x1500)) as { pos: number }
  b.set(Buffer.from('dicom'), v.pos)
  assert.ok(esito(b, s.atteso).codici.includes('FILEID_NON_VALIDO'))
  // Due record con lo stesso File ID.
  b = Uint8Array.from(giusto)
  copiaCampo(b, rec(b, 'IMAGE', 0), rec(b, 'IMAGE', 1), T(4, 0x1500))
  const e = esito(b, s.atteso)
  assert.ok(e.codici.includes('FILEID_RIPETUTO'))
  assert.equal(esito(b, s.atteso, ['FILEID_RIPETUTO']).ok, false, 'restano gli altri codici: il file 2 non ha più un record')
  // Struttura troncata e non DICOM.
  assert.deepEqual(esito(giusto.subarray(0, giusto.length - 5), s.atteso).codici, ['STRUTTURA'])
  assert.deepEqual(esito(new Uint8Array(200), s.atteso).codici, ['NON_DICOM'])
  // Meta guasto: SOP Class del DICOMDIR cambiata (stessa lunghezza dell'originale).
  b = Uint8Array.from(giusto)
  const m = (leggiStrutturaDicomdir(b).struttura as { meta: Map<number, { pos: number }> }).meta.get(T(2, 2)) as { pos: number }
  b[m.pos + 19] = 0x39
  assert.deepEqual(esito(b, s.atteso).codici, ['META'])
  // (0004,1212) diverso da zero: «FFFF non deve mai esserci».
  b = Uint8Array.from(giusto)
  const c = (leggiStrutturaDicomdir(b).struttura as { principale: Map<number, { pos: number }> }).principale.get(T(4, 0x1212)) as { pos: number }
  b[c.pos] = 0xff
  b[c.pos + 1] = 0xff
  assert.deepEqual(esito(b, s.atteso).codici, ['CONSISTENZA'])
})

test('byte dopo la sequenza dei record: rifiutati come STRUTTURA', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  const coda = Uint8Array.from([...giusto, 0, 0, 0, 0])
  assert.deepEqual(esito(coda, s.atteso).codici, ['STRUTTURA'])
  assert.equal(leggiStrutturaDicomdir(coda).errore?.dettaglio, 'byte dopo la fine della sequenza')
})

test('due sequenze (0004,1220): la prima chiude i record, la seconda è «byte dopo la sequenza» anche se è valida da sola', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  const g = leggiStrutturaDicomdir(giusto).struttura as { principale: Map<number, { pos: number; len: number }>; records: RecordFisico[] }
  // Una sequenza (0004,1220) vuota prima di quella vera, con gli offset spostati di 12 byte (la sua intestazione):
  // la vera è l'ultima, e presa da sola il file sarebbe giusto.
  const posInserzione = (g.principale.get(T(4, 0x1220)) as { pos: number }).pos - 12
  const vuota = Buffer.alloc(12)
  vuota.writeUInt16LE(0x0004, 0)
  vuota.writeUInt16LE(0x1220, 2)
  vuota.write('SQ', 4, 'latin1')
  const doppio = Uint8Array.from(Buffer.concat([giusto.subarray(0, posInserzione), vuota, giusto.subarray(posInserzione)]))
  const dv = new DataView(doppio.buffer)
  const offsetDa = (pos: number): void => {
    const v = dv.getUint32(pos, true)
    if (v !== 0) dv.setUint32(pos, v + 12, true)
  }
  offsetDa((g.principale.get(T(4, 0x1200)) as { pos: number }).pos)
  offsetDa((g.principale.get(T(4, 0x1202)) as { pos: number }).pos)
  for (const r of g.records) {
    for (const t of [T(4, 0x1400), T(4, 0x1420)]) {
      const v = r.valori.get(t)
      if (v) offsetDa(v.pos + 12)
    }
  }
  const d = leggiStrutturaDicomdir(doppio)
  assert.equal(d.errore?.codice, 'STRUTTURA')
  assert.equal(d.errore?.dettaglio, 'byte dopo la fine della sequenza')
  assert.deepEqual(esito(doppio, s.atteso).codici, ['STRUTTURA'])
})

test('tipi di record: solo i cinque che Lastra scrive; ogni altro è TIPO_SCONOSCIUTO anche dove lo standard lo ammette (1.3.15, B1)', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  assert.equal(esito(giusto, s.atteso).ok, true, 'PATIENT, STUDY, SERIES, IMAGE, ENCAP DOC passano')
  // Ognuno al posto del tipo di un record, con lo stesso numero di byte (il valore è riempito a lunghezza pari).
  const altri: Array<[sostituito: string, n: number, nuovo: string]> = [
    ['IMAGE', 0, 'PLAN'], // una foglia ammessa sotto SERIES da PS3.3 F.4-1
    ['IMAGE', 1, 'TRACT'],
    ['ENCAP DOC', 0, 'RAW DATA'],
    ['PATIENT', 0, 'PRIVATE'] // ammesso ovunque dallo standard
  ]
  for (const [vecchio, n, nuovo] of altri) {
    const b = Uint8Array.from(giusto)
    const v = rec(b, vecchio, n).valori.get(T(4, 0x1430)) as { pos: number; len: number }
    b.set(Buffer.from(nuovo.padEnd(v.len, ' '), 'latin1'), v.pos)
    const e = esito(b, s.atteso)
    assert.equal(e.ok, false, `${vecchio} → ${nuovo}: deve essere rosso`)
    assert.ok(e.codici.includes('TIPO_SCONOSCIUTO'), `${vecchio} → ${nuovo}: atteso TIPO_SCONOSCIUTO, dati ${[...new Set(e.codici)].join(',')}`)
  }
})

// Il tipo del record è un valore del file, e SOTTO e PRESENTI sono cercati per tipo: un tipo che è il
// nome di una proprietà di Object.prototype non deve sollevare, deve dare TIPO_SCONOSCIUTO come ogni altro.
test('tipi di record: toString e __proto__ (nomi del prototipo) sono TIPO_SCONOSCIUTO, non un\'eccezione (1.3.16, V7)', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  // Sostituzione a lunghezza uguale: toString (8) al posto di PATIENT (7, riempito a 8), __proto__ (9) al posto di ENCAP DOC (9).
  const altri: Array<[sostituito: string, nuovo: string]> = [
    ['PATIENT', 'toString'],
    ['ENCAP DOC', '__proto__']
  ]
  for (const [vecchio, nuovo] of altri) {
    const b = Uint8Array.from(giusto)
    const v = rec(b, vecchio, 0).valori.get(T(4, 0x1430)) as { pos: number; len: number }
    assert.ok(nuovo.length <= v.len, `${nuovo} entra al posto di ${vecchio}`)
    b.set(Buffer.from(nuovo.padEnd(v.len, ' '), 'latin1'), v.pos)
    let e: ReturnType<typeof esito> | undefined
    assert.doesNotThrow(() => (e = esito(b, s.atteso)), `${vecchio} → ${nuovo}: il verificatore non deve sollevare`)
    assert.ok(e && !e.ok && e.codici.includes('TIPO_SCONOSCIUTO'), `${vecchio} → ${nuovo}: atteso TIPO_SCONOSCIUTO, dati ${e?.codici.join(',')}`)
    misura(`rosso «${vecchio} → ${nuovo}»: ${[...new Set(e?.codici)].join(', ')}`)
  }
})

// =================================================================================================
// Script Python con pydicom

function esegui(cartella: string): { codice: number; uscita: string } {
  const r = spawnSync('python3', [SCRIPT_PY, cartella], { encoding: 'utf8' })
  return { codice: r.status ?? -1, uscita: `${r.stdout}${r.stderr}` }
}

function scriviCartella(radice: string, s: Scenario, dicomdir: Uint8Array): void {
  for (const f of s.ing.files) {
    const p = path.join(radice, ...f.fileId)
    mkdirSync(path.dirname(p), { recursive: true })
    writeFileSync(p, part10(f))
  }
  writeFileSync(path.join(radice, 'DICOMDIR'), dicomdir)
}

test('scripts/verifica-esportazione.py (pydicom): verde sul giusto, rosso su almeno tre dei rossi, su una cartella vera', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'lastra-e1b-'))
  try {
    for (const [nome, sc] of [
      ['completo ISO_IR 100', scenarioCompleto()],
      ['soli referti ISO_IR 192', scenarioSoliReferti()],
      ['Type 1 mancanti', scenarioType1Mancanti()]
    ] as const) {
      const dir = path.join(tmp, nome.replace(/\W+/g, '_'))
      mkdirSync(dir)
      scriviCartella(dir, sc, scriviDicomdir(sc.ing))
      const r = esegui(dir)
      assert.equal(r.codice, 0, `${nome}: ${r.uscita}`)
      misura(`python, cartella «${nome}» giusta: exit ${r.codice}; ${r.uscita.trim().split('\n').pop()}`)
    }

    const s = scenarioCompleto()
    const dir = path.join(tmp, 'rossi')
    mkdirSync(dir)
    const giusto = scriviDicomdir(s.ing)
    scriviCartella(dir, s, giusto)
    // Gli stessi rossi sui byte, più due sul disco (record senza file, file senza record).
    const attesi: Record<string, string> = {
      'due File ID scambiati fra due immagini': 'SOP_ISTANZA_DIVERSA',
      'offset di radice guasto: (0004,1200) spostato di un byte': 'RADICE_PRIMO_NON_ITEM',
      'offset di radice guasto: (0004,1202) spostato di un byte': 'RADICE_ULTIMO_NON_ITEM',
      "offset che punta all'inizio del valore invece che dell'item: (0004,1420) di una serie +8": 'FIGLIO_NON_ITEM',
      'foglia sotto la serie sbagliata: figli delle serie 1 e 2 scambiati': 'SERIE_NON_CORRISPONDE',
      'due record con lo stesso SOP, un solo file con quel SOP': 'SOP_RIPETUTO',
      "(0004,1202) punta all'inizio di uno STUDY": 'ULTIMO_RADICE_DIVERSO',
      '(0004,1202) a zero con la catena di radice piena': 'ULTIMO_RADICE_DIVERSO',
      'ciclo nella catena di radice con tutti gli item raggiungibili (il PATIENT punta a se stesso)': 'CICLO',
      "ciclo nella catena delle serie con tutti gli item raggiungibili (l'ultima serie torna alla prima)": 'CICLO',
      "un item raggiunto da due catene (le serie 1 e 2 hanno lo stesso primo figlio)": 'ITEM_RIFERITO_DUE_VOLTE',
      'ramo staccato: la serie 2 e i suoi figli non sono più raggiungibili': 'IRRAGGIUNGIBILE',
      'flag (0004,1410) a 0000 (record «cancellato»)': 'FLAG_NON_FFFF',
      'tipo del record alterato: una SERIES diventa STUDY': 'GERARCHIA',
      "(0004,1200) punta all'inizio dello STUDY: la catena di radice ha un record che non è PATIENT": 'RADICE_NON_PATIENT',
      '(0004,1200) a zero con i record presenti': 'RADICE_VUOTA_CON_RECORD',
      'tipo del record alterato: un IMAGE diventa IMAGX': 'TIPO_SCONOSCIUTO',
      "record IMAGE senza (0004,1500): l'elemento cambia tag": 'FILEID_MANCANTE',
      'due serie con lo stesso SeriesInstanceUID nel DICOMDIR': 'SERIE_UID_RIPETUTA'
    }
    let rosseViste = 0
    for (const r of rossi) {
      const codice = attesi[r.nome]
      if (!codice) continue
      const b = Uint8Array.from(giusto)
      r.muta(b, s)
      writeFileSync(path.join(dir, 'DICOMDIR'), b)
      const out = esegui(dir)
      assert.equal(out.codice, 1, `python deve uscire 1 su «${r.nome}»: ${out.uscita}`)
      assert.ok(out.uscita.includes(codice), `python: «${r.nome}» deve riportare ${codice}: ${out.uscita}`)
      rosseViste++
      misura(`python, rosso «${r.nome}»: exit ${out.codice}, ${codice} riportato`)
    }
    assert.ok(rosseViste >= 3, 'almeno tre rossi')
    // Una chiave di `attesi` che non corrisponde a nessun rosso è un rosso saltato in silenzio.
    const nomiRossi = new Set(rossi.map((x) => x.nome))
    for (const k of Object.keys(attesi)) assert.ok(nomiRossi.has(k), `attesi: nessun rosso si chiama «${k}»`)
    // Sul disco, col DICOMDIR giusto.
    writeFileSync(path.join(dir, 'DICOMDIR'), giusto)
    rmSync(path.join(dir, 'DICOM', 'SE000001', 'IM000003'))
    let out = esegui(dir)
    assert.equal(out.codice, 1)
    assert.ok(out.uscita.includes('RECORD_SENZA_FILE'), out.uscita)
    misura(`python, rosso «record senza il file sul disco»: exit ${out.codice}, RECORD_SENZA_FILE`)
    writeFileSync(path.join(dir, 'DICOM', 'SE000001', 'IM000003'), part10(s.ing.files[2]))
    writeFileSync(path.join(dir, 'DICOM', 'SE000001', 'IM000009'), part10(s.ing.files[2]))
    out = esegui(dir)
    assert.equal(out.codice, 1)
    assert.ok(out.uscita.includes('FILE_SENZA_RECORD'), out.uscita)
    misura(`python, rosso «file sul disco senza record»: exit ${out.codice}, FILE_SENZA_RECORD`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('scripts/verifica-esportazione.py: un CDA (104.2) scritto come ENCAP DOC è rosso come per il verificatore TypeScript (1.3.16, V5)', () => {
  const s = scenarioCompleto()
  const pid = s.atteso.patientId
  const tmp = mkdtempSync(path.join(tmpdir(), 'lastra-v5-'))
  try {
    // Solo il PDF (104.1) è un ENCAP DOC, come nel motore: un CDA o uno STL scritto come ENCAP DOC per il
    // verificatore TypeScript è TIPO_FOGLIA, e lo script deve dire lo stesso.
    for (const classe of ['1.2.840.10008.5.1.4.1.1.104.2', '1.2.840.10008.5.1.4.1.1.104.3']) {
      const lista = s.ing.files.map((f) => (f.tipo === 'ENCAP DOC' ? { ...f, sopClassUid: classe } : f))
      const ing = { ...s.ing, files: lista }
      const b = scriviDicomdir(ing)
      const ts = esito(b, atteso(lista, pid))
      assert.ok(!ts.ok && ts.codici.includes('TIPO_FOGLIA'), `${classe}: il verificatore TypeScript dice TIPO_FOGLIA, dati ${ts.codici.join(',')}`)
      const dir = path.join(tmp, classe.split('.').pop() as string)
      mkdirSync(dir)
      scriviCartella(dir, { ing, atteso: atteso(lista, pid) }, b)
      const out = esegui(dir)
      assert.equal(out.codice, 1, `python deve uscire 1 su un documento ${classe} scritto come ENCAP DOC: ${out.uscita}`)
      assert.ok(out.uscita.includes('TIPO_FOGLIA'), `python: TIPO_FOGLIA atteso, dati ${out.uscita}`)
      misura(`python, rosso «${classe} come ENCAP DOC»: exit ${out.codice}, TIPO_FOGLIA riportato`)
    }
    // E il rovescio: un record IMAGE con la classe di un CDA non è un'immagine (E5-3b), e lo script non deve
    // spostare il buco restringendo l'altro lato.
    for (const classe of ['1.2.840.10008.5.1.4.1.1.104.2', '1.2.840.10008.5.1.4.1.1.104.5']) {
      const lista = s.ing.files.map((f, i) => (i === 0 ? { ...f, sopClassUid: classe } : f))
      const ing = { ...s.ing, files: lista }
      const b = scriviDicomdir(ing)
      const ts = esito(b, atteso(lista, pid))
      assert.ok(!ts.ok && ts.codici.includes('TIPO_FOGLIA'), `${classe} come IMAGE: il verificatore TypeScript dice TIPO_FOGLIA, dati ${ts.codici.join(',')}`)
      const dir = path.join(tmp, `img${classe.split('.').pop()}`)
      mkdirSync(dir)
      scriviCartella(dir, { ing, atteso: atteso(lista, pid) }, b)
      const out = esegui(dir)
      assert.equal(out.codice, 1, `python deve uscire 1 su un record IMAGE con la classe ${classe}: ${out.uscita}`)
      assert.ok(out.uscita.includes('TIPO_FOGLIA'), `python: TIPO_FOGLIA atteso, dati ${out.uscita}`)
      misura(`python, rosso «${classe} come IMAGE»: exit ${out.codice}, TIPO_FOGLIA riportato`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('rossi: Patient ID e Study UID ripetuti in due record (due alberi nello stesso DICOMDIR)', () => {
  const a = scenarioCompleto()
  const altro = scenarioSoliReferti()
  altro.ing.riferimento = { charset: 'ISO_IR 100', patientId: L1('PAZ-ÉÈ1') }
  altro.ing.files.forEach((f, i) => {
    f.studyInstanceUid = STUDIO // lo stesso studio del primo albero
    f.seriesInstanceUid = `${STUDIO}.9${i}`
    f.sopInstanceUid = `${f.seriesInstanceUid}.1`
    f.fileId = ['DICOM', 'ALTRO', `DOC0000${i + 1}`]
  })
  const par = { fileSetUid: FILE_SET_UID, uidImplementazione: UID_IMPL }
  const due = assemblaDicomdir(par, [costruisciAlbero(a.ing), costruisciAlbero(altro.ing)])
  const e = esito(due, a.atteso)
  assert.ok(e.codici.includes('PAZIENTE_ID_RIPETUTO'), e.codici.join(','))
  assert.ok(e.codici.includes('STUDY_UID_RIPETUTO'), e.codici.join(','))
  assert.equal(esito(due, a.atteso, ['PAZIENTE_ID_RIPETUTO', 'STUDY_UID_RIPETUTO']).codici.some((c) => c.endsWith('_RIPETUTO') && c !== 'FILEID_RIPETUTO'), false)
  misura(`rosso «Patient ID e Study UID ripetuti in due alberi»: ${[...new Set(e.codici)].join(', ')}`)
})

test('rossi sul meta: Transfer Syntax del DICOMDIR diversa, File-set UID vuoto', () => {
  const s = scenarioCompleto()
  const giusto = scriviDicomdir(s.ing)
  const meta = (leggiStrutturaDicomdir(giusto).struttura as { meta: Map<number, { pos: number; len: number }> }).meta
  let b = Uint8Array.from(giusto)
  b[(meta.get(T(2, 0x10)) as { pos: number }).pos + 19] = 0x30 // 1.2.840.10008.1.2.1 -> 1.2.840.10008.1.2.0
  assert.deepEqual(esito(b, s.atteso).codici, ['META'])
  b = Uint8Array.from(giusto)
  const u = meta.get(T(2, 3)) as { pos: number; len: number }
  b.fill(0, u.pos, u.pos + u.len)
  assert.deepEqual(esito(b, s.atteso).codici, ['META'])
})

test('copertura: ogni codice d\'errore del verificatore è uscito da almeno un rosso', () => {
  const senzaRosso = CODICI_ERRORE.filter((c) => !codiciVisti.has(c))
  assert.deepEqual(senzaRosso, [], `codici senza rosso: ${senzaRosso.join(', ')}`)
  misura(`copertura: ${CODICI_ERRORE.length} codici d'errore, tutti usciti da almeno un rosso`)
})

// =================================================================================================

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(err as Error).stack ?? (err as Error).message}`)
  }
}

console.log('\nmisure:')
for (const riga of misure) console.log(`  ${riga}`)
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
