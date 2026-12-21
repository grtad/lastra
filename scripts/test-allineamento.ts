// Test dell'allineamento manuale (src/renderer/src/viewer/allineamento-calcolo.ts).
// Logica pura: passo lungo la normale, corrispondenza fra riquadri, testo del modo e
// guardia d'eco, quest'ultima dentro un piccolo modello di due riquadri con lettura asincrona.
import assert from 'node:assert/strict'
import {
  ancoraValida,
  bersaglioDi,
  completaAncora,
  creaGuardiaEco,
  decisioneBersaglio,
  descriviModo,
  geometriaAncora,
  indiceDaAncorare,
  indiceMostrato,
  modoCoppia,
  provaAllineamento,
  richiestaAperta,
  SCADENZA_ECO_MS,
  type Ancora,
  type IstanzaGeometrica
} from '../src/renderer/src/viewer/allineamento-calcolo'

type Caso = [name: string, fn: () => void]
const casi: Caso[] = []
function test(name: string, fn: () => void): void {
  casi.push([name, fn])
}
/** Esegue `fn` con una manopola di prova accesa e la rimette com'era, qualunque sia l'esito. */
function conManopola(nome: keyof typeof provaAllineamento, fn: () => void): void {
  provaAllineamento[nome] = true
  try {
    fn()
  } finally {
    provaAllineamento[nome] = false
  }
}

const ASSIALE = [1, 0, 0, 0, 1, 0]
const SAGITTALE = [0, 1, 0, 0, 0, -1]

/** Una serie di `n` immagini con passo `passo` lungo z (dall'alto verso il basso se `passo` < 0). */
function serie(n: number, passo: number, iop = ASSIALE): IstanzaGeometrica[] {
  return Array.from({ length: n }, (_, k) => ({
    imagePositionPatient: [-64, -64, k * passo],
    imageOrientationPatient: iop
  }))
}

function ancora(indice: number, n: number, passo: number | null, normale: number[] | null, seriesUID = 's'): Ancora {
  return { seriesUID, indice, n, passoMm: passo, normale }
}

const Z = [0, 0, 1]
const MENO_Z = [0, 0, -1]

// ---- passo e normale ------------------------------------------------------------------------

test('passo regolare: i dati di prova (80 slice a 1 mm, 10 slice a 4 mm)', () => {
  const a = geometriaAncora('full', serie(80, 1))
  assert.ok(Math.abs((a.passoMm as number) - 1) < 1e-9)
  assert.deepEqual(a.normale?.map((v) => Math.round(v)), [0, 0, 1])
  const b = geometriaAncora('full', serie(10, 4))
  assert.ok(Math.abs((b.passoMm as number) - 4) < 1e-9)
})

test('geometria non full: passo e normale nulli', () => {
  for (const g of ['none', 'sample'] as const) assert.deepEqual(geometriaAncora(g, serie(10, 1)), { passoMm: null, normale: null })
  assert.deepEqual(geometriaAncora('full', []), { passoMm: null, normale: null })
})

test('immagine senza orientamento (la CR dei dati di prova): nessuna normale', () => {
  assert.deepEqual(geometriaAncora('full', [{}]), { passoMm: null, normale: null })
})

test('una sola immagine con orientamento: normale sì, passo no', () => {
  const g = geometriaAncora('full', serie(1, 1))
  assert.equal(g.passoMm, null)
  assert.deepEqual(g.normale?.map((v) => Math.round(v)), [0, 0, 1])
})

test('passo irregolare oltre il 10 %: passo nullo, normale conservata', () => {
  const istanze = serie(10, 1)
  istanze[5].imagePositionPatient = [-64, -64, 5.5]
  const g = geometriaAncora('full', istanze)
  assert.equal(g.passoMm, null)
  assert.ok(g.normale)
})

test('passo irregolare entro il 10 %: accettato (stessa tolleranza di computeVolumetric)', () => {
  const istanze = serie(10, 1)
  istanze[5].imagePositionPatient = [-64, -64, 5.05]
  assert.ok(geometriaAncora('full', istanze).passoMm !== null)
})

