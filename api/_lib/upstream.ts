import { fetch as undiciFetch } from "undici"
import { redactUrls, redactDeep, describeFetchError } from "./redact.js"
import { logger } from "./logger.js"
import { pickDispatcher, proxyPoolSize } from "./proxy-pool.js"
import { poolHeaders } from "./request-context.js"

/** Host for logging (server-side only; safe to include the real host). */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return "?"
  }
}

/**
 * All upstream requests go through this single choke point. The dispatcher is a
 * shared keep-alive pool (Node's built-in fetch drops idle sockets after ~4s,
 * causing reconnect churn / transient ECONNRESETs) — or, when `UPSTREAM_PROXIES`
 * is set, a rotating HTTP-proxy from the pool so the upstream sees many source
 * IPs. Rotation is per call, so a retry lands on the next proxy automatically.
 * undici's Response is the same implementation Node's global fetch uses, so the
 * cast is safe.
 */
async function upstreamFetch(url: string, init: RequestInit): Promise<Response> {
  const { dispatcher, label } = pickDispatcher(url)
  if (proxyPoolSize() > 0) logger.debug({ egress: label, host: hostOf(url) }, "upstream egress")
  const extra = poolHeaders(url)
  if (Object.keys(extra).length) {
    const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0])
    for (const [k, v] of Object.entries(extra)) headers.set(k, v)
    init = { ...init, headers }
  }
  const res = (await undiciFetch(url, { ...(init as object), dispatcher } as never)) as unknown as Response
  return res.status === 400 ? unmaskGatewayFallback(res, url) : res
}

/**
 * When Google errors on a `gemini-*` call (rate limit, overload), the Netlify
 * gateway retries it as `openai/<model>` and answers 400 "openai/gemini-… is
 * not a valid model ID". The same request succeeds a moment later, so turn
 * that 400 back into a 503: every retry and failover path then treats it as
 * the transient it is instead of forwarding a misleading client error.
 */
async function unmaskGatewayFallback(res: Response, url: string): Promise<Response> {
  const text = await res.text().catch(() => "")
  const masked = /openai\/gemini-[\w.-]+ is not a valid model ID/i.test(text)
  if (masked) logger.warn({ host: hostOf(url) }, "gateway gemini fallback 400 — retrying as 503")
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(text, { status: masked ? 503 : 400, statusText: masked ? "Service Unavailable" : res.statusText, headers })
}

const VERCEL_GATEWAY_BASE = "https://ai-gateway.vercel.sh"

export interface UpstreamConfig {
  baseUrl: string
  apiKey: string
  /** True when the upstream is a multi-provider AI Gateway (Vercel / Netlify).
   * In this mode model ids are sent as `provider/model` and Bearer auth is used. */
  gateway: boolean
  /** Human-readable origin name (used in error messages and logs). */
  origin: "openai" | "anthropic" | "vercel-ai-gateway" | "netlify-ai-gateway"
  /** True only when the base URL is the official provider host
   * (api.openai.com / api.anthropic.com). Non-native upstreams (gateways,
   * distributors, custom bases) often reject beta/unknown request fields, so
   * those get sanitized before forwarding. */
  native: boolean
}

function trimSlash(s: string) {
  return s.replace(/\/+$/, "")
}

/** Does `baseUrl` point at the provider's official API host? */
function isNativeHost(baseUrl: string, provider: "openai" | "anthropic"): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return provider === "openai"
      ? /(^|\.)api\.openai\.com$/.test(host)
      : /(^|\.)api\.anthropic\.com$/.test(host)
  } catch {
    return false
  }
}

/** Per-request context the upstream resolver needs (currently just the
 * `x-vercel-oidc-token` request header that Vercel injects on each
 * function invocation). */
export interface UpstreamCtx {
  oidcToken?: string
}

/** Pull the OIDC token Vercel attaches to each function invocation. In
 * Functions runtime this lives ONLY on the request header, NOT in env. */
export function readOidcToken(req: {
  headers: Record<string, unknown> | NodeJS.Dict<string | string[]>
}): string {
  const headers = req.headers as Record<string, string | string[] | undefined>
  const raw = headers["x-vercel-oidc-token"]
  if (!raw) return ""
  return Array.isArray(raw) ? (raw[0] ?? "") : raw
}

