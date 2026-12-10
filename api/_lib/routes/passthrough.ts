import type { Request, Response } from "express"
import { getOpenAIConfig, getAnthropicConfig, readOidcToken, fetchUpstream, type UpstreamConfig } from "../upstream.js"
import { applyModelMap, isImageModel, imageModelMisuse, gatewayModelId } from "../models.js"
import { safeCancel, readWithStall, stallTimeoutMs } from "../sse.js"
import { logger } from "../logger.js"
import { redactDeep, redactUrls } from "../redact.js"

/**
 * Generic OpenAI-format passthrough for endpoints beyond chat/completions
 * (e.g. `/v1/alpha/search`, `/v1/responses`, `/v1/embeddings`). The request
 * method, query string, and JSON body are forwarded verbatim to the OpenAI
 * upstream, and the upstream response is streamed back raw with its status and
 * content-type preserved — so it works for both JSON and SSE, GET and POST,
 * without knowing the schema.
 *
 * `subpath` is appended to the upstream base the same way chat/completions is
 * (base `.../v1` + `/alpha/search`, or the Netlify gateway base + `/alpha/search`).
 */
export async function handleOpenAIPassthrough(req: Request, res: Response, subpath: string) {
  const ctx = { oidcToken: readOidcToken(req) }
  const cfg = getOpenAIConfig(ctx)
  if (!cfg.apiKey) {
    return res.status(503).json({
      error: {
        message: "openai upstream is not configured. Set AI_INTEGRATIONS_OPENAI_API_KEY or AI_GATEWAY_API_KEY.",
        type: "configuration_error",
      },
    })
  }

  const headers: Record<string, string> = { authorization: `Bearer ${cfg.apiKey}` }
  return proxyRaw(req, res, cfg, subpath, headers, "openai")
}

/**
 * Anthropic-native passthrough for endpoints beyond /v1/messages — currently
 * `/v1/messages/count_tokens`, which Claude Code calls before requests. Same
 * auth-header selection as the messages route (x-api-key for direct upstreams,
 * Bearer + `anthropic/model` prefix for unified gateways).
 */
export async function handleAnthropicPassthrough(req: Request, res: Response, subpath: string) {
  const ctx = { oidcToken: readOidcToken(req) }
  const cfg = getAnthropicConfig(ctx)
  if (!cfg.apiKey) {
    return res.status(503).json({
      error: {
        message: "anthropic upstream is not configured. Set AI_INTEGRATIONS_ANTHROPIC_API_KEY or AI_GATEWAY_API_KEY.",
        type: "configuration_error",
      },
    })
  }

  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" }
  if (cfg.gateway) headers.authorization = `Bearer ${cfg.apiKey}`
  else headers["x-api-key"] = cfg.apiKey

  // Gateway mode routes by `provider/model` — apply the same rewrite messages get.
  const body = req.body as { model?: string } | undefined
  if (body?.model) {
    body.model = applyModelMap(body.model)
    if (cfg.gateway) body.model = gatewayModelId(body.model) ?? body.model
  }
  return proxyRaw(req, res, cfg, subpath, headers, "anthropic")
}

// gpt-image-* always answer with b64_json and 400 on `response_format`
// ("Unknown parameter"), which DALL·E-era clients still send. Drop it for them;
// dall-e-* keep it (they support url/b64_json).
const isGptImage = (model: unknown) => typeof model === "string" && /^(openai\/)?gpt-image/i.test(model)

/**
 * GIF/SVG output fields, made to work for clients that don't send them the way
 * the upstream insists on:
 *  - `frame_count` / `frame_duration_ms` as numeric strings (form-style clients)
 *    become integers; the upstream 400s a string.
 *  - `output_format: "svg"` without `svg.model` gets a default SVG author
 *    (SVG_AUTHOR_MODEL, default gpt-5.4-mini: the fastest one we measured).
 *    Gateways that rebuild the body (e.g. new-api) drop the `svg` object, and
 *    most clients don't know it exists.
 */
export function normalizeImageOutputJson(b: Record<string, unknown>): void {
  for (const f of ["frame_count", "frame_duration_ms"]) {
    if (typeof b[f] === "string" && /^\s*\d+\s*$/.test(b[f] as string)) b[f] = Number(b[f])
  }
  if (b.output_format !== "svg") return
  const svg = b.svg && typeof b.svg === "object" && !Array.isArray(b.svg) ? (b.svg as Record<string, unknown>) : b.svg === undefined || b.svg === null ? {} : null
  if (!svg || (typeof svg.model === "string" && svg.model)) return // a client's own (or malformed) svg is the upstream's to judge
  b.svg = { ...svg, model: process.env.SVG_AUTHOR_MODEL || "gpt-5.4-mini" }
}

