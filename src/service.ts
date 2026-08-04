import { deduplicateAndFuse } from "./aggregate.js"
import { HistoryStore } from "./history.js"
import { HttpClient, sanitizedError } from "./http.js"
import { providers as defaultProviders } from "./providers/index.js"
import { applyCommonFilters } from "./providers/common.js"
import { DEFAULT_ABSTRACT_MAX_CHARS, MAX_ABSTRACT_MAX_CHARS, truncate } from "./normalize.js"
import { SOURCE_ORDER } from "./types.js"
import type { LiteratureProvider, SearchInput, SearchResponse, SourceId, SourceStatus } from "./types.js"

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

  async search(raw: Partial<SearchInput> & Pick<SearchInput, "query">, signal?: AbortSignal): Promise<SearchResponse> {
    const input = normalizeInput(raw)
    const wanted = new Set<SourceId>(input.sources ?? SOURCE_ORDER)
    const selected = this.providers.filter((provider) => wanted.has(provider.id))

    const outcomes = await Promise.all(
      selected.map(async (provider) => {
        const started = this.now()
        const warnings: string[] = []
        try {
          const papers = applyCommonFilters(await provider.search(input, { http: this.http, signal, warnings }), input).slice(
            0,
            input.limit,
          )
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
