/**
 * OpenAI Images API (`/v1/images/generations`, `/v1/images/edits`) for Gemini
 * image models (gemini-nano-banana-*, gemini-*-image). The gateway serves those
 * only through generateContent, so the request becomes one: the prompt (plus
 * any input images) as a user turn, `size` / `aspect_ratio` / `image_size` as
 * imageConfig. Answers in the gpt-image shape (`data[].b64_json`).
 *
 * Without a native route (or on a site build without the relay), the request
 * goes through the chat conversion instead, which carries no image settings.
 */
import type { Request, Response } from "express"
import { fetchGeminiNative, isGeminiImageModel, nativeModelId } from "../gemini-native.js"
import { handleImageStream, wantsImageStream } from "./image-stream.js"
import { parseMultipart, fieldName } from "../multipart.js"
import { runChat } from "./gemini.js"
import { openAIToGeminiResponse } from "../gemini.js"
import { UpstreamUnreachableError } from "../upstream.js"
import { redactErrorMessage } from "../redact.js"
import { logger } from "../logger.js"

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>

// The Images API's range for n. Each image is its own generateContent call;
// at most N_PARALLEL run at once.
const MAX_N = 10
const N_PARALLEL = 4
// Aspect ratios every Gemini image model takes; NB3 adds the 1:4 … 8:1 extremes.
const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]
const EXTREME_RATIOS = ["1:4", "4:1", "1:8", "8:1"]
const TIERS = ["1K", "2K", "4K", "8K"]

/**
 * What a model takes, for settings this route infers from `size`. Explicit
 * aspect_ratio / image_size values go as sent (Google judges them), except an
 * image size for a model that takes none.
 */
function modelCaps(model: string): { sizes: boolean; maxTier: string; ratios: string[] } {
  if (/gemini-2\.5-flash-image/i.test(model)) return { sizes: false, maxTier: "1K", ratios: RATIOS } // 1K only, no imageSize field
  if (/nano-banana-3/i.test(model)) return { sizes: true, maxTier: "8K", ratios: [...RATIOS, ...EXTREME_RATIOS] }
  return { sizes: true, maxTier: "4K", ratios: RATIOS }
}

class BadRequest extends Error {}

const oaiError = (res: Response, status: number, message: string, code?: string) =>
  res.status(status).json({ error: { message, type: status >= 500 ? "upstream_error" : "invalid_request_error", ...(code ? { code } : {}) } })

/** Model named in a JSON or multipart images request. */
export function imagesRequestModel(req: Request): string | undefined {
  if (Buffer.isBuffer(req.body)) {
    const b = boundaryOf(req)
    const parts = b ? parseMultipart(req.body, b) : null
    const p = parts?.find((x) => fieldName(x.head) === "model")
    return p ? p.data.toString("utf8").trim() : undefined
  }
  const m = (req.body as Json | undefined)?.model
  return typeof m === "string" ? m : undefined
}

/** Whether the model that would run (MODEL_MAP applied) is a Gemini image model. */
export function isGeminiImagesRequest(req: Request): boolean {
  const m = imagesRequestModel(req)
  return Boolean(m) && isGeminiImageModel(nativeModelId(m!))
}

/** An Images API call (`sub` = path after /v1) that a Gemini image model serves. Every entry point asks this. */
export const isGeminiImagesCall = (req: Request, sub: string) =>
  req.method === "POST" && (sub === "/images/generations" || sub === "/images/edits") && isGeminiImagesRequest(req)

/**
 * POST /v1/images/generations | /v1/images/edits for a Gemini image model.
 * `stream: true` gets the same SSE answer gpt-image streams get (the image as
 * the `*.completed` event; Gemini makes no partial images either).
 */
export function serveGeminiImages(req: Request, res: Response, sub: string) {
  return wantsImageStream(req) ? handleImageStream(req, res, sub, handleGeminiImages) : handleGeminiImages(req, res, sub)
}

function boundaryOf(req: Request): string | null {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(req.headers["content-type"] ?? ""))
  return m ? (m[1] ?? m[2]) : null
}

