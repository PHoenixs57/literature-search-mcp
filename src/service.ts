import { deduplicateAndFuse } from "./aggregate.js"
import {
  buildFullText,
  DEFAULT_FULLTEXT_MAX_CHARS,
  fetchFullTextXml,
  MAX_FULLTEXT_MAX_CHARS,
  MIN_FULLTEXT_MAX_CHARS,
} from "./fulltext.js"
import { HistoryStore } from "./history.js"
import { HttpClient, sanitizedError } from "./http.js"
import { providers as defaultProviders } from "./providers/index.js"
import { applyCommonFilters } from "./providers/common.js"
import { compact, DEFAULT_ABSTRACT_MAX_CHARS, MAX_ABSTRACT_MAX_CHARS, normalizeDoi, normalizePmcid, normalizePmid, truncate } from "./normalize.js"
import { rerank } from "./rerank.js"
import { resolvePaper } from "./resolve.js"
import { RECENT_SOURCE_ORDER, SOURCE_ORDER } from "./types.js"
import type {
  FullTextInput,
  FullTextResponse,
  Identifiers,
  LiteratureProvider,
  RecentSearchInput,
  RecentSearchResponse,
  ResolveInput,
  ResolveResponse,
  SearchInput,
  SearchResponse,
  SourceId,
  SourceStatus,
} from "./types.js"

export interface SearchServiceOptions {
  providers?: LiteratureProvider[]
  http?: HttpClient
  history?: HistoryStore
  now?: () => number
}

export class LiteratureSearchService {
  private readonly providers: LiteratureProvider[]
  private readonly http: HttpClient
  private readonly history: HistoryStore
  private readonly now: () => number

  constructor(options: SearchServiceOptions = {}) {
    const supplied = options.providers ?? defaultProviders
    this.providers = [...supplied].sort((a, b) => SOURCE_ORDER.indexOf(a.id) - SOURCE_ORDER.indexOf(b.id))
    this.http = options.http ?? new HttpClient()
    this.history = options.history ?? new HistoryStore()
    this.now = options.now ?? Date.now
  }

  // ── Standard search ─────────────────────────────────────────────────────

  async search(raw: Partial<SearchInput> & Pick<SearchInput, "query">, signal?: AbortSignal): Promise<SearchResponse> {
    const input = normalizeInput(raw)
    const wanted = new Set<SourceId>(input.sources ?? SOURCE_ORDER)
    const selected = this.providers.filter((provider) => wanted.has(provider.id))

    const outcomes = await this.executeSearch(selected, input, signal)

    const results = deduplicateAndFuse(
      outcomes.map((outcome) => ({ source: outcome.source, papers: outcome.papers })),
      input.limit,
    ).map((result) => ({
      ...result,
      abstract: truncate(result.abstract, input.abstract_max_chars),
    }))
    const response: SearchResponse = {
      query: input.query,
      parameters: {
        limit: input.limit,
        sources: selected.map((provider) => provider.id),
        year_from: input.year_from,
        year_to: input.year_to,
        open_access: input.open_access,
        abstract_max_chars: input.abstract_max_chars,
      },
      results,
      source_statuses: outcomes.map((outcome) => outcome.status),
      total_candidates: outcomes.reduce((total, outcome) => total + outcome.papers.length, 0),
      returned: results.length,
      all_sources_failed:
        outcomes.length > 0 &&
        outcomes.every((outcome) => ["error", "rate_limited", "timeout"].includes(outcome.status.status)),
    }
    await this.history.append(response)
    return response
  }

  // ── Enhanced search with auto-closing loop ──────────────────────────────

