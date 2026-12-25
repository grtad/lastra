// Controllo del catalogo dei testi: nessun testo visibile resta fuori dal catalogo, e il catalogo è
// coerente con sé stesso e con il codice.
//
// (a) Sorgenti fuori da `autorun/` e da `shared/testi/`: un letterale che sembra testo (lettere
//     accentate, due parole, una parola con la maiuscola, i puntini «…» o «·») è un errore, salvo
//     dentro una chiamata di registro (`console.*`, `diagLine`, `diagMark`, `log`, `registra`),
//     in un file di solo registro (`SOLO_REGISTRO`), fra gli identificativi che somigliano a parole
//     (`IDENTIFICATIVI`), in un attributo `class`, o con il segno `fuori catalogo: <motivo>` in un
//     commento sulla stessa riga o in uno sopra (il segno vale fino alla prima riga vuota). In più, a prescindere dall'aspetto, ogni
//     letterale con lettere che finisce dritto in un posto visibile (`textContent`, `title`,
//     `innerHTML`, `setStatus`, `runUi`, `aria-label`) è un errore: le parole sole in minuscolo
//     («anni», «img») sfuggono alla prima regola.
// (b) `index.html`: nessun nodo di testo con lettere e nessun `title`, `aria-label`, `alt` con
//     testo, salvo il nome dell'app; ogni chiave dei `data-t*` esiste nel catalogo.
// (c) Catalogo: ogni chiave è usata; le forme di un plurale hanno gli stessi segnaposti; una voce
//     con marcatura si legge solo con `tHtml` e ha solo i tag ammessi; ogni altro file di lingua in
//     `shared/testi/` ha le stesse chiavi e, voce per voce, gli stessi segnaposti.
// (d) Altre lingue, sui valori importati: ogni file di lingua sta in `LINGUE`, quindi
//     nessuno sfugge ai controlli che seguono; le stesse voci sono plurali; ogni forma ha i
//     segnaposti dell'italiano; la marcatura usa i soli tag ammessi ed è uguale voce per voce; nessun
//     testo è identico all'italiano, salvo quelli uguali per scelta (`UGUALI_PER_SCELTA`).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { en } from '../src/shared/testi/en'
import { it as catalogo } from '../src/shared/testi/it'

const RADICE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SRC = path.join(RADICE, 'src')
const TESTI = path.join(SRC, 'shared/testi')

/** File che scrivono solo nel registro diagnostico: i loro testi restano in italiano. */
const SOLO_REGISTRO = new Set([
  'main/diagnostics.ts',
  'main/dicomdir-scrittura.ts', // errori d'ingresso per chi chiama (soli File ID e UID): il renderer vede codici
  'main/dicomdir-verifica.ts', // dettagli degli errori per il registro: offset, File ID e UID, mai testi visibili
  'main/dicomdir.ts', // riepilogo del DICOMDIR per il registro; i tipi di record sono identificativi
  'main/dicomfs-guard.ts', // motivi dei rifiuti: identificativi e registro (il referto li traduce in referto.ts)
  'main/dicomfs-serve.ts', // motivi per il registro; il renderer vede solo lo stato HTTP
  'main/esporta-registro.ts', // righe ESPORTAZIONE del registro: solo numeri, codici e motivi
  'main/esporta-prova.ts', // disco di prova dell'autorun (DVIEW_AUTORUN): comandi ed errori per il log, mai a schermo
  'main/media.ts', // righe RILEVAMENTO e PowerShell; il solo testo visibile (`onStatus`) passa da t()
  'main/registro-grafica.ts', // righe GRAFICA del registro: memoria del processo grafico e sue cadute, mai a schermo
  'main/registro-redazione.ts',
  'main/scan-report.ts',
  'main/versione-nuova.ts', // righe VERSIONE del registro e motivi; a schermo va solo l'esito, tradotto dal renderer
  'renderer/src/viewer/diagnostica-mpr.ts'
])
const CHIAMATE_REGISTRO = new Set([
  'console.log',
  'console.warn',
  'console.error',
  'console.info',
  'diagLine',
  'window.api.diagMark',
  'diagMark',
  'log',
  'registra'
])
const SEGNO = /fuori catalogo:/

