import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { LLMProviders } from '../../../../../server/src/core/llm-manager/inference-contract'
import { Segmented } from '../../../../../aurora/src/v2/components/segmented'
import { isPresentationURL } from '../../../../../aurora/src/v2/contracts/presentation'
import { Button } from '@/components/button'
import { Dialog } from '@/components/dialog'
import { DialogSectionRow } from '@/components/dialog/dialog-section'
import { ConnectionPanel, GROQ_PLAN_NOTICE, initialConnection } from '@/components/onboarding/intelligence'
import { useModelConnection } from '@/components/onboarding/setup'
import { Status } from '@/components/status'
import { useToast } from '@/components/toast'
import { requestAPI } from '@/data/api'
import { preferredModel, type ModelProvider } from '@/data/model-catalog'
import type { OnboardingStatus } from '@/data/onboarding'
import { useProfile } from '@/data/profile'
import { SettingRow } from './setting-section'

type Discovery = Pick<OnboardingStatus, 'suggestions'>

/**
 * Discover reusable credentials only when the owner opens a provider.
 */
export default function ProviderConnection({ provider, back }: {
  provider: ModelProvider
  back: () => void
}) {
  const profile = useProfile()
  const client = useQueryClient()
  const { showToast } = useToast()
  const key = ['model-providers', profile]
  const discovery = useQuery({
    queryKey: key, gcTime: 0, retry: false, meta: { errorToast: false },
    queryFn: ({ signal }) => requestAPI<Discovery>('model-providers', { signal })
  })
  const { connected, setConnected, content, connect, checkingKey } = useModelConnection(
    'model-providers', key, undefined
  )
  const [method, setMethod] = useState(provider.subscription || (!provider.connected && provider.accountLabel)
    ? 'subscription' : 'key')
  const [confirmReset, setConfirmReset] = useState(false)
  const reset = useMutation({
    meta: { profile, errorTitle: 'I couldn’t reset these credentials' },
    mutationFn: () => requestAPI(`model-providers/${encodeURIComponent(provider.id)}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setConfirmReset(false)
      await client.invalidateQueries({ queryKey: ['models', profile] })
      showToast({ type: 'success', title: `${provider.label} credentials reset`, description: '' })
      back()
    }
  })
  const model = preferredModel(provider)
  const keyChoice = model && { method: 'key' as const, provider, model: model.model }
  const keyURL = provider.apiKeyURL && isPresentationURL(provider.apiKeyURL) ? provider.apiKeyURL : undefined
  const suggestions = discovery.data?.suggestions.filter((item) => item.provider === provider.id && !item.signIn) ?? []
  const hasBinding = suggestions.some((item) => item.subscription)
  const hasAccount = provider.accountLabel || provider.subscription || hasBinding
  const signedIn = provider.connected && provider.subscription
  const status = <Status label="Connected" variant="success" />
  const subscription = method === 'subscription' && Boolean(hasAccount)
  // A tab can preview another method without changing the saved credential.
  const hasCredential = (provider.managed || provider.environment) && subscription === Boolean(provider.subscription)
  const busy = checkingKey || reset.isPending
  const resetDisabled = busy || Boolean(provider.inUse)
  const resetDescription = provider.inUse ? 'Choose a different default provider before resetting these credentials.'
    : subscription ? 'Unlink the account from this profile.'
      : 'Remove the API key from this profile.'
  const methods = [
    { value: 'subscription', label: provider.accountLabel ? 'Account' : 'Subscription' },
    { value: 'key', label: 'API key' }
  ]

  useEffect(() => {
    if (!connected) {
      return
    }

    setConnected(null)
    void client.invalidateQueries({ queryKey: ['models', profile] })
    if (!subscription) {
      showToast({ type: 'success', title: `${provider.label} API key verified`, description: '' })
      return
    }

    showToast({ type: 'success', title: `${provider.label} connected`, description: '' })
    back()
  }, [connected, setConnected, profile, client, showToast, provider.label, subscription, back])

  return <>
    {content ? <DialogSectionRow>
      <div className="configuration-panel model-connection-panel">{content}</div>
    </DialogSectionRow> : <>
      {hasAccount && <SettingRow label="Authentication method"
        description={`Choose how to connect to ${provider.label}.`}>
        <Segmented label="Authentication method" options={methods} disabled={busy} value={method} onValueChange={setMethod} />
      </SettingRow>}
      {subscription && provider.accountLabel && <SettingRow label={`${provider.accountLabel} account`}
        status={signedIn && status} description={signedIn ? 'Sign in again to switch accounts or renew access.'
          : 'Sign in through your browser without entering an API key.'}>
        <Button size="md" variant={signedIn ? 'secondary' : 'primary'}
          onClick={() => void connect({ method: 'subscription', provider })}>
          {signedIn ? 'Sign in again' : 'Sign in'}
        </Button>
      </SettingRow>}
      {subscription && !provider.accountLabel && !hasBinding &&
        <SettingRow label="Subscription" status={signedIn && status}
          description={signedIn ? 'Use the subscription linked through your local app.' : 'Sign in to your local app to reconnect.'} />}
      {!subscription && keyChoice && <SettingRow id="provider-api-key" label="API key"
        status={provider.connected && !provider.subscription && status} description={<>
          {provider.id === LLMProviders.Groq && `${GROQ_PLAN_NOTICE} `}
          {keyURL ? <>Use an existing key or <a href={keyURL} className="inline-link" target="_blank" rel="noreferrer">
            create one on {provider.label}
          </a>.</> : `Use a key from your ${provider.label} account.`}
        </>}>
        <ConnectionPanel embedded checkingKey={busy} {...initialConnection(keyChoice)} onBack={back}
          onContinue={(fields) => connect(keyChoice, fields)} />
      </SettingRow>}
      {suggestions.filter((item) => Boolean(item.subscription) === subscription).map((fellow) =>
        <SettingRow key={fellow.id} label={fellow.label} description={fellow.description}
          status={subscription && signedIn && status}>
          <Button disabled={busy} onClick={() => void connect({ method: 'fellow', fellow })}>Use connection</Button>
        </SettingRow>
      )}
      {hasCredential && <SettingRow label="Reset credentials" description={resetDescription}>
        <Button variant="danger" disabled={resetDisabled} onClick={() => setConfirmReset(true)}>Reset</Button>
      </SettingRow>}
    </>}
    <Dialog title={`Reset ${provider.label} credentials?`} open={confirmReset}
      dismissible={!reset.isPending} onClose={() => setConfirmReset(false)}
      description={provider.environment
        ? `This removes ${provider.label} credentials from this profile, including any API key in its .env file.`
        : `This removes the saved credentials from this profile. Reconnect to use ${provider.label} again.`}
      footer={<>
        <Button variant="secondary" disabled={reset.isPending} onClick={() => setConfirmReset(false)}>Cancel</Button>
        <Button variant="danger" loading={reset.isPending} disabled={resetDisabled} onClick={() => reset.mutate()}>Reset</Button>
      </>} />
  </>
}
