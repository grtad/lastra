// Contesto dell'autorun: le cartelle di DVIEW_AUTORUN, lette una
// volta in `runAutorun` e passate agli scenari. Governano i rami facoltativi distribuiti nella
// sequenza (`dir2` per multi-studio, revoca mirata, "Apri CD" con studi e apertura da percorso;
// `dirBig` per il passo progressivo).
//
// Gli altri snapshot dell'autorun (`primaSerie`, `volumetric`/`geoPrima`, `voiPrima`,
// `syncPrima`, `sampleUrl`, `urlA`/`urlB`) sono ciascuno catturato e consumato dentro un solo
// scenario contiguo e restano variabili locali di quello scenario: `primaSerie` in
// `scenarioApertura`, `geoPrima` in `scenarioMprIngresso`, `syncPrima` in `scenarioMprUscita`,
// `voiPrima` in `scenarioMipEFinestra`, `sampleUrl` in `scenarioCloseAll`, `urlA`/`urlB` in
// `scenarioRevocaMirata`. Nessuno attraversa un confine di scenario. Solo tipi: nessun effetto
// all'importazione.

export interface Contesto {
  /** Prima cartella: `testdata/`, con DICOMDIR. */
  readonly dir: string
  /** Seconda cartella (facoltativa): `testdata2/`, senza DICOMDIR, con la serie grezza. */
  readonly dir2?: string
  /** Terza cartella (facoltativa): lo studio grande di `npm run make-bigdata`. */
  readonly dirBig?: string
}
