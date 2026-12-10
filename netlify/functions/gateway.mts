// Netlify Function that owns ALL gateway traffic (health, models, chat, messages).
//
// It reuses the exact same handlers as the Express app (local + Vercel) via a
// tiny Web⇄Express adapter, so routing, auth, format conversion and SSE streaming
// live in one place under api/_lib. Bound directly to the public paths through
// `config.path` below, so the original request URL reaches this function
// unchanged (no netlify.toml rewrites, no lost path segments).
import type { Request as ExpressRequest, Response as ExpressResponse } from "express"
import { toExpressReq, WebResShim } from "../../api/_lib/web-adapter.js"
import { isAuthorized, UNAUTHORIZED_BODY } from "../../api/_lib/auth.js"
import { buildHealth } from "../../api/_lib/health.js"
import { listModels, debugEnabled } from "../../api/_lib/models.js"
import { handleChatCompletions } from "../../api/_lib/routes/chat-completions.js"
import { handleMessages } from "../../api/_lib/routes/messages.js"
import { handleOpenAIPassthrough, handleAnthropicPassthrough } from "../../api/_lib/routes/passthrough.js"
import { redactErrorMessage } from "../../api/_lib/redact.js"
import { UpstreamUnreachableError } from "../../api/_lib/upstream.js"
import { runDiag } from "../../api/_lib/diag.js"
import { logger } from "../../api/_lib/logger.js"
import { submitImageJob, startImageJob, pollImageJob, readJobStream } from "../../api/_lib/image-jobs.js"
import { handleGeminiRelay, hasGeminiNativeRoute } from "../../api/_lib/gemini-native.js"
import { serveGeminiImages, isGeminiImagesCall } from "../../api/_lib/routes/gemini-images.js"

