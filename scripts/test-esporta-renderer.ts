// L'esportazione dello studio vista dal renderer: le parti pure e il controllo con un ponte finto, tutto in
// Node senza DOM né Electron.
//  - `decidiEsportazione`: una riga per condizione, ciascuna con il suo motivo;
//  - le voci chieste al main: una per file, mai due uguali, i referti accanto alle serie;
//  - `applicaEvento`: evento prima della risposta, id vecchio, `seq` ripetuto, fotografia
//    arretrata dopo l'esito terminale, risposta di `export:cancel`;
//  - i testi: avanzamento, riepilogo (copiati ricavati, pulizia, residui), rifiuti di `export:start`;
//  - `annunciaPrivato`: niente nel registro, silenzio con un avviso fisso;
//  - il controllo (`esporta-controllo.ts`): blocco dal clic, «Annulla» prenotato, nessun testo
//    d'errore del ponte, `mostra` solo per un'esportazione conclusa;
//  - l'avvertenza della prima volta (`localStorage` che solleva o manca).
//
// Uso: npm run test:esporta-renderer
import assert from 'node:assert/strict'
import type { EsitoExportStart, EventoEsportazioneId, MotivoInterruzione, RichiestaExportStart } from '../src/shared/esportazione'
import { MOTIVI_INTERRUZIONE } from '../src/shared/esportazione'
import type { DocumentInfo, InstanceInfo, SeriesInfo, StudyInfo } from '../src/renderer/src/types'
import {
  applicaEvento,
  avanzamento,
  chiaveDocumento,
  costruisciVoci,
  decidiEsportazione,
  esportazioneRiservata,
  riepilogoEsito,
  selezioneIntera,
  statoEventiIniziale,
  testoMotivo,
  testoRifiutoStart,
  titoloPulsante,
  vistaIniziale,
  vociDellaSerie,
  type FattiEsportazione,
  type VistaEsportazione
} from '../src/renderer/src/viewer/esporta-calcolo'
import { creaControlloEsportazione, type PonteEsportazione } from '../src/renderer/src/viewer/esporta-controllo'
import { annunciaPrivato, impostaAvvisoFisso, on, setStatus, togliAvvisoFisso } from '../src/renderer/src/viewer/state'
import { avvertenzaVista, CHIAVE_AVVERTENZA, segnaAvvertenzaVista, type Deposito } from '../src/renderer/src/ui/esporta-avvertenza'
import { t, tn } from '../src/shared/testi'

// ---- Materiale ----------------------------------------------------------------------------------------

function istanza(chiave: string, percorso: string, frame?: number): InstanceInfo {
  const imageId = `wadouri:dicomfs://${chiave}/${encodeURIComponent(percorso)}${frame === undefined ? '' : `?frame=${frame}`}`
  return { imageId, filePath: percorso, frameNumber: frame } as unknown as InstanceInfo
}

function serie(uid: string, istanze: InstanceInfo[], complete = true): SeriesInfo {
  return {
    seriesInstanceUID: uid,
    seriesDescription: uid,
    modality: 'CT',
    studyInstanceUID: 'S1',
    instances: istanze,
    imageIds: istanze.map((i) => i.imageId),
    complete
  } as unknown as SeriesInfo
}

function referto(chiave: string, percorso: string): DocumentInfo {
  return { chiave, filePath: percorso } as DocumentInfo
}

function studio(series: SeriesInfo[], documenti: DocumentInfo[] = []): StudyInfo {
  return { studyInstanceUID: 'S1', series, documenti, ambiguo: false } as unknown as StudyInfo
}

const FATTI_OK: FattiEsportazione = {
  scansioni: 0,
  ingressiInVolo: 0,
  ricercaDisco: false,
  chiusuraInCorso: false,
  ingressoAmmesso: true,
  serieIncomplete: false,
  esportazioneInCorso: false,
  ambiguo: false
}

function ev(id: string, seq: number, extra: Partial<EventoEsportazioneId> = {}): EventoEsportazioneId {
  return { id, seq, fase: 'in-corso', fatti: 0, totale: 10, illeggibili: 0, nonRappresentabili: 0, inAttesa: false, residui: 0, ...extra }
}

const terminale = (id: string, seq: number, esito: NonNullable<EventoEsportazioneId['esito']>, extra: Partial<EventoEsportazioneId> = {}): EventoEsportazioneId =>
  ev(id, seq, { fase: esito.tipo, fatti: 10, esito, ...extra })

const casi: Array<[string, () => void | Promise<void>]> = []
const caso = (nome: string, fn: () => void | Promise<void>): void => void casi.push([nome, fn])

// ---- decidiEsportazione --------------------------------------------------------------------------------

caso('decisione: tutto fermo, studio non ambiguo, serie complete: si può', () => {
  assert.deepEqual(decidiEsportazione(FATTI_OK), { possibile: true })
})

const CONDIZIONI: Array<[string, Partial<FattiEsportazione>, string]> = [
  ['una scansione in corso', { scansioni: 1 }, 'lettura'],
  ['un ingresso in volo', { ingressiInVolo: 1 }, 'lettura'],
  ['la ricerca del disco', { ricercaDisco: true }, 'lettura'],
  ['una serie incompleta', { serieIncomplete: true }, 'lettura'],
  ['una chiusura in corso', { chiusuraInCorso: true }, 'chiusura'],
  ['gli ingressi non ammessi (sessione non nota, «Chiudi» incompleto)', { ingressoAmmesso: false }, 'chiusura'],
  ['un\'esportazione già riservata', { esportazioneInCorso: true }, 'esportazione'],
  ['uno studio ambiguo', { ambiguo: true }, 'ambiguo']
]
for (const [nome, fatto, motivo] of CONDIZIONI) {
  caso(`decisione: ${nome} spegne con il motivo «${motivo}»`, () => {
    assert.deepEqual(decidiEsportazione({ ...FATTI_OK, ...fatto }), { possibile: false, motivo })
  })
}

caso('decisione: l\'esportazione riservata vince sul resto, poi l\'ambiguità, poi la lettura', () => {
  const tutto = { scansioni: 2, ingressiInVolo: 1, ricercaDisco: true, chiusuraInCorso: true, ingressoAmmesso: false, serieIncomplete: true, ambiguo: true }
  assert.equal((decidiEsportazione({ ...FATTI_OK, ...tutto, esportazioneInCorso: true }) as { motivo: string }).motivo, 'esportazione')
  assert.equal((decidiEsportazione({ ...FATTI_OK, ...tutto }) as { motivo: string }).motivo, 'ambiguo')
  assert.equal((decidiEsportazione({ ...FATTI_OK, ...tutto, ambiguo: false }) as { motivo: string }).motivo, 'lettura')
})

