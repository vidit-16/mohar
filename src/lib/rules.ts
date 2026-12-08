import type { Address, Hex } from "viem"
import { commitHash, nearPrints, questionHash, shortHash, splitQuestions, unpackNear } from "./hash"

export type CommitPayload = { v: 1; title: string; commits: Hex[] }
export type RevealPayload = { v: 1; salts: Hex[]; questions: string[] }
// near: short fingerprints of each question with one word left out (see nearPrints), packed into one string
export type WitnessPayload = { v: 1; hashes: Hex[]; near?: string }
export type OpenExamPayload = { v: 1; title: string; notice?: string }

// main: printed for the exam. backup: sealed alongside it, used only if the main paper is reported before the bell.
// The role stays in the private salts file; the chain only learns which sets were withdrawn, at the reveal.
export type SetRole = "main" | "backup"
export type PaperSet = { code: string; questions: string[]; role?: SetRole }
export type ExamSpec = { examId: string; title: string; shift: number; opensAtMs: number; sets: PaperSet[] }
export type SealSecrets = { examId: string; sets: { code: string; salts: Hex[]; questions: string[]; role?: SetRole }[] }

export type Row = {
  key: Hex
  creator: Address
  owner: Address
  createdAt: bigint
  expiresAt: bigint
  readonly: boolean
  extendable: boolean
  attrs: Record<string, string | number | bigint | boolean>
  json: unknown
}

export type Exam = {
  kind: "sealed" | "open"
  examId: string
  title: string
  shift?: number
  opensAtMs: number
  creator: Address
  notice?: string
  sets: Row[]
  forged: Row[]
  conflicts: Row[]
}

export const sameAddr = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase()

export function groupExams(commits: Row[], issuer: Address): Exam[] {
  const byId = new Map<string, Exam>()
  for (const r of commits) {
    const id = String(r.attrs.exam_id)
    let exam = byId.get(id)
    if (!exam) {
      exam = {
        kind: "sealed",
        examId: id,
        title: (r.json as CommitPayload)?.title ?? id,
        shift: Number(r.attrs.shift),
        opensAtMs: Number(r.attrs.opens_at_ms),
        creator: issuer,
        sets: [],
        forged: [],
        conflicts: [],
      }
      byId.set(id, exam)
    }
    ;(sameAddr(r.creator, issuer) ? exam.sets : exam.forged).push(r)
  }
  const bySet = (a: Row, b: Row) => String(a.attrs.set_code).localeCompare(String(b.attrs.set_code))
  return [...byId.values()].filter((x) => x.sets.length > 0).map((x) => ({ ...x, sets: x.sets.sort(bySet) }))
}

// The first registration of an open exam ID wins; later ones with the same ID are shown as conflicts.
export function openExamFrom(entries: Row[]): Exam | null {
  if (entries.length === 0) return null
  const [first, ...rest] = [...entries].sort((a, b) => Number(a.createdAt - b.createdAt))
  const p = first.json as OpenExamPayload | null
  return {
    kind: "open",
    examId: String(first.attrs.exam_id),
    title: p?.title ?? String(first.attrs.exam_id),
    opensAtMs: Number(first.attrs.opens_at_ms),
    creator: first.creator,
    notice: p?.notice,
    sets: [first],
    forged: [],
    conflicts: rest,
  }
}

// withdrawn: the exam body revealed this set as one it did not use (a backup, or a main paper pulled after a report)
export type PaperQuestion = { set: string; index: number; text: string; hash: Hex; sealed: boolean; withdrawn?: true }

export function openReveals(commits: Row[], reveals: Row[]): PaperQuestion[] {
  const out: PaperQuestion[] = []
  for (const r of reveals) {
    const p = r.json as RevealPayload
    const commit = commits.find((c) => c.attrs.set_code === r.attrs.set_code)
    const sealed = (commit?.json as CommitPayload | undefined)?.commits ?? []
    const withdrawn = r.attrs.paper === "withdrawn"
    p.questions.forEach((text, i) => {
      out.push({
        set: String(r.attrs.set_code),
        index: i + 1,
        text,
        hash: questionHash(text),
        sealed: sealed[i] === commitHash(p.salts[i], text),
        ...(withdrawn ? { withdrawn: true as const } : {}),
      })
    })
  }
  return out.sort((a, b) => a.set.localeCompare(b.set) || a.index - b.index)
}