/** Valori che il codice confronta o passa come nomi, non testi: tasti, tipi DICOM, gruppi, il nome dell'app. */
const IDENTIFICATIVI = new Set([
  'Lastra',
  // KeyboardEvent.key e DataTransfer.types
  'Escape', 'Enter', 'Home', 'End', 'Delete', 'Backspace', 'Files',
  // tipi di record del DICOMDIR
  'ENCAP DOC',
  // `Gruppo` della tabella delle scorciatoie: il titolo nel popover viene da TITOLO_GRUPPO
  'Scorrimento', 'Strumenti', 'Vista', 'Confronto e layout', 'File', 'Altro',
  // `ModoCoppia` dell'allineamento: il testo in barra viene da MOTIVO_INDICE
  'orientamenti diversi', 'geometria incompleta'
])

interface Letterale {
  riga: number
  testo: string
  registro: boolean
}

/** I letterali (stringhe e pezzi di template) di un sorgente TypeScript, commenti esclusi. */
export function letterali(src: string): Letterale[] {
  const out: Letterale[] = []
  let i = 0
  let riga = 1
  const pila: Array<string | null> = []
  const graffeTemplate: number[] = []
  let ultimo = ''
  const inRegistro = (): boolean => pila.some((c) => c !== null && CHIAMATE_REGISTRO.has(c))
  const stringa = (q: string): void => {
    const inizio = riga
    let s = ''
    i++
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') {
        s += src[i] + src[i + 1]
        i += 2
        continue
      }
      if (src[i] === '\n') riga++
      s += src[i++]
    }
    i++
    out.push({ riga: inizio, testo: s, registro: inRegistro() })
  }
  /** Da dopo il backtick fino al backtick o a `${`: vero se si è fermato su `${`. */
  const template = (): boolean => {
    const inizio = riga
    let s = ''
    while (i < src.length) {
      const c = src[i]
      if (c === '\\') {
        s += c + src[i + 1]
        i += 2
        continue
      }
      if (c === '`') {
        i++
        out.push({ riga: inizio, testo: s, registro: inRegistro() })
        return false
      }
      if (c === '$' && src[i + 1] === '{') {
        i += 2
        out.push({ riga: inizio, testo: s, registro: inRegistro() })
        return true
      }
      if (c === '\n') riga++
      s += c
      i++
    }
    return false
  }
  while (i < src.length) {
    const c = src[i]
    if (c === '\n') {
      riga++
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') riga++
        i++
      }
      i += 2
      continue
    }
    if (c === "'" || c === '"') {
      stringa(c)
      ultimo = 'str'
      continue
    }
    if (c === '`') {
      i++
      if (template()) graffeTemplate.push(0)
      ultimo = 'str'
      continue
    }
    if (c === '/') {
      const regex = ultimo === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(ultimo) || ['return', 'typeof', 'case', 'in', 'of'].includes(ultimo)
      i++
      if (regex) {
        let classe = false
        while (i < src.length) {
          if (src[i] === '\\') {
            i += 2
            continue
          }
          if (src[i] === '[') classe = true
          else if (src[i] === ']') classe = false
          else if (src[i] === '/' && !classe) break
          else if (src[i] === '\n') break // non era una regex
          i++
        }
        i++
        while (/[a-z]/.test(src[i] ?? '')) i++
        ultimo = 'regex'
      } else ultimo = '/'
      continue
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i
      while (j < src.length && /[\w$.]/.test(src[j])) j++
      ultimo = src.slice(i, j)
      i = j
      continue
    }
    if (c === '(') {
      pila.push(/^[A-Za-z_$][\w$.]*$/.test(ultimo) ? ultimo : null)
      ultimo = '('
      i++
      continue
    }
    if (c === ')') {
      pila.pop()
      ultimo = ')'
      i++
      continue
    }
    if (c === '{') {
      if (graffeTemplate.length) graffeTemplate[graffeTemplate.length - 1]++
      ultimo = '{'
      i++
      continue
    }
    if (c === '}') {
      if (graffeTemplate.length) {
        if (graffeTemplate[graffeTemplate.length - 1] === 0) {
          graffeTemplate.pop()
          i++
          if (template()) graffeTemplate.push(0)
          ultimo = 'str'
          continue
        }
        graffeTemplate[graffeTemplate.length - 1]--
      }
      ultimo = '}'
      i++
      continue
    }
    if (!/\s/.test(c)) ultimo = c
    i++
  }
  return out
}

