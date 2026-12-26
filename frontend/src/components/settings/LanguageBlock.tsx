import { useTranslation } from 'react-i18next'
import { setUserLanguage } from '../../i18n'

export function LanguageBlock() {
  const { t, i18n } = useTranslation()

  const langs: { value: 'fr' | 'en'; label: string }[] = [
    { value: 'fr', label: 'Français' },
    { value: 'en', label: 'English' },
  ]

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.language.title')}
      </h2>
      <div className="flex gap-2">
        {langs.map(({ value, label }) => {
          const active = i18n.language === value
          return (
            <button
              key={value}
              type="button"
              onClick={() => {
                void setUserLanguage(value)
              }}
              className={[
                'px-5 py-2 rounded-lg border font-rajdhani font-semibold text-sm uppercase tracking-wide transition-colors',
                active
                  ? 'bg-amber text-surface-deep border-amber'
                  : 'text-[#2F5470] dark:text-ship-secondary border-[#B8D0E4] dark:border-border-subtle hover:border-amber hover:text-amber',
              ].join(' ')}
            >
              {label}
            </button>
          )
        })}
      </div>
    </section>
  )
}
