/**
 * Card 2b4c8fe5 -- escapeHtml() quote-gap hardening (surfaced by the newly-adopted
 * hunt-xss skill in a source-level diff audit, card 5c885ead live-test).
 *
 * ROOT CAUSE: web/app.js `escapeHtml` used the textContent->innerHTML trick, which
 * escapes `< > &` but NOT `"` / `'`. That is safe ONLY in HTML *text* context. It is
 * used in ~160 call sites, dozens of which are *double-quoted attribute* contexts
 * (value=, title=, alt=, data-*=). In an attribute, quote-escaping is exactly what
 * prevents breakout; escaping `<>` alone does nothing there -- a value like
 * `x" onmouseover="alert(1)` carries no `<>`, survives the old escapeHtml intact, and
 * breaks out of the attribute into an event handler => attribute-injection XSS on the
 * admin dashboard.
 *
 * FIX: escapeHtml now escapes all five HTML metacharacters (& < > " '), matching the
 * already-correct sibling escapeHtmlUpdates, which is consolidated to delegate to it
 * (single source of truth). Escaping quotes is harmless in text context, so one
 * hardened escaper closes the whole class.
 *
 * These tests extract the real function source from web/app.js and execute it under
 * node (no jsdom). This is deliberate: the old DOM-based implementation references
 * `document`, so it cannot run here at all -- any regression back to the text-only
 * escaper fails the gate instead of silently shipping.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '..', '..', 'web', 'app.js'), 'utf-8')

// Brace-balanced extractor: slices `function <name>(...) { ... }` from source.
// Safe here because neither escaper contains braces inside string literals.
function extractFunction(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`function ${name} not found in web/app.js`)
  const braceStart = src.indexOf('{', start)
  let depth = 0
  let i = braceStart
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) { i++; break }
    }
  }
  return src.slice(start, i)
}

const factory = new Function(
  `${extractFunction(APP, 'escapeHtml')}\n${extractFunction(APP, 'escapeHtmlUpdates')}\n` +
    'return { escapeHtml, escapeHtmlUpdates }',
)
const { escapeHtml, escapeHtmlUpdates } = factory() as {
  escapeHtml: (s: unknown) => string
  escapeHtmlUpdates: (s: unknown) => string
}

describe('escapeHtml quote-gap hardening (card 2b4c8fe5)', () => {
  it('encodes all five HTML metacharacters', () => {
    expect(escapeHtml('a"b\'c<d>e&f')).toBe('a&quot;b&#39;c&lt;d&gt;e&amp;f')
  })

  it('encodes the double quote (the attribute-breakout character)', () => {
    expect(escapeHtml('"')).toBe('&quot;')
  })

  it('encodes the single quote', () => {
    expect(escapeHtml("'")).toBe('&#39;')
  })

  it('still encodes the text-context metacharacters', () => {
    expect(escapeHtml('<')).toBe('&lt;')
    expect(escapeHtml('>')).toBe('&gt;')
    expect(escapeHtml('&')).toBe('&amp;')
  })

  it('leaves safe text untouched', () => {
    expect(escapeHtml('hello world 123')).toBe('hello world 123')
  })

  it('is null/undefined-safe (does not render the literal "undefined")', () => {
    expect(escapeHtml(null)).toBe('')
    expect(escapeHtml(undefined)).toBe('')
  })

  it('neutralizes an attribute-context breakout payload at a real sink shape', () => {
    // Mirrors e.g. app.js title="..."/value="..." interpolation:
    //   `<span title="${escapeHtml(value)}">`
    const payload = 'x" onmouseover="alert(91234)'
    const rendered = `<span title="${escapeHtml(payload)}">`
    // The breakout must be gone: no raw closing quote, no live event handler.
    expect(rendered).not.toContain('" onmouseover="')
    expect(rendered).toContain('&quot; onmouseover=&quot;')
    // Exactly the two attribute-delimiter quotes remain raw.
    expect((rendered.match(/"/g) || []).length).toBe(2)
  })
})

describe('escaper consolidation (card 2b4c8fe5)', () => {
  it('escapeHtmlUpdates is equivalent to escapeHtml (single source of truth)', () => {
    for (const s of ['a"b\'c<d>e&f', '', 'plain', '<script>', '"><img src=x>']) {
      expect(escapeHtmlUpdates(s)).toBe(escapeHtml(s))
    }
  })
})
