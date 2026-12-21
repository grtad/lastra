// Il censimento del main per l'esportazione: serie e tipo di ogni
// file, PatientID di ogni record ad accumulo con la fonte, studio ambiguo per il main, e le coppie
// (chiave, percorso) del renderer. Registro vero, semantica win32 verificata da macOS.
import assert from 'node:assert/strict'
import nodePath from 'node:path'
import {
  leggiCoppieEsportazione,
  leggiPercorsiChiusura,
  manopoleGuardia,
  RegistroAperture
} from '../src/main/dicomfs-guard'
import { seriesKeyOf as seriesKeyOfShared, chiaveSenzaUid, fallbackStudyKey } from '../src/shared/chiave-studio'
import { seriesKeyOf as seriesKeyOfRenderer } from '../src/renderer/src/dicom/organize'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const caso = (nome: string, fn: () => void): void => void casi.push([nome, fn])

const W = nodePath.win32
const K1 = 'scan-0001'
const K2 = 'scan-0002'
const X = '1.2.826.0.1.3680043.9999.39.1'
const Y = '1.2.826.0.1.3680043.9999.39.2'
const SER_X = '1.2.826.0.1.3680043.9999.39.1.1'
const SER_Y = '1.2.826.0.1.3680043.9999.39.2.1'

function registro(...chiavi: string[]): RegistroAperture {
  const r = new RegistroAperture(W, true)
  for (const k of chiavi) r.registra(k, 'D:\\', 11)
  return r
}

// ---------------------------------------------------------------------------------------------
// seriesKeyOf in shared/

caso('seriesKeyOf: lo UID di serie se c\'è; se no studio e numero di serie; se no `x`', () => {
  assert.equal(seriesKeyOfShared({ seriesInstanceUID: SER_X, seriesNumber: 3 }, X), SER_X)
  assert.equal(seriesKeyOfShared({ seriesNumber: 3 }, X), `${X}|serie-3`)
  assert.equal(seriesKeyOfShared({}, X), `${X}|serie-x`)
  assert.equal(seriesKeyOfShared({ seriesNumber: 0 }, X), `${X}|serie-0`, 'il numero 0 è un numero')
})

caso('seriesKeyOf: il renderer riesporta la stessa funzione, non una copia', () => {
  assert.equal(seriesKeyOfRenderer, seriesKeyOfShared)
})

caso('chiave sintetica di studio: prefisso condiviso e riconoscimento', () => {
  const k = fallbackStudyKey({ filePath: 'D:\\A\\B\\I1', patientId: 'P', studyDate: '20240101' })
  assert.ok(chiaveSenzaUid(k))
  assert.ok(!chiaveSenzaUid(X))
})

// ---------------------------------------------------------------------------------------------
// registraIstanze: serie, tipo, censimento

caso('serie e tipo: un\'immagine ha serie e tipo immagine; un referto ha tipo referto e nessuna serie', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\DICOM\\X\\S1\\I1', sopInstanceUID: '1.1', studyInstanceUID: X, seriesInstanceUID: SER_X }])
  r.registraIstanze(K1, [{ filePath: 'D:\\DICOM\\X\\DOC1', sopInstanceUID: '1.2', studyInstanceUID: X, seriesInstanceUID: SER_X }], 'referto')
  assert.deepEqual(r.censimento(K1, 'D:\\DICOM\\X\\S1\\I1'), { studio: X, serie: SER_X, tipo: 'immagine', sop: '1.1' })
  assert.deepEqual(r.censimento(K1, 'D:\\DICOM\\X\\DOC1'), { studio: X, serie: undefined, tipo: 'referto', sop: '1.2' })
})

caso('serie senza SeriesInstanceUID: chiave di ripiego con lo studio e il numero di serie', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', sopInstanceUID: '1.1', studyInstanceUID: X, seriesNumber: 4 }])
  assert.equal(r.censimento(K1, 'D:\\A\\I1')?.serie, `${X}|serie-4`)
})

caso('un record senza SOP è censito (studio, serie, tipo) anche se non ha atteso', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', studyInstanceUID: X, seriesInstanceUID: SER_X }])
  assert.deepEqual(r.censimento(K1, 'D:\\A\\I1'), { studio: X, serie: SER_X, tipo: 'immagine', sop: undefined })
})

