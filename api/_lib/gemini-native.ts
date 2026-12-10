/**
 * Native Gemini API calls, for what the OpenAI-compatible surface can't carry.
 *
 * The chat pipeline reaches Gemini through Google's OpenAI-compatible endpoint,
 * whose `extra_body.google` only knows thinking_config and cached_content:
 * `image_config`, `generation_config` and `aspect_ratio` are refused ("no such
 * field") and `size` is ignored (gemini-nano-banana-3, 2026-12-10). So image
 * settings (generationConfig.imageConfig: aspectRatio, imageSize 2K/4K/8K, …)
 * and built-in tools (googleSearch, …) only work on the native API. Requests
 * that carry them go there instead:
 *
 *  - Netlify site: the platform injects GOOGLE_GEMINI_BASE_URL + GEMINI_API_KEY.
 *    `/v1/gemini/<native path>` (netlify/functions/gateway.mts) relays to it.
 *  - Self-hosted in front of the account pool (OPENAI_BASE_URL ending in
 *    /.netlify/ai): the pool's `/v1/gemini/…`, i.e. that site relay. The pool
 *    runs generateContent there as a background job, so a slow 4K/8K image
 *    outlasts the ~30 s site function limit.
 *
 * Sites deployed before the relay existed answer 404 "Not found: POST
 * /v1/gemini/…"; callers then fall back to the chat conversion, which serves
 * the request without those settings.
 *
 * GEMINI_NATIVE: "auto" (default; only requests that need it), "images" (every
 * Gemini image-model request), "off".
 */
import type { Request as ExpressRequest, Response as ExpressResponse } from "express"
import { fetchUpstream } from "./upstream.js"
import { applyModelMap } from "./models.js"
import { offloadNativeParts } from "./media-offload.js"
import { handleGeminiNativePassthrough } from "./routes/passthrough.js"
import { logger } from "./logger.js"

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>

const trimSlash = (s: string) => s.replace(/\/+$/, "")
const mode = () => (process.env.GEMINI_NATIVE || "auto").toLowerCase()

/** Gemini models that make images (nano-banana-*, *-image). */
export const isGeminiImageModel = (model: unknown) =>
  typeof model === "string" && /^(models\/)?(google\/)?gemini-[\w.-]*(image|banana)/i.test(model)

/**
 * The id a native call uses for a client's model: MODEL_MAP applied (as the
 * chat pipeline does, so an image setting can't change which model runs), then
 * the `models/` and `google/` prefixes dropped (the path already says models/).
 */