/**
 * Resolve the multi-provider gateway credential + base URL. Order of preference:
 *   1. `AI_GATEWAY_API_KEY` (Vercel, explicit)
 *   2. `NETLIFY_AI_GATEWAY_KEY` + `NETLIFY_AI_GATEWAY_BASE_URL` (Netlify, always injected on AI-enabled sites)
 *   3. `VERCEL_OIDC_TOKEN` env var (build/dev only)
 *   4. `x-vercel-oidc-token` request header (Vercel Functions runtime, zero-config)
 *
 * The Vercel gateway and the OIDC token both target `ai-gateway.vercel.sh`.
 * Netlify injects its own gateway base URL, so the key MUST travel with that
 * URL — never with the Vercel default. Returns null when no gateway is available.
 */
function resolveGateway(ctx: UpstreamCtx): { baseUrl: string; apiKey: string; origin: UpstreamConfig["origin"] } | null {
  const vercelKey = process.env.AI_GATEWAY_API_KEY
  if (vercelKey) {
    return { baseUrl: VERCEL_GATEWAY_BASE, apiKey: vercelKey, origin: "vercel-ai-gateway" }
  }
  const netlifyKey = process.env.NETLIFY_AI_GATEWAY_KEY
  // Netlify injects the gateway URL as NETLIFY_AI_GATEWAY_URL (the docs' name);
  // accept the older *_BASE_URL too for safety.
  const netlifyBase = process.env.NETLIFY_AI_GATEWAY_URL ?? process.env.NETLIFY_AI_GATEWAY_BASE_URL
  if (netlifyKey && netlifyBase) {
    return { baseUrl: trimSlash(netlifyBase), apiKey: netlifyKey, origin: "netlify-ai-gateway" }
  }
  const oidc = process.env.VERCEL_OIDC_TOKEN ?? ctx.oidcToken
  if (oidc) {
    return { baseUrl: VERCEL_GATEWAY_BASE, apiKey: oidc, origin: "vercel-ai-gateway" }
  }
  return null
}

/**
 * Resolve the OpenAI-format upstream. Order: explicit override → platform-injected → gateway fallback.
 *
 * The key and the base URL are always taken from the SAME source so a gateway
 * key is never sent to `api.openai.com` (and vice versa):
 *   1. `AI_INTEGRATIONS_OPENAI_*` (v0-injected pair)
 *   2. `OPENAI_API_KEY` + `OPENAI_BASE_URL` (standard SDK vars; Netlify injects both on AI-enabled sites)
 *   3. gateway (`/v1` suffix; models sent as `provider/model`)
 */