test('orientamento non uniforme nella serie: nulla di affidabile', () => {
  const istanze = serie(10, 1)
  istanze[3].imageOrientationPatient = SAGITTALE
  assert.deepEqual(geometriaAncora('full', istanze), { passoMm: null, normale: null })
})

test('localizer sagittale: normale lungo x, passo 10 mm', () => {
  // la normale è (−1, 0, 0): ordinate lungo di essa (`sortInstances`), le slice vanno da x = +10 a x = −10
  const istanze = [0, 1, 2].map((s) => ({ imagePositionPatient: [(1 - s) * 10, -64, 79], imageOrientationPatient: SAGITTALE }))
  const g = geometriaAncora('full', istanze)
  assert.ok(Math.abs((g.passoMm as number) - 10) < 1e-9)
  assert.deepEqual(g.normale?.map((v) => Math.round(Math.abs(v))), [1, 0, 0])
})

// ---- corrispondenza -------------------------------------------------------------------------

const A = ancora(40, 80, 1, Z, 'a')
const B = ancora(5, 10, 4, Z, 'b')

test('rapporto 4:1 nei due versi (i numeri del punto 3 dell\'autorun)', () => {
  assert.equal(bersaglioDi(A, 48, B, 10), 7) // +8 mm → +2 slice
  assert.equal(bersaglioDi(A, 32, B, 10), 3) // −8 mm
  assert.equal(bersaglioDi(B, 4, A, 80), 36) // B −1 slice → A −4
  assert.equal(bersaglioDi(B, 9, A, 80), 56) // B all'ultima slice
  assert.equal(bersaglioDi(A, 40, B, 10), 5) // l'ancora è il punto fisso
})

test('arrotondamento simmetrico: mezza slice va lontano da zero nei due versi', () => {
  assert.equal(bersaglioDi(A, 42, B, 10), 6) // +0,5 → +1
  assert.equal(bersaglioDi(A, 38, B, 10), 4) // −0,5 → −1 (Math.round da solo darebbe 5)
  assert.equal(bersaglioDi(A, 41, B, 10), 5) // +0,25 → 0
  assert.equal(bersaglioDi(A, 39, B, 10), 5)
})

test('clamp agli estremi della pila del bersaglio', () => {
  assert.equal(bersaglioDi(A, 79, B, 10), 9) // vorrebbe 15
  assert.equal(bersaglioDi(A, 0, B, 10), 0) // vorrebbe −5
})

test('normali antiparallele: il bersaglio scorre in senso opposto', () => {
  const C = ancora(5, 10, 4, MENO_Z, 'c')
  assert.equal(bersaglioDi(A, 48, C, 10), 3)
  assert.equal(bersaglioDi(A, 32, C, 10), 7)
  assert.equal(bersaglioDi(C, 3, A, 80), 48)
})

test('passi uguali: la corrispondenza è uno a uno', () => {
  assert.equal(bersaglioDi(ancora(10, 20, 1, Z), 14, ancora(3, 20, 1, Z), 20), 7)
})

test('normali non parallele (assiale e sagittale): per indice, con lo stesso scarto', () => {
  const sag = ancora(0, 3, 10, [1, 0, 0])
  assert.deepEqual(modoCoppia(A, sag), { tipo: 'indice', motivo: 'orientamenti diversi' })
  assert.equal(bersaglioDi(A, 42, sag, 3), 2)
  assert.equal(bersaglioDi(A, 45, sag, 3), 2) // clamp
})

test('geometria incompleta (passo o normale ignoti): per indice', () => {
  const senzaPasso = ancora(0, 1, null, null, 'cr')
  assert.deepEqual(modoCoppia(A, senzaPasso), { tipo: 'indice', motivo: 'geometria incompleta' })
  assert.equal(bersaglioDi(A, 42, senzaPasso, 1), 0) // l'unica immagine
  const irregolare = ancora(5, 10, null, Z)
  assert.deepEqual(modoCoppia(A, irregolare), { tipo: 'indice', motivo: 'geometria incompleta' })
  assert.equal(bersaglioDi(A, 43, irregolare, 10), 8)
})