  /**
   * Search → candidates → resolve top 30 → date filter → semantic rerank → top 10 → answer
   */
  async searchEnhanced(raw: Partial<SearchInput> & Pick<SearchInput, "query">, signal?: AbortSignal): Promise<SearchResponse> {
    // Step 1: Search with wider net (fetch up to 30 candidates)
    const input = normalizeInput({ ...raw, limit: Math.min(50, Math.max(30, (raw.limit ?? 10) * 3)) })
    const wanted = new Set<SourceId>(input.sources ?? SOURCE_ORDER)
    const selected = this.providers.filter((provider) => wanted.has(provider.id))

    const outcomes = await this.executeSearch(selected, input, signal)

    // Step 2: Deduplicate and fuse candidates (keep top 30)
    const candidates = deduplicateAndFuse(
      outcomes.map((outcome) => ({ source: outcome.source, papers: outcome.papers })),
      30,
    )

    // Step 3: Date filter (already applied via applyCommonFilters, but double-check)
    const dateFiltered = candidates.filter((candidate) => {
      if (input.year_from !== undefined && candidate.year !== undefined && candidate.year < input.year_from) return false
      if (input.year_to !== undefined && candidate.year !== undefined && candidate.year > input.year_to) return false
      return true
    })

    // Step 4: Semantic rerank
    const reranked = rerank(dateFiltered, {
      query: input.query,
      recencyBoost: true,
    })

    // Step 5: Take top 10 (or requested limit)
    const finalLimit = Math.min(raw.limit ?? 10, reranked.length)
    const results = reranked.slice(0, finalLimit).map((result, index) => ({
      ...result,
      rank: index + 1,
      abstract: truncate(result.abstract, input.abstract_max_chars),
    }))

    const response: SearchResponse = {
      query: input.query,
      parameters: {
        limit: finalLimit,
        sources: selected.map((provider) => provider.id),
        year_from: input.year_from,
        year_to: input.year_to,
        open_access: input.open_access,
        abstract_max_chars: input.abstract_max_chars,
      },
      results,
      source_statuses: outcomes.map((outcome) => outcome.status),
      total_candidates: outcomes.reduce((total, outcome) => total + outcome.papers.length, 0),
      returned: results.length,
      all_sources_failed:
        outcomes.length > 0 &&
        outcomes.every((outcome) => ["error", "rate_limited", "timeout"].includes(outcome.status.status)),
    }
    await this.history.append(response)
    return response
  }

  // ── Recent papers search ────────────────────────────────────────────────

  async searchRecent(raw: RecentSearchInput, signal?: AbortSignal): Promise<RecentSearchResponse> {
    const input = normalizeRecentInput(raw)
    const wanted = new Set<SourceId>(input.sources ?? RECENT_SOURCE_ORDER as readonly string[] as SourceId[])
    const selected = this.providers.filter((provider) => wanted.has(provider.id))

    // Convert date strings to year_from/year_to for the standard search input
    const searchInput: SearchInput = {
      query: input.query,
      limit: input.limit,
      sources: input.sources as SourceId[] | undefined,
      year_from: input.from ? new Date(input.from).getFullYear() : undefined,
      year_to: input.to ? new Date(input.to).getFullYear() : undefined,
      abstract_max_chars: input.abstract_max_chars,
    }

    // Step 1: Search with wider net
    const wideInput = { ...searchInput, limit: Math.min(50, Math.max(30, input.limit * 3)) }
    const outcomes = await this.executeSearch(selected, wideInput, signal)

    // Step 2: Deduplicate and fuse (top 30)
    const candidates = deduplicateAndFuse(
      outcomes.map((outcome) => ({ source: outcome.source, papers: outcome.papers })),
      30,
    )

    // Step 3: Date filter with precise date comparison
    const fromDate = input.from ? new Date(input.from) : null
    const toDate = input.to ? new Date(input.to) : null

    const dateFiltered = candidates.filter((candidate) => {
      if (!fromDate && !toDate) return true

      // Use year for approximate filtering, but also check if we have a more precise date
      if (candidate.date) {
        const candidateDate = new Date(candidate.date)
        if (fromDate && candidateDate < fromDate) return false
        if (toDate && candidateDate > toDate) return false
        return true
      }

      // Fallback to year-based filtering
      if (fromDate && candidate.year !== undefined) {
        const fromYear = fromDate.getFullYear()
        if (candidate.year < fromYear) return false
      }
      if (toDate && candidate.year !== undefined) {
        const toYear = toDate.getFullYear()
        if (candidate.year > toYear) return false
      }
      return true
    })

    // Step 4: Semantic rerank with recency preference
    const reranked = rerank(dateFiltered, {
      query: input.query,
      recencyBoost: true,
    })

    // Step 5: Take top results
    const finalLimit = Math.min(input.limit, reranked.length)
    const results = reranked.slice(0, finalLimit).map((result, index) => ({
      ...result,
      rank: index + 1,
      abstract: truncate(result.abstract, input.abstract_max_chars),
    }))

    const response: RecentSearchResponse = {
      query: input.query,
      parameters: {
        limit: finalLimit,
        sources: input.sources,
        from: input.from,
        to: input.to,
        abstract_max_chars: input.abstract_max_chars,
      },
      results,
      source_statuses: outcomes.map((outcome) => outcome.status),
      total_candidates: outcomes.reduce((total, outcome) => total + outcome.papers.length, 0),
      returned: results.length,
      all_sources_failed:
        outcomes.length > 0 &&
        outcomes.every((outcome) => ["error", "rate_limited", "timeout"].includes(outcome.status.status)),
    }
    await this.history.append(response)
    return response
  }

