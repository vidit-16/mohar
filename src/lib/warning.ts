import type { Hex } from "viem"
import { questionHash } from "./hash"
import { heldBy, holds, type Row, type SealSecrets, type SetRole, type Source, traceSource } from "./rules"

// Early warning: before the exam, the exam body checks the public reports against the paper it still holds in
// private. Nothing is written or sent; the salts file never leaves the device that runs this.
//
// A report raises an alert only when it both covers a real share of a set and is mostly made of that set's
// questions. Either test alone is easy to trip: a report listing thousands of likely questions "covers" a paper
// by luck, and a report holding one famous question is "all real". Oversized reports are set aside for the same reason.
export const RULE = {
  /** share of a set's questions a report must hold */
  coverage: 0.2,
  /** share of the report that must be on that set */
  precision: 0.5,
  /** fewest matching questions that can raise an alert (or the whole set, if it is smaller) */
  minMatches: 3,
  /** a report this many times bigger than the set is a guess list, not a paper */
  sizeFactor: 3,
  /** reports up to this size are always read, however small the set */
  sizeFloor: 50,
} as const

export type Level = "clear" | "watch" | "alert"
/** matched counts questions held word for word or one word off; near is how many of those were one word off */
export type ReportHit = { key: Hex; size: number; matched: number; near: number; coverage: number; precision: number; level: Level; oversized: boolean }
export type SetCheck = { code: string; role: SetRole; total: number; level: Level; hits: ReportHit[] }
export type Advice = "clear" | "watch" | "switch" | "cancel"
/** traced: for each report that raised an alert, the version of the paper it came from (when the paper has versions) */
export type Warning = { sets: SetCheck[]; reports: number; oversized: number; advice: Advice; traced: { key: Hex; sources: Source[] }[] }

const worse = (a: Level, b: Level): Level => (a === "alert" || b === "alert" ? "alert" : a === "watch" || b === "watch" ? "watch" : "clear")

export function reportLevel(matched: number, size: number, total: number, rule: typeof RULE = RULE): { level: Level; oversized: boolean } {
  const oversized = size > Math.max(rule.sizeFloor, rule.sizeFactor * total)
  if (matched === 0 || total === 0) return { level: "clear", oversized }
  if (oversized) return { level: "watch", oversized }
  const enough = matched >= Math.min(rule.minMatches, total)
  const alert = enough && matched / total >= rule.coverage && matched / size >= rule.precision
  return { level: alert ? "alert" : "watch", oversized }
}

export function checkReports(secrets: SealSecrets, witnesses: Row[], rule: typeof RULE = RULE): Warning {
  const reports = witnesses.map((w) => ({ key: w.key, held: heldBy(w) }))
  const tooBig = new Set<Hex>()
  const sets = secrets.sets.map((set): SetCheck => {
    const own = new Map(set.questions.map((q) => [questionHash(q), q]))
    const total = own.size
    const hits: ReportHit[] = []
    for (const r of reports) {
      let matched = 0
      let near = 0
      for (const [h, q] of own) {
        const how = holds(r.held, q, h)
        if (how !== "none") matched++
        if (how === "near") near++
      }
      const size = r.held.hashes.size
      const { level, oversized } = reportLevel(matched, size, total, rule)
      if (oversized) tooBig.add(r.key)
      if (matched > 0) hits.push({ key: r.key, size, matched, near, coverage: matched / total, precision: size ? matched / size : 0, level, oversized })
    }
    hits.sort((a, b) => b.matched - a.matched)
    return { code: set.code, role: set.role ?? "main", total, level: hits.reduce<Level>((l, h) => worse(l, h.level), "clear"), hits }
  })
  const paper = secrets.sets.flatMap((s) => s.questions.map((q, i) => ({ set: s.code, index: i + 1, hash: questionHash(q), text: q, ...(s.of ? { of: s.of } : {}), ...(s.label ? { label: s.label } : {}) })))
  const alerting = new Set(sets.flatMap((s) => s.hits.filter((h) => h.level === "alert").map((h) => h.key)))
  const traced = reports
    .filter((r) => alerting.has(r.key))
    .map((r) => ({ key: r.key, sources: traceSource(paper, (q) => holds(r.held, paper.find((p) => p.set === q.set && p.index === q.index)!.text) !== "none") }))
    .filter((x) => x.sources.length > 0)
  return { sets, reports: reports.length, oversized: tooBig.size, advice: adviceFor(sets), traced }
}

// switch: a main set is out and every backup set is untouched. cancel: main is out and there is no clean backup.
export function adviceFor(sets: SetCheck[]): Advice {
  const main = sets.filter((s) => s.role === "main")
  const backup = sets.filter((s) => s.role === "backup")
  if (main.some((s) => s.level === "alert")) return backup.length > 0 && backup.every((s) => s.level !== "alert") ? "switch" : "cancel"
  return sets.some((s) => s.level !== "clear") ? "watch" : "clear"
}

/** Reports worth keeping past their 14 days: anything that matched the private paper. */
export const matchedKeys = (w: Warning): Hex[] => [...new Set(w.sets.flatMap((s) => s.hits.map((h) => h.key)))]
