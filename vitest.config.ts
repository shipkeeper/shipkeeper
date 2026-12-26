import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    // Workers partagés par les deux projets (backend et frontend) : la moitié des cœurs logiques. Par défaut, Vitest en
    // prend tous sauf un (11 sur 12) ; les hachages scrypt des tests d'authentification, en parallèle avec les workers
    // jsdom, faisaient monter la charge au-delà de 50 et dépasser les délais. Mesuré : 6 workers, plus rapide et sans échec.
    maxWorkers: '50%',
    // Vitest 4 ne lit plus vitest.workspace.ts : les deux suites sont déclarées ici.
    projects: [
      {
        extends: true,
        test: {
          name: 'backend',
          globals: true,
          environment: 'node',
          include: ['backend/__tests__/**/*.test.ts', 'shared/**/*.test.ts'],
        },
      },
      'frontend/vitest.config.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['backend/services/**', 'backend/config/**', 'backend/db/**', 'backend/lib/**', 'shared/**'],
      // Les migrations .sql sont incluses par backend/db/** : le module de couverture tentait de les analyser
      // comme du JavaScript (une PARSE_ERROR par fichier, puis exclusion).
      exclude: ['backend/db/schema.ts', '**/*.sql'],
      thresholds: {
        branches: 80,
        functions: 80,
        lines: 80,
        statements: 80,
      },
    },
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, './shared'),
    },
  },
})
