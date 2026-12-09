import { bytesToHex, type Hex, sha256, stringToBytes } from "viem"

// Same output for "Q4) which article…", "4. Which Article…" and "प्रश्न ४। …". \p{M} keeps Devanagari matras intact.
export function normalise(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^\s*(q(uestion)?\s*|प्रश्न\s*|प्र\.?\s*)?(no\.?\s*)?\(?[0-9०-९]{1,3}[).:।-]?\s+/u, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()
}

export function splitQuestions(paper: string): string[] {
  return paper
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => normalise(line).length > 0)
}

export const questionHash = (text: string): Hex => sha256(stringToBytes(normalise(text)))

export const commitHash = (salt: Hex, text: string): Hex => sha256(stringToBytes(`${salt}|${normalise(text)}`))

// Answers are short ("B", "(b) Godavari", "42"), so nothing is stripped from the front: only case, width and
// punctuation are evened out.
export const normaliseAnswer = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()

/** The seal of one answer. "key" keeps it apart from a question seal made with the same salt. */
export const keyCommit = (salt: Hex, answer: string): Hex => sha256(stringToBytes(`${salt}|key|${normaliseAnswer(answer)}`))

/** The seal of one custody handoff: who took the paper, and which sets. */
export const custodyCommit = (salt: Hex, holder: string, sets: string[]): Hex => sha256(stringToBytes(`${salt}|custody|${holder.normalize("NFKC").trim()}|${[...sets].sort().join(",")}`))

export const rootHash = (commits: Hex[]): Hex => sha256(stringToBytes(commits.join("")))

export const randomSalt = (): Hex => bytesToHex(crypto.getRandomValues(new Uint8Array(32)))

// Near matches: a copy that was retyped, photographed or read by OCR is often one word off, and one wrong word
// changes the whole hash. So each question also gets one short fingerprint per word, taken with that word left out.
// Two copies that differ in a single word share the fingerprint that skips it; a copy with one word missing or
// added has its full fingerprint among the other copy's.
export const NEAR = {
  /** questions shorter than this get no fingerprints: one word is too much of a short question */
  minWords: 8,
  /** longer than this is not one question; without the limit a single huge line would cost its length squared to hash */
  maxWords: 400,
  /** bytes kept from each hash */
  bytes: 8,
  /** most fingerprint text one report carries, in characters (16 per fingerprint) */
  budget: 80_000,
} as const

const WIDTH = NEAR.bytes * 2
const short = (h: Hex) => h.slice(2, 2 + WIDTH)

/** The short form of a full question hash, for comparing against near fingerprints. */
export const shortHash = short

// A number is never the word left out: "in 1857" and "in 1957" are different questions, not a typo of each other.
const hasDigit = /\p{N}/u

const memo = new Map<string, string[]>()

/** One fingerprint per word of the question, each taken with that word left out. Empty for short questions. */
export function nearPrints(text: string): string[] {
  const norm = normalise(text)
  const hit = memo.get(norm)
  if (hit) return hit
  const words = norm.split(" ")
  const out = new Set<string>()
  if (words.length >= NEAR.minWords && words.length <= NEAR.maxWords) {
    words.forEach((w, i) => {
      if (hasDigit.test(w)) return
      out.add(short(sha256(stringToBytes([...words.slice(0, i), ...words.slice(i + 1)].join(" ")))))
    })
  }
  const prints = [...out]
  if (memo.size > 20_000) memo.clear()
  memo.set(norm, prints)
  return prints
}

/** Fingerprints for a whole report, packed as one string. Questions are taken in order until the budget is used. */
export function packNear(questions: string[], budget: number = NEAR.budget): string {
  let out = ""
  for (const q of questions) {
    const part = nearPrints(q).join("")
    if (out.length + part.length > budget) break
    out += part
  }
  return out
}

export function unpackNear(packed: unknown): Set<string> {
  const out = new Set<string>()
  if (typeof packed !== "string" || !/^[0-9a-f]*$/.test(packed)) return out
  for (let i = 0; i + WIDTH <= packed.length; i += WIDTH) out.add(packed.slice(i, i + WIDTH))
  return out
}
