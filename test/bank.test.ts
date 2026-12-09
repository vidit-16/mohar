import { describe, expect, it } from "vitest"
import type { Hex } from "viem"
import { type BankSecrets, checkPick, judgeBank, pickFromBank, pickIndices, pickSeed } from "../src/lib/bank"
import { commitHash, questionHash } from "../src/lib/hash"
import { judge, type Row } from "../src/lib/rules"
// @ts-expect-error plain JS, no types: the standalone checker must agree with the app
import * as standalone from "../verify/bank.mjs"

const ISSUER = "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6"
const row = (over: Partial<Row>): Row => ({ key: "0xk", creator: ISSUER, owner: ISSUER, createdAt: 1n, expiresAt: 100n, readonly: true, extendable: true, attrs: {}, json: null, ...over })
const HASH = ("0x" + "ab".repeat(32)) as Hex
const OTHER = ("0x" + "cd".repeat(32)) as Hex
const seed = (n: number) => pickSeed(("0x" + n.toString(16).padStart(64, "0")) as Hex, "E", "S")

describe("picking from a bank", () => {
  it("gives the same answer every time, sorted, with no repeats, inside the bank", () => {
    const a = pickIndices(seed(1), 200, 30)
    expect(pickIndices(seed(1), 200, 30)).toEqual(a)
    expect(a).toHaveLength(30)
    expect(new Set(a).size).toBe(30)
    expect([...a].sort((x, y) => x - y)).toEqual(a)
    expect(a.every((i) => i >= 0 && i < 200)).toBe(true)
  })

  it("changes with the block hash, the exam and the section", () => {
    const base = pickIndices(pickSeed(HASH, "E", "S"), 500, 20)
    expect(pickIndices(pickSeed(OTHER, "E", "S"), 500, 20)).not.toEqual(base)
    expect(pickIndices(pickSeed(HASH, "E2", "S"), 500, 20)).not.toEqual(base)
    expect(pickIndices(pickSeed(HASH, "E", "S2"), 500, 20)).not.toEqual(base)
    expect(pickSeed(HASH.toUpperCase().replace("0X", "0x") as Hex, "E", "S")).toBe(pickSeed(HASH, "E", "S"))
  })

  it("handles the edges and refuses nonsense", () => {
    expect(pickIndices(seed(1), 5, 5)).toEqual([0, 1, 2, 3, 4])
    expect(pickIndices(seed(1), 5, 0)).toEqual([])
    expect(pickIndices(seed(1), 0, 0)).toEqual([])
    expect(pickIndices(seed(1), 1, 1)).toEqual([0])
    for (const [n, k] of [[5, 6], [-1, 0], [5, -1], [5.5, 2], [5, 1.5]]) expect(() => pickIndices(seed(1), n, k)).toThrow()
  })

  it("is fair: over many block hashes every question is picked about equally often", () => {
    const n = 10, k = 3, runs = 6000
    const counts = Array<number>(n).fill(0)
    for (let i = 0; i < runs; i++) for (const x of pickIndices(seed(i + 1), n, k)) counts[x]++
    const expected = (runs * k) / n
    // chi-squared with 9 degrees of freedom: 27.9 is the 0.1% line, and these seeds are fixed, so this cannot flake
    const chi = counts.reduce((s, c) => s + (c - expected) ** 2 / expected, 0)
    expect(chi).toBeLessThan(27.9)
    for (const c of counts) expect(Math.abs(c - expected) / expected).toBeLessThan(0.08)
  })

  it("is fair for pairs too: no two questions travel together", () => {
    const n = 6, k = 2, runs = 9000
    const pairs = new Map<string, number>()
    for (let i = 0; i < runs; i++) {
      const key = pickIndices(seed(i + 1), n, k).join("-")
      pairs.set(key, (pairs.get(key) ?? 0) + 1)
    }
    expect(pairs.size).toBe(15)
    const expected = runs / 15
    for (const c of pairs.values()) expect(Math.abs(c - expected) / expected).toBeLessThan(0.15)
  })
})

