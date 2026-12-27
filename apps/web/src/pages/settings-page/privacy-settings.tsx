import { Button } from '@/components/button'
import { DelayedLoader } from '@/components/loader'
import { TELEMETRY_GUIDE } from '@/config'
import { useTelemetrySetting } from '@/data/insights'
import { SettingRow, SettingSection } from './setting-section'

/**
 * Gives each profile independent control over outbound activity reports.
 */
export function PrivacySettings() {
  const { setting, change } = useTelemetrySetting()
  if (setting.isPending) {
    return <DelayedLoader size="md" label="Loading privacy settings…" />
  }
  if (!setting.data) {
    return <Button onClick={() => void setting.refetch()}>Retry loading privacy settings</Button>
  }
  const { enabled } = setting.data

  return <SettingSection title="Usage sharing">
    <SettingRow label="Share anonymous metrics" description={<>
      Share setup and usage data without sending your messages, files or API keys.{' '}
      <a className="inline-link" href={TELEMETRY_GUIDE} target="_blank" rel="noreferrer">See what I share</a>
    </>}>
      <Button disabled={change.isPending}
        onClick={() => change.mutate(!enabled)}>
        {enabled ? 'Stop sharing usage' : 'Share usage'}
      </Button>
    </SettingRow>
  </SettingSection>
}
