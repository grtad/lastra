// L'identità del paziente di un file esportato. Il censito viene dal
// `RegistroAperture.registraIstanze` vero (accumulo, fonte, record senza SOP), il confronto da
// `riscontraIdentita`. Ogni caso previsto è un caso distinto e nominato, più la tabella di tutte
// le combinazioni di presente, assente e codifica fra riferimento, file e censito, con un'attesa
// scritta a parte (per codici semantici, senza richiamare la decodifica del prodotto).
import assert from 'node:assert/strict'
import nodePath from 'node:path'
import { RegistroAperture, manopoleGuardia, type ValoreCensito } from '../src/main/dicomfs-guard'
import { riscontraIdentita, vincola, type EsitoIdentita, type IdentitaLetta, type ValoreIdentita } from '../src/main/esporta-identita'
import { sopCoerente } from '../src/main/esporta-lettura'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const caso = (nome: string, fn: () => void): void => void casi.push([nome, fn])

const W = nodePath.win32
const K = 'scan-0001'
const STUDIO = '1.2.826.0.1.3680043.9999.42.1'
const ALTRO_STUDIO = '1.2.826.0.1.3680043.9999.42.2'
const grezzo = (b: number[] | Buffer): string => Buffer.from(b).toString('latin1')
const latin1 = (s: string): string => Buffer.from(s, 'latin1').toString('latin1')
const utf8 = (s: string): string => grezzo(Buffer.from(s, 'utf8'))

/** Il censito per `file` dopo aver consegnato `record` al registro vero. */
function censitoDa(record: Array<{ filePath: string; patientId?: string; fromHeader?: boolean; sop?: string }>, file: string): ValoreCensito[] {
  const r = new RegistroAperture(W, true)
  r.registra(K, 'D:\\', 11)
  r.registraIstanze(K, record.map((x) => ({ filePath: x.filePath, patientId: x.patientId, fromHeader: x.fromHeader, sopInstanceUID: x.sop, studyInstanceUID: STUDIO })), 'referto')
  return r.censitoPaziente(K, file)
}

const NESSUN_CENSITO = { riferimento: [], file: [] }
const ok = (primo?: unknown): object => ({ esito: 'ok', primoPaziente: primo })
const diverso = (motivo: string): object => ({ esito: 'diverso', motivo })
const nonRisc = (motivo: string): object => ({ esito: 'non-riscontrabile', motivo })
const senzaPrimo = (e: EsitoIdentita): object => (e.esito === 'ok' ? { esito: 'ok' } : e)

