// Test della tabella delle scorciatoie (src/renderer/src/ui/tastiera-tabella.ts): corrispondenza evento → voce,
// guardie su modificatori e ripetizione, testi derivati.
// Logica pura: il dispatcher con il DOM (gemelli, menu aperto, MPR) lo prova l'autorun `TASTIERA`.
import assert from 'node:assert/strict'
import {
  GRUPPI,
  SCORCIATOIE,
  mostraDi,
  titoloConTasto,
  trovaScorciatoia,
  type EventoTasto,
  type Scorciatoia
} from '../src/renderer/src/ui/tastiera-tabella'

type Caso = [name: string, fn: () => void]
const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}

/** Un evento senza modificatori, con gli scarti che il caso vuole. */
const ev = (key: string, extra: Partial<EventoTasto> = {}): EventoTasto => ({
  key,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  repeat: false,
  ...extra
})

/** Il gemello (o il nome del comando) che l'evento invoca, `null` se nessuna voce. */
function chi(e: EventoTasto): string | null {
  const s: Scorciatoia | null = trovaScorciatoia(e)
  if (!s) return null
  const c = s.comando
  if (c.tipo === 'gemello') return c.id
  if (c.tipo === 'scorri') return `scorri ${c.delta}`
  if (c.tipo === 'estremo') return `estremo ${c.verso}`
  return 'elimina'
}

// ---- la tabella --------------------------------------------------------------------------------

test('la mappa del § 2.1 del piano: ogni tasto invoca il suo comando', () => {
  const attese: Array<[string, string]> = [
    ['ArrowDown', 'scorri 1'],
    ['ArrowUp', 'scorri -1'],
    ['PageDown', 'scorri 10'],
    ['PageUp', 'scorri -10'],
    ['Home', 'estremo inizio'],
    ['End', 'estremo fine'],
    ['ArrowRight', 'series-next'],
    ['ArrowLeft', 'series-prev'],
    ['s', 'tool-scroll'],
    ['w', 'tool-wwwc'],
    ['p', 'tool-pan'],
    ['z', 'tool-zoom'],
    ['d', 'tool-length'],
    ['a', 'tool-angle'],
    ['c', 'tool-cobb'],
    ['v', 'tool-probe'],
    ['i', 'btn-invert'],
    ['r', 'btn-reset'],
    [',', 'btn-rotate-left'],
    ['.', 'btn-rotate-right'],
    ['h', 'btn-flip-h'],
    ['1', 'layout-1x1'],
    ['2', 'layout-1x2'],
    ['4', 'layout-2x2'],
    ['m', 'btn-mpr'],
    ['n', 'btn-sync'],
    ['e', 'btn-reflines'],
    ['x', 'btn-crosshairs'],
    ['=', 'btn-align'],
    ['+', 'zoom-in'],
    ['-', 'zoom-out'],
    ['?', 'more-btn-shortcuts']
  ]
  for (const [tasto, comando] of attese) assert.equal(chi(ev(tasto)), comando, `tasto ${tasto}`)
})

test('le tre voci con Ctrl: Apri, Apri CD, screenshot; le stesse lettere senza Ctrl sono altro', () => {
  assert.equal(chi(ev('o', { ctrlKey: true })), 'btn-open')
  assert.equal(chi(ev('d', { ctrlKey: true })), 'btn-open-cd')
  assert.equal(chi(ev('s', { ctrlKey: true })), 'btn-shot')
  assert.equal(chi(ev('d')), 'tool-length')
  assert.equal(chi(ev('s')), 'tool-scroll')
  assert.equal(chi(ev('o')), null) // nessuna scorciatoia per Apri senza Ctrl
  assert.equal(SCORCIATOIE.filter((s) => s.ctrl).length, 3)
})

