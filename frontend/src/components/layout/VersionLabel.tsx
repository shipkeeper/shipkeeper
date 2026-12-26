import { useTranslation } from 'react-i18next'

const RELEASE_TAG_URL = 'https://github.com/shipkeeper/shipkeeper/releases/tag/v'
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/

// « v1.0.2 » pour une version publiée ; dev ou un SHA court tels quels.
export function formatVersion(version: string): string {
  return SEMVER.test(version) ? `v${version}` : version
}

interface Props {
  version: string
  className?: string
}

// Lien vers les notes de la release pour une version publiée ; texte simple pour dev ou un SHA, qui n'ont pas de page.
export function VersionLabel({ version, className = '' }: Props) {
  const { t } = useTranslation()
  const label = formatVersion(version)
  if (!SEMVER.test(version)) return <span className={className}>{label}</span>
  return (
    <a
      href={`${RELEASE_TAG_URL}${version}`}
      target="_blank"
      rel="noopener noreferrer"
      title={t('about.releaseNotes', { version: label })}
      className={`underline-offset-2 hover:underline ${className}`}
    >
      {label}
    </a>
  )
}