export function getOpenAIConfigChain(ctx: UpstreamCtx = {}): UpstreamConfig[] {
  const chain: UpstreamConfig[] = []
  const v0Key = process.env.AI_INTEGRATIONS_OPENAI_API_KEY
  if (v0Key) {
    const baseUrl = trimSlash(process.env.AI_INTEGRATIONS_OPENAI_BASE_URL ?? "https://api.openai.com/v1")
    chain.push({ baseUrl, apiKey: v0Key, gateway: false, origin: "openai", native: isNativeHost(baseUrl, "openai") })
  }
  const sdkKey = process.env.OPENAI_API_KEY
  if (sdkKey) {
    // Netlify's injected OPENAI_BASE_URL is a per-provider, OpenAI-compatible
    // endpoint: plain model ids, Bearer auth. So it is a DIRECT upstream, not a
    // `provider/model` unified gateway — gateway stays false.
    const baseUrl = trimSlash(process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")
    chain.push({ baseUrl, apiKey: sdkKey, gateway: false, origin: "openai", native: isNativeHost(baseUrl, "openai") })
  }
  const gw = resolveGateway(ctx)
  if (gw) {
    chain.push({ baseUrl: `${gw.baseUrl}/v1`, apiKey: gw.apiKey, gateway: true, origin: gw.origin, native: false })
  }
  if (chain.length === 0) {
    chain.push({ baseUrl: "https://api.openai.com/v1", apiKey: "", gateway: false, origin: "openai", native: true })
  }
  return finalizeChain(chain)
}

export function getOpenAIConfig(ctx: UpstreamCtx = {}): UpstreamConfig {
  return getOpenAIConfigChain(ctx)[0]
}

/**
 * Resolve the Anthropic-format upstream. Same override → platform → gateway order.
 *   1. `AI_INTEGRATIONS_ANTHROPIC_*` (v0-injected pair)
 *   2. `ANTHROPIC_API_KEY` + `ANTHROPIC_BASE_URL` (standard SDK vars; Netlify injects both)
 *   3. gateway (no `/v1` suffix — the Messages route appends `/v1/messages`)
 */
export function getAnthropicConfigChain(ctx: UpstreamCtx = {}): UpstreamConfig[] {
  const chain: UpstreamConfig[] = []
  const v0Key = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY
  if (v0Key) {
    const baseUrl = trimSlash(process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL ?? "https://api.anthropic.com")
    chain.push({ baseUrl, apiKey: v0Key, gateway: false, origin: "anthropic", native: isNativeHost(baseUrl, "anthropic") })
  }
  const sdkKey = process.env.ANTHROPIC_API_KEY
  if (sdkKey) {
    // Netlify's injected ANTHROPIC_BASE_URL speaks the native Anthropic protocol
    // (x-api-key, /v1/messages) — a direct upstream, not a unified gateway.
    const baseUrl = trimSlash(process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com")
    chain.push({ baseUrl, apiKey: sdkKey, gateway: false, origin: "anthropic", native: isNativeHost(baseUrl, "anthropic") })
  }
  const gw = resolveGateway(ctx)
  if (gw) {
    chain.push({ baseUrl: gw.baseUrl, apiKey: gw.apiKey, gateway: true, origin: gw.origin, native: false })
  }
  if (chain.length === 0) {
    chain.push({ baseUrl: "https://api.anthropic.com", apiKey: "", gateway: false, origin: "anthropic", native: true })
  }
  return finalizeChain(chain)
}

export function getAnthropicConfig(ctx: UpstreamCtx = {}): UpstreamConfig {
  return getAnthropicConfigChain(ctx)[0]
}

/**
 * Dedupe a credential chain (same baseUrl+key resolved via two env routes) and
 * honor `UPSTREAM_FAILOVER=0`, which pins behavior to the primary upstream only.
 * The chain is the failover order: when the primary exhausts its retry budget
 * on a failover-worthy error, forward.ts advances to the next entry — the same
 * account-switching idea sub2api uses, adapted to our credential resolution.
 */
function finalizeChain(chain: UpstreamConfig[]): UpstreamConfig[] {
  const seen = new Set<string>()
  const out = chain.filter((c) => {
    const k = `${c.baseUrl}|${c.apiKey}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  if (process.env.UPSTREAM_FAILOVER === "0" || process.env.UPSTREAM_FAILOVER === "false") {
    return out.slice(0, 1)
  }
  return out
}

/**
 * Top-level Anthropic Messages fields that only the official API accepts. Strict
 * non-native upstreams (gateways, distributors) reject unknown fields with
 * `400 ... Extra inputs are not permitted`, so we drop these before forwarding
 * to a non-native upstream. Extend as new beta fields surface.
 */
const NON_NATIVE_UNSUPPORTED_FIELDS = ["context_management"] as const

/**
 * Return a copy of an Anthropic Messages body safe to send to `cfg`. Native
 * Anthropic gets the body untouched; non-native upstreams get beta-only fields
 * stripped so a newer client (e.g. one sending `context_management`) doesn't
 * hard-fail against an upstream that hasn't added those fields yet.
 */
export function sanitizeAnthropicBody<T extends Record<string, unknown>>(body: T, cfg: UpstreamConfig): T {
  if (cfg.native) return body
  let out: T | null = null
  for (const field of NON_NATIVE_UNSUPPORTED_FIELDS) {
    if (field in body) {
      out = out ?? { ...body }
      delete (out as Record<string, unknown>)[field]
    }
  }
  // Nested beta field: newer SDKs (Kilo Code 7.8 / @ai-sdk/anthropic) send
  // thinking.block_binding, which the gateway refuses ("thinking.adaptive.
  // block_binding: Extra inputs are not permitted"). It only tunes how a
  // mismatched thinking prefix is handled, so dropping it is safe.
  const thinking = body.thinking as Record<string, unknown> | undefined
  if (thinking && typeof thinking === "object" && "block_binding" in thinking) {
    const { block_binding: _drop, ...rest } = thinking
    out = out ?? { ...body }
    ;(out as Record<string, unknown>).thinking = rest
  }
  return out ?? body
}

/** Transient upstream statuses worth retrying before any bytes reach the client.
 * 529 is Anthropic's overloaded_error — transient by definition. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529])
/** Cap any single backoff so retries can't blow the serverless function's time limit. */
const MAX_RETRY_WAIT_MS = 2000

/** The account pool marks a failure it has already retried across every account
 * and exit (and waited on) with `x-pool-final: 1`. Retrying it here only makes the
 * client wait another pool round for the same answer, so forward it at once. */
function isPoolFinal(res: Response): boolean {
  return res.headers.get("x-pool-final") === "1"
}

/**
 * How many times to retry a 403 before forwarding it. A 403 is usually a hard
 * error, BUT some gateways (notably the Netlify AI Gateway under bursty load)
 * return 403 from a short-lived account protection window that clears in a
 * couple seconds. Retrying a bounded number of times with backoff absorbs those
 * without masking a genuinely-forbidden request for long. Env `RETRY_403_MAX`
 * (default 2; 0 disables). */
function retry403Max(): number {
  const v = Number(process.env.RETRY_403_MAX)
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 2
}

/** Is a 403 currently eligible for another retry given how many we've done? */
function shouldRetry403(status: number, forbiddenHits: number): boolean {
  return status === 403 && forbiddenHits <= retry403Max()
}
/** Abort a request that hasn't produced RESPONSE HEADERS within this window and
 * retry it — turns a hung gateway→provider connection into a fast retry instead
 * of a request that hangs until the function times out. Cleared the moment
 * headers arrive, so a legitimately slow stream/generation is never cut. */
const RESPONSE_TIMEOUT_MS = 30_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Backoff for one attempt (with jitter to de-sync concurrent retries). For 429
 * honor `Retry-After` (secs or HTTP-date), capped. */
function backoffMs(res: Response, attempt: number): number {
  const jitter = Math.floor(Math.random() * 150)
  if (res.status === 429) {
    const h = res.headers.get("retry-after")
    if (h) {
      const secs = Number(h)
      if (Number.isFinite(secs)) return Math.min(Math.max(0, secs) * 1000, MAX_RETRY_WAIT_MS)
      const when = Date.parse(h)
      if (!Number.isNaN(when)) return Math.min(Math.max(0, when - Date.now()), MAX_RETRY_WAIT_MS)
    }
    return Math.min(500 * (attempt + 1) + jitter, MAX_RETRY_WAIT_MS)
  }
  if (res.status === 403) {
    // A protection-window 403 needs a beat to clear; back off a bit harder.
    return Math.min(800 * (attempt + 1) + jitter, 2500)
  }
  return Math.min(300 * (attempt + 1) + jitter, MAX_RETRY_WAIT_MS)
}

/** Thrown when the request to the upstream itself never completed (network
 * error / hang) after all retries — distinct from the upstream returning an
 * error response. Lets the error handlers reply 502 with a clear, retryable
 * message instead of a generic 500, and tells us the failing hop is
 * us↔gateway (not gateway↔provider). */
export class UpstreamUnreachableError extends Error {
  readonly attempts: number
  constructor(message: string, attempts: number) {
    super(message)
    this.name = "UpstreamUnreachableError"
    this.attempts = attempts
  }
}

/**
 * `fetch` for the initial upstream request with retry on TRANSIENT failures
 * (network throw like "fetch failed", a 5xx, a 429 rate-limit, or a pre-response
 * hang) — these happen at the gateway→provider hop before any response is
 * produced, so retrying is safe: no tokens were generated, nothing was streamed
 * to the client. Each attempt is aborted if no response headers arrive within
 * RESPONSE_TIMEOUT_MS, then retried. 429 honors `Retry-After` (bounded). 4xx
 * other than 429 (bad model, auth, invalid request) is NOT retried. Only use
 * this for the first request; never retry once a stream has started.
 */
export async function fetchUpstream(
  url: string,
  init: RequestInit,
  retries = 4,
  firstByteMs = RESPONSE_TIMEOUT_MS,
  opts: { noReplay?: boolean } = {},
): Promise<Response> {
  const host = hostOf(url)
  let lastErr: unknown
  let forbiddenHits = 0
  for (let attempt = 0; ; attempt++) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error("upstream response timeout")), firstByteMs)
    const t0 = Date.now()
    try {
      const res = await upstreamFetch(url, { ...init, signal: ac.signal })
      // Headers received — stop the timer so a slow stream/generation body is
      // never cut, and hand the response to the caller.
      clearTimeout(timer)
      if (RETRYABLE_STATUS.has(res.status) && attempt < retries && !isPoolFinal(res)) {
        logger.warn({ host, status: res.status, attempt, ms: Date.now() - t0 }, "upstream retryable status")
        await delay(backoffMs(res, attempt))
        continue
      }
      // Bounded retry for a protection-window 403 (see retry403Max()). Not for a
      // no-replay call: a billable POST may already have been accepted upstream,
      // and the 403 branch would otherwise send it two more times.
      if (res.status === 403 && !opts.noReplay && shouldRetry403(res.status, ++forbiddenHits)) {
        logger.warn({ host, status: 403, hit: forbiddenHits, ms: Date.now() - t0 }, "upstream 403 — retrying")
        void res.body?.cancel().catch(() => {})
        await delay(backoffMs(res, forbiddenHits - 1))
        continue
      }
      return res
    } catch (err) {
      clearTimeout(timer)
      lastErr = err
      logger.warn({ host, attempt, ms: Date.now() - t0, err: describeFetchError(err) }, "upstream attempt failed")
      if (attempt < retries) {
        await delay(Math.min(300 * (attempt + 1) + Math.floor(Math.random() * 150), MAX_RETRY_WAIT_MS))
        continue
      }
      throw new UpstreamUnreachableError(
        `upstream unreachable after ${retries + 1} attempts: ${describeFetchError(lastErr)}`,
        retries + 1,
      )
    }
  }
}

/** Is this status one we treat as a transient, retryable upstream failure? */
export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status)
}

export interface RideOutResult {
  res: Response | null
  attempts: number
  elapsedMs: number
  /** describeFetchError of the last failure (network throw or retryable status). */
  lastError?: string
}

/**
 * Keep hitting the upstream until it yields a usable (ok + body) response, a
 * NON-retryable status (e.g. 4xx — hand it back so the caller forwards it), or
 * `deadlineMs` elapses. Never throws and never gives up early on transient
 * failures — this is what lets a streaming caller ride out a multi-second
 * gateway/provider outage behind a heartbeat instead of surfacing a 500.
 * Returns the Response in `res`, or `res: null` if it kept failing transiently
 * past the deadline, along with attempt/elapsed/lastError diagnostics.
 */
/** A sustained 429 is account-level rate limiting, not a recoverable blip. Retry
 * only a few times for transient spikes, then FORWARD the 429 to the client
 * (with its Retry-After) so it can back off / fail over — far better than burning
 * the whole deadline and returning a less-actionable 502. */
const MAX_429_RETRIES = 2

export async function fetchUpstreamUntil(
  url: string,
  init: RequestInit,
  deadlineMs: number,
  firstByteMs = RESPONSE_TIMEOUT_MS,
): Promise<RideOutResult> {
  const host = hostOf(url)
  const start = Date.now()
  let lastError: string | undefined
  let attempts = 0
  let rateLimitHits = 0
  let forbiddenHits = 0
  // Last retryable HTTP response (429/5xx/403) kept so we can forward it on
  // give-up instead of throwing a generic 502. Only network throws leave null.
  let lastRetryableRes: Response | null = null
  const supersede = (res: Response | null) => {
    if (lastRetryableRes && lastRetryableRes !== res) {
      try {
        void lastRetryableRes.body?.cancel()
      } catch {
        /* ignore */
      }
    }
    lastRetryableRes = res
  }
  for (let attempt = 0; ; attempt++) {
    attempts = attempt + 1
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error("upstream response timeout")), firstByteMs)
    const t0 = Date.now()
    try {
      const res = await upstreamFetch(url, { ...init, signal: ac.signal })
      clearTimeout(timer)
      if (res.ok && res.body) return { res, attempts, elapsedMs: Date.now() - start }
      // Protection-window 403: retry a bounded number of times, else forward it.
      if (res.status === 403) {
        if (!shouldRetry403(res.status, ++forbiddenHits)) {
          supersede(res)
          return { res: lastRetryableRes, attempts, elapsedMs: Date.now() - start, lastError: "status 403" }
        }
        lastError = "status 403"
        logger.warn({ host, status: 403, hit: forbiddenHits, ms: Date.now() - t0 }, "upstream 403 — retrying")
        supersede(res)
        if (Date.now() - start >= deadlineMs) return { res: lastRetryableRes, attempts, elapsedMs: Date.now() - start, lastError }
        await delay(backoffMs(res, forbiddenHits - 1))
        continue
      }
      if (!RETRYABLE_STATUS.has(res.status)) return { res, attempts, elapsedMs: Date.now() - start } // other 4xx → forward
      if (isPoolFinal(res)) return { res, attempts, elapsedMs: Date.now() - start, lastError: `status ${res.status}` }
      lastError = `status ${res.status}`
      logger.warn({ host, status: res.status, attempt, ms: Date.now() - t0 }, "upstream retryable status")
      supersede(res)
      if (res.status === 429 && ++rateLimitHits > MAX_429_RETRIES) {
        // Sustained rate limit — stop retrying, forward the 429 as-is.
        return { res: lastRetryableRes, attempts, elapsedMs: Date.now() - start, lastError }
      }
    } catch (err) {
      clearTimeout(timer)
      lastError = describeFetchError(err)
      logger.warn({ host, attempt, ms: Date.now() - t0, err: lastError }, "upstream attempt failed")
    }
    if (Date.now() - start >= deadlineMs) {
      // Forward the last 429/5xx if we have one; only pure network failures give null.
      return { res: lastRetryableRes, attempts, elapsedMs: Date.now() - start, lastError }
    }
    await delay(Math.min(700 * (attempt + 1) + Math.floor(Math.random() * 400), 2500))
  }
}

/**
 * Read a SUCCESSFUL (2xx) upstream response body as JSON. Some gateways answer an
 * unknown model with `200 OK` + an HTML error page; a bare `res.json()` then throws
 * `Unexpected token '<'`, which surfaces to the client as a confusing 500. Guard it
 * so a non-JSON body becomes a clean, redacted 502 instead.
 */
export async function readUpstreamJson(res: Response): Promise<unknown> {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new UpstreamUnreachableError(`upstream returned a non-JSON response (status ${res.status})`, 0)
  }
}

/** Pull just message/type/code out of whatever error shape the upstream sent,
 * dropping every other field (user_id, request_id, provider, org, …) so no
 * channel/account metadata is forwarded. The message is URL/host-redacted. */
function buildErrorBody(json: unknown, raw: string): { error: { message: string; type: string; code?: unknown } } {
  const root = (json ?? {}) as Record<string, unknown>
  const inner = (root.error && typeof root.error === "object" ? (root.error as Record<string, unknown>) : root) as Record<
    string,
    unknown
  >
  const rawMessage =
    (typeof inner.message === "string" && inner.message) ||
    (typeof root.message === "string" && root.message) ||
    raw ||
    "upstream error"
  const type = (typeof inner.type === "string" && inner.type) || (typeof root.type === "string" && root.type) || "upstream_error"
  const code = inner.code ?? root.code
  const error: { message: string; type: string; code?: unknown } = { message: redactUrls(String(rawMessage)), type: String(type) }
  if (code !== undefined) error.code = code
  return { error }
}

/**
 * Read an upstream error response safely (text first, then optional JSON parse)
 * and return a sanitized `body` safe to forward: only message/type/code, with
 * URLs/hosts redacted from the message. `raw` is kept (also redacted) for
 * server-side logging only — do NOT send it to the client.
 */
export async function readUpstreamError(
  response: Response,
): Promise<{ status: number; raw: string; body: { error: { message: string; type: string; code?: unknown } } }> {
  let raw = ""
  try {
    raw = await response.text()
  } catch {
    raw = ""
  }
  let json: unknown
  if (raw) {
    try {
      json = JSON.parse(raw)
    } catch {
      json = undefined
    }
  }
  return { status: response.status, raw: redactUrls(raw), body: buildErrorBody(json, raw) }
}