const RIF: IdentitaLetta = { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A' }
const FILE_UGUALE: IdentitaLetta = { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A' }

// ---------------------------------------------------------------------------------------------
// Studio e confronto fra file

caso('stesso studio, stesso PatientID: ok (e il primo PatientID si ricorda)', () => {
  const e = riscontraIdentita(RIF, FILE_UGUALE, NESSUN_CENSITO)
  assert.equal(e.esito, 'ok')
  assert.equal(e.esito === 'ok' && e.primoPaziente?.decodificato.testo, 'TEST-8')
})

caso('un altro StudyInstanceUID: diverso (studio)', () => {
  assert.deepEqual(riscontraIdentita(RIF, { ...FILE_UGUALE, studio: ALTRO_STUDIO }, NESSUN_CENSITO), diverso('studio'))
})

caso('StudyInstanceUID assente nel file o nel riferimento: non riscontrabile (studio-assente)', () => {
  assert.deepEqual(riscontraIdentita(RIF, { ...FILE_UGUALE, studio: undefined }, NESSUN_CENSITO), nonRisc('studio-assente'))
  assert.deepEqual(riscontraIdentita({ ...RIF, studio: undefined }, FILE_UGUALE, NESSUN_CENSITO), nonRisc('studio-assente'))
})

caso('stesso studio, PatientID diversi: diverso (paziente), anche se i nomi coincidono', () => {
  assert.deepEqual(riscontraIdentita(RIF, { ...FILE_UGUALE, paziente: 'TEST-9' }, NESSUN_CENSITO), diverso('paziente'))
})

caso('stesso studio, ID assente e nome diverso: diverso (nome)', () => {
  const e = riscontraIdentita(RIF, { studio: STUDIO, nome: 'FANTOCCIO^B' }, NESSUN_CENSITO)
  assert.deepEqual(e, diverso('nome'))
})

caso('stesso studio, ID assente e nome uguale: ok', () => {
  assert.equal(riscontraIdentita(RIF, { studio: STUDIO, nome: 'FANTOCCIO^A' }, NESSUN_CENSITO).esito, 'ok')
})

caso('ID assente nel riferimento, presente nel file, nomi uguali: ok; nomi diversi: diverso', () => {
  const rif = { studio: STUDIO, nome: 'FANTOCCIO^A' }
  assert.equal(riscontraIdentita(rif, { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A' }, NESSUN_CENSITO).esito, 'ok')
  assert.deepEqual(riscontraIdentita(rif, { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^B' }, NESSUN_CENSITO), diverso('nome'))
})

caso('ID assente da una parte e nome assente dall\'altra (o in entrambi): non riscontrabile (senza-anagrafica)', () => {
  assert.deepEqual(riscontraIdentita(RIF, { studio: STUDIO }, NESSUN_CENSITO), nonRisc('senza-anagrafica'))
  assert.deepEqual(riscontraIdentita({ studio: STUDIO, paziente: 'TEST-8' }, { studio: STUDIO, nome: 'FANTOCCIO^A' }, NESSUN_CENSITO), nonRisc('senza-anagrafica'))
  assert.deepEqual(riscontraIdentita({ studio: STUDIO, nome: 'FANTOCCIO^A' }, { studio: STUDIO, paziente: 'TEST-8' }, NESSUN_CENSITO), nonRisc('senza-anagrafica'))
})

caso('Q13: riferimento senza PatientID né nome: non verificabile, anche con un solo file (il riferimento stesso)', () => {
  const anonimo = { studio: STUDIO }
  assert.deepEqual(riscontraIdentita(anonimo, anonimo, NESSUN_CENSITO), nonRisc('riferimento-anonimo'))
  assert.deepEqual(riscontraIdentita(anonimo, { studio: STUDIO, paziente: 'TEST-8', nome: 'X' }, NESSUN_CENSITO), nonRisc('riferimento-anonimo'))
})

caso('Q13: i valori vuoti, di soli spazi o NUL sono assenti (PatientID e nome sono Type 2)', () => {
  const vuoti = { studio: STUDIO, paziente: '  \0', nome: ' ' }
  assert.deepEqual(riscontraIdentita(vuoti, vuoti, NESSUN_CENSITO), nonRisc('riferimento-anonimo'))
})

caso('nome noto solo in una serie non selezionata: il riferimento anonimo non lo eredita (non riscontrabile)', () => {
  // Il riferimento non ha PatientID né nome; un altro file dello studio, fuori selezione, il nome ce l'ha.
  // Il censimento non porta «anagraficaStudio»: il riferimento anonimo non è verificabile.
  assert.deepEqual(riscontraIdentita({ studio: STUDIO }, { studio: STUDIO, nome: 'FANTOCCIO^A' }, NESSUN_CENSITO), nonRisc('riferimento-anonimo'))
})

caso('senzaAnonimo (manopola): riammessa l\'eccezione dello studio anonimo, il riferimento anonimo con un file senza anagrafica si conclude', () => {
  const anonimo = { studio: STUDIO }
  assert.equal(riscontraIdentita(anonimo, anonimo, NESSUN_CENSITO, undefined, { senzaAnonimo: true }).esito, 'ok')
})

caso('il primo PatientID presente vincola i successivi, anche se il riferimento non lo ha', () => {
  const rif = { studio: STUDIO, nome: 'FANTOCCIO^A' }
  const f1 = riscontraIdentita(rif, { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A' }, NESSUN_CENSITO)
  assert.equal(f1.esito, 'ok')
  const primo = f1.esito === 'ok' ? f1.primoPaziente : undefined
  assert.equal(primo?.decodificato.testo, 'TEST-8')
  assert.deepEqual(riscontraIdentita(rif, { studio: STUDIO, paziente: 'TEST-9', nome: 'FANTOCCIO^A' }, NESSUN_CENSITO, primo), diverso('primo-paziente'))
  assert.equal(riscontraIdentita(rif, { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A' }, NESSUN_CENSITO, primo).esito, 'ok')
  assert.equal(riscontraIdentita(rif, { studio: STUDIO, nome: 'FANTOCCIO^A' }, NESSUN_CENSITO, primo).esito, 'ok', 'un file senza PatientID non lo contraddice')
  // senza il primo ricordato, il secondo file passerebbe: il difetto che la regola chiude
  assert.equal(riscontraIdentita(rif, { studio: STUDIO, paziente: 'TEST-9', nome: 'FANTOCCIO^A' }, NESSUN_CENSITO).esito, 'ok')
})

caso('riferimento con PatientID: ogni file lo confronta con quello; il primo PatientID è lo stesso', () => {
  const ref = riscontraIdentita(RIF, RIF, NESSUN_CENSITO)
  assert.equal(ref.esito, 'ok')
  assert.equal(ref.esito === 'ok' && ref.primoPaziente?.decodificato.testo, 'TEST-8')
})

// ---------------------------------------------------------------------------------------------
// Decodifica

caso('PatientID e nome scritti in ISO_IR 100 e in ISO_IR 192: uguali decodificati', () => {
  const a = { studio: STUDIO, paziente: latin1('ID-É'), nome: latin1('ÉRIC^Müller'), charset: 'ISO_IR 100' }
  const b = { studio: STUDIO, paziente: utf8('ID-É'), nome: utf8('ÉRIC^Müller'), charset: 'ISO_IR 192' }
  assert.equal(riscontraIdentita(a, b, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(b, a, NESSUN_CENSITO).esito, 'ok')
  assert.deepEqual(riscontraIdentita(a, { ...b, paziente: utf8('ID-È') }, NESSUN_CENSITO), diverso('paziente'))
})

caso('repertorio non gestito, stessa (0008,0005): confronto sui byte (uguali, diversi); (0008,0005) diverse: non riscontrabile', () => {
  const x = { studio: STUDIO, paziente: grezzo([0xd0, 0xd1]), charset: 'ISO_IR 144' }
  assert.equal(riscontraIdentita(x, { ...x }, NESSUN_CENSITO).esito, 'ok')
  assert.deepEqual(riscontraIdentita(x, { ...x, paziente: grezzo([0xd0, 0xd2]) }, NESSUN_CENSITO), diverso('paziente'))
  assert.deepEqual(riscontraIdentita(x, { ...x, charset: 'ISO_IR 127' }, NESSUN_CENSITO), nonRisc('repertorio'))
  assert.deepEqual(riscontraIdentita(x, { ...x, charset: 'ISO_IR 100' }, NESSUN_CENSITO), nonRisc('repertorio'))
})

caso('repertorio non gestito: l\'imbottitura (spazi o NUL finali) e la forma di (0008,0005) (spazi, maiuscole) non cambiano il confronto sui byte', () => {
  const a = { studio: STUDIO, paziente: grezzo([0xd0, 0xd1]), charset: 'ISO_IR 144' }
  const b = { studio: STUDIO, paziente: grezzo([0xd0, 0xd1, 0x20, 0x00]), charset: 'iso_ir 144 ' }
  assert.equal(riscontraIdentita(a, b, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(b, a, NESSUN_CENSITO).esito, 'ok')
})

caso('una (0008,0005) assente, vuota o ISO_IR 6 sono lo stesso repertorio di base', () => {
  const a = { studio: STUDIO, paziente: 'TEST-8' }
  for (const cs of ['', 'ISO_IR 6']) {
    assert.equal(riscontraIdentita(a, { ...a, charset: cs }, NESSUN_CENSITO).esito, 'ok', cs)
  }
})

caso('ISO 2022 IR 6 da solo è il repertorio di base: due PatientID ASCII si confrontano (sessione, 12 dic)', () => {
  const a = { studio: STUDIO, paziente: 'TEST-8' }
  assert.equal(riscontraIdentita(a, { ...a, charset: 'ISO 2022 IR 6' }, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita({ ...a, charset: 'ISO 2022 IR 6' }, { ...a, charset: 'ISO 2022 IR 6' }, NESSUN_CENSITO).esito, 'ok')
})

caso('byte alti in repertorio di base (file scritto male) in entrambi: confronto sui byte, stessa (0008,0005)', () => {
  const x = { studio: STUDIO, paziente: grezzo([0x41, 0xc9]) }
  assert.equal(riscontraIdentita(x, { ...x }, NESSUN_CENSITO).esito, 'ok')
  assert.deepEqual(riscontraIdentita(x, { ...x, paziente: grezzo([0x41, 0xc8]) }, NESSUN_CENSITO), diverso('paziente'))
})

// ---------------------------------------------------------------------------------------------
// Col censito (dal registro vero)

caso('censito TEST-8, letto TEST-9: diverso (censito)', () => {
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: 'TEST-8', sop: '1.1' }], 'D:\\A\\I1')
  assert.deepEqual(riscontraIdentita(RIF, { ...FILE_UGUALE, paziente: 'TEST-9', nome: undefined }, { riferimento: [], file: c }, undefined, {}), diverso('paziente'), 'riferimento e file già in conflitto fra file')
  // il caso puro del censito: riferimento e file concordano fra loro, il censito dice un altro valore
  const rif = { studio: STUDIO, paziente: 'TEST-9' }
  assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: c }), diverso('censito'))
})

caso('censito uguale al letto: ok', () => {
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: 'TEST-8', sop: '1.1' }], 'D:\\A\\I1')
  assert.equal(riscontraIdentita(RIF, FILE_UGUALE, { riferimento: [], file: c }).esito, 'ok')
})

caso('riferimento fuori selezione col censito diverso dal letto: diverso, controllato prima di usarlo', () => {
  const cRif = censitoDa([{ filePath: 'D:\\A\\RIF', patientId: 'TEST-8', sop: '1.1' }], 'D:\\A\\RIF')
  const rif = { studio: STUDIO, paziente: 'TEST-9' }
  assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: cRif, file: [] }), diverso('censito'))
  assert.equal(riscontraIdentita(rif, rif, { riferimento: [], file: [] }).esito, 'ok')
  assert.deepEqual(riscontraIdentita(rif, { ...rif }, { riferimento: cRif, file: [] }), diverso('censito'), 'anche chiamando con un altro file')
})

caso('PatientID di un record senza SOP (un referto che il percorso rapido consegna senza SOP): vincola', () => {
  const c = censitoDa([{ filePath: 'D:\\DOC\\R1', patientId: 'TEST-8' }], 'D:\\DOC\\R1')
  assert.deepEqual(c, [{ valore: 'TEST-8', fonte: 'header' }])
  const rif = { studio: STUDIO, paziente: 'TEST-9' }
  assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: c }), diverso('censito'))
})

caso('censito vincolante e letto assente: non riscontrabile (censito-senza-letto)', () => {
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: 'TEST-8', sop: '1.1' }], 'D:\\A\\I1')
  const rif = { studio: STUDIO, nome: 'FANTOCCIO^A' }
  assert.deepEqual(riscontraIdentita(rif, { studio: STUDIO, nome: 'FANTOCCIO^A' }, { riferimento: [], file: c }), nonRisc('censito-senza-letto'))
})

