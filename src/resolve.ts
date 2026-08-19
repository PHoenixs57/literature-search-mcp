import { normalizeArxiv, normalizeDoi, normalizeTitle } from "./normalize.js"
import type { HttpClient } from "./http.js"
import type { Identifiers, SourceId } from "./types.js"

// ── Resolve input / output types ────────────────────────────────────────────

export interface ResolveInput {
  doi?: string
  arxiv_id?: string
  title?: string
}

export interface PublicationDate {
  /** ISO date string, e.g. "2024-03-15" */
  date: string
  /** Label describing this date, e.g. "first_publication", "latest_version", "published_print" */
  label: string
  /** Source that provided this date */
  source: string
}

export interface VerifiedSource {
  source: SourceId
  source_id: string
  url?: string
  pdf_url?: string
  /** Whether this source confirmed the paper exists */
  verified: boolean
}

export interface ResolveResponse {
  /** The earliest public date found across all sources */
  first_public_at: string | null
  /** The latest version/publication date found */
  latest_version_at: string | null
  /** All publication dates collected from different sources */
  publication_dates: PublicationDate[]
  /** Sources that verified the paper's existence */
  verified_sources: VerifiedSource[]
  /** Resolved identifiers */
  identifiers: Identifiers
  /** Paper title (canonical from best source) */
  title: string | null
  /** Status */
  status: "resolved" | "not_found" | "error"
  error?: string
}

// ── Resolver implementation ─────────────────────────────────────────────────

export interface ResolverOptions {
  http: HttpClient
  signal?: AbortSignal
}

/**
 * Resolve a paper by DOI, arXiv ID, or title.
 * Queries multiple providers in parallel to collect metadata.
 */
export async function resolvePaper(
  input: ResolveInput,
  options: ResolverOptions,
): Promise<ResolveResponse> {
  const { http, signal } = options

  const doi = normalizeDoi(input.doi)
  const arxivId = normalizeArxiv(input.arxiv_id)
  const title = input.title?.trim() || undefined

  if (!doi && !arxivId && !title) {
    return {
      first_public_at: null,
      latest_version_at: null,
      publication_dates: [],
      verified_sources: [],
      identifiers: {},
      title: null,
      status: "error",
      error: "Provide at least one of doi, arxiv_id, or title",
    }
  }

  const results = await Promise.allSettled([
    // Crossref — best for DOI metadata and publication dates
    doi ? resolveCrossref(doi, http, signal) : Promise.resolve(null),
    // arXiv — best for preprint dates
    arxivId ? resolveArxiv(arxivId, http, signal) : Promise.resolve(null),
    // Semantic Scholar — good for cross-referencing
    doi || title ? resolveSemanticScholar(doi, title, http, signal) : Promise.resolve(null),
    // Europe PMC — good for biomedical papers
    doi || title ? resolveEuropePmc(doi, title, http, signal) : Promise.resolve(null),
  ])

  const sources: PartialSourceResult[] = []
  for (const result of results) {
    if (result.status === "fulfilled" && result.value) {
      sources.push(result.value)
    }
  }

  if (sources.length === 0) {
    return {
      first_public_at: null,
      latest_version_at: null,
      publication_dates: [],
      verified_sources: [],
      identifiers: {},
      title: null,
      status: "not_found",
      error: "No provider returned results for the given identifiers",
    }
  }

  // Merge all sources
  const publicationDates: PublicationDate[] = []
  const verifiedSources: VerifiedSource[] = []
  const identifiers: Identifiers = {}
  let bestTitle: string | null = null

  for (const source of sources) {
    // Merge dates
    for (const date of source.dates) {
      // Avoid exact duplicates
      if (!publicationDates.some((d) => d.date === date.date && d.label === date.label)) {
        publicationDates.push(date)
      }
    }

    // Merge verified sources
    for (const vs of source.verifiedSources) {
      if (!verifiedSources.some((v) => v.source === vs.source && v.source_id === vs.source_id)) {
        verifiedSources.push(vs)
      }
    }

    // Merge identifiers (first non-empty wins)
    for (const [key, value] of Object.entries(source.identifiers)) {
      if (value && !(identifiers as Record<string, string>)[key]) {
        ;(identifiers as Record<string, string>)[key] = value
      }
    }

    // Best title (longest non-trivial)
    if (source.title && (!bestTitle || source.title.length > bestTitle.length)) {
      bestTitle = source.title
    }
  }

  // Sort dates chronologically
  publicationDates.sort((a, b) => a.date.localeCompare(b.date))

  const firstPublicAt = publicationDates.length > 0 ? publicationDates[0]!.date : null
  const latestVersionAt = publicationDates.length > 0 ? publicationDates[publicationDates.length - 1]!.date : null

  return {
    first_public_at: firstPublicAt,
    latest_version_at: latestVersionAt,
    publication_dates: publicationDates,
    verified_sources: verifiedSources,
    identifiers,
    title: bestTitle,
    status: "resolved",
  }
}

