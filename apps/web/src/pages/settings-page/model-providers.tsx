import { lazyRouteComponent } from '@tanstack/react-router'
import { Suspense, useEffect } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { formatBytes } from '../../../../../aurora/src/v2/utils/format-bytes'
import { LLMProviders } from '../../../../../server/src/core/llm-manager/inference-contract'
import { Status } from '@/components/status'
import { Button } from '@/components/button'
import { CopyButton } from '@/components/copy-button'
import { LLMProviderIcon } from '@/components/llm-provider-icon'
import { DelayedLoader } from '@/components/loader'
import { ModelSelector } from '@/components/model-selector'
import { useToast } from '@/components/toast'
import { requestAPI } from '@/data/api'
import { useModelCatalog } from '@/data/composer-model'
import type { ModelChoice, ModelSettings } from '@/data/model-catalog'
import { useProfile } from '@/data/profile'
import { prefetchDialogQuery } from '@/query-client'
import { llamaCPPOptions } from './llamacpp-options'
import { SettingListRow, SettingRow, SettingSection } from './setting-section'

const LlamaCPPConfiguration = lazyRouteComponent(() => import('./llamacpp-configuration'))
const ProviderConnection = lazyRouteComponent(() => import('./provider-connection'))

/**
 * Manage the profile default separately from the composer's session overrides.
 */
export default function ModelProviders({ target, navigate }: {
  target: string | undefined
  navigate: (provider?: string) => void
}) {
  const profile = useProfile()
  const client = useQueryClient()
  const { showToast } = useToast()
  const catalog = useModelCatalog(profile)
  const save = useMutation({
    meta: { profile, errorTitle: 'I couldn’t update the default model' },
    mutationFn: (input: { provider: string, model: string } & Partial<ModelSettings>) =>
      requestAPI('sessions/models', { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['models', profile] })
      showToast({ type: 'success', title: 'Default model updated', description: '' })
    }
  })
  const { refetch } = catalog
  const selected = catalog.data?.providers.find((provider) => provider.id === target)

  // Files can be copied into the shared folder while Settings is open.
  useEffect(() => {
    if (target === LLMProviders.LlamaCPP) {
      void refetch({ cancelRefetch: false })
    }
  }, [target, profile, refetch])

  const loading = <DelayedLoader size="md" label="Loading models…" />
  if (!catalog.data) {
    return catalog.isError ? <Button onClick={() => void catalog.refetch()}>Retry loading models</Button> : loading
  }
  const { providers, selection, defaults } = catalog.data

  if (selected) {
    const back = (): void => navigate()

    return <div className="settings-sections">
      <div>
        <Button iconName="arrow-left-s" ariaLabel="Back to model providers" onClick={back} />
      </div>
      {selected.modelDirectory ? <>
        <Suspense fallback={loading}>
          <LlamaCPPConfiguration />
        </Suspense>
        <SettingSection title="Installed models">
          <SettingRow id="provider-local-models" label={selected.models.length ? 'Models folder' : 'No models found'}
            description={<>Add GGUF models to <CopyButton inline label="Copy folder path" text={selected.modelDirectory} /></>} />
          {selected.models.map(({ model, sizeBytes }) => (
            <SettingRow key={model} label={model}>
              {sizeBytes !== undefined && formatBytes(sizeBytes)}
            </SettingRow>
          ))}
        </SettingSection>
      </> : <SettingSection title={`${selected.label} provider`} className="provider-connection"
        leading={<LLMProviderIcon provider={selected.id} size={22} />}>
        <Suspense fallback={loading}>
          <ProviderConnection key={selected.id} provider={selected} back={back} />
        </Suspense>
      </SettingSection>}
    </div>
  }

  function update({ provider, model }: ModelChoice, settings?: ModelSettings): ModelSettings {
    save.mutate({ provider: provider.id, model: model.model, ...settings })

    return settings ?? defaults[`${provider.id}/${model.model}`] ?? { reasoning: 'auto', speed: 'auto' }
  }

  return <div className="settings-sections">
    <SettingSection title="Default model" id="settings-default">
      <SettingRow label="Model and reasoning" description="Choose the model and reasoning level for new sessions.">
        <ModelSelector defaultModel disabled={save.isPending} binding={{
          profile, selection, providers, update, refresh: refetch, connect: (provider) => navigate(provider.id)
        }} />
      </SettingRow>
    </SettingSection>
    <SettingSection title="Model providers">
      {providers.map((provider) => {
        const current = selection.provider === provider.id

        return <SettingListRow key={provider.id} label={provider.label} onSelect={() => navigate(provider.id)}
          onIntent={() => {
            if (provider.modelDirectory) {
              void LlamaCPPConfiguration.preload?.()
              prefetchDialogQuery(llamaCPPOptions(profile))
            } else {
              // Credential discovery is reserved for opening the provider.
              void ProviderConnection.preload?.()
            }
          }}
          icon={<LLMProviderIcon provider={provider.id} size={22} />}
          status={(current || provider.connected) && <>
            {current && <Status label="Default" variant="primary" />}
            {provider.connected && <Status label="Connected" variant="success" />}
          </>} />
      })}
    </SettingSection>
  </div>
}