const DOPPIO_REFERTO = [
  { filePath: 'D:\\DOC\\R1', patientId: 'TEST-8', fromHeader: false },
  { filePath: 'D:\\DOC\\R1', patientId: undefined, fromHeader: false }
]

caso('lo stesso referto senza SOP elencato due volte nel DICOMDIR, TEST-8 poi vuoto, con l\'header TEST-9: conflitto, nei due ordini', () => {
  const rif = { studio: STUDIO, paziente: 'TEST-9' }
  for (const ordine of [DOPPIO_REFERTO, [...DOPPIO_REFERTO].reverse()]) {
    const c = censitoDa(ordine, 'D:\\DOC\\R1')
    assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: c }), diverso('censito'))
  }
})

caso('senzaAccumulo (manopola del registro): il doppio record perde TEST-8 in uno dei due ordini e si conclude', () => {
  manopoleGuardia.senzaAccumulo = true
  try {
    const rif = { studio: STUDIO, paziente: 'TEST-9' }
    const esiti = [DOPPIO_REFERTO, [...DOPPIO_REFERTO].reverse()].map((o) => riscontraIdentita(rif, rif, { riferimento: [], file: censitoDa(o, 'D:\\DOC\\R1') }).esito)
    assert.deepEqual(esiti, ['ok', 'diverso'], 'un ordine lo perde e passa: il rosso atteso')
  } finally {
    manopoleGuardia.senzaAccumulo = false
  }
})

