// Test degli esiti di lettura (src/renderer/src/viewer/esiti-lettura.ts e le righe del ripiego
// D-Z di src/main/media.ts).
// Logica pura: denominatore e testi della passata, percorso relativo dall'imageId, testo
// dell'errore ridotto e senza URL, motivo del ripiego sulle lettere D-Z.
import assert from 'node:assert/strict'
import {
  FUORI_RADICE,
  MAX_TESTO_ERRORE,
  messaggioBarraPassata,
  percorsoDaImageId,
  percorsoRelativoPerRegistro,
  rigaImmagineNonLetta,
  rigaRegistroPassata,
  testoErrore,
  totaleSerie,
  type DatiPassata
} from '../src/renderer/src/viewer/esiti-lettura'
import { motivoRipiegoUnita, rigaRipiegoUnita } from '../src/main/media'
import { redigiPercorsi } from '../src/main/registro-redazione'
import { eventTarget } from '@cornerstonejs/core'
import { registerSeries } from '../src/renderer/src/dicom/metadata'
import { initLoadErrorWatch, resetLoadErrorWarnings } from '../src/renderer/src/viewer/load-errors'
import { state } from '../src/renderer/src/viewer/state'
import type { InstanceInfo, SeriesInfo, StudyInfo } from '../src/renderer/src/types'

// `@cornerstonejs/core` è sostituito da `scripts/mock-cs-core.ts` (vedi lo script npm `test:esiti`):
// il suo `eventTarget` non fa niente, qui si fa ascoltare davvero per far arrivare gli eventi a mano.
const registro: string[] = []
;(globalThis as unknown as { window: unknown }).window = {
  api: { diagMark: async (t: string): Promise<void> => void registro.push(t) },
  addEventListener: (): void => undefined
}
const ascoltatori = new Map<string, (e: Event) => void>()
;(eventTarget as unknown as { addEventListener: (t: string, f: (e: Event) => void) => void }).addEventListener = (t, f) => {
  ascoltatori.set(t, f)
}

type Caso = [name: string, fn: () => void]
const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}

const imageIdDi = (chiave: string, percorso: string, frame?: number): string =>
  `wadouri:dicomfs://${chiave}/${encodeURIComponent(percorso)}` + (frame !== undefined ? `?frame=${frame}` : '')

/** Una passata dopo un salto di posizione: 80 immagini, ma la coda rimasta è di 23. */
function passataDopoSalto(sovra: Partial<DatiPassata> = {}): DatiPassata {
  return {
    descrizione: 'T2W_TSE',
    imageIds: Array.from({ length: 80 }, (_, i) => `id${i}`),
    ordine: Array.from({ length: 23 }, (_, i) => i),
    caricate: 36,
    fallite: 1,
    falliteDisco: 0,
    falliteSenzaStato: 1,
    ...sovra
  }
}

// ---------------------------------------------------------------------------------------------
// Il denominatore
test('il denominatore è il totale della serie, non la coda rimasta dopo un salto', () => {
  const p = passataDopoSalto()
  assert.equal(totaleSerie(p), 80)
  assert.equal(rigaRegistroPassata('conclusa', p), 'passata di serie conclusa: "T2W_TSE" 36 lette, 1 fallite su 80')
  assert.equal(rigaRegistroPassata('interrotta', p), 'passata di serie interrotta: "T2W_TSE" 36 lette, 1 fallite su 80')
  // Coda vuota (tutto tentato, passata conclusa): era il «1 immagini su 0» a schermo.
  assert.equal(totaleSerie(passataDopoSalto({ ordine: [] })), 80)
  assert.match(messaggioBarraPassata(passataDopoSalto({ ordine: [] })), /su 80 /)
})

test('l\'avviso in barra regge il singolare e il plurale', () => {
  const disco = { falliteDisco: 1, falliteSenzaStato: 0 }
  assert.equal(
    messaggioBarraPassata(passataDopoSalto({ fallite: 1, ...disco })),
    'Serie "T2W_TSE" letta: 1 immagine su 80 non è stata letta (disco rovinato?)'
  )
  assert.equal(
    messaggioBarraPassata(passataDopoSalto({ fallite: 3, falliteDisco: 3, falliteSenzaStato: 0 })),
    'Serie "T2W_TSE" letta: 3 immagini su 80 non sono state lette (disco rovinato?)'
  )
})