describe("checking a pick", () => {
  const sections = [
    { name: "GK", pick: 3, questions: Array.from({ length: 12 }, (_, i) => `General knowledge question number ${"abcdefghijkl"[i]} about India`) },
    { name: "Maths", pick: 2, questions: Array.from({ length: 8 }, (_, i) => `Maths question ${"abcdefgh"[i]} about trains and tanks`) },
  ]
  const secrets: BankSecrets = { examId: "E", pickBlock: "50", sections: sections.map((s) => ({ ...s, salts: s.questions.map((_, i) => `0x${s.name}${i}` as Hex) })) }
  const commits = secrets.sections.map((s) => row({ key: `0xc${s.name}` as Hex, createdAt: 10n, attrs: { section: s.name, pick: s.pick, pick_block: 50n, n_q: s.questions.length }, json: { v: 1, title: "T", commits: s.questions.map((q, i) => commitHash(s.salts[i], q)) } }))
  const reveal = (hash: Hex, at = 60n) => pickFromBank(secrets, hash).map((p) => row({ key: `0xr${p.name}` as Hex, createdAt: at, attrs: { section: p.name }, json: { v: 1, picked: p.picked } }))

  it("passes an honest pick and turns it into a paper", () => {
    const r = checkPick("E", commits, reveal(HASH), HASH)
    expect(r.ok).toBe(true)
    expect(r.pickBlock).toBe(50n)
    expect(r.sections.map((s) => [s.name, s.bankSize, s.revealed.length, s.ok])).toEqual([["GK", 12, 3, true], ["Maths", 8, 2, true]])
    expect(r.paper).toHaveLength(5)
    expect(r.paper.every((q) => q.sealed)).toBe(true)
    const held = r.paper[0].text
    const v = judge(row({ key: "0xw", json: { v: 1, hashes: [questionHash(held)] } }), 1, 2, r.paper)
    expect(v.matches).toHaveLength(1)
  })

  it("fails when the exam body reveals questions the hash did not pick", () => {
    const wrong = reveal(OTHER)
    const r = checkPick("E", commits, wrong, HASH)
    expect(r.ok).toBe(false)
    expect(r.sections.some((s) => !s.rightOnes && s.sealed)).toBe(true)
    expect(r.paper.some((q) => !q.sealed)).toBe(true)
  })

  it("fails when a picked question was swapped for another text", () => {
    const rows = reveal(HASH)
    const p = rows[0].json as { picked: { question: string }[] }
    p.picked[0].question = "An easier question the body preferred"
    const r = checkPick("E", commits, rows, HASH)
    expect(r.ok).toBe(false)
    expect(r.sections[0]).toMatchObject({ rightOnes: true, sealed: false })
    expect(r.paper[0].sealed).toBe(false)
  })

  it("fails when fewer or more questions are revealed than promised", () => {
    const fewer = reveal(HASH)
    ;(fewer[0].json as { picked: unknown[] }).picked.pop()
    expect(checkPick("E", commits, fewer, HASH).ok).toBe(false)
    expect(checkPick("E", commits, reveal(HASH).slice(0, 1), HASH).ok).toBe(false)
    expect(checkPick("E", commits, [], HASH).ok).toBe(false)
  })

  it("fails when the bank was sealed after the pick block, or revealed before it", () => {
    const late = commits.map((c) => ({ ...c, createdAt: 51n }))
    expect(checkPick("E", late, reveal(HASH), HASH).sections.every((s) => !s.ordered)).toBe(true)
    expect(checkPick("E", commits, reveal(HASH, 50n), HASH).ok).toBe(false)
    expect(checkPick("E", commits, reveal(HASH, 49n), HASH).ok).toBe(false)
  })

  it("fails when sections name different pick blocks, or promise an impossible count", () => {
    const split = [commits[0], { ...commits[1], attrs: { ...commits[1].attrs, pick_block: 70n } }]
    expect(checkPick("E", split, reveal(HASH), HASH)).toMatchObject({ ok: false, pickBlock: undefined })
    const greedy = [{ ...commits[0], attrs: { ...commits[0].attrs, pick: 99 } }, commits[1]]
    expect(checkPick("E", greedy, reveal(HASH), HASH).ok).toBe(false)
  })

  it("judges reports against the picked paper, and marks the ones from before the pick", () => {
    const { paper } = checkPick("E", commits, reveal(HASH), HASH)
    const w = (key: string, at: bigint, qs: string[]) => row({ key: key as Hex, createdAt: at, json: { v: 1, hashes: qs.map(questionHash) } })
    const unpicked = sections[0].questions.find((q) => !paper.some((p) => p.text === q))!
    const reports = judgeBank(
      paper,
      [w("0xlate", 90n, [paper[0].text]), w("0xmid", 55n, [paper[1].text, paper[2].text]), w("0xpre", 40n, [paper[0].text, unpicked]), w("0xmiss", 45n, [unpicked])],
      (b) => Number(b) * 1000,
      60_000,
      50n,
    )
    expect(reports.map((r) => [r.witness.key, r.matches.length, r.before, r.beforePick])).toEqual([["0xpre", 1, true, true], ["0xmid", 2, true, false], ["0xlate", 1, false, false]])
    const bad = checkPick("E", commits, reveal(OTHER), HASH).paper
    expect(judgeBank(bad, [w("0xa", 40n, bad.filter((q) => !q.sealed).map((q) => q.text))], () => 0, 1, 50n)).toEqual([])
  })

  it("lets the first reveal stand, and fails a section sealed twice", () => {
    const wrongFirst = [...reveal(OTHER, 60n), ...reveal(HASH, 61n)]
    expect(checkPick("E", commits, wrongFirst, HASH).ok).toBe(false)
    expect(checkPick("E", commits, [...reveal(HASH, 61n), ...reveal(OTHER, 62n)].reverse(), HASH).ok).toBe(true)
    const twice = [...commits, { ...commits[0], key: "0xc2" as Hex, json: { v: 1, title: "T", commits: ["0x00"] } }]
    expect(checkPick("E", twice, reveal(HASH), HASH).ok).toBe(false)
  })

  it("survives broken records", () => {
    const junk = [row({ key: "0xj", createdAt: 60n, attrs: { section: "GK" }, json: { v: 1, picked: [{ index: 0 }, { index: 99, salt: "0x", question: 5 }] } })]
    expect(checkPick("E", commits, junk, HASH).ok).toBe(false)
    expect(checkPick("E", [row({ key: "0xn", attrs: { section: "X", pick: 1, pick_block: 50n }, json: null })], [], HASH).ok).toBe(false)
    expect(checkPick("E", [], [], HASH)).toMatchObject({ ok: false, sections: [], paper: [] })
    expect(checkPick("E", commits.map((c) => ({ ...c, attrs: { ...c.attrs, pick_block: "soon" } })), reveal(HASH), HASH)).toMatchObject({ ok: false, pickBlock: undefined })
  })

  it("the standalone checker picks the same questions and reaches the same result", () => {
    for (let i = 1; i < 40; i++) expect(standalone.pickIndices(seed(i), 50 + i, 1 + (i % 20))).toEqual(pickIndices(seed(i), 50 + i, 1 + (i % 20)))
    expect(standalone.pickSeed(HASH, "E", "GK")).toBe(pickSeed(HASH, "E", "GK"))
    const plain = (rows: Row[]) => rows.map((r) => ({ section: r.attrs.section, block: r.createdAt, pick: Number(r.attrs.pick), pickBlock: r.attrs.pick_block, payload: r.json }))
    for (const hash of [HASH, OTHER]) {
      const mine = checkPick("E", commits, reveal(HASH), hash)
      const theirs = standalone.check("E", plain(commits), plain(reveal(HASH)), hash)
      expect(theirs.ok).toBe(mine.ok)
      expect(theirs.sections).toEqual(mine.sections)
    }
    const swapped = reveal(HASH)
    ;(swapped[1].json as { picked: { question: string }[] }).picked[0].question = "Something else"
    expect(standalone.check("E", plain(commits), plain(swapped), HASH).sections).toEqual(checkPick("E", commits, swapped, HASH).sections)
  })
})