caso('tooltip del pulsante: ogni motivo ha un testo suo e il pulsante acceso dice che cosa fa', () => {
  const testi = [
    titoloPulsante({ possibile: true }),
    titoloPulsante({ possibile: false, motivo: 'esportazione' }),
    titoloPulsante({ possibile: false, motivo: 'ambiguo' }),
    titoloPulsante({ possibile: false, motivo: 'lettura' }),
    titoloPulsante({ possibile: false, motivo: 'chiusura' })
  ]
  assert.equal(new Set(testi).size, 5)
  assert.ok(testi.every((x) => x.length > 0))
  assert.equal(testi[1], t('errore.esportazioneInCorso'))
})

// ---- Le voci -----------------------------------------------------------------------------------------------

caso('voci: una per file, un multiframe con cento frame vale una voce', () => {
  const frames = Array.from({ length: 100 }, (_, i) => istanza('K1', 'US/multi.dcm', i + 1))
  assert.deepEqual(vociDellaSerie(serie('A', frames)), [{ chiave: 'K1', percorso: 'US/multi.dcm' }])
})

caso('voci: l\'ordine è quello delle istanze, senza ripetizioni', () => {
  const s = serie('A', [istanza('K1', 'a'), istanza('K1', 'b'), istanza('K1', 'a'), istanza('K1', 'c')])
  assert.deepEqual(vociDellaSerie(s).map((v) => v.percorso), ['a', 'b', 'c'])
})

caso('voci: lo stesso percorso sotto due chiavi diverse sono due file', () => {
  const s = serie('A', [istanza('K1', 'a'), istanza('K2', 'a')])
  assert.equal(vociDellaSerie(s).length, 2)
})

caso('voci: la chiave è l\'host dell\'imageId, non il percorso', () => {
  const s = serie('A', [istanza('K9', 'dir con spazi/è.dcm')])
  assert.equal(vociDellaSerie(s)[0].chiave, 'K9')
})

caso('voci: un imageId senza chiave non entra', () => {
  const s = serie('A', [{ imageId: 'altro:xxx', filePath: 'p' } as unknown as InstanceInfo, istanza('K1', 'b')])
  assert.deepEqual(vociDellaSerie(s), [{ chiave: 'K1', percorso: 'b' }])
})

caso('selezione: la scelta intera chiede tutte le serie e tutti i referti, in ordine serie poi referti', () => {
  const st = studio([serie('A', [istanza('K1', 'a1')]), serie('B', [istanza('K1', 'b1')])], [referto('K1', 'r.dcm')])
  assert.deepEqual(costruisciVoci(st, selezioneIntera(st)).map((v) => v.percorso), ['a1', 'b1', 'r.dcm'])
})

caso('selezione: una serie tolta non parte, un referto tolto non parte', () => {
  const doc = referto('K1', 'r.dcm')
  const st = studio([serie('A', [istanza('K1', 'a1')]), serie('B', [istanza('K1', 'b1')])], [doc])
  const sola = costruisciVoci(st, { serie: new Set(['B']), referti: new Set() })
  assert.deepEqual(sola.map((v) => v.percorso), ['b1'])
  const refertoSolo = costruisciVoci(st, { serie: new Set(), referti: new Set([chiaveDocumento(doc)]) })
  assert.deepEqual(refertoSolo.map((v) => v.percorso), ['r.dcm'])
  assert.deepEqual(costruisciVoci(st, { serie: new Set(), referti: new Set() }), [])
})

caso('selezione: un file in due serie, o una serie e un referto sullo stesso file, parte una volta sola', () => {
  const st = studio([serie('A', [istanza('K1', 'x')]), serie('B', [istanza('K1', 'x'), istanza('K1', 'y')])], [referto('K1', 'y')])
  const voci = costruisciVoci(st, selezioneIntera(st))
  assert.deepEqual(voci.map((v) => v.percorso), ['x', 'y'])
})

caso('selezione: i referti con lo stesso percorso e chiavi diverse restano distinti', () => {
  const a = referto('K1', 'r.dcm')
  const b = referto('K2', 'r.dcm')
  assert.notEqual(chiaveDocumento(a), chiaveDocumento(b))
})

// ---- applicaEvento ------------------------------------------------------------------------------------------

const atteso = (id: string | null, ultimoSeq = 0) => ({ ...statoEventiIniziale(), id, ultimoSeq })

caso('eventi: prima della risposta di export:start (id non noto) si scarta, anche l\'evento giusto', () => {
  const s = atteso(null)
  assert.equal(applicaEvento(s, ev('E1', 1)), s)
})

caso('eventi: con l\'id noto si applica e il seq avanza', () => {
  const s = applicaEvento(atteso('E1'), ev('E1', 3))
  assert.equal(s.ultimoSeq, 3)
  assert.equal(s.terminata, false)
})

caso('eventi: un id vecchio si scarta', () => {
  const s = atteso('E2', 1)
  assert.equal(applicaEvento(s, ev('E1', 9)), s)
})

caso('eventi: un seq ripetuto o arretrato si scarta (evento doppio, fotografia in ritardo)', () => {
  const s = atteso('E1', 5)
  assert.equal(applicaEvento(s, ev('E1', 5)), s)
  assert.equal(applicaEvento(s, ev('E1', 4)), s)
})

caso('eventi: l\'evento terminale chiude, e dopo non si applica più niente (nemmeno un seq maggiore)', () => {
  const finale = applicaEvento(atteso('E1', 2), terminale('E1', 3, { tipo: 'conclusa', nomeCartella: 'X' }))
  assert.equal(finale.terminata, true)
  assert.equal(applicaEvento(finale, ev('E1', 9)), finale)
  assert.equal(applicaEvento(finale, terminale('E1', 10, { tipo: 'interrotta', motivo: 'errore-scrittura' })), finale)
})

caso('eventi: null e undefined (id sconosciuto di export:stato o export:cancel) non cambiano niente', () => {
  const s = atteso('E1')
  assert.equal(applicaEvento(s, null), s)
  assert.equal(applicaEvento(s, undefined), s)
})

// ---- Avanzamento ---------------------------------------------------------------------------------------------

const vistaCon = (evento: EventoEsportazioneId | null, extra: Partial<VistaEsportazione> = {}): VistaEsportazione => ({
  ...vistaIniziale(),
  fase: 'attiva',
  studio: 'S1',
  evento,
  ...extra
})

caso('avanzamento: a riposo e a esportazione finita non c\'è barra', () => {
  assert.equal(avanzamento(vistaIniziale()), null)
  assert.equal(avanzamento(vistaCon(null, { fase: 'terminata' })), null)
})

