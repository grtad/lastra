// Nome della cartella d'esportazione, decodifica di PN e LO, ordine dei candidati al riferimento.
// Semantica `win32` da macOS, come `test:paths`: il target reale è Windows. La verifica della
// decodifica è su Node (non su Electron: una prova a parte le ha trovate uguali).
import assert from 'node:assert/strict'
import nodePath from 'node:path'
import {
  LIMITE_PERCORSO,
  LUNGHEZZA_PROVVISORIA,
  MAX_NOME_CARTELLA,
  RIPIEGO_NOME,
  charsetNormalizzato,
  decodificaTesto,
  nomeCartellaEsportazione,
  nomeRiservato,
  ordinaCandidatiRiferimento,
  repertorioDi,
  type CandidatoRiferimento,
  type DatiNomeCartella
} from '../src/main/esporta-nomi'

type Caso = [nome: string, fn: () => void]
const casi: Caso[] = []
const caso = (nome: string, fn: () => void): void => void casi.push([nome, fn])

const W = nodePath.win32
const nome = (d: DatiNomeCartella): string => {
  const e = nomeCartellaEsportazione(d, W)
  assert.equal(e.esito, 'ok')
  return (e as { nome: string }).nome
}
/** Il valore come lo dà `ds.string`: un carattere per byte. */
const grezzo = (b: number[] | Buffer): string => Buffer.from(b).toString('latin1')
const utf8 = (s: string): string => grezzo(Buffer.from(s, 'utf8'))
const latin1 = (s: string): string => grezzo(Buffer.from(s, 'latin1'))

// ---------------------------------------------------------------------------------------------
// Decodifica

caso('repertori: assente, vuoto e ISO_IR 6 sono il repertorio di base; gli altri come dichiarati', () => {
  assert.equal(repertorioDi(undefined), 'base')
  assert.equal(repertorioDi(''), 'base')
  assert.equal(repertorioDi('ISO_IR 6'), 'base')
  assert.equal(repertorioDi('ISO_IR 100'), 'latin1')
  assert.equal(repertorioDi(' iso_ir 100 '), 'latin1', 'maiuscole e spazi non contano')
  assert.equal(repertorioDi('ISO_IR 192'), 'utf8')
  assert.equal(repertorioDi('ISO 2022 IR 87'), 'iso2022')
  assert.equal(repertorioDi('\\ISO 2022 IR 87'), 'iso2022')
  assert.equal(repertorioDi('ISO 2022 IR 6\\ISO 2022 IR 87'), 'iso2022')
  assert.equal(repertorioDi('ISO_IR 144'), 'non-gestito')
  assert.equal(repertorioDi('ISO 2022 IR 13\\ISO 2022 IR 87'), 'non-gestito', 'i kana a 8 bit di IR 13 non sono gestiti')
  assert.equal(repertorioDi('ISO_IR 100\\ISO_IR 192'), 'non-gestito')
  assert.equal(repertorioDi('GB18030'), 'non-gestito')
})

caso('charsetNormalizzato: assente, vuoto e ISO_IR 6 coincidono; ISO_IR 100 e ISO_IR 192 no', () => {
  assert.equal(charsetNormalizzato(undefined), charsetNormalizzato('ISO_IR 6'))
  assert.notEqual(charsetNormalizzato('ISO_IR 100'), charsetNormalizzato('ISO_IR 192'))
  assert.equal(charsetNormalizzato('ISO_IR 100'), charsetNormalizzato(' iso_ir 100'))
})

caso('ISO_IR 100: lo stesso nome in latin1 e in UTF-8 decodifica uguale (sonda 5)', () => {
  const testo = "ÉRIC^Müller-D'Àngelo"
  const a = decodificaTesto(latin1(testo), 'ISO_IR 100')
  const b = decodificaTesto(utf8(testo), 'ISO_IR 192')
  assert.deepEqual(a, { testo, esatto: true })
  assert.deepEqual(b, { testo, esatto: true })
})

