import type { Request, Response } from "express"
import { handleChatCompletions } from "./chat-completions.js"
import { listModels } from "../models.js"
import { readOidcToken, UpstreamUnreachableError } from "../upstream.js"
import { parseSseStream, safeCancel } from "../sse.js"
import { WebResShim } from "../web-adapter.js"
import { redactErrorMessage } from "../redact.js"
import { logger } from "../logger.js"
import { redactDeep } from "../redact.js"
import { wantsNative, openGeminiNative, readNativeBody, nativeModelId, isGeminiImageModel } from "../gemini-native.js"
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
    // A text model can stream natively: relay its chunks as they arrive rather
    // than buffering the answer. An image only exists once it is done, so image
    // streams keep the single-chunk (job-backed) path below.
    if (stream && !isGeminiImageModel(target)) {
      const call = openGeminiNative(`/v1beta/models/${encodeURIComponent(target)}:streamGenerateContent?alt=sse`, body)
      const answered = await streamNative(req, res, call, body, model, sse)
      if (answered) return answered
    } else {
      const call = callNative(`/v1beta/models/${encodeURIComponent(target)}:generateContent`, body)
      if (!stream) {
        const ans = await call
        if (ans) return sendNative(res, ans)
      } else {
        // A stream request still waiting after the hold gets its stream opened and
        // kept alive: a pool job can take minutes, longer than an idle client or
        // proxy waits. Quicker answers (errors included) keep their real status.
        let hold: ReturnType<typeof setTimeout> | undefined
        const quick = await Promise.race([call, new Promise<"pending">((r) => (hold = setTimeout(() => r("pending"), STREAM_HOLD_MS)))]).finally(() => clearTimeout(hold))
        if (quick === "pending") return streamNativeSlow(req, res, call, body, model, sse)
        if (quick) return sendNative(res, quick, stream, sse)
      }
    }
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

/** A native answer, already in Gemini shape (errors redacted). */
interface NativeAnswer {
  status: number
  body: unknown
  retryAfter?: string
}

/**
 * The native generateContent answer for a request, or null when this
 * deployment has no native route (the caller serves it by chat).
 *
 * The whole body is read here, so the hold a stream request races against
 * covers it too — not just the wait for headers, which would leave a slow image
 * body producing no downstream bytes. A transport failure is this route's
 * error: a 502 in Gemini shape, never a thrown OpenAI-shaped one.
 */
async function callNative(path: string, body: Record<string, any>): Promise<NativeAnswer | null> {
  let opened
  try {
    opened = await openGeminiNative(path, body)
  } catch (err) {
    logger.warn({ err, path }, "gemini native: call failed")
    return { status: 502, body: geminiError(502, redactErrorMessage(err)) }
  }
  if (!opened || opened.noRelay) return null
  try {
    return nativeAnswer(await readNativeBody(opened.res))
  } catch (err) {
    logger.warn({ err, path }, "gemini native: body read failed")
    return { status: 502, body: geminiError(502, redactErrorMessage(err)) }
  }
}

/** Answer with a native generateContent result. */
function sendNative(res: Response, ans: NativeAnswer, stream = false, sse = false) {
  if (ans.status >= 400) {
    if (ans.status === 429 || ans.status === 529) res.setHeader("retry-after", ans.retryAfter ?? "5")
    return res.status(ans.status).json(ans.body)
  }
  if (!stream) return res.json(ans.body)
  res.status(200)
  res.setHeader("content-type", sse ? "text/event-stream" : "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-cache")
  res.end(oneChunk(ans.body, sse))
}

/** A native answer's status and text as status + Gemini-shaped body. */
function nativeAnswer(r: { status: number; text: string; headers: Headers }): NativeAnswer {
  let j: any = null
  try {
    j = JSON.parse(r.text)
  } catch {
    /* not JSON */
  }
  const retryAfter = r.headers.get("retry-after") ?? undefined
  if (r.status >= 400) {
    // Google's own errors are already this shape (a stream wraps them in an array);
    // the pool's and the gateway's are OpenAI-shaped or plain text. Both may name hosts.
    const native = Array.isArray(j) ? j[0] : j
    return { status: r.status, retryAfter, body: redactDeep(native?.error?.status ? native : toGeminiError(r.status, r.text)) }
  }
  if (!j || typeof j !== "object") return { status: 502, body: geminiError(502, "upstream returned an unreadable response") }
  return { status: 200, body: j }
}

/** A buffered answer's chunks: `streamGenerateContent` may hand back a JSON array. */
const chunksOf = (body: unknown) => (Array.isArray(body) ? body : [body])

/** The whole answer of a stream request as its chunk(s). */
const oneChunk = (body: unknown, sse: boolean) =>
  sse
    ? chunksOf(body).map((j) => `data: ${JSON.stringify(j)}\r\n\r\n`).join("")
    : `[${chunksOf(body).map((j) => JSON.stringify(j)).join(",")}]`