caso('avanzamento: dal clic alla riserva dice «scelta della cartella», indeterminata', () => {
  const a = avanzamento({ ...vistaIniziale(), fase: 'avvio' })
  assert.deepEqual(a, { testo: t('esporta.progresso.scelta'), percento: null })
  assert.deepEqual(avanzamento(vistaCon(ev('E1', 1, { fase: 'riservata' }))), { testo: t('esporta.progresso.scelta'), percento: null })
})

caso('avanzamento: file passati su totali con la percentuale, mai il 100 %', () => {
  assert.deepEqual(avanzamento(vistaCon(ev('E1', 2, { fatti: 5, totale: 10 }))), { testo: t('progresso.esportazione', { fatti: 5, totale: 10, percento: 50 }), percento: 50 })
  assert.equal(avanzamento(vistaCon(ev('E1', 2, { fatti: 9999, totale: 10000 })))?.percento, 99)
})

caso('avanzamento: a tutti i file passati dice «controllo», indeterminata', () => {
  const a = avanzamento(vistaCon(ev('E1', 2, { fatti: 10, totale: 10 })))
  assert.deepEqual(a, { testo: t('esporta.progresso.controllo'), percento: null })
  assert.deepEqual(avanzamento(vistaCon(ev('E1', 2, { fatti: 0, totale: 0 }))), { testo: t('esporta.progresso.controllo'), percento: null })
})

caso('avanzamento: «in attesa delle letture» si aggiunge solo se il main lo dice', () => {
  const con = avanzamento(vistaCon(ev('E1', 2, { fatti: 5, totale: 10, inAttesa: true })))
  assert.ok(con?.testo.endsWith(t('esporta.progresso.inAttesa')))
  assert.ok(!avanzamento(vistaCon(ev('E1', 2, { fatti: 5, totale: 10 })))?.testo.includes(t('esporta.progresso.inAttesa')))
})

caso('avanzamento: pubblicazione e pulizia hanno il loro testo, indeterminate', () => {
  assert.deepEqual(avanzamento(vistaCon(ev('E1', 2, { fase: 'in-pubblicazione' }))), { testo: t('esporta.progresso.pubblicazione'), percento: null })
  assert.deepEqual(avanzamento(vistaCon(ev('E1', 2, { fase: 'in-pulizia' }))), { testo: t('esporta.progresso.pulizia'), percento: null })
})

caso('avanzamento: «Annulla» premuto dice annullamento, ma pubblicazione e pulizia restano quel che sono', () => {
  assert.deepEqual(avanzamento(vistaCon(ev('E1', 2, { fatti: 5 }), { annullaChiesta: true })), { testo: t('esporta.progresso.annullamento'), percento: null })
  assert.equal(avanzamento(vistaCon(ev('E1', 2, { fase: 'in-pubblicazione' }), { annullaChiesta: true }))?.testo, t('esporta.progresso.pubblicazione'))
})

caso('riservata: avvio e attiva sì, riposo e terminata no', () => {
  assert.equal(esportazioneRiservata({ ...vistaIniziale(), fase: 'avvio' }), true)
  assert.equal(esportazioneRiservata({ ...vistaIniziale(), fase: 'attiva' }), true)
  assert.equal(esportazioneRiservata(vistaIniziale()), false)
  assert.equal(esportazioneRiservata({ ...vistaIniziale(), fase: 'terminata' }), false)
})

// ---- Riepilogo ----------------------------------------------------------------------------------------------------

caso('riepilogo: senza esito non c\'è', () => {
  assert.equal(riepilogoEsito(ev('E1', 1)), null)
})

caso('riepilogo: conclusa pulita, i copiati sono tutti i file passati', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'Cartella' }, { fatti: 12, totale: 12 }))!
  assert.equal(r.tipo, 'conclusa')
  assert.equal(r.nomeCartella, 'Cartella')
  assert.deepEqual(r.righe, ['12 file copiati'])
  assert.equal(r.attenzione, false)
  assert.equal(r.barra, `${t('esporta.esito.conclusa')}: 12 file copiati`)
})

caso('riepilogo: i copiati sono fatti − illeggibili − non rappresentabili, e i saltati si dicono', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }, { fatti: 12, totale: 12, illeggibili: 2, nonRappresentabili: 1 }))!
  assert.equal(r.righe[0], '9 file copiati')
  assert.equal(r.righe.length, 3)
  assert.equal(r.attenzione, true)
})

caso('riepilogo: un solo file copiato è singolare; i copiati non scendono mai sotto zero', () => {
  assert.equal(riepilogoEsito(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }, { fatti: 1 }))!.righe[0], '1 file copiato')
  assert.equal(riepilogoEsito(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }, { fatti: 1, illeggibili: 3 }))!.righe[0], '0 file copiati')
})

caso('riepilogo: i residui nella cartella scelta si dicono e chiedono attenzione, anche a esportazione riuscita', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }, { residui: 2 }))!
  assert.equal(r.attenzione, true)
  assert.ok(r.righe.some((x) => x.includes('2 cartelle provvisorie')))
})

caso('riepilogo: annullata con pulizia riuscita, nessuna attenzione', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))!
  assert.equal(r.titolo, t('esporta.esito.annullata'))
  assert.deepEqual(r.righe, [t('esporta.riepilogo.puliziaRiuscita')])
  assert.equal(r.attenzione, false)
  assert.equal(r.puliziaNonRiuscita, false)
  assert.equal(r.barra, r.titolo)
})

caso('riepilogo: annullata con pulizia non riuscita lo dice nel pannello e nella barra, e chiede attenzione', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'annullata', pulizia: 'non-riuscita' }))!
  assert.equal(r.puliziaNonRiuscita, true)
  assert.equal(r.attenzione, true)
  assert.ok(r.righe.includes(t('esporta.riepilogo.puliziaNonRiuscita')))
  assert.ok(r.barra.endsWith(t('esporta.barra.puliziaNonRiuscita')))
})

caso('riepilogo: i residui restano in barra anche a pulizia riuscita, annullata o interrotta (E5-6)', () => {
  const a = riepilogoEsito(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }, { residui: 2 }))!
  assert.ok(a.barra.includes(tn('esporta.riepilogo.residui', 2)), 'annullata con pulizia riuscita: i residui in barra')
  assert.equal(a.attenzione, true)
  const i = riepilogoEsito(terminale('E1', 5, { tipo: 'interrotta', motivo: 'spazio-esaurito', pulizia: 'nessuna' }, { residui: 1 }))!
  assert.ok(i.barra.includes(tn('esporta.riepilogo.residui', 1)), 'interrotta senza pulizia: i residui in barra')
  const n = riepilogoEsito(terminale('E1', 5, { tipo: 'annullata', pulizia: 'non-riuscita' }, { residui: 3 }))!
  assert.ok(n.barra.includes(t('esporta.barra.puliziaNonRiuscita')) && n.barra.includes(tn('esporta.riepilogo.residui', 3)), 'pulizia non riuscita e residui: tutti e due')
})