test('ROSSO: con la formula per indice il punto 3 dà 13 al posto di 7', () => {
  assert.equal(bersaglioDi(A, 48, ancora(5, 80, 4, Z), 80), 7)
  conManopola('formulaPerIndice', () => {
    assert.equal(bersaglioDi(A, 48, ancora(5, 80, 4, Z), 80), 13)
    assert.notEqual(bersaglioDi(A, 48, B, 10), 7) // su 10 immagini il clamp dà 9
  })
})

test('ancora valida: stessa serie e stesso numero di immagini', () => {
  assert.ok(ancoraValida(A, 'a', 80))
  assert.ok(!ancoraValida(A, 'b', 80))
  assert.ok(!ancoraValida(A, 'a', 81))
  assert.ok(!ancoraValida(A, undefined, undefined))
})

test('geometria arrivata dopo l\'ancoraggio: passo e normale si completano, l\'indice no', () => {
  const incompleta = ancora(40, 80, null, null, 'a')
  const completa = completaAncora(incompleta, 'full', serie(80, 1))
  assert.notEqual(completa, incompleta)
  assert.equal(completa.indice, 40)
  assert.ok(Math.abs((completa.passoMm as number) - 1) < 1e-9)
  // ancora già completa: la stessa
  assert.equal(completaAncora(completa, 'full', serie(80, 1)), completa)
  // serie ancora `sample`: niente cambia
  assert.equal(completaAncora(incompleta, 'sample', serie(80, 1)), incompleta)
  // serie irregolare: la normale arriva, il passo no; la seconda chiamata non riporta «cambiato»
  const irregolare = serie(10, 1)
  irregolare[4].imagePositionPatient = [-64, -64, 9]
  const parziale = completaAncora(ancora(0, 10, null, null), 'full', irregolare)
  assert.equal(parziale.passoMm, null)
  assert.ok(parziale.normale)
  assert.equal(completaAncora(parziale, 'full', irregolare), parziale)
})

// ---- testo del modo -------------------------------------------------------------------------

test('modo nella barra di stato', () => {
  assert.equal(descriviModo([A, B]), 'per posizione: passo 1.0 e 4.0 mm')
  assert.equal(descriviModo([A, B, ancora(0, 30, 3, Z)]), 'per posizione: passo 1.0, 4.0 e 3.0 mm')
  assert.equal(descriviModo([A, ancora(0, 20, 1, Z)]), 'per posizione: passo 1.0 mm')
  assert.equal(descriviModo([A, ancora(0, 20, 0.625, Z)]), 'per posizione: passo 1.0 e 0.63 mm')
  assert.equal(descriviModo([A, ancora(0, 3, 10, [1, 0, 0])]), 'per indice: orientamenti diversi')
  assert.equal(descriviModo([A, ancora(0, 1, null, null)]), 'per indice: geometria incompleta')
  assert.match(descriviModo([A, B, ancora(0, 1, null, null)]), /^per posizione dove la geometria lo consente, altrove per indice: geometria incompleta$/)
})

// ---- guardia d'eco --------------------------------------------------------------------------

test('la guardia consuma l\'eco una volta sola e per evento', () => {
  const g = creaGuardiaEco()
  g.imposta('vp-2', 6)
  const ev = {}
  assert.equal(g.eEco(ev, 'vp-2', 6), true)
  assert.equal(g.eEco(ev, 'vp-2', 6), true) // altri bersagli dello stesso evento: lo stesso verdetto
  assert.equal(g.eEco({}, 'vp-2', 6), false) // un secondo evento con lo stesso indice è dell'utente
})

test('un evento con un altro indice azzera la voce e passa come gesto dell\'utente', () => {
  const g = creaGuardiaEco()
  g.imposta('vp-2', 6)
  assert.equal(g.eEco({}, 'vp-2', 7), false)
  assert.equal(g.eEco({}, 'vp-2', 6), false) // la voce non c'è più: non si consuma un evento dell'utente
})

test('la guardia è per riquadro, e annulla/azzera la tolgono', () => {
  const g = creaGuardiaEco()
  g.imposta('vp-2', 6)
  assert.equal(g.eEco({}, 'vp-1', 6), false)
  assert.equal(g.eEco({}, 'vp-2', 6), true)
  g.imposta('vp-2', 6)
  g.annulla('vp-2', 5) // un indice diverso non la toglie
  g.annulla('vp-2', 6)
  assert.equal(g.eEco({}, 'vp-2', 6), false)
  g.imposta('vp-2', 6)
  g.azzera()
  assert.equal(g.eEco({}, 'vp-2', 6), false)
})

