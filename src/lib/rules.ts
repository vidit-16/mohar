import type { Address, Hex } from "viem"
import { commitHash, custodyCommit, keyCommit, nearPrints, questionHash, shortHash, splitQuestions, unpackNear } from "./hash"

// keys: one seal per answer, in question order, when the exam body sealed its answer key with the paper
export type CommitPayload = { v: 1; title: string; commits: Hex[]; keys?: Hex[] }
export type KeyRevealPayload = { v: 1; salts: Hex[]; answers: string[] }
export type RevealPayload = { v: 1; salts: Hex[]; questions: string[] }
// near: short fingerprints of each question with one word left out (see nearPrints), packed into one string
export type WitnessPayload = { v: 1; hashes: Hex[]; near?: string }
export type OpenExamPayload = { v: 1; title: string; notice?: string }

// main: printed for the exam. backup: sealed alongside it, used only if the main paper is reported before the bell.
// The role stays in the private salts file; the chain only learns which sets were withdrawn, at the reveal.
export type SetRole = "main" | "backup"
// of + label: this set is another set's paper in a different version (a language, or a region's copy with a few
// marker questions changed). Like the role, both stay in the private salts file until the reveal.
// answers: the answer key, one per question, sealed alongside the paper.
export type PaperSet = { code: string; questions: string[]; role?: SetRole; of?: string; label?: string; answers?: string[] }
export type ExamSpec = { examId: string; title: string; shift: number; opensAtMs: number; sets: PaperSet[] }
// One handoff of the paper: a role or office (never a person's name), and the sets it received. It is sealed when
// it happens, so its time is the block's, and opened with the paper.
export type CustodyEntry = { step: number; salt: Hex; holder: string; sets: string[] }
export type CustodyPayload = { v: 1; commit: Hex }
export type CustodyRevealPayload = { v: 1; entries: CustodyEntry[] }

export type SealSecrets = {
  examId: string
  custody?: CustodyEntry[]
  sets: { code: string; salts: Hex[]; questions: string[]; role?: SetRole; of?: string; label?: string; answers?: string[]; keySalts?: Hex[] }[]
}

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
// of/label: the set is a version of set `of` (see PaperSet). keySealed: an answer was sealed for this question.
// answer: the answer the exam body later published, and whether it is the one it sealed.
export type PaperQuestion = {
  set: string
  index: number
  text: string
  hash: Hex
  sealed: boolean
  withdrawn?: true
  of?: string
  label?: string
  keySealed?: true
  answer?: { text: string; sealed: boolean }
}

/** The same question in every version of a paper shares this id, so it is counted once. */
export const questionId = (q: { set: string; index: number; of?: string }) => `${q.of ?? q.set}#${q.index}`
export const uniqueQuestions = <T extends { set: string; index: number; of?: string }>(qs: T[]) => new Set(qs.map(questionId)).size

