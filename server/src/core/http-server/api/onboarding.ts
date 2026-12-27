import { Type, type Static } from '@sinclair/typebox'
import type { FastifyPluginAsync } from 'fastify'

import { NetworkHelper } from '@/helpers/network-helper'
import {
  introductionReplyId, introductionKeys, INTRODUCTION_QUESTIONS, INTRODUCTION_FIELDS, INTRODUCTION_DETAIL_LIMIT,
  INTRODUCTION_REPLY_LIMIT, type OnboardingStatus
} from '@@/bridges/runtime/contracts/onboarding'
import { IS_CI, LLM_DIR_PATH } from '@/constants'
import { CONTEXT_MANAGER } from '@/core'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getLinuxDistribution, getMachineKind } from '@@/bridges/runtime/nodejs/machine'
import { DESKTOP_SIGN_IN_HEADER } from '@@/bridges/runtime/contracts/desktop-sign-in.js'
import { classifySetupFailure } from '@/core/onboarding/failure'
import { assessLocalModel, connectLocalModel } from '@/core/onboarding/local-model'
import { checkModelKey } from '@/core/onboarding/model-check'
import { LOCAL_LOAD_FAILURE, modelFailureMessage } from '@/core/onboarding/model-messages'
import { hasOnboarding, readSetup, saveSetup, introduction } from '@/core/onboarding/state'
import { getTelemetrySetting, recordActivation, recordOnboarding } from '@/core/telemetry/profile-telemetry'
import type { OnboardingMetric } from '@/core/telemetry/onboarding-contract'
import { publishAgentEvent } from '../http-plugins/leon-services/agent-event-channel'
import { serializeProgressMessage } from '../http-plugins/leon-services/agent-trace-serializer'
import { meet, respond } from '@/core/onboarding/introduction'
import { listFellowNotes, MAX_CONTEXT_SOURCES } from '@/core/llm-manager/fellows/fellow-notes'
import { discoverFellows, FellowAuthType, readFellowAPIKey } from '@/core/llm-manager/fellows/fellow-discovery'
import { connectFellow, saveModelAccount, startModelAccountSignIn, type LLMAccountSignIn } from '@/core/llm-manager/llm-accounts'
import { getLLMModelCatalogEntry } from '@/core/llm-manager/llm-model-catalog'
import { listInstalledLLMModels } from '@/core/llm-manager/llm-routing'
import { getLLMProviderAccountConfig } from '@/core/llm-manager/llm-provider-account-configs'
import { LLMProviders } from '@/core/llm-manager/types'
import type { APIOptions } from '../http-server'

const step = Type.Union((Object.keys(INTRODUCTION_QUESTIONS) as (keyof typeof INTRODUCTION_QUESTIONS)[]).map((name) => Type.Literal(name)))
const fields = Object.keys(INTRODUCTION_FIELDS) as (keyof typeof INTRODUCTION_FIELDS)[]
const field = Type.Union(fields.flatMap(introductionKeys).map((name) => Type.Literal(name)))
const command = Type.Union([
  Type.Object({ action: Type.Literal('key'), provider: Type.Enum(LLMProviders),
    model: Type.String(), key: Type.String({ maxLength: 4_096 }) }),
  Type.Object({ action: Type.Literal('fellow'), id: Type.String() }),
  Type.Object({ action: Type.Literal('subscription'), provider: Type.Enum(LLMProviders) }),
  Type.Object({ action: Type.Literal('local'), model: Type.Optional(Type.String()),
    download: Type.Optional(Type.String()) }),
  Type.Object({ action: Type.Literal('cancel') }),
  Type.Object({ action: Type.Literal('meet') }),
  Type.Object({ action: Type.Literal('reply'), step, answer: Type.String({ maxLength: INTRODUCTION_REPLY_LIMIT }) }),
  Type.Object({ action: Type.Union([Type.Literal('skip'), Type.Literal('finish')]), step }),
  Type.Object({ action: Type.Literal('undo'), step: field }),
  Type.Object({ action: Type.Literal('import'), step: Type.Literal('fellows'),
    sources: Type.Array(Type.String({ maxLength: 64 }), { minItems: 1, maxItems: MAX_CONTEXT_SOURCES, uniqueItems: true }) }),
  Type.Object({ action: Type.Literal('confirm'), step,
    details: Type.Record(Type.String(), Type.String({ maxLength: INTRODUCTION_DETAIL_LIMIT })) })
])