/** Un letterale che sembra una frase o un nome da leggere, non un identificativo. */
export function sembraTesto(t: string): boolean {
  if (!/[A-Za-zÀ-ÿ]/.test(t)) return false
  if (/[àèéìòùÀÈÉÌÒÙ…·«»]/.test(t)) return true
  if (/[A-Za-z]{2,}[,.:;!?]? +[A-Za-z]{2,}/.test(t)) return true
  if (/^[A-ZÀ-Ý][a-zà-ÿ]{2,}$/.test(t)) return true
  return false
}

/** Assegnazioni e chiamate che mettono un letterale con lettere davanti all'utente. */
const POZZI = [
  /\.(textContent|innerText|innerHTML|title|placeholder|ariaLabel)\s*=\s*['"`][^'"`]*[A-Za-zÀ-ÿ]/,
  /\b(setStatus|runUi|togliAllineamento)\(\s*['"`][^'"`]*[A-Za-zÀ-ÿ]/,
  /setAttribute\(\s*['"](aria-label|title|alt)['"]\s*,\s*['"`][^'"`]*[A-Za-zÀ-ÿ]/
]

function sorgenti(dir: string): string[] {
  const out: string[] = []
  for (const voce of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, voce.name)
    if (voce.isDirectory()) {
      if (p === TESTI || p.endsWith(`${path.sep}autorun`)) continue
      out.push(...sorgenti(p))
    } else if (voce.name.endsWith('.ts') && !voce.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** Il segno sulla riga, o su una riga sopra senza righe vuote in mezzo. */
function segnato(righe: string[], n: number): boolean {
  for (let k = n - 1; k >= 0; k--) {
    if (SEGNO.test(righe[k])) return true
    if (righe[k].trim() === '') return false
  }
  return false
}

/** I testi fuori catalogo: `file:riga  testo`. */
export function testiFuori(file: string, src: string): string[] {
  const rel = path.relative(SRC, file).split(path.sep).join('/')
  if (SOLO_REGISTRO.has(rel)) return []
  const righe = src.split('\n')
  const errori: string[] = []
  for (const l of letterali(src)) {
    const senzaTag = l.testo.replace(/<[^>]*>/g, '')
    if (l.registro || IDENTIFICATIVI.has(l.testo) || !sembraTesto(senzaTag) || segnato(righe, l.riga)) continue
    if (/\bclass(Name|List)\b/.test(righe[l.riga - 1])) continue
    errori.push(`${rel}:${l.riga}  ${JSON.stringify(l.testo)}`)
  }
  righe.forEach((r, k) => {
    // Senza commento, segnaposti di template e tag: restano le lettere scritte lì
    const senzaCommento = r.replace(/\/\/.*$/, '').replace(/\$\{[^}]*\}/g, '').replace(/<\/?\w+[^>]*>/g, '')
    if (POZZI.some((re) => re.test(senzaCommento)) && !segnato(righe, k + 1)) {
      const voce = `${rel}:${k + 1}  (testo dritto in un posto visibile) ${r.trim()}`
      if (!errori.some((e) => e.startsWith(`${rel}:${k + 1} `))) errori.push(voce)
    }
  })
  return errori
}

/** Le chiavi dei `data-t*` di una pagina, e i suoi testi e attributi visibili. */
export function esaminaHtml(html: string): { chiaviTesto: string[]; chiaviHtml: string[]; fuori: string[] } {
  const pulito = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '')
  const fuori: string[] = []
  for (const m of pulito.matchAll(/\s(title|aria-label|alt)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const valore = m[2] ?? m[3]
    if (/[A-Za-zÀ-ÿ]/.test(valore)) fuori.push(`index.html: ${m[1]}="${valore}"`)
  }
  for (const m of pulito.matchAll(/>([^<]+)</g)) {
    const t = m[1].replace(/&\w+;/g, '').replace(/\s+/g, ' ').trim()
    if (/[A-Za-zÀ-ÿ]/.test(t) && t !== 'Lastra' && !/^(MIP|mm)$/.test(t)) fuori.push(`index.html: testo "${t}"`)
  }
  const chiavi = (attr: string): string[] =>
    [...pulito.matchAll(new RegExp(`\\s${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g'))].map((m) => m[1] ?? m[2])
  return {
    chiaviTesto: [...chiavi('data-t'), ...chiavi('data-t-title'), ...chiavi('data-t-aria-label')],
    chiaviHtml: chiavi('data-t-html'),
    fuori
  }
}

const segnaposti = (s: string): string => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
const TAG_AMMESSO = /^<\/?(b|strong|br|span|div)(\s+class="[\w\s-]*")?\s*\/?>$/

type Voce = string | { one: string; other: string }
const forme = (v: Voce): string[] => (typeof v === 'string' ? [v] : [v.one, v.other])

// ── le altre lingue, voce per voce accanto all'italiano ─────────────────────────────────────
type Voci = Readonly<Record<string, Voce>>

/** I cataloghi delle altre lingue: il nome è quello del file in `shared/testi/`. */
const LINGUE: Readonly<Record<string, Voci>> = { en }

/** I file di lingua di una cartella che non stanno in `LINGUE`: nessuno li controllerebbe. */
export function lingueScoperte(file: string[]): string[] {
  return file.filter((f) => f.endsWith('.ts') && f !== 'index.ts' && f !== 'it.ts').map((f) => f.replace(/\.ts$/, '')).filter((l) => !(l in LINGUE))
}

/** Voci uguali in italiano e nell'altra lingua per scelta: sigle, unità, nomi, parole comuni alle due. */
const UGUALI_PER_SCELTA: Readonly<Record<string, ReadonlySet<string>>> = {
  en: new Set([
    'sidebar.immagini', // {n} img
    'sidebar.idPaziente', // ID {id}
    'strumento.zoom',
    'strumento.cobb.etichetta',
    'preset.etichetta', // Preset
    'preset.angio',
    'tasti.gruppo.file', // File
    'tasto.inizio', // Home
    'overlay.finestra', // W L
    'overlay.mip',
    'overlay.immagine', // IM
    'overlay.posizione', // SL
    'screenshot.nome.confronto', // i nomi dei file non cambiano con la lingua
    'screenshot.nome.paziente',
    'screenshot.nome.immagine'
  ])
}

/** Le voci presenti nei due cataloghi (le chiavi diverse le segnala il controllo (c)). */
const comuni = (base: Voci, altra: Voci): string[] => Object.keys(base).filter((k) => k in altra)

/** Un plurale da una parte e un testo semplice dall'altra. */
export function pluraliDiversi(base: Voci, altra: Voci): string[] {
  return comuni(base, altra).filter((k) => (typeof base[k] === 'string') !== (typeof altra[k] === 'string'))
}

/** Una forma i cui segnaposti non sono quelli della voce di base (le forme di base sono già uguali fra loro). */
export function segnapostiDiversi(base: Voci, altra: Voci): string[] {
  return comuni(base, altra).filter((k) => forme(altra[k]).some((f) => segnaposti(f) !== segnaposti(forme(base[k])[0])))
}

/** Una forma con un tag non ammesso, o con una marcatura diversa da quella della voce di base. */
export function marcaturaDiversa(base: Voci, altra: Voci): string[] {
  const tag = (f: string): string[] => f.match(/<[^>]*>/g) ?? []
  return comuni(base, altra).filter((k) => {
    const attesa = tag(forme(base[k])[0]).join('')
    return forme(altra[k]).some((f) => tag(f).join('') !== attesa || tag(f).some((t) => !TAG_AMMESSO.test(t)))
  })
}

/** Le voci non tradotte, e quelle dell'elenco che uguali non sono (più): l'elenco resta esatto. */
export function testiUguali(base: Voci, altra: Voci, perScelta: ReadonlySet<string>): string[] {
  const uguali = new Set(comuni(base, altra).filter((k) => forme(altra[k]).some((f) => forme(base[k]).includes(f))))
  return [
    ...[...uguali].filter((k) => !perScelta.has(k)).map((k) => `${k}: identica all'italiano`),
    ...[...perScelta].filter((k) => !uguali.has(k)).map((k) => `${k}: in elenco, ma non è uguale`)
  ]
}

// ── i casi ──────────────────────────────────────────────────────────────────────────────────
type Caso = [name: string, fn: () => void]
const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}

const voci = catalogo as Record<string, Voce>
const file = sorgenti(SRC)
const testiSorgenti = new Map(file.map((f) => [f, fs.readFileSync(f, 'utf8')]))
const html = fs.readFileSync(path.join(SRC, 'renderer/index.html'), 'utf8')
const pagina = esaminaHtml(html)

test('(a) nessun testo visibile fuori dal catalogo nei sorgenti', () => {
  const errori = file.flatMap((f) => testiFuori(f, testiSorgenti.get(f) as string))
  assert.equal(errori.length, 0, `${errori.length} testi fuori catalogo:\n     ${errori.join('\n     ')}`)
})

test('(a) lo scanner vede un testo rimesso a mano (prova del rosso)', () => {
  const finto = path.join(SRC, 'renderer/src/ui/finto.ts')
  assert.equal(testiFuori(finto, "setStatus('Studio chiuso, memoria liberata')").length, 1)
  assert.equal(testiFuori(finto, "el.textContent = 'anni'").length, 1)
  assert.equal(testiFuori(finto, "el.title = `Cartelle aperte: ${x}`").length, 1)
  assert.equal(testiFuori(finto, 'el.setAttribute("aria-label", "x")').length, 1)
  assert.equal(testiFuori(finto, "el.ariaLabel = 'x'").length, 1)
  assert.equal(testiFuori(finto, "diagLine('SCANSIONE non avviata: radice illeggibile')").length, 0)
  assert.equal(testiFuori(finto, "chiudi('Chiudi') // fuori catalogo: motivo per il registro").length, 0)
})

test('(b) index.html senza testi propri, solo attributi data-t*', () => {
  assert.equal(pagina.fuori.length, 0, pagina.fuori.join('\n     '))
  assert.equal(esaminaHtml('<button title="Riduci zoom"></button><span>Serie</span>').fuori.length, 2) // prova del rosso
  assert.equal(esaminaHtml("<button aria-label='Chiudi'></button>").fuori.length, 1)
})

test('(b) main.ts riempie la pagina con applicaTesti(document)', () => {
  const main = testiSorgenti.get(path.join(SRC, 'renderer/src/main.ts')) as string
  assert.match(main.replace(/\/\/.*$/gm, ''), /^\s*applicaTesti\(document\)/m)
})

test('(b) ogni chiave di index.html esiste nel catalogo', () => {
  const mancanti = [...pagina.chiaviTesto, ...pagina.chiaviHtml].filter((k) => !(k in voci))
  assert.deepEqual(mancanti, [])
  const plurali = [...pagina.chiaviTesto, ...pagina.chiaviHtml].filter((k) => typeof voci[k] !== 'string')
  assert.deepEqual(plurali, [], 'un plurale non si mette in pagina')
  const conValori = [...pagina.chiaviTesto, ...pagina.chiaviHtml].filter((k) => typeof voci[k] === 'string' && segnaposti(voci[k] as string) !== '')
  assert.deepEqual(conValori, [], 'una voce con segnaposti non si mette in pagina: nessuno li riempirebbe')
})

test('(c) ogni chiave del catalogo è usata nel codice o nella pagina', () => {
  const tutto = [...testiSorgenti.values()].join('\n')
  const usate = new Set([...pagina.chiaviTesto, ...pagina.chiaviHtml])
  const inutili = Object.keys(voci).filter((k) => !usate.has(k) && !tutto.includes(`'${k}'`))
  assert.deepEqual(inutili, [])
})

test('(c) le forme di un plurale hanno gli stessi segnaposti', () => {
  for (const [k, v] of Object.entries(voci)) {
    if (typeof v === 'string') continue
    assert.equal(segnaposti(v.one), segnaposti(v.other), k)
  }
})

test('(c) la marcatura sta solo nelle voci di tHtml, con i soli tag ammessi', () => {
  const tutto = [...testiSorgenti.values()].join('\n')
  const diHtml = new Set([...pagina.chiaviHtml, ...[...tutto.matchAll(/tHtml\('([\w.]+)'\)/g)].map((m) => m[1])])
  for (const [k, v] of Object.entries(voci)) {
    for (const f of forme(v)) {
      const tag = f.match(/<[^>]*>/g) ?? []
      if (tag.length === 0) continue
      assert.ok(diHtml.has(k), `${k}: marcatura fuori da tHtml`)
      for (const t of tag) assert.match(t, TAG_AMMESSO, `${k}: tag non ammesso ${t}`)
    }
  }
  for (const k of diHtml) {
    assert.ok(k in voci, `tHtml('${k}') senza voce`)
    assert.equal(segnaposti(forme(voci[k])[0]), '', `${k}: tHtml non accetta segnaposti`)
  }
  assert.doesNotMatch('<a href="x">', TAG_AMMESSO) // prova del rosso
})

test('(c) ogni altra lingua ha le stesse chiavi e gli stessi segnaposti', () => {
  const lingue = fs.readdirSync(TESTI).filter((f) => f.endsWith('.ts') && f !== 'index.ts' && f !== 'it.ts')
  // Il file di una lingua si confronta sul testo: chiave per chiave, i segnaposti di ogni forma.
  const vociDi = (src: string): Map<string, string> => {
    const m = new Map<string, string>()
    for (const r of src.matchAll(/^\s*'([\w.]+)':\s*([\s\S]*?)(?=,\n\s*(?:'[\w.]+':|\/\/|$)|\n\} as const)/gm)) m.set(r[1], segnaposti(r[2]))
    return m
  }
  const base = vociDi(fs.readFileSync(path.join(TESTI, 'it.ts'), 'utf8'))
  assert.equal(base.size, Object.keys(voci).length, 'lettura del file italiano')
  for (const f of lingue) {
    const altra = vociDi(fs.readFileSync(path.join(TESTI, f), 'utf8'))
    assert.deepEqual([...altra.keys()].sort(), [...base.keys()].sort(), `${f}: chiavi diverse`)
    for (const [k, s] of base) assert.equal(altra.get(k), s, `${f}: segnaposti diversi in ${k}`)
  }
})

test('(d) ogni file di lingua è fra quelli controllati voce per voce', () => {
  assert.deepEqual(lingueScoperte(fs.readdirSync(TESTI)), [])
  assert.deepEqual(lingueScoperte(['index.ts', 'it.ts', 'en.ts', 'fr.ts']), ['fr']) // prova del rosso
})

/** Un controllo su tutte le lingue: nessuna voce difettosa. */
function perOgniLingua(controllo: (altra: Voci, lingua: string) => string[]): void {
  const errori = Object.entries(LINGUE).flatMap(([l, altra]) => controllo(altra, l).map((e) => `${l}: ${e}`))
  assert.equal(errori.length, 0, errori.join('\n     '))
}

test('(d) le stesse voci sono plurali in ogni lingua', () => {
  perOgniLingua((altra) => pluraliDiversi(voci, altra))
  // prova del rosso, nei due versi
  assert.deepEqual(pluraliDiversi({ a: 'x' }, { a: { one: 'x', other: 'y' } }), ['a'])
  assert.deepEqual(pluraliDiversi({ a: { one: 'x', other: 'y' } }, { a: 'x' }), ['a'])
})

test('(d) ogni forma ha i segnaposti della voce italiana', () => {
  perOgniLingua((altra) => segnapostiDiversi(voci, altra))
  const base = { a: { one: '{n} voce', other: '{n} voci' } }
  assert.deepEqual(segnapostiDiversi(base, { a: { one: 'one entry', other: '{n} entries' } }), ['a']) // prova del rosso
  assert.deepEqual(segnapostiDiversi(base, { a: { one: '{x} entry', other: '{x} entries' } }), ['a'])
})

test('(d) la marcatura è quella italiana, con i soli tag ammessi', () => {
  perOgniLingua((altra) => marcaturaDiversa(voci, altra))
  assert.deepEqual(marcaturaDiversa({ a: 'Premi <b>Apri</b>' }, { a: 'Press Open' }), ['a']) // prova del rosso
  assert.deepEqual(marcaturaDiversa({ a: 'Premi Apri' }, { a: 'Press <b>Open</b>' }), ['a'])
  assert.deepEqual(marcaturaDiversa({ a: '<a href="x">Apri</a>' }, { a: '<a href="x">Open</a>' }), ['a'])
})

test("(d) nessun testo identico all'italiano, salvo quelli uguali per scelta", () => {
  perOgniLingua((altra, l) => testiUguali(voci, altra, UGUALI_PER_SCELTA[l] ?? new Set()))
  assert.equal(testiUguali({ a: 'Apri' }, { a: 'Apri' }, new Set()).length, 1) // prova del rosso
  assert.equal(testiUguali({ a: { one: 'x', other: 'y' } }, { a: { one: 'z', other: 'y' } }, new Set()).length, 1)
  assert.equal(testiUguali({ a: 'Apri' }, { a: 'Open' }, new Set(['a'])).length, 1)
  assert.equal(testiUguali({ a: 'MIP' }, { a: 'MIP' }, new Set(['a'])).length, 0)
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
console.log(
  falliti === 0 ? `\n${casi.length} casi passati (${Object.keys(voci).length} voci nel catalogo)` : `\n${falliti}/${casi.length} casi falliti`
)
process.exit(falliti === 0 ? 0 : 1)
