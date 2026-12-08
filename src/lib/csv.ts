import type { PaperSet } from "./rules"

const BOM = String.fromCharCode(0xfeff)

// "set,question" with one row per question in paper order; quoted questions may contain commas and "" escapes
export const parsePaperCsv = (text: string): PaperSet[] => parseCsv(text, "question")

// The answer key in the same shape: "set,answer", one row per question, in the same order as the paper.
export const parseKeyCsv = (text: string): Map<string, string[]> => new Map(parseCsv(text, "answer").map((s) => [s.code, s.questions]))

function parseCsv(text: string, what: "question" | "answer"): PaperSet[] {
  const rows = (text.startsWith(BOM) ? text.slice(1) : text).split(/\r?\n/).filter((l) => l.trim())
  const head = (rows.shift() ?? "").split(",").map((c) => c.trim().toLowerCase())
  if (head[0] !== "set" || !head[1]?.startsWith(what)) throw new Error(`First line must be "set,${what}"`)
  const sets = new Map<string, string[]>()
  for (const [n, row] of rows.entries()) {
    const comma = row.indexOf(",")
    if (comma < 1) throw new Error(`Line ${n + 2}: expected "set,${what}"`)
    const code = row.slice(0, comma).trim()
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(code)) throw new Error(`Line ${n + 2}: set code "${code}" should be letters, digits, . _ - (max 32)`)
    const value = row.slice(comma + 1).trim().replace(/^"(.*)"$/s, "$1").replace(/""/g, '"')
    if (!value) throw new Error(`Line ${n + 2}: empty ${what}`)
    sets.set(code, [...(sets.get(code) ?? []), value])
  }
  if (sets.size === 0) throw new Error(`No ${what}s found`)
  return [...sets].map(([code, questions]) => ({ code, questions }))
}