caso('ISO_IR 100: i byte 0x80-0x9F sono i controlli C1, NON i caratteri di windows-1252 (0x80 non diventa €)', () => {
  const r = decodificaTesto(grezzo([0x41, 0x80, 0x9f, 0x42]), 'ISO_IR 100')
  assert.deepEqual(r, { testo: 'A\u0080\u009fB', esatto: true })
  // La trappola, documentata: TextDecoder('iso-8859-1') in Node è windows-1252.
  assert.equal(new TextDecoder('iso-8859-1').decode(Buffer.from([0x80])), '€')
})

caso('base: ASCII passa; un byte alto è non esatto e diventa `_`', () => {
  assert.deepEqual(decodificaTesto('ROSSI^MARIO', undefined), { testo: 'ROSSI^MARIO', esatto: true })
  assert.deepEqual(decodificaTesto(grezzo([0x52, 0xc9, 0x53]), undefined), { testo: 'R_S', esatto: false })
})

caso('repertorio non gestito: i non ASCII sono `_` (un byte, un `_`), esatto falso', () => {
  assert.deepEqual(decodificaTesto(grezzo([0x49, 0xd0, 0xd1, 0x56]), 'ISO_IR 144'), { testo: 'I__V', esatto: false })
})

caso('UTF-8 non valido: non esatto, byte alti `_`', () => {
  assert.deepEqual(decodificaTesto(grezzo([0x41, 0xc3, 0x28, 0x42]), 'ISO_IR 192'), { testo: 'A_(B', esatto: false })
})

caso('ISO 2022 IR 87: 山田^太郎 con le sole sequenze ESC $ B e ESC ( B', () => {
  // ESC $ B 山田 ESC ( B ^ ESC $ B 太郎 ESC ( B
  const byte = [0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42, 0x5e, 0x1b, 0x24, 0x42, 0x42, 0x40, 0x4f, 0x3a, 0x1b, 0x28, 0x42]
  const r = decodificaTesto(grezzo(byte), 'ISO 2022 IR 87')
  assert.equal(r?.esatto, true)
  assert.ok(r?.testo.includes('^'), 'il separatore dei componenti è ASCII e si trova dopo la decodifica')
  assert.equal(r?.testo.split('^').length, 2)
  assert.ok(/[\u3000-\u9fff]/.test(r?.testo ?? ''))
})

caso('ISO 2022 IR 87: 0x3D (=) e 0x5E (^) dentro una coppia di byte JIS sono dati, non separatori', () => {
  // ESC $ B  0x5E 0x21  ESC ( B: una sola coppia (un carattere), che contiene il byte 0x5E
  const r = decodificaTesto(grezzo([0x1b, 0x24, 0x42, 0x5e, 0x21, 0x1b, 0x28, 0x42]), 'ISO 2022 IR 87')
  assert.equal(r?.esatto, true)
  assert.ok(!r?.testo.includes('^'), 'il byte 0x5E della coppia non è un separatore')
  assert.equal([...(r?.testo ?? '')].length, 1)
})

caso('ISO 2022: una sequenza fuori da ESC ( B e ESC $ B (IR 13, IR 14) non è gestita: non esatto', () => {
  assert.equal(decodificaTesto(grezzo([0x41, 0x1b, 0x28, 0x4a, 0x5c, 0x42]), 'ISO 2022 IR 87')?.esatto, false)
  assert.equal(decodificaTesto(grezzo([0xd4, 0xcf]), 'ISO 2022 IR 87')?.esatto, false, 'un byte alto (kana a 8 bit)')
  const r = decodificaTesto(grezzo([0x41, 0x1b, 0x28, 0x4a, 0x5c, 0x42]), 'ISO 2022 IR 87')
  assert.ok(!r?.testo.includes('\u001b'), 'nessun ESC nel ripiego')
})

