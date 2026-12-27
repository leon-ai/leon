import { CONFIG_MANAGER } from '@/config'
import { LLAMACPP_DEFAULT_KV_CACHE_TYPE } from '@/constants'
import { DEFAULT_LLAMACPP_BASE_URL, type LlamaCPPSettings } from '@/schemas/llamacpp-settings'

/**
 * Resolve the same non-secret options for the provider editor and the next local launch.
 */
export function getLlamaCPPSettings(): LlamaCPPSettings {
  const settings = CONFIG_MANAGER.getConfig().llm.providers?.llamacpp

  return {
    base_url: settings?.base_url || DEFAULT_LLAMACPP_BASE_URL,
    vision_enabled: settings?.vision_enabled !== false,
    kv_cache_type: settings?.kv_cache_type ?? LLAMACPP_DEFAULT_KV_CACHE_TYPE,
    ...(settings?.context_size !== undefined && { context_size: settings.context_size }),
    ...(settings?.memory_reserve_mib !== undefined && { memory_reserve_mib: settings.memory_reserve_mib })
  }
}

/**
 * Only the URL syntax uses brackets around IPv6 addresses. The native listener takes a bare host.
 */
export function getLlamaCPPHost({ hostname }: URL): string {
  return hostname.startsWith('[') ? hostname.slice(1, -1) : hostname
}
