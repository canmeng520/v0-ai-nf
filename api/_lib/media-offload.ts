/**
 * Get big Gemini requests past the Free-tier request cap by URL (self-hosted app only).
 *
 * Free-tier Netlify AI Gateway accounts refuse any request body over ~800 KB
 * ("Request size exceeds the allowed limit for your account tier"). Only body
 * bytes count: content Google fetches itself (UA GoogleOther) does not. So when
 * a Gemini chat request is over MEDIA_OFFLOAD_ABOVE, its biggest pieces are
 * written to MEDIA_DIR and passed as `${MEDIA_PUBLIC_URL}/m/<id>.<ext>` URLs in
 * `image_url` parts, which Gemini reads for images and for text/plain alike.
 *
 * Where a piece may go, as measured on gemini-3.x / 4 through the gateway:
 *  - user message: image or text part → URL part in place.
 *  - tool result: a URL in the tool message is read but not always used
 *    (gemini-3.1-pro re-called the tool), so the tool message keeps a short
 *    pointer and the file rides in a user message right after the tool block.
 *  - system/developer: no URL parts allowed there, so it keeps a pointer and
 *    the file goes first in the first user message (its rules are still followed).
 *  - assistant: left alone. text/markdown is refused; text is served as text/plain.
 *
 * Off unless MEDIA_PUBLIC_URL is set. Ids are an HMAC of the content, so an
 * agent re-sending the same history each turn gets the same URLs (one file,
 * mtime refreshed) and can't be guessed without the content and the key.
 * Files live on disk so either container of a hot update can serve them, and
 * expire after MEDIA_TTL_MS. Only GET/HEAD of such a path is served.
 */
import http from "node:http"
import { createHmac, randomBytes } from "node:crypto"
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
// Pieces smaller than this stay inline (not worth a round trip).
const MIN_PIECE = envNum("MEDIA_OFFLOAD_MIN", 32 * 1024)
// Long enough for failover retries and a slow model; the upstream fetches per attempt.
const TTL_MS = envNum("MEDIA_TTL_MS", 15 * 60_000)
// Same key in every container (so the same content maps to the same id); random if unset.
const KEY = process.env.MEDIA_KEY || process.env.PROXY_API_KEY || randomBytes(32).toString("hex")

// Inline data Gemini can also take by URL: images, and (from native inlineData) PDFs and plain text.
const DATA_URL = /^data:(image\/(png|jpeg|jpg|webp|gif|heic|heif)|application\/(pdf)|text\/(plain));base64,/i
const FILE_PATH = /^\/m\/([0-9a-f]{32})\.(png|jpeg|jpg|webp|gif|heic|heif|txt|pdf)$/
const MIME: Record<string, string> = { jpg: "image/jpeg", txt: "text/plain; charset=utf-8", pdf: "application/pdf" }
/** File extension for a DATA_URL match. */
const extOf = (m: RegExpExecArray) => (m[2] ? (m[2].toLowerCase() === "jpg" ? "jpeg" : m[2].toLowerCase()) : m[3] ? "pdf" : "txt")

export const mediaOffloadEnabled = () => Boolean(PUBLIC)

let server: http.Server | null = null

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
  setInterval(sweep, 60_000).unref()
}

/** Start the listener at boot when configured, so a fetch never races the first offload. */
export function startMediaOffload() {
  if (mediaOffloadEnabled()) ensureServer()
}

/** Write `buf` under a content-derived id (rewriting refreshes the TTL) and return its URL. */
async function host(buf: Buffer, ext: string): Promise<string> {
  const id = createHmac("sha256", KEY).update(ext).update(buf).digest("hex").slice(0, 32)
  const file = join(DIR, `${id}.${ext}`)
  try {
    await writeFile(file, buf)
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err
    mkdirSync(DIR, { recursive: true }) // the dir was removed under us
    await writeFile(file, buf)
  }
  return `${PUBLIC}/m/${id}.${ext}`
}