test('nessuna scorciatoia per «Chiudi» (T2) e nessun tasto doppio', () => {
  assert.ok(!SCORCIATOIE.some((s) => s.comando.tipo === 'gemello' && s.comando.id === 'btn-close'))
  const viste = new Set<string>()
  for (const s of SCORCIATOIE) {
    const k = `${s.ctrl ? 'Ctrl+' : ''}${s.tasto}`
    assert.ok(!viste.has(k), `tasto doppio ${k}`)
    viste.add(k)
  }
})

test('ogni voce ha nome, tasto da mostrare e un gruppo del popover', () => {
  for (const s of SCORCIATOIE) {
    assert.ok(s.etichetta.length > 0 && s.mostra.length > 0, s.tasto)
    assert.ok(GRUPPI.includes(s.gruppo), `${s.tasto}: gruppo ${s.gruppo}`)
  }
  for (const g of GRUPPI) assert.ok(SCORCIATOIE.some((s) => s.gruppo === g), `gruppo vuoto ${g}`)
})

test('le lettere si leggono su e.key minuscolo: con il Bloc Maiusc (key maiuscola, Shift no) funzionano', () => {
  assert.equal(chi(ev('Z')), 'tool-zoom')
  assert.equal(chi(ev('S', { ctrlKey: true })), 'btn-shot')
})

// ---- modificatori --------------------------------------------------------------------------------

test('Ctrl+lettera che non è fra le tre non è una scorciatoia (Ctrl+C non sceglie Cobb)', () => {
  for (const k of ['z', 'c', 'a', 'v', 'w', 'p', 'i', 'r', 'm', 'n', 'h', 'e', 'x']) {
    assert.equal(chi(ev(k, { ctrlKey: true })), null, `Ctrl+${k}`)
  }
})

test('Alt e Meta escludono tutto, comprese le frecce e le tre voci con Ctrl', () => {
  for (const k of ['z', 'ArrowDown', '1', '?', '=', ',']) {
    assert.equal(chi(ev(k, { altKey: true })), null, `Alt+${k}`)
    assert.equal(chi(ev(k, { metaKey: true })), null, `Meta+${k}`)
  }
  assert.equal(chi(ev('o', { ctrlKey: true, altKey: true })), null)
  assert.equal(chi(ev('s', { ctrlKey: true, metaKey: true })), null)
})

test('AltGr (su Windows arriva come Ctrl+Alt) non produce scorciatoie: `[` e `]` non sono «nude» (T7)', () => {
  for (const k of ['[', ']', '+', '-', ',', '.', '=', '?', '1']) {
    assert.equal(chi(ev(k, { ctrlKey: true, altKey: true })), null, `AltGr+${k}`)
  }
})

test('Shift: rifiutato per lettere e tasti con nome', () => {
  assert.equal(chi(ev('Z', { shiftKey: true })), null)
  assert.equal(chi(ev('z', { shiftKey: true })), null)
  assert.equal(chi(ev('ArrowDown', { shiftKey: true })), null)
  assert.equal(chi(ev('PageUp', { shiftKey: true })), null)
  assert.equal(chi(ev('Home', { shiftKey: true })), null)
  assert.equal(chi(ev('o', { ctrlKey: true, shiftKey: true })), null)
})

test('Shift: ammesso per la punteggiatura che lo richiede (? su tastiera italiana è Shift+\', = è Shift+0)', () => {
  assert.equal(chi(ev('?', { shiftKey: true })), 'more-btn-shortcuts')
  assert.equal(chi(ev('=', { shiftKey: true })), 'btn-align')
  assert.equal(chi(ev('+', { shiftKey: true })), 'zoom-in') // tastiera americana: Shift+=
  assert.equal(chi(ev('?')), 'more-btn-shortcuts') // e senza Shift
})

test('Shift+cifra produce un altro carattere (`!`, `"`, `£`): nessuna scorciatoia', () => {
  for (const k of ['!', '"', '£', '$']) assert.equal(chi(ev(k, { shiftKey: true })), null, k)
})

