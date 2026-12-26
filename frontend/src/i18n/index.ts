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
      // Aucune écriture automatique : i18next mettrait en cache la langue de repli dès l'initialisation, avant la
      // lecture de /api/config/public, et DEFAULT_LANGUAGE n'atteindrait jamais l'interface. Seul setUserLanguage écrit.
      caches: [],
      lookupLocalStorage: LANGUAGE_STORAGE_KEY,
    },
    // Anglais par défaut (V1, T12) : langue de l'interface tant qu'aucune n'a été choisie sur ce navigateur.
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
  })

i18n.on('languageChanged', lng => {
  document.documentElement.lang = lng
})

// Trace en console (pas de Pino côté navigateur) : la raison seule, nom de l'erreur (SecurityError, QuotaExceededError,
// TypeError...) ou statut HTTP, jamais son message ni une valeur lue. DOMException n'hérite pas toujours d'Error :
// seul son champ name est lu.
function warnLanguage(problem: string, err: unknown): void {
  const name = typeof err === 'object' && err !== null && 'name' in err ? err.name : undefined
  const reason = typeof name === 'string' ? name : typeof err
  // eslint-disable-next-line no-console -- frontend : console.warn est la seule trace possible, sans donnée sensible
  console.warn(`[ShipKeeper] ${problem} (${reason})`)
}

function hasStoredLanguage(): boolean {
  try {
    return localStorage.getItem(LANGUAGE_STORAGE_KEY) !== null
  } catch (err) {
    // Stockage bloqué (SecurityError) : traité comme « aucun choix », l'interface se charge quand même.
    warnLanguage('Language choice unreadable, treated as none', err)
    return false
  }
}

// Défaut serveur (DEFAULT_LANGUAGE) appliqué uniquement si cet utilisateur n'a jamais
// choisi de langue sur ce navigateur - un choix explicite local prime toujours.
if (!hasStoredLanguage()) {
  fetch('/api/config/public', { credentials: 'include' })
    .then(res => {
      if (res.ok) return res.json() as Promise<{ defaultLanguage: 'fr' | 'en' }>
      warnLanguage('Server default language not read, interface stays in English', { name: `HTTP ${res.status.toString()}` })
      return null
    })
    .then(data => {
      if (data && !hasStoredLanguage()) {
        void i18n.changeLanguage(data.defaultLanguage)
      }
    })
    // Réseau coupé ou réponse illisible : fallbackLng ('en') reste en place.
    .catch((err: unknown) => { warnLanguage('Server default language not read, interface stays in English', err) })
}

// Choix explicite de l'utilisateur (Paramètres) : mémorisé sur ce navigateur, il prime ensuite sur DEFAULT_LANGUAGE.
export function setUserLanguage(lng: 'fr' | 'en'): Promise<unknown> {
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, lng)
  } catch (err) {
    // Stockage bloqué ou plein (navigation privée, quota).
    warnLanguage('Language choice not saved, it applies to this session only', err)
  }
  // Appliqué même si l'écriture a échoué : la langue change pour cette session, sans être retenue au rechargement.
  return i18n.changeLanguage(lng)
}

export default i18n
