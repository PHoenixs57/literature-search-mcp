import assert from "node:assert/strict"
import test from "node:test"
import { truncate } from "../src/normalize.js"

test("truncate keeps an abstract at or below the requested character cap", () => {
  const exact = "word ".repeat(599) + "end"
  assert.equal(Array.from(exact).length, 2_998)
  assert.equal(truncate(exact, 3_000), exact)

  const result = truncate(`${exact} extra`, 3_000)
  assert.ok(result)
  assert.ok(Array.from(result).length <= 3_000)
  assert.equal(result.endsWith("…"), true)
})

test("truncate does not split Unicode surrogate pairs", () => {
  const result = truncate("a" + "😀".repeat(2_000), 3_000)
  assert.ok(result)
  assert.equal(result.isWellFormed(), true)
  assert.ok(Array.from(result).length <= 3_000)
})