/**
 * Stream request, native call still running past the hold: send the 200 now and
 * a blank line every NATIVE_KEEPALIVE_MS until the answer (or an error) goes out
 * as the one chunk. Blank lines are what both forms skip — an SSE comment
 * (`: …`) would trip SDK parsers that only expect `data:` lines.
 */
async function streamNativeSlow(req: Request, res: Response, call: Promise<NativeAnswer | null>, body: Record<string, any>, model: string, sse: boolean) {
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
    const ans = await call
    out = ans ? ans.body : await chatAsOneChunk(req, body, model)
  } catch (err) {
    logger.warn({ err, model }, "gemini native stream failed")
    out = geminiError(502, redactErrorMessage(err))
  } finally {
    clearInterval(timer)
  }
  if (!res.writableEnded && !res.destroyed) res.end(oneChunk(out, sse))
}

/**
 * A text stream straight from the native API, chunk by chunk. `null` = no native
 * route here (the caller streams through chat instead). Errors that come back
 * before the hold keep their real status.
 */
/** An opened native call (see gemini-native.ts `openGeminiNative`). */
type NativeOpened = { res: globalThis.Response; preread?: boolean; noRelay?: boolean }

async function streamNative(
  req: Request,
  res: Response,
  call: Promise<NativeOpened | null>,
  body: Record<string, any>,
  model: string,
  sse: boolean,
): Promise<Response | null> {
  let hold: ReturnType<typeof setTimeout> | undefined
  const PENDING = Symbol("pending")
  let race: NativeOpened | null | typeof PENDING
  try {
    race = await Promise.race([call, new Promise<typeof PENDING>((r) => (hold = setTimeout(() => r(PENDING), STREAM_HOLD_MS)))]).finally(() => clearTimeout(hold))
  } catch (err) {
    // A connection failure before the hold: no headers yet, so answer in Gemini
    // shape rather than letting Express send its generic (OpenAI-shaped) error.
    logger.warn({ err, model }, "gemini native stream failed")
    if (res.headersSent) throw err
    return res.status(502).json(geminiError(502, redactErrorMessage(err)))
  }

  // Headers in time: an error keeps its status, a stream relays as is.
  if (race !== PENDING) {
    const fast = race as NativeOpened | null
    if (!fast || fast.noRelay) return null
    if (fast.res.status >= 400) {
      try {
        sendNative(res, nativeAnswer(await readNativeBody(fast.res)))
      } catch (err) {
        logger.warn({ err, model }, "gemini native stream failed")
        if (!res.headersSent) sendNative(res, { status: 502, body: geminiError(502, redactErrorMessage(err)) })
      }
      return res
    }
    return relayNative(res, fast.res, model, sse, undefined, askedCandidates(body))
  }

  // Still waiting: open the stream now and keep it alive until the chunks come.
  // A client that left while we waited gets no stream (the call can take
  // minutes): its upstream answer is cancelled when it lands.
  if (res.destroyed || res.writableEnded) {
    call.then((o) => (o && !o.preread ? safeCancel(o.res.body) : undefined)).catch(() => {})
    return res
  }
  const out = openStream(res, sse)
  let opened: NativeOpened | null
  try {
    opened = await call
  } catch (err) {
    logger.warn({ err, model }, "gemini native stream failed")
    out.emit(geminiError(502, redactErrorMessage(err)))
    return out.close()
  }
  // Every later failure closes the stream here: an interval left running after
  // the read throws would hold the response object forever.
  try {
    if (!opened || opened.noRelay) {
      out.emit(await chatAsOneChunk(req, body, model))
      return out.close()
    }
    if (opened.res.status >= 400) {
      out.emit(nativeAnswer(await readNativeBody(opened.res)).body)
      return out.close()
    }
    return await relayNative(res, opened.res, model, sse, out, askedCandidates(body))
  } catch (err) {
    logger.warn({ err, model }, "gemini native stream failed")
    out.emit(geminiError(502, redactErrorMessage(err)))
    return out.close()
  }
}

/** Candidates the request asked for: a stream must end with that many finishReasons.
 * Either spelling of either level counts — the body is forwarded as sent, so a
 * client may mix them (generationConfig.candidate_count). */
function askedCandidates(body: Record<string, any>): number {
  const g = { ...(body?.generation_config ?? {}), ...(body?.generationConfig ?? {}) }
  const n = g.candidateCount ?? g.candidate_count
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 1
}

/** Tracks whether a native answer said it was complete: every requested candidate
 * has a finishReason, or the prompt (or an error event) ended it. A relay cut at
 * its time limit closes without that, and an SDK would take the partial answer as
 * the finished one unless told otherwise. candidateCount is in from the start, so
 * a candidate that never appears at all is caught too. */
