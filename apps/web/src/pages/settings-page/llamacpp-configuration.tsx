import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { Segmented } from '../../../../../aurora/src/v2/components/segmented'
import { Switch } from '../../../../../aurora/src/v2/components/switch'
import { LLMProviders } from '../../../../../server/src/core/llm-manager/inference-contract'
import { LLAMACPP_ENDPOINT, llamaCPPOptions, type LlamaCPPSettings } from './llamacpp-options'
import { Button } from '@/components/button'
import { Input } from '@/components/input'
import { LLMProviderIcon } from '@/components/llm-provider-icon'
import { DelayedLoader } from '@/components/loader'
import { useToast } from '@/components/toast'
import { requestAPI } from '@/data/api'
import { useProfile } from '@/data/profile'
import { SettingRow, SettingSection } from './setting-section'

const CACHE_OPTIONS = [
  { value: 'q8_0', label: 'Q8' },
  { value: 'q4_0', label: 'Q4' }
] as const

/**
 * Keep local launch options together so one edit session triggers at most one reload.
 */
export default function LlamaCPPConfiguration() {
  const profile = useProfile()
  const client = useQueryClient()
  const { showToast } = useToast()
  const options = llamaCPPOptions(profile)
  const [draft, setDraft] = useState<Partial<LlamaCPPSettings>>({})
  const settings = useQuery(options)
  const save = useMutation({
    meta: { profile, errorTitle: 'I couldn’t save the llama.cpp settings' },
    mutationFn: (input: LlamaCPPSettings) => requestAPI<LlamaCPPSettings>(LLAMACPP_ENDPOINT, {
      method: 'PUT', body: JSON.stringify(input)
    }),
    onSuccess: (saved) => {
      client.setQueryData(options.queryKey, saved)
      setDraft({})
      showToast({ type: 'success', title: 'llama.cpp settings saved', description: 'Changes take effect on the next local request.' })
    }
  })

  const saved = settings.data
  if (!saved) {
    return settings.isError
      ? <Button onClick={() => void settings.refetch()}>Retry loading settings</Button>
      : <DelayedLoader size="md" label="Loading llama.cpp settings…" />
  }

  const values = { ...saved, ...draft }
  const busy = save.isPending
  const changed = (Object.keys(draft) as (keyof LlamaCPPSettings)[]).some((key) => values[key] !== saved[key])

  function limit(key: 'context_size' | 'memory_reserve_mib', label: string) {
    return <Input size="small" type="number" ariaLabel={label} min={1} max={Number.MAX_SAFE_INTEGER} placeholder="Auto"
      disabled={busy} value={values[key] ?? ''} onChange={({ currentTarget }) => {
        // An empty field omits the override from the request and restores automatic sizing.
        setDraft({ ...draft, [key]: currentTarget.value ? currentTarget.valueAsNumber : undefined })
      }} />
  }

  return <form className="llamacpp-configuration" aria-label="Configuration" onSubmit={(event) => {
    event.preventDefault()
    if (changed && !busy) {
      save.mutate(values)
    }
  }}>
    <SettingSection title="llama.cpp provider" className="provider-connection"
      leading={<LLMProviderIcon provider={LLMProviders.LlamaCPP} size={22} />}
      actions={<Button type="submit" variant="primary" disabled={!changed} loading={busy}>Apply changes</Button>}>
      <SettingRow label="Vision" description="Let me read images when the model has a vision projector.">
        <Switch standalone label="Vision" checked={values.vision_enabled} disabled={busy} onChange={(event) => {
          setDraft({ ...draft, vision_enabled: event.currentTarget.checked })
        }} />
      </SettingRow>
      <SettingRow label="Context size" description="Set the context window in tokens. Leave blank to fit available memory.">
        {limit('context_size', 'Context size')}
      </SettingRow>
      <SettingRow label="KV cache precision" description="Q8 preserves more detail. Q4 uses less memory.">
        <Segmented label="KV cache precision" options={CACHE_OPTIONS} value={values.kv_cache_type}
          disabled={busy} onValueChange={(value) => {
            setDraft({ ...draft, kv_cache_type: value as LlamaCPPSettings['kv_cache_type'] })
          }} />
      </SettingRow>
      <SettingRow label="Memory reserve" description="Memory to keep free in MiB. Leave blank for automatic sizing.">
        {limit('memory_reserve_mib', 'Memory reserve')}
      </SettingRow>
      <SettingRow id="llamacpp-base-url" label="Base URL" description="Local address of the llama.cpp API.">
        <Input size="small" ariaLabel="Base URL" type="url" required disabled={busy} value={values.base_url}
          onChange={(event) => setDraft({ ...draft, base_url: event.currentTarget.value })} />
      </SettingRow>
    </SettingSection>
  </form>
}
