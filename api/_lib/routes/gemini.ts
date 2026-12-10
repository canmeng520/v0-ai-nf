import type { Request, Response } from "express"
import { handleChatCompletions } from "./chat-completions.js"
import { listModels } from "../models.js"
import { readOidcToken, UpstreamUnreachableError } from "../upstream.js"
import { parseSseStream, safeCancel } from "../sse.js"
import { WebResShim } from "../web-adapter.js"
import { redactErrorMessage } from "../redact.js"
import { logger } from "../logger.js"
import { redactDeep } from "../redact.js"
import { wantsNative, fetchGeminiNative, nativeModelId } from "../gemini-native.js"
import {
  geminiError,
  toGeminiError,
  parseModelAction,
  geminiToOpenAIRequest,
  openAIToGeminiResponse,
  GeminiStreamConverter,
  geminiModelEntry,
  estimateTokens,
} from "../gemini.js"

/* eslint-disable @typescript-eslint/no-explicit-any */

// How long a stream request may go without a response (status + headers).
const STREAM_HOLD_MS = Number(process.env.GEMINI_STREAM_HOLD_MS ?? 8000)
const NATIVE_KEEPALIVE_MS = 10_000

/** `/v1beta/models/{rest}` or `/v1/models/{rest}` → `{rest}`. */
const restOf = (req: Request) => req.path.replace(/^\/v1(beta)?\/models\/?/, "")

/**
 * Run the normal /v1/chat/completions pipeline in-process (failover, Claude
 * conversion, stream watchdogs all apply) and hand back its Web Response.
 * Aborting `res` cancels the inner stream, which cancels the upstream.
 */
export async function runChat(req: Request, body: Record<string, unknown>): Promise<globalThis.Response> {
  const shim = new WebResShim()
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v
  const inner = {
    method: "POST",
    path: "/v1/chat/completions",
    originalUrl: "/v1/chat/completions",
    headers,
    header: (n: string) => headers[n.toLowerCase()],
    body,
  }
  handleChatCompletions(inner as never, shim as never).catch((err) => {
    logger.error({ err }, "gemini: chat pipeline error")
    if (!shim.headersSent) {
      const code = err instanceof UpstreamUnreachableError ? 502 : 500
      shim.status(code).json({ error: { message: redactErrorMessage(err) } })
    } else if (!shim.writableEnded) shim.end()
  })
  return shim.getResponse()
}

/** GET /v1beta/models and /v1beta/models/{model}. */
export async function handleGeminiModels(req: Request, res: Response) {
  const { data } = await listModels({ oidcToken: readOidcToken(req) })
  const entries = (data as any[]).map((m) => geminiModelEntry({ id: m.id, context_window: m.context_window ?? 0 }))
  const rest = restOf(req)
  if (!rest) return res.json({ models: entries })
  const { model } = parseModelAction(rest)
  const hit = entries.find((e) => e.baseModelId === model)
  return hit ? res.json(hit) : res.status(404).json(geminiError(404, `models/${model} is not found.`))
}

