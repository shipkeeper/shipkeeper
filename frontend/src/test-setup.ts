import '@testing-library/jest-dom/vitest'

// Les tests de l'interface vérifient les textes français : langue fixée comme un choix local, avant le premier
// import de src/i18n. La langue par défaut (anglais, V1, T12) est vérifiée par src/i18n/defaultLanguage.test.ts.
localStorage.setItem('shipkeeper.language', 'fr')