caso('percorsi senza maiuscole: lo stesso file scritto in due modi è una voce sola (come studioDi e sop)', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\DICOM\\I1', sopInstanceUID: '1.1', studyInstanceUID: X }])
  assert.equal(r.censimento(K1, 'd:\\dicom\\i1')?.sop, '1.1')
})

caso('chiave sconosciuta o file non censito: nessun censimento', () => {
  const r = registro(K1)
  assert.equal(r.censimento('scan-9999', 'D:\\A\\I1'), undefined)
  assert.equal(r.censimento(K1, 'D:\\A\\I1'), undefined)
  assert.deepEqual(r.censitoPaziente('scan-9999', 'D:\\A\\I1'), [])
})

// ---------------------------------------------------------------------------------------------
// anagraficaDi: ad accumulo, con la fonte

caso('anagraficaDi: il PatientID di un record SENZA SOP si conserva (fatto 5-bis)', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\DOC\\R1', studyInstanceUID: X, patientId: 'TEST-8' }], 'referto')
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\DOC\\R1'), [{ valore: 'TEST-8', fonte: 'header' }])
})

caso('anagraficaDi: fonte header se fromHeader non è falso, dicomdir se è falso', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [
    { filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P1' },
    { filePath: 'D:\\A\\I2', studyInstanceUID: X, patientId: 'P2', fromHeader: true, sopInstanceUID: '5.2' },
    { filePath: 'D:\\A\\I3', studyInstanceUID: X, patientId: 'P3', fromHeader: false, sopInstanceUID: '5.3' }
  ])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I1'), [{ valore: 'P1', fonte: 'header' }])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I2'), [{ valore: 'P2', fonte: 'header' }])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I3'), [{ valore: 'P3', fonte: 'dicomdir' }])
})

const DOPPIO_PIENO_VUOTO = [
  { filePath: 'D:\\DOC\\R1', studyInstanceUID: X, patientId: 'TEST-8', fromHeader: false },
  { filePath: 'D:\\DOC\\R1', studyInstanceUID: X, patientId: undefined, fromHeader: false }
]

caso('anagraficaDi: lo stesso percorso due volte, TEST-8 poi vuoto: TEST-8 resta (nei due ordini)', () => {
  for (const ordine of [DOPPIO_PIENO_VUOTO, [...DOPPIO_PIENO_VUOTO].reverse()]) {
    const r = registro(K1)
    r.registraIstanze(K1, ordine, 'referto')
    assert.deepEqual(r.censitoPaziente(K1, 'D:\\DOC\\R1'), [{ valore: 'TEST-8', fonte: 'dicomdir' }])
  }
})

caso('anagraficaDi: lo stesso percorso in due lotti separati si accumula, e un valore ripetuto non raddoppia', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P1' }])
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P1' }])
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P2', fromHeader: false }])
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', studyInstanceUID: X }])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I1'), [
    { valore: 'P1', fonte: 'header' },
    { valore: 'P2', fonte: 'dicomdir' }
  ])
})

caso('anagraficaDi: lo stesso valore da due fonti resta con le due fonti', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [
    { filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P1', fromHeader: false },
    { filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P1' }
  ])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I1'), [
    { valore: 'P1', fonte: 'dicomdir' },
    { valore: 'P1', fonte: 'header' }
  ])
})

caso('anagraficaDi: il valore è quello pulito (senza spazi né NUL di riempimento); vuoto non conta', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [
    { filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: ' P1\0 ' },
    { filePath: 'D:\\A\\I2', studyInstanceUID: X, patientId: '   ' }
  ])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I1'), [{ valore: 'P1', fonte: 'header' }])
  assert.deepEqual(r.censitoPaziente(K1, 'D:\\A\\I2'), [])
})

caso('anagraficaDi: censitoPaziente restituisce una copia', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\I1', studyInstanceUID: X, patientId: 'P1' }])
  r.censitoPaziente(K1, 'D:\\A\\I1').push({ valore: 'ALTRO', fonte: 'header' })
  assert.equal(r.censitoPaziente(K1, 'D:\\A\\I1').length, 1)
})

caso('anagraficaDi: NON esiste anagraficaStudio (tolta dalla settima stesura)', () => {
  const r = registro(K1) as unknown as Record<string, unknown>
  assert.equal('anagraficaStudio' in r, false)
  const a = (r as unknown as RegistroAperture).get(K1) as unknown as Record<string, unknown>
  assert.equal('anagraficaStudio' in a, false)
})