/** Snap w:h to the nearest of `ratios` (by log distance). */
function nearestRatio(w: number, h: number, ratios: string[]): string {
  const want = Math.log(w / h)
  let best = ratios[0]
  let bestD = Infinity
  for (const r of ratios) {
    const [a, b] = r.split(":").map(Number)
    const d = Math.abs(Math.log(a / b) - want)
    if (d < bestD) [best, bestD] = [r, d]
  }
  return best
}

/**
 * imageConfig from gpt-image-style fields:
 *   size: "1024x1536" (ratio snapped, tier from the long side), "2K", "16:9", "auto"
 *   aspect_ratio / image_size: Gemini's own values, win over size.
 * 1K is every model's default, so it is only sent when asked for by name. A
 * size the model can't make is snapped down to what it can (ratio set, top
 * tier); gemini-2.5-flash-image takes no imageSize at all, so naming a bigger
 * one there is a 400.
 */
export function imageConfigFrom(b: Json, model: string): Json {
  const caps = modelCaps(model)
  const cfg: Json = {}
  const size = typeof b.size === "string" ? b.size.trim() : ""
  let m: RegExpExecArray | null
  if ((m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(size))) {
    const w = Number(m[1])
    const h = Number(m[2])
    if (w > 0 && h > 0) {
      cfg.aspectRatio = nearestRatio(w, h, caps.ratios)
      const long = Math.max(w, h)
      const tier = long <= 1408 ? "1K" : long <= 2816 ? "2K" : long <= 5632 ? "4K" : "8K"
      const capped = TIERS[Math.min(TIERS.indexOf(tier), TIERS.indexOf(caps.maxTier))]
      if (capped !== "1K") cfg.imageSize = capped
    }
  } else if (/^\d+(\.\d+)?k$/i.test(size)) {
    cfg.imageSize = size.toUpperCase()
  } else if (/^\d+:\d+$/.test(size)) {
    cfg.aspectRatio = size
  } else if (size && size !== "auto") {
    throw new BadRequest(`Unsupported size '${size}'. Use WIDTHxHEIGHT (e.g. 1536x1024), 1K/2K/4K/8K, or an aspect ratio like 16:9.`)
  }
  const ar = b.aspect_ratio ?? b.aspectRatio
  if (typeof ar === "string" && ar) cfg.aspectRatio = ar
  const is = b.image_size ?? b.imageSize ?? b.resolution
  if (typeof is === "string" && is) cfg.imageSize = is.toUpperCase()
  if (!caps.sizes && cfg.imageSize) {
    if (cfg.imageSize !== "1K") throw new BadRequest(`${model} makes 1K images only; it takes no image size (got '${cfg.imageSize}'). Pick a model such as gemini-3-pro-image for 2K/4K.`)
    delete cfg.imageSize // 1K is all it makes; the field itself is refused
  }
  return cfg
}

/** An input image (data URL, bare base64 or http URL) as a native part. */
function imagePart(v: unknown): Json {
  const s = typeof v === "string" ? v : typeof (v as Json)?.image_url === "string" ? (v as Json).image_url : (v as Json)?.image_url?.url ?? (v as Json)?.url
  if (typeof s !== "string" || !s) throw new BadRequest("Each input image must be a data URL, base64 string or http(s) URL.")
  const d = /^data:([^;,]+);base64,/i.exec(s)
  if (d) return { inlineData: { mimeType: d[1].toLowerCase(), data: s.slice(d[0].length) } }
  if (/^https?:\/\//i.test(s)) {
    const ext = /\.(png|jpe?g|webp|gif|heic|heif)(\?|$)/i.exec(s)?.[1]?.toLowerCase()
    const mimeType = ext ? `image/${ext === "jpg" ? "jpeg" : ext}` : "image/png"
    return { fileData: { mimeType, fileUri: s } }
  }
  const mimeType = s.startsWith("/9j/") ? "image/jpeg" : s.startsWith("UklGR") ? "image/webp" : s.startsWith("R0lGOD") ? "image/gif" : "image/png"
  return { inlineData: { mimeType, data: s } }
}

