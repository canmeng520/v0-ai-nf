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
import { fetchUpstream, UpstreamUnreachableError } from "./upstream.js"
import { applyModelMap } from "./models.js"
import { offloadNativeParts } from "./media-offload.js"
import { handleGeminiNativePassthrough } from "./routes/passthrough.js"
import { logger } from "./logger.js"
import { redactErrorMessage } from "./redact.js"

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

/** Whether a native Gemini route exists here (a direct key, or the site relay). */
export const hasGeminiNativeRoute = () => geminiNativeTarget() !== null

/**
 * Does this native-format request need the native API (settings the chat
 * conversion would drop)? For image models: image settings (and the `images`
 * mode). For any Gemini model: built-in tools, which have no OpenAI form.
 */
export function wantsNative(body: Json, model: string): boolean {
  const m = mode()
  if (m === "off" || !/^(models\/)?gemini-/i.test(model)) return false
  const image = isGeminiImageModel(model)
  if (image && m === "images") return true
  const g = body.generationConfig ?? body.generation_config ?? {}
  if (image && (g.imageConfig ?? g.image_config)) return true
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : []
  return tools.some((t) => t && typeof t === "object" && Object.keys(t).some((k) => !/^function_?declarations$/i.test(k)))
}

// The site build without the relay: our own JSON 404 for the path, sync
// (/v1/gemini/…) or job (/v1/jobs/gemini/…). A 404 from Google itself (unknown
// model) is Google-shaped and passes through as the answer.
const NO_RELAY = /Not found: POST \/v1\/(jobs\/)?gemini\//
let noRelayUntil = 0
// Consecutive no-relay answers. A single old site in a mixed fleet must not turn
// the native path off for everyone (that is where a rolling deploy passes
// through), so the cooldown waits until the falls-backs look fleet-wide.
let noRelayHits = 0
const NO_RELAY_HITS = 3

/** A JSON body of any shape (Google's own error, the pool's, …). */
function isJsonText(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

// A body still arriving this long after its last bytes is a stalled upstream
// (the first-byte timer is off once headers are in), cut with the status it was.
const BODY_IDLE_MS = () => Number(process.env.GEMINI_BODY_IDLE_MS) || 120_000

/** The response with its whole body read; a gap of BODY_IDLE_MS between chunks fails it. */
export async function readNativeBody(r: Response): Promise<{ status: number; text: string; headers: Headers }> {
  const reader = r.body?.getReader()
  if (!reader) return { status: r.status, text: "", headers: r.headers }
  const chunks: Buffer[] = []
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stall = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new UpstreamUnreachableError(`native Gemini response stalled (no body for ${BODY_IDLE_MS() / 1000}s)`, 1)), BODY_IDLE_MS())
    })
    let step: { done: boolean; value?: Uint8Array }
    try {
      step = await Promise.race([reader.read(), stall])
    } catch (err) {
      void reader.cancel().catch(() => {})
      throw err
    } finally {
      clearTimeout(timer)
    }
    if (step.done) break
    if (step.value) chunks.push(Buffer.from(step.value))
  }
  return { status: r.status, text: Buffer.concat(chunks).toString("utf8"), headers: r.headers }
}

/**
 * POST a native request (`path` like `/v1beta/models/x:generateContent`) and
 * wait for the whole answer. Returns null when there is no native route here,
 * or the site that took it has no relay yet: the caller serves it through the
 * chat conversion instead. Oversized inline media goes by URL first (see
 * offloadNativeParts).
 */
export async function fetchGeminiNative(path: string, body: Json): Promise<Response | null> {
  const opened = await openGeminiNative(path, body)
  if (!opened || opened.noRelay) return null // the relay's 404 was read there
  let answer: { status: number; text: string; headers: Headers }
  try {
    answer = await readNativeBody(opened.res)
  } catch (err) {
    // The call went through: an answer cut short or a stalled body is an upstream
    // failure, not a missing route. Falling back to chat would generate (and bill)
    // the image a second time.
    logger.warn({ err, path }, "gemini native: body read failed")
    const body = JSON.stringify({ error: { code: 502, message: redactErrorMessage(err), status: "UNAVAILABLE" } })
    return new Response(body, { status: 502, headers: { "content-type": "application/json" } }) as unknown as Response
  }
  return new Response(answer.text, { status: answer.status, headers: answer.headers })
}

interface Opened {
  /** The upstream's response; for a relay 404 its body is already read (`preread`). */
  res: Response
  preread?: boolean
  noRelay?: boolean
}

/** Start a native request; a relay 404 is decided here (no relay vs a real answer). */
export async function openGeminiNative(path: string, body: Json): Promise<Opened | null> {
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
    // No replay: a generateContent POST may have generated (and billed) already.
    0,
    firstByteMs,
    { noReplay: true },
  )
  if (res.status !== 404 || !t.relay) {
    noRelayHits = 0
    return { res }
  }
  const text = (await readNativeBody(res)).text
  if (NO_RELAY.test(text)) {
    if (++noRelayHits >= NO_RELAY_HITS) noRelayUntil = Date.now() + (Number(process.env.GEMINI_NATIVE_RECHECK_MS) || 60_000)
    logger.warn({ path }, "gemini native: site build has no relay — using the chat conversion")
    return { res, preread: true, noRelay: true }
  }
  // A non-JSON 404 is the platform's page for a path an older site doesn't bind
  // at all: a route miss, so this request goes by chat (no cooldown, as it may be
  // just the one site). A JSON 404 is an answer — Google's own (unknown model), or
  // the pool's for a job it no longer knows, where the generation may already have
  // run — so it passes through rather than being replayed.
  if (!isJsonText(text)) {
    logger.warn({ path }, "gemini native: 404 not a JSON answer — using the chat conversion")
    return { res, preread: true, noRelay: true }
  }
  return { res: new Response(text, { status: 404, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } }), preread: true }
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