caso('vuoto, soli spazi o NUL: assente', () => {
  assert.equal(decodificaTesto(undefined, undefined), undefined)
  assert.equal(decodificaTesto('', undefined), undefined)
  assert.equal(decodificaTesto('   ', undefined), undefined)
  assert.equal(decodificaTesto('\0\0', 'ISO_IR 192'), undefined)
})

// ---------------------------------------------------------------------------------------------
// Nome della cartella

const BASE: DatiNomeCartella = {
  patientName: 'Rossi^Mario',
  patientId: 'P-123',
  studyDate: '20240131',
  studyTime: '101530.000000',
  studyDescription: 'TC encefalo senza mdc'
}

caso('nome completo: Cognome_Nome_AAAA-MM-GG_hhmm_descrizione, spazi in _', () => {
  assert.equal(nome(BASE), 'Rossi_Mario_2024-01-31_1015_TC_encefalo_senza_mdc')
})

caso('il nome non cambia maiuscole: COGNOME è la forma del PN, non una trasformazione', () => {
  assert.equal(nome({ ...BASE, patientName: 'ROSSI^MARIO' }).startsWith('ROSSI_MARIO_'), true)
  assert.equal(nome({ ...BASE, patientName: 'rossi^mario' }).startsWith('rossi_mario_'), true)
})

caso('PN: solo il gruppo alfabetico (prima di =), componenti vuote tolte, spazi in _', () => {
  assert.equal(nome({ ...BASE, patientName: 'Rossi^Mario^^^' }).startsWith('Rossi_Mario_2024'), true)
  assert.equal(nome({ ...BASE, patientName: 'de la Cruz^Juan Carlos=ideografico^x' }).startsWith('de_la_Cruz_Juan_Carlos_2024'), true)
  assert.equal(nome({ ...BASE, patientName: 'Rossi^Mario^Giovanni^Dr^Jr' }).startsWith('Rossi_Mario_Giovanni_Dr_Jr_2024'), true)
})

caso('ora: hhmm con almeno quattro cifre, hh con due, assente altrimenti', () => {
  const con = (studyTime?: string): string => nome({ ...BASE, studyTime, studyDescription: undefined })
  assert.equal(con('101530'), 'Rossi_Mario_2024-01-31_1015')
  assert.equal(con('1015'), 'Rossi_Mario_2024-01-31_1015')
  assert.equal(con('1015.5'), 'Rossi_Mario_2024-01-31_1015')
  assert.equal(con('10'), 'Rossi_Mario_2024-01-31_10')
  assert.equal(con('101'), 'Rossi_Mario_2024-01-31', 'tre cifre: assente')
  assert.equal(con('1'), 'Rossi_Mario_2024-01-31')
  assert.equal(con('10:15'), 'Rossi_Mario_2024-01-31', 'formato con i due punti: assente')
  assert.equal(con(''), 'Rossi_Mario_2024-01-31')
  assert.equal(con(undefined), 'Rossi_Mario_2024-01-31')
})

caso('data: AAAAMMGG o AAAA.MM.GG; altro è omessa', () => {
  const con = (studyDate?: string): string => nome({ ...BASE, studyDate, studyTime: undefined, studyDescription: undefined })
  assert.equal(con('20240131'), 'Rossi_Mario_2024-01-31')
  assert.equal(con('2024.01.31'), 'Rossi_Mario_2024-01-31')
  assert.equal(con('2024'), 'Rossi_Mario')
  assert.equal(con('202401311'), 'Rossi_Mario')
  assert.equal(con('gg/mm/aaaa'), 'Rossi_Mario')
  assert.equal(con(undefined), 'Rossi_Mario')
})

caso('descrizione assente: omessa; tutto assente tranne il nome', () => {
  assert.equal(nome({ patientName: 'Rossi^Mario' }), 'Rossi_Mario')
  assert.equal(nome({ ...BASE, studyDescription: '' }), 'Rossi_Mario_2024-01-31_1015')
})

