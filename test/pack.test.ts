import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import type { Address, Hex } from "viem"
import { commitHash, packNear, questionHash } from "../src/lib/hash"
import { PACK_CHECKER, packData, packHtml, type PackInput } from "../src/lib/pack"
import { deadlineOf, groupExams, judge, openReveals, pastedPaper, type Row, type Verdict } from "../src/lib/rules"

const ISSUER = "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6" as Address
const row = (over: Partial<Row>): Row => ({ key: "0xk", creator: ISSUER, owner: ISSUER, createdAt: 1n, expiresAt: 100n, readonly: true, extendable: true, attrs: {}, json: null, ...over })
const LONG = "Which article of the Indian Constitution deals with the Finance Commission of India?"
const A = [LONG, "What is the SI unit of force?", "Who wrote <script>alert(1)</script> & why?"]
const B = ["Which river is called the Sorrow of Bihar?", "Which planet is known as the Red Planet?"]
const salts = (n: number, p: string) => Array.from({ length: n }, (_, i) => `0x${p}${i}` as Hex)

function build(over: Partial<PackInput> = {}, opts: { withdrawnB?: boolean } = {}): PackInput {
  const commits = [
    row({ key: "0xc1", createdAt: 10n, attrs: { exam_id: "E<1>", shift: 1, set_code: "A", opens_at_ms: 5000n }, json: { v: 1, title: "Test <b>exam</b>", commits: A.map((q, i) => commitHash(salts(3, "a")[i], q)) } }),
    row({ key: "0xc2", createdAt: 10n, attrs: { exam_id: "E<1>", shift: 1, set_code: "B", opens_at_ms: 5000n }, json: { v: 1, title: "Test <b>exam</b>", commits: B.map((q, i) => commitHash(salts(2, "b")[i], q)) } }),
    row({ key: "0xf1", createdAt: 11n, creator: "0x0000000000000000000000000000000000000bad", attrs: { exam_id: "E<1>", shift: 1, set_code: "A", opens_at_ms: 9000n }, json: { v: 1, title: "fake", commits: [] } }),
  ]
  const reveals = [
    row({ key: "0xr1", createdAt: 30n, attrs: { exam_id: "E<1>", set_code: "A" }, json: { v: 1, salts: salts(3, "a"), questions: A } }),
    row({ key: "0xr2", createdAt: 30n, attrs: { exam_id: "E<1>", set_code: "B", ...(opts.withdrawnB ? { paper: "withdrawn" } : {}) }, json: { v: 1, salts: salts(2, "b"), questions: B } }),
  ]
  const held = [LONG.replace("Finance", "Finanse"), A[1], B[0]]
  const witnesses = [
    row({ key: "0xw1", createdAt: 20n, creator: "0x00000000000000000000000000000000000000a1", json: { v: 1, hashes: held.map(questionHash), near: packNear(held) } }),
    row({ key: "0xw2", createdAt: 40n, creator: "0x00000000000000000000000000000000000000a2", json: { v: 1, hashes: A.map(questionHash) } }),
    row({ key: "0xw3", createdAt: 21n, creator: "0x00000000000000000000000000000000000000a3", json: { v: 1, hashes: [questionHash("nothing real")] } }),
  ]
  const times = new Map<bigint, number>([[10n, 1000], [11n, 1100], [20n, 2000], [21n, 2100], [30n, 5500], [40n, 6000]])
  const exam = groupExams(commits, ISSUER)[0]
  const paper = openReveals(exam.sets, reveals)
  const deadlineMs = deadlineOf(exam.opensAtMs, 5500)
  const verdicts = new Map<Hex, Verdict>(witnesses.map((w) => [w.key, judge(w, times.get(w.createdAt)!, deadlineMs, paper)]))
  return { exam, issuer: ISSUER, issuerName: "Demo <Body>", reveals, witnesses, times, verdicts, deadlineMs, pasted: [], partial: false, madeAtMs: 7000, site: "https://mohar.live", explorer: "https://explorer.example", rpc: "https://rpc.example", ...over }
}

const recompute = new Function(`${PACK_CHECKER}; return recompute`)() as (d: unknown) => Promise<{ deadline: number; sealOk: number; sealTotal: number; verdicts: Record<string, { before: boolean; hits: string[]; near: string[] }> }>