  // ── Resolve paper ───────────────────────────────────────────────────────

  async resolve(raw: ResolveInput, signal?: AbortSignal): Promise<ResolveResponse> {
    return resolvePaper(
      {
        doi: raw.doi,
        arxiv_id: raw.arxiv_id,
        title: raw.title,
      },
      { http: this.http, signal },
    )
  }

  // ── Full text ───────────────────────────────────────────────────────────

  async fetchFullText(raw: Partial<FullTextInput>, signal?: AbortSignal): Promise<FullTextResponse> {
    const input = normalizeFullTextInput(raw)
    const identifiers = () => compact({ pmcid: input.pmcid, pmid: input.pmid, doi: input.doi }) as Identifiers
    try {
      const result = await fetchFullTextXml(this.http, input, signal)
      if (!result.ok) {
        return {
          status: "not_found",
          sections: [],
          full_text: "",
          identifiers: result.identifiers,
          source: "europepmc",
          url: result.url,
          word_count: 0,
          character_count: 0,
          truncated: false,
          max_chars: input.max_chars,
        }
      }
      const parsed = result.parsed
      if (!parsed) throw new Error("full text parser returned no content")
      const { full_text, truncated } = buildFullText(parsed, input.max_chars)
      return {
        status: "ok",
        title: parsed.title,
        abstract: parsed.abstract,
        sections: parsed.sections,
        full_text,
        identifiers: result.identifiers,
        source: "europepmc",
        url: result.url,
        license: parsed.license,
        word_count: full_text.split(/\s+/).filter(Boolean).length,
        character_count: Array.from(full_text).length,
        truncated,
        max_chars: input.max_chars,
      }
    } catch (error) {
      if (signal?.aborted) throw error
      const detail = sanitizedError(error)
      return {
        status: "error",
        sections: [],
        full_text: "",
        identifiers: identifiers(),
        source: "europepmc",
        word_count: 0,
        character_count: 0,
        truncated: false,
        max_chars: input.max_chars,
        error: detail,
      }
    }
  }

  // ── Internal helpers ────────────────────────────────────────────────────

  private async executeSearch(
    selected: LiteratureProvider[],
    input: SearchInput,
    signal?: AbortSignal,
  ): Promise<Array<{ source: SourceId; papers: import("./types.js").ProviderPaper[]; status: SourceStatus }>> {
    return Promise.all(
      selected.map(async (provider) => {
        const started = this.now()
        const warnings: string[] = []
        try {
          const papers = applyCommonFilters(
            await provider.search(input, { http: this.http, signal, warnings }),
            input,
          ).slice(0, input.limit)
          const status: SourceStatus = {
            source: provider.id,
            status: papers.length > 0 ? "ok" : "empty",
            result_count: papers.length,
            duration_ms: Math.max(0, this.now() - started),
            warnings: warnings.length ? warnings : undefined,
          }
          return { source: provider.id, papers, status }
        } catch (error) {
          if (signal?.aborted) throw error
          const detail = sanitizedError(error)
          const status: SourceStatus = {
            source: provider.id,
            status: detail.status === 429 ? "rate_limited" : detail.type === "timeout" ? "timeout" : "error",
            result_count: 0,
            duration_ms: Math.max(0, this.now() - started),
            warnings: warnings.length ? warnings : undefined,
            error: detail,
          }
          return { source: provider.id, papers: [], status }
        }
      }),
    )
  }
}