export default async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const pathname = url.pathname
  const debug = debugEnabled() && (url.searchParams.get("debug") === "1" || url.searchParams.get("debug") === "true")
  const res = new WebResShim(request.signal)

  // Request log — mirrors the Express middleware (method, path, status, ms).
  const t0 = Date.now()
  res.on("finish", () => {
    logger.info({ method: request.method, path: pathname, status: res.statusCode, ms: Date.now() - t0 }, "request")
  })

  // CORS — mirrors the Express `cors({ origin: true })` middleware.
  res.setHeader("access-control-allow-origin", request.headers.get("origin") ?? "*")
  res.setHeader("vary", "Origin")
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS")
  res.setHeader(
    "access-control-allow-headers",
    request.headers.get("access-control-request-headers") ?? "authorization,x-api-key,content-type,anthropic-version",
  )

  if (request.method === "OPTIONS") {
    res.status(204).end()
    return res.getResponse()
  }

  const req = await toExpressReq(request, pathname)
  // Cast: the shims implement exactly the slice of Express req/res the handlers use.
  const xreq = req as unknown as ExpressRequest
  const xres = res as unknown as ExpressResponse

  // Image jobs answer with plain Responses (no streaming), outside dispatch.
  if (pathname.startsWith("/v1/jobs/")) {
    if (!isAuthorized((n) => request.headers.get(n) ?? undefined)) {
      return new Response(JSON.stringify(UNAUTHORIZED_BODY), { status: 401, headers: { "content-type": "application/json" } })
    }
    if (request.method === "POST" && pathname === "/v1/jobs/start") return startImageJob(request, req.body)
    if (request.method === "POST") return submitImageJob(request, req.body, pathname)
    if (request.method === "GET" && pathname.endsWith("/stream")) return readJobStream(pathname, url)
    if (request.method === "GET") return pollImageJob(pathname, url)
  }

  // Run the matched handler WITHOUT awaiting completion, then return the response
  // as soon as headers commit — streaming handlers keep writing the body after.
  void dispatch(pathname, request.method, xreq, res).catch((err) => {
    if (!res.headersSent) {
      if (err instanceof UpstreamUnreachableError) {
        res.status(502).json({ error: { message: redactErrorMessage(err), type: "upstream_unreachable", code: 502 } })
      } else {
        res.status(500).json({
          error: { message: err instanceof Error ? redactErrorMessage(err) : "internal server error", type: "internal_error" },
        })
      }
    } else if (!res.writableEnded) {
      res.end()
    }
  })

  return res.getResponse()

  // ----- routing (shares the same handlers as api/_lib/app.ts) -----
  async function dispatch(path: string, method: string, r: ExpressRequest, w: WebResShim) {
    const authed = () => {
      if (isAuthorized((n) => r.header(n) ?? undefined)) return true
      w.status(401).json(UNAUTHORIZED_BODY)
      return false
    }

    if ((path === "/api/healthz" || path === "/healthz") && method === "GET") {
      w.json(buildHealth({}))
      return
    }

    // Claude Code telemetry sink — must never error; auth-free 200 no-op.
    if (path === "/api/event_logging/batch") {
      w.status(200).json({})
      return
    }

    if (path === "/v1/models" && method === "GET") {
      if (!authed()) return
      const ml = await listModels({}, { debug })
      w.json({ object: "list", data: ml.data, ...(ml._debug ? { _debug: ml._debug } : {}) })
      return
    }

    if (path === "/v1/diag" && method === "GET") {
      if (!authed()) return
      w.json(await runDiag({}, Object.fromEntries(url.searchParams)))
      return
    }

    if (path === "/v1/alpha/search") {
      if (!authed()) return
      await handleOpenAIPassthrough(r, xres, "/alpha/search")
      return
    }

    // Codex tries wss://…/v1/responses first (Netlify can't upgrade → the client
    // falls back to this HTTP+SSE POST). Subpaths (/responses/{id}/cancel,
    // /responses/compact, …) forward verbatim too.
    if (path === "/v1/responses" || path.startsWith("/v1/responses/")) {
      if (!authed()) return
      await handleOpenAIPassthrough(r, xres, path.slice("/v1".length))
      return
    }

    if (path === "/v1/embeddings") {
      if (!authed()) return
      await handleOpenAIPassthrough(r, xres, "/embeddings")
      return
    }

    // Image models (gpt-image-*): /v1/images/generations etc., JSON bodies.
    if (path.startsWith("/v1/images/")) {
      if (!authed()) return
      const sub = path.slice("/v1".length)
      // Gemini image models answer through generateContent (see gemini-images.ts) —
      // but only where there is a native route. A custom upstream that serves the
      // Images API itself keeps the passthrough it had (GEMINI_NATIVE=off included).
      if (hasGeminiNativeRoute() && isGeminiImagesCall(r, sub)) await serveGeminiImages(r, xres, sub)
      else await handleOpenAIPassthrough(r, xres, sub)
      return
    }

    // Native Gemini (/v1/gemini/v1beta/…) → the platform's own Gemini endpoint,
    // for what the OpenAI surface can't carry (imageConfig, built-in tools).
    if (path.startsWith("/v1/gemini/")) {
      // Gemini clients may pass the key as `?key=` (bearerAuth accepts that on Express).
      const queryKey = url.searchParams.get("key") ?? undefined
      if (!isAuthorized((n) => r.header(n) ?? (n === "x-goog-api-key" ? queryKey : undefined))) {
        w.status(401).json(UNAUTHORIZED_BODY)
        return
      }
      await handleGeminiRelay(r, xres, path.slice("/v1/gemini".length))
      return
    }

    if (path === "/v1/chat/completions" && method === "POST") {
      if (!authed()) return
      await handleChatCompletions(r, xres)
      return
    }

    // Claude Code pre-flight token counting — Anthropic-native passthrough.
    if (path === "/v1/messages/count_tokens" && method === "POST") {
      if (!authed()) return
      await handleAnthropicPassthrough(r, xres, "/v1/messages/count_tokens")
      return
    }

    if (path === "/v1/messages" && method === "POST") {
      if (!authed()) return
      await handleMessages(r, xres)
      return
    }

    w.status(404).json({ error: { message: `Not found: ${method} ${path}`, type: "not_found" } })
  }
}

export const config = {
  path: [
    "/api/healthz",
    "/healthz",
    "/api/event_logging/batch",
    "/v1",
    "/v1/models",
    "/v1/diag",
    "/v1/alpha/search",
    "/v1/responses",
    "/v1/responses/*",
    "/v1/embeddings",
    "/v1/images/*",
    "/v1/jobs/*",
    "/v1/gemini/*",
    "/v1/chat/completions",
    "/v1/messages",
    "/v1/messages/count_tokens",
  ],
}