describe("evidence pack", () => {
  it("records each verdict with near matches marked", () => {
    const d = packData(build())
    expect(d.recorded["0xw1"]).toEqual({ before: true, hits: ["A-Q1", "A-Q2", "B-Q1"], near: ["A-Q1"] })
    expect(d.recorded["0xw2"]).toMatchObject({ before: false })
    expect(d.recorded["0xw3"]).toEqual({ before: true, hits: [], near: [] })
    expect(d.witnesses.map((w) => w.key)).toEqual(["0xw1", "0xw3", "0xw2"])
    expect(d.commits[0].attrs.opens_at_ms).toBe("5000")
  })

  it("the checker inside the file reaches the same verdicts from the records alone", async () => {
    const d = JSON.parse(JSON.stringify(packData(build())))
    const r = await recompute(d)
    expect(r.deadline).toBe(d.deadlineMs)
    expect(r.verdicts).toEqual(d.recorded)
    expect([r.sealOk, r.sealTotal]).toEqual([5, 5])
  })

  it("the checker notices a changed question, a changed report and a changed time", async () => {
    const base = () => JSON.parse(JSON.stringify(packData(build())))
    const a = base()
    a.reveals[0].json.questions[1] = "What is the SI unit of power?"
    expect((await recompute(a)).verdicts).not.toEqual(a.recorded)
    const b = base()
    b.witnesses[1].json.hashes.push(questionHash(B[1]))
    expect((await recompute(b)).verdicts).not.toEqual(b.recorded)
    const c = base()
    c.witnesses[2].timeMs = 1500
    expect((await recompute(c)).verdicts).not.toEqual(c.recorded)
  })

  it("works for an open exam checked against a pasted paper", async () => {
    const entry = row({ key: "0xe1", createdAt: 10n, attrs: { exam_id: "open-x", opens_at_ms: 5000n }, json: { v: 1, title: "Open" } })
    const exam = { kind: "open" as const, examId: "open-x", title: "Open", opensAtMs: 5000, creator: ISSUER, sets: [entry], forged: [], conflicts: [] }
    const pasted = pastedPaper(A.join("\n"))
    const w = row({ key: "0xw1", createdAt: 20n, json: { v: 1, hashes: [questionHash(A[1])] } })
    const times = new Map<bigint, number>([[10n, 1000], [20n, 2000]])
    const verdicts = new Map<Hex, Verdict>([[w.key, judge(w, 2000, 5000, pasted)]])
    const input = build({ exam, reveals: [], witnesses: [w], times, verdicts, deadlineMs: 5000, pasted })
    const d = JSON.parse(JSON.stringify(packData(input)))
    expect(d.recorded["0xw1"].hits).toEqual(["Q2"])
    expect((await recompute(d)).verdicts).toEqual(d.recorded)
    expect(packHtml(input)).toContain("no official seal")
  })

  it("escapes everything that came from the chain or a file", () => {
    const html = packHtml(build())
    const body = html.slice(0, html.indexOf('<script type="application/json"'))
    expect(body).not.toContain("<script>alert(1)")
    expect(body).not.toContain("<b>exam</b>")
    expect(body).toContain("Test &lt;b&gt;exam&lt;/b&gt;")
    expect(body).toContain("Demo &lt;Body&gt;")
    expect(body).toContain("E&lt;1&gt;")
    // the embedded records cannot close their own script tag
    const data = html.slice(html.indexOf('id="mohar-data">') + 16, html.indexOf("</script>", html.indexOf('id="mohar-data">')))
    expect(data).not.toContain("<")
    expect(JSON.parse(data).title).toBe("Test <b>exam</b>")
  })

  it("says what happened: leak, caught on a withdrawn paper, clean, waiting, partial", () => {
    expect(packHtml(build())).toContain("1 report(s) held real questions of this paper before the exam started.")
    const onlyB = build({}, { withdrawnB: true })
    const w = row({ key: "0xw9", createdAt: 20n, json: { v: 1, hashes: [questionHash(B[0])] } })
    const paper = openReveals(onlyB.exam.sets, onlyB.reveals)
    const caught = build({ reveals: onlyB.reveals, witnesses: [w], verdicts: new Map([[w.key, judge(w, 2000, onlyB.deadlineMs, paper)]]) })
    expect(packHtml(caught)).toContain("sealed but withdrew")
    const clean = build()
    clean.witnesses = [clean.witnesses[2]]
    expect(packHtml(clean)).toContain("No report made before the exam matches the official paper.")
    expect(packHtml(build({ reveals: [] }))).toContain("has not been revealed yet")
    expect(packHtml(build({ partial: true }))).toContain("first 3 reports only")
  })

  it("adds the answer key, the source version and the custody log when the exam has them", () => {
    const base = build()
    const paper = openReveals(base.exam.sets, base.reveals).map((q, i) => ({ ...q, keySealed: true as const, answer: { text: i === 1 ? "<i>Pascal</i>" : "x", sealed: i !== 1 } }))
    const custody = [
      { step: 1, row: row({ key: "0xh1", createdAt: 11n }), holder: "Press <1>", sets: ["A"], sealed: true },
      { step: 2, row: row({ key: "0xh2", createdAt: 21n }), sealed: false },
    ]
    const suspects = [{ ...custody[0], atMs: 1100, state: "possible" as const }, { ...custody[1], atMs: 2100, state: "unverified" as const }]
    const html = packHtml({ ...base, paper, custody, suspects })
    expect(html).toContain("1 of 5 published answers differ from the key sealed before the exam.")
    expect(html).toContain("&lt;i&gt;Pascal&lt;/i&gt;")
    expect(html).toContain("Press &lt;1&gt;")
    expect(html).toContain("<b>1 of 2</b> holders")
    expect(html).toContain("does not match its seal")
    expect(html).toContain("custody handoff")
    const plain = packHtml(base)
    expect(plain).not.toContain("Chain of custody")
    expect(plain).not.toContain("Answer key")
  })

  it("carries the same matching rules as check.html", () => {
    const page = readFileSync(new URL("../public/check.html", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    for (const name of ["normalise", "nearPrints", "heldBy", "holds"]) {
      const grab = (src: string) => src.match(new RegExp(`const ${name} = [\\s\\S]*?\\n(?=const |async function |\\n)`))?.[0].trim()
      expect(grab(PACK_CHECKER), name).toBeTruthy()
      expect(grab(PACK_CHECKER), name).toBe(grab(page))
    }
  })
})