// keyReveals: the published answer keys. If a set has several (a revised key), the latest is shown, and every answer
// in it is still checked against the one seal made before the exam.
export function openReveals(commits: Row[], reveals: Row[], keyReveals: Row[] = []): PaperQuestion[] {
  const out: PaperQuestion[] = []
  for (const r of reveals) {
    const p = r.json as RevealPayload
    const commit = commits.find((c) => c.attrs.set_code === r.attrs.set_code)
    const sealed = (commit?.json as CommitPayload | undefined)?.commits ?? []
    const keys = (commit?.json as CommitPayload | undefined)?.keys
    const withdrawn = r.attrs.paper === "withdrawn"
    const of = typeof r.attrs.version_of === "string" && r.attrs.version_of !== r.attrs.set_code ? r.attrs.version_of : undefined
    const label = typeof r.attrs.label === "string" && r.attrs.label ? r.attrs.label : undefined
    const keyRow = keyReveals.filter((k) => k.attrs.set_code === r.attrs.set_code).reduce<Row | undefined>((a, k) => (!a || k.createdAt > a.createdAt ? k : a), undefined)
    const key = keyRow?.json as KeyRevealPayload | null | undefined
    p.questions.forEach((text, i) => {
      out.push({
        set: String(r.attrs.set_code),
        index: i + 1,
        text,
        hash: questionHash(text),
        sealed: sealed[i] === commitHash(p.salts[i], text),
        ...(withdrawn ? { withdrawn: true as const } : {}),
        ...(of ? { of } : {}),
        ...(label ? { label } : {}),
        ...(Array.isArray(keys) && keys[i] ? { keySealed: true as const } : {}),
        ...(Array.isArray(keys) && typeof key?.answers?.[i] === "string" ? { answer: { text: key.answers[i], sealed: !!key.salts?.[i] && keys[i] === keyCommit(key.salts[i], key.answers[i]) } } : {}),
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

// Which version of a paper a report came from. Versions of one paper mostly share their questions; the ones that
// differ (a marker question with another number, or every question when the version is a translation) tell them
// apart. The source is the version holding the most of the differing questions the report matched, when one
// version clearly leads. It narrows where a copy came from; it never names a person.
export type Source = { base: string; set: string; label?: string; markers: number; held: number; ruledOut: string[] }

export function traceSource(paper: { set: string; index: number; hash: Hex; of?: string; label?: string }[], matched: (q: { set: string; index: number }) => boolean): Source[] {
  const groups = new Map<string, Map<string, typeof paper>>()
  for (const q of paper) {
    const base = q.of ?? q.set
    const g = groups.get(base) ?? new Map<string, typeof paper>()
    g.set(q.set, [...(g.get(q.set) ?? []), q])
    groups.set(base, g)
  }
  const out: Source[] = []
  for (const [base, versions] of groups) {
    if (versions.size < 2) continue
    const byIndex = new Map<number, Map<string, Hex>>()
    for (const [set, qs] of versions) for (const q of qs) byIndex.set(q.index, new Map([...(byIndex.get(q.index) ?? []), [set, q.hash]]))
    // a marker: a question that is not word for word the same in every version
    const markers = [...byIndex].filter(([, m]) => m.size < versions.size || new Set(m.values()).size > 1).map(([i]) => i)
    const score = [...versions.keys()].map((set) => ({ set, held: markers.filter((i) => byIndex.get(i)!.has(set) && matched({ set, index: i })).length }))
    const top = Math.max(...score.map((s) => s.held))
    const leaders = score.filter((s) => s.held === top)
    if (top === 0 || leaders.length !== 1) continue
    const set = leaders[0].set
    out.push({ base, set, label: versions.get(set)?.[0]?.label, markers: markers.length, held: top, ruledOut: score.filter((s) => s.set !== set && s.held < top).map((s) => s.set) })
  }
  return out
}

export const sourceOf = (v: Verdict, paper: PaperQuestion[]): Source[] =>
  traceSource(paper.filter((q) => q.sealed), (q) => v.matches.some((m) => m.set === q.set && m.index === q.index))

export type Handoff = { step: number; row: Row; holder?: string; sets?: string[]; sealed: boolean }

// Handoffs in order. Each was sealed when it happened; after the reveal, an entry counts only if the opened
// holder and sets hash to that seal. Two seals with the same step number: the earlier one stands.
export function openCustody(entries: Row[], reveals: Row[]): Handoff[] {
  const opened = new Map<number, CustodyEntry>()
  for (const r of [...reveals].sort((a, b) => Number(a.createdAt - b.createdAt))) {
    const list = (r.json as CustodyRevealPayload | null)?.entries
    if (Array.isArray(list)) for (const e of list) if (e && typeof e.step === "number" && !opened.has(e.step)) opened.set(e.step, e)
  }
  const byStep = new Map<number, Row>()
  for (const r of [...entries].sort((a, b) => Number(a.createdAt - b.createdAt))) {
    const step = Number(r.attrs.step)
    if (Number.isInteger(step) && !byStep.has(step)) byStep.set(step, r)
  }
  return [...byStep]
    .sort((a, b) => a[0] - b[0])
    .map(([step, row]) => {
      const e = opened.get(step)
      const ok = !!e && typeof e.holder === "string" && Array.isArray(e.sets) && e.sets.every((s) => typeof s === "string") && (row.json as CustodyPayload | null)?.commit === custodyCommit(e.salt, e.holder, e.sets)
      return ok ? { step, row, holder: e.holder, sets: e.sets, sealed: true } : { step, row, sealed: false }
    })
}

// Who could have been the source of a leak: a holder who had the paper before the first report that held it, and
// (when the report was traced to a version) who held that version. Everyone else is ruled out, with the reason.
export type Suspect = Handoff & { atMs: number; state: "possible" | "after" | "other-version" | "unverified" }

export function narrowCustody(handoffs: Handoff[], timeOf: (row: Row) => number | undefined, firstReportMs: number, sourceSets: string[]): Suspect[] {
  return handoffs.flatMap((h) => {
    const atMs = timeOf(h.row)
    if (atMs === undefined) return []
    const state = !h.sealed ? "unverified" : atMs >= firstReportMs ? "after" : sourceSets.length > 0 && !h.sets!.some((s) => sourceSets.includes(s)) ? "other-version" : "possible"
    return [{ ...h, atMs, state }]
  })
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
