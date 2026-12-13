import { useTranslation } from 'react-i18next'
import {
  useSettings,
  useUpdateNotifications,
  useUpdateScheduler,
  useUpdateStaleRecheck,
  useUpdateLogs,
} from '../hooks/useSettings'
import { useHasMinRole } from '../hooks/useHasMinRole'
import { LLM_SUMMARIES_ENABLED } from '../../../shared/features'
import { ConnectionBlock } from '../components/settings/ConnectionBlock'
import { LLMBlock } from '../components/settings/LLMBlock'
import { NotificationsBlock } from '../components/settings/NotificationsBlock'
import { SchedulerBlock } from '../components/settings/SchedulerBlock'
import { StaleRecheckBlock } from '../components/settings/StaleRecheckBlock'
import { LogsBlock } from '../components/settings/LogsBlock'
import { LanguageBlock } from '../components/settings/LanguageBlock'
import { AdminBlock } from '../components/settings/AdminBlock'

function Divider() {
  return <hr className="border-[#B8D0E4] dark:border-border-subtle" />
}

export function Settings() {
  const { t } = useTranslation()
  const isOperator = useHasMinRole('operator')
  const isAdmin = useHasMinRole('admin')
  const { data: settings, isPending, isError } = useSettings()
  const { mutate: updateNotifications } = useUpdateNotifications()
  const { mutate: updateScheduler, isPending: isSavingScheduler } = useUpdateScheduler()
  const { mutate: updateStaleRecheck, isPending: isSavingStaleRecheck } = useUpdateStaleRecheck()
  const { mutate: updateLogs, isPending: isSavingLogs } = useUpdateLogs()

  if (isPending) {
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <p className="text-ship-secondary">{t('app.loading')}</p>
      </div>
    )
  }

  if (isError || settings === undefined) {
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <p className="text-badge-error-fg">{t('errors.generic')}</p>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-2xl px-6 py-8 space-y-8">
      <ConnectionBlock />
      {LLM_SUMMARIES_ENABLED && (
        <>
          <Divider />
          <LLMBlock />
        </>
      )}
      <Divider />
      <NotificationsBlock settings={settings} onUpdate={updateNotifications} readOnly={!isOperator} />
      <Divider />
      <SchedulerBlock settings={settings} onUpdate={updateScheduler} isSaving={isSavingScheduler} readOnly={!isOperator} />
      <Divider />
      <StaleRecheckBlock settings={settings} onUpdate={updateStaleRecheck} isSaving={isSavingStaleRecheck} readOnly={!isOperator} />
      <Divider />
      <LogsBlock settings={settings} onUpdate={updateLogs} isSaving={isSavingLogs} readOnly={!isAdmin} />
      <Divider />
      <LanguageBlock />
      {isAdmin && (
        <>
          <Divider />
          <AdminBlock />
        </>
      )}
    </div>
  )
}
