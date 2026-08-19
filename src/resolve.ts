import { XMLParser } from "fast-xml-parser"
import { HttpRequestError, sanitizedError } from "./http.js"
import {
  cleanText,
  compact,
  dateFrom,
  firstString,
  fullDateFrom,
  normalizeArxiv,
  normalizeDoi,
  normalizeIdentifiers,
  normalizePmcid,
  normalizePmid,
  toArray,
  yearFrom,
} from "./normalize.js"
import type {
  DateEvidence,
  Identifiers,
  PaperDates,
  ResolvedPaper,
  ResolvePaperInput,
} from "./types.js"

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", removeNSPrefix: true })

type XmlNode = Record<string, unknown>

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number") return String(value)
  if (value && typeof value === "object") return stringValue((value as XmlNode)["#text"])
  return undefined
}

// ── arXiv resolver ──

interface ArxivResolved {
  title?: string
  abstract?: string
  authors?: string[]
  first_public_at?: string
  latest_version_at?: string
  doi?: string
  categories?: string[]
  journal_ref?: string
  license?: string
  versions?: { version: string; date: string }[]
  date_evidence: DateEvidence[]
}

/**
 * Resolve a paper from arXiv by scraping the abstract page.
 * Falls back to the API if the scrape fails, then to the API Atom feed.
 */
export async function resolveArxiv(
  arxivId: string,
  http: { requestText(url: string, opts?: Record<string, unknown>): Promise<string> },
  signal?: AbortSignal,
): Promise<ArxivResolved> {
  const normalized = normalizeArxiv(arxivId)
  if (!normalized) throw new Error(`Invalid arXiv ID: ${arxivId}`)

  const absUrl = `https://arxiv.org/abs/${normalized}`
  const evidence: DateEvidence[] = []

  // Strategy 1: scrape the HTML abstract page for submission history
  try {
    const html = await http.requestText(absUrl, {
      signal,
      headers: { Accept: "text/html" },
      looksValid: (body: string) => body.includes("Submission history") || body.includes("arXiv:"),
    })

    const result = parseArxivHtml(html, absUrl, normalized)
    if (result) {
      evidence.push(...result.date_evidence)
      // If we got dates from HTML, return immediately
      if (evidence.length > 0) {
        return { ...result, date_evidence: evidence }
      }
      // Otherwise, fall through to API for dates, but keep the HTML result
      const apiResult = await tryArxivApi(normalized, http, signal)
      if (apiResult) {
        return {
          ...result,
          first_public_at: apiResult.first_public_at ?? result.first_public_at,
          latest_version_at: apiResult.latest_version_at ?? result.latest_version_at,
          doi: result.doi ?? apiResult.doi,
          categories: result.categories?.length ? result.categories : apiResult.categories,
          journal_ref: result.journal_ref ?? apiResult.journal_ref,
          versions: result.versions?.length ? result.versions : apiResult.versions,
          date_evidence: [...evidence, ...apiResult.date_evidence],
        }
      }
      return { ...result, date_evidence: evidence }
    }
  } catch {
    // Fall through to API
  }

  // Strategy 2: use the arXiv API Atom feed
  const apiResult = await tryArxivApi(normalized, http, signal)
  if (apiResult) return apiResult
  return { date_evidence: [] }
}

/**
 * Parse the arXiv HTML abstract page, extracting the submission history block.
 */