/**
 * Due o più riquadri con lettura asincrona, come `StackViewport`: l'indice richiesto cambia subito
 * (`currentImageIdIndex`) e `setImageIdIndex` verso lo stesso indice non fa nulla; lo
 * `STACK_NEW_IMAGE` arriva a lettura conclusa, e solo se nel frattempo il riquadro non è stato
 * spostato altrove (un'immagine scavalcata non emette); una lettura può fallire (nessun evento,
 * `caricamentoFallito`, come l'`IMAGE_LOAD_ERROR` che `loadImages` lascia passare). L'immagine
 * **mostrata** è quella dell'ultimo evento emesso. Il callback è quello di `sync.ts`
 * (`allineaBersaglio`) senza Cornerstone, con lo stesso ricorso al passaggio intermedio per ritentare.
 */
function modello(ancore: Record<string, Ancora>, lunghezze: Record<string, number>, indici: Record<string, number>) {
  const guardia = creaGuardiaEco(() => 0)
  const indice = { ...indici }
  const mostrato = { ...indici }
  const coda: Array<{ id: string; idx: number }> = []
  const falliscono = new Set<string>()
  /** Letture trattenute (disco lento): restano in sospeso finché `rilascia` non le riporta in coda. */
  const trattenute = new Set<string>()
  const sospese: Array<{ id: string; idx: number }> = []
  let propagazioni = 0
  /** Come `setImageIdIndex`: stesso indice, niente; altrimenti subito l'indice richiesto, l'evento poi. */
  const sposta = (id: string, idx: number): void => {
    if (indice[id] === idx) return
    indice[id] = idx
    coda.push({ id, idx })
  }
  const imageId = (id: string, idx: number): string => `${id}#${idx}`
  const evento = (id: string, idx: number): void => {
    const ev = {}
    for (const bersaglio of Object.keys(ancore)) {
      if (bersaglio === id) continue
      if (guardia.eEco(ev, id, idx)) return
      const voluto = bersaglioDi(ancore[id], idx, ancore[bersaglio], lunghezze[bersaglio])
      if (decisioneBersaglio(mostrato[bersaglio], indice[bersaglio], voluto, guardia.fallita(bersaglio, voluto)) === 'niente') continue
      guardia.imposta(bersaglio, voluto, imageId(bersaglio, voluto))
      propagazioni++
      if (indice[bersaglio] === voluto) sposta(bersaglio, mostrato[bersaglio]) // il passaggio intermedio di `richiediIndice`
      sposta(bersaglio, voluto)
    }
  }
  const pompa = (): void => {
    while (coda.length) {
      const { id, idx } = coda.shift() as { id: string; idx: number }
      if (indice[id] !== idx) continue // un'immagine scavalcata non emette
      if (trattenute.has(`${id}#${idx}`)) {
        sospese.push({ id, idx })
        continue
      }
      if (falliscono.delete(`${id}#${idx}`)) {
        guardia.caricamentoFallito(imageId(id, idx)) // errore di lettura: nessun evento, il riquadro mostra ancora quella di prima
        continue
      }
      mostrato[id] = idx
      evento(id, idx)
    }
  }
  return {
    indice,
    mostrato,
    sposta,
    pompa,
    propagazioni: () => propagazioni,
    /** La prossima lettura di `id` all'indice `idx` fallisce (una volta sola). */
    fallisce: (id: string, idx: number): void => void falliscono.add(`${id}#${idx}`),
    /** La lettura di `id` all'indice `idx` resta in sospeso (lenta) fino a `rilascia`. */
    trattieni: (id: string, idx: number): void => void trattenute.add(`${id}#${idx}`),
    rilascia: (id: string, idx: number): void => {
      trattenute.delete(`${id}#${idx}`)
      const k = sospese.findIndex((x) => x.id === id && x.idx === idx)
      if (k >= 0) coda.push(...sospese.splice(k, 1))
    },
    /** Un comando dell'utente (rotella, tastiera): `STACK_VIEWPORT_SCROLL`, poi la richiesta. */
    utente: (id: string, idx: number): void => {
      guardia.gestoUtente(id)
      sposta(id, idx)
    },
    inAttesa: guardia.inAttesa,
    fallita: guardia.fallita
  }
}