caso('due PatientID vincolanti diversi sullo stesso percorso (header e header): conflitto, nei due ordini', () => {
  const rec = [
    { filePath: 'D:\\A\\I1', patientId: 'TEST-8', sop: '1.1' },
    { filePath: 'D:\\A\\I1', patientId: 'TEST-9', sop: '1.1' }
  ]
  const rif = { studio: STUDIO, paziente: 'TEST-8' }
  for (const ordine of [rec, [...rec].reverse()]) {
    assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: censitoDa(ordine, 'D:\\A\\I1') }), diverso('conflitto-censito'))
  }
})

caso('due PatientID vincolanti diversi (uno da header, uno ASCII del DICOMDIR): conflitto, nei due ordini', () => {
  const rec = [
    { filePath: 'D:\\A\\I1', patientId: 'TEST-8', fromHeader: true },
    { filePath: 'D:\\A\\I1', patientId: 'TEST-9', fromHeader: false }
  ]
  const rif = { studio: STUDIO, paziente: 'TEST-8' }
  for (const ordine of [rec, [...rec].reverse()]) {
    assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: censitoDa(ordine, 'D:\\A\\I1') }), diverso('conflitto-censito'))
  }
})

caso('il conflitto vale anche per il riferimento, controllato prima di usarlo', () => {
  const rec = [
    { filePath: 'D:\\A\\RIF', patientId: 'TEST-8' },
    { filePath: 'D:\\A\\RIF', patientId: 'TEST-9' }
  ]
  const rif = { studio: STUDIO, paziente: 'TEST-8' }
  assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: censitoDa(rec, 'D:\\A\\RIF'), file: [] }), diverso('conflitto-censito'))
})

caso('un PatientID non ASCII del solo DICOMDIR e uno diverso da header sullo stesso percorso: vincola il solo valore da header', () => {
  const rec = [
    { filePath: 'D:\\A\\I1', patientId: latin1('TEST-È'), fromHeader: false },
    { filePath: 'D:\\A\\I1', patientId: 'TEST-8', fromHeader: true }
  ]
  for (const ordine of [rec, [...rec].reverse()]) {
    const c = censitoDa(ordine, 'D:\\A\\I1')
    assert.equal(c.length, 2)
    assert.deepEqual(c.filter(vincola), [{ valore: 'TEST-8', fonte: 'header' }])
    const rifOk = { studio: STUDIO, paziente: 'TEST-8' }
    assert.equal(riscontraIdentita(rifOk, rifOk, { riferimento: [], file: c }).esito, 'ok', 'nessun conflitto: il valore del DICOMDIR non vincola')
    const rifAltro = { studio: STUDIO, paziente: 'TEST-9' }
    assert.deepEqual(riscontraIdentita(rifAltro, rifAltro, { riferimento: [], file: c }), diverso('censito'), 'vincola il solo header')
  }
})

