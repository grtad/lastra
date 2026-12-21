// Un nodo con classe e testo in una riga: i moduli dell'interfaccia lo usano al posto di
// `createElement` seguito da `className` e `textContent`. Foglia, senza importazioni: la possono
// prendere tutti senza cicli.

export function elemento<K extends keyof HTMLElementTagNameMap>(tag: K, classe?: string, testo?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  if (classe) el.className = classe
  if (testo !== undefined) el.textContent = testo
  return el
}
