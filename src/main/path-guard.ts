import nodePath from 'node:path'

type PathApi = Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'resolve' | 'sep'>

/**
 * Contenimento di un percorso dentro una radice autorizzata. Le radici di volume (`D:\` su
 * Windows, `/` su Unix) finiscono già con il separatore: il confronto originale
 * `resolved.startsWith(root + path.sep)` costruiva `D:\\`, che non è prefisso di nessun file
 * del disco. "Apri CD" autorizza proprio la radice dell'unità, quindi ogni richiesta
 * `dicomfs://` finiva in 403 e nessuna immagine si apriva; "Apri" funzionava solo perché
 * l'utente sceglie una sottocartella (`D:\DICOM`), che il separatore in coda non ce l'ha.
 * `path.relative` decide il contenimento senza manipolare stringhe.
 *
 * `path` è iniettabile solo per i test: permette di verificare la semantica Windows da macOS,
 * che è l'unico modo di tenere sotto controllo un bug che si manifesta solo sul target reale.
 */
export function isInside(root: string, target: string, path: PathApi = nodePath): boolean {
  const rel = path.relative(root, target)
  if (rel === '') return true
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

/** True se il file ricade in almeno una delle radici aperte dall'utente. */
export function isAllowedIn(roots: Iterable<string>, filePath: string, path: PathApi = nodePath): boolean {
  const resolved = path.resolve(filePath)
  for (const root of roots) {
    if (isInside(root, resolved, path)) return true
  }
  return false
}
