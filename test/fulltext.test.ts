import assert from "node:assert/strict"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { europePmcJatsXml } from "./fixtures.js"
import { buildFullText, parseJatsXml } from "../src/fulltext.js"
import { HistoryStore } from "../src/history.js"
import { HttpClient } from "../src/http.js"
import { LiteratureSearchService } from "../src/service.js"

const jats = europePmcJatsXml

test("parseJatsXml extracts title, license, abstract, and flattened body sections", () => {
  const parsed = parseJatsXml(jats)
  assert.equal(parsed.title, "Example open-access article")
  assert.equal(parsed.license, "This is an open access article under the CC BY 4.0 license.")
  assert.equal(parsed.abstract, "Background sentence. Objective sentence.")
  assert.equal(parsed.sections.length, 3)
  assert.deepEqual(
    parsed.sections.map((section) => section.heading),
    ["Introduction", "Context", "Methods"],
  )
  // Nested sections are not duplicated into their parent's text.
  assert.ok(parsed.sections[0]?.text.includes("Introduction paragraph."))
  assert.ok(!parsed.sections[0]?.text.includes("Context paragraph."))
  // The References body section and the back ref-list are excluded.
  assert.ok(parsed.sections.every((section) => section.heading !== "References"))
  assert.ok(!JSON.stringify(parsed).includes("Author B. Paper two."))
})

test("buildFullText joins abstract before sections and truncates on a word boundary", () => {
  const parsed = parseJatsXml(jats)
  const full = buildFullText(parsed, 100_000)
  assert.equal(full.truncated, false)
  assert.ok(full.full_text.startsWith("Background sentence. Objective sentence."))
  assert.ok(full.full_text.includes("Introduction\n\nIntroduction paragraph."))
  assert.ok(full.full_text.includes("References") === false)

  const capped = buildFullText(parsed, 60)
  assert.equal(capped.truncated, true)
  assert.ok(Array.from(capped.full_text).length <= 60)
  assert.ok(capped.full_text.endsWith("…"))
  const cut = capped.full_text.slice(0, -1)
  assert.ok(cut.length > 0)
  // The cut lands on a whitespace boundary in the full text (no partial word).
  assert.ok(full.full_text.startsWith(cut))
  assert.ok(/\s/.test(full.full_text[cut.length] ?? ""))
})

function fakeHttp(routes: Array<{ match: (url: string) => boolean; status: number; body: string }>): HttpClient {
  return new HttpClient({
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
      for (const route of routes) {
        if (route.match(url)) return new Response(route.body, { status: route.status })
      }
      return new Response("no route", { status: 404 })
    },
  })
}

function jatsRoutes(): Array<{ match: (url: string) => boolean; status: number; body: string }> {
  return [{ match: (url) => url.includes("/PMC999/fullTextXML"), status: 200, body: jats }]
}

function liteResultJson(pmcid?: string): string {
  return JSON.stringify({
    resultList: { result: pmcid ? [{ pmcid, source: "MED" }] : [{ source: "PPR" }] },
  })
}

async function withTempHistory<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(process.cwd(), ".test-fulltext-"))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("fetchFullText returns structured sections from a PMCID", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp(jatsRoutes()),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    const response = await service.fetchFullText({ pmcid: "PMC999" })
    assert.equal(response.status, "ok")
    assert.equal(response.title, "Example open-access article")
    assert.equal(response.sections.length, 3)
    assert.ok(response.full_text.length > 0)
    assert.deepEqual(response.identifiers, { pmcid: "PMC999" })
    assert.equal(response.truncated, false)
    assert.ok(response.word_count > 0)
    assert.ok(response.character_count > 0)
    assert.equal(response.max_chars, 100_000)
  })
})

test("fetchFullText caps the joined full_text but returns sections in full", async () => {
  const longBody = Array.from(
    { length: 120 },
    (_, i) =>
      `<p>This is paragraph number ${i} of the methods section, padded so the joined full text comfortably exceeds the minimum character cap.</p>`,
  ).join("\n")
  const longJats = jats.replace("<p>Methods paragraph.</p>", longBody)
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp([{ match: (url) => url.includes("/PMC999/fullTextXML"), status: 200, body: longJats }]),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    const response = await service.fetchFullText({ pmcid: "PMC999", max_chars: 1_000 })
    assert.equal(response.status, "ok")
    assert.equal(response.truncated, true)
    assert.ok(Array.from(response.full_text).length <= 1_000)
    assert.equal(response.sections.length, 3)
  })
})

test("fetchFullText resolves pmid to a PMCID before fetching", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp([
        {
          match: (url) => url.includes("/search?") && url.includes("12345"),
          status: 200,
          body: liteResultJson("PMC999"),
        },
        { match: (url) => url.includes("/PMC999/fullTextXML"), status: 200, body: jats },
      ]),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    const response = await service.fetchFullText({ pmid: "12345" })
    assert.equal(response.status, "ok")
    assert.deepEqual(response.identifiers, { pmid: "12345", pmcid: "PMC999" })
  })
})

test("fetchFullText resolves doi to a PMCID before fetching", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp([
        {
          match: (url) => url.includes("/search?") && url.includes("DOI%3A%22"),
          status: 200,
          body: liteResultJson("PMC999"),
        },
        { match: (url) => url.includes("/PMC999/fullTextXML"), status: 200, body: jats },
      ]),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    const response = await service.fetchFullText({ doi: "10.1000/example" })
    assert.equal(response.status, "ok")
    assert.equal(response.identifiers.pmcid, "PMC999")
  })
})

test("fetchFullText returns not_found when no PMCID resolves", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp([
        { match: (url) => url.includes("/search?"), status: 200, body: liteResultJson(undefined) },
      ]),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    const response = await service.fetchFullText({ doi: "10.1000/unknown" })
    assert.equal(response.status, "not_found")
    assert.deepEqual(response.sections, [])
    assert.equal(response.full_text, "")
  })
})

test("fetchFullText returns not_found on a 404 fullTextXML response", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp([{ match: () => true, status: 404, body: "" }]),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    const response = await service.fetchFullText({ pmcid: "PMC000" })
    assert.equal(response.status, "not_found")
    assert.equal(response.full_text, "")
  })
})

test("fetchFullText rejects input without any identifier", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp([]),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    await assert.rejects(service.fetchFullText({}), /at least one/i)
  })
})

test("fetchFullText never appends to search history", async () => {
  await withTempHistory(async (dir) => {
    const service = new LiteratureSearchService({
      http: fakeHttp(jatsRoutes()),
      history: new HistoryStore({ path: join(dir, "history.jsonl") }),
    })
    await service.fetchFullText({ pmcid: "PMC999" })
    assert.deepEqual(await readdir(dir), [])
  })
})