// ── Internal types ──────────────────────────────────────────────────────────

interface PartialSourceResult {
  title: string | null
  dates: PublicationDate[]
  verifiedSources: VerifiedSource[]
  identifiers: Identifiers
}

// ── Crossref resolver ───────────────────────────────────────────────────────

interface CrossrefWork {
  DOI?: string
  title?: string[]
  subtitle?: string[]
  created?: { "date-time"?: string; "date-parts"?: number[][] }
  deposited?: { "date-time"?: string; "date-parts"?: number[][] }
  published?: { "date-parts"?: number[][] }
  "published-print"?: { "date-parts"?: number[][] }
  "published-online"?: { "date-parts"?: number[][] }
  issued?: { "date-parts"?: number[][] }
  author?: Array<{ given?: string; family?: string; name?: string }>
  URL?: string
  link?: Array<{ URL?: string; "content-type"?: string }>
  resource?: { primary?: { URL?: string } }
}

interface CrossrefResponse {
  message?: CrossrefWork
}

async function resolveCrossref(
  doi: string,
  http: HttpClient,
  signal?: AbortSignal,
): Promise<PartialSourceResult | null> {
  try {
    const data = await http.getJson<CrossrefResponse>(
      `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
      { signal },
    )
    const work = data.message
    if (!work) return null

    const dates: PublicationDate[] = []
    const addDate = (prefix: string, parts: number[][] | undefined, label: string) => {
      if (parts?.[0]) {
        const date = dateFromParts(parts[0])
        if (date) dates.push({ date, label: `${prefix}_${label}`, source: "crossref" })
      }
    }
    const addDateTime = (dt: { "date-time"?: string } | undefined, label: string) => {
      if (dt?.["date-time"]) {
        const d = dt["date-time"].slice(0, 10)
        dates.push({ date: d, label, source: "crossref" })
      }
    }

    addDateTime(work.created, "created")
    addDateTime(work.deposited, "deposited")
    addDate("published", work.published?.["date-parts"], "published")
    addDate("published_print", work["published-print"]?.["date-parts"], "published_print")
    addDate("published_online", work["published-online"]?.["date-parts"], "published_online")
    addDate("issued", work.issued?.["date-parts"], "issued")

    const title = [work.title?.[0], work.subtitle?.[0]].filter(Boolean).join(": ")

    return {
      title: title || null,
      dates,
      verifiedSources: [
        {
          source: "crossref",
          source_id: work.DOI ?? doi,
          url: work.URL ?? work.resource?.primary?.URL ?? `https://doi.org/${doi}`,
          verified: true,
        },
      ],
      identifiers: { doi: work.DOI ?? doi },
    }
  } catch {
    return null
  }
}

// ── arXiv resolver ──────────────────────────────────────────────────────────

interface ArxivAtomEntry {
  id?: string
  title?: string
  summary?: string
  published?: string
  updated?: string
  doi?: string
  link?: Array<{ "@href"?: string; "@title"?: string; "@type"?: string }>
}