caso('un valore ISO 2022 a 7 bit del solo DICOMDIR (contiene ESC): non vincola', () => {
  const iso2022 = grezzo([0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42])
  assert.ok(iso2022.split('').every((c) => c.charCodeAt(0) < 0x80), 'tutti i byte sotto 0x80')
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: iso2022, fromHeader: false }], 'D:\\A\\I1')
  assert.equal(c.filter(vincola).length, 0)
  const rif = { studio: STUDIO, paziente: 'TEST-8' }
  assert.equal(riscontraIdentita(rif, rif, { riferimento: [], file: c }).esito, 'ok')
  // ... mentre lo stesso valore da header vincola
  const cHeader = censitoDa([{ filePath: 'D:\\A\\I1', patientId: iso2022, fromHeader: true }], 'D:\\A\\I1')
  assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: cHeader }), diverso('censito'))
})

caso('un valore del solo DICOMDIR fatto di byte stampabili ASCII vincola; con un controllo (tab, DEL) o un byte alto, no', () => {
  assert.equal(vincola({ valore: 'TEST-8', fonte: 'dicomdir' }), true)
  assert.equal(vincola({ valore: 'A B', fonte: 'dicomdir' }), true)
  assert.equal(vincola({ valore: 'A\tB', fonte: 'dicomdir' }), false)
  assert.equal(vincola({ valore: 'A\x7fB', fonte: 'dicomdir' }), false)
  assert.equal(vincola({ valore: 'A\x1bB', fonte: 'dicomdir' }), false)
  assert.equal(vincola({ valore: 'AÉ', fonte: 'dicomdir' }), false)
  assert.equal(vincola({ valore: 'AÉ', fonte: 'header' }), true)
  assert.equal(vincola({ valore: '\x1b', fonte: 'header' }), true, 'da header vincola sempre')
})

caso('l\'esito non dipende dall\'ordine dei record: tutte le permutazioni di tre record dello stesso percorso', () => {
  const rec = [
    { filePath: 'D:\\A\\I1', patientId: 'TEST-8', fromHeader: false },
    { filePath: 'D:\\A\\I1', patientId: undefined, fromHeader: false },
    { filePath: 'D:\\A\\I1', patientId: 'TEST-9', fromHeader: true }
  ]
  const permuta = <T>(a: T[]): T[][] => (a.length <= 1 ? [a] : a.flatMap((x, i) => permuta([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])))
  const rif = { studio: STUDIO, paziente: 'TEST-9' }
  const esiti = permuta(rec).map((o) => JSON.stringify(riscontraIdentita(rif, rif, { riferimento: [], file: censitoDa(o, 'D:\\A\\I1') })))
  assert.equal(new Set(esiti).size, 1)
  assert.equal(permuta(rec).length, 6)
  assert.equal(JSON.parse(esiti[0]).esito, 'diverso', 'il TEST-8 ASCII del DICOMDIR e il TEST-9 dell\'header sono due vincolanti diversi')
})

caso('senzaCensito (manopola): senza il confronto col censito il TEST-8 / TEST-9 passa', () => {
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: 'TEST-8', sop: '1.1' }], 'D:\\A\\I1')
  const rif = { studio: STUDIO, paziente: 'TEST-9' }
  assert.equal(riscontraIdentita(rif, rif, { riferimento: [], file: c }, undefined, { senzaCensito: true }).esito, 'ok')
})

// ---------------------------------------------------------------------------------------------
// Precedenza della guardia del SOP

caso('SOP discordante con PatientID in due codifiche: interrotto dalla guardia del SOP, PRIMA di D17', () => {
  // Il record del DICOMDIR porta il PatientID (con il suo studio) scritto in UTF-8; il file lo ha in latin1,
  // e un SOP diverso: `stessoStudio` confronta le stringhe grezze, dà falso, la guardia interrompe.
  const r = new RegistroAperture(W, true)
  r.registra(K, 'D:\\', 11)
  r.registraIstanze(K, [{ filePath: 'D:\\A\\I1', sopInstanceUID: '1.1', studyInstanceUID: STUDIO, patientId: utf8('ID-È'), fromHeader: false }])
  const letto = { sop: '1.2', studio: STUDIO, paziente: latin1('ID-È') }
  const guardia = sopCoerente(r.attesa(K, 'D:\\A\\I1'), letto)
  assert.deepEqual(guardia, { esito: 'interruzione', motivo: 'contenuto-cambiato' })
  // Il riscontro dell'identità, da solo, dice che sono lo stesso PatientID (decodificato): la guardia viene
  // prima ed è più severa.
  const rif = { studio: STUDIO, paziente: utf8('ID-È'), charset: 'ISO_IR 192' }
  const file = { studio: STUDIO, paziente: latin1('ID-È'), charset: 'ISO_IR 100' }
  assert.equal(riscontraIdentita(rif, file, NESSUN_CENSITO).esito, 'ok')
  // Il composto che scrive il motore dell'esportazione (qui solo disegnato nel test: nella parte pura la
  // precedenza non è imposta da nessuna funzione, il motore deve chiamare `sopCoerente` prima di `riscontraIdentita`).
  const compone = (): { fase: string } => {
    if (guardia.esito !== 'passa') return { fase: 'guardia' }
    return { fase: 'identita' }
  }
  assert.deepEqual(compone(), { fase: 'guardia' })
})