caso('senzaAccumulo (manopola): TEST-8 poi vuoto perde TEST-8 in uno dei due ordini', () => {
  manopoleGuardia.senzaAccumulo = true
  try {
    const persi = [DOPPIO_PIENO_VUOTO, [...DOPPIO_PIENO_VUOTO].reverse()].map((ordine) => {
      const r = registro(K1)
      r.registraIstanze(K1, ordine, 'referto')
      return r.censitoPaziente(K1, 'D:\\DOC\\R1').length === 0
    })
    assert.deepEqual(persi, [true, false], 'perso solo quando il record vuoto viene dopo')
  } finally {
    manopoleGuardia.senzaAccumulo = false
  }
})

// ---------------------------------------------------------------------------------------------
// Studio ambiguo per il main

function immagine(file: string, studio: string, serie: string | undefined, sop: string, extra: object = {}) {
  return { filePath: file, sopInstanceUID: sop, studyInstanceUID: studio, seriesInstanceUID: serie, ...extra }
}

caso('ambiguo: uno studio con la chiave sintetica `senza-uid|…`', () => {
  const r = registro(K1)
  const k = fallbackStudyKey({ filePath: 'D:\\C\\I1', patientId: 'P', studyDate: '20240101' })
  r.registraIstanze(K1, [{ filePath: 'D:\\C\\I1', sopInstanceUID: '3.1' }])
  assert.equal(r.studioAmbiguo(k), true)
})

caso('non ambiguo: due studi con serie diverse', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [immagine('D:\\X\\I1', X, SER_X, '1.1'), immagine('D:\\Y\\I1', Y, SER_Y, '2.1')])
  assert.equal(r.studioAmbiguo(X), false)
  assert.equal(r.studioAmbiguo(Y), false)
})

caso('ambiguo: serie condivisa fra due studi, anche se l\'esportazione prenderebbe soli file propri', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [immagine('D:\\X\\I1', X, SER_X, '1.1'), immagine('D:\\Y\\I1', Y, SER_X, '2.1')])
  assert.equal(r.studioAmbiguo(X), true)
  assert.equal(r.studioAmbiguo(Y), true)
})

caso('ambiguo: collisione di serie via copia con lo stesso SOP sotto un altro studio (un\'altra apertura)', () => {
  const r = registro(K1, K2)
  r.registraIstanze(K1, [immagine('D:\\X\\I1', X, SER_X, '1.1')])
  r.registraIstanze(K2, [immagine('D:\\Copia\\I1', Y, SER_X, '1.1')])
  assert.equal(r.studioAmbiguo(X), true)
  assert.equal(r.studioAmbiguo(X, [K1]), false, 'con la sola apertura K1 lo studio è pulito')
})

caso('non ambiguo: serie senza UID in due studi (la chiave di ripiego porta lo studio)', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [
    immagine('D:\\X\\I1', X, undefined, '1.1', { seriesNumber: 1 }),
    immagine('D:\\Y\\I1', Y, undefined, '2.1', { seriesNumber: 1 })
  ])
  assert.equal(r.studioAmbiguo(X), false)
})

caso('un referto con lo stesso SeriesInstanceUID di un\'immagine di un altro studio non rende ambigui (i referti non hanno serie)', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [immagine('D:\\X\\I1', X, SER_X, '1.1')])
  r.registraIstanze(K1, [immagine('D:\\Y\\DOC1', Y, SER_X, '2.1')], 'referto')
  assert.equal(r.studioAmbiguo(X), false)
  assert.equal(r.studioAmbiguo(Y), false)
})

caso('un altro studio con serie sue, nella stessa apertura, non tocca lo studio pulito', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [
    immagine('D:\\X\\I1', X, SER_X, '1.1'),
    immagine('D:\\Y\\I1', Y, SER_Y, '2.1'),
    immagine('D:\\Y\\I2', Y, SER_X + '.9', '2.2')
  ])
  assert.equal(r.studioAmbiguo(X), false)
})

// ---------------------------------------------------------------------------------------------
// Coppie (chiave, percorso) di export:start

