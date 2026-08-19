import type { Identifiers } from "./types.js"

const DOI_PREFIX = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i
const ARXIV_PREFIX = /^(?:https?:\/\/arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)/i

export const DEFAULT_ABSTRACT_MAX_CHARS = 3_000
export const MAX_ABSTRACT_MAX_CHARS = 3_000

export function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
  return text || undefined
}

export function truncate(value: unknown, max = DEFAULT_ABSTRACT_MAX_CHARS): string | undefined {
  const text = cleanText(value)
  if (!text) return undefined

  const characters = Array.from(text)
  if (characters.length <= max) return text
  if (max <= 1) return "…"

  const prefix = characters.slice(0, max - 1).join("")
  const shortened = prefix.replace(/\s+\S*$/, "").trimEnd()
  return `${shortened || prefix}…`
}

export function normalizeDoi(value: unknown): string | undefined {
  const text = cleanText(value)?.replace(DOI_PREFIX, "").replace(/[\s.]+$/, "").toLowerCase()
  return text && /^10\.\d{4,9}\/.+/.test(text) ? text : undefined
}

export function normalizePmid(value: unknown): string | undefined {
  const text = String(value ?? "").replace(/^pmid:\s*/i, "").trim()
  return /^\d+$/.test(text) ? text : undefined
}

export function normalizePmcid(value: unknown): string | undefined {
  const text = String(value ?? "").replace(/^pmc(?:id)?:?\s*/i, "").trim().toUpperCase()
  if (!text) return undefined
  return text.startsWith("PMC") ? text : `PMC${text}`
}

export function normalizeArxiv(value: unknown): string | undefined {
  const text = cleanText(value)
    ?.replace(ARXIV_PREFIX, "")
    .replace(/\.pdf$/i, "")
    .replace(/v\d+$/i, "")
    .trim()
    .toLowerCase()
  return text && /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})$/i.test(text) ? text : undefined
}

export function normalizeTitle(value: unknown): string {
  return (cleanText(value) ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function normalizeIdentifiers(ids: Identifiers): Identifiers {
  return compact({
    doi: normalizeDoi(ids.doi),
    pmid: normalizePmid(ids.pmid),
    pmcid: normalizePmcid(ids.pmcid),
    arxiv: normalizeArxiv(ids.arxiv),
    openalex: cleanText(ids.openalex)?.replace(/^https?:\/\/openalex\.org\//i, "").toUpperCase(),
    semantic_scholar: cleanText(ids.semantic_scholar),
    biorxiv: normalizeDoi(ids.biorxiv),
  })
}

export function compact<T extends Record<string, unknown>>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== "")) as T
}

export function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.map(cleanText).find(Boolean)
  return cleanText(value)
}

export function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

export function yearFrom(value: unknown): number | undefined {
  const match = String(value ?? "").match(/(?:19|20)\d{2}/)
  if (!match) return undefined
  const year = Number(match[0])
  return Number.isInteger(year) ? year : undefined
}

/** Extract an ISO 8601 date string (YYYY-MM-DD) from a value. */
export function dateFrom(value: unknown): string | undefined {
  const text = cleanText(value)
  if (!text) return undefined
  const match = text.match(/(\d{4}-\d{2}-\d{2})/)
  return match ? match[1] : undefined
}

/** Extract a full ISO 8601 datetime string from a value. */
export function fullDateFrom(value: unknown): string | undefined {
  const text = cleanText(value)
  if (!text) return undefined
  // Accept formats like "2026-08-14T18:54:24Z" or "2026-08-14 18:54:24"
  const match = text.match(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:Z|\.\d+Z)?)/)
  if (match && match[1]) {
    // Normalise to ISO 8601 with Z
    return match[1].replace(" ", "T").replace(/(\.\d+)Z?$/, "Z")
  }
  return undefined
}

export function chooseUrl(ids: Identifiers, url?: string): string | undefined {
  if (url) return url
  if (ids.doi) return `https://doi.org/${ids.doi}`
  if (ids.pmid) return `https://pubmed.ncbi.nlm.nih.gov/${ids.pmid}/`
  if (ids.arxiv) return `https://arxiv.org/abs/${ids.arxiv}`
  return undefined
}