// ---------------------------------------------------------------------------------------------
// Tutte le combinazioni: riferimento × file × censito del file, per codici semantici

type Cs = 'ISO_IR 100' | 'ISO_IR 192' | 'ISO_IR 144'
const CS: Cs[] = ['ISO_IR 100', 'ISO_IR 192', 'ISO_IR 144']
const TESTO: Record<string, string> = { X: 'ÉX', Y: 'ÉY', P: 'ÉP', Q: 'ÉQ' }
const codifica = (token: string, cs: Cs): string => (cs === 'ISO_IR 192' ? utf8(TESTO[token]) : latin1(TESTO[token]))
type Stato = { id?: 'X' | 'Y'; nome?: 'P' | 'Q'; cs: Cs }
const stati: Stato[] = []
for (const id of [undefined, 'X', 'Y'] as const) for (const nome of [undefined, 'P', 'Q'] as const) for (const cs of CS) stati.push({ id, nome, cs })
const letto = (s: Stato): IdentitaLetta => ({
  studio: STUDIO,
  paziente: s.id ? codifica(s.id, s.cs) : undefined,
  nome: s.nome ? codifica(s.nome, s.cs) : undefined,
  charset: s.cs
})
type CensitoCaso = 'nessuno' | 'header X' | 'header Y' | 'dicomdir non-ASCII X' | 'dicomdir ASCII Z'
const CENSITI: CensitoCaso[] = ['nessuno', 'header X', 'header Y', 'dicomdir non-ASCII X', 'dicomdir ASCII Z']
function censitoDi(c: CensitoCaso, cs: Cs): ValoreCensito[] {
  switch (c) {
    case 'nessuno': return []
    case 'header X': return [{ valore: codifica('X', cs), fonte: 'header' }]
    case 'header Y': return [{ valore: codifica('Y', cs), fonte: 'header' }]
    case 'dicomdir non-ASCII X': return [{ valore: codifica('X', cs), fonte: 'dicomdir' }]
    case 'dicomdir ASCII Z': return [{ valore: 'ZZ-1', fonte: 'dicomdir' }]
  }
}

/** L'attesa, scritta a parte: confronto semantico fra token e codifiche. */
function attesa(rif: Stato, file: Stato, c: CensitoCaso): { diversi: number; nonRisc: number } {
  const gestita = (cs: Cs): boolean => cs !== 'ISO_IR 144'
  const cmp = (t1: string, cs1: Cs, t2: string, cs2: Cs): 'U' | 'D' | 'N' =>
    (gestita(cs1) && gestita(cs2)) || cs1 === cs2 ? (t1 === t2 ? 'U' : 'D') : 'N'
  let diversi = 0
  let nonRisc = 0
  const conta = (r: 'U' | 'D' | 'N'): void => void (r === 'D' ? diversi++ : r === 'N' ? nonRisc++ : 0)
  if (!rif.id && !rif.nome) nonRisc++
  else if (rif.id && file.id) conta(cmp(rif.id, rif.cs, file.id, file.cs))
  else if (rif.nome && file.nome) conta(cmp(rif.nome, rif.cs, file.nome, file.cs))
  else nonRisc++
  if (c === 'header X' || c === 'header Y') {
    const t = c === 'header X' ? 'X' : 'Y'
    if (!file.id) nonRisc++
    else if (file.id !== t) diversi++
  }
  if (c === 'dicomdir ASCII Z') {
    if (!file.id) nonRisc++
    else diversi++
  }
  return { diversi, nonRisc }
}

caso(`tutte le combinazioni (${stati.length} × ${stati.length} × ${CENSITI.length} = ${stati.length * stati.length * CENSITI.length}): presente, assente e codifica per riferimento, file e censito`, () => {
  let verificate = 0
  const visti: Record<string, number> = { ok: 0, diverso: 0, 'non-riscontrabile': 0 }
  for (const rif of stati) {
    for (const file of stati) {
      for (const c of CENSITI) {
        const a = attesa(rif, file, c)
        const atteso = a.diversi > 0 ? 'diverso' : a.nonRisc > 0 ? 'non-riscontrabile' : 'ok'
        const e = riscontraIdentita(letto(rif), letto(file), { riferimento: [], file: censitoDi(c, file.cs) })
        assert.equal(e.esito, atteso, JSON.stringify({ rif, file, c }))
        visti[e.esito]++
        verificate++
      }
    }
  }
  assert.equal(verificate, 3645)
  // l'attesa non è banale: nessuna delle tre classi è vuota
  assert.ok(visti.ok > 100 && visti.diverso > 100 && visti['non-riscontrabile'] > 100, JSON.stringify(visti))
  console.log(`     (${verificate} combinazioni: ${visti.ok} ok, ${visti.diverso} diverso, ${visti['non-riscontrabile']} non riscontrabile)`)
})

