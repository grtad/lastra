// Collaudo del lettore di DICOMDIR (src/main/dicomdir.ts).
//
// L'oracolo è un DICOMDIR **scritto da noi** (scripts/dicomdir-writer.mjs): si costruisce un
// albero noto, lo si scrive, lo si rilegge e si verifica che sia lo stesso. Questo permette di
// provare i casi che i due dischi reali non contengono e che nella pratica non si possono
// ordinare a un CD: record scritti in ordine sparso, record cancellati, offset rotti, percorsi
// che tentano di uscire dalla radice.
//
// Nessun dato di paziente vero entra qui dentro, e nessun file viene scritto su disco: tutto
// vive in memoria. I due DICOMDIR reali, se sono presenti in `diagnostica/`, vengono usati come
// prova aggiuntiva; se non ci sono, il collaudo passa lo stesso e lo dichiara.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseDicomdir, describeIndex, type DicomdirIndex } from '../src/main/dicomdir'
import { buildDicomdir } from './dicomdir-writer.mjs'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const misure: string[] = []
function test(nome: string, fn: () => void): void {
  casi.push([nome, fn])
}
function misura(riga: string): void {
  misure.push(riga)
}

const CT_SOP = '1.2.840.10008.5.1.4.1.1.2'
const SR_SOP = '1.2.840.10008.5.1.4.1.1.88.11'
const PDF_SOP = '1.2.840.10008.5.1.4.1.1.104.1'
const EXPLICIT_LE = '1.2.840.10008.1.2.1'

