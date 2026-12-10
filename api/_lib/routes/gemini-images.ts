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
import { parseMultipart, fieldName } from "../image-shrink.js"
import { runChat } from "./gemini.js"
import { redactErrorMessage } from "../redact.js"
import { logger } from "../logger.js"

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>

// The Images API's range for n. Each image is its own generateContent call;
// at most N_PARALLEL run at once.
const MAX_N = 10
const N_PARALLEL = 4
// Aspect ratios Gemini image models take (NB3 adds the 1:4 … 8:1 extremes).
const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"]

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

/** Snap w:h to the nearest supported ratio (by log distance). */
function nearestRatio(w: number, h: number): string {
  const want = Math.log(w / h)
  let best = RATIOS[0]
  let bestD = Infinity
  for (const r of RATIOS) {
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
 * 1K is every model's default, so it is only sent when asked for by name
 * (gemini-2.5-flash-image takes no imageSize at all).
 */
export function imageConfigFrom(b: Json): Json {
  const cfg: Json = {}
  const size = typeof b.size === "string" ? b.size.trim() : ""
  let m: RegExpExecArray | null
  if ((m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(size))) {
    const w = Number(m[1])
    const h = Number(m[2])
    if (w > 0 && h > 0) {
      cfg.aspectRatio = nearestRatio(w, h)
      const long = Math.max(w, h)
      const tier = long <= 1408 ? "1K" : long <= 2816 ? "2K" : long <= 5632 ? "4K" : "8K"
      if (tier !== "1K") cfg.imageSize = tier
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

interface ImagesInput {
  /** As the client named it (the chat pipeline applies MODEL_MAP itself). */
  requested: string
  /** The native id: MODEL_MAP applied, prefixes dropped. */
  model: string
  prompt: string
  n: number
  images: Json[]
  imageConfig: Json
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
          images.push({ inlineData: { mimeType: mime.startsWith("image/") ? mime : "image/png", data: p.data.toString("base64") } })
        } else {
          images.push(imagePart(p.data.toString("utf8").trim())) // a URL or base64 sent as a text field
        }
      } else if (name === "mask") {
        f.mask = true
      } else {
        f[name] = p.data.toString("utf8")
      }
    }
  } else {
    f = (req.body ?? {}) as Json
    const list = f.images ?? f.image
    for (const v of Array.isArray(list) ? list : list != null ? [list] : []) images.push(imagePart(v))
  }
  if (f.mask) throw new BadRequest("mask is not supported for Gemini image models; describe the area to change in the prompt.")
  const prompt = typeof f.prompt === "string" ? f.prompt : ""
  if (!prompt.trim()) throw new BadRequest("prompt is required.")
  if (edit && !images.length) throw new BadRequest("image is required for an edit.")
  return { requested: String(f.model), model: nativeModelId(String(f.model)), prompt, n: imageCount(f.n), images, imageConfig: imageConfigFrom(f) }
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

type One = { data: string; mime: string; usage?: Json } | { error: { status: number; message: string; code?: string } }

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
    return { error: { status: r.status, message: redactErrorMessage(new Error(String(e?.error?.message ?? (text || `HTTP ${r.status}`)))) } }
  }
  const out = nativeImage(j)
  if (!out.data) return { error: { status: 400, message: `The model returned no image${out.text ? `: ${out.text.replace(/\.$/, "")}` : out.finish ? ` (${out.finish})` : ""}.`, code: "no_image" } }
  const u = j?.usageMetadata
  return { data: out.data, mime: out.mime ?? "image/png", usage: u }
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
  if (r.status >= 400) return { error: { status: r.status, message: String(j?.error?.message ?? (text || `HTTP ${r.status}`)) } }
  const msg = j?.choices?.[0]?.message ?? {}
  const a = msg.audio
  if (typeof a?.data !== "string" || !a.data) {
    const said = typeof msg.content === "string" ? msg.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim() : ""
    return { error: { status: 400, message: `The model returned no image${said ? `: ${said.slice(0, 500)}` : ""}.`, code: "no_image" } }
  }
  return { data: a.data, mime: String(a.extra_content?.google?.mime_type ?? "image/png") }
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
  const one = async (): Promise<One> => {
    if (!viaChat) {
      const r = await oneNative(inp)
      if (r) return r
      viaChat = true
    }
    return oneViaChat(req, inp)
  }
  // The first tells whether there is a native route; the rest run side by side, N_PARALLEL at a time.
  const results: One[] = [await one()]
  let left = inp.n - 1
  await Promise.all(
    Array.from({ length: Math.min(left, N_PARALLEL) }, async () => {
      while (left > 0) {
        left--
        results.push(await one())
      }
    }),
  )
  // A batch where some images failed still answers with the ones made: they
  // are generated (and billed) already. Only an all-failed batch is an error.
  const ok = results.filter((r): r is Extract<One, { data: string }> => "data" in r)
  if (ok.length < results.length) logger.warn({ model: inp.model, n: inp.n, made: ok.length }, "gemini images: part of the batch failed")
  if (!ok.length) {
    const e = (results[0] as Extract<One, { error: unknown }>).error
    if (e.status === 429) res.setHeader("retry-after", "5")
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