caso('caratteri vietati e di controllo tolti: < > : " / \\ | ? * e C0, DEL, C1, direzione del testo', () => {
  assert.equal(nome({ patientName: 'Ro<s>s:i^Ma"r/i\\o|?*' }), 'Rossi_Mario')
  assert.equal(nome({ patientName: 'Ro\u0001s\u007fsi^Mario' }), 'Rossi_Mario')
  assert.equal(nome({ patientName: 'Ross\u202ei^Mario' }), 'Rossi_Mario')
  assert.equal(nome({ ...BASE, studyDescription: 'TC: "encefalo" <urgente>' }).endsWith('_TC_encefalo_urgente'), true)
})

caso('punto e spazio finali tolti, anche dopo il troncamento', () => {
  assert.equal(nome({ patientName: 'Rossi.^Mario. .' }), 'Rossi_Mario')
  assert.equal(nome({ patientName: 'Rossi^Mario.' }), 'Rossi_Mario')
  assert.equal(nome({ patientName: 'Rossi^...' }), 'Rossi')
  // descrizione che finisce con un punto proprio dove cade il taglio: nessun punto finale nel nome
  const lungo = nome({ patientName: 'Rossi^Mario', studyDate: '20240131', studyTime: '1015', studyDescription: 'a'.repeat(30) + '. ' + 'b'.repeat(30) })
  assert.ok(!/[. ]$/.test(lungo))
})