function parseArxivHtml(html: string, url: string, arxivId: string): ArxivResolved | null {
  const evidence: DateEvidence[] = []

  // Extract submission history: "Submission history  From: ... [v1] Fri, 14 Aug 2026 18:54:24 UTC"
  const historyBlock = html.match(/Submission history[\s\S]*?(?=<div class="submission-history"|<\/div>\s*<div class="extra-services|<\/div>\s*<div class="endorsers)/i)
  const historyText = historyBlock ? historyBlock[0] : ""

  // Find all version entries: [v1] Fri, 14 Aug 2026 18:54:24 UTC
  const versionRegex = /\[(v\d+)\]\s*((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s*\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+UTC)/gi
  const versions: { version: string; date: string }[] = []
  let match: RegExpExecArray | null
  while ((match = versionRegex.exec(historyText)) !== null) {
    const version = match[1] ?? ""
    const rawDate = match[2] ?? ""
    // Convert arXiv date format to ISO 8601
    const iso = arxivDateToIso(rawDate)
    if (iso) {
      versions.push({ version, date: iso })
    }
  }

  if (versions.length > 0) {
    const v1 = versions[0]
    if (v1) {
      evidence.push({
        source: "arxiv",
        field: "submission_history.v1",
        raw_value: v1.date,
        url,
        verified: true,
      })
    }
    const last = versions[versions.length - 1]
    if (last && last.version !== v1?.version) {
      evidence.push({
        source: "arxiv",
        field: `submission_history.${last.version}`,
        raw_value: last.date,
        url,
        verified: true,
      })
    }
  }

  // Extract title
  const titleMatch = html.match(/<h1 class="title mathjax">\s*<span class="descriptor">Title:<\/span>\s*([\s\S]*?)<\/h1>/i)
  const title = titleMatch ? cleanText(titleMatch[1]!.replace(/<[^>]*>/g, "")) : undefined

  // Extract authors
  const authorsMatch = html.match(/<div class="authors">([\s\S]*?)<\/div>/i)
  const authors = authorsMatch
    ? toArray(authorsMatch[1]!.match(/<a[^>]*>([^<]+)<\/a>/g))
        .map((a) => cleanText(a?.replace(/<[^>]*>/g, "")))
        .filter(Boolean) as string[]
    : undefined

  // Extract abstract
  const abstractMatch = html.match(/<blockquote class="abstract mathjax">\s*<span class="descriptor">Abstract:<\/span>\s*([\s\S]*?)<\/blockquote>/i)
  const abstract = abstractMatch ? cleanText(abstractMatch[1]!.replace(/<[^>]*>/g, "")) : undefined

  // Extract DOI
  const doiMatch = html.match(/href="https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^"]+)"/i)
  const doi = doiMatch ? normalizeDoi(doiMatch[1]) : undefined

  // Extract categories
  const catMatch = html.match(/<span class="primary-subject">([^<]+)<\/span>[\s\S]*?Subjects:[\s]*([^<]+)/i)
  const categories: string[] = []
  if (catMatch) {
    const primary = catMatch[1]?.trim()
    if (primary) categories.push(primary)
    const secondary = catMatch[2]?.split(";").map((s) => s.trim()).filter(Boolean)
    if (secondary) categories.push(...secondary)
  }

  if (!title && versions.length === 0) return null

  return {
    title,
    abstract,
    authors,
    first_public_at: v1Date(versions),
    latest_version_at: latestDate(versions),
    doi,
    categories,
    versions,
    date_evidence: evidence,
  }
}

function v1Date(versions: { version: string; date: string }[]): string | undefined {
  return versions.find((v) => v.version === "v1")?.date
}

function latestDate(versions: { version: string; date: string }[]): string | undefined {
  return versions.length > 0 ? versions[versions.length - 1]?.date : undefined
}

/**
 * Convert arXiv date format "Fri, 14 Aug 2026 18:54:24 UTC" to ISO 8601.
 */
function arxivDateToIso(raw: string): string | undefined {
  const months: Record<string, string> = {
    Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06",
    Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12",
  }
  const match = raw.match(/(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}:\d{2}:\d{2})/)
  if (!match) return undefined
  const day = match[1]!.padStart(2, "0")
  const month = months[match[2]!]
  if (!month) return undefined
  const year = match[3]
  const time = match[4]
  return `${year}-${month}-${day}T${time}Z`
}

/**
 * Try the arXiv API Atom feed as a fallback for date resolution.
 */
