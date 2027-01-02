import fs from 'node:fs'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ajv } from '@/ajv'
import { toolManifestSchemaObject } from '@/schemas/tool-schemas'
import { ToolkitConfig } from '@sdk/toolkit-config'
import KeenableTool from '@@/tools/search_web/keenable/src/nodejs/keenable-tool'

interface ToolManifest {
  functions: Record<string, {
    parameters: Record<string, unknown>
  }>
}

function readSearchWebManifest(toolId: string): ToolManifest {
  const manifestPath = path.join(
    process.cwd(),
    'tools',
    'search_web',
    toolId,
    'tool.json'
  )

  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ToolManifest
}

function hasPropertyKey(value: unknown, targetKey: string): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => hasPropertyKey(entry, targetKey))
  }
  if (!value || typeof value !== 'object') {
    return false
  }

  return Object.entries(value as Record<string, unknown>).some(
    ([key, nested]) => key === targetKey || hasPropertyKey(nested, targetKey)
  )
}

describe('KeenableTool searchWeb objective', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sends a trimmed objective in the Keenable search request when provided', async () => {
    vi.spyOn(ToolkitConfig, 'loadToolSettings').mockReturnValue({
      KEENABLE_API_KEY: ''
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        results: [
          {
            title: 'Keenable Docs',
            url: 'https://docs.keenable.ai/api-reference/search',
            snippet: 'Search endpoint documentation.',
            published_at: '2026-01-15'
          }
        ]
      })
    )
    const tool = new KeenableTool()
    const result = await tool.searchWeb('keenable search objective', 3, {
      publishedAfter: '2026-01-01',
      objective: '  Find official API documentation for the search objective field.  '
    })

    expect(result).toEqual({
      success: true,
      data: {
        results: [
          {
            title: 'Keenable Docs',
            url: 'https://docs.keenable.ai/api-reference/search',
            snippet: 'Search endpoint documentation.',
            publishedAt: '2026-01-15'
          }
        ]
      }
    })
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('https://api.keenable.ai/v1/search/public')

    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).toEqual({
      query: 'keenable search objective',
      max_results: 3,
      snippet_max_length: 1200,
      published_after: '2026-01-01',
      objective: 'Find official API documentation for the search objective field.'
    })
  })

  it.each([
    { label: 'omitted', options: undefined },
    { label: 'null options', options: null as unknown as { objective?: string } },
    { label: 'empty string', options: { objective: '' } },
    { label: 'whitespace-only', options: { objective: '   \n\t  ' } }
  ])('leaves the Keenable search request unchanged when objective is $label', async ({ options }) => {
    vi.spyOn(ToolkitConfig, 'loadToolSettings').mockReturnValue({
      KEENABLE_API_KEY: ''
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ results: [] })
    )
    const tool = new KeenableTool()

    const baselineResult = await tool.searchWeb('leon assistant')
    const testResult = await tool.searchWeb('leon assistant', null, options)

    expect(baselineResult).toEqual({ success: true, data: { results: [] } })
    expect(testResult).toEqual({ success: true, data: { results: [] } })
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    const baselineBody = String(fetchSpy.mock.calls[0]?.[1]?.body)
    const testBody = String(fetchSpy.mock.calls[1]?.[1]?.body)
    expect(testBody).toBe(baselineBody)
    expect(JSON.parse(testBody)).not.toHaveProperty('objective')
  })

  it('rejects non-string or oversized objective values before dispatching', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const tool = new KeenableTool()

    const nonString = await tool.searchWeb('leon assistant', null, {
      objective: 123 as unknown as string
    })
    const oversized = await tool.searchWeb('leon assistant', null, {
      objective: 'x'.repeat(1001)
    })

    expect(nonString).toEqual({
      success: false,
      error: 'Use a string for objective.'
    })
    expect(oversized).toEqual({
      success: false,
      error: 'Keep objective within 1000 characters.'
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('exposes objective only in Keenable searchWeb and keeps other search_web schemas unchanged', () => {
    const keenableManifest = readSearchWebManifest('keenable')
    const validate = ajv.compile(toolManifestSchemaObject)

    expect(validate(keenableManifest)).toBe(true)

    const keenableSearchOptions = (
      keenableManifest.functions['searchWeb']?.parameters['properties'] as Record<string, {
        properties?: Record<string, unknown>
      }>
    )['options']?.properties
    expect(keenableSearchOptions).toHaveProperty('objective')
    expect(keenableSearchOptions?.['objective']).toMatchObject({
      type: 'string',
      maxLength: 1000
    })
    expect(hasPropertyKey(keenableManifest.functions['fetchUrl'], 'objective')).toBe(false)

    for (const otherToolId of ['hosted', 'grok', 'crawlberg']) {
      const otherManifest = readSearchWebManifest(otherToolId)
      expect(hasPropertyKey(otherManifest.functions, 'objective')).toBe(false)
    }
  })
})
