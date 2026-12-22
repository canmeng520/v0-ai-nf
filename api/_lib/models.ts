import { getOpenAIConfig, getAnthropicConfig, type UpstreamCtx } from "./upstream.js"

export type Provider = "openai" | "anthropic"

export interface ModelInfo {
  // Display provider is a free string (openai / anthropic / google / openrouter / …);
  // routing still uses the openai|anthropic `Provider` via getProvider().
  id: string
  provider: string
  context_window: number
}

/**
 * Static fallback list. Only used when NO upstream is configured, or every
 * upstream `/models` probe fails — the live list from the upstream is always
 * preferred so we expose exactly what the upstream actually supports.
 */
export const FALLBACK_MODELS: ModelInfo[] = [
  // OpenAI
  { id: "gpt-6.1-sol", provider: "openai", context_window: 400_000 },
  { id: "gpt-6.1-terra", provider: "openai", context_window: 400_000 },
  { id: "gpt-6-astra", provider: "openai", context_window: 400_000 },
  { id: "gpt-6-luna", provider: "openai", context_window: 400_000 },
  { id: "gpt-6-sol", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.6-luna", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.6-terra", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.6-sol", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.5", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.4", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.4-mini", provider: "openai", context_window: 400_000 },
  { id: "gpt-5.4-nano", provider: "openai", context_window: 400_000 },
  { id: "o3", provider: "openai", context_window: 200_000 },
  // Anthropic
  { id: "claude-fable-5-2", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-fable-5", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-opus-5-6", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-opus-5-5", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-sonnet-5-6", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-sonnet-5-5", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-opus-5", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-sonnet-5", provider: "anthropic", context_window: 1_000_000 },
  { id: "claude-haiku-5-5", provider: "anthropic", context_window: 200_000 },
  { id: "claude-haiku-4-5", provider: "anthropic", context_window: 200_000 },
]

const FALLBACK_MAP = new Map(FALLBACK_MODELS.map((m) => [m.id, m]))

/**
 * Claude models the Netlify AI Gateway serves directly but does NOT expose via
 * any list endpoint (`/v1/models` there returns only the OpenAI catalogue). We
 * add these when an Anthropic upstream is configured on Netlify yet the live
 * probe returns no Claude ids. Source: Netlify AI Gateway "models served
 * directly" list — update when Netlify adds/removes Claude models.
 */
const NETLIFY_DIRECT_ANTHROPIC = [
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
  "claude-haiku-5-5",
  "claude-opus-4-5",
  "claude-opus-4-5-20251101",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-opus-5-6",
  "claude-sonnet-4-5",
  "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
]

/**
 * OpenAI (GPT) models the Netlify AI Gateway serves directly but does NOT expose
 * via its `/v1/models` endpoint (that returns only third-party providers). We add
 * these when an OpenAI upstream is configured on Netlify yet the live probe
 * returns no OpenAI ids — same supplement pattern as NETLIFY_DIRECT_ANTHROPIC.
 * Update as OpenAI adds/removes models.
 */
const NETLIFY_DIRECT_OPENAI = [
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.6-sol",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "o3",
  // Image models — served via /v1/images/generations.
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
  "gpt-image-2",
  "gpt-image-1.5",
]

/**
 * Gemini models the Netlify AI Gateway serves (callable through the same
 * OpenAI-format /v1/chat/completions) but that no list endpoint we can reach
 * returns. Supplemented whenever the upstream is the Netlify gateway and no
 * Gemini ids came back live — from the site's own Gemini probe or, on the VPS,
 * via the site's /v1/models. Source: Netlify AI Gateway provider catalogue.
 */
const NETLIFY_DIRECT_GEMINI = [
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3.1-pro-preview-customtools",
  "gemini-3.1-flash-lite",
  "gemini-3-flash-preview",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  // Image-capable
  "gemini-nano-banana-3",
  "gemini-nano-banana-2.1",
  "gemini-3-pro-image",
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-lite-image",
  "gemini-2.5-flash-image",
]
const isGeminiId = (id: string) => /^gemini-/i.test(id)

/** Known gateway/provider path prefixes emitted by unified gateways (e.g. Vercel
 * returns `anthropic/claude-...`). We strip these so clients get clean ids that
 * route correctly back through this proxy. */
const PROVIDER_PREFIXES: Record<string, Provider | undefined> = {
  openai: "openai",
  anthropic: "anthropic",
  google: undefined,
  vertex: undefined,
  xai: undefined,
  mistral: undefined,
  cohere: undefined,
  groq: undefined,
  perplexity: undefined,
  bedrock: undefined,
  azure: "openai",
  deepseek: undefined,
}

/**
 * Optional client→upstream model renaming (sub2api's model mapping, env-sized):
 * `MODEL_MAP="gpt-4=gpt-5.4,claude-3-5-sonnet-20241022=claude-sonnet-5"` lets
 * old clients keep their configured names. Unmapped names pass through.
 *
 * Image models also lose a reseller suffix: new-api setups list one name per
 * billing mode (`gpt-image-2.6-flare-openai`, `…-openai-token`) and, with body
 * pass-through on, forward that name unmapped.
 */
let modelMapCache: { raw: string | undefined; map: Map<string, string> } | null = null
const RESELLER_SUFFIX = /-openai(?:-token)?$/i

export function applyModelMap(model: string): string {
  const raw = process.env.MODEL_MAP
  let out = model
  if (raw) {
    if (!modelMapCache || modelMapCache.raw !== raw) {
      const map = new Map<string, string>()
      for (const pair of raw.split(",")) {
        const eq = pair.indexOf("=")
        if (eq <= 0) continue
        const from = pair.slice(0, eq).trim()
        const to = pair.slice(eq + 1).trim()
        if (from && to) map.set(from, to)
      }
      modelMapCache = { raw, map }
    }
    out = modelMapCache.map.get(model) ?? model
  }
  return isImageModel(out) ? out.replace(RESELLER_SUFFIX, "") : out
}

/** Image-only models (gpt-image-*, dall-e-*), optionally `openai/`-prefixed. */
export function isImageModel(model: unknown): boolean {
  return typeof model === "string" && /^(openai\/)?(gpt-image|dall-e)/i.test(model)
}

/** 400 body for an image model sent to a non-image endpoint (chat/messages/responses/…). */
export function imageModelMisuse(model: string) {
  return {
    error: {
      message: `Model \`${model}\` is an image model; use POST /v1/images/generations or /v1/images/edits.`,
      type: "invalid_request_error",
      code: "image_model_wrong_endpoint",
    },
  }
}

export function getProvider(model: string): Provider {
  const clean = stripProviderPrefix(model).id
  const exact = FALLBACK_MAP.get(clean)
  if (exact) return exact.provider === "anthropic" ? "anthropic" : "openai"
  // Fallback by prefix
  if (/^claude/i.test(clean)) return "anthropic"
  if (/^(gpt-|o\d|chatgpt)/i.test(clean)) return "openai"
  // Default to OpenAI for unknown ids
  return "openai"
}

/**
 * The id a unified `provider/model` gateway expects, or null when a bare id's
 * vendor isn't known. Never guess: getProvider() defaults unknown ids to
 * "openai", and `openai/gemini-…` turns whatever made us fail over (a 429, a
 * 503) into a misleading "not a valid model ID".
 */
export function gatewayModelId(model: string): string | null {
  if (model.includes("/")) return model
  const known = FALLBACK_MAP.get(model)?.provider
  if (known === "openai" || known === "anthropic") return `${known}/${model}`
  if (/^claude/i.test(model)) return `anthropic/${model}`
  if (/^(gpt-|o\d|chatgpt|dall-e|text-embedding|omni-|codex-)/i.test(model)) return `openai/${model}`
  return null
}

/**
 * Answers report the model as the gateway routed it (`google/gemini-3.8-flash`,
 * `anthropic/claude-…`). Clients asked for — and are billed under — the bare
 * id, so a `vendor/` prefix the client didn't send is dropped from what we
 * return. Ids the client itself sent with a prefix (OpenRouter-style
 * `deepseek/…`) and dated snapshots (`gpt-5.4-nano-2026-03-17`) stay as they are.
 */
export function clientModelId(returned: unknown, requested?: string): unknown {
  if (typeof returned !== "string") return returned
  const slash = returned.indexOf("/")
  if (slash <= 0) return returned
  if (requested?.includes("/")) return returned
  const head = returned.slice(0, slash).toLowerCase()
  return head in PROVIDER_PREFIXES || head === "gemini" ? returned.slice(slash + 1) : returned
}

/** Split a leading `provider/` segment off a model id, if present. */
function stripProviderPrefix(id: string): { id: string; provider?: Provider } {
  const slash = id.indexOf("/")
  if (slash > 0) {
    const head = id.slice(0, slash).toLowerCase()
    if (head in PROVIDER_PREFIXES) {
      return { id: id.slice(slash + 1), provider: PROVIDER_PREFIXES[head] }
    }
  }
  return { id }
}

interface RawModel {
  id?: string
  name?: string
  [k: string]: unknown
}

/** One attempted `/models` request — captured so `?debug=1` can explain a miss. */
export interface ProbeDiag {
  source: string
  url: string
  auth: string
  status: number | null
  ok: boolean
  count: number
  error?: string
  bodySnippet?: string
}

/** Extract model ids from whatever list shape an upstream returns (OpenAI `data[]`,
 * Anthropic `data[]`, Gemini `models[].name`, or a bare array). */
function extractIds(json: unknown): string[] {
  const list: RawModel[] = Array.isArray(json)
    ? (json as RawModel[])
    : ((json as { data?: RawModel[]; models?: RawModel[] })?.data ??
        (json as { models?: RawModel[] })?.models ??
        [])
  if (!Array.isArray(list)) return []
  return list
    .map((m) => {
      if (typeof m === "string") return m
      let id = m?.id ?? m?.name
      if (typeof id !== "string") return undefined
      if (id.startsWith("models/")) id = id.slice("models/".length) // Gemini: "models/gemini-.."
      return id
    })
    .filter((id): id is string => Boolean(id))
}

/**
 * A place to look for a model catalogue. Different providers expose it at
 * different paths and want different auth, so each source spells that out.
 */
interface Source {
  name: string
  baseUrl: string
  headers: Record<string, string>
  /** Candidate list paths to try in order; first non-empty wins. */
  paths: string[]
  /** Absolute list URLs to use instead of `baseUrl + paths` (e.g. OpenRouter's
   * public catalogue, since the gateway itself can't enumerate it). */
  listUrls?: string[]
  /** Display provider for ids from this source (overridden by a `vendor/` prefix). */
  provider: string
  /** Keep the full `vendor/model` id (OpenRouter routes by it); default strips it. */
  keepPrefix?: boolean
  /** Vendors to skip (already covered by a direct source), by leading id segment. */
  skipVendors?: string[]
}

/**
 * GET one candidate URL. Follows Anthropic-style cursor pagination
 * (`has_more` + `last_id`) up to a few pages so large catalogues aren't truncated.
 */
async function probeUrl(source: string, url: string, headers: Record<string, string>): Promise<{ ids: string[]; diag: ProbeDiag }> {
  const auth = headers.authorization ? "bearer" : headers["x-api-key"] ? "x-api-key" : headers["x-goog-api-key"] ? "x-goog-api-key" : "none"
  const diag: ProbeDiag = { source, url, auth, status: null, ok: false, count: 0 }
  const ids: string[] = []
  let cursor: string | null = null
  try {
    for (let page = 0; page < 10; page++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 6000)
      const pagedUrl = cursor ? `${url}${url.includes("?") ? "&" : "?"}limit=1000&after_id=${encodeURIComponent(cursor)}` : url
      let res: Response
      try {
        // Some gateways (notably the Netlify AI Gateway) reject a GET whose
        // Content-Type isn't application/json — send it even though there's no body.
        res = await fetch(pagedUrl, {
          headers: { accept: "application/json", "content-type": "application/json", ...headers },
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
      diag.status = res.status
      diag.ok = res.ok
      const text = await res.text()
      if (!res.ok) {
        diag.bodySnippet = text.slice(0, 300)
        break
      }
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        diag.error = "non-JSON response"
        diag.bodySnippet = text.slice(0, 300)
        break
      }
      ids.push(...extractIds(json))
      const more = (json as { has_more?: boolean })?.has_more
      cursor = (json as { last_id?: string })?.last_id ?? null
      if (!more || !cursor) break
    }
  } catch (err) {
    diag.error = err instanceof Error ? err.message : String(err)
  }
  diag.count = ids.length
  return { ids, diag }
}

/** Build the provider-specific list-endpoint candidates for a base URL. */
function candidatePaths(baseUrl: string, kind: "openai" | "anthropic" | "gemini" | "openrouter"): string[] {
  const base = baseUrl.replace(/\/+$/, "")
  const hasV1 = /\/v1$/.test(base)
  if (kind === "gemini") return [`${base}/v1beta/models`, `${base}/v1/models`, `${base}/models`]
  return hasV1 ? [`${base}/models`, `${base}/v1/models`] : [`${base}/v1/models`, `${base}/models`]
}

/** Assemble every model source from the resolved upstreams + injected env vars. */
function buildSources(ctx: UpstreamCtx): Source[] {
  const openaiCfg = getOpenAIConfig(ctx)
  const anthropicCfg = getAnthropicConfig(ctx)
  const sources: Source[] = []

  if (openaiCfg.apiKey) {
    sources.push({
      name: "openai",
      baseUrl: openaiCfg.baseUrl,
      headers: { authorization: `Bearer ${openaiCfg.apiKey}` },
      paths: candidatePaths(openaiCfg.baseUrl, "openai"),
      provider: "openai",
    })
  }

  if (anthropicCfg.apiKey) {
    const headers: Record<string, string> = { "anthropic-version": "2023-06-01" }
    if (anthropicCfg.gateway) headers.authorization = `Bearer ${anthropicCfg.apiKey}`
    else headers["x-api-key"] = anthropicCfg.apiKey
    sources.push({
      name: "anthropic",
      baseUrl: anthropicCfg.baseUrl,
      headers,
      paths: candidatePaths(anthropicCfg.baseUrl, "anthropic"),
      provider: "anthropic",
    })
  }

  // Gemini — Netlify injects GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL.
  const geminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY
  const geminiBase = process.env.GOOGLE_GEMINI_BASE_URL ?? process.env.GOOGLE_VERTEX_BASE_URL
  if (geminiKey && geminiBase) {
    sources.push({
      name: "gemini",
      baseUrl: geminiBase,
      headers: { "x-goog-api-key": geminiKey },
      paths: candidatePaths(geminiBase, "gemini"),
      provider: "google",
    })
  }

  // OpenRouter — the gateway can't enumerate it, so pull OpenRouter's own public
  // catalogue, filtered to the Zero-Data-Retention subset Netlify actually routes
  // to. Ids keep their `vendor/model` form (the gateway routes by it). Skip
  // vendors already served directly to avoid near-duplicate listings.
  const orKey = process.env.OPENROUTER_API_KEY
  if (orKey) {
    sources.push({
      name: "openrouter",
      baseUrl: "https://openrouter.ai",
      headers: { authorization: `Bearer ${orKey}` },
      paths: [],
      listUrls: ["https://openrouter.ai/api/v1/models?zdr=true"],
      provider: "openrouter",
      keepPrefix: true,
      skipVendors: ["openai", "anthropic", "google", "google-vertex"],
    })
  }

  return sources
}

/**
 * Pull the live model catalogue from every configured upstream/provider
 * (OpenAI, Anthropic, Gemini, OpenRouter). Probes run in parallel; within a
 * source the first candidate path that returns ids wins. Duplicate list URLs
 * are probed once. Ids are de-duplicated; `vendor/` prefixes are stripped for
 * routing unless the source needs them. Returns `[]` when nothing responds so
 * the caller can fall back to the static list.
 */
export async function fetchUpstreamModels(
  ctx: UpstreamCtx = {},
): Promise<{ models: ModelInfo[]; probes: ProbeDiag[]; supplementedAnthropic: number; supplementedOpenAI: number; supplementedGemini: number }> {
  const sources = buildSources(ctx)
  const probedUrls = new Set<string>()

  const perSource = await Promise.all(
    sources.map(async (src) => {
      const diags: ProbeDiag[] = []
      for (const url of src.listUrls ?? src.paths) {
        if (probedUrls.has(url)) continue
        probedUrls.add(url)
        const { ids, diag } = await probeUrl(src.name, url, src.headers)
        diags.push(diag)
        if (ids.length > 0) return { src, ids, diags }
      }
      return { src, ids: [] as string[], diags }
    }),
  )

  const seen = new Set<string>()
  const models: ModelInfo[] = []
  const probes: ProbeDiag[] = []
  // Ids a Netlify-gateway source listed (a site's catalogue, this build's copy
  // of the Gemini set) and ids any other source listed (a custom OpenAI-compatible
  // upstream, or Gemini's own probe). The Gemini replacement prunes only ids the
  // gateway is the sole source of. Membership is recorded before de-duplication:
  // whichever source came first in the loop, a second source still counts.
  const gatewayIds = new Set<string>()
  const liveElsewhere = new Set<string>()
  for (const { src, ids, diags } of perSource) {
    probes.push(...diags)
    const viaGateway = src.baseUrl.includes("/.netlify/ai")
    for (const raw of ids) {
      const vendor = raw.includes("/") ? raw.slice(0, raw.indexOf("/")).toLowerCase() : ""
      if (src.skipVendors && vendor && src.skipVendors.includes(vendor)) continue
      const stripped = stripProviderPrefix(raw)
      const id = src.keepPrefix ? raw : stripped.id
      if (viaGateway) gatewayIds.add(id)
      else liveElsewhere.add(id)
      if (seen.has(id)) continue
      seen.add(id)
      // For kept-prefix ids (OpenRouter) the vendor segment is the truest provider label.
      // Bare gemini-* ids relayed through an OpenAI-format list are still Google's.
      const provider = src.keepPrefix && vendor ? vendor : (stripped.provider ?? (isGeminiId(id) ? "google" : src.provider))
      models.push({ id, provider, context_window: FALLBACK_MAP.get(id)?.context_window ?? 0 })
    }
  }

  // The Netlify AI Gateway serves Claude but exposes no Claude list endpoint, so
  // supplement from the curated set when an Anthropic upstream is configured yet
  // nothing Claude came back live.
  const hasAnthropicSource = sources.some((s) => s.name === "anthropic")
  const anthropicLive = models.some((m) => m.provider === "anthropic")
  const isNetlifyGateway =
    Boolean(process.env.NETLIFY_AI_GATEWAY_KEY) || sources.some((s) => s.baseUrl.includes("/.netlify/ai"))
  let supplementedAnthropic = 0
  if (hasAnthropicSource && !anthropicLive && isNetlifyGateway) {
    for (const id of NETLIFY_DIRECT_ANTHROPIC) {
      if (seen.has(id)) continue
      seen.add(id)
      models.push({ id, provider: "anthropic", context_window: FALLBACK_MAP.get(id)?.context_window ?? 200_000 })
      supplementedAnthropic++
    }
  }

  // Same for OpenAI: the Netlify gateway serves GPT but its list endpoint omits
  // them, so supplement from the curated set when an OpenAI upstream is configured
  // yet no OpenAI ids came back live.
  const hasOpenAISource = sources.some((s) => s.name === "openai")
  const openaiLive = models.some((m) => m.provider === "openai")
  let supplementedOpenAI = 0
  if (hasOpenAISource && !openaiLive && isNetlifyGateway) {
    for (const id of NETLIFY_DIRECT_OPENAI) {
      if (seen.has(id)) continue
      seen.add(id)
      models.push({ id, provider: "openai", context_window: FALLBACK_MAP.get(id)?.context_window ?? 400_000 })
      supplementedOpenAI++
    }
  }

  // Gemini goes through the same gateway. Its native list endpoint is not
  // reachable through the gateway, so unless Gemini's own list answered, the
  // curated set wins. Gemini ids relayed by another list (a site's /v1/models,
  // as the VPS sees it) are only that site build's copy of this set and go stale
  // between site deploys, so they are replaced rather than kept.
  let supplementedGemini = 0
  const geminiLive = perSource.some(({ src, ids }) => src.name === "gemini" && ids.length > 0)
  if (isNetlifyGateway && !geminiLive) {
    for (let i = models.length - 1; i >= 0; i--) {
      if (isGeminiId(models[i].id) && gatewayIds.has(models[i].id) && !liveElsewhere.has(models[i].id)) {
        seen.delete(models[i].id)
        models.splice(i, 1)
      }
    }
    for (const id of NETLIFY_DIRECT_GEMINI) {
      if (seen.has(id)) continue
      seen.add(id)
      models.push({ id, provider: "google", context_window: FALLBACK_MAP.get(id)?.context_window ?? 1_000_000 })
      supplementedGemini++
    }
  }

  return { models, probes, supplementedAnthropic, supplementedOpenAI, supplementedGemini }
}

/**
 * Whether `?debug=1` on /v1/models is honored. Off by default because the debug
 * block reveals upstream base URLs/hosts (the channel). Set ALLOW_MODELS_DEBUG=1
 * to enable it for operator diagnosis.
 */
export function debugEnabled(): boolean {
  return process.env.ALLOW_MODELS_DEBUG === "1" || process.env.ALLOW_MODELS_DEBUG === "true"
}

/** Which credential/base-URL env vars are present + the resolved bases (no secrets). */
export function envDiag(ctx: UpstreamCtx) {
  const has = (n: string) => Boolean(process.env[n])
  return {
    resolvedOpenAIBase: getOpenAIConfig(ctx).baseUrl,
    resolvedAnthropicBase: getAnthropicConfig(ctx).baseUrl,
    geminiBase: process.env.GOOGLE_GEMINI_BASE_URL ?? process.env.GOOGLE_VERTEX_BASE_URL ?? null,
    openrouterBase: process.env.OPENROUTER_BASE_URL ?? null,
    netlifyGatewayBase: process.env.NETLIFY_AI_GATEWAY_BASE_URL ?? null,
    keys: {
      AI_INTEGRATIONS_OPENAI: has("AI_INTEGRATIONS_OPENAI_API_KEY"),
      AI_INTEGRATIONS_ANTHROPIC: has("AI_INTEGRATIONS_ANTHROPIC_API_KEY"),
      OPENAI_API_KEY: has("OPENAI_API_KEY"),
      OPENAI_BASE_URL: has("OPENAI_BASE_URL"),
      ANTHROPIC_API_KEY: has("ANTHROPIC_API_KEY"),
      ANTHROPIC_BASE_URL: has("ANTHROPIC_BASE_URL"),
      GEMINI_API_KEY: has("GEMINI_API_KEY") || has("GOOGLE_API_KEY"),
      OPENROUTER_API_KEY: has("OPENROUTER_API_KEY"),
      NETLIFY_AI_GATEWAY_KEY: has("NETLIFY_AI_GATEWAY_KEY"),
    },
  }
}

/**
 * OpenAI-compatible `/v1/models` payload, sourced live from every configured
 * provider. When `debug` is set the payload carries a `_debug` block explaining
 * every probe attempt (source, URL, status, error) plus which env vars are
 * present, so an incomplete list can be diagnosed against the real upstream.
 */
export async function listModels(ctx: UpstreamCtx = {}, opts: { debug?: boolean } = {}) {
  const { models: fetched, probes, supplementedAnthropic, supplementedOpenAI, supplementedGemini } = await fetchUpstreamModels(ctx)
  const usedFallback = fetched.length === 0
  const models = usedFallback ? FALLBACK_MODELS : fetched
  const data = models.map((m) => ({
    id: m.id,
    object: "model" as const,
    created: 0,
    owned_by: m.provider,
    provider: m.provider,
    ...(m.context_window ? { context_window: m.context_window } : {}),
  }))
  if (!opts.debug) return { data }
  return { data, _debug: { usedFallback, count: data.length, supplementedAnthropic, supplementedOpenAI, supplementedGemini, probes, env: envDiag(ctx) } }
}
