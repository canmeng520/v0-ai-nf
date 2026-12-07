/**
 * Get big inline images past the Free-tier request cap by URL (self-hosted app only).
 *
 * Free-tier Netlify AI Gateway accounts refuse any request body over ~800 KB
 * ("Request size exceeds the allowed limit for your account tier"), which is
 * every Gemini image edit with a real photo in it. Only body bytes count: an
 * image the upstream fetches itself does not. So when a Gemini chat request is
 * over MEDIA_OFFLOAD_ABOVE, its biggest `data:` images are written to
 * MEDIA_DIR and swapped for `${MEDIA_PUBLIC_URL}/m/<random>.<ext>` — Google
 * fetches them from there (UA GoogleOther) while serving the request.
 *
 * Off unless MEDIA_PUBLIC_URL is set. The files live on disk, not in memory, so
 * during a hot update (old and new container on the same port via reusePort)
 * either one can serve a file the other wrote. Paths are 128-bit random, files
 * expire after MEDIA_TTL_MS, and nothing but GET/HEAD of such a path is served.
 */
import http from "node:http"
import { randomBytes } from "node:crypto"
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { logger } from "./logger.js"

/* eslint-disable @typescript-eslint/no-explicit-any */

const envNum = (name: string, dflt: number) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : dflt
}
const PUBLIC = (process.env.MEDIA_PUBLIC_URL ?? "").replace(/\/+$/, "")
const DIR = process.env.MEDIA_DIR || "/opt/ai-proxy/media-tmp"
// Under the ~800 KB cap with room for the rest of the request.
const ABOVE = envNum("MEDIA_OFFLOAD_ABOVE", 700_000)
// Images smaller than this stay inline (not worth a round trip).
const MIN_IMAGE = envNum("MEDIA_OFFLOAD_MIN", 32 * 1024)
// Long enough for failover retries and a slow model; the upstream fetches per attempt.
const TTL_MS = envNum("MEDIA_TTL_MS", 15 * 60_000)

const DATA_URL = /^data:(image\/(png|jpeg|jpg|webp|gif|heic|heif));base64,/i
const FILE_PATH = /^\/m\/([0-9a-f]{32})\.(png|jpeg|jpg|webp|gif|heic|heif)$/
const MIME: Record<string, string> = { jpg: "image/jpeg" }

export const mediaOffloadEnabled = () => Boolean(PUBLIC)

let server: http.Server | null = null
let sweeper: NodeJS.Timeout | null = null

function sweep() {
  try {
    const cutoff = Date.now() - TTL_MS
    for (const f of readdirSync(DIR)) {
      const p = join(DIR, f)
      try {
        if (statSync(p).mtimeMs < cutoff) unlinkSync(p)
      } catch {
        /* another container got it first */
      }
    }
  } catch (err) {
    logger.warn({ err }, "media-offload: sweep failed")
  }
}

/** Start the public file listener once (port from MEDIA_PORT or the public URL). */
function ensureServer() {
  if (server) return
  mkdirSync(DIR, { recursive: true })
  const url = new URL(PUBLIC)
  const port = envNum("MEDIA_PORT", Number(url.port) || 80)
  server = http.createServer(async (req, res) => {
    const m = FILE_PATH.exec((req.url ?? "").split("?")[0])
    if (!m || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404).end()
      return
    }
    const file = join(DIR, `${m[1]}.${m[2]}`)
    try {
      const st = await stat(file)
      if (Date.now() - st.mtimeMs > TTL_MS) throw new Error("expired")
      const buf = req.method === "GET" ? await readFile(file) : undefined
      res.writeHead(200, {
        "content-type": MIME[m[2]] ?? `image/${m[2]}`,
        "content-length": st.size,
        "cache-control": "no-store",
      })
      res.end(buf)
    } catch {
      res.writeHead(404).end()
    }
  })
  server.on("error", (err) => logger.error({ err, port }, "media-offload: listener error"))
  server.listen({ port, host: process.env.MEDIA_HOST || "0.0.0.0", reusePort: true }, () =>
    logger.info({ port, dir: DIR }, "media-offload listening"),
  )
  server.unref()
  sweeper = setInterval(sweep, 60_000)
  sweeper.unref()
}

/** Start the listener at boot when configured, so a fetch never races the first offload. */
export function startMediaOffload() {
  if (mediaOffloadEnabled()) ensureServer()
}

type Slot = { part: any; size: number }

/**
 * Move a Gemini chat request's biggest inline images to hosted URLs until the
 * JSON body is at or under MEDIA_OFFLOAD_ABOVE. Mutates `body`; a no-op when
 * offload is off, the body already fits, or there are no big inline images.
 */
export async function offloadInlineImages(body: any): Promise<void> {
  if (!mediaOffloadEnabled() || !Array.isArray(body?.messages)) return
  let size = Buffer.byteLength(JSON.stringify(body))
  if (size <= ABOVE) return

  const slots: Slot[] = []
  for (const msg of body.messages) {
    if (!Array.isArray(msg?.content)) continue
    for (const part of msg.content) {
      const url = part?.type === "image_url" ? part.image_url?.url : undefined
      if (typeof url === "string" && url.length >= MIN_IMAGE && DATA_URL.test(url)) slots.push({ part, size: url.length })
    }
  }
  if (!slots.length) return
  ensureServer()

  slots.sort((a, b) => b.size - a.size)
  const before = size
  let moved = 0
  for (const s of slots) {
    if (size <= ABOVE) break
    const url: string = s.part.image_url.url
    const m = DATA_URL.exec(url)!
    const ext = m[2].toLowerCase() === "jpg" ? "jpeg" : m[2].toLowerCase()
    const id = randomBytes(16).toString("hex")
    await writeFile(join(DIR, `${id}.${ext}`), Buffer.from(url.slice(m[0].length), "base64"))
    const hosted = `${PUBLIC}/m/${id}.${ext}`
    s.part.image_url = { ...s.part.image_url, url: hosted }
    size -= url.length - hosted.length
    moved++
  }
  logger.info({ model: body.model, moved, of: slots.length, before, after: size }, "media-offload: inline images moved to URLs")
}
