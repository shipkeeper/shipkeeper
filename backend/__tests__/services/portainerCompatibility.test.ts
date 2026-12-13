import { describe, it, expect } from 'vitest'
import {
  PORTAINER_MIN_COMPATIBLE_VERSION,
  PORTAINER_SUPPORT_LINES,
  getMaintainedLines,
  isPortainerVersionCompatible,
  isPortainerVersionMaintained,
} from '../../services/portainerCompatibility'

// Date figée : le calcul de maintenance dépend du jour, les tests ne doivent pas en dépendre.
const NOW = new Date('2026-10-24T12:00:00Z')

describe('portainerCompatibility - seuils calculés localement', () => {
  it('seuil de compatibilité 2.27.0', () => {
    expect(PORTAINER_MIN_COMPATIBLE_VERSION).toBe('2.27.0')
  })

  it.each([
    ['2.26.9', false],
    ['2.27.0', true],
    ['2.45.2', true],
    ['3.0.0', true],
  ])('%s compatible : %s', (version, expected) => {
    expect(isPortainerVersionCompatible(version)).toBe(expected)
  })

  it.each([
    // Lignes listées : maintenue jusqu'au dernier jour du mois de fin de support inclus.
    ['2.45.2', true],
    ['2.39.4', true],
    ['2.44.1', false],
    ['2.33.6', false],
    // Ligne antérieure à la liste.
    ['2.27.0', false],
    // Ligne plus récente que la liste (3.0 publiée après la vérification) : maintenue.
    ['3.0.0', true],
  ])('%s maintenue au 2026-10-24 : %s', (version, expected) => {
    expect(isPortainerVersionMaintained(version, NOW)).toBe(expected)
  })

  it('fin de support au mois près : 2.39 maintenue le 30 novembre 2026, plus le 1er décembre', () => {
    expect(isPortainerVersionMaintained('2.39.4', new Date('2026-11-30T23:59:59Z'))).toBe(true)
    expect(isPortainerVersionMaintained('2.39.4', new Date('2026-12-01T00:00:00Z'))).toBe(false)
  })

  it('lignes maintenues au 2026-10-24 : 2.39 et 2.45', () => {
    expect(getMaintainedLines(NOW)).toEqual([
      { line: '2.39', endOfSupport: '2026-11' },
      { line: '2.45', endOfSupport: '2027-05' },
    ])
  })

  it('liste bien formée : lignes uniques, fin de support AAAA-MM', () => {
    const lines = PORTAINER_SUPPORT_LINES.map(l => l.line)
    expect(new Set(lines).size).toBe(lines.length)
    for (const { line, endOfSupport } of PORTAINER_SUPPORT_LINES) {
      expect(line).toMatch(/^\d+\.\d+$/)
      expect(endOfSupport).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/)
    }
  })
})
