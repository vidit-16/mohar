import { type Entity, ExpirationTime, jsonToPayload, type PublicArkivClient, type WalletArkivClient } from "@arkiv-network/sdk"
import { bytes32, i32, str, u64 } from "@arkiv-network/sdk/attr"
import { and, eq } from "@arkiv-network/sdk/query"
import type { Address, Hex } from "viem"
import { type BankCommitPayload, type BankRevealPayload, type BankSecrets, type BankSpec, checkPick, judgeBank, pickFromBank } from "./bank"
import { commitHash, randomSalt, rootHash } from "./hash"
import { blockTimeMs, createBurned, DAY_MS, PROJECT, type Row, sameAddr } from "./mohar"
import { deadlineOf } from "./rules"

// DRAFT: the chain side of the sealed question bank (see bank.ts). Two record types, both written by the exam body:
//   bank_commit: one per section, sealed before the pick block
//   bank_reveal: one per section, the picked questions, written after the pick block

const expiry = (opensAtMs: number) => ExpirationTime.atDate(new Date(opensAtMs + 30 * DAY_MS), { atLeast: ExpirationTime.fromDays(14) })

export async function sealBank(wallet: WalletArkivClient, reader: PublicArkivClient, spec: BankSpec) {
  const head = await reader.getBlockNumber()
  if (spec.pickBlock <= head + 5n) throw new Error("The pick block must be in the future, with room for the seal to land first")
  const names = new Set(spec.sections.map((s) => s.name))
  if (names.size !== spec.sections.length) throw new Error("Section names must be different")
  const secrets: BankSecrets = { examId: spec.examId, pickBlock: String(spec.pickBlock), sections: [] }
  const creates = spec.sections.map((s) => {
    if (!Number.isInteger(s.pick) || s.pick < 1 || s.pick > s.questions.length) throw new Error(`Section ${s.name}: cannot pick ${s.pick} of ${s.questions.length}`)
    const salts = s.questions.map(() => randomSalt())
    secrets.sections.push({ name: s.name, pick: s.pick, salts, questions: s.questions })
    const commits = s.questions.map((q, i) => commitHash(salts[i], q))
    return {
      payload: jsonToPayload({ v: 1, title: spec.title, commits } satisfies BankCommitPayload),
      contentType: "application/json" as const,
      attributes: {
        project: str(PROJECT),
        type: str("bank_commit"),
        exam_id: str(spec.examId),
        section: str(s.name),
        n_q: i32(s.questions.length),
        pick: i32(s.pick),
        pick_block: u64(spec.pickBlock),
        opens_at_ms: u64(spec.opensAtMs),
        root: bytes32(rootHash(commits)),
      },
      expires: expiry(spec.opensAtMs),
      flags: { readonly: true, permissionlessExtension: true },
    }
  })
  return { ...(await createBurned(wallet, creates, (i) => spec.sections[i].name)), secrets }
}

export async function revealBank(wallet: WalletArkivClient, reader: PublicArkivClient, secrets: BankSecrets, opensAtMs: number) {
  const pickBlock = BigInt(secrets.pickBlock)
  if ((await reader.getBlockNumber()) <= pickBlock) throw new Error("The pick block has not been produced yet")
  const block = await reader.getBlock({ blockNumber: pickBlock })
  const picks = pickFromBank(secrets, block.hash!)
  const creates = picks.map((p) => ({
    payload: jsonToPayload({ v: 1, picked: p.picked } satisfies BankRevealPayload),
    contentType: "application/json" as const,
    attributes: { project: str(PROJECT), type: str("bank_reveal"), exam_id: str(secrets.examId), section: str(p.name) },
    expires: expiry(opensAtMs),
    flags: { readonly: true, permissionlessExtension: true },
  }))
  return { ...(await createBurned(wallet, creates, (i) => picks[i].name)), blockHash: block.hash!, picks }
}

const FIELDS = { key: true, creator: true, owner: true, createdAt: true, expiresAt: true, creationFlags: true, attributes: true, payload: true } as const

async function rows(reader: PublicArkivClient, examId: string, by: { type: string } | { creator: Address }): Promise<Row[]> {
  const where = [eq("project", str(PROJECT)), eq("exam_id", str(examId)), ...("type" in by ? [eq("type", str(by.type))] : [])]
  let q = reader.select(FIELDS).where(and(where)).limit(200)
  if ("creator" in by) q = q.createdBy(by.creator)
  const res = await q.fetch()
  return res.entities.map((raw) => {
    const e = raw as unknown as Entity
    const attrs: Row["attrs"] = {}
    for (const [k, v] of Object.entries(e.attributes ?? {})) attrs[k] = v.value as Row["attrs"][string]
    let json: unknown = null
    try {
      json = e.toJson()
    } catch {
      json = null
    }
    return { key: e.key!, creator: e.creator!, owner: e.owner!, createdAt: e.createdAt!, expiresAt: e.expiresAt!, readonly: !!e.creationFlags?.readonly, extendable: !!e.creationFlags?.permissionlessExtension, attrs, json }
  })
}

/** Everything anyone needs to check a pick: reads the public records and the pick block's hash, then runs checkPick. */
export async function verifyBank(reader: PublicArkivClient, examId: string, issuer: Address) {
  // the exam body's records are read by who wrote them, so no flood of reports can crowd them out
  const own = (await rows(reader, examId, { creator: issuer })).filter((r) => sameAddr(r.creator, issuer))
  const commits = own.filter((r) => r.attrs.type === "bank_commit")
  const reveals = own.filter((r) => r.attrs.type === "bank_reveal")
  const first = String(commits[0]?.attrs.pick_block)
  const named = /^\d+$/.test(first) ? BigInt(first) : undefined
  if (named === undefined || (await reader.getBlockNumber()) <= named) return { state: "waiting" as const, pickBlock: named, commits }
  const block = await reader.getBlock({ blockNumber: named })
  const checked = checkPick(examId, commits, reveals, block.hash as Hex)
  // reports are judged against the picked paper: before the exam starts, or before the paper was opened if that came first
  const witnesses = reveals.length ? await rows(reader, examId, { type: "witness" }) : []
  const times = new Map<bigint, number>()
  for (const b of new Set([...reveals, ...witnesses].map((r) => r.createdAt))) times.set(b, await blockTimeMs(reader, b))
  const opensAtMs = Number(commits[0].attrs.opens_at_ms)
  const openedMs = reveals.length ? Math.min(...reveals.map((r) => times.get(r.createdAt)!)) : undefined
  const reports = judgeBank(checked.paper, witnesses, (b) => times.get(b)!, deadlineOf(opensAtMs, openedMs), named)
  return { state: "picked" as const, pickBlock: named, blockHash: block.hash as Hex, commits, reveals, opensAtMs, reportCount: witnesses.length, reports, ...checked }
}