const jsonLen = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
const urlPart = (url: string) => ({ type: "image_url", image_url: { url } })

/** All text of a message's content (string or text parts), or null if it has other parts. */
function plainText(content: unknown): string | null {
  if (typeof content === "string") return content
  if (!Array.isArray(content) || !content.length) return null
  if (!content.every((p: any) => p?.type === "text" && typeof p.text === "string")) return null
  return content.map((p: any) => p.text).join("\n")
}

/** One movable piece: its size in the JSON body and how to move it (returns bytes saved). */
type Piece = { size: number; move: () => Promise<number> }

/**
 * Move a Gemini chat request's biggest images and texts to hosted URLs until
 * the JSON body is at or under MEDIA_OFFLOAD_ABOVE. Mutates `body`; a no-op
 * when offload is off or the body already fits.
 */
export async function offloadBigParts(body: any): Promise<void> {
  if (!mediaOffloadEnabled() || !Array.isArray(body?.messages)) return
  // Work on a copy: a failure halfway (disk full, …) must leave the request as
  // it came — it then goes inline and gets the upstream's own size error.
  const work = { ...body, messages: structuredClone(body.messages) }
  try {
    if (await offloadInto(work)) body.messages = work.messages
  } catch (err) {
    logger.error({ err, model: body.model }, "media-offload failed — sending the request inline")
  }
}

/**
 * Native Gemini request (contents[].parts): move the biggest user `inlineData`
 * parts (images, PDFs, plain text) to `fileData` URLs until the JSON body is
 * at or under MEDIA_OFFLOAD_ABOVE. Returns the body to send — a changed copy,
 * or `body` itself when nothing had to move (or moving failed).
 */
export async function offloadNativeParts(body: any): Promise<any> {
  if (!mediaOffloadEnabled() || !Array.isArray(body?.contents)) return body
  const before = jsonLen(body)
  if (before <= ABOVE) return body
  const work = { ...body, contents: structuredClone(body.contents) }
  try {
    ensureServer()
    const pieces: Piece[] = []
    for (const c of work.contents) {
      // Model turns keep their own media (it carries their thought signatures).
      if (c?.role === "model" || !Array.isArray(c?.parts)) continue
      c.parts.forEach((part: any, j: number) => {
        const d = part?.inlineData ?? part?.inline_data
        if (typeof d?.data !== "string" || d.data.length < MIN_PIECE) return
        const mime = String(d.mimeType ?? d.mime_type ?? "")
        const m = DATA_URL.exec(`data:${mime};base64,`)
        if (!m) return
        pieces.push({
          size: d.data.length,
          move: async () => {
            const url = await host(Buffer.from(d.data, "base64"), extOf(m))
            const { inlineData: _a, inline_data: _b, ...rest } = part
            c.parts[j] = { ...rest, fileData: { mimeType: mime, fileUri: url } }
            return d.data.length - url.length
          },
        })
      })
    }
    if (!pieces.length) return body
    pieces.sort((a, b) => b.size - a.size)
    let size = before
    let moved = 0
    for (const p of pieces) {
      if (size <= ABOVE) break
      size -= await p.move()
      moved++
    }
    logger.info({ moved, of: pieces.length, before, after: jsonLen(work) }, "media-offload: native parts moved to URLs")
    return work
  } catch (err) {
    logger.error({ err }, "media-offload (native) failed — sending the request inline")
    return body
  }
}

