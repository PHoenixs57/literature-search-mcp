import type { JournalMetrics } from "./types.js"

/**
 * Local JCR journal metrics keyed by ISSN-L (8 characters, hyphen-insensitive).
 * The literature-search MCP looks a paper's journal up here and renders a
 * quartile + impact-factor bubble. Fill this table from your JCR export; a
 * journal absent from the table renders no bubble. The values below are
 * illustrative and must be replaced with your authoritative JCR data.
 */
export const JCR_JOURNALS: Record<string, { name: string; quartile: NonNullable<JournalMetrics["quartile"]>; impact_factor: number }> = {
  "00280836": { name: "Nature", quartile: "Q1", impact_factor: 50.5 },
  "00368075": { name: "Science", quartile: "Q1", impact_factor: 44.7 },
  "00928674": { name: "Cell", quartile: "Q1", impact_factor: 45.5 },
  "01406736": { name: "The Lancet", quartile: "Q1", impact_factor: 98.4 },
  "00284793": { name: "The New England Journal of Medicine", quartile: "Q1", impact_factor: 96.2 },
  "1474175X": { name: "Nature Reviews Cancer", quartile: "Q1", impact_factor: 78.5 },
  "00278424": { name: "Proceedings of the National Academy of Sciences", quartile: "Q1", impact_factor: 9.4 },
  "20411723": { name: "Nature Communications", quartile: "Q1", impact_factor: 14.7 },
}

/** Normalize an ISSN-L to its 8-character hyphen-less form, or undefined. */
export function normalizeIssnL(issnL: string | null | undefined): string | undefined {
  if (issnL === undefined || issnL === null) return undefined
  const normalized = issnL.replace(/[^0-9Xx]/g, "").toUpperCase()
  return normalized.length === 8 ? normalized : undefined
}

/**
 * Look a paper's journal up in the local JCR table.
 * @param issnL - the journal's ISSN-L (OpenAlex `source.issn_l`, which may be null).
 * @returns the JCR quartile and impact factor, or undefined when the journal
 *   is not in the table.
 */
export function lookupJcrJournal(issnL: string | null | undefined): JournalMetrics | undefined {
  const key = normalizeIssnL(issnL)
  if (key === undefined) return undefined
  const entry = JCR_JOURNALS[key]
  if (entry === undefined) return undefined
  return { impact_factor: entry.impact_factor, quartile: entry.quartile }
}