test('tutte senza stato HTTP: «non decodificate», senza accusare il disco', () => {
  assert.equal(
    messaggioBarraPassata(passataDopoSalto({ fallite: 1, falliteDisco: 0, falliteSenzaStato: 1 })),
    'Serie "T2W_TSE" letta: 1 immagine su 80 non decodificata'
  )
  assert.equal(
    messaggioBarraPassata(passataDopoSalto({ fallite: 2, falliteDisco: 0, falliteSenzaStato: 2 })),
    'Serie "T2W_TSE" letta: 2 immagini su 80 non decodificate'
  )
})

test('«disco rovinato?» se almeno un fallimento è del disco, anche in mezzo ad altri', () => {
  const m = messaggioBarraPassata(passataDopoSalto({ fallite: 3, falliteDisco: 1, falliteSenzaStato: 2 }))
  assert.equal(m, 'Serie "T2W_TSE" letta: 3 immagini su 80 non sono state lette (disco rovinato?)')
})

test('altri stati (403, 422): testo neutro, né disco né decodifica', () => {
  assert.equal(
    messaggioBarraPassata(passataDopoSalto({ fallite: 1, falliteDisco: 0, falliteSenzaStato: 0 })),
    'Serie "T2W_TSE" letta: 1 immagine su 80 non è stata letta'
  )
  assert.equal(
    messaggioBarraPassata(passataDopoSalto({ fallite: 2, falliteDisco: 0, falliteSenzaStato: 1 })),
    'Serie "T2W_TSE" letta: 2 immagini su 80 non sono state lette'
  )
})

/** La radice è la cartella del disco (DICOMDIR nella radice): i percorsi restano in chiaro. */
const DISCO_NELLA_RADICE = (): number => 0

// ---------------------------------------------------------------------------------------------
// Il percorso relativo dall'imageId
test('percorso dall\'imageId: decodificato, senza ?frame=N', () => {
  const id = imageIdDi('scan-1', 'D:\\IMAGES\\01\\00001', 3)
  assert.equal(percorsoDaImageId(id), 'D:\\IMAGES\\01\\00001')
  assert.equal(percorsoDaImageId('http://altro/x'), undefined)
  assert.equal(percorsoDaImageId('wadouri:dicomfs://scan-1/%E0%A4%A'), undefined, 'codifica malformata')
})

test('relativo alla radice: con e senza separatore finale, lettere diverse, frame', () => {
  const id = imageIdDi('scan-1', 'D:\\IMAGES\\01\\00001', 2)
  assert.equal(percorsoRelativoPerRegistro(id, ['D:\\'], DISCO_NELLA_RADICE), 'IMAGES\\01\\00001')
  assert.equal(percorsoRelativoPerRegistro(id, ['D:'], DISCO_NELLA_RADICE), 'IMAGES\\01\\00001')
  assert.equal(percorsoRelativoPerRegistro(id, ['d:\\images'], DISCO_NELLA_RADICE), '01\\00001', 'maiuscole non distinte su Windows')
  assert.equal(percorsoRelativoPerRegistro(id, ['E:\\'], DISCO_NELLA_RADICE), FUORI_RADICE)
  assert.equal(percorsoRelativoPerRegistro(id, [], DISCO_NELLA_RADICE), FUORI_RADICE)
})

test('relativo: vince la radice più lunga; il prefisso non è un contenimento', () => {
  const id = imageIdDi('scan-1', 'C:\\Esami\\ROSSI MARIO\\TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami', 'C:\\Esami\\ROSSI MARIO'], DISCO_NELLA_RADICE), 'TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami\\ROSSI'], DISCO_NELLA_RADICE), FUORI_RADICE, 'ROSSI non contiene ROSSI MARIO')
  assert.equal(percorsoRelativoPerRegistro(imageIdDi('s', 'C:\\Esami'), ['C:\\Esami'], DISCO_NELLA_RADICE), FUORI_RADICE, 'il file è la radice')
})