/** POST /v1beta/models/{model}:{generateContent|streamGenerateContent|countTokens}. */
export async function handleGemini(req: Request, res: Response) {
  const { model, action } = parseModelAction(restOf(req))
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>
  if (!model) return res.status(400).json(geminiError(400, "Missing model in the request path."))

  if (action === "countTokens") return res.json({ totalTokens: estimateTokens(body) })
  if (action !== "generateContent" && action !== "streamGenerateContent") {
    return res.status(404).json(geminiError(404, `Method '${action ?? ""}' is not supported by this endpoint.`))
  }

  const stream = action === "streamGenerateContent"
  const sse = req.query.alt === "sse"

  // Image settings / built-in tools: the native API, when this deployment has one.
  // Decided on the model that would run (MODEL_MAP applied), not the one named.
  const target = nativeModelId(model)
  if (wantsNative(body, target)) {
    const call = fetchGeminiNative(`/v1beta/models/${encodeURIComponent(target)}:generateContent`, body)
    // A stream request still waiting after the hold gets its stream opened and
    // kept alive: a pool job can take minutes, longer than an idle client or
    // proxy waits. Quicker answers (errors included) keep their real status.
    let hold: ReturnType<typeof setTimeout> | undefined
    const quick = stream
      ? await Promise.race([call, new Promise<"pending">((r) => (hold = setTimeout(() => r("pending"), STREAM_HOLD_MS)))]).finally(() => clearTimeout(hold))
      : await call
    if (quick === "pending") return streamNativeSlow(req, res, call, body, model, sse)
    if (quick) return sendNative(res, quick, stream, sse)
  }

  const oai = geminiToOpenAIRequest(body, model, stream)
  if (!(oai.messages as unknown[]).length) return res.status(400).json(geminiError(400, "contents is not specified"))

  const r = await runChat(req, oai)
  const ct = r.headers.get("content-type") ?? ""
  const rb = r.body

  if (r.status >= 400 || !rb || (stream && !ct.includes("text/event-stream"))) {
    const text = rb ? await r.text() : ""
    // A 2xx JSON answer to a stream request should not happen; treat as an error.
    return res.status(r.status >= 400 ? r.status : 502).json(toGeminiError(r.status >= 400 ? r.status : 502, text))
  }

  if (!stream) {
    const text = await r.text()
    try {
      return res.json(openAIToGeminiResponse(JSON.parse(text), model))
    } catch {
      return res.status(502).json(geminiError(502, "upstream returned an unreadable response"))
    }
  }

  // Streaming: `?alt=sse` (what the SDKs use) → SSE; otherwise a streamed JSON array.
  const src = rb.getReader()
  res.on("close", () => safeCancel(src))
  const body2 = new ReadableStream<Uint8Array>({
    pull: async (c) => {
      const { value, done } = await src.read()
      if (done) c.close()
      else c.enqueue(value)
    },
    cancel: () => safeCancel(src),
  })

  // Hold the 200 until the first real chunk (or a short grace, so a slow first
  // token can't trip a hosting edge's no-response timeout). An upstream that
  // fails in-band before any content — a 200 stream whose first event is an
  // error, e.g. an account running out of quota — then gets a real 429/503 the
  // client's SDK retries, instead of an empty "successful" answer.
  let opened = false
  const open = () => {
    if (opened) return
    opened = true
    clearTimeout(grace)
    res.status(200)
    res.setHeader("content-type", sse ? "text/event-stream" : "application/json; charset=utf-8")
    res.setHeader("cache-control", "no-cache")
    res.flushHeaders?.()
  }
  const grace = setTimeout(open, STREAM_HOLD_MS)
  let sent = 0
  const emit = (obj: unknown) => {
    open()
    const json = JSON.stringify(obj)
    if (sse) res.write(`data: ${json}\r\n\r\n`)
    else res.write(`${sent === 0 ? "[" : ",\r\n"}${json}`)
    sent++
  }

  const conv = new GeminiStreamConverter(model)
  let errored = false
  try {
    for await (const ev of parseSseStream(body2)) {
      if (!ev.data || ev.data === "[DONE]") continue
      let j: any
      try {
        j = JSON.parse(ev.data)
      } catch {
        continue
      }
      if (j?.error) {
        const msg = String(j.error.message ?? "upstream error")
        logger.warn({ model, msg, early: !opened }, "gemini stream: upstream error event")
        if (!opened) {
          // Nothing sent yet: answer with a status the client retries.
          clearTimeout(grace)
          const code = /usage exceeded|throttl|rate.?limit|quota|exhausted|429|credit/i.test(msg) ? 429 : 503
          if (code === 429) res.setHeader("retry-after", "5")
          res.status(code).json(geminiError(code, msg))
          safeCancel(src)
          return
        }
        emit(geminiError(502, msg))
        errored = true
        break
      }
      for (const c of conv.push(j)) emit(c)
    }
    for (const c of conv.end()) emit(c)
    // The upstream closed without finishing (e.g. the hosting function was cut
    // at its time limit): say so instead of ending as if the answer were whole.
    if (!errored && !conv.completed) {
      logger.warn({ model }, "gemini stream ended before completion")
      emit(geminiError(504, "The upstream stream ended before the response was complete. Please retry."))
    }
  } catch (err) {
    logger.warn({ err }, "gemini stream conversion aborted")
    emit(geminiError(504, redactErrorMessage(err)))
  } finally {
    clearTimeout(grace)
    if (!res.writableEnded) {
      open()
      if (!sse) res.write(sent === 0 ? "[]" : "]")
      res.end()
    }
  }
}

