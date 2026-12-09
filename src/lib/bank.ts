import { type Hex, hexToBigInt, sha256, stringToBytes } from "viem"
import { commitHash, questionHash } from "./hash"
import { judge, type PaperQuestion, type Row, type Verdict } from "./rules"

// DRAFT: paper picked at the last minute from a sealed question bank.
//
// The exam body seals a bank of questions, section by section, and names a future block. Nobody can know that
// block's hash in advance. Once the block exists, its hash picks which questions make up the paper: the same
// questions for everyone who runs the sum, and none the exam body could have chosen. Until that block there is no
// complete paper to leak, and after it nobody can swap a question.
//
// What anyone can check afterwards:
//   1. the bank was sealed before the pick block (so it could not be shaped around the hash),
//   2. the revealed questions are exactly the ones the hash picks,
//   3. each revealed question matches its seal.
//
// Honest limit: this is only as fair as the block hash is unpredictable. On a network with one block producer, that
// producer could try several blocks and keep the hash it likes. A real exam needs a hash from a network nobody
// involved controls.

export type BankSection = { name: string; pick: number; questions: string[] }
export type BankSpec = { examId: string; title: string; opensAtMs: number; pickBlock: bigint; sections: BankSection[] }
export type BankCommitPayload = { v: 1; title: string; commits: Hex[] }
export type BankRevealPayload = { v: 1; picked: { index: number; salt: Hex; question: string }[] }
export type BankSecrets = { examId: string; pickBlock: string; sections: { name: string; pick: number; salts: Hex[]; questions: string[] }[] }

/** The seed for one section: the block hash, tied to this exam and section so two exams never share a pick. */
export const pickSeed = (blockHash: Hex, examId: string, section: string): Hex => sha256(stringToBytes(`${blockHash.toLowerCase()}|${examId}|${section}`))

// k of n positions (0-based), every subset equally likely. A partial Fisher-Yates shuffle driven by SHA-256 in counter
// mode; a draw that would favour low numbers is thrown away and drawn again, so there is no modulo bias.
export function pickIndices(seed: Hex, n: number, k: number): number[] {
  if (!Number.isInteger(n) || !Number.isInteger(k) || n < 0 || k < 0 || k > n) throw new Error(`cannot pick ${k} of ${n}`)
  const pool = Array.from({ length: n }, (_, i) => i)
  let counter = 0
  const below = (limit: number) => {
    const span = BigInt(limit)
    const ceiling = (1n << 64n) - ((1n << 64n) % span)
    for (;;) {
      const draw = hexToBigInt(`0x${sha256(stringToBytes(`${seed}|${counter++}`)).slice(2, 18)}`)
      if (draw < ceiling) return Number(draw % span)
    }
  }
  for (let i = 0; i < k; i++) {
    const j = i + below(n - i)
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }
  return pool.slice(0, k).sort((a, b) => a - b)
}

/** What the exam body reveals once the pick block exists: the picked questions with their salts, in bank order. */
export function pickFromBank(secrets: BankSecrets, blockHash: Hex): { name: string; picked: BankRevealPayload["picked"] }[] {
  return secrets.sections.map((s) => ({
    name: s.name,
    picked: pickIndices(pickSeed(blockHash, secrets.examId, s.name), s.questions.length, s.pick).map((index) => ({ index, salt: s.salts[index], question: s.questions[index] })),
  }))
}

export type SectionCheck = {
  name: string
  bankSize: number
  pick: number
  /** the positions the block hash picks */
  expected: number[]
  /** the positions the exam body revealed */
  revealed: number[]
  /** sealed before the pick block, revealed after it */
  ordered: boolean
  /** the revealed positions are exactly the expected ones */
  rightOnes: boolean
  /** every revealed question matches its seal */
  sealed: boolean
  ok: boolean
}

// commits and reveals are the exam body's own rows for one exam; blockHash is the hash of the pick block the seal named.
export function checkPick(examId: string, commits: Row[], reveals: Row[], blockHash: Hex): { ok: boolean; pickBlock?: bigint; sections: SectionCheck[]; paper: PaperQuestion[] } {
  const sections: SectionCheck[] = []
  const paper: PaperQuestion[] = []
  const blocks = new Set(commits.map((c) => String(c.attrs.pick_block)))
  const pickBlock = blocks.size === 1 && /^\d+$/.test([...blocks][0]) ? BigInt([...blocks][0]) : undefined
  for (const c of [...commits].sort((a, b) => String(a.attrs.section).localeCompare(String(b.attrs.section)))) {
    const name = String(c.attrs.section)
    const sealedCommits = (c.json as BankCommitPayload | null)?.commits ?? []
    const pick = Number(c.attrs.pick)
    // the first reveal stands: a second one, written after seeing how the first was received, changes nothing
    const r = reveals.filter((x) => x.attrs.section === name).sort((a, b) => Number(a.createdAt - b.createdAt))[0]
    const picked = Array.isArray((r?.json as BankRevealPayload | null)?.picked) ? (r!.json as BankRevealPayload).picked : []
    const valid = Number.isInteger(pick) && pick >= 0 && pick <= sealedCommits.length
    const expected = valid ? pickIndices(pickSeed(blockHash, examId, name), sealedCommits.length, pick) : []
    const revealed = picked.map((p) => p.index)
    const ordered = pickBlock !== undefined && c.createdAt < pickBlock && !!r && r.createdAt > pickBlock
    const rightOnes = valid && revealed.length === expected.length && revealed.every((x, i) => x === expected[i])
    const each = picked.map((p) => typeof p.question === "string" && sealedCommits[p.index] === commitHash(p.salt, p.question))
    const sealed = picked.length > 0 && each.every(Boolean)
    sections.push({ name, bankSize: sealedCommits.length, pick, expected, revealed, ordered, rightOnes, sealed, ok: ordered && rightOnes && sealed })
    // a question counts as part of the paper only if the hash picked it and it matches its seal
    picked.forEach((p, i) => {
      if (typeof p.question === "string") paper.push({ set: name, index: p.index + 1, text: p.question, hash: questionHash(p.question), sealed: ordered && each[i] && expected.includes(p.index) })
    })
  }
  return { ok: sections.length > 0 && sections.every((s) => s.ok), pickBlock, sections, paper }
}

export type BankReport = Verdict & {
  /** sealed at or before the pick block: the questions were out before the paper existed, so the bank itself leaked */
  beforePick: boolean
}

// Reports judged against the picked paper. Only the ones that hold a picked question are returned, earliest first.
export function judgeBank(paper: PaperQuestion[], witnesses: Row[], timeOf: (block: bigint) => number, deadlineMs: number, pickBlock: bigint): BankReport[] {
  return [...witnesses]
    .sort((a, b) => Number(a.createdAt - b.createdAt))
    .map((w) => ({ ...judge(w, timeOf(w.createdAt), deadlineMs, paper), beforePick: w.createdAt <= pickBlock }))
    .filter((v) => v.matches.length > 0)
}