async function resolveArxiv(
  arxivId: string,
  http: HttpClient,
  signal?: AbortSignal,
): Promise<PartialSourceResult | null> {
  try {
    const { XMLParser } = await import("fast-xml-parser")
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", removeNSPrefix: true })

    const xml = await http.requestText(
      `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}&max_results=1`,
      {
        signal,
        rateLimit: { minIntervalMs: 3_000, maxConcurrent: 1 },
        looksValid: (body) => /<feed[\s>]/i.test(body),
      },
    )

    const root = parser.parse(xml) as Record<string, unknown>
    const entries = (root.feed as Record<string, unknown> | undefined)?.entry
    const entry = (Array.isArray(entries) ? entries[0] : entries) as ArxivAtomEntry | undefined
    if (!entry) return null

    const dates: PublicationDate[] = []
    if (entry.published) {
      dates.push({ date: entry.published.slice(0, 10), label: "submitted", source: "arxiv" })
    }
    if (entry.updated && entry.updated !== entry.published) {
      dates.push({ date: entry.updated.slice(0, 10), label: "updated", source: "arxiv" })
    }

    const links = Array.isArray(entry.link) ? entry.link : entry.link ? [entry.link] : []
    const pdf = links.find(
      (l) =>
        String(l["@title"] ?? "").toLowerCase() === "pdf" ||
        String(l["@type"] ?? "").toLowerCase() === "application/pdf",
    )?.["@href"]

    return {
      title: typeof entry.title === "string" ? entry.title.trim() : null,
      dates,
      verifiedSources: [
        {
          source: "arxiv",
          source_id: arxivId,
          url: `https://arxiv.org/abs/${arxivId}`,
          pdf_url: pdf,
          verified: true,
        },
      ],
      identifiers: {
        arxiv: arxivId,
        doi: normalizeDoi(entry.doi),
      },
    }
  } catch {
    return null
  }
}

// ── Semantic Scholar resolver ───────────────────────────────────────────────

interface SemanticPaperDetail {
  paperId?: string
  title?: string
  abstract?: string
  url?: string
  year?: number
  publicationDate?: string
  publicationVenue?: string
  externalIds?: Record<string, string | number | null>
  openAccessPdf?: { url?: string } | null
}

interface SemanticSearchResponse {
  data?: SemanticPaperDetail[]
}

async function resolveSemanticScholar(
  doi: string | undefined,
  title: string | undefined,
  http: HttpClient,
  signal?: AbortSignal,
): Promise<PartialSourceResult | null> {
  try {
    let url: string
    if (doi) {
      url = `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=paperId,title,year,publicationDate,externalIds,openAccessPdf,url`
    } else if (title) {
      const params = new URLSearchParams({
        query: title,
        limit: "1",
        fields: "paperId,title,year,publicationDate,externalIds,openAccessPdf,url",
      })
      url = `https://api.semanticscholar.org/graph/v1/paper/search?${params}`
    } else {
      return null
    }

    const key = process.env.SEMANTIC_SCHOLAR_API_KEY?.trim()
    const headers = key ? { "x-api-key": key } : undefined

    let data: SemanticPaperDetail | undefined
    if (doi) {
      const resp = await http.getJson<SemanticPaperDetail>(
        url,
        { signal, headers, rateLimit: { minIntervalMs: key ? 100 : 1_000, maxConcurrent: key ? 2 : 1 } },
      )
      data = resp
    } else {
      const resp = await http.getJson<SemanticSearchResponse>(
        url,
        { signal, headers, rateLimit: { minIntervalMs: key ? 100 : 1_000, maxConcurrent: key ? 2 : 1 } },
      )
      data = resp.data?.[0]
    }

    if (!data?.paperId) return null

    const dates: PublicationDate[] = []
    if (data.publicationDate) {
      dates.push({ date: data.publicationDate, label: "publication", source: "semantic-scholar" })
    } else if (data.year) {
      dates.push({ date: `${data.year}-01-01`, label: "publication_year", source: "semantic-scholar" })
    }

    const extIds = data.externalIds ?? {}
    const external = (name: string) => {
      const entry = Object.entries(extIds).find(([k]) => k.toLowerCase() === name.toLowerCase())
      return entry?.[1] === undefined || entry[1] === null ? undefined : String(entry[1])
    }

    return {
      title: data.title ?? null,
      dates,
      verifiedSources: [
        {
          source: "semantic-scholar",
          source_id: data.paperId,
          url: data.url ?? `https://www.semanticscholar.org/paper/${data.paperId}`,
          pdf_url: data.openAccessPdf?.url,
          verified: true,
        },
      ],
      identifiers: {
        doi: normalizeDoi(external("DOI")),
        arxiv: normalizeArxiv(external("ArXiv")),
        semantic_scholar: data.paperId,
      },
    }
  } catch {
    return null
  }
}