/**
 * JSON /images/edits wants `images: [{image_url}]` and `mask: {image_url}`;
 * clients often send the multipart field names instead (`image`, plain data
 * URL / base64 strings). Rewrite those in place; already-valid bodies are untouched.
 */
export function normalizeImageEditJson(b: Record<string, unknown>): void {
  const toRef = (v: unknown) => {
    if (typeof v !== "string") return v
    if (/^(data:|https?:)/i.test(v)) return { image_url: v }
    // Bare base64: name the type from its first bytes.
    const mime = v.startsWith("/9j/") ? "image/jpeg" : v.startsWith("UklGR") ? "image/webp" : v.startsWith("R0lGOD") ? "image/gif" : "image/png"
    return { image_url: `data:${mime};base64,${v}` }
  }
  if (b.image !== undefined && b.images === undefined) {
    b.images = Array.isArray(b.image) ? b.image : [b.image]
    delete b.image
  }
  if (Array.isArray(b.images)) b.images = b.images.map(toRef)
  if (typeof b.mask === "string") b.mask = toRef(b.mask)
  if (typeof b.markup === "string") b.markup = toRef(b.markup)
}

/**
 * Multipart image body (edits/variations): apply the model renaming
 * (applyModelMap) to the `model` part, as the JSON path does; for a gpt-image
 * model also drop the `response_format` part.
 */
export function stripGptImageMultipart(body: Buffer, contentType: string): Buffer {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  if (!boundary) return body
  // latin1 maps bytes 1:1, so binary image parts survive the round trip.
  const s = body.toString("latin1")
  const delim = `--${boundary[1] ?? boundary[2]}`
  const sep = `\r\n${delim}`
  // A delimiter is a whole line: the token, optional transport padding, then CRLF
  // (a part follows) or "--" (the close). The close ends at CRLF or the end of the
  // body; a token inside a value, a preamble or a file part — e.g. `--boundary-extra`
  // or `--boundary--extra` uploaded in the bytes — is data, never a boundary.
  const afterDelim = (tokenEnd: number): { body: number } | "close" | null => {
    let i = tokenEnd
    while (s[i] === " " || s[i] === "\t") i++
    if (s.startsWith("\r\n", i)) return { body: i + 2 }
    if (!s.startsWith("--", i)) return null
    let j = i + 2
    while (s[j] === " " || s[j] === "\t") j++
    return j === s.length || s.startsWith("\r\n", j) ? "close" : null
  }
  // The body may open with a preamble (even just CRLF), which stays as uploaded.
  let openAt = -1 // the opening delimiter's "--"
  let firstBody = 0 // where the first part starts
  let tailAt = -1 // the closing delimiter's leading CRLF; from it, the epilogue
  const at0 = s.startsWith(delim, 0) ? afterDelim(delim.length) : null
  if (at0) {
    openAt = 0
    if (at0 === "close") tailAt = 0
    else firstBody = at0.body
  }
  for (let i = 0; openAt < 0; ) {
    const j = s.indexOf(sep, i)
    if (j < 0) break
    const d = afterDelim(j + sep.length)
    if (!d) {
      i = j + 2
      continue
    }
    openAt = j + 2
    if (d === "close") tailAt = j
    else firstBody = d.body
  }
  if (openAt < 0) return body
  // Each part runs from just after its delimiter line to the next whole delimiter
  // line, and is joined back with the full `\r\n--boundary\r\n` line. The first
  // closing delimiter ends them: everything from it on is the epilogue, and is
  // never a field — so never mapped or removed.
  const head = s.slice(0, firstBody)
  const parts: string[] = []
  for (let start = firstBody, i = firstBody; tailAt < 0; ) {
    const j = s.indexOf(sep, i)
    if (j < 0) {
      parts.push(s.slice(start))
      break
    }
    const d = afterDelim(j + sep.length)
    if (!d) {
      i = j + 2
      continue
    }
    parts.push(s.slice(start, j))
    if (d === "close") tailAt = j
    else {
      start = d.body
      i = d.body
    }
  }
  // Headers are what name a part (in any order); its value starts after the blank line.
  const valueAt = (p: string) => {
    const at = p.indexOf("\r\n\r\n")
    return at < 0 ? -1 : at + 4
  }
  const named = (p: string, name: string) => {
    const at = valueAt(p)
    return at >= 0 && new RegExp(`(?:^|\\r\\n)content-disposition:[^\\r\\n]*\\bname="${name}"`, "i").test(p.slice(0, at))
  }
  const valueOf = (p: string) => /^[^\r\n]*/.exec(p.slice(valueAt(p)))?.[0] ?? ""
  const modelParts = parts.filter((p) => named(p, "model"))
  // The name is text (MODEL_MAP keys are Unicode), so each model part is decoded
  // and re-encoded as UTF-8, from its own value: repeated fields stay independent.
  const modelText = modelParts.map((p) => Buffer.from(valueOf(p), "latin1").toString("utf8").trim())
  const mappedOf = modelText.map((v) => applyModelMap(v))
  // response_format is dropped only when every model field is gpt-image: with
  // conflicting names the upstream may honor any of them (dall-e takes the format).
  const gpt = modelText.length > 0 && modelText.every((v, i) => isGptImage(v) || isGptImage(mappedOf[i]))
  // The rename applies to every model (an alias the upstream doesn't know would
  // otherwise be forwarded as sent).
  const rename = modelText.some((v, i) => mappedOf[i] !== v)
  if (!gpt && !rename) return body
  let changed = false
  let k = 0
  // Rename every model part, then drop fields (the order keeps each part's place).
  const renamed = parts.map((p) => {
    if (!named(p, "model")) return p
    const i = k++
    if (mappedOf[i] === modelText[i]) return p
    changed = true
    const start = valueAt(p)
    return p.slice(0, start) + Buffer.from(mappedOf[i], "utf8").toString("latin1") + p.slice(start + valueOf(p).length)
  })
  const kept = gpt ? renamed.filter((p) => !named(p, "response_format")) : renamed
  // Parts are body-only (no delimiter line), so each is rejoined with the whole
  // `\r\n--boundary\r\n` line — the CRLF that ends it is part of the line.
  const joined = kept.join(`${sep}\r\n`)
  if (kept.length === parts.length && !changed) return body
  return Buffer.from(head + joined + (tailAt < 0 ? "" : s.slice(tailAt)), "latin1")
}