const W_MAX = 200_000
const opW = { path: W, insensibile: true }
const coppia = (chiave: string, percorso: string): { chiave: string; percorso: string } => ({ chiave, percorso })

caso('coppie: forma giusta, percorsi risolti, una coppia per voce nell\'ordine ricevuto', () => {
  const e = leggiCoppieEsportazione([coppia(K1, 'D:\\DICOM\\.\\X\\I1'), coppia(K2, 'D:\\DICOM\\X\\I2')], W_MAX, opW)
  assert.deepEqual(e, { esito: 'ok', coppie: [coppia(K1, 'D:\\DICOM\\X\\I1'), coppia(K2, 'D:\\DICOM\\X\\I2')] })
})

caso('coppie: non un array, o una voce che non è un oggetto, o una chiave di forma sbagliata: rifiutata (forma)', () => {
  for (const v of [null, 'x', {}, [null], ['D:\\A\\I1'], [[K1, 'D:\\A\\I1']], [coppia('SCAN 1', 'D:\\A\\I1')], [coppia('', 'D:\\A\\I1')], [coppia('a'.repeat(65), 'D:\\A\\I1')], [{ chiave: K1 }], [{ percorso: 'D:\\A\\I1' }]]) {
    assert.deepEqual(leggiCoppieEsportazione(v, W_MAX, opW), { esito: 'rifiutata', motivo: 'forma' }, JSON.stringify(v))
  }
})

caso('coppie: le stesse regole di percorso di leggiPercorsiChiusura (relativo, senza unità, vuoto, lungo)', () => {
  const percorsi = ['', 'DICOM\\I1', '\\DICOM\\I1', '///DICOM', 'D:rel', 'C:\\ok\\I1', '\\\\server\\share\\x', '\\\\?\\C:\\x', 'D:\\' + 'a'.repeat(4100)]
  for (const p of percorsi) {
    const chiusura = leggiPercorsiChiusura([p], 10, W) !== null
    const coppie = leggiCoppieEsportazione([coppia(K1, p)], 10, opW).esito === 'ok'
    assert.equal(coppie, chiusura, `parità sul percorso ${JSON.stringify(p).slice(0, 40)}`)
  }
  assert.equal(leggiCoppieEsportazione([coppia(K1, 'C:\\ok\\I1')], 10, opW).esito, 'ok')
  assert.equal(leggiCoppieEsportazione([coppia(K1, 'DICOM\\I1')], 10, opW).esito, 'rifiutata')
})

caso('coppie: le stesse regole con la semantica posix', () => {
  const P = nodePath.posix
  assert.equal(leggiCoppieEsportazione([coppia(K1, '/Volumes/CD/I1')], 10, { path: P, insensibile: false }).esito, 'ok')
  assert.equal(leggiCoppieEsportazione([coppia(K1, 'Volumes/CD/I1')], 10, { path: P, insensibile: false }).esito, 'rifiutata')
})

caso('coppie: più del massimo: rifiutata (troppe)', () => {
  const v = [coppia(K1, 'D:\\A\\I1'), coppia(K1, 'D:\\A\\I2'), coppia(K1, 'D:\\A\\I3')]
  assert.deepEqual(leggiCoppieEsportazione(v, 2, opW), { esito: 'rifiutata', motivo: 'troppe' })
  assert.equal(leggiCoppieEsportazione(v, 3, opW).esito, 'ok')
})

caso('coppie: il tetto sul totale dei caratteri (8 MB) vale come per la chiusura', () => {
  const lungo = (i: number): string => `D:\\${String(i).padStart(4, '0')}${'a'.repeat(4000)}`
  const v = Array.from({ length: 2200 }, (_, i) => coppia(K1, lungo(i)))
  assert.equal(leggiCoppieEsportazione(v, W_MAX, opW).esito, 'rifiutata')
  assert.equal(leggiPercorsiChiusura(v.map((c) => c.percorso), W_MAX, W), null, 'la chiusura lo rifiuta allo stesso modo')
  assert.equal(leggiCoppieEsportazione(v.slice(0, 1000), W_MAX, opW).esito, 'ok')
})

caso('coppie: la stessa coppia due volte: rifiutata (coppia ripetuta), niente deduplica', () => {
  const v = [coppia(K1, 'D:\\A\\I1'), coppia(K1, 'D:\\A\\I2'), coppia(K1, 'D:\\A\\.\\I1')]
  assert.deepEqual(leggiCoppieEsportazione(v, W_MAX, opW), { esito: 'rifiutata', motivo: 'coppia ripetuta' })
})