/** `output_format`: what a caller may ask for. Gemini image models make PNG, and
 * this route can't transcode (the site bundle has no image codec), so a request
 * for another format is refused up front rather than answered with other bytes
 * under that name. `auto`/absent: whatever the model returns. */
function checkFormat(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim().toLowerCase() : ""
  if (!s || s === "auto") return undefined
  if (s === "png") return "png"
  if (s === "jpeg" || s === "jpg" || s === "webp") {
    throw new BadRequest(`output_format '${s}' is not supported for Gemini image models: they return PNG, and this endpoint does not transcode. Ask for png or omit output_format.`)
  }
  throw new BadRequest(`Unsupported output_format '${s}'. Use png, or omit it.`)
}

interface ImagesInput {
  /** As the client named it (the chat pipeline applies MODEL_MAP itself). */
  requested: string
  /** The native id: MODEL_MAP applied, prefixes dropped. */
  model: string
  prompt: string
  n: number
  images: Json[]
  imageConfig: Json
  /** A format the caller asked for and this route agreed to (`png`); the answer still reports what was made. */
  format?: string
}

/** MIME of an image buffer by its signature, for a part sent as application/octet-stream. */
function sniffMime(b: Buffer): string {
  const head = (n: number) => b.toString("latin1", 0, n)
  if (b.length > 3 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png"
  if (b.length > 2 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg"
  if (b.length > 11 && head(4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp"
  if (b.length > 3 && head(4) === "GIF8") return "image/gif"
  return "image/png"
}

function readInput(req: Request, edit: boolean): ImagesInput {
  let f: Json
  const images: Json[] = []
  if (Buffer.isBuffer(req.body)) {
    const b = boundaryOf(req)
    const parts = b ? parseMultipart(req.body, b) : null
    if (!parts) throw new BadRequest("Could not read the multipart body.")
    f = {}
    for (const p of parts) {
      const name = fieldName(p.head)
      // image, image[], image[0], … (as shrinkMultipart reads them), and images[…].
      if (/^images?(\[\d*\])?$/.test(name)) {
        const mime = /^content-type:\s*([^\r\n;]+)/im.exec(p.head)?.[1]?.trim().toLowerCase() || ""
        if (/filename=/i.test(p.head) || mime.startsWith("image/") || mime === "application/octet-stream") {
          // A generic binary part still carries a real image: label it by its bytes,
          // not as PNG, which a provider that checks the type would refuse.
          const type = mime.startsWith("image/") ? mime : sniffMime(p.data)
          images.push({ inlineData: { mimeType: type, data: p.data.toString("base64") } })
        } else {
          images.push(imagePart(p.data.toString("utf8").trim())) // a URL or base64 sent as a text field
        }
      } else if (name === "mask" || name === "markup") {
        f[name] = true
      } else {
        // One model, read the same way imagesRequestModel read it (the route was
        // chosen on that name): a second, different one is ambiguous. Names are
        // compared trimmed, as both readers trim.
        const value = p.data.toString("utf8")
        if (name === "model" && f.model !== undefined && String(f.model).trim() !== value.trim()) {
          throw new BadRequest("model is given more than once in the multipart body.")
        }
        f[name] = value
      }
    }
  } else {
    f = (req.body ?? {}) as Json
    const list = f.images ?? f.image
    for (const v of Array.isArray(list) ? list : list != null ? [list] : []) images.push(imagePart(v))
  }
  // Both are edit overlays this route can't apply: an answer made without them
  // would look like the edit was done.
  for (const k of ["mask", "markup"] as const) {
    if (f[k]) throw new BadRequest(`${k} is not supported for Gemini image models; describe the area to change in the prompt.`)
  }
  const prompt = typeof f.prompt === "string" ? f.prompt : ""
  if (!prompt.trim()) throw new BadRequest("prompt is required.")
  if (edit && !images.length) throw new BadRequest("image is required for an edit.")
  // Trimmed, as imagesRequestModel reads it: the name that chose this route is the
  // name that runs (and MODEL_MAP looks up).
  const requested = String(f.model ?? "").trim()
  const model = nativeModelId(requested)
  return { requested, model, prompt, n: imageCount(f.n), images, imageConfig: imageConfigFrom(f, model), format: checkFormat(f.output_format ?? f.outputFormat) }
}

/** `n`: 1 when absent; otherwise an integer 1..MAX_N (a number, or a numeric multipart string). */
function imageCount(v: unknown): number {
  if (v === undefined || v === null || v === "") return 1
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN
  if (!Number.isInteger(n) || n < 1 || n > MAX_N) throw new BadRequest(`n must be an integer from 1 to ${MAX_N}.`)
  return n
}

/** First image (data + mime) and any text from a native response. */
function nativeImage(j: Json): { data?: string; mime?: string; text: string; finish?: string } {
  const c = j?.candidates?.[0]
  const parts: Json[] = c?.content?.parts ?? []
  const img = parts.find((p) => !p.thought && (p.inlineData ?? p.inline_data)?.data)
  const d = img ? (img.inlineData ?? img.inline_data) : undefined
  const text = parts.filter((p) => !p.thought && typeof p.text === "string").map((p) => p.text).join("").trim()
  return { data: d?.data, mime: d?.mimeType ?? d?.mime_type, text, finish: c?.finishReason ?? j?.promptFeedback?.blockReason }
}

/** Pixel size from PNG/JPEG/WebP headers, for the response's `size`. */
function dims(b64: string): string | undefined {
  const b = Buffer.from(b64.slice(0, 64 * 1024), "base64")
  if (b[0] === 0x89 && b.length > 24) return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return undefined
      const m = b[i + 1]
      if (m >= 0xc0 && m <= 0xc3) return `${b.readUInt16BE(i + 7)}x${b.readUInt16BE(i + 5)}`
      i += 2 + b.readUInt16BE(i + 2)
    }
  }
  return undefined
}

type One = { data: string; mime: string; usage?: Json } | { error: { status: number; message: string; code?: string; retryAfter?: string } }

/** One image through the native API; null = no native route here. */
async function oneNative(inp: ImagesInput): Promise<One | null> {
  const body: Json = {
    contents: [{ role: "user", parts: [...inp.images, { text: inp.prompt }] }],
    generationConfig: { responseModalities: ["IMAGE"], ...(Object.keys(inp.imageConfig).length ? { imageConfig: inp.imageConfig } : {}) },
  }
  const r = await fetchGeminiNative(`/v1beta/models/${encodeURIComponent(inp.model)}:generateContent`, body)
  if (!r) return null
  const text = await r.text()
  let j: any = null
  try {
    j = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  if (r.status >= 400) {
    const e = Array.isArray(j) ? j[0] : j
    // The pool says how long capacity needs; a fixed 5 s would send clients back too early.
    const retryAfter = r.headers.get("retry-after") ?? undefined
    return { error: { status: r.status, retryAfter, message: redactErrorMessage(new Error(String(e?.error?.message ?? (text || `HTTP ${r.status}`)))) } }
  }
  if (!j || typeof j !== "object") return UNREADABLE
  return fromNative(j)
}

/** A 200 whose body is not JSON (cut short, an HTML page): the upstream's fault, not the request's. */
const UNREADABLE: One = { error: { status: 502, message: "upstream returned an unreadable response" } }

/** The image (or why there is none) from a native generateContent answer. */
function fromNative(j: Json): One {
  const out = nativeImage(j)
  if (!out.data) return { error: { status: 400, message: `The model returned no image${out.text ? `: ${out.text.slice(0, 500).replace(/\.$/, "")}` : out.finish ? ` (${out.finish})` : ""}.`, code: "no_image" } }
  return { data: out.data, mime: out.mime ?? "image/png", usage: j.usageMetadata }
}

/** One image through the chat conversion (no image settings). */
async function oneViaChat(req: Request, inp: ImagesInput): Promise<One> {
  const content: Json[] = inp.images.map((p) => {
    const url = p.inlineData ? `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` : p.fileData.fileUri
    return { type: "image_url", image_url: { url } }
  })
  content.push({ type: "text", text: inp.prompt })
  const r = await runChat(req, { model: inp.requested, messages: [{ role: "user", content }] })
  const text = await r.text()
  let j: any = null
  try {
    j = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  if (r.status >= 400) return { error: { status: r.status, message: redactErrorMessage(new Error(String(j?.error?.message ?? (text || `HTTP ${r.status}`)))) } }
  if (!j || typeof j !== "object") return UNREADABLE
  // The converter /v1beta uses: the image may come as message.audio or as an image_url content part.
  return fromNative(openAIToGeminiResponse(j, inp.model))
}

/** POST /v1/images/generations | /v1/images/edits with a Gemini image model. */
export async function handleGeminiImages(req: Request, res: Response, sub: string) {
  let inp: ImagesInput
  try {
    inp = readInput(req, sub === "/images/edits")
  } catch (err) {
    if (err instanceof BadRequest) return oaiError(res, 400, err.message)
    throw err
  }
  let viaChat = false
  // Never throws: a dropped connection or a body cut short is this image's
  // error, so the images of a batch already made (and billed) still go out.
  const one = async (): Promise<One> => {
    try {
      if (!viaChat) {
        const r = await oneNative(inp)
        if (r) return r
        viaChat = true
      }
      return await oneViaChat(req, inp)
    } catch (err) {
      logger.warn({ err, model: inp.model }, "gemini images: one image failed")
      return { error: { status: err instanceof UpstreamUnreachableError ? 502 : 500, message: redactErrorMessage(err) } }
    }
  }
  // The first tells whether there is a native route; the rest run side by side, N_PARALLEL at a time.
  const results: One[] = [await one()]
  // 429/529 is the pool asking for a pause: don't spend the rest of the batch
  // (and its budget) against that window. Images already made still go out.
  const capacity = (r: One) => "error" in r && (r.error.status === 429 || r.error.status === 529)
  let stop = capacity(results[0])
  let left = inp.n - 1
  await Promise.all(
    Array.from({ length: Math.min(left, N_PARALLEL) }, async () => {
      while (left > 0 && !stop) {
        left--
        const r = await one()
        if (capacity(r)) stop = true
        results.push(r)
      }
    }),
  )
  // A format the caller named is a promise this route can't keep by relabelling:
  // it has no transcoder, so other bytes are a failed image, not a PNG.
  if (inp.format) {
    results.forEach((r, i) => {
      if (!("data" in r)) return
      const f = r.mime.replace(/^image\//, "").replace("jpg", "jpeg")
      if (f === inp.format) return
      logger.warn({ model: inp.model, asked: inp.format, made: f }, "gemini images: upstream ignored output_format")
      results[i] = { error: { status: 502, message: `the upstream returned ${f} for an output_format of ${inp.format}`, code: "format_mismatch" } }
    })
  }
  // A batch where some images failed still answers with the ones made: they
  // are generated (and billed) already. Only an all-failed batch is an error.
  const ok = results.filter((r): r is Extract<One, { data: string }> => "data" in r)
  if (ok.length < results.length) logger.warn({ model: inp.model, n: inp.n, made: ok.length, stopped: stop }, "gemini images: part of the batch failed")
  if (!ok.length) {
    const e = (results[0] as Extract<One, { error: unknown }>).error
    if (e.status === 429 || e.status === 529) res.setHeader("retry-after", e.retryAfter ?? "5")
    return oaiError(res, e.status, e.message, e.code)
  }
  if (viaChat && Object.keys(inp.imageConfig).length) {
    logger.warn({ model: inp.model, imageConfig: inp.imageConfig }, "gemini images: no native route — image settings not applied")
  }
  const tok = (k: string) => ok.reduce((s, r) => s + (Number(r.usage?.[k]) || 0), 0)
  const mime = ok[0].mime
  res.json({
    created: Math.floor(Date.now() / 1000),
    data: ok.map((r) => ({ b64_json: r.data })),
    output_format: mime.replace(/^image\//, "").replace("jpg", "jpeg"),
    ...(dims(ok[0].data) ? { size: dims(ok[0].data) } : {}),
    ...(ok.some((r) => r.usage)
      ? { usage: { input_tokens: tok("promptTokenCount"), output_tokens: tok("candidatesTokenCount") + tok("thoughtsTokenCount"), total_tokens: tok("totalTokenCount") } }
      : {}),
  })
}