caso('riepilogo: senza residui la barra di un annullo pulito resta il solo titolo (E5-6)', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }, { residui: 0 }))!
  assert.equal(r.barra, r.titolo)
})

caso('riepilogo: interrotta porta il motivo in parole e il codice dell\'errore, e chiede attenzione', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'interrotta', motivo: 'spazio-esaurito', codice: 'ENOSPC', pulizia: 'nessuna' }))!
  assert.ok(r.titolo.includes(t('esporta.motivo.spazioEsaurito')))
  assert.ok(r.righe.includes(t('esporta.riepilogo.codice', { codice: 'ENOSPC' })))
  assert.ok(r.righe.includes(t('esporta.riepilogo.nulla')))
  assert.equal(r.attenzione, true)
})

caso('riepilogo: il codice si mostra solo per un\'esportazione interrotta', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'annullata', codice: 'EIO', pulizia: 'riuscita' }))!
  assert.ok(!r.righe.some((x) => x.includes('EIO')))
})

caso('riepilogo: il nome della cartella sta nel solo campo suo, mai nella riga della barra né nei titoli', () => {
  const r = riepilogoEsito(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'ROSSI_Mario_TC' }))!
  assert.equal(r.nomeCartella, 'ROSSI_Mario_TC')
  assert.ok(!r.barra.includes('ROSSI'))
  assert.ok(!r.titolo.includes('ROSSI'))
  assert.ok(!r.righe.some((x) => x.includes('ROSSI')))
})

// ---- Motivi e rifiuti --------------------------------------------------------------------------------------------

caso('motivi: ognuno dei diciannove codici ha un testo suo', () => {
  const testi = MOTIVI_INTERRUZIONE.map((m) => testoMotivo(m))
  assert.equal(testi.length, 19)
  assert.equal(new Set(testi).size, 19)
  assert.ok(testi.every((x) => x.length > 0))
})

caso('motivi: un codice sconosciuto o assente vale un errore di scrittura', () => {
  assert.equal(testoMotivo('inventato' as MotivoInterruzione), t('esporta.motivo.erroreScrittura'))
  assert.equal(testoMotivo(undefined), t('esporta.motivo.erroreScrittura'))
})

caso('rifiuti: occupato dice il motivo (esportazione, chiusura, lettura)', () => {
  assert.equal(testoRifiutoStart({ esito: 'occupato', motivo: 'esportazione' }), t('errore.esportazioneInCorso'))
  assert.equal(testoRifiutoStart({ esito: 'occupato', motivo: 'chiudi' }), t('esporta.rifiuto.chiusura'))
  for (const motivo of ['ingressi', 'avvii', 'scansioni'] as const) assert.equal(testoRifiutoStart({ esito: 'occupato', motivo }), t('esporta.rifiuto.lettura'))
})

caso('rifiuti: rifiutata dice quello che serve a chi legge (studio ambiguo, troppi file, vuota, non più aperto)', () => {
  assert.equal(testoRifiutoStart({ esito: 'rifiutata', motivo: 'studio-ambiguo' }), t('esporta.rifiuto.ambiguo'))
  assert.equal(testoRifiutoStart({ esito: 'rifiutata', motivo: 'troppe' }), t('esporta.rifiuto.troppe'))
  assert.equal(testoRifiutoStart({ esito: 'rifiutata', motivo: 'vuota' }), t('esporta.rifiuto.vuota'))
  assert.equal(testoRifiutoStart({ esito: 'rifiutata', motivo: 'studio-chiuso' }), t('esporta.rifiuto.nonPiuAperto'))
  assert.equal(testoRifiutoStart({ esito: 'rifiutata', motivo: 'coppia-ripetuta' }), t('esporta.rifiuto.incoerente'))
})

caso('rifiuti: scaduto, sostituita, invalida dicono «riprova»; la risposta mancante dice «non avviata»', () => {
  for (const esito of ['scaduto', 'sostituita', 'invalida'] as const) assert.equal(testoRifiutoStart({ esito }), t('esporta.rifiuto.riprova'))
  assert.equal(testoRifiutoStart(null), t('esporta.nonAvviata'))
})

// ---- annunciaPrivato ---------------------------------------------------------------------------------------------

caso('annunciaPrivato: arriva in barra e non scrive nel registro; setStatus warn, invece, sì (controllo del banco)', () => {
  const registro: string[] = []
  ;(globalThis as { window?: unknown }).window = { api: { diagMark: (m: string) => void registro.push(m) } }
  const barra: Array<{ message: string; kind: string }> = []
  on('status', (p) => void barra.push(p as { message: string; kind: string }))
  annunciaPrivato('Cartella ROSSI_Mario', 'warn')
  assert.deepEqual(barra.at(-1), { message: 'Cartella ROSSI_Mario', kind: 'warn' })
  assert.equal(registro.length, 0, 'niente nel registro')
  setStatus('avviso qualunque', 'warn')
  assert.ok(registro.some((r) => r.includes('avviso qualunque')), 'il banco vede il registro: setStatus warn lo scrive')
  delete (globalThis as { window?: unknown }).window
})

caso('annunciaPrivato: con un avviso fisso tace, senza nemmeno la riga «avviso coperto» nel registro', () => {
  const registro: string[] = []
  ;(globalThis as { window?: unknown }).window = { api: { diagMark: (m: string) => void registro.push(m) } }
  const barra: string[] = []
  on('status', (p) => void barra.push((p as { message: string }).message))
  impostaAvvisoFisso(1, 'blocco')
  const prima = registro.length
  const barraPrima = barra.length
  annunciaPrivato('Cartella ROSSI_Mario', 'warn')
  assert.equal(barra.length, barraPrima, 'non arriva in barra')
  assert.equal(registro.length, prima, 'e non scrive niente nel registro')
  togliAvvisoFisso(1)
  delete (globalThis as { window?: unknown }).window
})

// ---- L'avvertenza della prima volta -----------------------------------------------------------------------------

const depositoFinto = (): Deposito & { dati: Map<string, string> } => {
  const dati = new Map<string, string>()
  return { dati, getItem: (k) => dati.get(k) ?? null, setItem: (k, v) => void dati.set(k, v) }
}

