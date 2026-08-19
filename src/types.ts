export const SOURCE_ORDER = [
  "pubmed",
  "europepmc",
  "biorxiv",
  "crossref",
  "openalex",
  "semantic-scholar",
  "arxiv",
] as const

export type SourceId = (typeof SOURCE_ORDER)[number]

export interface SearchInput {
  query: string
  limit: number
  sources?: SourceId[]
  year_from?: number
  year_to?: number
  open_access?: boolean
  abstract_max_chars?: number
}

export interface Identifiers {
  doi?: string
  pmid?: string
  pmcid?: string
  arxiv?: string
  openalex?: string
  semantic_scholar?: string
  biorxiv?: string
}

/** Journal-level importance metrics (estimated, not official JCR). */
export interface JournalMetrics {
  /** Impact-factor proxy: OpenAlex 2-year mean citedness. */
  impact_factor?: number
  /** Estimated quartile derived from the impact factor (not official JCR). */
  quartile?: "Q1" | "Q2" | "Q3" | "Q4"
}

/** Evidence for a paper's exact first-public date. */
export interface DateEvidence {
  source: "arxiv" | "biorxiv" | "publisher" | "crossref" | "pubmed" | "europepmc"
  /** Which field or page element provided the date, e.g. "submission_history.v1", "published-online". */
  field: string
  /** Raw date string as found at the source. */
  raw_value: string
  /** URL of the source page that was scraped or queried. */
  url: string
  /** Whether the date was confirmed by reading the original source page. */
  verified: boolean
}

/** Exact publication dates resolved from original sources. */
export interface PaperDates {
  /** Earliest public date across all sources (ISO 8601). */
  first_public_at?: string
  /** Latest version date (ISO 8601). */
  latest_version_at?: string
  /** Preprint v1 submission date (ISO 8601). */
  preprint_v1_at?: string
  /** Journal online-first date (ISO 8601). */
  journal_online_at?: string
  /** Journal issue / print date (ISO 8601). */
  journal_issue_at?: string
  /** Ordered list of date sources with raw evidence. */
  date_evidence: DateEvidence[]
}

export interface ProviderPaper {
  source: SourceId
  source_id: string
  title: string
  abstract?: string
  identifiers: Identifiers
  url?: string
  pdf_url?: string
  year?: number
  /** ISO 8601 first-public date parsed from the provider response. */
  first_public_at?: string
  /** Resolved date evidence from original sources. */
  dates?: PaperDates
  authors?: string[]
  venue?: string
  open_access?: boolean
  journal?: JournalMetrics
  /** Internal normalization flag: display title is synthetic and must not be used for title deduplication. */
  title_missing?: boolean
}

export interface SourceEvidence {
  source: SourceId
  rank: number
  source_id: string
  url?: string
  pdf_url?: string
}

export interface LiteratureResult {
  rank: number
  fused_score: number
  title: string
  abstract?: string
  identifiers: Identifiers
  url?: string
  pdf_url?: string
  year?: number
  /** ISO 8601 first-public date (earliest across all sources). */
  first_public_at?: string
  /** Resolved date evidence from original sources. */
  dates?: PaperDates
  authors?: string[]
  venue?: string
  open_access?: boolean
  journal?: JournalMetrics
  source_evidence: SourceEvidence[]
}

export interface SourceStatus {
  source: SourceId
  status: "ok" | "empty" | "rate_limited" | "timeout" | "error"
  result_count: number
  duration_ms: number
  warnings?: string[]
  error?: {
    type: string
    message: string
    status?: number
    retryable: boolean
  }
}

export interface SearchResponse {
  query: string
  parameters: Omit<SearchInput, "query">
  results: LiteratureResult[]
  source_statuses: SourceStatus[]
  total_candidates: number
  returned: number
  all_sources_failed: boolean
}

export interface ProviderContext {
  http: import("./http.js").HttpClient
  signal?: AbortSignal
  /** Providers may report recoverable sub-backend/page failures here. */
  warnings?: string[]
}

export interface LiteratureProvider {
  id: SourceId
  name: string
  description: string
  homepage: string
  search(input: SearchInput, context: ProviderContext): Promise<ProviderPaper[]>
}

export interface SourceCatalogEntry {
  id: SourceId
  name: string
  description: string
  homepage: string
  credentials: string[]
  notes?: string
}

export interface FullTextInput {
  pmcid?: string
  pmid?: string
  doi?: string
  max_chars?: number
}

export interface FullTextSection {
  heading: string
  text: string
}

export interface FullTextResponse {
  /** Structured outcome: ok | not_found | error. "not_found" means the paper has no open-access full text in Europe PMC. */
  status: "ok" | "not_found" | "error"
  title?: string
  abstract?: string
  sections: FullTextSection[]
  /** Plain-text document: abstract + sections joined, capped at max_chars on a word boundary. */
  full_text: string
  identifiers: Identifiers
  source: "europepmc"
  url?: string
  license?: string
  word_count: number
  character_count: number
  truncated: boolean
  max_chars: number
  error?: {
    type: string
    message: string
    status?: number
    retryable: boolean
  }
}

// ── Resolve Paper ──

export interface ResolvePaperInput {
  doi?: string
  arxiv_id?: string
  pmid?: string
  pmcid?: string
  biorxiv_doi?: string
}

export interface ResolvedPaperVersion {
  version: string
  date: string
  url?: string
}

export interface ResolvedPaper {
  status: "resolved" | "not_found" | "error"
  title?: string
  abstract?: string
  authors?: string[]
  identifiers: Identifiers
  url?: string
  pdf_url?: string
  year?: number
  venue?: string
  open_access?: boolean
  license?: string
  categories?: string[]
  journal_ref?: string
  /** ISO 8601 first-public date (earliest across all sources). */
  first_public_at?: string
  /** ISO 8601 latest version date. */
  latest_version_at?: string
  /** Resolved date evidence from original sources. */
  dates?: PaperDates
  /** Version history with dates. */
  versions?: ResolvedPaperVersion[]
  error?: {
    type: string
    message: string
    status?: number
    retryable: boolean
  }
}

// ── Search Recent ──

export interface SearchRecentInput {
  query: string
  date_from?: string
  date_to?: string
  sources?: ("arxiv" | "biorxiv" | "pubmed")[]
  max_results?: number
}

export interface SearchRecentResult {
  title: string
  identifiers: Identifiers
  url?: string
  pdf_url?: string
  first_public_at?: string
  year?: number
  authors?: string[]
  venue?: string
  abstract?: string
  source: "arxiv" | "biorxiv" | "pubmed"
  date_evidence?: DateEvidence[]
}

export interface SearchRecentResponse {
  query: string
  parameters: Omit<SearchRecentInput, "query">
  results: SearchRecentResult[]
  source_statuses: SourceStatus[]
  total_candidates: number
  returned: number
}
