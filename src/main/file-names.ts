/**
 * Filtro per nome, usato sia dalla sonda di rilevamento del disco sia dallo scanner.
 *
 * I CD di reparto portano quasi sempre un viewer di corredo: eseguibili, librerie, pagine
 * HTML, font, icone. Aprirli uno per uno per scoprire che non sono DICOM costa una ricerca
 * della testina ciascuno sul lettore ottico, ed è la ragione per cui "Apri CD" — che parte
 * dalla radice del disco — è più lento di "Apri" sulla sola cartella delle immagini.
 *
 * La lista contiene solo formati che non possono contenere un dataset DICOM: scartarli per
 * nome non può far sparire un'immagine. Le estensioni ambigue (jpg, png, tif, bmp, dat, bin,
 * db) restano deliberatamente fuori: costano poche aperture in più e non vale il rischio.
 */
const NEVER_DICOM_EXTENSIONS = new Set([
  // eseguibili e librerie
  'exe', 'dll', 'com', 'bat', 'cmd', 'msi', 'cab', 'sys', 'drv', 'ocx', 'cpl', 'scr',
  'so', 'dylib', 'node', 'pdb', 'jar', 'class', 'jnlp',
  // testo, web, documenti
  'txt', 'log', 'ini', 'inf', 'manifest', 'htm', 'html', 'css', 'js', 'json', 'xml', 'xsl',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'chm', 'hlp', 'lnk', 'url',
  // archivi
  'zip', 'rar', '7z', 'gz', 'tar', 'bz2', 'iso',
  // font, icone, audio e video
  'ttf', 'otf', 'fon', 'ico', 'mp3', 'mp4', 'avi', 'wmv', 'mov', 'mpg', 'mpeg', 'wav'
])

// Sui CD i file DICOM di norma non hanno estensione (IM000001, 1.2.840...); quando ce l'hanno
// è una di queste. Servono a decidere che cosa sondare per primo, non a escludere il resto.
const DICOM_EXTENSIONS = new Set(['dcm', 'dic', 'dicom', 'ima', 'img', 'dcm30'])

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** Contenitori generici: non dicono se il file è un DICOM, ma sono estensioni vere. */
const ALTRE_NOTE = new Set(['dat', 'bin', 'raw', 'tmp', 'db', 'bak'])

/** Per il registro: solo le estensioni che Lastra conosce. Ogni altra cosa dopo un punto può essere un pezzo di nome. */
export function estensionePerRegistro(name: string): string {
  const ext = extensionOf(name)
  const nota = [NEVER_DICOM_EXTENSIONS, DICOM_EXTENSIONS, NOT_DICOM_ON_MEDIA_EXTENSIONS, ALTRE_NOTE].some((s) => s.has(ext))
  return ext === '' || nota ? ext : 'altro'
}

/** True se il nome basta a escludere che il file sia un DICOM: nessuna lettura necessaria. */
export function isNeverDicom(name: string): boolean {
  return NEVER_DICOM_EXTENSIONS.has(extensionOf(name))
}

// I file nominati con l'UID dell'istanza (1.2.840.113619.2.55.3.2831183778) sono fatti di sole
// cifre e punti: quello dopo l'ultimo punto non è un'estensione. Senza questo riconoscimento
// `extensionOf` restituiva "2831183778" e la sonda del disco metteva **in fondo** proprio i
// file che il commento qui sopra dà per tipici, lasciando consumare i pochi tentativi
// "senza header" ai README e agli AUTORUN del viewer di corredo. Su un CD non conforme con
// cartella dal nome non standard era la differenza fra trovare il disco e dire "nessun disco".
const UID_NAME = /^\d+(\.\d+)*$/

/** True per i nomi con l'aspetto di un file DICOM: UID, senza estensione, o estensione nota. */
export function looksLikeDicomName(name: string): boolean {
  if (UID_NAME.test(name)) return true
  const ext = extensionOf(name)
  return ext === '' || DICOM_EXTENSIONS.has(ext)
}

// Estensioni che nessun DICOM di un supporto può portare, ma che la scansione completa continua
// ad aprire per prudenza (vedi il commento di NEVER_DICOM_EXTENSIONS): immagini di formato
// comune, pagine e risorse web, testo e configurazione. Valgono **solo** per la verifica del
// DICOMDIR, dove c'è un indice che dice dove stanno le immagini e il file in esame non vi
// compare: lì aprire le 1169 miniature JPEG di `IHE_PDI` di un disco reale costava un
// minuto. Restano fuori, e quindi "possibili DICOM", le estensioni che un masterizzatore può
// davvero dare a un DICOM o a un contenitore generico: dat, bin, raw, tmp, img, db, e i nomi
// senza estensione.
const NOT_DICOM_ON_MEDIA_EXTENSIONS = new Set([
  // immagini e grafica
  'jpg', 'jpeg', 'jpe', 'jfif', 'png', 'gif', 'bmp', 'tif', 'tiff', 'webp', 'svg', 'svgz',
  'psd', 'emf', 'wmf', 'cur', 'ani', 'icns',
  // web
  'xhtml', 'shtml', 'php', 'asp', 'aspx', 'jsp', 'mjs', 'map', 'woff', 'woff2', 'eot', 'swf',
  'xap', 'wasm',
  // testo, configurazione, script
  'cfg', 'conf', 'config', 'properties', 'md', 'csv', 'tsv', 'yml', 'yaml', 'toml', 'reg',
  'nfo', 'dtd', 'xsd', 'xslt', 'policy', 'sh', 'ps1', 'vbs', 'wsf', 'py'
])

/**
 * True se, su un supporto con DICOMDIR, il nome basta a dire che il file **non** è un DICOM:
 * le estensioni di `isNeverDicom` più quelle qui sopra. Da non usare nella scansione completa.
 */
export function isNotDicomOnMedia(name: string): boolean {
  const ext = extensionOf(name)
  return NEVER_DICOM_EXTENSIONS.has(ext) || NOT_DICOM_ON_MEDIA_EXTENSIONS.has(ext)
}