caso('avvertenza: la prima volta non è vista, dopo «continua» sì, con la chiave dichiarata', () => {
  const d = depositoFinto()
  assert.equal(avvertenzaVista(d), false)
  segnaAvvertenzaVista(d)
  assert.equal(avvertenzaVista(d), true)
  assert.equal(d.dati.get(CHIAVE_AVVERTENZA), '1')
  assert.equal(CHIAVE_AVVERTENZA, 'lastra-export-avvertenza')
})

caso('avvertenza: un deposito che solleva o che manca non ferma niente e fa rivedere l\'avvertenza', () => {
  const guasto: Deposito = {
    getItem: () => {
      throw new Error('bloccato')
    },
    setItem: () => {
      throw new Error('sola lettura')
    }
  }
  assert.equal(avvertenzaVista(guasto), false)
  assert.doesNotThrow(() => segnaAvvertenzaVista(guasto))
  assert.equal(avvertenzaVista(null), false)
  assert.doesNotThrow(() => segnaAvvertenzaVista(null))
})

// ---- Il controllo, con un ponte finto ------------------------------------------------------------------------------

interface Differita<T> {
  promessa: Promise<T>
  risolvi(v: T): void
  rigetta(e: unknown): void
}
function differita<T>(): Differita<T> {
  let risolvi!: (v: T) => void
  let rigetta!: (e: unknown) => void
  const promessa = new Promise<T>((a, b) => {
    risolvi = a
    rigetta = b
  })
  return { promessa, risolvi, rigetta }
}

const svuota = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
}

/** Un ponte che registra le chiamate; ogni risposta si decide dal caso (differita o immediata). */
function banco(opzioni: { start?: () => Promise<EsitoExportStart>; stato?: (id: string) => Promise<EventoEsportazioneId | null>; corrente?: () => Promise<EventoEsportazioneId | null>; cancel?: (id: string) => Promise<EventoEsportazioneId | null>; mostra?: (id: string) => Promise<boolean>; sessione?: string | null } = {}) {
  const chiamate: string[] = []
  const richieste: RichiestaExportStart[] = []
  const annunci: Array<{ messaggio: string; tipo: string }> = []
  let cambi = 0
  const ponte: PonteEsportazione = {
    exportStart: (r) => {
      chiamate.push('start')
      richieste.push(r)
      return (opzioni.start ?? (() => Promise.resolve({ esito: 'riservata', id: 'E1' } as EsitoExportStart)))()
    },
    exportStato: (id) => {
      chiamate.push(`stato:${id}`)
      return (opzioni.stato ?? (() => Promise.resolve(null)))(id)
    },
    exportCorrente: () => {
      chiamate.push('corrente')
      return (opzioni.corrente ?? (() => Promise.resolve(null)))()
    },
    exportCancel: (id) => {
      chiamate.push(`cancel:${id}`)
      return (opzioni.cancel ?? (() => Promise.resolve(null)))(id)
    },
    exportMostra: (id) => {
      chiamate.push(`mostra:${id}`)
      return (opzioni.mostra ?? (() => Promise.resolve(true)))(id)
    }
  }
  const sessione = opzioni.sessione === undefined ? 'SESS' : opzioni.sessione
  const c = creaControlloEsportazione({
    api: ponte,
    protocollo: () => ({ sessione, generazione: sessione === null ? null : 4 }),
    annuncia: (messaggio, tipo) => void annunci.push({ messaggio, tipo }),
    cambiato: () => void cambi++
  })
  return { c, chiamate, richieste, annunci, cambi: () => cambi }
}

const ST = studio([serie('A', [istanza('K1', 'a')])])
const VOCI = [{ chiave: 'K1', percorso: 'a' }]

caso('controllo: il blocco comincia al clic, prima che export:start risponda', async () => {
  const d = differita<EsitoExportStart>()
  const { c } = banco({ start: () => d.promessa })
  const p = c.avvia(ST, VOCI)
  assert.equal(c.riservata(), true, 'riservata subito, sincrona')
  assert.equal(c.vista().fase, 'avvio')
  d.risolvi({ esito: 'riservata', id: 'E1' })
  await p
  assert.equal(c.vista().fase, 'attiva')
  assert.equal(c.riservata(), true)
})

caso('controllo: la richiesta porta sessione, generazione, studio e le voci', async () => {
  const { c, richieste } = banco()
  await c.avvia(ST, VOCI)
  assert.deepEqual(richieste[0], { sessione: 'SESS', generazione: 4, studio: 'S1', voci: VOCI })
})

caso('controllo: alla riserva chiede una volta la fotografia e la applica', async () => {
  const { c, chiamate } = banco({ stato: () => Promise.resolve(ev('E1', 2, { fatti: 4 })) })
  await c.avvia(ST, VOCI)
  assert.deepEqual(chiamate, ['start', 'stato:E1'])
  assert.equal(c.vista().evento?.fatti, 4)
})

caso('controllo: un evento arrivato prima della risposta si scarta, la fotografia lo recupera', async () => {
  const d = differita<EsitoExportStart>()
  const { c } = banco({ start: () => d.promessa, stato: () => Promise.resolve(ev('E1', 3, { fatti: 7 })) })
  const p = c.avvia(ST, VOCI)
  c.ricevi(ev('E1', 2, { fatti: 5 }))
  assert.equal(c.vista().evento, null, 'scartato: l\'id non è ancora noto')
  d.risolvi({ esito: 'riservata', id: 'E1' })
  await p
  assert.equal(c.vista().evento?.fatti, 7)
})

caso('controllo: un evento di un\'altra esportazione non tocca la vista', async () => {
  const { c } = banco()
  await c.avvia(ST, VOCI)
  c.ricevi(ev('E0', 9, { fatti: 99 }))
  assert.equal(c.vista().evento, null)
})

caso('controllo: l\'esito terminale chiude, sblocca e annuncia in barra (info se pulito)', async () => {
  const { c, annunci } = banco()
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'ROSSI_Mario' }, { fatti: 3 }))
  assert.equal(c.vista().fase, 'terminata')
  assert.equal(c.riservata(), false)
  assert.equal(annunci.length, 1)
  assert.equal(annunci[0].tipo, 'info')
  assert.ok(!annunci[0].messaggio.includes('ROSSI'), 'il nome della cartella non va in barra')
})

caso('controllo: un esito che chiede attenzione (interrotta) va in barra come avviso', async () => {
  const { c, annunci } = banco()
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'interrotta', motivo: 'chiudi' }))
  assert.equal(annunci[0].tipo, 'warn')
  assert.ok(annunci[0].messaggio.includes(t('esporta.motivo.chiudi')))
})