// ---- ripetizione ----------------------------------------------------------------------------------

test('T4: l\'auto-repeat è ammesso per frecce su/giù e PagSu/PagGiù, rifiutato per il resto', () => {
  assert.equal(chi(ev('ArrowDown', { repeat: true })), 'scorri 1')
  assert.equal(chi(ev('ArrowUp', { repeat: true })), 'scorri -1')
  assert.equal(chi(ev('PageDown', { repeat: true })), 'scorri 10')
  assert.equal(chi(ev('PageUp', { repeat: true })), 'scorri -10')
  for (const k of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'z', 'i', 'm', 'n', '1', '=', '+', '-', '?', ',', '.']) {
    assert.equal(chi(ev(k, { repeat: true })), null, `repeat ${k}`)
  }
  assert.equal(chi(ev('o', { ctrlKey: true, repeat: true })), null)
  assert.equal(chi(ev('s', { ctrlKey: true, repeat: true })), null)
})

test('le sole voci ripetibili sono le quattro di scorrimento', () => {
  assert.deepEqual(
    SCORCIATOIE.filter((s) => s.ripetibile).map((s) => s.tasto),
    ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp']
  )
})

// ---- Canc, tasti sconosciuti ----------------------------------------------------------------------

test('Canc e Backspace non passano dalla tabella (hanno le guardie di prima, in tastiera.ts)', () => {
  assert.equal(chi(ev('Delete')), null)
  assert.equal(chi(ev('Backspace')), null)
  assert.ok(SCORCIATOIE.some((s) => s.comando.tipo === 'elimina' && s.mostra === 'Canc')) // ma il popover la elenca
})

test('tasti senza voce: Spazio e Invio (restano l\'attivazione nativa dei pulsanti), Esc, Tab, F11, lettere libere', () => {
  for (const k of [' ', 'Enter', 'Escape', 'Tab', 'F11', 'q', 'j', 'k', 'l', 'b', 'f', 'g', 't', 'u', 'y', 'Dead', 'Shift', 'Control']) {
    assert.equal(chi(ev(k)), null, k)
  }
})

// ---- testi derivati -------------------------------------------------------------------------------

test('titoloConTasto: «Zoom (Z)»; con un seguito dopo il trattino la lettera sta dopo il nome', () => {
  assert.equal(titoloConTasto('Zoom', 'tool-zoom'), 'Zoom (Z)')
  assert.equal(
    titoloConTasto('Scorri le immagini — trascina col sinistro (o rotella)', 'tool-scroll'),
    'Scorri le immagini (S) — trascina col sinistro (o rotella)'
  )
  assert.equal(titoloConTasto('Apri cartella o disco DICOM', 'btn-open'), 'Apri cartella o disco DICOM (Ctrl+O)')
  assert.equal(titoloConTasto('Riduci zoom', 'zoom-out'), 'Riduci zoom (-)')
})

test('titoloConTasto: un tasto senza scorciatoia (Chiudi, Elimina) resta com\'è', () => {
  assert.equal(titoloConTasto('Chiudi tutti gli studi', 'btn-close'), 'Chiudi tutti gli studi')
  assert.equal(titoloConTasto('Elimina tutte le misure — Canc elimina la sola misura selezionata', 'btn-clear'),
    'Elimina tutte le misure — Canc elimina la sola misura selezionata')
})

test('mostraDi: le voci del menu «Altro» e il tasto `?`', () => {
  assert.equal(mostraDi('btn-sync'), 'N')
  assert.equal(mostraDi('btn-align'), '=')
  assert.equal(mostraDi('btn-rotate-left'), ',')
  assert.equal(mostraDi('btn-shot'), 'Ctrl+S')
  assert.equal(mostraDi('more-btn-shortcuts'), '?')
  assert.equal(mostraDi('btn-clear'), undefined)
  assert.equal(mostraDi('btn-close'), undefined)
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
