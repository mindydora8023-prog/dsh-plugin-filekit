/**
 * Shared OOXML / ZIP / XML helpers used by DOCX, XLSX, PPTX, outline, and search.
 *
 * ASCII only: see the workspace AGENTS.md encoding rule.
 */

import { Buffer } from 'node:buffer'
import { readZipEntry } from './zip.js'

const XML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** Map one numeric character reference to a character; out-of-range -> U+FFFD. */
function codePointChar(codePoint) {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : '\uFFFD'
}

/**
 * Decode XML entities in a SINGLE pass (so `&amp;#65;` decodes to `&#65;`,
 * not `A`).
 * @param {string} text
 * @returns {string}
 */
export function unescapeXml(text) {
  const s = String(text ?? '')
  if (!s.includes('&')) return s
  return s.replace(/&(?:(amp|lt|gt|quot|apos)|#x([0-9a-fA-F]+)|#(\d+));/g, (match, named, hex, dec) => {
    if (named !== undefined) return XML_ENTITIES[named]
    if (hex !== undefined) return codePointChar(parseInt(hex, 16))
    if (dec !== undefined) return codePointChar(parseInt(dec, 10))
    return match
  })
}

const ATTR_RE_CACHE = new Map()

/**
 * Read an XML attribute value from a tag attribute substring (supports `"` and `'`).
 * Compiled per attribute name and cached.
 * @param {string} tag
 * @param {string} name
 * @returns {string|undefined}
 */
export function attr(tag, name) {
  let re = ATTR_RE_CACHE.get(name)
  if (re === undefined) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    re = new RegExp(`(?:^|\\s)${escaped}=(?:"([^"]*)"|'([^']*)')`)
    ATTR_RE_CACHE.set(name, re)
  }
  const m = re.exec(tag)
  if (m === null) return undefined
  return m[1] !== undefined ? m[1] : m[2]
}

/** Normalize a worksheet target to its ZIP part name (`xl/...`). */
export function sheetPart(target) {
  const clean = String(target).replace(/\\/g, '/')
  if (clean.startsWith('xl/')) return clean
  return resolvePart('xl/workbook.xml', clean)
}

/** Resolve a relative OOXML relationship target against the part that owns it. */
export function resolvePart(baseFile, target) {
  const normalized = String(target).replace(/\\/g, '/')
  if (normalized.startsWith('/')) return normalized.replace(/^\/+/, '')
  const parts = baseFile.split('/').slice(0, -1)
  for (const segment of normalized.split('/')) {
    if (segment === '..') parts.pop()
    else if (segment !== '.' && segment !== '') parts.push(segment)
  }
  return parts.join('/')
}

/**
 * Parse an OOXML `.rels` XML into `{ id, type, target }` records.
 * @param {string} xml
 * @returns {Array<{id:string, type:string, target:string}>}
 */
export function parseRels(xml) {
  const out = []
  if (typeof xml !== 'string' || xml.length === 0) return out
  const relRe = /<Relationship\b([^>]*?)\/?>/g
  let m
  while ((m = relRe.exec(xml)) !== null) {
    const id = attr(m[1], 'Id')
    const target = attr(m[1], 'Target')
    const type = attr(m[1], 'Type') ?? ''
    if (id !== undefined && target !== undefined) {
      out.push({ id, type, target: unescapeXml(target) })
    }
  }
  return out
}

/**
 * Create a cumulative decompression budget across multiple ZIP entries in one call.
 * Prevents multi-entry ZIP bombs from inflating unbounded XML across sheets or slides.
 * @param {number|undefined} maxBytes
 */
export function createZipBudget(maxBytes) {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : 64 * 1024 * 1024
  let remaining = cap
  return {
    readText(buffer, name, opts = {}) {
      if (remaining <= 0) {
        if (opts.optional) return null
        throw new Error(`ZIP decompression budget (${cap} bytes) exceeded while reading "${name}"`)
      }
      let buf
      try {
        buf = readZipEntry(buffer, name, { maxBytes: remaining })
      } catch (error) {
        const msg = error?.message ?? ''
        if (opts.optional && msg.startsWith('ZIP entry not found:')) return null
        throw error
      }
      remaining = Math.max(0, remaining - buf.length)
      return buf.toString('utf8')
    },
  }
}

/**
 * Read a ZIP entry as UTF-8 text with an optional byte cap and optional-missing mode.
 * @param {Buffer} buffer
 * @param {string} name
 * @param {{optional?:boolean, maxBytes?:number}} [opts]
 * @returns {string|null}
 */
export function readZipText(buffer, name, opts = {}) {
  try {
    const bytes = readZipEntry(buffer, name, opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {})
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
    return new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch (error) {
    const msg = error?.message ?? ''
    if (opts.optional && msg.startsWith('ZIP entry not found:')) return null
    throw error
  }
}

/**
 * Truncate a UTF-8 string so its byte length stays <= maxBytes without splitting
 * a UTF-16 surrogate pair.
 * @param {string} value
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(value, maxBytes) {
  const text = String(value)
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0) {
    const last = text.charCodeAt(lo - 1)
    if (last >= 0xd800 && last <= 0xdbff) lo -= 1
  }
  return text.slice(0, lo)
}
