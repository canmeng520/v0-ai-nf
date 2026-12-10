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
    const nr = await fetchGeminiNative(`/v1beta/models/${encodeURIComponent(target)}:generateContent`, body)
    if (nr) return sendNative(res, nr, stream, sse)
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
  const grace = setTimeout(open, Number(process.env.GEMINI_STREAM_HOLD_MS ?? 8000))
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
  const text = await r.text()
  let j: any = null
  try {
    j = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  if (r.status >= 400) {
    // Google's own errors are already this shape (a stream wraps them in an array);
    // the pool's and the gateway's are OpenAI-shaped.
    const native = Array.isArray(j) ? j[0] : j
    const body = native?.error?.status ? redactDeep(native) : toGeminiError(r.status, text)
    if (r.status === 429) res.setHeader("retry-after", r.headers.get("retry-after") ?? "5")
    return res.status(r.status).json(body)
  }
  if (!j || typeof j !== "object") return res.status(502).json(geminiError(502, "upstream returned an unreadable response"))
  if (!stream) return res.json(j)
  res.status(200)
  res.setHeader("content-type", sse ? "text/event-stream" : "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-cache")
  res.end(sse ? `data: ${JSON.stringify(j)}\r\n\r\n` : `[${JSON.stringify(j)}]`)
}
