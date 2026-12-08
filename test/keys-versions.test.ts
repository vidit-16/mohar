import { describe, expect, it } from "vitest"
import type { Hex } from "viem"
import { parseKeyCsv, parsePaperCsv } from "../src/lib/csv"
import { commitHash, keyCommit, normaliseAnswer, questionHash } from "../src/lib/hash"
import { judge, openReveals, questionId, type Row, sourceOf, traceSource, uniqueQuestions } from "../src/lib/rules"
import { checkReports } from "../src/lib/warning"
import { describe as describeVerdict } from "../src/ui/verdict"

const ISSUER = "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6"
const row = (over: Partial<Row>): Row => ({ key: "0xk", creator: ISSUER, owner: ISSUER, createdAt: 1n, expiresAt: 100n, readonly: true, extendable: true, attrs: {}, json: null, ...over })
const salt = (p: string, i: number) => `0x${p}${i}` as Hex

describe("answer key", () => {
  it("evens out case, width and punctuation but keeps a leading number", () => {
    expect(normaliseAnswer(" (B) ")).toBe("b")
    expect(normaliseAnswer("4")).toBe("4")
    expect(normaliseAnswer("4. Godavari")).toBe("4 godavari")
    expect(normaliseAnswer("Ｇodavari")).toBe("godavari")
    expect(normaliseAnswer("गोदावरी।")).toBe("गोदावरी")
  })

  it("an answer seal is not a question seal, even with the same salt and text", () => {
    expect(keyCommit(salt("a", 1), "Godavari")).not.toBe(commitHash(salt("a", 1), "Godavari"))
    expect(keyCommit(salt("a", 1), "godavari ")).toBe(keyCommit(salt("a", 1), "Godavari"))
    expect(keyCommit(salt("a", 1), "Godavari")).not.toBe(keyCommit(salt("a", 2), "Godavari"))
  })

  it("parses set,answer and rejects the paper header", () => {
    expect(parseKeyCsv("set,answer\nA,B\nA,\"C, D\"\nB,4")).toEqual(new Map([["A", ["B", "C, D"]], ["B", ["4"]]]))
    expect(() => parseKeyCsv("set,question\nA,x")).toThrow('First line must be "set,answer"')
    expect(() => parsePaperCsv("set,answer\nA,x")).toThrow('First line must be "set,question"')
    expect(() => parseKeyCsv("set,answer\nA,")).toThrow("empty answer")
  })

  const Q = ["Which river is known as the Dakshin Ganga?", "What is the SI unit of force?"]
  const ANS = ["Godavari", "Newton"]
  const commit = (keys = true) => row({ key: "0xc", attrs: { set_code: "A" }, json: { v: 1, title: "T", commits: Q.map((q, i) => commitHash(salt("a", i), q)), ...(keys ? { keys: ANS.map((a, i) => keyCommit(salt("b", i), a)) } : {}) } })
  const reveal = row({ key: "0xr", createdAt: 5n, attrs: { set_code: "A" }, json: { v: 1, salts: Q.map((_, i) => salt("a", i)), questions: Q } })
  const keyRow = (answers: string[], at: bigint) => row({ key: `0xk${at}` as Hex, createdAt: at, attrs: { set_code: "A" }, json: { v: 1, salts: ANS.map((_, i) => salt("b", i)), answers } })

  it("shows that a key was sealed before it is published", () => {
    const paper = openReveals([commit()], [reveal])
    expect(paper.every((q) => q.keySealed && !q.answer)).toBe(true)
    expect(openReveals([commit(false)], [reveal]).some((q) => q.keySealed)).toBe(false)
  })

  it("checks every published answer against its seal", () => {
    const paper = openReveals([commit()], [reveal], [keyRow(ANS, 9n)])
    expect(paper.map((q) => q.answer)).toEqual([{ text: "Godavari", sealed: true }, { text: "Newton", sealed: true }])
  })

  it("flags an answer that was changed, and shows the latest published key", () => {
    const paper = openReveals([commit()], [reveal], [keyRow(ANS, 9n), keyRow(["Godavari", "Pascal"], 12n)])
    expect(paper.map((q) => q.answer)).toEqual([{ text: "Godavari", sealed: true }, { text: "Pascal", sealed: false }])
  })

  it("ignores a key published for an exam that sealed none, and a broken key", () => {
    expect(openReveals([commit(false)], [reveal], [keyRow(ANS, 9n)]).some((q) => q.answer)).toBe(false)
    const broken = row({ key: "0xkb", createdAt: 9n, attrs: { set_code: "A" }, json: { v: 1, answers: ANS } })
    expect(openReveals([commit()], [reveal], [broken]).map((q) => q.answer?.sealed)).toEqual([false, false])
    expect(openReveals([commit()], [reveal], [row({ key: "0xkn", createdAt: 9n, attrs: { set_code: "A" }, json: null })]).some((q) => q.answer)).toBe(false)
  })
})