caso('nomi riservati: controllati sul tratto prima del primo punto, senza maiuscole, anche con estensione', () => {
  for (const r of ['CON', 'con', 'Prn', 'AUX', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9', 'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³', 'CONIN$', 'CONOUT$']) {
    assert.ok(nomeRiservato(r), r)
    assert.ok(nomeRiservato(`${r}.txt`), `${r}.txt`)
    assert.ok(nomeRiservato(`${r} .x`), `${r} .x`)
  }
  for (const r of ['COM0', 'COM10', 'LPT0', 'CONSOLE', 'NULL', 'AUXX', 'X.CON', 'COMA', 'Rossi']) assert.ok(!nomeRiservato(r), r)
})

caso('nome riservato: ripiega sul PatientID', () => {
  assert.equal(nome({ patientName: 'CON', patientId: 'P-123' }), 'P-123')
  assert.equal(nome({ patientName: 'Con.txt', patientId: 'P-123' }), 'P-123')
  assert.equal(nome({ patientName: latin1('COM¹'), charset: 'ISO_IR 100', patientId: 'P-123', studyDate: '20240131' }), 'P-123_2024-01-31')
})

caso('nome vuoto (o vuoto dopo la sanificazione): ripiega sul PatientID, poi su Paziente_senza_nome', () => {
  assert.equal(nome({ patientName: '', patientId: 'P-123' }), 'P-123')
  assert.equal(nome({ patientName: '<>?*', patientId: 'P-123' }), 'P-123')
  assert.equal(nome({ patientName: undefined, patientId: undefined }), RIPIEGO_NOME)
  assert.equal(nome({ patientName: '^^^', patientId: '  ' }), RIPIEGO_NOME)
  assert.equal(nome({ patientName: '...', patientId: '***' }), RIPIEGO_NOME)
})

caso('nome riservato e PatientID riservato: Paziente_senza_nome', () => {
  assert.equal(nome({ patientName: 'NUL', patientId: 'aux' }), RIPIEGO_NOME)
  assert.equal(nome({ patientName: 'NUL', patientId: 'aux', studyDate: '20240131' }), `${RIPIEGO_NOME}_2024-01-31`)
})

caso('riservato anche se il resto del nome è tagliato: il tratto prima del primo punto decide', () => {
  assert.equal(nome({ patientName: 'CON' + '.'.repeat(5) + 'x'.repeat(50), patientId: 'P1' }), 'P1')
})

caso('un nome valido ma che COMINCIA come un dispositivo non è riservato (CONSOLE, COM10)', () => {
  assert.equal(nome({ patientName: 'Console^Mario' }), 'Console_Mario')
  assert.equal(nome({ patientName: 'COM10' }), 'COM10')
})

caso('ISO_IR 100 e ISO_IR 192: lo stesso nome dà la stessa cartella', () => {
  const dati = { patientId: 'P1', studyDate: '20240131', studyDescription: 'Résonance' }
  const a = nome({ ...dati, patientName: latin1("D'Àngelo^Éric"), studyDescription: latin1(dati.studyDescription), charset: 'ISO_IR 100' })
  const b = nome({ ...dati, patientName: utf8("D'Àngelo^Éric"), studyDescription: utf8(dati.studyDescription), charset: 'ISO_IR 192' })
  assert.equal(a, b)
  assert.equal(a, "D'Àngelo_Éric_2024-01-31_Résonance")
})

caso('ISO_IR 100: i controlli C1 non finiscono nel nome (0x80 non è €)', () => {
  assert.equal(nome({ patientName: grezzo([0x52, 0x80, 0x6f, 0x73, 0x73, 0x69]), charset: 'ISO_IR 100' }), 'Rossi')
})

caso('repertorio non gestito: i non ASCII sono _ nel nome', () => {
  assert.equal(nome({ patientName: grezzo([0x49, 0x76, 0xd0, 0xd1, 0x5e, 0x41]), charset: 'ISO_IR 144' }), 'Iv___A')
})

caso('base con un byte alto (file scritto male): _ nel nome', () => {
  assert.equal(nome({ patientName: grezzo([0x52, 0xc9, 0x53]) }), 'R_S')
})

caso('PN in ISO 2022 IR 87: il gruppo alfabetico ASCII viene per primo e dà il nome', () => {
  const pn = grezzo([...Buffer.from('Yamada^Tarou='), 0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42, 0x5e, 0x1b, 0x24, 0x42, 0x42, 0x40, 0x4f, 0x3a, 0x1b, 0x28, 0x42])
  assert.equal(nome({ patientName: pn, charset: '\\ISO 2022 IR 87' }), 'Yamada_Tarou')
})

caso('PN in ISO 2022 IR 87 con il solo gruppo ideografico: i caratteri CJK restano', () => {
  const pn = grezzo([0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42, 0x5e, 0x1b, 0x24, 0x42, 0x42, 0x40, 0x4f, 0x3a, 0x1b, 0x28, 0x42])
  const n = nome({ patientName: pn, charset: 'ISO 2022 IR 87' })
  assert.ok(/^[\u3000-\u9fff]+_[\u3000-\u9fff]+$/.test(n), n)
})

caso('lunghezze: al più 80 caratteri; esattamente 80 resta; il nome del paziente al più 40, la descrizione prende il resto', () => {
  const d: DatiNomeCartella = { patientName: 'Rossi^Mario', studyDate: '20240131', studyTime: '1015' }
  const base = 'Rossi_Mario_2024-01-31_1015' // 27 caratteri, più il separatore: 52 per la descrizione
  assert.equal(base.length, 27)
  const pari = nome({ ...d, studyDescription: 'x'.repeat(52) })
  assert.equal(pari.length, 80)
  assert.equal(pari, `${base}_${'x'.repeat(52)}`)
  const oltre = nome({ ...d, studyDescription: 'x'.repeat(53) })
  assert.equal(oltre.length, 80)
  assert.equal(oltre, pari)
  const lungo = nome({ ...d, patientName: 'C'.repeat(60) + '^' + 'N'.repeat(60), studyDescription: 'x'.repeat(200) })
  assert.ok([...lungo].length <= MAX_NOME_CARTELLA, `${[...lungo].length}`)
  assert.ok(lungo.includes('_2024-01-31_1015'), 'data e ora non spariscono per un nome lungo')
  assert.equal(MAX_NOME_CARTELLA, 80)
})

caso('lunghezze: i caratteri fuori dal piano base contano uno (punti di codice) e non si spezzano', () => {
  const emoji = '😀'
  const n = nome({ patientName: 'Rossi^Mario', studyDate: '20240131', studyTime: '1015', studyDescription: emoji.repeat(60) })
  assert.ok([...n].length <= 80)
  assert.ok(!/[\ud800-\udbff]$/.test(n) && !/^[\udc00-\udfff]/.test(n), 'nessuna coppia surrogata spezzata')
  assert.equal([...n].slice(-1)[0], emoji)
})

caso('descrizione che non entra: se il prefisso la lascia senza spazio, è omessa', () => {
  const n = nome({ patientName: 'C'.repeat(60), studyDate: '20240131', studyTime: '1015', studyDescription: 'TC' })
  assert.ok([...n].length <= 80)
  assert.ok(n.endsWith('_2024-01-31_1015_TC'))
})

// -- limite del percorso (240) ---------------------------------------------------------------------

/** Una destinazione di lunghezza data: `E:\` più un nome. */
function destinazione(lunghezza: number): string {
  const d = 'E:\\' + 'd'.repeat(lunghezza - 3)
  assert.equal(d.length, lunghezza)
  return d
}
const lungFinale = (dest: string, n: string): number => W.join(dest, n, 'DICOM', 'SE000001', 'IM000001').length
const lungProvvisoria = (dest: string): number => W.join(dest, 'x'.repeat(LUNGHEZZA_PROVVISORIA), 'DICOM', 'SE000001', 'IM000001').length
/** Un nome di 80 caratteri (il massimo). */
const NOME80 = nome({ ...BASE, studyDescription: 'x'.repeat(100) })

caso('percorso: la provvisoria è lunga 53 caratteri (.lastra- + uuid + .parziale); aritmetica dei test', () => {
  assert.equal(LUNGHEZZA_PROVVISORIA, 53)
  assert.equal(LIMITE_PERCORSO, 240)
  assert.equal(NOME80.length, 80)
  assert.equal(lungFinale('E:\\dd', 'n'.repeat(80)), 'E:\\dd'.length + 25 + 80, 'finale = destinazione + 25 + nome')
  assert.equal(lungProvvisoria('E:\\dd'), 'E:\\dd'.length + 78, 'provvisoria = destinazione + 78')
})

caso('percorso: finale e provvisorio entrambi sotto 240: il nome resta com\'è', () => {
  const dest = destinazione(40)
  assert.deepEqual(nomeCartellaEsportazione({ ...BASE, destinazione: dest }, W), nomeCartellaEsportazione(BASE, W))
})

caso('percorso: finale a 239 caratteri passa com\'è; a 240 il nome si accorcia di un carattere', () => {
  const dest239 = destinazione(239 - 25 - 80)
  assert.equal(lungFinale(dest239, NOME80), 239)
  assert.deepEqual(nomeCartellaEsportazione({ ...BASE, studyDescription: 'x'.repeat(100), destinazione: dest239 }, W), { esito: 'ok', nome: NOME80 })
  const dest240 = destinazione(dest239.length + 1)
  assert.equal(lungFinale(dest240, NOME80), 240)
  const e = nomeCartellaEsportazione({ ...BASE, studyDescription: 'x'.repeat(100), destinazione: dest240 }, W)
  assert.equal(e.esito, 'ok')
  const accorciato = (e as { nome: string }).nome
  assert.equal(accorciato, NOME80.slice(0, 79))
  assert.equal(lungFinale(dest240, accorciato), 239)
})

caso('percorso: provvisoria a 239 passa, a 240 rifiuto (la provvisoria non dipende dal nome)', () => {
  const corto: DatiNomeCartella = { patientName: 'Ro^Ma' }
  const dest = destinazione(240 - 78)
  assert.equal(lungProvvisoria(dest), 240)
  assert.deepEqual(nomeCartellaEsportazione({ ...corto, destinazione: dest }, W), { esito: 'rifiuto', motivo: 'percorso-troppo-lungo' })
  const destOk = destinazione(dest.length - 1)
  assert.equal(lungProvvisoria(destOk), 239)
  assert.deepEqual(nomeCartellaEsportazione({ ...corto, destinazione: destOk }, W), { esito: 'ok', nome: 'Ro_Ma' })
})

caso('percorso: provvisoria al limite (239) e nome di 80: il nome scende a 53 caratteri, non meno', () => {
  const dest = destinazione(239 - 78)
  const e = nomeCartellaEsportazione({ ...BASE, studyDescription: 'x'.repeat(100), destinazione: dest }, W)
  assert.equal(e.esito, 'ok')
  const n = (e as { nome: string }).nome
  assert.equal(n.length, 53)
  assert.ok(NOME80.startsWith(n))
  assert.ok(lungFinale(dest, n) <= 239 && lungProvvisoria(dest) <= 239)
})

caso('percorso: un nome accorciato non finisce con punto o spazio e non diventa un dispositivo', () => {
  const descr = 'a. b. c. d. e. f. g. h. i. j. k. l. m. n. o. p. q. r. s. t. u. v. w. x. y. z.'
  for (let dest = 100; dest <= 161; dest++) {
    const e = nomeCartellaEsportazione({ ...BASE, studyDescription: descr, destinazione: destinazione(dest) }, W)
    assert.equal(e.esito, 'ok')
    if (e.esito === 'ok') {
      assert.ok(!/[. ]$/.test(e.nome), e.nome)
      assert.ok(lungFinale(destinazione(dest), e.nome) <= 239, e.nome)
    }
  }
})

caso('percorso: con la semantica posix vale la stessa aritmetica (separatore da un carattere)', () => {
  const P = nodePath.posix
  const dest = '/Volumes/' + 'k'.repeat(120)
  const e = nomeCartellaEsportazione({ ...BASE, studyDescription: 'x'.repeat(100), destinazione: dest }, P)
  assert.equal(e.esito, 'ok')
  assert.ok(P.join(dest, (e as { nome: string }).nome, 'DICOM', 'SE000001', 'IM000001').length <= 239)
  const troppo = '/Volumes/' + 'k'.repeat(160)
  assert.deepEqual(nomeCartellaEsportazione({ ...BASE, destinazione: troppo }, P), { esito: 'rifiuto', motivo: 'percorso-troppo-lungo' })
})

// ---------------------------------------------------------------------------------------------
// Ordine dei candidati

const cand = (percorso: string, sop: string | undefined, tipo: 'immagine' | 'referto' = 'immagine'): CandidatoRiferimento => ({ percorso, sop, tipo })
const ordina = (c: CandidatoRiferimento[], insensibile = true): string[] =>
  ordinaCandidatiRiferimento(c, { path: W, insensibile }).map((x) => x.percorso)

caso('candidati: immagini prima dei referti, anche con SOP più piccolo', () => {
  const r = ordina([cand('E:\\A\\R1', '1.1', 'referto'), cand('E:\\A\\I9', '9.9'), cand('E:\\A\\I1', '5.5')])
  assert.deepEqual(r, ['E:\\A\\I1', 'E:\\A\\I9', 'E:\\A\\R1'])
})

caso('candidati: per SOP in ordine di unità di codice, non numerico né locale (1.2.10 prima di 1.2.9)', () => {
  const r = ordina([cand('E:\\a', '1.2.9'), cand('E:\\b', '1.2.10'), cand('E:\\c', '1.2.1')])
  assert.deepEqual(r, ['E:\\c', 'E:\\b', 'E:\\a'])
})

caso('candidati: maiuscole e minuscole dei SOP non si mescolano (A prima di a, per unità di codice)', () => {
  assert.deepEqual(ordina([cand('E:\\a', 'a'), cand('E:\\b', 'B')]), ['E:\\b', 'E:\\a'])
})

caso('candidati: i senza SOP in coda al proprio gruppo, con gli stessi criteri', () => {
  const r = ordina([cand('E:\\z', undefined), cand('E:\\y', undefined), cand('E:\\r', '1.1', 'referto'), cand('E:\\k', '9.9'), cand('E:\\rn', undefined, 'referto')])
  assert.deepEqual(r, ['E:\\k', 'E:\\y', 'E:\\z', 'E:\\r', 'E:\\rn'])
})

caso('candidati: due copie a pari SOP, nei due ordini, danno lo stesso riferimento (spareggio per chiavePercorso)', () => {
  const a = cand('E:\\DICOM\\B\\I1', '1.1')
  const b = cand('E:\\DICOM\\A\\I1', '1.1')
  const r1 = ordinaCandidatiRiferimento([a, b], { path: W, insensibile: true })
  const r2 = ordinaCandidatiRiferimento([b, a], { path: W, insensibile: true })
  assert.deepEqual(r1, r2)
  assert.equal(r1[0].percorso, 'E:\\DICOM\\A\\I1')
})

caso('candidati: stessa chiavePercorso (solo maiuscole diverse): spareggio per il percorso reale com\'è, nei due ordini', () => {
  const a = cand('E:\\DICOM\\Imm', '1.1')
  const b = cand('E:\\DICOM\\IMM', '1.1')
  const r1 = ordinaCandidatiRiferimento([a, b], { path: W, insensibile: true })
  const r2 = ordinaCandidatiRiferimento([b, a], { path: W, insensibile: true })
  assert.deepEqual(r1, r2)
  assert.equal(r1[0].percorso, 'E:\\DICOM\\IMM', 'maiuscole prima, per unità di codice')
})

caso('candidati: filesystem che distingue le maiuscole (insensibile falso): la chiave è il percorso com\'è', () => {
  const r = ordina([cand('E:\\a\\I1', '1.1'), cand('E:\\B\\I1', '1.1')], false)
  assert.deepEqual(r, ['E:\\B\\I1', 'E:\\a\\I1'])
  const r2 = ordina([cand('E:\\a\\I1', '1.1'), cand('E:\\B\\I1', '1.1')], true)
  assert.deepEqual(r2, ['E:\\a\\I1', 'E:\\B\\I1'])
})

caso('candidati: due copie senza SOP nei due ordini, e due referti a pari SOP nei due ordini', () => {
  for (const [x, y] of [[cand('E:\\n2', undefined), cand('E:\\n1', undefined)], [cand('E:\\r2', '3.3', 'referto'), cand('E:\\r1', '3.3', 'referto')]]) {
    assert.deepEqual(ordinaCandidatiRiferimento([x, y], { path: W, insensibile: true }), ordinaCandidatiRiferimento([y, x], { path: W, insensibile: true }))
  }
})

caso('candidati: ogni permutazione dello stesso insieme dà lo stesso ordine; l\'ingresso non è modificato', () => {
  const insieme = [cand('E:\\p', '2.2'), cand('E:\\q', '2.2'), cand('E:\\r', '1.1'), cand('E:\\s', undefined), cand('E:\\t', '1.1', 'referto'), cand('E:\\P', '2.2')]
  const copia = insieme.map((c) => ({ ...c }))
  const atteso = ordina(insieme)
  const permuta = (a: CandidatoRiferimento[]): CandidatoRiferimento[][] =>
    a.length <= 1 ? [a] : a.flatMap((x, i) => permuta([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]))
  const tutte = permuta(insieme)
  assert.equal(tutte.length, 720)
  for (const p of tutte) assert.deepEqual(ordina(p), atteso)
  assert.deepEqual(insieme, copia)
})

let falliti = 0
for (const [nomeCaso, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nomeCaso}`)
  } catch (error) {
    falliti++
    console.log(`FAIL ${nomeCaso}`)
    console.log(`     ${(error as Error).stack ?? (error as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