/**
 * Answer with a native generateContent result. A stream request gets it as a
 * single chunk: the image only exists once it is done, and a non-streaming call
 * is what the pool can run as a background job.
 */
async function sendNative(res: Response, r: globalThis.Response, stream: boolean, sse: boolean) {
  const out = await readNative(r)
  if (out.status >= 400) {
    if (out.status === 429) res.setHeader("retry-after", r.headers.get("retry-after") ?? "5")
    return res.status(out.status).json(out.body)
  }
  if (!stream) return res.json(out.body)
  res.status(200)
  res.setHeader("content-type", sse ? "text/event-stream" : "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-cache")
  res.end(oneChunk(out.body, sse))
}

/** A native generateContent answer as status + Gemini-shaped body. */
async function readNative(r: globalThis.Response): Promise<{ status: number; body: unknown }> {
  const text = await r.text()
  let j: any = null
  try {
    j = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  if (r.status >= 400) {
    // Google's own errors are already this shape (a stream wraps them in an array);
    // the pool's and the gateway's are OpenAI-shaped or plain text. Both may name hosts.
    const native = Array.isArray(j) ? j[0] : j
    return { status: r.status, body: redactDeep(native?.error?.status ? native : toGeminiError(r.status, text)) }
  }
  if (!j || typeof j !== "object") return { status: 502, body: geminiError(502, "upstream returned an unreadable response") }
  return { status: 200, body: j }
}

/** The whole answer of a stream request as its single chunk. */
const oneChunk = (body: unknown, sse: boolean) => (sse ? `data: ${JSON.stringify(body)}\r\n\r\n` : `[${JSON.stringify(body)}]`)

/**
 * Stream request, native call still running past the hold: send the 200 now and
 * a blank line every NATIVE_KEEPALIVE_MS until the answer (or an error) goes out
 * as the one chunk. Blank lines are what both forms skip — an SSE comment
 * (`: …`) would trip SDK parsers that only expect `data:` lines.
 */
async function streamNativeSlow(req: Request, res: Response, call: Promise<globalThis.Response | null>, body: Record<string, any>, model: string, sse: boolean) {
  res.status(200)
  res.setHeader("content-type", sse ? "text/event-stream" : "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-cache")
  res.setHeader("x-accel-buffering", "no")
  res.flushHeaders?.()
  const beat = () => {
    if (!res.writableEnded && !res.destroyed) res.write("\n")
  }
  beat()
  const timer = setInterval(beat, NATIVE_KEEPALIVE_MS)
  let out: unknown
  try {
    const nr = await call
    out = nr ? (await readNative(nr)).body : await chatAsOneChunk(req, body, model)
  } catch (err) {
    logger.warn({ err, model }, "gemini native stream failed")
    out = geminiError(err instanceof UpstreamUnreachableError ? 502 : 500, redactErrorMessage(err))
  } finally {
    clearInterval(timer)
  }
  if (!res.writableEnded && !res.destroyed) res.end(oneChunk(out, sse))
}

/** The chat conversion, non-streaming, for a stream that is already open (the site had no relay). */
async function chatAsOneChunk(req: Request, body: Record<string, any>, model: string): Promise<unknown> {
  const oai = geminiToOpenAIRequest(body, model, false)
  if (!(oai.messages as unknown[]).length) return geminiError(400, "contents is not specified")
  const r = await runChat(req, oai)
  const text = await r.text()
  if (r.status >= 400) return toGeminiError(r.status, text)
  try {
    return openAIToGeminiResponse(JSON.parse(text), model)
  } catch {
    return geminiError(502, "upstream returned an unreadable response")
  }
}