async function tryArxivApi(
  arxivId: string,
  http: { requestText(url: string, opts?: Record<string, unknown>): Promise<string> },
  signal?: AbortSignal,
): Promise<ArxivResolved | null> {
  try {
    const apiUrl = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}&max_results=1`
    const xml = await http.requestText(apiUrl, {
      signal,
      rateLimit: { minIntervalMs: 3_000, maxConcurrent: 1 },
      looksValid: (body: string) => /<feed[\s>]/i.test(body),
    })

    const root = parser.parse(xml) as XmlNode
    const entries = toArray((root.feed as XmlNode | undefined)?.entry)
    const entry = entries[0] as XmlNode | undefined
    if (!entry) return null

    const publishedRaw = stringValue(entry.published)
    const updatedRaw = stringValue(entry.updated)
    const firstPub = fullDateFrom(publishedRaw) ?? dateFrom(publishedRaw)
    const latestVer = fullDateFrom(updatedRaw) ?? dateFrom(updatedRaw)

    const evidence: DateEvidence[] = []
    if (firstPub) {
      evidence.push({
        source: "arxiv",
        field: "api.published",
        raw_value: publishedRaw ?? "",
        url: apiUrl,
        verified: true,
      })
    }

    return {
      title: stringValue(entry.title),
      abstract: stringValue(entry.summary),
      authors: toArray(entry.author).map((a) => stringValue((a as XmlNode | undefined)?.name)).filter(Boolean) as string[],
      first_public_at: firstPub,
      latest_version_at: latestVer,
      doi: stringValue(entry.doi),
      categories: toArray(entry.category).map((c) => stringValue((c as XmlNode | undefined)?.["@term"])).filter(Boolean) as string[],
      journal_ref: stringValue(entry.journal_ref),
      versions: [],
      date_evidence: evidence,
    }
  } catch {
    return null
  }
}

// ── DOI resolver (CSL-JSON via content negotiation) ──

interface DoiResolved {
  title?: string
  abstract?: string
  authors?: string[]
  first_public_at?: string
  journal_online_at?: string
  journal_issue_at?: string
  venue?: string
  doi: string
  date_evidence: DateEvidence[]
}

/**
 * Resolve a DOI to structured metadata via CrossRef content negotiation (CSL-JSON).
 */
export async function resolveDoi(
  doi: string,
  http: { getJson<T>(url: string, opts?: Record<string, unknown>): Promise<T> },
  signal?: AbortSignal,
): Promise<DoiResolved> {
  const normalized = normalizeDoi(doi)
  if (!normalized) throw new Error(`Invalid DOI: ${doi}`)

  const url = `https://doi.org/${normalized}`
  const evidence: DateEvidence[] = []

  try {
    const csl = (await http.getJson(url, {
      signal,
      headers: { Accept: "application/vnd.citationstyles.csl+json" },
    })) as Record<string, unknown> | undefined

    if (!csl || !csl.title) {
      return { doi: normalized, date_evidence: [] }
    }

    const publishedOnline = extractCslDate(csl, "published-online")
    const publishedPrint = extractCslDate(csl, "published-print")
    const created = extractCslDate(csl, "created")

    if (publishedOnline) {
      evidence.push({
        source: "crossref",
        field: "published-online",
        raw_value: publishedOnline,
        url,
        verified: true,
      })
    }
    if (publishedPrint) {
      evidence.push({
        source: "crossref",
        field: "published-print",
        raw_value: publishedPrint,
        url,
        verified: true,
      })
    }

    const firstPublicAt = publishedOnline ?? publishedPrint ?? created

    return {
      title: firstString(csl.title),
      abstract: firstString(csl.abstract),
      authors: toArray(csl.author).map((a) => {
        const author = a as Record<string, unknown> | undefined
        const given = firstString(author?.given) ?? ""
        const family = firstString(author?.family) ?? ""
        return `${given} ${family}`.trim()
      }).filter(Boolean),
      first_public_at: firstPublicAt,
      journal_online_at: publishedOnline,
      journal_issue_at: publishedPrint,
      venue: firstString(csl["container-title"]),
      doi: normalized,
      date_evidence: evidence,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return { doi: normalized, date_evidence: [] }
  }
}

function extractCslDate(csl: Record<string, unknown>, kind: string): string | undefined {
  const parts = (csl[kind] ?? csl.issued) as Record<string, unknown> | undefined
  if (!parts) return undefined
  const dateParts = parts["date-parts"] as unknown[][] | undefined
  if (!dateParts?.[0]) return undefined
  const [year, month, day] = dateParts[0] as (number | undefined)[]
  if (!year) return undefined
  const m = String(month ?? 1).padStart(2, "0")
  const d = String(day ?? 1).padStart(2, "0")
  return `${year}-${m}-${d}`
}

// ── bioRxiv resolver ──

/**
 * Resolve a bioRxiv paper by scraping its abstract page.
 */
export async function resolveBiorxiv(
  biorxivDoi: string,
  http: { requestText(url: string, opts?: Record<string, unknown>): Promise<string> },
  signal?: AbortSignal,
): Promise<ArxivResolved> {
  const normalized = normalizeDoi(biorxivDoi)
  if (!normalized) throw new Error(`Invalid bioRxiv DOI: ${biorxivDoi}`)

  const url = `https://www.biorxiv.org/content/${normalized}v1`
  const evidence: DateEvidence[] = []

  try {
    const html = await http.requestText(url, {
      signal,
      headers: { Accept: "text/html" },
      looksValid: (body: string) => body.includes("biorxiv") || body.includes("Posted"),
    })

    // Extract "Posted" date
    const postedMatch = html.match(/Posted\s+(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})/i)
    if (postedMatch) {
      const iso = bioRxivDateToIso(postedMatch[1]!)
      if (iso) {
        evidence.push({
          source: "biorxiv",
          field: "posted",
          raw_value: postedMatch[1]!,
          url,
          verified: true,
        })
      }
    }

    // Extract title
    const titleMatch = html.match(/<h1 class="highwire-cite-title"[^>]*>([\s\S]*?)<\/h1>/i)
    const title = titleMatch ? cleanText(titleMatch[1]!) : undefined

    // Extract DOI
    const doiMatch = html.match(/href="https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^"]+)"/i)
    const doi = doiMatch ? normalizeDoi(doiMatch[1]) : normalized

    return {
      title,
      doi,
      first_public_at: evidence[0]?.raw_value ? bioRxivDateToIso(evidence[0].raw_value) : undefined,
      date_evidence: evidence,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return { date_evidence: [] }
  }
}