caso('controllo: la fotografia arretrata dopo l\'esito terminale si scarta', async () => {
  const d = differita<EventoEsportazioneId | null>()
  const { c } = banco({ stato: () => d.promessa })
  const p = c.avvia(ST, VOCI)
  await svuota()
  c.ricevi(terminale('E1', 6, { tipo: 'annullata', pulizia: 'riuscita' }))
  d.risolvi(ev('E1', 3, { fatti: 2 }))
  await p
  assert.equal(c.vista().fase, 'terminata')
  assert.equal(c.vista().evento?.esito?.tipo, 'annullata')
})

caso('controllo: un solo esito terminale, un secondo si scarta e non annuncia di nuovo', async () => {
  const { c, annunci } = banco()
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))
  c.ricevi(terminale('E1', 6, { tipo: 'interrotta', motivo: 'errore-scrittura' }))
  assert.equal(annunci.length, 1)
  assert.equal(c.vista().evento?.esito?.tipo, 'annullata')
})

caso('controllo: «Annulla» invia export:cancel con l\'id e la risposta passa dal filtro', async () => {
  const { c, chiamate } = banco({ cancel: () => Promise.resolve(terminale('E1', 4, { tipo: 'annullata', pulizia: 'riuscita' })) })
  await c.avvia(ST, VOCI)
  await c.annulla()
  assert.ok(chiamate.includes('cancel:E1'))
  assert.equal(c.vista().fase, 'terminata')
  assert.equal(c.vista().evento?.esito?.tipo, 'annullata')
})

caso('controllo: la risposta di export:cancel arretrata (seq già visto) non si applica', async () => {
  const { c } = banco({ cancel: () => Promise.resolve(ev('E1', 1, { fatti: 1 })), stato: () => Promise.resolve(ev('E1', 2, { fatti: 8 })) })
  await c.avvia(ST, VOCI)
  await c.annulla()
  assert.equal(c.vista().evento?.fatti, 8)
  assert.equal(c.vista().annullaChiesta, true)
})

caso('controllo: la risposta di export:cancel senza esito (oltre i 30 s) non chiude: aspetta l\'evento', async () => {
  const { c } = banco({ cancel: () => Promise.resolve(ev('E1', 3, { fase: 'in-pulizia' })) })
  await c.avvia(ST, VOCI)
  await c.annulla()
  assert.equal(c.vista().fase, 'attiva')
  c.ricevi(terminale('E1', 4, { tipo: 'annullata', pulizia: 'riuscita' }))
  assert.equal(c.vista().fase, 'terminata')
})

// Il main risponde a «Annulla» senza esito quando il disco di destinazione non risponde (oltre i
// 30 s); la riserva resta, e a chi guarda il messaggio dice che cosa fare. Il testo è l'oracolo.
const DISCO_NON_RISPONDE = 'Il disco di destinazione non risponde; se non riprende, chiudi Lastra'

caso('controllo: export:cancel che torna senza esito dice in barra che il disco non risponde; la riserva resta, l\'esito poi arriva (V9)', async () => {
  const { c, annunci } = banco({ cancel: () => Promise.resolve(ev('E1', 3, { fase: 'in-corso' })) })
  await c.avvia(ST, VOCI)
  await c.annulla()
  assert.equal(c.vista().fase, 'attiva')
  assert.equal(c.riservata(), true, 'la riserva non si libera')
  assert.equal(c.vista().annullaChiesta, true)
  assert.deepEqual(annunci.filter((a) => a.messaggio === DISCO_NON_RISPONDE), [{ messaggio: DISCO_NON_RISPONDE, tipo: 'warn' }])
  c.ricevi(terminale('E1', 4, { tipo: 'annullata', pulizia: 'riuscita' }))
  assert.equal(c.vista().fase, 'terminata')
  assert.equal(c.riservata(), false)
  assert.equal(annunci.filter((a) => a.messaggio === DISCO_NON_RISPONDE).length, 1, 'l\'avviso non si ripete')
})

caso('controllo: nessun avviso del disco se export:cancel torna con l\'esito, torna null, o l\'esito è già arrivato dal canale (V9)', async () => {
  const conEsito = banco({ cancel: () => Promise.resolve(terminale('E1', 4, { tipo: 'annullata', pulizia: 'riuscita' })) })
  await conEsito.c.avvia(ST, VOCI)
  await conEsito.c.annulla()
  assert.ok(!conEsito.annunci.some((a) => a.messaggio === DISCO_NON_RISPONDE), 'risposta con esito')

  const nulla = banco({ cancel: () => Promise.resolve(null) })
  await nulla.c.avvia(ST, VOCI)
  await nulla.c.annulla()
  assert.ok(!nulla.annunci.some((a) => a.messaggio === DISCO_NON_RISPONDE), 'risposta null (id non più corrente)')

  const d = differita<EventoEsportazioneId | null>()
  const giaFinita = banco({ cancel: () => d.promessa })
  await giaFinita.c.avvia(ST, VOCI)
  const p = giaFinita.c.annulla()
  giaFinita.c.ricevi(terminale('E1', 4, { tipo: 'annullata', pulizia: 'riuscita' }))
  d.risolvi(ev('E1', 3, { fase: 'in-pulizia' }))
  await p
  assert.ok(!giaFinita.annunci.some((a) => a.messaggio === DISCO_NON_RISPONDE), 'l\'esito è arrivato dal canale prima della risposta')
})

caso('controllo: «Annulla» due volte invia una sola richiesta', async () => {
  const { c, chiamate } = banco()
  await c.avvia(ST, VOCI)
  await c.annulla()
  await c.annulla()
  assert.equal(chiamate.filter((x) => x.startsWith('cancel')).length, 1)
})

caso('controllo: «Annulla» durante l\'avvio si prenota e parte appena l\'id è noto', async () => {
  const d = differita<EsitoExportStart>()
  const { c, chiamate } = banco({ start: () => d.promessa })
  const p = c.avvia(ST, VOCI)
  await c.annulla()
  assert.ok(!chiamate.some((x) => x.startsWith('cancel')), 'non c\'è ancora un id')
  assert.equal(c.vista().annullaChiesta, true)
  d.risolvi({ esito: 'riservata', id: 'E1' })
  await p
  await svuota()
  assert.ok(chiamate.includes('cancel:E1'))
})

caso('controllo: «Annulla» senza esportazione, o a esito dato, non fa niente', async () => {
  const { c, chiamate } = banco()
  await c.annulla()
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))
  await c.annulla()
  assert.ok(!chiamate.some((x) => x.startsWith('cancel')))
})