export function pastedPaper(text: string): PaperQuestion[] {
  return splitQuestions(text).map((q, i) => ({ set: "", index: i + 1, text: q, hash: questionHash(q), sealed: true }))
}

export type Verdict = {
  witness: Row
  witnessedAtMs: number
  deadlineMs: number
  before: boolean
  /** every official question the witness held, word for word or one word off */
  matches: PaperQuestion[]
  /** the ones in matches that were one word off */
  near: PaperQuestion[]
}

// What one report holds, in the three forms a question can be matched by.
export type Held = { hashes: Set<Hex>; short: Set<string>; near: Set<string> }

export function heldBy(witness: Row): Held {
  const p = witness.json as WitnessPayload | null
  const hashes = new Set((Array.isArray(p?.hashes) ? p.hashes : []).filter((h): h is Hex => typeof h === "string"))
  return { hashes, short: new Set([...hashes].map(shortHash)), near: unpackNear(p?.near) }
}

/**
 * How a report holds one official question: word for word, one word off, or not at all.
 * One word off covers a changed word (both copies share the fingerprint that skips it), a word missing from the
 * report (its full hash is one of the question's fingerprints) and a word added to it (the other way round).
 */
export function holds(held: Held, text: string, hash: Hex = questionHash(text)): "exact" | "near" | "none" {
  if (held.hashes.has(hash)) return "exact"
  if (held.near.has(shortHash(hash))) return "near"
  for (const f of nearPrints(text)) if (held.near.has(f) || held.short.has(f)) return "near"
  return "none"
}

/**
 * The deadline is the earlier of the announced start and the moment the paper was actually made
 * public. An issuer who announces a later start can't make late witnesses look early.
 */
export function deadlineOf(opensAtMs: number, publishedAtMs?: number) {
  return publishedAtMs === undefined ? opensAtMs : Math.min(opensAtMs, publishedAtMs)
}

export function judge(witness: Row, witnessedAtMs: number, deadlineMs: number, paper: PaperQuestion[]): Verdict {
  const held = heldBy(witness)
  const matches: PaperQuestion[] = []
  const near: PaperQuestion[] = []
  for (const q of paper) {
    if (!q.sealed) continue
    const how = holds(held, q.text, q.hash)
    if (how === "none") continue
    matches.push(q)
    if (how === "near") near.push(q)
  }
  return {
    witness,
    witnessedAtMs,
    deadlineMs,
    before: witnessedAtMs < deadlineMs,
    matches,
    near,
  }
}

// What a report that matched before the exam means for the exam itself: "leak" if any matched question was on a
// paper candidates sat, "caught" if every match was on a paper the exam body had already withdrawn.
export const matchKind = (v: Verdict): "none" | "leak" | "caught" =>
  !v.before || v.matches.length === 0 ? "none" : v.matches.some((m) => !m.withdrawn) ? "leak" : "caught"

export function newOpenExamId(title: string) {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
  const tail = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, "0")).join("")
  return `open-${slug || "exam"}-${tail}`
}

// The public RPC refuses request bodies of 256 KB or more, and transaction data travels as hex (2 characters
// per byte), so one transaction can carry roughly 128 KB. Sets are packed in order into as few transactions as
// fit under a budget that leaves room for attributes and signatures. One transaction for a normal paper;
// a NEET-sized paper in many languages needs a few.
export const BATCH_BUDGET_BYTES = 100 * 1024

export function packBatches<T>(items: T[], size: (item: T) => number, budget = BATCH_BUDGET_BYTES, name: (item: T, i: number) => string = (_, i) => `#${i + 1}`): T[][] {
  const batches: T[][] = []
  let current: T[] = []
  let used = 0
  items.forEach((item, i) => {
    const n = size(item)
    if (n > budget) throw new Error(`Set ${name(item, i)} is ${Math.ceil(n / 1024)} KB, more than fits in one transaction (${budget / 1024} KB). Split it into two set codes.`)
    if (used + n > budget && current.length) {
      batches.push(current)
      current = []
      used = 0
    }
    current.push(item)
    used += n
  })
  if (current.length) batches.push(current)
  return batches
}
