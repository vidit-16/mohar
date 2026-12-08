import { describe, expect, it } from "vitest"
import { questionHash } from "../src/lib/hash"
import { judge, matchKind, openReveals, type Row, type SealSecrets } from "../src/lib/rules"
import { adviceFor, checkReports, matchedKeys, reportLevel, RULE } from "../src/lib/warning"
import { describe as describeVerdict } from "../src/ui/verdict"
import { commitHash } from "../src/lib/hash"

const row = (over: Partial<Row>): Row => ({ key: "0xk", creator: "0x1", owner: "0x1", createdAt: 1n, expiresAt: 100n, readonly: true, extendable: true, attrs: {}, json: null, ...over })
const qs = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} question number ${i + 1} about topic ${i * 7}`)
const report = (key: string, lines: string[]) => row({ key: key as Row["key"], json: { v: 1, hashes: lines.map(questionHash) } })
const MAIN = qs("main", 20)
const BACKUP = qs("backup", 20)
const secrets = (withBackup = true): SealSecrets => ({
  examId: "E1",
  sets: [{ code: "A", salts: [], questions: MAIN, role: "main" }, ...(withBackup ? [{ code: "B", salts: [], questions: BACKUP, role: "backup" as const }] : [])],
})

describe("reportLevel", () => {
  it("is clear with no matches", () => expect(reportLevel(0, 10, 20)).toEqual({ level: "clear", oversized: false }))
  it("alerts when a report covers enough of the set and is mostly that set", () => expect(reportLevel(10, 12, 20).level).toBe("alert"))
  it("only watches when coverage is low", () => expect(reportLevel(3, 3, 100).level).toBe("watch"))
  it("only watches when most of the report is not on the paper", () => expect(reportLevel(10, 40, 20).level).toBe("watch"))
  it("needs a minimum number of matches", () => expect(reportLevel(2, 2, 8).level).toBe("watch"))
  it("lets a tiny set alert when the whole set is held", () => expect(reportLevel(2, 2, 2).level).toBe("alert"))
  it("never alerts on an oversized report, even if it holds the whole paper", () => {
    const size = RULE.sizeFactor * 100 + 1
    expect(reportLevel(100, size, 100)).toEqual({ level: "watch", oversized: true })
  })
  it("sits exactly on the thresholds", () => {
    expect(reportLevel(4, 8, 20).level).toBe("alert")
    expect(reportLevel(3, 8, 20).level).toBe("watch")
    expect(reportLevel(4, 9, 20).level).toBe("watch")
  })
})

describe("checkReports", () => {
  it("is clear when nothing matches", () => {
    const w = checkReports(secrets(), [report("0xa", qs("rumour", 15))])
    expect(w.advice).toBe("clear")
    expect(w.reports).toBe(1)
    expect(w.sets.map((s) => s.level)).toEqual(["clear", "clear"])
    expect(matchedKeys(w)).toEqual([])
  })

  it("says switch when the main paper is out and the backup is untouched", () => {
    const w = checkReports(secrets(), [report("0xa", MAIN.slice(0, 15)), report("0xb", qs("rumour", 5))])
    expect(w.advice).toBe("switch")
    expect(w.sets[0]).toMatchObject({ code: "A", role: "main", total: 20, level: "alert" })
    expect(w.sets[0].hits[0]).toMatchObject({ key: "0xa", matched: 15, size: 15, coverage: 0.75, precision: 1 })
    expect(w.sets[1].level).toBe("clear")
    expect(matchedKeys(w)).toEqual(["0xa"])
  })

  it("says cancel when both papers are out, or there is no backup", () => {
    expect(checkReports(secrets(), [report("0xa", MAIN), report("0xb", BACKUP)]).advice).toBe("cancel")
    expect(checkReports(secrets(false), [report("0xa", MAIN)]).advice).toBe("cancel")
  })

  it("only watches when just the backup is reported", () => {
    const w = checkReports(secrets(), [report("0xb", BACKUP)])
    expect(w.sets[1].level).toBe("alert")
    expect(w.advice).toBe("watch")
  })

  it("matches a report typed with different numbering and case", () => {
    const typed = MAIN.slice(0, 10).map((q, i) => `Q${i + 1}) ${q.toUpperCase()}?`)
    expect(checkReports(secrets(), [report("0xa", typed)]).sets[0].hits[0].matched).toBe(10)
  })

  it("sets a guess list aside instead of alerting", () => {
    const w = checkReports(secrets(), [report("0xa", [...MAIN, ...qs("guess", 200)])])
    expect(w.oversized).toBe(1)
    expect(w.sets[0].level).toBe("watch")
    expect(w.sets[0].hits[0].oversized).toBe(true)
    expect(w.advice).toBe("watch")
  })

  it("treats a set with no role as main and counts repeated questions once", () => {
    const w = checkReports({ examId: "E", sets: [{ code: "A", salts: [], questions: ["one two three", "ONE TWO THREE", "four five six"] }] }, [report("0xa", ["one two three", "four five six"])])
    expect(w.sets[0]).toMatchObject({ role: "main", total: 2, level: "alert" })
  })

  it("puts the strongest report first and ignores a witness with no payload", () => {
    const w = checkReports(secrets(), [report("0xa", MAIN.slice(0, 2)), row({ key: "0xn" }), report("0xb", MAIN.slice(0, 9))])
    expect(w.sets[0].hits.map((h) => h.key)).toEqual(["0xb", "0xa"])
    expect(w.reports).toBe(3)
  })
})

describe("adviceFor", () => {
  const set = (role: "main" | "backup", level: "clear" | "watch" | "alert") => ({ code: role, role, total: 1, level, hits: [] })
  it("covers each case", () => {
    expect(adviceFor([set("main", "clear"), set("backup", "clear")])).toBe("clear")
    expect(adviceFor([set("main", "watch"), set("backup", "clear")])).toBe("watch")
    expect(adviceFor([set("main", "alert"), set("backup", "watch")])).toBe("switch")
    expect(adviceFor([set("main", "alert"), set("backup", "alert")])).toBe("cancel")
    expect(adviceFor([set("main", "alert"), set("backup", "clear"), set("backup", "alert")])).toBe("cancel")
  })
})

describe("withdrawn papers", () => {
  const salt = "0x01" as const
  const commit = (code: string, questions: string[]) => row({ attrs: { set_code: code }, json: { v: 1, title: "T", commits: questions.map((q) => commitHash(salt, q)) } })
  const reveal = (code: string, questions: string[], withdrawn = false) =>
    row({ attrs: { set_code: code, ...(withdrawn ? { paper: "withdrawn" } : {}) }, json: { v: 1, salts: questions.map(() => salt), questions } })
  const paper = openReveals([commit("A", MAIN), commit("B", BACKUP)], [reveal("A", MAIN, true), reveal("B", BACKUP)])
  const t = ((k: string) => k) as never

  it("marks only the withdrawn set", () => {
    expect(paper.filter((q) => q.withdrawn).map((q) => q.set)).toEqual(Array(20).fill("A"))
    expect(paper.find((q) => q.set === "B")).not.toHaveProperty("withdrawn")
    expect(paper.every((q) => q.sealed)).toBe(true)
  })

  it("calls a match on the withdrawn paper caught, and on the used paper a leak", () => {
    const onWithdrawn = judge(report("0xa", MAIN.slice(0, 5)), 1, 10, paper)
    const onUsed = judge(report("0xb", [...MAIN.slice(0, 5), BACKUP[0]]), 1, 10, paper)
    expect(matchKind(onWithdrawn)).toBe("caught")
    expect(matchKind(onUsed)).toBe("leak")
    expect(matchKind(judge(report("0xc", MAIN), 11, 10, paper))).toBe("none")
    expect(matchKind(judge(report("0xd", qs("rumour", 3)), 1, 10, paper))).toBe("none")
    expect(describeVerdict(t, onWithdrawn, true, 5)).toMatchObject({ kind: "caught", tone: "warn" })
    expect(describeVerdict(t, onUsed, true, 6)).toMatchObject({ kind: "leak", tone: "danger" })
  })
})