test('relativo (1.3.16, V2): la cartella col nome del paziente fra la radice e il disco non compare', () => {
  const id = imageIdDi('scan-1', 'C:\\Esami\\ROSSI MARIO\\TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami'], () => 1), '[cartella]\\TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami'], () => undefined), '[cartella]\\[cartella]\\[cartella]', 'cartella del disco non ancora nota')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami', 'C:\\Esami\\ROSSI MARIO'], (r) => (r.endsWith('MARIO') ? 0 : 1)), 'TC\\IM0001', 'la radice più lunga è il disco')
  // La profondità si conta per ramo (cartella di primo livello), e un ramo che la mappa non conosce si maschera tutto.
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami'], () => new Map([['', 0], ['ROSSI MARIO', 1]])), '[cartella]\\TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami'], () => new Map([['', 0]])), '[cartella]\\[cartella]\\[cartella]')
})

test('relativo: una cartella col nome fra parentesi non passa in chiaro', () => {
  const id = imageIdDi('scan-1', 'C:\\Esami\\(ROSSI MARIO)\\TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami'], () => 1), '[cartella]\\TC\\IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['C:\\Esami'], () => undefined), '[cartella]\\[cartella]\\[cartella]', 'cartella del disco non ancora nota')
})

test('relativo su percorsi POSIX (sviluppo su macOS): maiuscole distinte', () => {
  const id = imageIdDi('scan-1', '/Volumes/CD1/DICOM/IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['/Volumes/CD1'], DISCO_NELLA_RADICE), 'DICOM/IM0001')
  assert.equal(percorsoRelativoPerRegistro(id, ['/volumes/cd1'], DISCO_NELLA_RADICE), FUORI_RADICE)
  assert.equal(percorsoRelativoPerRegistro(id, ['/'], DISCO_NELLA_RADICE), 'Volumes/CD1/DICOM/IM0001')
})

// ---------------------------------------------------------------------------------------------
// Il testo dell'errore
test('testo dell\'errore: nome e messaggio, anche avvolto in {error}', () => {
  assert.equal(testoErrore(new RangeError('buffer troppo corto')), 'RangeError: buffer troppo corto')
  assert.equal(testoErrore({ error: new Error('transfer syntax non supportata') }), 'Error: transfer syntax non supportata')
  assert.equal(testoErrore('stringa nuda'), 'stringa nuda')
})

test('un oggetto senza messaggio (XMLHttpRequest) non si stampa: solo il tipo', () => {
  class XMLHttpRequest {
    status = 0
    responseURL = 'dicomfs://scan-1/C%3A%5CEsami%5CROSSI%20MARIO%5Cx'
  }
  const t = testoErrore({ error: new XMLHttpRequest() })
  assert.ok(!t.includes('ROSSI') && !t.includes('dicomfs'), t)
  assert.match(t, /^\(errore senza messaggio: /)
  assert.equal(testoErrore(undefined), '(errore senza messaggio: undefined)')
})

test('un URL dicomfs:// nel messaggio diventa [url], e lo toglie anche la redazione del main', () => {
  const url = imageIdDi('scan-1', 'C:\\Esami\\ROSSI MARIO\\TC\\IM0001')
  const t = testoErrore(new Error(`Failed to fetch ${url} (net::ERR_FAILED)`))
  assert.ok(!t.includes('ROSSI') && !t.includes('%5C'), t)
  assert.ok(t.includes('[url]'), t)
  assert.ok(!redigiPercorsi(`x ${url}`).includes('ROSSI'))
  // L'apostrofo di un cognome o una parentesi non chiudono l'indirizzo.
  for (const p of ["C:\\Esami\\TC\\D'ANGELO MARIO.dcm", "/Volumes/CD/DELL'ACQUA/IM1", 'C:\\Esami\\TC (1)ROSSI MARIO.dcm', "C:\\TC('1')ROSSI\\x"]) {
    const u = imageIdDi('scan-1', p)
    for (const m of [`imageId ${u}`, `errore su '${u}'`, `(${u}), poi basta`]) {
      const r = redigiPercorsi(testoErrore(new Error(m)))
      assert.ok(!/ANGELO|ACQUA|MARIO|ROSSI/.test(r), r)
    }
  }
  // Una sequenza con separatori codificati, senza lo schema.
  assert.ok(!testoErrore(new Error('apertura di C%3A%5CEsami%5CROSSI fallita')).includes('ROSSI'))
})

test('un URL a cavallo del limite dei 300 caratteri non lascia pezzi del percorso', () => {
  const url = imageIdDi('scan-1', 'C:\\Esami\\ROSSI MARIO\\TC\\IM0001')
  const t = testoErrore(new Error('x'.repeat(MAX_TESTO_ERRORE - 41) + ' ' + url))
  assert.ok(!t.includes('dicomfs') && !t.includes('ROSS') && !t.includes('%3A') && !t.includes('%5C'), t)
})

test('troncato a 300 caratteri (+ ellissi), una riga sola', () => {
  const t = testoErrore(new Error('a\nb\t\tc ' + 'z'.repeat(1000)))
  assert.equal(t.length, MAX_TESTO_ERRORE + 1)
  assert.ok(t.endsWith('…'))
  assert.ok(!/[\n\t]/.test(t))
  assert.equal(testoErrore(new Error('corto')), 'Error: corto')
})

test('la riga di registro: percorso relativo e testo, e dopo la redazione del main nessun nome', () => {
  const id = imageIdDi('scan-1', 'D:\\IMAGES\\01\\00001')
  const riga = rigaImmagineNonLetta(id, new Error('Unsupported transfer syntax 1.2.840.10008.1.2.4.100'), ['D:\\'], DISCO_NELLA_RADICE)
  assert.equal(
    riga,
    'immagine fallita senza stato HTTP: IMAGES\\01\\00001 — Error: Unsupported transfer syntax 1.2.840.10008.1.2.4.100'
  )
  assert.equal(redigiPercorsi(riga), riga, 'la redazione non deve rovinare la riga')

  const sporca = rigaImmagineNonLetta(
    imageIdDi('scan-1', 'C:\\Esami\\ROSSI MARIO\\TC\\IM0001'),
    new Error(`lettura di C:\\Esami\\ROSSI MARIO\\TC\\IM0001 e di ${imageIdDi('scan-1', 'C:\\Esami\\ROSSI MARIO\\TC\\IM0002')}`),
    ['C:\\Esami\\ROSSI MARIO'],
    DISCO_NELLA_RADICE
  )
  const scritta = redigiPercorsi(`UTENTE: ${sporca}`)
  assert.ok(!scritta.includes('C:\\Esami'), scritta)
  assert.ok(!scritta.includes('ROSSI'), scritta)
  assert.ok(scritta.includes('TC\\IM0001'), scritta)
})

// ---------------------------------------------------------------------------------------------
// Il ripiego D-Z
test('motivo del ripiego: timeout, comando mancante, risposta illeggibile, uscita con codice', () => {
  const timeout = Object.assign(new Error('Command failed: powershell.exe'), { killed: true, signal: 'SIGTERM', code: null })
  assert.equal(motivoRipiegoUnita(timeout), 'timeout di PowerShell (limite 10000 ms)')
  assert.equal(motivoRipiegoUnita(Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' })), 'powershell.exe non trovato')
  assert.equal(motivoRipiegoUnita(new SyntaxError('Unexpected token R in JSON at position 3')), 'risposta di PowerShell non leggibile (JSON)')
  assert.equal(motivoRipiegoUnita(Object.assign(new Error('Command failed'), { code: 1 })), 'PowerShell uscito con codice 1')
  assert.equal(motivoRipiegoUnita(new TypeError('boh')), 'errore di PowerShell (TypeError)')
  assert.equal(motivoRipiegoUnita(undefined), 'errore di PowerShell (sconosciuto)')
})

test('il motivo non cita il messaggio: il SyntaxError può contenere l\'etichetta del volume', () => {
  const err = new SyntaxError('Unexpected token R in JSON at position 3 ("ROSSI^MARIO 12345")')
  assert.ok(!motivoRipiegoUnita(err).includes('ROSSI'))
  assert.ok(!rigaRipiegoUnita(err, 120, 40, 1).includes('ROSSI'))
})

test('la riga del ripiego dice perché e i due tempi, ciascuno per conto suo', () => {
  const timeout = Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM' })
  const riga = rigaRipiegoUnita(timeout, 10012, 3987, 2)
  assert.equal(
    riga,
    'RILEVAMENTO: ripiego sulle lettere D-Z perché timeout di PowerShell (limite 10000 ms); ' +
      'PowerShell 10012 ms, ripiego 3987 ms, 2 unità'
  )
  assert.equal(redigiPercorsi(riga), riga, 'passa dalla redazione dei percorsi senza alterazioni')
})

// ---------------------------------------------------------------------------------------------
// Il vero `load-errors.ts` contro eventi finti: una riga per immagine, solo senza stato HTTP
const ID_A = imageIdDi('scan-9', 'D:\\IMAGES\\01\\00001')
const ID_B = imageIdDi('scan-9', 'D:\\IMAGES\\01\\00002')
const ID_C = imageIdDi('scan-9', 'D:\\IMAGES\\01\\00003')
const ID_ALTRA_SERIE = imageIdDi('scan-9', 'D:\\IMAGES\\02\\00001')
{
  const istanze = [ID_A, ID_B, ID_C].map((imageId) => ({ imageId }) as InstanceInfo)
  const serie = { seriesInstanceUID: 'S1', seriesDescription: 'T2W_TSE', instances: istanze, imageIds: [ID_A, ID_B, ID_C] } as unknown as SeriesInfo
  registerSeries({} as StudyInfo, serie)
  state.seriesByUID.set('S1', serie)
  state.loadedDirs = ['D:\\']
  state.profonditaDisco.set('D:\\', 0) // la scansione l'ha fissata: DICOMDIR nella radice
  initLoadErrorWatch()
}
const evento = (tipo: string, detail: unknown): void => ascoltatori.get(tipo)?.(new CustomEvent(tipo, { detail }))
const righeImmagine = (): string[] => registro.filter((r) => r.startsWith('immagine fallita'))
const righeAvviso = (): string[] => registro.filter((r) => r.startsWith('avviso: Immagini di'))

test('load-errors: senza stato HTTP una riga per immagine, l\'avviso in barra una volta per serie', () => {
  resetLoadErrorWarnings()
  registro.length = 0
  evento('IMAGE_LOAD_FAILED', { imageId: ID_A, error: { error: new Error('decodifica impossibile') } })
  evento('IMAGE_LOAD_ERROR', { imageId: ID_A, error: new Error('decodifica impossibile') }) // stessa immagine: niente doppione
  evento('IMAGE_LOAD_FAILED', { imageId: ID_A, error: new Error('decodifica impossibile') })
  evento('IMAGE_LOAD_FAILED', { imageId: ID_B, error: new RangeError('buffer troppo corto') })
  assert.deepEqual(righeImmagine(), [
    'immagine fallita senza stato HTTP: IMAGES\\01\\00001 — Error: decodifica impossibile',
    'immagine fallita senza stato HTTP: IMAGES\\01\\00002 — RangeError: buffer troppo corto'
  ])
  assert.equal(righeAvviso().length, 1, 'l\'avviso resta uno per serie')
})

test('load-errors: con stato HTTP nessuna riga nuova (le scrive già il main), e fuori da ogni serie niente', () => {
  resetLoadErrorWarnings()
  registro.length = 0
  evento('IMAGE_LOAD_FAILED', { imageId: ID_C, error: { error: { status: 500 } } })
  evento('IMAGE_LOAD_FAILED', { imageId: ID_ALTRA_SERIE, error: new Error('x') })
  assert.deepEqual(righeImmagine(), [])
})

test('load-errors: dopo «Chiudi» la stessa immagine si scrive di nuovo; senza radici niente percorso assoluto', () => {
  resetLoadErrorWarnings()
  registro.length = 0
  evento('IMAGE_LOAD_FAILED', { imageId: ID_A, error: new Error('e1') })
  resetLoadErrorWarnings()
  evento('IMAGE_LOAD_FAILED', { imageId: ID_A, error: new Error('e1') })
  assert.equal(righeImmagine().length, 2)
  resetLoadErrorWarnings()
  registro.length = 0
  state.loadedDirs = []
  evento('IMAGE_LOAD_FAILED', { imageId: ID_A, error: new Error('e2') })
  assert.deepEqual(righeImmagine(), [`immagine fallita senza stato HTTP: ${FUORI_RADICE} — Error: e2`])
  state.loadedDirs = ['D:\\']
  state.profonditaDisco.set('D:\\', 0) // la scansione l'ha fissata: DICOMDIR nella radice
})

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    fn()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FAIL ${nome}`)
    console.log(`     ${(err as Error).message}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
