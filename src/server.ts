#!/usr/bin/env node
import { pathToFileURL } from "node:url"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import * as z from "zod/v4"
import {
  DEFAULT_FULLTEXT_MAX_CHARS,
  MAX_FULLTEXT_MAX_CHARS,
  MIN_FULLTEXT_MAX_CHARS,
} from "./fulltext.js"
import { sourceCatalog } from "./providers/index.js"
import { LiteratureSearchService } from "./service.js"
import { MAX_ABSTRACT_MAX_CHARS } from "./normalize.js"
import { RECENT_SOURCE_ORDER, SOURCE_ORDER } from "./types.js"
import type { LiteratureProvider } from "./types.js"

const sourceSchema = z.enum(SOURCE_ORDER)
const recentSourceSchema = z.enum(RECENT_SOURCE_ORDER)

export interface LiteratureServerOptions {
  service?: LiteratureSearchService
  providers?: LiteratureProvider[]
}

export function createLiteratureServer(options: LiteratureServerOptions = {}): McpServer {
  const service = options.service ?? new LiteratureSearchService({ providers: options.providers })
  const server = new McpServer({ name: "literature-search-mcp", version: "1.3.0" })

  // ── Tool 1: Standard literature search ──────────────────────────────────

  server.registerTool(
    "literature_search",
    {
      title: "Search scholarly literature",
      description:
        "Search PubMed, Europe PMC, bioRxiv/medRxiv, Crossref, OpenAlex, Semantic Scholar, and arXiv. Sources fan out in parallel by default; results are normalized, deduplicated, and fused deterministically. Returns provider-supplied metadata abstracts or summaries capped at 3,000 characters by default, never full text or citation graphs.",
      inputSchema: {
        query: z.string().min(1).describe("Literature query"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum fused results to return"),
        sources: z.array(sourceSchema).min(1).optional().describe("Optional source subset; default is all sources"),
        year_from: z.number().int().min(1000).max(3000).optional(),
        year_to: z.number().int().min(1000).max(3000).optional(),
        open_access: z.boolean().optional().describe("When true, retain results with positive open-access or PDF evidence"),
        abstract_max_chars: z
          .number()
          .int()
          .min(1)
          .max(MAX_ABSTRACT_MAX_CHARS)
          .default(MAX_ABSTRACT_MAX_CHARS)
          .describe("Maximum characters returned for each abstract or summary"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      if (input.year_from !== undefined && input.year_to !== undefined && input.year_from > input.year_to) {
        throw new Error("year_from must be less than or equal to year_to")
      }
      const response = await service.search(input, extra.signal)
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        structuredContent: { ...response },
      }
    },
  )

  // ── Tool 2: Enhanced search with auto-closing loop ──────────────────────

  server.registerTool(
    "literature_search_enhanced",
    {
      title: "Enhanced literature search with reranking",
      description:
        "Enhanced search: search → candidates → resolve top 30 → date filter → semantic rerank → top 10 → answer. Fetches more candidates, then applies semantic reranking based on query similarity, recency, and source diversity to produce the best results.",
      inputSchema: {
        query: z.string().min(1).describe("Literature query"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum results to return after reranking"),
        sources: z.array(sourceSchema).min(1).optional().describe("Optional source subset; default is all sources"),
        year_from: z.number().int().min(1000).max(3000).optional(),
        year_to: z.number().int().min(1000).max(3000).optional(),
        open_access: z.boolean().optional().describe("When true, retain results with positive open-access or PDF evidence"),
        abstract_max_chars: z
          .number()
          .int()
          .min(1)
          .max(MAX_ABSTRACT_MAX_CHARS)
          .default(MAX_ABSTRACT_MAX_CHARS)
          .describe("Maximum characters returned for each abstract or summary"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      if (input.year_from !== undefined && input.year_to !== undefined && input.year_from > input.year_to) {
        throw new Error("year_from must be less than or equal to year_to")
      }
      const response = await service.searchEnhanced(input, extra.signal)
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        structuredContent: { ...response },
      }
    },
  )

  // ── Tool 3: Search recent papers ────────────────────────────────────────

  server.registerTool(
    "literature_search_recent",
    {
      title: "Search recent papers",
      description:
        "Search recent papers from arXiv, bioRxiv/medRxiv, PubMed, Europe PMC, and Crossref with precise date filtering. Optimized for finding the latest publications in a specific date range. Uses the enhanced search pipeline: search → candidates → date filter → semantic rerank → top results.",
      inputSchema: {
        query: z.string().min(1).describe("Literature query"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum results to return"),
        from: z.string().optional().describe("Start date as ISO date string, e.g. '2026-08-01'"),
        to: z.string().optional().describe("End date as ISO date string, e.g. '2026-08-19'"),
        sources: z.array(recentSourceSchema).min(1).optional().describe("Optional source subset; default is arXiv, bioRxiv, PubMed, Europe PMC, Crossref"),
        abstract_max_chars: z
          .number()
          .int()
          .min(1)
          .max(MAX_ABSTRACT_MAX_CHARS)
          .default(MAX_ABSTRACT_MAX_CHARS)
          .describe("Maximum characters returned for each abstract or summary"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      if (input.from && input.to && input.from > input.to) {
        throw new Error("from must be before or equal to to")
      }
      const response = await service.searchRecent(
        {
          query: input.query,
          limit: input.limit,
          from: input.from,
          to: input.to,
          sources: input.sources as typeof RECENT_SOURCE_ORDER[number][] | undefined,
          abstract_max_chars: input.abstract_max_chars,
        },
        extra.signal,
      )
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        structuredContent: { ...response },
      }
    },
  )

  // ── Tool 4: Resolve paper ───────────────────────────────────────────────

  server.registerTool(
    "literature_resolve",
    {
      title: "Resolve paper metadata",
      description:
        "Resolve a paper's metadata by DOI, arXiv ID, or title. Queries Crossref, arXiv, Semantic Scholar, and Europe PMC in parallel to collect publication dates, verified sources, and identifiers. Returns first_public_at, latest_version_at, publication_dates, verified_sources, and resolved identifiers.",
      inputSchema: {
        doi: z.string().optional().describe("Digital Object Identifier, e.g. '10.1038/nature12373'"),
        arxiv_id: z.string().optional().describe("arXiv identifier, e.g. '2301.00001' or 'arxiv:2301.00001'"),
        title: z.string().optional().describe("Paper title for lookup if DOI/arXiv ID are not available"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      if (!input.doi && !input.arxiv_id && !input.title) {
        throw new Error("Provide at least one of doi, arxiv_id, or title")
      }
      const response = await service.resolve(
        {
          doi: input.doi,
          arxiv_id: input.arxiv_id,
          title: input.title,
        },
        extra.signal,
      )
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        structuredContent: { ...response },
      }
    },
  )

  // ── Tool 5: List sources ────────────────────────────────────────────────

  server.registerTool(
    "literature_sources",
    {
      title: "List literature sources",
      description: "List the supported literature sources, optional credential environment variables, and provider limitations.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const sources = sourceCatalog(options.providers).map((source) => ({
        ...source,
        credentials: source.credentials.map((name) => ({ name, configured: Boolean(process.env[name]?.trim()) })),
      }))
      const response = { sources, default_source_order: SOURCE_ORDER, count: sources.length }
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        structuredContent: response,
      }
    },
  )

  // ── Tool 6: Get full text ───────────────────────────────────────────────

  server.registerTool(
    "literature_get_fulltext",
    {
      title: "Fetch open-access full text",
      description:
        "Fetch open-access full text from Europe PMC (PMC Open Access subset) for a paper identified by at least one of pmcid, pmid, or doi. Returns title, abstract, structured sections, a joined plain-text full_text, and metadata (identifiers, source, url, license, word/character counts, truncated flag). Papers without open-access full text return a structured status of \"not_found\".",
      inputSchema: {
        pmcid: z.string().optional().describe("PubMed Central identifier, e.g. PMC1234567"),
        pmid: z.string().optional().describe("PubMed identifier"),
        doi: z.string().optional().describe("Digital Object Identifier"),
        max_chars: z
          .number()
          .int()
          .min(MIN_FULLTEXT_MAX_CHARS)
          .max(MAX_FULLTEXT_MAX_CHARS)
          .default(DEFAULT_FULLTEXT_MAX_CHARS)
          .describe("Maximum characters in the joined full_text string; sections and abstract are returned in full"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      if (!input.pmcid && !input.pmid && !input.doi) {
        throw new Error("Provide at least one of pmcid, pmid, doi")
      }
      const response = await service.fetchFullText(input, extra.signal)
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        structuredContent: { ...response },
      }
    },
  )

  return server
}

export async function main(): Promise<void> {
  const server = createLiteratureServer()
  await server.connect(new StdioServerTransport())
  console.error("literature-search-mcp running on stdio")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`literature-search-mcp failed: ${error instanceof Error ? error.message : "unknown error"}`)
    process.exitCode = 1
  })
}
