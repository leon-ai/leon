import { readdirSync } from 'node:fs'
import { createImporter } from '@oxc-node/core/importer'

import type { ModelProvider } from '../src/data/model-catalog.ts'

interface ModelCatalogModule {
  getPublicModelCatalog: () => ModelProvider[]
  getPublicModelProviderLabels: () => Record<string, string>
}

/**
 * Give the web app and isolated previews the same public model metadata.
 * Resolve server aliases at build time so the browser only receives data.
 */
export async function readModelDefines(): Promise<Record<string, string>> {
  const catalog = await createImporter(import.meta.url).import<ModelCatalogModule>(
    '../../../server/src/core/llm-manager/public-model-catalog.ts'
  )
  const providerIconFiles = readdirSync(new URL('../public/img/providers/', import.meta.url))
    .filter((name) => name.endsWith('.svg')).sort()

  return {
    LEON_MODEL_PROVIDERS: JSON.stringify(catalog.getPublicModelCatalog()),
    LEON_MODEL_PROVIDER_LABELS: JSON.stringify(catalog.getPublicModelProviderLabels()),
    LEON_PROVIDER_ICON_FILES: JSON.stringify(providerIconFiles)
  }
}
