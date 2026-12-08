import { describe, expect, it } from "vitest"
import type { Hex } from "viem"
import { custodyCommit, normaliseAnswer, questionHash } from "../src/lib/hash"
import { type CustodyEntry, narrowCustody, openCustody, type Row, traceSource } from "../src/lib/rules"
// @ts-expect-error plain JS on purpose, it has to run with zero dependencies
import * as standalone from "../verify/verify.mjs"

const ISSUER = "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6"
const row = (over: Partial<Row>): Row => ({ key: "0xk", creator: ISSUER, owner: ISSUER, createdAt: 1n, expiresAt: 100n, readonly: true, extendable: true, attrs: {}, json: null, ...over })
const entries: CustodyEntry[] = [
  { step: 1, salt: "0x01" as Hex, holder: "Paper setter panel", sets: ["N", "S"] },
  { step: 2, salt: "0x02" as Hex, holder: "Printing press, Lucknow", sets: ["N", "S"] },
  { step: 3, salt: "0x03" as Hex, holder: "Treasury, North zone", sets: ["N"] },
  { step: 4, salt: "0x04" as Hex, holder: "Treasury, South zone", sets: ["S"] },
  { step: 5, salt: "0x05" as Hex, holder: "Centre 114, South zone", sets: ["S"] },
]
const seal = (e: CustodyEntry, block: bigint) => row({ key: `0xc${e.step}` as Hex, createdAt: block, attrs: { step: e.step }, json: { v: 1, commit: custodyCommit(e.salt, e.holder, e.sets) } })
const seals = entries.map((e, i) => seal(e, BigInt(10 + i * 10)))
const reveal = (list: unknown, block = 100n) => row({ key: "0xr", createdAt: block, json: { v: 1, entries: list } })
const timeOf = (r: Row) => Number(r.createdAt) * 1000

describe("custody log", () => {
  it("a seal depends on the holder, the sets and the salt, not on the order of sets", () => {
    const e = entries[1]
    expect(custodyCommit(e.salt, e.holder, ["S", "N"])).toBe(custodyCommit(e.salt, e.holder, ["N", "S"]))
    expect(custodyCommit(e.salt, " Printing press, Lucknow ", e.sets)).toBe(custodyCommit(e.salt, e.holder, e.sets))
    expect(custodyCommit(e.salt, "Printing press, Kanpur", e.sets)).not.toBe(custodyCommit(e.salt, e.holder, e.sets))
    expect(custodyCommit(e.salt, e.holder, ["N"])).not.toBe(custodyCommit(e.salt, e.holder, e.sets))
    expect(custodyCommit("0x99" as Hex, e.holder, e.sets)).not.toBe(custodyCommit(e.salt, e.holder, e.sets))
  })

  it("stays sealed until the reveal", () => {
    const list = openCustody(seals, [])
    expect(list.map((h) => [h.step, h.sealed, h.holder])).toEqual([[1, false, undefined], [2, false, undefined], [3, false, undefined], [4, false, undefined], [5, false, undefined]])
  })

  it("opens every handoff that matches its seal", () => {
    const list = openCustody(seals, [reveal(entries)])
    expect(list.every((h) => h.sealed)).toBe(true)
    expect(list[4]).toMatchObject({ step: 5, holder: "Centre 114, South zone", sets: ["S"] })
  })

  it("does not accept a holder or sets changed after the handoff", () => {
    const changed = entries.map((e) => (e.step === 2 ? { ...e, holder: "Someone else" } : e.step === 3 ? { ...e, sets: ["N", "S"] } : e))
    expect(openCustody(seals, [reveal(changed)]).map((h) => h.sealed)).toEqual([true, false, false, true, true])
  })

  it("keeps the earlier seal and the earlier reveal when a step is written twice", () => {
    const late = seal({ ...entries[0], holder: "Rewritten" }, 95n)
    const list = openCustody([...seals, late], [reveal(entries, 100n), reveal([{ ...entries[0], holder: "Rewritten" }], 101n)])
    expect(list).toHaveLength(5)
    expect(list[0]).toMatchObject({ holder: "Paper setter panel", sealed: true })
    expect(list[0].row.createdAt).toBe(10n)
  })

  it("survives a broken reveal", () => {
    for (const bad of [null, "x", [null, 5, { step: "1" }, { step: 1 }, { step: 2, salt: "0x02", holder: 7, sets: "N" }]]) expect(openCustody(seals, [reveal(bad)]).some((h) => h.sealed)).toBe(false)
    expect(openCustody([row({ key: "0xbad", attrs: { step: "x" }, json: null })], [])).toEqual([])
  })

  it("rules out holders who got the paper after the first report", () => {
    const list = openCustody(seals, [reveal(entries)])
    const s = narrowCustody(list, timeOf, 35_000, [])
    expect(s.map((x) => x.state)).toEqual(["possible", "possible", "possible", "after", "after"])
  })

  it("rules out holders of another version when the report was traced", () => {
    const list = openCustody(seals, [reveal(entries)])
    const s = narrowCustody(list, timeOf, 60_000, ["S"])
    expect(s.map((x) => [x.holder, x.state])).toEqual([
      ["Paper setter panel", "possible"],
      ["Printing press, Lucknow", "possible"],
      ["Treasury, North zone", "other-version"],
      ["Treasury, South zone", "possible"],
      ["Centre 114, South zone", "possible"],
    ])
  })

  it("never clears a handoff it could not verify, and skips ones with no time yet", () => {
    const list = openCustody(seals, [reveal(entries.slice(1))])
    expect(narrowCustody(list, timeOf, 60_000, [])[0].state).toBe("unverified")
    expect(narrowCustody(list, () => undefined, 60_000, [])).toEqual([])
  })
})

describe("verify.mjs agrees on answers and versions", () => {
  it("normalises answers the same way", () => {
    for (const a of [" (B) ", "4", "4. Godavari", "Ｇodavari", "गोदावरी।", "", "A–B “x”"]) expect(standalone.normaliseAnswer(a), a).toBe(normaliseAnswer(a))
  })

  it("traces a report to the same version", () => {
    const mk = (set: string, qs: string[], of?: string, label?: string) => qs.map((text, i) => ({ set, index: i + 1, hash: questionHash(text), ...(of ? { of } : {}), ...(label ? { label } : {}) }))
    const paper = [...mk("N", ["shared one", "speed 60", "tank 500"], undefined, "North"), ...mk("S", ["shared one", "speed 72", "tank 650"], "N", "South"), ...mk("E", ["shared one", "speed 84", "tank 800"], "N", "East")]
    for (const held of [["speed 72", "tank 650"], ["shared one"], ["speed 60", "tank 650"], ["tank 800"], []]) {
      const hs = new Set(held.map(questionHash))
      const app = traceSource(paper, (q) => hs.has(paper.find((p) => p.set === q.set && p.index === q.index)!.hash)).map(({ base, set, label, markers, held }) => ({ base, set, label, markers, held }))
      expect(standalone.traceSource(paper, (q: { hash: Hex }) => hs.has(q.hash)), held.join()).toEqual(app)
    }
  })
})