/** Fileset di riferimento: due serie di immagini più un referto strutturato da riconoscere. */
function filesetDiProva(): Parameters<typeof buildDicomdir>[0] {
  return {
    fileSetId: 'PROVA',
    patients: [
      {
        name: 'FANTOCCIO^TEST',
        id: 'TEST001',
        birthDate: '19700101',
        sex: 'M',
        studies: [
          {
            uid: '1.2.3.4.5',
            date: '20260716',
            time: '120000',
            accession: 'ACC001',
            description: 'Studio di prova',
            id: '1',
            series: [
              {
                uid: '1.2.3.4.5.1',
                number: 2,
                modality: 'CT',
                files: Array.from({ length: 5 }, (_, i) => ({
                  path: ['DICOM', `IM${String(i + 1).padStart(5, '0')}`],
                  sopClassUID: CT_SOP,
                  sopInstanceUID: `1.2.3.4.5.1.${i + 1}`,
                  transferSyntaxUID: EXPLICIT_LE,
                  instanceNumber: i + 1
                }))
              },
              {
                uid: '1.2.3.4.5.2',
                number: 3,
                modality: 'CT',
                files: [
                  {
                    path: ['DICOM', 'SUB', 'IM00100'],
                    sopClassUID: CT_SOP,
                    sopInstanceUID: '1.2.3.4.5.2.1',
                    transferSyntaxUID: EXPLICIT_LE,
                    instanceNumber: 1
                  },
                  {
                    path: ['DICOM', 'SR00001'],
                    sopClassUID: SR_SOP,
                    sopInstanceUID: '1.2.3.4.5.2.2',
                    transferSyntaxUID: EXPLICIT_LE,
                    recordType: 'SR DOCUMENT',
                    instanceNumber: 2
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
}

function leggi(fileset: Parameters<typeof buildDicomdir>[0], opzioni = {}): DicomdirIndex {
  const index = parseDicomdir(buildDicomdir(fileset, opzioni))
  assert.ok(index !== null, 'il DICOMDIR sintetico deve essere interpretabile')
  return index as DicomdirIndex
}

// =================================================================================================

test('albero completo: pazienti, studi, serie e file tornano quelli scritti', () => {
  const index = leggi(filesetDiProva())
  assert.equal(index.hierarchy, 'offsets', 'la gerarchia va ricostruita dagli offset')
  assert.equal(index.patients.length, 1)
  const p = index.patients[0]
  assert.equal(p.patientName, 'FANTOCCIO^TEST')
  assert.equal(p.patientId, 'TEST001')
  assert.equal(p.patientBirthDate, '19700101')
  assert.equal(p.patientSex, 'M')
  assert.equal(p.studies.length, 1)

  const st = p.studies[0]
  assert.equal(st.studyInstanceUID, '1.2.3.4.5')
  assert.equal(st.studyDate, '20260716')
  assert.equal(st.accessionNumber, 'ACC001')
  assert.equal(st.studyDescription, 'Studio di prova')
  assert.equal(st.series.length, 2)

  assert.equal(st.series[0].seriesInstanceUID, '1.2.3.4.5.1')
  assert.equal(st.series[0].seriesNumber, 2)
  assert.equal(st.series[0].modality, 'CT')
  assert.equal(st.series[0].files.length, 5)
  assert.equal(st.series[1].files.length, 2)
  assert.equal(index.fileCount, 7)
  assert.equal(index.brokenOffsets, 0)
  assert.equal(index.orphanRecords, 0)
  misura(`albero sintetico: ${describeIndex(index)}`)
})

test('i componenti del percorso sono separati dal backslash DICOM, non da quello di sistema', () => {
  const index = leggi(filesetDiProva())
  const serie = index.patients[0].studies[0].series
  assert.deepEqual(serie[0].files[0].fileIdComponents, ['DICOM', 'IM00001'])
  // Un percorso a tre componenti deve restare a tre: è il chiamante a ricomporlo con path.join
  // sulla cartella del DICOMDIR, e a passarlo dal contenimento percorsi.
  assert.deepEqual(serie[1].files[0].fileIdComponents, ['DICOM', 'SUB', 'IM00100'])
})

test('i record non-immagine sono riconoscibili per tipo, non scartati in silenzio', () => {
  const index = leggi(filesetDiProva())
  const files = index.patients[0].studies[0].series[1].files
  assert.equal(files[1].recordType, 'SR DOCUMENT')
  assert.equal(files[1].sopClassUID, SR_SOP)
  // Il conteggio li comprende: chi indicizza deve poterli contare mentre li scarta.
  assert.equal(index.fileCount, 7)
})

test('record ENCAP DOC (R3): titolo, MIME e data del contenuto tornano quelli scritti, senza aprire il file', () => {
  const fileset = filesetDiProva()
  fileset.patients[0].studies[0].series.push({
    uid: '1.2.3.4.5.9',
    number: 90,
    modality: 'DOC',
    files: [
      {
        path: ['REFERTO', 'RF0001'],
        sopClassUID: PDF_SOP,
        sopInstanceUID: '1.2.3.4.5.9.1',
        transferSyntaxUID: EXPLICIT_LE,
        recordType: 'ENCAP DOC',
        documentTitle: 'Referto di prova',
        mimeType: 'application/pdf',
        contentDate: '20260717'
      }
    ]
  })
  const index = leggi(fileset)
  const file = index.patients[0].studies[0].series[2].files[0]
  assert.equal(file.recordType, 'ENCAP DOC')
  assert.equal(file.sopClassUID, PDF_SOP)
  assert.equal(file.documentTitle, 'Referto di prova')
  assert.equal(file.mimeType, 'application/pdf')
  assert.equal(file.contentDate, '20260717')
  assert.deepEqual(file.fileIdComponents, ['REFERTO', 'RF0001'])
  // Gli altri tipi di record non guadagnano campi: un SR resta com'era.
  const sr = index.patients[0].studies[0].series[1].files[1]
  assert.equal(sr.documentTitle, undefined)
  assert.equal(sr.mimeType, undefined)
  assert.equal(index.fileCount, 8)
  // Il registro dice quanti, mai il titolo: il masterizzatore lo scrive e può essere il cognome.
  assert.equal(describeIndex(index).includes('Referto di prova'), false, 'describeIndex non porta il titolo')
  misura('record ENCAP DOC: titolo, MIME e data riletti dal solo DICOMDIR')
})

test('record ENCAP DOC senza titolo né data: campi assenti, non stringhe vuote', () => {
  const fileset = filesetDiProva()
  fileset.patients[0].studies[0].series.push({
    uid: '1.2.3.4.5.9',
    number: 90,
    modality: 'DOC',
    files: [
      {
        path: ['REFERTO', 'RF0001'],
        sopClassUID: PDF_SOP,
        sopInstanceUID: '1.2.3.4.5.9.1',
        recordType: 'ENCAP DOC'
      }
    ]
  })
  const file = leggi(fileset).patients[0].studies[0].series[2].files[0]
  assert.equal(file.documentTitle, undefined)
  assert.equal(file.mimeType, undefined)
  assert.equal(file.contentDate, undefined)
})

test('gerarchia dagli offset e non dall’ordine: record scritti al contrario', () => {
  // È la prova che i due CD reali non possono dare, perché scrivono i record già in ordine
  // gerarchico. Lo standard non lo impone: qui l'ordine fisico è ribaltato e l'albero
  // ricostruito deve restare identico.
  const dritto = leggi(filesetDiProva())
  const rovescio = leggi(filesetDiProva(), { ordineFisico: 'inverso' })
  assert.equal(rovescio.hierarchy, 'offsets')
  assert.deepEqual(
    rovescio.patients,
    dritto.patients,
    "l'ordine fisico dei record non deve cambiare l'albero"
  )
  misura('record scritti al contrario: albero identico a quello scritto in ordine')
})

test('un record fuori uso (0004,1410 = 0) viene saltato e dichiarato', () => {
  const fileset = filesetDiProva()
  fileset.patients[0].studies[0].series[0].files[2].inUse = 0
  const index = leggi(fileset)
  assert.equal(index.patients[0].studies[0].series[0].files.length, 4)
  assert.equal(index.inactiveRecords, 1)
  assert.equal(index.fileCount, 6)
})

test('un record foglia senza ReferencedFileID viene contato, non taciuto', () => {
  const fileset = filesetDiProva()
  delete fileset.patients[0].studies[0].series[0].files[1].path
  const index = leggi(fileset)
  assert.equal(index.patients[0].studies[0].series[0].files.length, 4)
  assert.equal(index.filesWithoutId, 1, 'un file dichiarato e senza percorso va contato')
})

test('offset radice che non punta a nessun record: ripiego sull’ordine, non silenzio', () => {
  const index = leggi(filesetDiProva(), { rootOffset: 999_999 })
  assert.equal(index.hierarchy, 'sequence', "senza offset validi si ricade sull'ordine dei record")
  assert.equal(index.fileCount, 7, 'il ripiego non deve perdere file')
  assert.equal(index.patients[0].studies[0].series.length, 2)
  misura('offset radice rotto: ripiego sull’ordine, 7 file su 7 recuperati')
})

test('byte che non sono un DICOMDIR: null, cioè scansione completa', () => {
  assert.equal(parseDicomdir(Buffer.alloc(4096, 0x41)), null, 'testo non è un DICOMDIR')
  assert.equal(parseDicomdir(Buffer.alloc(0)), null, 'file vuoto')
  // Part10 valido ma senza sequenza di direttorio: è un DICOM qualunque, non un indice.
  const senzaSequenza = buildDicomdir({ fileSetId: 'VUOTO', patients: [] })
  assert.equal(parseDicomdir(senzaSequenza), null, 'un fileset senza record non è utilizzabile')
})

test('più pazienti e più studi: nessun ramo si perde', () => {
  const fileset = filesetDiProva()
  const secondo = filesetDiProva().patients[0]
  secondo.id = 'TEST002'
  secondo.name = 'FANTOCCIO^DUE'
  secondo.studies[0].uid = '9.9.9'
  fileset.patients.push(secondo)
  fileset.patients[0].studies.push({
    uid: '1.2.3.4.6',
    date: '20260717',
    series: [
      {
        uid: '1.2.3.4.6.1',
        number: 1,
        modality: 'CR',
        files: [{ path: ['CR', 'IM1'], sopClassUID: CT_SOP, sopInstanceUID: '1.2.3.4.6.1.1' }]
      }
    ]
  })
  const index = leggi(fileset)
  assert.equal(index.patients.length, 2)
  assert.equal(index.patients[0].studies.length, 2)
  assert.equal(index.patients[1].studies.length, 1)
  assert.equal(index.fileCount, 15)
})

// =================================================================================================
// Prova aggiuntiva sui due DICOMDIR reali, se sono a portata di mano. Non sono nel repository
// (contengono dati anagrafici) e il collaudo non dipende da loro: se mancano, si dichiara.
// =================================================================================================

test('DICOMDIR reali, se disponibili: alberi coerenti e nessun record perso', () => {
  const attesi = [
    { file: 'DICOMDIR', serie: 24, file_: 4224 },
    { file: 'DICOMDIR_2', serie: 15, file_: 868 }
  ]
  // Dopo il bundling con esbuild `import.meta.dirname` è la cartella della cache, non
  // `scripts/`: gli script npm girano dalla radice del progetto, quindi si parte da lì.
  const base = path.join(process.cwd(), 'diagnostica')
  let trovati = 0
  for (const atteso of attesi) {
    const percorso = path.join(base, atteso.file)
    if (!existsSync(percorso)) continue
    trovati++
    const index = parseDicomdir(readFileSync(percorso))
    assert.ok(index !== null, `${atteso.file} deve essere interpretabile`)
    const idx = index as DicomdirIndex
    assert.equal(idx.hierarchy, 'offsets', `${atteso.file}: gerarchia dagli offset`)
    assert.equal(idx.brokenOffsets, 0, `${atteso.file}: nessun offset rotto`)
    assert.equal(idx.orphanRecords, 0, `${atteso.file}: nessun record orfano`)
    assert.equal(idx.filesWithoutId, 0, `${atteso.file}: nessun file senza percorso`)
    let serie = 0
    for (const p of idx.patients) for (const st of p.studies) serie += st.series.length
    assert.equal(serie, atteso.serie, `${atteso.file}: numero di serie`)
    assert.equal(idx.fileCount, atteso.file_, `${atteso.file}: numero di file referenziati`)
    // Ogni record della sequenza deve essere finito da qualche parte: la somma dei file, delle
    // serie, degli studi e dei pazienti più gli scartati deve dare il totale dei record.
    const collocati = idx.patients.length + studiDi(idx) + serie + idx.fileCount
    assert.equal(
      collocati + idx.inactiveRecords + idx.orphanRecords + idx.filesWithoutId,
      idx.totalRecords,
      `${atteso.file}: nessun record deve sparire fra quelli letti e quelli collocati`
    )
    misura(`${atteso.file} (reale): ${describeIndex(idx)}`)
  }
  if (trovati === 0) {
    misura('DICOMDIR reali non presenti in diagnostica/: provato solo il DICOMDIR sintetico')
  }
})

function studiDi(index: DicomdirIndex): number {
  let n = 0
  for (const p of index.patients) n += p.studies.length
  return n
}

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