caso('tutte le combinazioni: il riferimento col suo censito, stesso risultato che per un file', () => {
  for (const rif of stati) {
    for (const c of CENSITI) {
      const e = riscontraIdentita(letto(rif), letto(rif), { riferimento: censitoDi(c, rif.cs), file: [] })
      const a = attesa(rif, rif, c)
      const atteso = a.diversi > 0 ? 'diverso' : a.nonRisc > 0 ? 'non-riscontrabile' : 'ok'
      assert.equal(e.esito, atteso, JSON.stringify({ rif, c }))
    }
  }
})

caso('quando ci sono un diverso e un non riscontrabile insieme, vince diverso (qualunque ordine di valutazione)', () => {
  // censito header X ma letto assente (non riscontrabile) e nomi diversi (diverso)
  const e = riscontraIdentita({ studio: STUDIO, nome: 'A' }, { studio: STUDIO, nome: 'B' }, { riferimento: [], file: [{ valore: 'X1', fonte: 'header' }] })
  assert.deepEqual(e, diverso('nome'))
})

caso('il risultato ok porta il primo PatientID, da riportare al file successivo', () => {
  const e = riscontraIdentita(RIF, FILE_UGUALE, NESSUN_CENSITO)
  const primo: ValoreIdentita | undefined = e.esito === 'ok' ? e.primoPaziente : undefined
  assert.ok(primo)
  assert.equal(primo.grezzo, 'TEST-8')
  assert.equal(senzaPrimo(e).constructor, Object)
})

// ---------------------------------------------------------------------------------------------
// Byte esatti del PatientID e Issuer of Patient ID

caso('E5-2: PAZ1 e PAZ1 + A0 (spazio non separabile), tabulazione o A0 in testa sono identificativi diversi', () => {
  for (const diverso_ of ['PAZ1\xA0', '\xA0PAZ1', 'PAZ1\t', '\tPAZ1']) {
    assert.deepEqual(riscontraIdentita({ studio: STUDIO, paziente: 'PAZ1' }, { studio: STUDIO, paziente: diverso_ }, NESSUN_CENSITO), diverso('paziente'), JSON.stringify(diverso_))
    assert.deepEqual(riscontraIdentita({ studio: STUDIO, paziente: diverso_ }, { studio: STUDIO, paziente: 'PAZ1' }, NESSUN_CENSITO), diverso('paziente'), JSON.stringify(diverso_))
  }
})

caso('E5-2: del PatientID si tolgono solo gli spazi ASCII 0x20 iniziali e finali e i NUL finali', () => {
  const a = { studio: STUDIO, paziente: 'PAZ1' }
  for (const uguale of ['PAZ1', 'PAZ1  ', '  PAZ1', ' PAZ1 ', 'PAZ1\0', 'PAZ1 \0']) {
    assert.equal(riscontraIdentita(a, { studio: STUDIO, paziente: uguale }, NESSUN_CENSITO).esito, 'ok', JSON.stringify(uguale))
  }
})

caso('E5-2: due valori censiti dello stesso percorso che differiscono di un A0 sono due identificativi: conflitto', () => {
  const rec = [
    { filePath: 'D:\\A\\I1', patientId: 'PAZ1', sop: '1.1' },
    { filePath: 'D:\\A\\I1', patientId: 'PAZ1\xA0', sop: '1.1' }
  ]
  const rif = { studio: STUDIO, paziente: 'PAZ1' }
  for (const ordine of [rec, [...rec].reverse()]) {
    assert.deepEqual(riscontraIdentita(rif, rif, { riferimento: [], file: censitoDa(ordine, 'D:\\A\\I1') }), diverso('conflitto-censito'))
  }
})

caso('E5-2: il censito esatto (PAZ1 + A0) contro il letto esatto: ok; contro il letto senza A0: diverso (censito)', () => {
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: 'PAZ1\xA0', sop: '1.1' }], 'D:\\A\\I1')
  const esatto = { studio: STUDIO, paziente: 'PAZ1\xA0' }
  assert.equal(riscontraIdentita(esatto, esatto, { riferimento: [], file: c }).esito, 'ok')
  const senza = { studio: STUDIO, paziente: 'PAZ1' }
  assert.deepEqual(riscontraIdentita(senza, senza, { riferimento: [], file: c }), diverso('censito'))
})

caso('E5-2: il censito ripulito dallo scanner (ds.string toglie A0): il letto esatto con A0 lo riscontra, nessun falso conflitto', () => {
  const c = censitoDa([{ filePath: 'D:\\A\\I1', patientId: 'PAZ1', sop: '1.1' }], 'D:\\A\\I1')
  const esatto = { studio: STUDIO, paziente: 'PAZ1\xA0' }
  assert.equal(riscontraIdentita(esatto, esatto, { riferimento: [], file: c }).esito, 'ok')
})