caso('coppie: ripetuta anche scritta con maiuscole diverse dove il registro non le distingue', () => {
  const v = [coppia(K1, 'D:\\DICOM\\I1'), coppia(K1, 'd:\\dicom\\i1')]
  assert.deepEqual(leggiCoppieEsportazione(v, W_MAX, { path: W, insensibile: true }), { esito: 'rifiutata', motivo: 'coppia ripetuta' })
  assert.equal(leggiCoppieEsportazione(v, W_MAX, { path: W, insensibile: false }).esito, 'ok', 'con le maiuscole distinte sono due file')
})

caso('coppie: lo stesso percorso sotto due chiavi diverse è una coppia diversa (se i SOP non coincidono)', () => {
  const v = [coppia(K1, 'D:\\A\\I1'), coppia(K2, 'D:\\A\\I1')]
  assert.equal(leggiCoppieEsportazione(v, W_MAX, opW).esito, 'ok')
})

caso('coppie: lo stesso SOP in due voci diverse (copia sotto un altro percorso o un\'altra chiave): rifiutata (sop ripetuto)', () => {
  const r = registro(K1, K2)
  r.registraIstanze(K1, [immagine('D:\\A\\I1', X, SER_X, '1.1'), immagine('D:\\A\\I2', X, SER_X, '1.2'), { filePath: 'D:\\A\\NOSOP1', studyInstanceUID: X }, { filePath: 'D:\\A\\NOSOP2', studyInstanceUID: X }])
  r.registraIstanze(K2, [immagine('D:\\B\\I1', X, SER_X, '1.1')])
  const sopDi = (c: string, p: string): string | undefined => r.censimento(c, p)?.sop
  const copia = [coppia(K1, 'D:\\A\\I1'), coppia(K2, 'D:\\B\\I1')]
  assert.deepEqual(leggiCoppieEsportazione(copia, W_MAX, { ...opW, sopDi }), { esito: 'rifiutata', motivo: 'sop ripetuto' })
  const diverse = [coppia(K1, 'D:\\A\\I1'), coppia(K1, 'D:\\A\\I2')]
  assert.equal(leggiCoppieEsportazione(diverse, W_MAX, { ...opW, sopDi }).esito, 'ok')
})

caso('coppie: due voci senza SOP (record senza SOP) non sono «lo stesso SOP»', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [{ filePath: 'D:\\A\\NOSOP1', studyInstanceUID: X }, { filePath: 'D:\\A\\NOSOP2', studyInstanceUID: X }])
  const sopDi = (c: string, p: string): string | undefined => r.censimento(c, p)?.sop
  const v = [coppia(K1, 'D:\\A\\NOSOP1'), coppia(K1, 'D:\\A\\NOSOP2')]
  assert.equal(leggiCoppieEsportazione(v, W_MAX, { ...opW, sopDi }).esito, 'ok')
})

caso('coppie: il SOP si cerca con il percorso risolto (la forma `.\\` non lo nasconde)', () => {
  const r = registro(K1)
  r.registraIstanze(K1, [immagine('D:\\A\\I1', X, SER_X, '1.1'), immagine('D:\\A\\I2', X, SER_X, '1.1')])
  const sopDi = (c: string, p: string): string | undefined => r.censimento(c, p)?.sop
  const v = [coppia(K1, 'D:\\A\\.\\I1'), coppia(K1, 'D:\\A\\I2')]
  assert.deepEqual(leggiCoppieEsportazione(v, W_MAX, { ...opW, sopDi }), { esito: 'rifiutata', motivo: 'sop ripetuto' })
})

caso('coppie: leggiPercorsiChiusura non è cambiata (deduplica e risolve come prima)', () => {
  assert.deepEqual(leggiPercorsiChiusura(['D:\\A\\I1', 'D:\\A\\.\\I1', 'D:\\A\\I2'], 10, W), ['D:\\A\\I1', 'D:\\A\\I2'])
  assert.equal(leggiPercorsiChiusura(['DICOM\\I1'], 10, W), null)
  assert.equal(leggiPercorsiChiusura('x', 10, W), null)
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (error) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(error as Error).stack ?? (error as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
