import { describe, expect, it } from "vitest"
import type { Hex } from "viem"
import { NEAR, nearPrints, normalise, packNear, questionHash, splitQuestions, unpackNear } from "../src/lib/hash"
import { heldBy, holds, judge, pastedPaper, type Row, type WitnessPayload } from "../src/lib/rules"
import { checkReports } from "../src/lib/warning"
// @ts-expect-error plain JS on purpose, it has to run with zero dependencies
import * as standalone from "../verify/verify.mjs"
import { readFileSync } from "node:fs"

const Q = "Which article of the Indian Constitution deals with the Finance Commission of India?"
const report = (paper: string, withNear = true): Row => {
  const qs = splitQuestions(paper)
  const near = withNear ? packNear(qs) : ""
  return { key: "0x01" as Hex, json: { v: 1, hashes: qs.map(questionHash), ...(near ? { near } : {}) } satisfies WitnessPayload } as Row
}
const how = (official: string, held: string, withNear = true) => holds(heldBy(report(held, withNear)), official)

describe("near fingerprints", () => {
  it("makes one per word, none for short questions", () => {
    expect(nearPrints(Q)).toHaveLength(new Set(normalise(Q).split(" ").map((_, i, w) => [...w.slice(0, i), ...w.slice(i + 1)].join(" "))).size)
    expect(nearPrints("What is the capital of France?")).toEqual([])
    expect(nearPrints("one two three four five six seven")).toEqual([])
    expect(nearPrints("one two three four five six seven eight")).toHaveLength(8)
    for (const f of nearPrints(Q)) expect(f).toMatch(/^[0-9a-f]{16}$/)
  })

  it("skips a line too long to be one question", () => {
    const words = Array.from({ length: 401 }, (_, i) => `w${"abcdefghij"[i % 10]}${"klmnopqrst"[Math.floor(i / 10) % 10]}x`.replace(/[0-9]/g, ""))
    expect(nearPrints(words.join(" "))).toEqual([])
    expect(standalone.nearPrints(words.join(" "))).toEqual([])
    expect(nearPrints(words.slice(0, 400).join(" ")).length).toBeGreaterThan(0)
  })

  it("never leaves a number out", () => {
    const withYear = "In 1857 who led the revolt against the company in Jhansi"
    expect(nearPrints(withYear)).toHaveLength(normalise(withYear).split(" ").length - 1)
    expect(how(withYear, withYear.replace("1857", "1957"))).toBe("none")
    expect(how("भारत में १८५७ की क्रांति का नेतृत्व झाँसी में किसने किया था", "भारत में १९५७ की क्रांति का नेतृत्व झाँसी में किसने किया था")).toBe("none")
  })

  it("packs and unpacks, and ignores anything that is not hex", () => {
    const packed = packNear([Q])
    expect(packed).toHaveLength(nearPrints(Q).length * NEAR.bytes * 2)
    expect([...unpackNear(packed)].sort()).toEqual([...nearPrints(Q)].sort())
    expect(unpackNear(undefined).size).toBe(0)
    expect(unpackNear(["a"]).size).toBe(0)
    expect(unpackNear("xyz").size).toBe(0)
    expect(unpackNear(packed.toUpperCase()).size).toBe(0)
  })

  it("stops at the budget on a whole question", () => {
    const qs = Array.from({ length: 50 }, (_, i) => `${Q} variant ${"x".repeat(i + 1)}`)
    const one = packNear([qs[0]]).length
    const packed = packNear(qs, one * 3 + 5)
    expect(packed).toHaveLength(one * 3)
  })
})