export const nativeModelId = (model: string) => applyModelMap(model).replace(/^models\//i, "").replace(/^google\//i, "")

interface NativeTarget {
  /** Full URL for a native path such as `/v1beta/models/x:generateContent`. */
  url: (path: string) => string
  headers: Record<string, string>
  relay: boolean
}

/** The platform's (or a real Google key's) own native endpoint. */
function directTarget(): (NativeTarget & { base: string }) | null {
  const base = process.env.GOOGLE_GEMINI_BASE_URL
  const key = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY
  if (!base || !key) return null
  return { base: trimSlash(base), url: (p) => `${trimSlash(base)}${p}`, headers: { "x-goog-api-key": key }, relay: false }
}

/** Where a native request goes from here, or null when there is no native route. */
export function geminiNativeTarget(): NativeTarget | null {
  if (mode() === "off") return null
  const direct = directTarget()
  if (direct) return direct
  const base = process.env.OPENAI_BASE_URL
  const key = process.env.OPENAI_API_KEY
  if (base && key && /\/\.netlify\/ai\/?$/.test(base)) {
    return { url: (p) => `${trimSlash(base)}/v1/gemini${p}`, headers: { authorization: `Bearer ${key}` }, relay: true }
  }
  return null
}

/** Does this native-format request need the native API (settings the chat conversion would drop)? */
export function wantsNative(body: Json, model: string): boolean {
  const m = mode()
  if (m === "off" || !isGeminiImageModel(model)) return false
  if (m === "images") return true
  const g = body.generationConfig ?? body.generation_config ?? {}
  if (g.imageConfig ?? g.image_config) return true
  // Built-in tools (googleSearch, urlContext, …) have no OpenAI form and are dropped there.
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : []
  return tools.some((t) => t && typeof t === "object" && Object.keys(t).some((k) => !/^function_?declarations$/i.test(k)))
}

// The site build without the relay: our own JSON 404 for the path, sync
// (/v1/gemini/…) or job (/v1/jobs/gemini/…). A 404 from Google itself (unknown
// model) is Google-shaped and passes through as the answer.
const NO_RELAY = /Not found: POST \/v1\/(jobs\/)?gemini\//
let noRelayUntil = 0

/** A Google API error body (`{error: {code, message, status}}`, a stream wraps it in an array). */
function googleShaped(text: string): boolean {
  try {
    const j = JSON.parse(text)
    const e = (Array.isArray(j) ? j[0] : j)?.error
    return typeof e?.status === "string" && typeof e?.code === "number"
  } catch {
    return false
  }
}

/**
 * POST a native request (`path` like `/v1beta/models/x:generateContent`).
 * Returns null when there is no native route here, or the site that took it
 * has no relay yet: the caller serves it through the chat conversion instead.
 * Oversized inline media goes by URL first (see offloadNativeParts).
 */
export async function fetchGeminiNative(path: string, body: Json): Promise<Response | null> {
  const t = geminiNativeTarget()
  if (!t) return null
  // While the pool's sites are still on a build without the relay, don't pay
  // two wasted site calls per request: look again after a while.
  if (t.relay && Date.now() < noRelayUntil) return null
  const payload = await offloadNativeParts(body)
  // Through the pool this is a background job (up to 10 min): wait for it.
  const firstByteMs = Number(process.env.GEMINI_NATIVE_TIMEOUT_MS) || 660_000
  const res = await fetchUpstream(
    t.url(path),
    { method: "POST", headers: { ...t.headers, "content-type": "application/json" }, body: JSON.stringify(payload) },
    1,
    firstByteMs,
  )
  if (res.status !== 404 || !t.relay) return res as unknown as Response
  const text = await res.text()
  if (NO_RELAY.test(text)) {
    noRelayUntil = Date.now() + (Number(process.env.GEMINI_NATIVE_RECHECK_MS) || 60_000)
    logger.warn({ path }, "gemini native: site build has no relay — using the chat conversion")
    return null
  }
  // Only Google's own 404 (unknown model: `error.status` NOT_FOUND) is an answer.
  // Anything else is a route miss on the way — e.g. Netlify's page for a path an
  // older site doesn't bind at all — so this request goes by chat; no cooldown,
  // as it may be just the one site.
  if (!googleShaped(text)) {
    logger.warn({ path }, "gemini native: 404 not from Google — using the chat conversion")
    return null
  }
  return new Response(text, { status: 404, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } })
}

// Native paths the site relay forwards.
const RELAY_PATH = /^\/v1beta\/(models\/[^/]+:(generateContent|streamGenerateContent|countTokens)|interactions(\/[^/]+)?)$/

/** Site route `/v1/gemini/<native path>` → the platform's native Gemini endpoint, verbatim. */
export async function handleGeminiRelay(req: ExpressRequest, res: ExpressResponse, rest: string) {
  const t = directTarget()
  if (!t) {
    return res.status(503).json({
      error: { message: "native Gemini upstream is not configured (GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY).", type: "configuration_error" },
    })
  }
  if (!RELAY_PATH.test(rest)) {
    return res.status(400).json({ error: { message: `Unsupported native Gemini path: ${rest}`, type: "invalid_request_error" } })
  }
  return handleGeminiNativePassthrough(req, res, t.base, rest, t.headers)
}