const ANCORE_2 = { 'vp-1': A, 'vp-2': B }
const LUNGHEZZE_2 = { 'vp-1': 80, 'vp-2': 10 }

test('rimbalzo 42 → 6 → 44: la guardia lascia la sorgente dov\'è', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.sposta('vp-1', 42)
  m.pompa()
  assert.equal(m.indice['vp-1'], 42)
  assert.equal(m.indice['vp-2'], 6)
  assert.equal(m.propagazioni(), 1)
})

test('ROSSO: senza guardia l\'eco di vp-2 riporta vp-1 a 44', () => {
  conManopola('senzaGuardiaEco', () => {
    const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
    m.sposta('vp-1', 42)
    m.pompa()
    assert.equal(m.indice['vp-1'], 44)
    assert.equal(m.indice['vp-2'], 6)
  })
})

test('raffica di scorrimenti senza attese: il bersaglio segue l\'ultima posizione della sorgente', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  for (let k = 1; k <= 12; k++) m.sposta('vp-1', 40 + k) // gli intermedi sono scavalcati
  m.pompa()
  assert.equal(m.indice['vp-1'], 52)
  assert.equal(m.indice['vp-2'], 8) // 5 + round(12 / 4)
})

test('raffica con letture che finiscono a metà: nessun rimbalzo', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  for (let k = 1; k <= 12; k++) {
    m.sposta('vp-1', 40 + k)
    m.pompa() // ogni lettura finisce prima dello scorrimento successivo
  }
  assert.equal(m.indice['vp-1'], 52)
  assert.equal(m.indice['vp-2'], 8)
})

test('lo scorrimento di vp-2 muove vp-1 e si ferma lì (clamp compreso)', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.sposta('vp-2', 4)
  m.pompa()
  assert.equal(m.indice['vp-1'], 36)
  m.sposta('vp-2', 9) // +30 da 4, con il clamp della libreria
  m.pompa()
  assert.equal(m.indice['vp-2'], 9)
  assert.equal(m.indice['vp-1'], 56)
  assert.equal(m.propagazioni(), 2)
})

test('vp-1 oltre la fine di vp-2: il bersaglio resta all\'ultima immagine e nessun ciclo', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.sposta('vp-1', 79)
  m.pompa()
  assert.equal(m.indice['vp-1'], 79)
  assert.equal(m.indice['vp-2'], 9)
  assert.equal(m.propagazioni(), 1)
})

test('2×2: tre bersagli, un evento, un solo verdetto', () => {
  const ancore = {
    'vp-1': A,
    'vp-2': B,
    'vp-3': ancora(20, 40, 2, Z, 'c'),
    'vp-4': ancora(2, 10, 3, Z, 'd')
  }
  const m = modello(ancore, { 'vp-1': 80, 'vp-2': 10, 'vp-3': 40, 'vp-4': 10 }, { 'vp-1': 40, 'vp-2': 5, 'vp-3': 20, 'vp-4': 2 })
  m.sposta('vp-1', 52) // +12 mm
  m.pompa()
  assert.deepEqual(m.indice, { 'vp-1': 52, 'vp-2': 8, 'vp-3': 26, 'vp-4': 6 })
  assert.equal(m.propagazioni(), 3) // nessun rimbalzo fra i bersagli
})

// ---- la guardia non resta armata ------------------------------------------------------------

test('rilievo 4, primo scenario: B6 fallisce, poi B7 → B6 dell\'utente: A segue il gesto a 44', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.fallisce('vp-2', 6)
  m.sposta('vp-1', 42) // A42 → richiede B6
  m.pompa() // la lettura di B6 fallisce
  assert.equal(m.indice['vp-2'], 6)
  assert.equal(m.mostrato['vp-2'], 5) // il riquadro mostra ancora l'immagine vecchia
  assert.equal(m.inAttesa('vp-2', 6), false) // l'errore ha disarmato l'attesa
  assert.equal(m.fallita('vp-2', 6), true)
  m.utente('vp-2', 7) // l'utente va a B7 (ancora in lettura)…
  m.utente('vp-2', 6) // …e torna a B6, che si legge
  m.pompa()
  assert.equal(m.mostrato['vp-2'], 6)
  assert.equal(m.indice['vp-1'], 44) // 40 + 4 · (6 − 5): è un gesto dell'utente, non l'eco di prima
})