describe("holding a question", () => {
  it("word for word", () => expect(how(Q, `Q7) ${Q.toUpperCase()}`)).toBe("exact"))

  it("one word changed", () => {
    expect(how(Q, Q.replace("Finance", "Finanse"))).toBe("near")
    expect(how(Q, Q.replace("Which", "Wich"))).toBe("near")
    expect(how(Q, Q.replace("India?", "Indla"))).toBe("near")
  })

  it("one word missing from the report, even an old report without fingerprints", () => {
    expect(how(Q, Q.replace("Indian ", ""))).toBe("near")
    expect(how(Q, Q.replace("Indian ", ""), false)).toBe("near")
  })

  it("one word added to the report", () => expect(how(Q, Q.replace("Finance", "Central Finance"))).toBe("near"))

  it("one word split in two by a stray space or mark", () => expect(how(Q, Q.replace("Commission", "Commis-sion"))).toBe("none"))

  it("two words changed is not a match", () => {
    expect(how(Q, Q.replace("Finance", "Finanse").replace("Which", "Wich"))).toBe("none")
  })

  it("a changed word needs fingerprints on the report", () => expect(how(Q, Q.replace("Finance", "Finanse"), false)).toBe("none"))

  it("short questions only match word for word", () => {
    expect(how("What is the capital of France?", "What is the capital of Germany?")).toBe("none")
    expect(how("What is the capital of France?", "what is the capital of france")).toBe("exact")
  })

  it("works in Hindi and keeps matras apart only when they differ", () => {
    const hi = "भारतीय संविधान का कौन सा अनुच्छेद वित्त आयोग से संबंधित है"
    expect(how(hi, hi.replace("अनुच्छेद", "अनुछेद"))).toBe("near")
    expect(how(hi, hi)).toBe("exact")
  })
})

describe("judge", () => {
  const paper = pastedPaper([Q, "Who was the first Chief Election Commissioner of independent India after 1947?", "What is the capital of France?"].join("\n"))

  it("counts near matches and lists them apart", () => {
    const w = report([Q.replace("Finance", "Finanse"), "Who was the first Chief Election Commissioner of independent India after 1947?", "What is the capital of Germany?"].join("\n"))
    const v = judge(w, 1, 2, paper)
    expect(v.matches.map((m) => m.index)).toEqual([1, 2])
    expect(v.near.map((m) => m.index)).toEqual([1])
  })

  it("reads a broken payload as holding nothing", () => {
    const bad = { key: "0x02", json: { v: 1, hashes: "nope", near: 5 } } as unknown as Row
    expect(judge(bad, 1, 2, paper).matches).toEqual([])
    expect(judge({ key: "0x03", json: null } as unknown as Row, 1, 2, paper).matches).toEqual([])
  })
})

describe("early warning with near matches", () => {
  it("counts a one-word-off copy toward the alert", () => {
    const qs = Array.from({ length: 5 }, (_, i) => `Which article of the Indian Constitution deals with commission number ${"abcde"[i]} of India`)
    const secrets = { examId: "X", sets: [{ code: "A", salts: [], questions: qs }] }
    const w = report(qs.slice(0, 4).map((q) => q.replace("Constitution", "Constitutoin")).join("\n"))
    const set = checkReports(secrets, [w]).sets[0]
    expect(set.hits[0]).toMatchObject({ matched: 4, near: 4, level: "alert" })
  })
})

describe("the standalone checkers agree with the app", () => {
  const corpus = [Q, "In 1857 who led the revolt against the company in Jhansi", "भारतीय संविधान का कौन सा अनुच्छेद वित्त आयोग से संबंधित है", "the the the the the the the the the", "short one", "ＮＥＥＴ ２０２４ paper one two three four five six seven"]

  it("verify.mjs makes the same fingerprints", () => {
    for (const q of corpus) expect(standalone.nearPrints(q), q).toEqual(nearPrints(q))
  })

  it("verify.mjs reaches the same answer on the same report", () => {
    const cases: [string, string][] = [[Q, Q], [Q, Q.replace("Finance", "Finanse")], [Q, Q.replace("Indian ", "")], [Q, Q.replace("Finance", "Central Finance")], [Q, "something else entirely with more than eight words in it"]]
    for (const [official, held] of cases) {
      const w = report(held)
      const q = { hash: questionHash(official), prints: standalone.nearPrints(official) }
      expect(standalone.holds(standalone.heldBy(w.json), q), held).toBe(holds(heldBy(w), official))
    }
  })

  it("check.html carries the same rule", () => {
    const page = readFileSync(new URL("../public/check.html", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    const cli = readFileSync(new URL("../verify/verify.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n")
    const body = (src: string, name: string) => src.match(new RegExp(`const ${name} = \\(held, q\\) => \\{\\n([\\s\\S]*?)\\n\\}`))?.[1]
    expect(body(page, "holds")).toBeTruthy()
    expect(body(page, "holds")).toBe(body(cli, "holds"))
    const held = (src: string) => src.match(/const heldBy = \(payload\) => \{\n([\s\S]*?)\n\}/)?.[1]
    expect(held(page)).toBe(held(cli))
    expect(page).toContain("words.length < 8 || words.length > 400")
  })
})
