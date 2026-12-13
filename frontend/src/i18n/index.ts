import i18n from 'i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import { initReactI18next } from 'react-i18next'
import fr from './fr.json'
import en from './en.json'

const LANGUAGE_STORAGE_KEY = 'shipkeeper.language'

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
      fr: { translation: fr },
      en: { translation: en },
    },
    detection: {
      order: ['localStorage'],
      caches: ['localStorage'],
      lookupLocalStorage: LANGUAGE_STORAGE_KEY,
    },
    // Anglais par défaut (V1, T12) : langue de l'interface tant qu'aucune n'a été choisie sur ce navigateur.
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
  })

i18n.on('languageChanged', lng => {
  document.documentElement.lang = lng
})

function hasStoredLanguage(): boolean {
  try {
    return localStorage.getItem(LANGUAGE_STORAGE_KEY) !== null
  } catch {
    return false
  }
}

// Défaut serveur (DEFAULT_LANGUAGE) appliqué uniquement si cet utilisateur n'a jamais
// choisi de langue sur ce navigateur - un choix explicite local prime toujours.
if (!hasStoredLanguage()) {
  fetch('/api/config/public', { credentials: 'include' })
    .then(res => (res.ok ? res.json() as Promise<{ defaultLanguage: 'fr' | 'en' }> : null))
    .then(data => {
      if (data && !hasStoredLanguage()) {
        void i18n.changeLanguage(data.defaultLanguage)
      }
    })
    .catch(() => { /* fallbackLng reste 'en' si le fetch échoue */ })
}

export default i18n
