/**
 * multipart/form-data split and rebuild, byte-exact (binary parts survive).
 *
 * Kept apart from image-shrink.ts on purpose: that module loads the native
 * `sharp` package, which the Netlify function bundles must not pull in. Routes
 * that only need to read or rewrite form fields import from here.
 */

export interface Part {
  head: string
  data: Buffer
}

export function parseMultipart(body: Buffer, boundary: string): Part[] | null {
  const first = Buffer.from(`--${boundary}`)
  const delim = Buffer.from(`\r\n--${boundary}`)
  let pos = body.indexOf(first)
  if (pos < 0) return null
  pos += first.length
  const parts: Part[] = []
  for (;;) {
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) return parts // closing --boundary--
    pos += 2 // CRLF after the delimiter
    const next = body.indexOf(delim, pos)
    if (next < 0) return null
    const chunk = body.subarray(pos, next)
    const hEnd = chunk.indexOf("\r\n\r\n")
    if (hEnd < 0) return null
    parts.push({ head: chunk.subarray(0, hEnd).toString("utf8"), data: chunk.subarray(hEnd + 4) })
    pos = next + delim.length
  }
}

export function buildMultipart(parts: Part[], boundary: string): Buffer {
  const out: Buffer[] = []
  for (const p of parts) out.push(Buffer.from(`--${boundary}\r\n${p.head}\r\n\r\n`), p.data, Buffer.from("\r\n"))
  out.push(Buffer.from(`--${boundary}--\r\n`))
  return Buffer.concat(out)
}

export const fieldName = (head: string) => /\bname="([^"]*)"/i.exec(head)?.[1] ?? ""