export function normalizeFullTextInput(raw: Partial<FullTextInput>): FullTextInput & { max_chars: number } {
  const pmcid = normalizePmcid(raw.pmcid)
  const pmid = normalizePmid(raw.pmid)
  const doi = normalizeDoi(raw.doi)
  if (pmcid === undefined && pmid === undefined && doi === undefined) {
    throw new Error("Provide at least one of pmcid, pmid, doi")
  }
  const max_chars = raw.max_chars ?? DEFAULT_FULLTEXT_MAX_CHARS
  if (!Number.isInteger(max_chars) || max_chars < MIN_FULLTEXT_MAX_CHARS || max_chars > MAX_FULLTEXT_MAX_CHARS) {
    throw new Error(`max_chars must be an integer between ${MIN_FULLTEXT_MAX_CHARS} and ${MAX_FULLTEXT_MAX_CHARS}`)
  }
  return { pmcid, pmid, doi, max_chars }
}

export function normalizeInput(raw: Partial<SearchInput> & Pick<SearchInput, "query">): SearchInput {
  const query = raw.query.trim()
  if (!query) throw new Error("query must not be empty")
  const limit = Math.min(50, Math.max(1, Math.trunc(raw.limit ?? 10)))
  const abstract_max_chars = raw.abstract_max_chars ?? DEFAULT_ABSTRACT_MAX_CHARS
  if (!Number.isInteger(abstract_max_chars) || abstract_max_chars < 1 || abstract_max_chars > MAX_ABSTRACT_MAX_CHARS) {
    throw new Error(`abstract_max_chars must be an integer between 1 and ${MAX_ABSTRACT_MAX_CHARS}`)
  }
  if (raw.year_from !== undefined && raw.year_to !== undefined && raw.year_from > raw.year_to) {
    throw new Error("year_from must be less than or equal to year_to")
  }
  const requested = raw.sources ? new Set(raw.sources) : undefined
  const sources = requested ? SOURCE_ORDER.filter((source) => requested.has(source)) : undefined
  if (requested && (!sources || sources.length === 0)) throw new Error("sources must include at least one supported source")
  return {
    query,
    limit,
    sources,
    year_from: raw.year_from,
    year_to: raw.year_to,
    open_access: raw.open_access,
    abstract_max_chars,
  }
}

export function normalizeRecentInput(raw: RecentSearchInput): RecentSearchInput & { abstract_max_chars: number } {
  const query = raw.query.trim()
  if (!query) throw new Error("query must not be empty")
  const limit = Math.min(50, Math.max(1, Math.trunc(raw.limit ?? 10)))
  const abstract_max_chars = raw.abstract_max_chars ?? DEFAULT_ABSTRACT_MAX_CHARS
  if (!Number.isInteger(abstract_max_chars) || abstract_max_chars < 1 || abstract_max_chars > MAX_ABSTRACT_MAX_CHARS) {
    throw new Error(`abstract_max_chars must be an integer between 1 and ${MAX_ABSTRACT_MAX_CHARS}`)
  }

  // Validate date strings
  if (raw.from) {
    const fromDate = new Date(raw.from)
    if (isNaN(fromDate.getTime())) throw new Error("from must be a valid ISO date string (e.g. 2026-08-01)")
  }
  if (raw.to) {
    const toDate = new Date(raw.to)
    if (isNaN(toDate.getTime())) throw new Error("to must be a valid ISO date string (e.g. 2026-08-19)")
  }
  if (raw.from && raw.to && new Date(raw.from) > new Date(raw.to)) {
    throw new Error("from must be before or equal to to")
  }

  const requested = raw.sources ? new Set<string>(raw.sources) : undefined
  const sources = requested
    ? RECENT_SOURCE_ORDER.filter((source) => requested.has(source))
    : undefined
  if (requested && (!sources || sources.length === 0))
    throw new Error("sources must include at least one supported source")

  return {
    query,
    limit,
    from: raw.from,
    to: raw.to,
    sources: sources as RecentSearchInput["sources"] | undefined,
    abstract_max_chars,
  }
}
