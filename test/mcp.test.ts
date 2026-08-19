import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { europePmcJatsXml } from "./fixtures.js"
import { HistoryStore } from "../src/history.js"
import { HttpClient } from "../src/http.js"
import { createLiteratureServer } from "../src/server.js"
import { LiteratureSearchService } from "../src/service.js"
import type { LiteratureProvider } from "../src/types.js"

test("MCP server registers exactly the four required tools", async () => {
  const exactBoundaryAbstract = "a".repeat(3_000)
  const provider: LiteratureProvider = {
    id: "pubmed",
    name: "PubMed",
    description: "Fixture provider",
    homepage: "https://pubmed.ncbi.nlm.nih.gov/",
    search: async () => [
      {
        source: "pubmed",
        source_id: "long",
        title: "Long abstract",
        abstract: exactBoundaryAbstract,
        identifiers: { pmid: "long" },
      },
    ],
  }
  const server = createLiteratureServer({ providers: [provider] })
  const client = new Client({ name: "test-client", version: "1.1.0" }, { capabilities: {} })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const tools = await client.listTools()
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      ["literature_get_fulltext", "literature_resolve_paper", "literature_search", "literature_sources"],
    )
    const searchTool = tools.tools.find((tool) => tool.name === "literature_search")
    assert.deepEqual(searchTool?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    })
    const properties = (searchTool?.inputSchema as { properties?: Record<string, any> } | undefined)?.properties
    assert.deepEqual(properties?.abstract_max_chars, {
      type: "integer",
      minimum: 1,
      maximum: 3_000,
      default: 3_000,
      description: "Maximum characters returned for each abstract or summary",
    })

    const fulltextTool = tools.tools.find((tool) => tool.name === "literature_get_fulltext")
    assert.deepEqual(fulltextTool?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    })
    const fulltextProperties = (fulltextTool?.inputSchema as { properties?: Record<string, any> } | undefined)?.properties
    assert.deepEqual(fulltextProperties?.max_chars, {
      type: "integer",
      minimum: 1_000,
      maximum: 1_000_000,
      default: 100_000,
      description: "Maximum characters in the joined full_text string; sections and abstract are returned in full",
    })
    for (const field of ["pmcid", "pmid", "doi"]) {
      assert.equal((fulltextProperties?.[field] as { type?: string } | undefined)?.type, "string")
    }

    const sources = await client.callTool({ name: "literature_sources", arguments: {} })
    assert.equal(sources.isError, undefined)
    assert.equal((sources.structuredContent as { count?: number } | undefined)?.count, 1)

    const search = await client.callTool({ name: "literature_search", arguments: { query: "abstract" } })
    assert.equal(search.isError, undefined)
    const response = search.structuredContent as { parameters?: { abstract_max_chars?: number }; results?: Array<{ abstract?: string }> }
    assert.equal(response.parameters?.abstract_max_chars, 3_000)
    assert.equal(response.results?.[0]?.abstract, exactBoundaryAbstract)
    assert.equal(Array.from(response.results?.[0]?.abstract ?? "").length, 3_000)
  } finally {
    await client.close()
    await server.close()
  }
})

test("MCP literature_get_fulltext returns structured full text through the transport", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".test-mcp-fulltext-"))
  const service = new LiteratureSearchService({
    http: new HttpClient({ fetch: async () => new Response(europePmcJatsXml, { status: 200 }) }),
    history: new HistoryStore({ path: join(directory, "history.jsonl") }),
  })
  const server = createLiteratureServer({ service })
  const client = new Client({ name: "test-client", version: "1.1.1" }, { capabilities: {} })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    const ok = await client.callTool({ name: "literature_get_fulltext", arguments: { pmcid: "PMC999" } })
    assert.equal(ok.isError, undefined)
    const content = ok.structuredContent as { status?: string; title?: string; sections?: unknown[] }
    assert.equal(content.status, "ok")
    assert.equal(content.title, "Example open-access article")
    assert.ok(Array.isArray(content.sections) && content.sections.length === 3)

    const missing = await client.callTool({ name: "literature_get_fulltext", arguments: {} })
    assert.equal(missing.isError, true)
  } finally {
    await client.close()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("MCP literature_resolve_paper resolves arXiv dates from the API", async () => {
  const arxivAtomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2608.14824v1</id>
    <title>A Parameter-Free Few-Shot Evaluation for Elephant Vocalisation Classification</title>
    <summary>Test abstract for elephant vocalisation paper.</summary>
    <published>2026-08-14T18:54:24Z</published>
    <updated>2026-08-14T18:54:24Z</updated>
    <author><name>Test Author</name></author>
    <doi>10.1234/test.2608</doi>
    <link href="http://arxiv.org/abs/2608.14824v1" rel="alternate" type="text/html"/>
    <link href="http://arxiv.org/pdf/2608.14824v1" rel="related" title="pdf" type="application/pdf"/>
  </entry>
</feed>`
  const service = new LiteratureSearchService({
    http: new HttpClient({ fetch: async () => new Response(arxivAtomXml, { status: 200 }) }),
  })
  const server = createLiteratureServer({ service })
  const client = new Client({ name: "test-client", version: "1.1.2" }, { capabilities: {} })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    const result = await client.callTool({ name: "literature_resolve_paper", arguments: { arxiv_id: "2608.14824" } })
    assert.equal(result.isError, undefined)
    const content = result.structuredContent as { status?: string; title?: string; first_public_at?: string; identifiers?: Record<string, string> }
    assert.equal(content.status, "resolved")
    assert.equal(content.title, "A Parameter-Free Few-Shot Evaluation for Elephant Vocalisation Classification")
    assert.equal(content.first_public_at, "2026-08-14T18:54:24Z")
    assert.equal(content.identifiers?.arxiv, "2608.14824")

    const noArgs = await client.callTool({ name: "literature_resolve_paper", arguments: {} })
    assert.equal(noArgs.isError, true)
  } finally {
    await client.close()
    await server.close()
  }
})