const EMETTITORE: IdentitaLetta = { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A', emittente: 'OSPEDALE-A' }

caso('E5-3: stesso PatientID, Issuer of Patient ID diversi (entrambi presenti): diverso (emittente), nei due versi', () => {
  const altro = { ...EMETTITORE, emittente: 'OSPEDALE-B' }
  assert.deepEqual(riscontraIdentita(EMETTITORE, altro, NESSUN_CENSITO), diverso('emittente'))
  assert.deepEqual(riscontraIdentita(altro, EMETTITORE, NESSUN_CENSITO), diverso('emittente'))
})

caso('E5-3: Issuer uguale: ok; il riempimento (spazi, NUL) non lo cambia, un A0 sì', () => {
  assert.equal(riscontraIdentita(EMETTITORE, { ...EMETTITORE }, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(EMETTITORE, { ...EMETTITORE, emittente: 'OSPEDALE-A  ' }, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(EMETTITORE, { ...EMETTITORE, emittente: ' OSPEDALE-A\0' }, NESSUN_CENSITO).esito, 'ok')
  assert.deepEqual(riscontraIdentita(EMETTITORE, { ...EMETTITORE, emittente: 'OSPEDALE-A\xA0' }, NESSUN_CENSITO), diverso('emittente'))
})

caso('E5-3: Issuer assente (o vuoto) in uno dei due, o in entrambi: si confronta come prima (ok)', () => {
  const senza = { ...EMETTITORE, emittente: undefined }
  assert.equal(riscontraIdentita(EMETTITORE, senza, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(senza, EMETTITORE, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(senza, { ...senza }, NESSUN_CENSITO).esito, 'ok')
  assert.equal(riscontraIdentita(EMETTITORE, { ...EMETTITORE, emittente: '  ' }, NESSUN_CENSITO).esito, 'ok')
})

caso('E5-3: Issuer scritto in ISO_IR 100 e in ISO_IR 192: uguale decodificato; con lettere diverse: diverso', () => {
  const a = { ...EMETTITORE, emittente: latin1('CLÍNICA'), charset: 'ISO_IR 100' }
  const b = { ...EMETTITORE, emittente: utf8('CLÍNICA'), charset: 'ISO_IR 192' }
  assert.equal(riscontraIdentita(a, b, NESSUN_CENSITO).esito, 'ok')
  assert.deepEqual(riscontraIdentita(a, { ...b, emittente: utf8('CLÍNICO') }, NESSUN_CENSITO), diverso('emittente'))
})

caso('E5-3: l\'Issuer diverso vale anche con il PatientID uguale e nomi diversi o assenti: conflitto, mai ok', () => {
  const altro = { studio: STUDIO, paziente: 'TEST-8', emittente: 'OSPEDALE-B' }
  assert.equal(riscontraIdentita(EMETTITORE, altro, NESSUN_CENSITO).esito, 'diverso')
})

caso('E5-3: riferimento senza Issuer: il primo Issuer visto vincola i file successivi (X poi Y: diverso), come il primo PatientID', () => {
  const rif = { studio: STUDIO, paziente: 'TEST-8', nome: 'FANTOCCIO^A' }
  const fx = riscontraIdentita(rif, { ...rif, emittente: 'OSPEDALE-X' }, NESSUN_CENSITO, undefined, {}, undefined)
  assert.equal(fx.esito, 'ok')
  const primo = fx.esito === 'ok' ? fx.primoEmittente : undefined
  assert.equal(primo?.decodificato.testo, 'OSPEDALE-X')
  assert.deepEqual(riscontraIdentita(rif, { ...rif, emittente: 'OSPEDALE-Y' }, NESSUN_CENSITO, undefined, {}, primo), diverso('primo-emittente'))
  assert.equal(riscontraIdentita(rif, { ...rif, emittente: 'OSPEDALE-X' }, NESSUN_CENSITO, undefined, {}, primo).esito, 'ok')
  assert.equal(riscontraIdentita(rif, { ...rif }, NESSUN_CENSITO, undefined, {}, primo).esito, 'ok', 'un file senza Issuer non lo contraddice')
  // senza il primo ricordato il secondo file passerebbe: il difetto che la regola chiude
  assert.equal(riscontraIdentita(rif, { ...rif, emittente: 'OSPEDALE-Y' }, NESSUN_CENSITO).esito, 'ok')
})

caso('E5-3: con l\'Issuer nel riferimento vince quello; l\'esito ok porta il primo Issuer da riportare', () => {
  const e = riscontraIdentita(EMETTITORE, { ...EMETTITORE }, NESSUN_CENSITO)
  assert.equal(e.esito === 'ok' && e.primoEmittente?.decodificato.testo, 'OSPEDALE-A')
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