function completer(asked: number) {
  let need = asked
  let blocked = false
  const finished = new Set<number>()
  return {
    see(j: any) {
      if (j?.error || j?.promptFeedback?.blockReason) blocked = true
      if (Array.isArray(j?.candidates)) {
        for (const cand of j.candidates) {
          const i = typeof cand?.index === "number" ? cand.index : 0
          if (i + 1 > need) need = i + 1
          if (cand?.finishReason) finished.add(i)
        }
      }
    },
    get ok() {
      return blocked || finished.size >= need
    },
    get why() {
      return { finished: finished.size, need }
    },
  }
}

/** Relay a native stream's chunks into the client's stream (opened here, unless given). */
async function relayNative(res: Response, r: globalThis.Response, model: string, sse: boolean, opened?: OpenedStream, asked = 1): Promise<Response> {
  const out = opened ?? openStream(res, sse)
  // The client may have gone before the answer arrived: nothing to relay, and
  // nothing to read either (the answer is cancelled, not drained).
  if (res.destroyed || res.writableEnded) {
    safeCancel(r.body)
    return out.close()
  }
  const ct = r.headers.get("content-type") ?? ""
  if (!r.body || !ct.includes("text/event-stream")) {
    // A relay that buffered the answer anyway: its chunks, one at a time (a
    // native stream wraps them in an array, which SSE must not relay as one).
    // The completion check is the same — the content type doesn't decide
    // whether a missing candidate is reported.
    const done = completer(asked)
    try {
      const ans = nativeAnswer(await readNativeBody(r))
      for (const j of chunksOf(ans.body)) {
        done.see(j)
        out.emit(j)
      }
      if (!done.ok) {
        logger.warn({ model, ...done.why }, "gemini native stream ended before completion")
        out.emit(geminiError(504, "The upstream stream ended before the response was complete. Please retry."))
      }
    } catch (err) {
      logger.warn({ err, model }, "gemini native stream failed")
      out.emit(geminiError(502, redactErrorMessage(err)))
    }
    return out.close()
  }
  // A client that goes away mid-answer cancels the upstream too: the existing
  // chat stream does the same, and otherwise a long generation is read to the end
  // for nobody.
  const src = r.body.getReader()
  const onClose = () => safeCancel(src)
  res.on("close", onClose)
  const relayed = new ReadableStream<Uint8Array>({
    pull: async (c) => {
      try {
        const { value, done } = await src.read()
        if (done) c.close()
        else c.enqueue(value)
      } catch (err) {
        c.error(err)
      }
    },
    cancel: () => safeCancel(src),
  })
  const done = completer(asked)
  try {
    for await (const ev of parseSseStream(relayed)) {
      if (!ev.data || ev.data === "[DONE]") continue
      let j: any
      try {
        j = JSON.parse(ev.data)
      } catch {
        continue
      }
      if (j?.error) {
        logger.warn({ model, msg: j.error.message }, "gemini native stream: upstream error event")
        out.emit(redactDeep(j))
        done.see(j)
        break
      }
      done.see(j)
      out.emit(j)
    }
    if (!done.ok) {
      logger.warn({ model, ...done.why }, "gemini native stream ended before completion")
      out.emit(geminiError(504, "The upstream stream ended before the response was complete. Please retry."))
    }
  } catch (err) {
    // A client going away is not ours to report (the cancel surfaces here as an error).
    if (!res.destroyed && !res.writableEnded) {
      logger.warn({ err, model }, "gemini native stream failed")
      out.emit(geminiError(502, redactErrorMessage(err)))
    }
  } finally {
    res.off("close", onClose)
    out.close()
  }
  return res
}

interface OpenedStream {
  emit: (obj: unknown) => void
  close: () => Response
}

/** Open the downstream stream: its headers, a first blank line, then keepalives. */
function openStream(res: Response, sse: boolean): OpenedStream {
  res.status(200)
  res.setHeader("content-type", sse ? "text/event-stream" : "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-cache")
  res.setHeader("x-accel-buffering", "no")
  res.flushHeaders?.()
  // Blank lines (whitespace in the array form) are what both parsers skip.
  const beat = () => {
    if (!res.writableEnded && !res.destroyed) res.write("\n")
  }
  beat()
  const timer = setInterval(beat, NATIVE_KEEPALIVE_MS)
  let sent = 0
  return {
    emit(obj) {
      if (res.writableEnded || res.destroyed) return
      const json = JSON.stringify(obj)
      if (sse) res.write(`data: ${json}\r\n\r\n`)
      else res.write(`${sent === 0 ? "[" : ",\r\n"}${json}`)
      sent++
    },
    close() {
      clearInterval(timer)
      if (!res.writableEnded && !res.destroyed) res.end(sse ? "" : sent === 0 ? "[]" : "]")
      return res
    },
  }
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