caso('controllo: occupato non blocca: niente riserva, il motivo in parole, un annuncio in barra', async () => {
  const { c, annunci } = banco({ start: () => Promise.resolve({ esito: 'occupato', motivo: 'scansioni' } as EsitoExportStart) })
  await c.avvia(ST, VOCI)
  assert.equal(c.riservata(), false)
  assert.equal(c.vista().fase, 'inattiva')
  assert.equal(c.vista().rifiuto, t('esporta.rifiuto.lettura'))
  assert.equal(annunci[0].messaggio, t('esporta.rifiuto.lettura'))
})

caso('controllo: rifiutata dice il perché e si può riprovare', async () => {
  let n = 0
  const { c, chiamate } = banco({ start: () => Promise.resolve(n++ === 0 ? ({ esito: 'rifiutata', motivo: 'vuota' } as EsitoExportStart) : ({ esito: 'riservata', id: 'E2' } as EsitoExportStart)) })
  await c.avvia(ST, VOCI)
  assert.equal(c.vista().rifiuto, t('esporta.rifiuto.vuota'))
  await c.avvia(ST, VOCI)
  assert.equal(c.vista().rifiuto, null, 'la nuova richiesta toglie il rifiuto vecchio')
  assert.equal(c.vista().fase, 'attiva')
  assert.equal(chiamate.filter((x) => x === 'start').length, 2)
})

caso('controllo: un ponte che solleva dà «non avviata» e il testo dell\'errore non esce mai (I7)', async () => {
  const { c, annunci } = banco({ start: () => Promise.reject(new Error('ENOENT /Volumes/ROSSI_Mario/DICOM')) })
  await c.avvia(ST, VOCI)
  assert.equal(c.riservata(), false)
  assert.equal(c.vista().rifiuto, t('esporta.nonAvviata'))
  const visto = JSON.stringify([c.vista(), annunci])
  assert.ok(!visto.includes('ROSSI') && !visto.includes('ENOENT'))
})

caso('controllo: un ponte che solleva su stato, cancel e mostra non rompe niente né fa uscire il testo', async () => {
  const guasto = () => Promise.reject(new Error('SEGRETO paziente'))
  const { c, annunci } = banco({ stato: guasto, cancel: guasto, mostra: guasto })
  await c.avvia(ST, VOCI)
  await c.annulla()
  c.ricevi(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }))
  await c.mostra()
  assert.ok(!JSON.stringify(annunci).includes('SEGRETO'))
  assert.ok(annunci.some((a) => a.messaggio === t('esporta.mostraNonRiuscito')))
})

caso('controllo: senza sessione nota non parte niente e non c\'è blocco', async () => {
  const { c, chiamate } = banco({ sessione: null })
  await c.avvia(ST, VOCI)
  assert.deepEqual(chiamate, [])
  assert.equal(c.riservata(), false)
  assert.equal(c.vista().rifiuto, t('esporta.nonAvviata'))
})

caso('controllo: un secondo avvia con l\'esportazione riservata non parte', async () => {
  const { c, chiamate } = banco()
  await c.avvia(ST, VOCI)
  await c.avvia(ST, VOCI)
  assert.equal(chiamate.filter((x) => x === 'start').length, 1)
})

caso('controllo: dopo un esito se ne può avviare un\'altra, con l\'id nuovo e gli eventi da capo', async () => {
  let n = 0
  const { c } = banco({ start: () => Promise.resolve({ esito: 'riservata', id: `E${++n}` } as EsitoExportStart) })
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 9, { tipo: 'annullata', pulizia: 'riuscita' }))
  await c.avvia(ST, VOCI)
  assert.equal(c.vista().fase, 'attiva')
  c.ricevi(ev('E2', 1, { fatti: 2 }))
  assert.equal(c.vista().evento?.fatti, 2, 'seq 1 della nuova esportazione, anche se la vecchia era arrivata a 9')
  c.ricevi(ev('E1', 10, { fatti: 99 }))
  assert.equal(c.vista().evento?.fatti, 2, 'e un evento della vecchia si scarta')
})

caso('controllo: «Mostra nella cartella» solo per un\'esportazione conclusa, con l\'id suo', async () => {
  const { c, chiamate, annunci } = banco()
  await c.avvia(ST, VOCI)
  await c.mostra()
  assert.ok(!chiamate.some((x) => x.startsWith('mostra')), 'in corso: niente')
  c.ricevi(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }))
  await c.mostra()
  assert.ok(chiamate.includes('mostra:E1'))
  assert.equal(annunci.some((a) => a.messaggio === t('esporta.mostraNonRiuscito')), false)
})

caso('controllo: «Mostra nella cartella» non si chiama per un\'esportazione annullata; se il main dice no, lo dice la barra', async () => {
  const { c, chiamate, annunci } = banco({ mostra: () => Promise.resolve(false) })
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))
  await c.mostra()
  assert.ok(!chiamate.some((x) => x.startsWith('mostra')))
  const b = banco({ mostra: () => Promise.resolve(false) })
  await b.c.avvia(ST, VOCI)
  b.c.ricevi(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }))
  await b.c.mostra()
  assert.ok(b.annunci.some((a) => a.messaggio === t('esporta.mostraNonRiuscito')))
  void annunci
})

caso('controllo: riallinea chiede di nuovo la fotografia solo a esportazione attiva (dopo «Chiudi»)', async () => {
  const { c, chiamate } = banco({ stato: () => Promise.resolve(ev('E1', 2)) })
  await c.riallinea()
  assert.deepEqual(chiamate, [])
  await c.avvia(ST, VOCI)
  await c.riallinea()
  assert.equal(chiamate.filter((x) => x === 'stato:E1').length, 2)
})

caso('controllo: «Chiudi» non azzera l\'esportazione: resta riservata finché non arriva l\'esito', async () => {
  const { c } = banco({ stato: () => Promise.resolve(ev('E1', 2)) })
  await c.avvia(ST, VOCI)
  await c.riallinea()
  c.chiudiRiepilogo()
  assert.equal(c.riservata(), true)
  assert.equal(c.vista().fase, 'attiva')
  c.ricevi(terminale('E1', 3, { tipo: 'interrotta', motivo: 'chiudi', pulizia: 'riuscita' }))
  assert.equal(c.riservata(), false)
})

caso('controllo: chiudiRiepilogo riporta la vista a riposo solo a esportazione finita', async () => {
  const { c } = banco()
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }))
  c.chiudiRiepilogo()
  assert.deepEqual(c.vista(), vistaIniziale())
})

caso('adotta: senza niente in corso la pagina nuova resta a riposo e non annuncia niente (E5-5)', async () => {
  const { c, chiamate, annunci } = banco()
  await c.adotta()
  assert.deepEqual(chiamate, ['corrente'])
  assert.equal(c.riservata(), false)
  assert.equal(c.vista().fase, 'inattiva')
  assert.deepEqual(annunci, [])
})