test('rilievo 4, secondo scenario: dopo B6 fallita, A43 deve ritentare B6', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.fallisce('vp-2', 6)
  m.sposta('vp-1', 42)
  m.pompa()
  assert.equal(m.mostrato['vp-2'], 5)
  m.utente('vp-1', 43) // 43 → 5 + round(0,75) = 6: l'indice richiesto è già 6, ma lo schermo mostra 5
  m.pompa()
  assert.equal(m.mostrato['vp-2'], 6) // ritentata
  assert.equal(m.indice['vp-1'], 43) // e la sua eco non riporta A indietro
  assert.equal(m.propagazioni(), 2)
})

test('senza disarmo (il codice di partenza) il primo scenario sbaglia: A resta a 42', () => {
  conManopola('senzaDisarmo', () => {
    const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
    m.fallisce('vp-2', 6)
    m.sposta('vp-1', 42)
    m.pompa()
    m.utente('vp-2', 7)
    m.utente('vp-2', 6)
    m.pompa()
    assert.equal(m.indice['vp-1'], 42) // l'evento vero di B6 è stato consumato come eco
  })
})

test('ROSSO: con la decisione sull\'indice richiesto il secondo scenario non ritenta', () => {
  conManopola('bersaglioPerIndice', () => {
    const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
    m.fallisce('vp-2', 6)
    m.sposta('vp-1', 42)
    m.pompa()
    m.utente('vp-1', 43)
    m.pompa()
    assert.equal(m.mostrato['vp-2'], 5) // B6 non è stata richiesta di nuovo
    assert.equal(m.propagazioni(), 1)
  })
})

test('lettura lenta scavalcata: A torna indietro prima che B7 arrivi, B va a 5 e la sua eco non lo riporta a 7', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.trattieni('vp-2', 7)
  m.utente('vp-1', 46) // 5 + round(6 / 4) = 7: B7 richiesta, la lettura è lenta
  m.pompa()
  assert.equal(m.indice['vp-2'], 7)
  assert.equal(m.mostrato['vp-2'], 5)
  m.utente('vp-1', 40) // l'utente torna indietro: B deve tornare a 5, che è anche ciò che mostra
  m.pompa()
  m.rilascia('vp-2', 7) // la lettura di B7 finisce, ma è scavalcata
  m.pompa()
  assert.deepEqual([m.indice['vp-1'], m.indice['vp-2'], m.mostrato['vp-2']], [40, 5, 5])
})

test('l\'eco normale resta eco: lettura riuscita, nessun errore, nessun gesto', () => {
  const m = modello(ANCORE_2, LUNGHEZZE_2, { 'vp-1': 40, 'vp-2': 5 })
  m.utente('vp-1', 42)
  m.pompa()
  assert.deepEqual([m.indice['vp-1'], m.indice['vp-2'], m.mostrato['vp-2'], m.propagazioni()], [42, 6, 6, 1])
})

test('la guardia: errore di lettura per imageId, gesto per riquadro, scadenza a tempo', () => {
  let ora = 1000
  const g = creaGuardiaEco(() => ora)
  g.imposta('vp-1', 3, 'img#3')
  g.imposta('vp-2', 6, 'img#6')
  assert.deepEqual(g.caricamentoFallito('altra#1'), []) // un altro imageId non la tocca
  assert.equal(g.inAttesa('vp-2', 6), true)
  assert.deepEqual(g.caricamentoFallito('img#6'), ['vp-2'])
  assert.equal(g.inAttesa('vp-2', 6), false)
  assert.equal(g.eEco({}, 'vp-2', 6), false) // niente da consumare
  g.gestoUtente('vp-1')
  assert.equal(g.inAttesa('vp-1', 3), false)
  // a tempo: entro la scadenza è eco, oltre no (e la voce sparisce)
  g.imposta('vp-1', 3, 'img#3')
  ora += SCADENZA_ECO_MS - 1
  assert.equal(g.inAttesa('vp-1', 3), true)
  assert.equal(g.eEco({}, 'vp-1', 3), true)
  g.imposta('vp-1', 3, 'img#3')
  ora += SCADENZA_ECO_MS + 1
  assert.equal(g.inAttesa('vp-1', 3), false)
  assert.equal(g.fallita('vp-1', 3), true) // scaduta: la richiesta si dà per persa
  assert.equal(g.eEco({}, 'vp-1', 3), false)
  assert.equal(g.fallita('vp-1', 3), false) // un'immagine è arrivata: non è più il caso
  // più riquadri sullo stesso imageId (la stessa serie in due riquadri): li toglie entrambi
  g.imposta('vp-3', 2, 'img#2')
  g.imposta('vp-4', 2, 'img#2')
  assert.deepEqual(g.caricamentoFallito('img#2').sort(), ['vp-3', 'vp-4'])
})

