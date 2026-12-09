import { describe, expect, it } from "vitest"
import type { Hex } from "viem"
import { type Records, withOwn } from "../src/lib/mohar"
import type { Row } from "../src/lib/rules"

const ISSUER = "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6"
const row = (key: string, type: string): Row => ({ key: key as Hex, creator: ISSUER, owner: ISSUER, createdAt: 1n, expiresAt: 100n, readonly: true, extendable: true, attrs: { type }, json: null })

// 200 junk reports can fill the first page of an exam's records. The exam body's own records are then read again by
// who wrote them, and merged in here.
describe("an exam flooded with reports", () => {
  const firstPage: Records = { commits: [row("0xc1", "paper_commit")], reveals: [], entries: [], witnesses: Array.from({ length: 199 }, (_, i) => row(`0xw${i}`, "witness")), keys: [], custody: [], custodyReveals: [], next: "cursor" }
  const own = [row("0xc1", "paper_commit"), row("0xc2", "paper_commit"), row("0xr1", "reveal"), row("0xk1", "key_reveal"), row("0xh1", "custody"), row("0xh2", "custody"), row("0xhr", "custody_reveal")]

  it("still shows every seal, reveal, answer key and custody record", () => {
    const r = withOwn(firstPage, own, [row("0xo1", "open_exam")])
    expect(r.commits.map((x) => x.key)).toEqual(["0xc1", "0xc2"])
    expect(r.reveals.map((x) => x.key)).toEqual(["0xr1"])
    expect(r.keys.map((x) => x.key)).toEqual(["0xk1"])
    expect(r.custody.map((x) => x.key)).toEqual(["0xh1", "0xh2"])
    expect(r.custodyReveals.map((x) => x.key)).toEqual(["0xhr"])
    expect(r.entries.map((x) => x.key)).toEqual(["0xo1"])
  })

  it("keeps the reports and the cursor, and never lists a record twice", () => {
    const r = withOwn(withOwn(firstPage, own, []), own, [])
    expect(r.witnesses).toHaveLength(199)
    expect(r.next).toBe("cursor")
    expect(r.commits).toHaveLength(2)
    expect(r.custody).toHaveLength(2)
  })
})
