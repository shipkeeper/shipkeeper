/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const FRONTEND_ROOT = path.resolve(__dirname, '../../frontend')

function parseSvg(source: string): Document {
  return new DOMParser().parseFromString(source, 'image/svg+xml')
}

describe('frontend/index.html : balises des icônes', () => {
  const html = new DOMParser().parseFromString(readFileSync(path.join(FRONTEND_ROOT, 'index.html'), 'utf8'), 'text/html')

  it('déclare le PNG de secours avant le SVG, pour que le SVG reste prioritaire', () => {
    const icons = Array.from(html.querySelectorAll('link[rel="icon"]')).map(link => ({
      href: link.getAttribute('href'),
      type: link.getAttribute('type'),
      sizes: link.getAttribute('sizes'),
    }))

    expect(icons).toEqual([
      { href: '/favicon-32x32.png', type: 'image/png', sizes: '32x32' },
      { href: '/anchor.svg', type: 'image/svg+xml', sizes: 'any' },
    ])
  })

  it('déclare apple-touch-icon en 180x180', () => {
    const icon = html.querySelector('link[rel="apple-touch-icon"]')

    expect(icon?.getAttribute('href')).toBe('/apple-touch-icon.png')
    expect(icon?.getAttribute('sizes')).toBe('180x180')
  })
})

describe('frontend/public/anchor.svg', () => {
  const source = readFileSync(path.join(FRONTEND_ROOT, 'public/anchor.svg'), 'utf8')

  // Un navigateur rejette un SVG mal formé sans rien signaler, même servi en 200 image/svg+xml.
  it('est du XML bien formé', () => {
    const doc = parseSvg(source)

    expect(doc.querySelector('parsererror')?.textContent ?? null).toBeNull()
    expect(doc.documentElement.localName).toBe('svg')
    expect(doc.documentElement.namespaceURI).toBe('http://www.w3.org/2000/svg')
  })

  it('le contrôle détecte bien les deux tirets dans un commentaire et une déclaration tardive', () => {
    expect(parseSvg('<!-- a -- b --><svg xmlns="http://www.w3.org/2000/svg" />').querySelector('parsererror')).not.toBeNull()
    expect(parseSvg('<!-- a --><?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" />').querySelector('parsererror')).not.toBeNull()
  })
})