/** Only pending first runs can discover or select model connections. Never return credential material. */
export const onboardingPlugin: FastifyPluginAsync<APIOptions> = async (app, options) => {
  const route = `/api/${options.apiVersion}/onboarding`
  const viewRoute = route + '/view'
  const active = new Set<string>()
  // Reuse setup discovery without reading credentials again during the conversation.
  // Runtime binaries and model files are shared across profiles. Serialize writes,
  // but expose progress and controls only to the profile that started the job.
  let local: ReturnType<typeof assessLocalModel> | undefined
  const signInResults = new Map<string, Pick<OnboardingStatus, 'connected'> & { message?: string }>()
  const signIns = new Map<string, LLMAccountSignIn>()

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (request.routeOptions.url !== viewRoute && !hasOnboarding()) {
      return reply.code(404).send({ message: 'I have no setup in progress.' })
    }
  })
  app.addHook('onClose', async () => {
    await local?.cancel()
    for (const signIn of signIns.values()) {
      signIn.cancel()
    }
  })

  const viewBody = Type.Object({
    view: Type.Union([Type.Literal('meet'), Type.Literal('reached_home'), step])
  }, { additionalProperties: false })

  // The main interface mounts after the setup marker is removed. Only a profile
  // that completed personalization can have a pending home milestone.
  app.post<{ Body: Static<typeof viewBody> }>(viewRoute, { schema: { body: viewBody } }, async (request) => {
    const { view } = request.body
    if (view === 'reached_home') {
      recordActivation('reached_home')
    } else if (hasOnboarding()) {
      const state = readSetup()
      if (view === 'meet' && state.connected && !state.step) {
        recordOnboarding({ step: 'meet', outcome: 'presented' })
      } else if (view === state.step) {
        recordOnboarding({ step: 'question', question: view, outcome: 'presented' })
      }
    }
    return {}
  })

  app.get(route + '/local-model', async (_request, reply) => {
    if (!local || local.profile !== getActiveProfileName()) {
      return reply.code(404).send({ message: 'I have no local model setup in progress.' })
    }
    return local.job
  })

  app.get(route, async (request): Promise<OnboardingStatus> => {
    const state = readSetup()
    const shareMetrics = !IS_CI && getTelemetrySetting().enabled
    if (state.step) {
      const loopback = NetworkHelper.isLoopbackAddress(request.raw.socket.remoteAddress ?? '')
      // A resumed offer must label the original files without silently adding new ones.
      if (loopback && state.step === 'fellows' && state.sources?.some((source) => !source.kind)) {
        const offered = new Set(state.sources.map(({ id }) => id))
        state.sources = (await listFellowNotes()).filter(({ id }) => offered.has(id))
      }
      return { shareMetrics, machine: 'computer', suggestions: [], localModels: [], introduction: introduction(state, loopback) }
    }
    const distribution = getLinuxDistribution()
    const [machine, discovery, localModels] = await Promise.all([
      getMachineKind(), discoverFellows().catch(() => ({ connections: [], fellows: [] })), listInstalledLLMModels(LLM_DIR_PATH)
    ])
    return {
      shareMetrics,
      ...(local?.profile === getActiveProfileName() && { localJob: local.job }),
      machine, localModels, ...(distribution ? { distribution } : {}), ...(state.connected ? { connected: state.connected } : {}),
      suggestions: discovery.connections.map(({ id, provider, authType, sources }) => ({
        id, provider, description: `Found through ${sources.join(', ')}`, signIn: authType === FellowAuthType.ChatGPT,
        label: authType === FellowAuthType.ClaudeCode ? 'Use my Claude Code subscription'
          : authType === FellowAuthType.ChatGPT ? 'Connect my ChatGPT account'
          : `Reuse my ${getLLMProviderAccountConfig(provider)?.label} API key`
      }))
    }
  })

  app.post<{ Body: Static<typeof command> }>(route, { schema: { body: command } }, async (request, reply) => {
    const profile = getActiveProfileName()
    const body = request.body
    if (body.action === 'cancel') {
      if (local?.profile === profile) {
        const current = local
        await current.cancel()
        if (current === local) {
          local = undefined
        }
      }
      signInResults.delete(profile)
      signIns.get(profile)?.cancel()
      signIns.delete(profile)
      return {}
    }
    if (active.has(profile) || signIns.has(profile)) {
      return reply.code(409).send({ message: 'I’m already checking a connection.' })
    }
    active.add(profile)
    const method = 'step' in body || body.action === 'meet' ? undefined : body.action
    const started = performance.now()
    let processingMs: number | undefined

    function report(outcome: OnboardingMetric['outcome'], reason?: OnboardingMetric['reason']): void {
      if (method) {
        recordOnboarding({
          step: 'model', method, outcome, ...(reason ? { reason } : {}),
          ...(outcome === 'started' ? {} : { processingMs: processingMs ?? Math.round(performance.now() - started) })
        }, profile)
      }
    }

    const controller = new AbortController()
    reply.raw.once('close', () => controller.abort())
    let attempt: Pick<OnboardingMetric, 'step' | 'question'> | undefined
    try {
      const state = readSetup()
      const installed = local?.profile === profile && local.job.progress.stage === 'installed'
      const running = local?.profile === profile && !installed && local.job.progress.stage !== 'failed'
      if (running && (body.action !== 'local' || body.model)) {
        return reply.code(409).send({ message: 'Please cancel local setup before changing connections.' })
      }
      if (body.action === 'meet') {
        if (state.connected && !state.step) {
          attempt = { step: 'meet' }
          recordOnboarding({ ...attempt, outcome: 'started' })
        }
        const result = await meet(state)
        if (NetworkHelper.isLoopbackAddress(request.raw.socket.remoteAddress ?? '')) {
          CONTEXT_MANAGER.prepareAppInventory()
        }
        return { introduction: result }
      }
      if (state.step) {
        if ('step' in body) {
          if (body.action !== 'undo' && body.step === state.step) {
            attempt = { step: 'question', question: state.step }
          }
          const localRequest = NetworkHelper.isLoopbackAddress(request.raw.socket.remoteAddress ?? '')
          const turn = introductionReplyId(state.turn ?? 0)
          const result = await respond(state, body, localRequest, { onProgress: (activity) => {
            publishAgentEvent(profile, {
              type: 'progress_message', session_id: state.sessionId, turn_id: turn,
              response_id: turn + ':leon', data: { message: serializeProgressMessage(activity) }
            })
          } })
          return { introduction: result }
        }
        throw new Error('Setup already finished.')
      }

      if (body.action === 'local' && !body.model) {
        if (body.download) {
          if (local?.profile !== profile || local.job.id !== body.download || !local.download()) {
            return reply.code(409).send({ message: 'I need to check this computer again.' })
          }
          return { localJob: local.job }
        }
        if (local && local.job.progress.stage !== 'failed' && local.job.progress.stage !== 'installed') {
          if (local.profile === profile) {
            return { localJob: local.job }
          }
          return reply.code(409).send({ message: 'I’m already setting up a local model for another profile.' })
        }
        report('started')
        local = assessLocalModel(profile)
        return { localJob: local.job }
      }

      if (!installed || body.action !== 'local') {
        report('started')
      }
      const fellow = body.action === 'fellow'
        ? (await discoverFellows()).connections.find((item) => item.id === body.id) : undefined

      // Check the selected endpoint with the same key we will save. Listing
      // models alone cannot confirm inference access or available credits.
      const credentials = body.action === 'key' ? body
        : fellow?.authType === FellowAuthType.APIKey
          ? { ...fellow, key: await readFellowAPIKey(fellow) } : undefined

      if (credentials) {
        const { provider, model, key } = credentials
        const error = await checkModelKey(provider, model, key, controller.signal, fellow)
        if (error || controller.signal.aborted) {
          if (controller.signal.aborted) {
            report('cancelled')
          } else {
            report('failed', error?.reason)
          }
          return reply.code(422).send({ message: error?.message ?? 'I stopped the check.' })
        }
        const label = getLLMModelCatalogEntry(provider, model)?.label ?? model
        await saveModelAccount(provider, model, {
          auth_kind: FellowAuthType.APIKey, api_key: key.trim(), model, ...(fellow?.baseURL ? { base_url: fellow.baseURL } : {})
        }, label)
        state.connected = { provider, name: label }
      } else if (body.action === 'local') {
        // Do not replay a completed download on reload if loading fails.
        if (installed) {
          local = undefined
        }
        if (!body.model || !(await listInstalledLLMModels(LLM_DIR_PATH)).includes(body.model)) {
          report('failed', 'model_unavailable')
          return reply.code(409).send({ message: 'I couldn’t find this model. Download it again or choose another model.' })
        }

        try {
          await connectLocalModel(state.sessionId, body.model, controller.signal)
        } catch (error) {
          if (controller.signal.aborted) {
            report('cancelled')
            return reply.code(409).send({ message: 'I stopped loading the model.' })
          }
          const reason = classifySetupFailure(error)
          report('failed', reason === 'unknown' ? 'model_unavailable' : reason)
          return reply.code(422).send({ message: LOCAL_LOAD_FAILURE })
        }
        state.connected = { provider: LLMProviders.LlamaCPP, name: body.model }
      } else if (body.action === 'fellow' || body.action === 'subscription') {
        const provider = body.action === 'subscription' ? body.provider : fellow?.provider
        if (!provider) {
          report('failed', 'authorization')
          return reply.code(409).send({ message: 'I couldn’t find this connection. Reconnect in the original app or choose another way.' })
        }
        if (fellow && fellow.authType !== FellowAuthType.ChatGPT) {
          await connectFellow(fellow)
          state.connected = { provider, name: fellow.model }
        } else {
          const name = getLLMProviderAccountConfig(provider)?.accountLabel
          if (!name) {
            throw new Error('Unknown account.')
          }
          // Only expose controlled messages. A provider error may contain authorization details.
          let signIn: LLMAccountSignIn
          try {
            const scheme = request.headers[DESKTOP_SIGN_IN_HEADER]

            signIn = await startModelAccountSignIn(
              provider, undefined, '', typeof scheme === 'string' ? scheme : undefined
            )
          } catch (error) {
            report('failed', classifySetupFailure(error))
            const occupied = (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE'
            return reply.code(409).send({ message: occupied
              ? 'My sign-in port is busy. Finish any other sign-in or close the app using it, then try again.'
              : 'I couldn’t start the browser sign-in. Please try again or choose another connection.' })
          }
          // Browser authorization can remain open while the owner is away.
          processingMs = Math.round(performance.now() - started)
          signInResults.delete(profile)
          signIns.set(profile, signIn)
          void signIn.complete.then(async () => {
            if (signIns.get(profile) === signIn) {
              const connected = { provider, name }
              await saveSetup({ ...state, connected })
              signInResults.set(profile, { connected })
              report('completed')
            } else {
              report('cancelled')
            }
          }).catch((error: unknown) => {
            if (signIns.get(profile) === signIn) {
              const reason = classifySetupFailure(error)
              report('failed', reason)
              signInResults.set(profile, { message: modelFailureMessage(reason, 'subscription') })
            } else {
              report('cancelled')
            }
          }).finally(() => {
            if (signIns.get(profile) === signIn) {
              signIns.delete(profile)
            }
          })
          return { url: signIn.url }
        }
      } else {
        throw new Error('Unexpected action.')
      }
      await saveSetup(state)
      if (local?.profile === profile) {
        local = undefined
      }
      report('completed')
      return { connected: state.connected }
    } catch (error) {
      const reason = classifySetupFailure(error)
      if (attempt) {
        recordOnboarding({
          ...attempt, outcome: 'failed', reason,
          ...(attempt.step === 'question' ? { processingMs: Math.round(performance.now() - started) } : {})
        })
      } else {
        report('failed', reason)
      }
      if (method === 'fellow' || method === 'key') {
        return reply.code(409).send({ message: reason === 'unknown'
          ? 'I couldn’t use this connection. Try again or choose another way.' : modelFailureMessage(reason, 'key') })
      }
      return reply.code(409).send({ message: 'I couldn’t finish this step. Please try again.' })
    } finally {
      active.delete(profile)
    }
  })

  app.get(route + '/sign-in', async () => {
    const profile = getActiveProfileName()
    // A failed attempt must never look successful because a previous account was saved.
    return { waiting: signIns.has(profile), ...signInResults.get(profile) }
  })
}