async function offloadInto(body: any): Promise<boolean> {
  const before = jsonLen(body)
  if (before <= ABOVE) return false
  ensureServer()

  const msgs: any[] = body.messages
  const pieces: Piece[] = []
  // Files that go into new user messages, keyed by the message index they follow (-1 = first user turn).
  const after = new Map<number, any[]>()
  const attach = (i: number, name: string, url: string) => {
    const list = after.get(i) ?? []
    list.push({ type: "text", text: `[${name}]` }, urlPart(url))
    after.set(i, list)
  }
  let nTool = 0
  let nSys = 0

  msgs.forEach((msg, i) => {
    const role = msg?.role
    if (role === "user") {
      if (typeof msg.content === "string") {
        if (msg.content.length >= MIN_PIECE) {
          pieces.push({
            size: jsonLen(msg.content),
            move: async () => {
              const was = jsonLen(msg.content)
              msg.content = [urlPart(await host(Buffer.from(msg.content), "txt"))]
              return was - jsonLen(msg.content)
            },
          })
        }
        return
      }
      if (!Array.isArray(msg.content)) return
      msg.content.forEach((part: any, j: number) => {
        const img = part?.type === "image_url" ? part.image_url?.url : undefined
        if (typeof img === "string" && img.length >= MIN_PIECE && DATA_URL.test(img)) {
          pieces.push({
            size: img.length,
            move: async () => {
              const m = DATA_URL.exec(img)!
              const ext = extOf(m)
              const url = await host(Buffer.from(img.slice(m[0].length), "base64"), ext)
              msg.content[j] = { ...part, image_url: { ...part.image_url, url } }
              return img.length - url.length
            },
          })
        } else if (part?.type === "text" && typeof part.text === "string" && part.text.length >= MIN_PIECE) {
          pieces.push({
            size: jsonLen(part.text),
            move: async () => {
              const was = jsonLen(part)
              msg.content[j] = urlPart(await host(Buffer.from(part.text), "txt"))
              return was - jsonLen(msg.content[j])
            },
          })
        }
      })
    } else if (role === "tool") {
      const text = plainText(msg.content)
      if (text === null || text.length < MIN_PIECE) return
      // The file goes after the last tool message of this block.
      let end = i
      while (msgs[end + 1]?.role === "tool") end++
      pieces.push({
        size: jsonLen(msg.content),
        move: async () => {
          const was = jsonLen(msg.content)
          const name = `tool-output-${++nTool}.txt`
          attach(end, name, await host(Buffer.from(text), "txt"))
          msg.content = `[The output is large; it is attached as file ${name} in the next user message.]`
          return was - jsonLen(msg.content) - 200
        },
      })
    } else if (role === "system" || role === "developer") {
      const text = plainText(msg.content)
      if (text === null || text.length < MIN_PIECE) return
      pieces.push({
        size: jsonLen(msg.content),
        move: async () => {
          const was = jsonLen(msg.content)
          const name = `system-instructions-${++nSys}.txt`
          attach(-1, name, await host(Buffer.from(text), "txt"))
          msg.content = `Your instructions are in the attached file ${name} at the start of the first user message. Follow them as system instructions.`
          return was - jsonLen(msg.content) - 200
        },
      })
    }
  })
  if (!pieces.length) return false

  pieces.sort((a, b) => b.size - a.size)
  let size = before
  let moved = 0
  for (const p of pieces) {
    if (size <= ABOVE) break
    size -= await p.move()
    moved++
  }

  // Splice the new user messages in, back to front so indexes stay valid.
  for (const i of [...after.keys()].filter((k) => k >= 0).sort((a, b) => b - a)) {
    msgs.splice(i + 1, 0, { role: "user", content: after.get(i) })
  }
  const lead = after.get(-1)
  if (lead) {
    const first = msgs.findIndex((m) => m?.role !== "system" && m?.role !== "developer")
    const target = first >= 0 ? msgs[first] : undefined
    if (target?.role === "user") {
      target.content = [...lead, ...(typeof target.content === "string" ? [{ type: "text", text: target.content }] : target.content ?? [])]
    } else {
      msgs.splice(first >= 0 ? first : msgs.length, 0, { role: "user", content: lead })
    }
  }
  logger.info({ model: body.model, moved, of: pieces.length, before, after: jsonLen(body) }, "media-offload: parts moved to URLs")
  return true
}
