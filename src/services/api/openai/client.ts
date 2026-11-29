import OpenAI from 'openai'
import { openaiAdapter } from 'src/services/providerUsage/adapters/openai.js'
import { updateProviderBuckets } from 'src/services/providerUsage/store.js'
import { getProxyFetchOptions } from 'src/utils/proxy.js'

/**
 * Environment variables:
 *
 * OPENAI_API_KEY: Required. API key for the default OpenAI-compatible endpoint.
 * OPENAI_BASE_URL: Recommended. Base URL for the default endpoint (e.g. http://localhost:11434/v1).
 * OPENAI_ORG_ID: Optional. Organization ID.
 * OPENAI_PROJECT_ID: Optional. Project ID.
 *
 * Optional second endpoint (per-model routing) so `/model` can switch
 * providers without touching global config:
 *
 * OPENAI_DIRECT_BASE_URL / OPENAI_DIRECT_API_KEY: alternate endpoint.
 * OPENAI_DIRECT_MODELS: comma-separated model IDs that route to the alternate
 *   endpoint. Everything else keeps using OPENAI_BASE_URL. Match is exact and
 *   case-insensitive on the final dispatched model name.
 */

const cachedClients = new Map<string, OpenAI>()

/** Resolve the endpoint for a dispatched model (per-model alternate routing). */
function resolveEndpoint(model?: string): {
  apiKey: string
  baseURL?: string
} {
  const directBaseURL = process.env.OPENAI_DIRECT_BASE_URL
  const directApiKey = process.env.OPENAI_DIRECT_API_KEY
  if (model && directBaseURL && directApiKey) {
    const directModels = (process.env.OPENAI_DIRECT_MODELS ?? '')
      .split(',')
      .map(m => m.trim().toLowerCase())
      .filter(Boolean)
    if (directModels.includes(model.toLowerCase())) {
      return { apiKey: directApiKey, baseURL: directBaseURL }
    }
  }
  return {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseURL: process.env.OPENAI_BASE_URL,
  }
}

/**
 * Wrap a fetch so that every response's rate-limit headers are fed into the
 * provider usage store. Errors in parsing must never break the request.
 *
 * The cast to `typeof fetch` is safe: OpenAI SDK only calls the function form,
 * not the static `preconnect` method that Bun/Node's `fetch` type declares.
 */
function wrapFetchForUsage(base: typeof fetch): typeof fetch {
  const wrapped = async (
    ...args: Parameters<typeof fetch>
  ): Promise<Response> => {
    const res = await base(...args)
    try {
      updateProviderBuckets('openai', openaiAdapter.parseHeaders(res.headers))
    } catch {
      // Ignore — usage tracking must not affect the request path.
    }
    return res
  }
  return wrapped as unknown as typeof fetch
}

export function getOpenAIClient(options?: {
  maxRetries?: number
  fetchOverride?: typeof fetch
  source?: string
  /** Final dispatched model name; selects the per-model endpoint when set. */
  model?: string
}): OpenAI {
  const { apiKey, baseURL } = resolveEndpoint(options?.model)
  const cacheKey = `${baseURL ?? ''}|${apiKey}`

  if (!options?.fetchOverride) {
    const cached = cachedClients.get(cacheKey)
    if (cached) return cached
  }

  const baseFetch = options?.fetchOverride ?? (globalThis.fetch as typeof fetch)
  const wrappedFetch = wrapFetchForUsage(baseFetch)

  const client = new OpenAI({
    apiKey,
    ...(baseURL && { baseURL }),
    maxRetries: options?.maxRetries ?? 0,
    timeout: parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    ...(process.env.OPENAI_ORG_ID && {
      organization: process.env.OPENAI_ORG_ID,
    }),
    ...(process.env.OPENAI_PROJECT_ID && {
      project: process.env.OPENAI_PROJECT_ID,
    }),
    fetchOptions: getProxyFetchOptions({ forAnthropicAPI: false }),
    fetch: wrappedFetch,
  })

  if (!options?.fetchOverride) {
    cachedClients.set(cacheKey, client)
  }

  return client
}

/** Clear cached clients (useful when env vars change). */
export function clearOpenAIClientCache(): void {
  cachedClients.clear()
}