test('ROSSO: con la manopola senzaDisarmo errore, gesto e scadenza non fanno nulla', () => {
  conManopola('senzaDisarmo', () => {
    let ora = 0
    const g = creaGuardiaEco(() => ora)
    g.imposta('vp-2', 6, 'img#6')
    assert.deepEqual(g.caricamentoFallito('img#6'), [])
    g.gestoUtente('vp-2')
    ora += SCADENZA_ECO_MS * 2
    assert.equal(g.inAttesa('vp-2', 6), true)
  })
})

test('decisione sul bersaglio: mostrato, richiesto e lettura persa', () => {
  assert.equal(decisioneBersaglio(6, 6, 6, false), 'niente') // già lì
  assert.equal(decisioneBersaglio(5, 6, 6, false), 'niente') // richiesta e in corso (del callback o dell'utente): arriverà
  assert.equal(decisioneBersaglio(5, 6, 6, true), 'richiedi') // richiesta persa: ritenta
  assert.equal(decisioneBersaglio(5, 5, 6, false), 'richiedi') // il caso normale
  assert.equal(decisioneBersaglio(5, 7, 5, false), 'richiedi') // mostra già `voluto` ma una lettura lenta verso 7 va scavalcata
  assert.equal(decisioneBersaglio(null, 6, 6, true), 'niente') // nulla di reso da cui ritentare
  assert.equal(decisioneBersaglio(null, 0, 6, false), 'richiedi')
  conManopola('bersaglioPerIndice', () => assert.equal(decisioneBersaglio(5, 6, 6, true), 'niente'))
})

// ---- l'ancora è l'immagine mostrata ---------------------------------------------------------

const IDS_PILA = Array.from({ length: 80 }, (_, k) => `img#${k}`)

test('indice mostrato: dall\'imageId dell\'immagine resa, nullo se non è della pila', () => {
  assert.equal(indiceMostrato(IDS_PILA, 'img#40'), 40)
  assert.equal(indiceMostrato(IDS_PILA, undefined), null) // nulla di reso
  assert.equal(indiceMostrato(IDS_PILA, 'vecchia#3'), null) // ancora l'immagine della pila precedente
})

test('rilievo 3: A mostra 40, l\'utente scorre a 43 su un CD lento: «Allinea qui» rifiuta', () => {
  // currentImageIdIndex 43 (aggiornato prima della lettura), mostrata 40, prenotata 43
  assert.equal(richiestaAperta(40, 43, 43), true)
  // lettura conclusa: tutti e tre a 43, si àncora
  assert.equal(richiestaAperta(43, 43, 43), false)
  assert.equal(indiceDaAncorare(43, 43), 43)
  // rotella su un'immagine non in cache: la richiesta parte dopo 40 ms, l'indice richiesto è ancora 40 ma il prenotato 43
  assert.equal(richiestaAperta(40, 40, 43), true)
  // pila appena aperta, nessuna immagine resa
  assert.equal(richiestaAperta(null, 0, 0), true)
})

test('ROSSO: con l\'ancora sull\'indice richiesto il caso del rilievo 3 àncora 43 mentre si vede 40', () => {
  conManopola('ancoraSuIndiceRichiesto', () => {
    assert.equal(richiestaAperta(40, 43, 43), false)
    assert.equal(indiceDaAncorare(40, 43), 43)
  })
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