function bioRxivDateToIso(raw: string): string | undefined {
  const months: Record<string, string> = {
    January: "01", February: "02", March: "03", April: "04", May: "05", June: "06",
    July: "07", August: "08", September: "09", October: "10", November: "11", December: "12",
  }
  const match = raw.match(/(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/)
  if (!match) return undefined
  const day = match[1]!.padStart(2, "0")
  const month = months[match[2]!]
  if (!month) return undefined
  return `${match[3]}-${month}-${day}`
}

// ── Main resolve function ──

export interface ResolveOptions {
  http: { requestText(url: string, opts?: Record<string, unknown>): Promise<string>; getJson<T>(url: string, opts?: Record<string, unknown>): Promise<T> }
  signal?: AbortSignal
}

export async function resolvePaper(
  input: ResolvePaperInput,
  options: ResolveOptions,
): Promise<ResolvedPaper> {
  const { http, signal } = options
  const identifiers: Identifiers = compact({
    doi: normalizeDoi(input.doi),
    pmid: normalizePmid(input.pmid),
    pmcid: normalizePmcid(input.pmcid),
    arxiv: normalizeArxiv(input.arxiv_id),
    biorxiv: input.biorxiv_doi ? normalizeDoi(input.biorxiv_doi) : undefined,
  })

  const hasIdentifier = Object.values(identifiers).some(Boolean)
  if (!hasIdentifier) {
    throw new Error("Provide at least one of doi, arxiv_id, pmid, pmcid, biorxiv_doi")
  }

  try {
    // Try arXiv first if available
    if (identifiers.arxiv) {
      const arxivResult = await resolveArxiv(identifiers.arxiv, http, signal)
      if (arxivResult.title || arxivResult.date_evidence.length > 0) {
        return buildResolved(identifiers, arxivResult, undefined)
      }
    }

    // Try DOI
    if (identifiers.doi) {
      const doiResult = await resolveDoi(identifiers.doi, http, signal)
      if (doiResult.title) {
        return buildResolved(identifiers, undefined, doiResult)
      }
    }

    // Try bioRxiv
    if (identifiers.biorxiv || (identifiers.doi && identifiers.doi.includes("1101"))) {
      const biorxivDoi = identifiers.biorxiv ?? identifiers.doi
      if (biorxivDoi) {
        const biorxivResult = await resolveBiorxiv(biorxivDoi, http, signal)
        if (biorxivResult.title || biorxivResult.date_evidence.length > 0) {
          return buildResolved(identifiers, biorxivResult, undefined)
        }
      }
    }

    // Not found
    return {
      status: "not_found",
      identifiers,
      title: undefined,
      abstract: undefined,
      authors: undefined,
      url: undefined,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    const detail = sanitizedError(error)
    return {
      status: "error",
      identifiers,
      error: detail,
    }
  }
}

function buildResolved(
  identifiers: Identifiers,
  arxiv?: ArxivResolved,
  doi?: DoiResolved,
): ResolvedPaper {
  const title = arxiv?.title ?? doi?.title
  const dateEvidence = [
    ...(arxiv?.date_evidence ?? []),
    ...(doi?.date_evidence ?? []),
  ]

  // Compute first_public_at as the earliest verified date
  const dates = dateEvidence
    .map((d) => d.raw_value)
    .filter(Boolean)
    .sort()
  const firstPublicAt = dates[0]

  const latestVersionAt = arxiv?.latest_version_at

  const paperDates: PaperDates = {
    first_public_at: firstPublicAt,
    latest_version_at: latestVersionAt,
    preprint_v1_at: arxiv?.first_public_at,
    journal_online_at: doi?.journal_online_at,
    journal_issue_at: doi?.journal_issue_at,
    date_evidence: dateEvidence,
  }

  return {
    status: "resolved",
    title,
    abstract: arxiv?.abstract ?? doi?.abstract,
    authors: arxiv?.authors ?? doi?.authors,
    identifiers,
    url: identifiers.arxiv
      ? `https://arxiv.org/abs/${identifiers.arxiv}`
      : identifiers.doi
        ? `https://doi.org/${identifiers.doi}`
        : undefined,
    pdf_url: identifiers.arxiv ? `https://arxiv.org/pdf/${identifiers.arxiv}` : undefined,
    year: yearFrom(firstPublicAt),
    venue: doi?.venue ?? (arxiv?.categories?.[0] ? `arXiv:${arxiv.categories[0]}` : undefined),
    open_access: Boolean(identifiers.arxiv),
    license: arxiv?.license,
    categories: arxiv?.categories,
    journal_ref: arxiv?.journal_ref,
    first_public_at: firstPublicAt,
    latest_version_at: latestVersionAt,
    dates: paperDates,
    versions: arxiv?.versions?.map((v) => ({ version: v.version, date: v.date })),
  }
}