// ── Europe PMC resolver ─────────────────────────────────────────────────────

interface EuropePmcRecord {
  id?: string
  source?: string
  pmid?: string
  pmcid?: string
  doi?: string
  title?: string
  firstPublicationDate?: string
  electronicPublicationDate?: string
  firstIndexed?: string
  pubYear?: string
  isOpenAccess?: string
  hasPDF?: string
}

interface EuropePmcDetailResponse {
  resultList?: { result?: EuropePmcRecord[] }
}

async function resolveEuropePmc(
  doi: string | undefined,
  title: string | undefined,
  http: HttpClient,
  signal?: AbortSignal,
): Promise<PartialSourceResult | null> {
  try {
    let query: string
    if (doi) {
      query = `DOI:${doi}`
    } else if (title) {
      query = `TITLE:"${title.replace(/"/g, '\\"')}"`
    } else {
      return null
    }

    const params = new URLSearchParams({
      query,
      format: "json",
      resultType: "core",
      pageSize: "1",
    })

    const data = await http.getJson<EuropePmcDetailResponse>(
      `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params}`,
      { signal },
    )

    const record = data.resultList?.result?.[0]
    if (!record) return null

    const dates: PublicationDate[] = []
    if (record.firstPublicationDate) {
      dates.push({ date: record.firstPublicationDate.slice(0, 10), label: "first_publication", source: "europepmc" })
    }
    if (record.electronicPublicationDate && record.electronicPublicationDate !== record.firstPublicationDate) {
      dates.push({ date: record.electronicPublicationDate.slice(0, 10), label: "electronic_publication", source: "europepmc" })
    }
    if (record.firstIndexed) {
      dates.push({ date: record.firstIndexed.slice(0, 10), label: "first_indexed", source: "europepmc" })
    }
    if (record.pubYear && !dates.length) {
      dates.push({ date: `${record.pubYear}-01-01`, label: "publication_year", source: "europepmc" })
    }

    const sourceId = record.source && record.id ? `${record.source}/${record.id}` : record.id ?? ""
    const open = record.isOpenAccess === "Y" || record.hasPDF === "Y"

    return {
      title: record.title ?? null,
      dates,
      verifiedSources: [
        {
          source: "europepmc",
          source_id: sourceId,
          url: record.source && record.id
            ? `https://europepmc.org/article/${record.source}/${record.id}`
            : undefined,
          pdf_url: record.pmcid && open
            ? `https://europepmc.org/articles/${record.pmcid}?pdf=render`
            : undefined,
          verified: true,
        },
      ],
      identifiers: {
        doi: normalizeDoi(record.doi),
        pmid: record.pmid,
        pmcid: record.pmcid,
      },
    }
  } catch {
    return null
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function dateFromParts(parts: number[]): string | null {
  if (parts.length === 0) return null
  const year = String(parts[0] ?? 0).padStart(4, "0")
  const month = String(parts[1] ?? 1).padStart(2, "0")
  const day = String(parts[2] ?? 1).padStart(2, "0")
  return `${year}-${month}-${day}`
}