describe("versions of a paper", () => {
  const shared = ["Which river is known as the Dakshin Ganga?", "Who wrote the national song Vande Mataram?", "What is the SI unit of force?"]
  const marker = (kmh: number, litres: number) => [`A train travels at ${kmh} km per hour for three hours; how far does it go?`, `A tank holds ${litres} litres of water when it is completely full; how much is half?`]
  const north = [...shared, ...marker(60, 500)]
  const south = [...shared, ...marker(72, 650)]
  const east = [...shared, ...marker(84, 800)]
  const paperOf = (sets: [string, string[], string?, string?][]) => sets.flatMap(([set, qs, of, label]) => qs.map((text, i) => ({ set, index: i + 1, text, hash: questionHash(text), sealed: true, ...(of ? { of } : {}), ...(label ? { label } : {}) })))
  const paper = paperOf([["N", north, undefined, "North"], ["S", south, "N", "South"], ["E", east, "N", "East"]])
  const witness = (qs: string[]) => row({ key: "0xw", json: { v: 1, hashes: qs.map(questionHash) } })

  it("counts a question once however many versions hold it", () => {
    const v = judge(witness(south), 1, 2, paper)
    expect(v.matches).toHaveLength(3 * 3 + 2)
    expect(uniqueQuestions(v.matches)).toBe(5)
    expect(questionId({ set: "S", index: 2, of: "N" })).toBe(questionId({ set: "N", index: 2 }))
    const t = (k: string, vars?: Record<string, unknown>) => `${k}${vars ? JSON.stringify(vars) : ""}`
    expect(describeVerdict(t as never, v, true, 5).short).toBe("v.leak.s · 5/5")
  })

  it("names the version a full copy came from and rules the others out", () => {
    const v = judge(witness(south), 1, 2, paper)
    expect(sourceOf(v, paper)).toEqual([{ base: "N", set: "S", label: "South", markers: 2, held: 2, ruledOut: ["N", "E"] }])
  })

  it("still names it when one marker is missing from the report", () => {
    const v = judge(witness([...shared, marker(84, 800)[1]]), 1, 2, paper)
    expect(sourceOf(v, paper)[0]).toMatchObject({ set: "E", held: 1, markers: 2 })
  })

  it("says nothing when only shared questions were held, or when versions tie", () => {
    expect(sourceOf(judge(witness(shared), 1, 2, paper), paper)).toEqual([])
    const mixed = judge(witness([marker(60, 500)[0], marker(72, 650)[1]]), 1, 2, paper)
    expect(sourceOf(mixed, paper)).toEqual([])
  })

  it("a changed number is never a near match, so markers stay apart", () => {
    const v = judge(row({ key: "0xw", json: { v: 1, hashes: north.map(questionHash) } }), 1, 2, paper)
    expect(v.near).toEqual([])
    expect(v.matches.filter((m) => m.set === "S")).toHaveLength(3)
  })

  it("treats a translation as a version: the language held is the source", () => {
    const en = ["Which river is known as the Dakshin Ganga?", "What is the SI unit of force?"]
    const hi = ["किस नदी को दक्षिण गंगा कहा जाता है?", "बल का एसआई मात्रक क्या है?"]
    const p = paperOf([["A-en", en, undefined, "English"], ["A-hi", hi, "A-en", "Hindi"]])
    const v = judge(witness(hi), 1, 2, p)
    expect(uniqueQuestions(v.matches)).toBe(2)
    expect(sourceOf(v, p)).toEqual([{ base: "A-en", set: "A-hi", label: "Hindi", markers: 2, held: 2, ruledOut: ["A-en"] }])
  })

  it("a paper with no versions has no source", () => {
    expect(traceSource(paperOf([["A", north], ["B", south]]), () => true)).toEqual([])
  })

  it("reads version and label from the reveal, not from anything a stranger wrote", () => {
    const commitFor = (code: string, qs: string[]) => row({ key: `0xc${code}` as Hex, attrs: { set_code: code }, json: { v: 1, title: "T", commits: qs.map((q, i) => commitHash(salt(code, i), q)) } })
    const revealFor = (code: string, qs: string[], attrs: Row["attrs"]) => row({ key: `0xr${code}` as Hex, attrs: { set_code: code, ...attrs }, json: { v: 1, salts: qs.map((_, i) => salt(code, i)), questions: qs } })
    const p = openReveals([commitFor("N", north), commitFor("S", south)], [revealFor("N", north, { label: "North" }), revealFor("S", south, { version_of: "N", label: "South" })])
    expect(p.find((q) => q.set === "S")).toMatchObject({ of: "N", label: "South", sealed: true })
    expect(p.find((q) => q.set === "N")).not.toHaveProperty("of")
    expect(openReveals([commitFor("N", north)], [revealFor("N", north, { version_of: "N" })])[0]).not.toHaveProperty("of")
  })

  it("the private check traces an alerting report to its version before the exam", () => {
    const secrets = { examId: "X", sets: [{ code: "N", salts: [], questions: north, label: "North" }, { code: "S", salts: [], questions: south, of: "N", label: "South" }] }
    const w = checkReports(secrets, [witness(south)])
    expect(w.traced).toEqual([{ key: "0xw", sources: [{ base: "N", set: "S", label: "South", markers: 2, held: 2, ruledOut: ["N"] }] }])
    expect(checkReports(secrets, [witness(shared.slice(0, 1))]).traced).toEqual([])
  })
})
