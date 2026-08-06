import assert from "node:assert/strict"
import test from "node:test"
import { keywordQuery } from "../src/providers/common.js"

test("keywordQuery strips Boolean operators and wildcards", () => {
  assert.equal(keywordQuery("Trachypithecus leucocephalus AND acoustic*"), "Trachypithecus leucocephalus acoustic")
  assert.equal(keywordQuery("a NOT b OR c AND d"), "a b c d")
})

test("keywordQuery strips EuropePMC field prefixes but keeps quoted phrases", () => {
  assert.equal(keywordQuery('TITLE_ABS:"passive acoustic"'), '"passive acoustic"')
  assert.equal(keywordQuery("abs:deep learning"), "deep learning")
})

test("keywordQuery strips PubMed field qualifiers", () => {
  assert.equal(keywordQuery('"passive acoustic"[Title/Abstract]'), '"passive acoustic"')
  assert.equal(keywordQuery("MYH7[Title]"), "MYH7")
})

test("keywordQuery strips arXiv prefixes and wildcards", () => {
  assert.equal(keywordQuery("all:transformer*"), "transformer")
})

test("keywordQuery preserves quoted Boolean words", () => {
  assert.equal(keywordQuery('"AND" review'), '"AND" review')
})

test("keywordQuery preserves DOIs and URLs", () => {
  assert.equal(keywordQuery("10.1101/2024.01.02.123456"), "10.1101/2024.01.02.123456")
  assert.equal(keywordQuery("https://example.org/x"), "https://example.org/x")
  assert.equal(keywordQuery("theme https://example.org/x"), "theme https://example.org/x")
})
