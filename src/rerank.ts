import { normalizeTitle } from "./normalize.js"
import type { LiteratureResult } from "./types.js"

/**
 * Simple semantic reranker using token overlap + position-weighted scoring.
 * This is a lightweight approach that doesn't require external ML models.
 *
 * It combines:
 * 1. Title token overlap with the query (weighted by position)
 * 2. Abstract token overlap
 * 3. Year recency bonus
 * 4. Source diversity bonus (papers confirmed by multiple sources rank higher)
 */

export interface RerankOptions {
  query: string
  /** Prefer papers from this year onward */
  preferRecent?: boolean
  /** Boost papers with recent publication dates */
  recencyBoost?: boolean
}

export function rerank(results: LiteratureResult[], options: RerankOptions): LiteratureResult[] {
  const { query, preferRecent = false, recencyBoost = true } = options

  const queryTokens = tokenize(query)
  if (queryTokens.length === 0) return results

  const scored = results.map((result) => {
    let score = 0

    // 1. Title similarity (highest weight: 0.5)
    const titleTokens = tokenize(normalizeTitle(result.title))
    const titleOverlap = intersectRatio(queryTokens, titleTokens)
    score += titleOverlap * 0.5

    // 2. Abstract similarity (weight: 0.3)
    if (result.abstract) {
      const abstractTokens = tokenize(result.abstract.toLowerCase())
      const abstractOverlap = intersectRatio(queryTokens, abstractTokens)
      score += abstractOverlap * 0.3
    }

    // 3. Source evidence count bonus (weight: 0.1)
    const sourceCount = new Set(result.source_evidence.map((e) => e.source)).size
    score += Math.min(sourceCount / 7, 1) * 0.1

    // 4. Recency bonus (weight: 0.1)
    if (recencyBoost && result.year) {
      const currentYear = new Date().getFullYear()
      const age = Math.max(0, currentYear - result.year)
      // Papers from last 5 years get bonus, newest gets highest
      score += Math.max(0, (5 - Math.min(age, 5)) / 5) * 0.1
    }

    // 5. Fused score from original ranking (weight: 0.1)
    score += (result.fused_score / (result.fused_score + 1)) * 0.1

    return { result, score }
  })

  // Sort by combined score descending
  scored.sort((a, b) => b.score - a.score)

  // Re-rank and return
  return scored.map((item, index) => ({
    ...item.result,
    rank: index + 1,
    fused_score: Number(item.score.toFixed(8)),
  }))
}

/**
 * Tokenize a string into normalized tokens.
 */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 1)
}

/**
 * Compute the ratio of query tokens that appear in the target tokens.
 */
function intersectRatio(queryTokens: string[], targetTokens: string[]): number {
  if (queryTokens.length === 0) return 0
  const targetSet = new Set(targetTokens)
  let matches = 0
  for (const token of queryTokens) {
    if (targetSet.has(token)) matches++
  }
  return matches / queryTokens.length
}