caso('adotta: un\'esportazione riservata dal main spegne gli ingressi, ne fa vedere l\'avanzamento e ne segue l\'esito (E5-5)', async () => {
  const { c, chiamate, annunci } = banco({ corrente: () => Promise.resolve(ev('E7', 3, { fatti: 4 })), stato: () => Promise.resolve(ev('E7', 4, { fatti: 5 })) })
  await c.adotta()
  assert.equal(c.riservata(), true, 'gli ingressi restano spenti')
  assert.equal(c.vista().fase, 'attiva')
  assert.equal(c.vista().evento?.id, 'E7')
  assert.equal(c.vista().evento?.fatti, 5, 'la fotografia ha recuperato ciò che era passato')
  assert.deepEqual(chiamate, ['corrente', 'stato:E7'])
  c.ricevi(ev('E3', 9, { fatti: 99 }))
  assert.equal(c.vista().evento?.fatti, 5, 'un\'altra esportazione non tocca la vista')
  c.ricevi(terminale('E7', 8, { tipo: 'conclusa', nomeCartella: 'C' }, { fatti: 6 }))
  assert.equal(c.vista().fase, 'terminata')
  assert.equal(c.riservata(), false)
  assert.ok(annunci.length === 1 && annunci[0].messaggio.startsWith(t('esporta.esito.conclusa')))
})

caso('adotta: l\'esito arrivato mentre la pagina non c\'era si dice in barra con l\'avviso della pulizia e dei residui (E5-5)', async () => {
  const fin = terminale('E7', 6, { tipo: 'interrotta', motivo: 'sessione-persa', pulizia: 'non-riuscita' }, { residui: 1 })
  const { c, annunci, chiamate } = banco({ corrente: () => Promise.resolve(fin) })
  await c.adotta()
  assert.deepEqual(chiamate, ['corrente'], 'un esito terminale non chiede altro')
  assert.equal(annunci.length, 1)
  assert.equal(annunci[0].tipo, 'warn')
  assert.ok(annunci[0].messaggio.includes(t('esporta.barra.puliziaNonRiuscita')), 'l\'avviso della cartella provvisoria')
  assert.ok(annunci[0].messaggio.includes(tn('esporta.riepilogo.residui', 1)), 'e dei residui')
  assert.equal(c.riservata(), false)
  assert.deepEqual(c.vista(), vistaIniziale(), 'nessuna card ospita il pannello: la vista torna a riposo')
})

caso('adotta: se nel frattempo la pagina ha avviato la sua esportazione, non la tocca; un ponte che solleva non ferma niente (E5-5)', async () => {
  const d = differita<EventoEsportazioneId | null>()
  const { c } = banco({ corrente: () => d.promessa })
  const p = c.adotta()
  await c.avvia(ST, VOCI)
  d.risolvi(ev('E9', 2))
  await p
  assert.equal(c.vista().evento === null || c.vista().evento?.id !== 'E9', true, 'l\'esportazione adottata non sostituisce quella avviata')
  const guasto = banco({ corrente: () => Promise.reject(new Error('ponte')) })
  await guasto.c.adotta()
  assert.equal(guasto.c.vista().fase, 'inattiva')
})

caso('controllo: un ridisegno o una barra che sollevano non fermano il controllo', async () => {
  const c = creaControlloEsportazione({
    api: { exportStart: () => Promise.resolve({ esito: 'riservata', id: 'E1' } as EsitoExportStart), exportStato: () => Promise.resolve(null), exportCorrente: () => Promise.resolve(null), exportCancel: () => Promise.resolve(null), exportMostra: () => Promise.resolve(true) },
    protocollo: () => ({ sessione: 'S', generazione: 1 }),
    annuncia: () => {
      throw new Error('barra')
    },
    cambiato: () => {
      throw new Error('ridisegno')
    }
  })
  await c.avvia(ST, VOCI)
  c.ricevi(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))
  assert.equal(c.vista().fase, 'terminata')
})

caso('chiusura: l\'esito arrivato durante «Chiudi» si ridice in barra alla fine, dopo il messaggio della chiusura', async () => {
  const { c, annunci } = banco()
  await c.avvia(ST, VOCI)
  c.inizioChiusura()
  c.ricevi(terminale('E1', 5, { tipo: 'conclusa', nomeCartella: 'C' }, { fatti: 4 }))
  annunci.push({ messaggio: t('stato.studioChiuso'), tipo: 'info' }) // ciò che scrive `eseguiChiudi` in coda
  c.fineChiusura()
  assert.equal(annunci.length, 3)
  assert.equal(annunci[2].messaggio, annunci[0].messaggio, 'l\'ultimo annuncio è l\'esito, non «Studio chiuso»')
})

caso('chiusura: un esito arrivato prima della chiusura, o dopo la sua fine, non si ripete', async () => {
  const prima = banco()
  await prima.c.avvia(ST, VOCI)
  prima.c.ricevi(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))
  prima.c.inizioChiusura()
  prima.c.fineChiusura()
  assert.equal(prima.annunci.length, 1)
  const dopo = banco()
  await dopo.c.avvia(ST, VOCI)
  dopo.c.inizioChiusura()
  dopo.c.fineChiusura()
  dopo.c.ricevi(terminale('E1', 5, { tipo: 'annullata', pulizia: 'riuscita' }))
  assert.equal(dopo.annunci.length, 1)
})

caso('chiusura: due chiusure annidate (la crocetta dell\'ultimo studio passa da «Chiudi») ridicono l\'esito una volta, alla fine di entrambe', async () => {
  const { c, annunci } = banco()
  await c.avvia(ST, VOCI)
  c.inizioChiusura()
  c.inizioChiusura()
  c.ricevi(terminale('E1', 5, { tipo: 'interrotta', motivo: 'chiudi', pulizia: 'riuscita' }))
  c.fineChiusura()
  assert.equal(annunci.length, 1, 'ancora dentro la chiusura esterna')
  c.fineChiusura()
  assert.equal(annunci.length, 2)
  assert.equal(annunci[1].tipo, 'warn')
  c.fineChiusura()
  assert.equal(annunci.length, 2, 'una fine di troppo non ripete niente')
})

// ---- Esecuzione ----------------------------------------------------------------------------------------------------

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (e) {
    falliti++
    console.log(`FAIL ${nome}\n     ${(e as Error).message.split('\n')[0]}`)
  }
}
console.log(falliti === 0 ? `\n${casi.length} casi passati` : `\n${falliti}/${casi.length} casi falliti`)
process.exit(falliti === 0 ? 0 : 1)
