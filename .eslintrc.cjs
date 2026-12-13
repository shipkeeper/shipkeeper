/** @type {import('@typescript-eslint/utils').TSESLint.Linter.Config} */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:@typescript-eslint/recommended-type-checked',
  ],
  parserOptions: {
    project: ['./tsconfig.json', './tsconfig.test.json', './frontend/tsconfig.json', './tsconfig.node.json'],
    tsconfigRootDir: __dirname,
  },
  rules: {
    'no-console': 'error',
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    '@typescript-eslint/explicit-function-return-type': 'off',
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-misused-promises': 'error',
  },
  ignorePatterns: ['dist/**', 'node_modules/**', '*.js', '*.cjs'],
  overrides: [
    {
      files: ['frontend/src/**/*.{ts,tsx}'],
      rules: {
        'no-restricted-syntax': [
          'error',
          {
            selector: "MemberExpression[object.name='crypto'][property.name='randomUUID']",
            message: 'crypto.randomUUID est restreint au contexte sécurisé (HTTPS/localhost). Utiliser safeRandomUUID (frontend/src/lib/uuid.ts). Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.type='MemberExpression'][object.object.name=/^(window|globalThis|self)$/][object.property.name='crypto'][property.name='randomUUID']",
            message: 'crypto.randomUUID (via window/globalThis/self) est restreint au contexte sécurisé (HTTPS/localhost). Utiliser safeRandomUUID (frontend/src/lib/uuid.ts). Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.name='crypto'][property.name='subtle']",
            message: 'crypto.subtle est restreint au contexte sécurisé (HTTPS/localhost) et n\'a pas de wrapper : vérifier le repli HTTP avant usage. Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.type='MemberExpression'][object.object.name=/^(window|globalThis|self)$/][object.property.name='crypto'][property.name='subtle']",
            message: 'crypto.subtle (via window/globalThis/self) est restreint au contexte sécurisé (HTTPS/localhost) et n\'a pas de wrapper : vérifier le repli HTTP avant usage. Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.name='navigator'][property.name='clipboard']",
            message: 'navigator.clipboard est restreint au contexte sécurisé (HTTPS/localhost). Utiliser safeCopyToClipboard (frontend/src/lib/clipboard.ts). Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.type='MemberExpression'][object.object.name=/^(window|globalThis|self)$/][object.property.name='navigator'][property.name='clipboard']",
            message: 'navigator.clipboard (via window/globalThis/self) est restreint au contexte sécurisé (HTTPS/localhost). Utiliser safeCopyToClipboard (frontend/src/lib/clipboard.ts). Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.name='navigator'][property.name=/^(share|geolocation|serviceWorker)$/]",
            message: 'API navigator restreinte au contexte sécurisé (HTTPS/localhost), sans wrapper. Vérifier le repli HTTP avant usage. Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
          {
            selector: "MemberExpression[object.type='MemberExpression'][object.object.name=/^(window|globalThis|self)$/][object.property.name='navigator'][property.name=/^(share|geolocation|serviceWorker)$/]",
            message: 'API navigator (via window/globalThis/self) restreinte au contexte sécurisé (HTTPS/localhost), sans wrapper. Vérifier le repli HTTP avant usage. Voir docs/dev/security-rules.md, section « API Web navigateur et contexte sécurisé ».',
          },
        ],
      },
    },
    {
      files: ['frontend/src/lib/uuid.ts', 'frontend/src/lib/clipboard.ts'],
      rules: {
        'no-restricted-syntax': 'off',
      },
    },
    {
      files: ['backend/__tests__/**/*.ts'],
      rules: {
        '@typescript-eslint/no-unsafe-assignment': 'off',
        '@typescript-eslint/no-unsafe-member-access': 'off',
        '@typescript-eslint/no-unsafe-call': 'off',
        '@typescript-eslint/no-unsafe-return': 'off',
        '@typescript-eslint/unbound-method': 'off',
        '@typescript-eslint/await-thenable': 'off',
        '@typescript-eslint/require-await': 'off',
        '@typescript-eslint/no-misused-promises': 'off',
      },
    },
  ],
}
