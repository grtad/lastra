// I percorsi relativi nel registro diagnostico. Aprendo la cartella madre di una cartella intitolata
// al paziente (`C:\Esami\ROSSI_MARIO\…`) il percorso relativo alla radice aperta porta il cognome.
// Regola **strutturale**: si mascherano i soli componenti fra la radice aperta e la cartella del disco, cioè
// le cartelle che l'utente o il PC hanno intitolato al paziente; dentro il disco i nomi li sceglie il
// masterizzatore e restano in chiaro. Segnaposto unico.
//
// La cartella del disco si conta in componenti dalla radice (`ProfonditaDisco`): 0 dappertutto se il
// DICOMDIR sta nella radice (è sempre lì che lo si cerca), altrimenti **per ramo**: ogni
// cartella di primo livello ha la profondità della sua cartella più alta che contiene immagini.
// Con una sola profondità per tutta la radice bastava un DICOM sciolto accanto a
// `ROSSI_MARIO/` per portarla a 0 e lasciare in chiaro la cartella del paziente. `undefined` finché
// non è nota, e allora si maschera tutto; lo stesso per un ramo che la mappa non conosce: chiuso per
// difetto. Puro, senza Node: lo usano main e renderer.

export const SEGNAPOSTO = '[percorso]' // fuori catalogo: per il registro

/** Gli identificativi delle immagini portano il percorso del file, codificato: in un messaggio d'errore non ci vanno. */
export const senzaIndirizzi = (testo: string): string => testo.replace(/(?:\b\w+:)?\bdicomfs:\S+/gi, SEGNAPOSTO)

/**
 * Un percorso assoluto **intero**, noto a chi scrive la riga: ne resta la sola unità (`D:\\`, `C:\\[percorso]`).
 * Non cerca dove finisce, quindi un nome con parentesi o apostrofi non ne esce.
 */
export function radicePerRegistro(percorso: string): string {
  const m = /^([A-Za-z]):[\\/]*/.exec(percorso)
  if (m) return m[0].length === percorso.length ? `${m[1]}:\\` : `${m[1]}:\\${SEGNAPOSTO}`
  return percorso === '/' ? '/' : SEGNAPOSTO
}

export const SEGNAPOSTO_CARTELLA = '[cartella]' // fuori catalogo: per il registro

/**
 * Un numero se vale per tutta la radice, altrimenti ramo (cartella di primo livello) → profondità.
 * Il ramo `''` sono i file sciolti nella radice: c'è solo se fra loro ci sono immagini.
 * Una `Map` e non un oggetto: una cartella può chiamarsi `constructor`. Attraversa l'IPC com'è.
 */
export type ProfonditaDisco = number | ReadonlyMap<string, number>

/** Il ramo di `rel`: la cartella di primo livello, o `''` per un file sciolto nella radice. */
function ramoDi(parti: readonly string[]): string {
  return parti.length > 1 ? parti[0] : ''
}

/**
 * `rel` (relativo alla radice aperta, con `/` o `\`) con i componenti fino alla cartella del disco al
 * posto del segnaposto. Un file sopra la cartella del disco ha tutti i componenti mascherati, nome compreso.
 * Riceve solo percorsi: le etichette come `(fuori radice)` le restituisce il chiamante prima di
 * chiamarla. Nelle versioni precedenti un `rel` che cominciava con `(` passava intero, e
 * con lui una cartella intitolata `(ROSSI MARIO)`.
 */
export function percorsoMascherato(rel: string, profonditaDisco: ProfonditaDisco | undefined): string {
  const parti = rel.split(/[\\/]/)
  const profondita = typeof profonditaDisco === 'object' ? profonditaDisco.get(ramoDi(parti)) : profonditaDisco
  const quanti = profondita ?? Number.POSITIVE_INFINITY
  if (quanti <= 0) return rel
  const sep = rel.includes('\\') ? '\\' : '/'
  return parti.map((parte, i) => (i < quanti ? SEGNAPOSTO_CARTELLA : parte)).join(sep)
}

/** Tiene in `rami` la cartella più alta con immagini del ramo di `rel`, un file relativo alla radice. */
export function annotaProfondita(rami: Map<string, number>, rel: string): void {
  const parti = rel.split(/[\\/]/)
  const ramo = ramoDi(parti)
  rami.set(ramo, Math.min(rami.get(ramo) ?? Number.POSITIVE_INFINITY, parti.length - 1))
}