/**
 * Native Gemini relay (`/v1/gemini/<native path>` on a site): forward to the
 * platform's own Gemini endpoint verbatim. Non-streaming generateContent only
 * answers once the whole image is made, so the first byte may take minutes:
 * the background job runtime's UPSTREAM_FIRST_BYTE_MS applies when it is longer.
 */
export async function handleGeminiNativePassthrough(req: Request, res: Response, baseUrl: string, subpath: string, headers: Record<string, string>) {
  const cfg: UpstreamConfig = { baseUrl, apiKey: "", gateway: false, origin: "openai", native: false }
  // A Gemini client's `?key=` is ours, not the upstream's.
  const search = new URLSearchParams(req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?") + 1) : "")
  search.delete("key")
  const q = search.toString()
  const firstByteMs = Math.max(Number(process.env.UPSTREAM_FIRST_BYTE_MS) || 0, Number(process.env.PASSTHROUGH_FIRST_BYTE_MS) || 120_000)
  // No replay: generateContent is billable and the upstream may already have made
  // the image — not even the 403 branch may send it again (`noReplay`).
  return proxyRaw(req, res, cfg, subpath, { ...headers }, "gemini", { search: q ? `?${q}` : "", firstByteMs, retries: 0, noReplay: true })
}

/** Forward the request verbatim and stream the response back raw. */
async function proxyRaw(
  req: Request,
  res: Response,
  cfg: UpstreamConfig,
  subpath: string,
  headers: Record<string, string>,
  which: "openai" | "anthropic" | "gemini",
  opts: { search?: string; firstByteMs?: number; retries?: number; noReplay?: boolean } = {},
) {
  const method = (req.method || "POST").toUpperCase()
  const qIndex = req.originalUrl.indexOf("?")
  const search = opts.search ?? (qIndex >= 0 ? req.originalUrl.slice(qIndex) : "")
  const url = `${cfg.baseUrl}${subpath}${search}`

  // Image models are only served on /images/* — reject them anywhere else.
  const reqModel = Buffer.isBuffer(req.body) ? undefined : (req.body as { model?: unknown } | undefined)?.model
  if (!subpath.startsWith("/images/") && typeof reqModel === "string" && isImageModel(applyModelMap(reqModel))) {
    return res.status(400).json(imageModelMisuse(reqModel))
  }

  let bodyStr: string | Buffer | undefined
  if (Buffer.isBuffer(req.body)) {
    // Raw multipart (image edits/variations): forward bytes + original
    // content-type (it carries the boundary). MODEL_MAP can't apply here.
    headers["content-type"] = String(req.headers["content-type"] ?? "application/octet-stream")
    bodyStr = subpath.startsWith("/images/") ? stripGptImageMultipart(req.body, headers["content-type"]) : req.body
  } else if (method !== "GET" && method !== "HEAD") {
    if (which === "openai" && req.body && (req.body as { model?: string }).model) {
      const b = req.body as { model?: string; response_format?: unknown }
      b.model = applyModelMap(b.model!)
      if (subpath.startsWith("/images/") && isGptImage(b.model)) delete b.response_format
      if (subpath.startsWith("/images/") && isGptImage(b.model)) normalizeImageOutputJson(b as Record<string, unknown>)
      if (subpath === "/images/edits") normalizeImageEditJson(b as Record<string, unknown>)
      if (cfg.gateway) b.model = gatewayModelId(b.model) ?? b.model
    }
    // Always send content-type + a JSON body (even `{}`) on writes — some
    // gateways 400 a POST without a content-type (e.g. Codex's body-less cancel).
    headers["content-type"] = "application/json"
    bodyStr = JSON.stringify(req.body ?? {})
  }

  // Reasoning models (Codex on /v1/responses, o-series) can take well over the
  // default 30s first-byte window to emit their first token. Self-host has no
  // ~60s wall, so allow a generous first-byte timeout here; PASSTHROUGH_FIRST_BYTE_MS
  // overrides (default 120s). Keep retries low so a genuine hang fails fast.
  const fbEnv = Number(process.env.PASSTHROUGH_FIRST_BYTE_MS)
  const firstByteMs = opts.firstByteMs ?? (Number.isFinite(fbEnv) && fbEnv > 0 ? fbEnv : 120_000)
  // retries=3: a proxy ECONNRESET before the first byte is safe to retry and
  // recovers instantly; a genuine slow first byte doesn't retry (it succeeds
  // within firstByteMs), so this rarely adds latency.
  const upstreamRes = await fetchUpstream(url, { method, headers, body: bodyStr }, opts.retries ?? 3, firstByteMs, { noReplay: opts.noReplay })

  // Pass status + content-type through; stream the body raw (handles JSON & SSE).
  res.status(upstreamRes.status)
  const ct = upstreamRes.headers.get("content-type")
  if (ct) res.setHeader("content-type", ct)
  // A 429/529 from the account pool (image capacity full) says when to come back.
  const retryAfter = upstreamRes.headers.get("retry-after")
  if (retryAfter && (upstreamRes.status === 429 || upstreamRes.status === 529)) res.setHeader("retry-after", retryAfter)
  if (!upstreamRes.body) {
    res.end()
    return
  }
  const isSse = (ct ?? "").includes("text/event-stream")
  // Error bodies are small: buffer them and strip upstream URLs / platform
  // fingerprints (e.g. a hosting 404 page) before the client sees them.
  if (upstreamRes.status >= 400 && !isSse) {
    const text = await upstreamRes.text().catch(() => "")
    let out: string
    try {
      const j = redactDeep(JSON.parse(text)) as { request_id?: unknown; error?: { request_id?: unknown } }
      // The upstream's request id identifies the channel, not anything the client can use.
      if (j && typeof j === "object") {
        delete j.request_id
        if (j.error && typeof j.error === "object") delete j.error.request_id
      }
      out = JSON.stringify(j)
    } catch {
      out = redactUrls(text)
    }
    res.end(out)
    return
  }
  const reader = upstreamRes.body.getReader()
  res.on("close", () => safeCancel(reader))
  const stallMs = stallTimeoutMs()
  const t0 = Date.now()
  let sawTerminal = false // Responses stream reached a terminal event
  let abnormal = false // stall / mid-stream throw — stream did not end cleanly
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const result = await readWithStall(reader, stallMs)
      if (result === "stall") {
        logger.warn({ subpath, ms: Date.now() - t0 }, "passthrough stream stalled — aborting")
        safeCancel(reader)
        abnormal = true
        break
      }
      if (result.done) break
      if (result.value) {
        if (isSse && !sawTerminal) {
          const text = decoder.decode(result.value, { stream: true })
          // Responses terminal events; `[DONE]` covers the chat/completions shape.
          if (/response\.(completed|incomplete|failed)|message_stop|\[DONE\]/.test(text)) sawTerminal = true
        }
        res.write(Buffer.from(result.value))
      }
    }
  } catch (err) {
    logger.error({ err, subpath, ms: Date.now() - t0 }, `${which} passthrough stream error`)
    abnormal = true
  } finally {
    // If a Responses SSE stream ended WITHOUT a terminal event (upstream/Netlify
    // cut it mid-stream), synthesize `response.failed` so the client sees a clean,
    // parseable end instead of a bare EOF ("stream closed before response.completed").
    if (isSse && !sawTerminal && which !== "gemini" && !res.writableEnded) {
      logger.warn({ subpath, ms: Date.now() - t0, abnormal }, "responses stream ended without terminal event — synthesizing response.failed")
      const evt = {
        type: "response.failed",
        response: { status: "failed", error: { code: "upstream_incomplete", message: "upstream stream closed before completion" } },
      }
      try {
        res.write(`event: response.failed\ndata: ${JSON.stringify(evt)}\n\n`)
      } catch {
        /* ignore */
      }
    }
    if (!res.writableEnded) res.end()
  }
}
