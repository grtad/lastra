// I testi di `index.html`: la pagina non ne contiene, e gli elementi dicono con un
// attributo quale voce del catalogo li riempie. `applicaTesti(document)` è la prima cosa che fa
// `main.ts`, prima di ogni modulo che legga o scriva quei testi. Le chiavi degli attributi non le
// vede il `typecheck`: le controlla `npm run test:catalogo` (devono esistere nel catalogo).

import { t, tHtml, type ChiaveTesto } from '../../../shared/testi'

const testo = t as (chiave: ChiaveTesto) => string
const marcato = tHtml as (chiave: ChiaveTesto) => string

export function applicaTesti(radice: ParentNode): void {
  for (const el of radice.querySelectorAll<HTMLElement>('[data-t]')) el.textContent = testo(el.dataset.t as ChiaveTesto)
  for (const el of radice.querySelectorAll<HTMLElement>('[data-t-html]')) el.innerHTML = marcato(el.dataset.tHtml as ChiaveTesto)
  for (const el of radice.querySelectorAll<HTMLElement>('[data-t-title]')) el.title = testo(el.dataset.tTitle as ChiaveTesto)
  for (const el of radice.querySelectorAll<HTMLElement>('[data-t-aria-label]'))
    el.setAttribute('aria-label', testo(el.dataset.tAriaLabel as ChiaveTesto))
}
