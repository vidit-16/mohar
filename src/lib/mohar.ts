import {
  createPublicClient,
  type Entity,
  ExpirationTime,
  jsonToPayload,
  type PublicArkivClient,
  type WalletArkivClient,
} from "@arkiv-network/sdk"
import { bytes32, i32, str, u64 } from "@arkiv-network/sdk/attr"
import { tiramisu } from "@arkiv-network/sdk/chains"
import { and, eq, gte } from "@arkiv-network/sdk/query"
import { type Address, fallback, type Hex, hexToBytes, http, webSocket } from "viem"
import { commitHash, packNear, questionHash, randomSalt, rootHash, splitQuestions } from "./hash"
import { type CommitPayload, deadlineOf, type ExamSpec, groupExams, judge, matchKind, newOpenExamId, openReveals, type OpenExamPayload, packBatches, type RevealPayload, type Row, type SealSecrets, sameAddr, type WitnessPayload } from "./rules"

export * from "./rules"

export const PROJECT = "mohar-v1"
export const BURN: Address = "0x000000000000000000000000000000000000dEaD"
export const DAY_MS = 24 * 60 * 60 * 1000

export const ISSUERS: Record<string, string> = {
  "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6": "Demo State Public Service Commission",
}

const viteEnv = (import.meta as { env?: Record<string, string | undefined> }).env ?? {}
const nodeEnv = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const KEY = viteEnv.VITE_ARKIV_KEY || nodeEnv.ARKIV_KEY
export const RPC_URL = KEY ? `${tiramisu.rpcUrls.default.http[0]}/${KEY}` : undefined

// The deployed site reads through its own /api/rpc proxy (key stays server-side) and falls back to
// the public RPC if that's down, so the site never depends on our proxy to show the evidence.
// The GitHub Pages mirror is built with VITE_STATIC=1: no functions there, so it reads the RPC directly.
export const viaProxy = Boolean((import.meta as { env?: { PROD?: boolean } }).env?.PROD) && !viteEnv.VITE_STATIC && typeof window !== "undefined"

export function publicClient(rpc = RPC_URL): PublicArkivClient {
  // retryCount 0: on a keyless 429 viem would otherwise sit on a ~40 min Retry-After without telling anyone
  const direct = http(rpc, { retryCount: 0 })
  // calls made together (block times for a list of exams) go out as one batch; the proxy takes up to 20
  const proxy = http("/api/rpc", { retryCount: 0, batch: { batchSize: 20, wait: 8 } })
  return createPublicClient({ chain: tiramisu, transport: viaProxy ? fallback([proxy, direct], { retryCount: 0 }) : direct })
}

// A version string for one exam from the site's 2s-cached /api/status; it changes whenever a record is added.
export async function examVersion(examId: string): Promise<string | undefined> {
  const res = await fetch(`/api/status?exam=${encodeURIComponent(examId)}`)
  if (!res.ok) return undefined
  return ((await res.json()) as { version?: string }).version
}

export function liveClient(): PublicArkivClient {
  // watchEntityEvents only pushes over a websocket (and without fromBlock); over http it silently polls
  return createPublicClient({ chain: tiramisu, transport: webSocket() })
}

const graceExpiry = (opensAtMs: number, days: number) =>
  ExpirationTime.atDate(new Date(opensAtMs + days * DAY_MS), { atLeast: ExpirationTime.fromDays(14) })


type Create = Parameters<WalletArkivClient["executeBatch"]>[0]["creates"] extends (infer C)[] | undefined ? C : never

// Creates entities in as few transactions as fit (see packBatches), each one handing its entities to a dead
// address in the same tx: readonly still lets the owner delete, so ownership is burned straight away.
async function createBurned(wallet: WalletArkivClient, creates: Omit<Create, "salt">[], label: (i: number) => string) {
  const owner = wallet.account!.address
  const batches = packBatches(
    creates.map((c, i) => ({ c, i })),
    ({ c }) => c.payload?.length ?? 0,
    undefined,
    ({ i }) => label(i),
  )
  const txHashes: Hex[] = []
  for (const batch of batches) {
    const keys = await publicClient().predictEntityKeys({ owner, count: batch.length })
    const res = await wallet.executeBatch({
      creates: batch.map(({ c }, j) => ({ ...c, salt: keys[j].salt }) as Create),
      ownershipChanges: keys.map((k) => ({ entityKey: k.key, newOwner: BURN })),
    })
    txHashes.push(res.txHash)
  }
  return { txHash: txHashes[0], txHashes }
}

export async function sealExam(wallet: WalletArkivClient, spec: ExamSpec) {
  const secrets: SealSecrets = { examId: spec.examId, sets: [] }
  const creates = spec.sets.map((set) => {
    const salts = set.questions.map(() => randomSalt())
    secrets.sets.push({ code: set.code, salts, questions: set.questions, ...(set.role ? { role: set.role } : {}) })
    const commits = set.questions.map((q, j) => commitHash(salts[j], q))
    return {
      payload: jsonToPayload({ v: 1, title: spec.title, commits } satisfies CommitPayload),
      contentType: "application/json" as const,
      attributes: {
        project: str(PROJECT),
        type: str("paper_commit"),
        exam_id: str(spec.examId),
        shift: i32(spec.shift),
        set_code: str(set.code),
        opens_at_ms: u64(spec.opensAtMs),
        n_q: i32(set.questions.length),
        root: bytes32(rootHash(commits)),
      },
      expires: graceExpiry(spec.opensAtMs, 30),
      flags: { readonly: true, permissionlessExtension: true },
    }
  })
  return { ...(await createBurned(wallet, creates, (i) => spec.sets[i].code)), secrets }
}

// withdrawn: codes of sets that were not used at the exam. They are still revealed, so anyone can check a report
// against them, but a match on one means the leak was caught in time and not that candidates sat a leaked paper.
export async function revealExam(wallet: WalletArkivClient, secrets: SealSecrets, opensAtMs: number, withdrawn: string[] = []) {
  if (secrets.sets.length > 0 && secrets.sets.every((s) => withdrawn.includes(s.code))) throw new Error("At least one set must be the paper that was used")
  const creates = secrets.sets.map((set) => ({
    payload: jsonToPayload({ v: 1, salts: set.salts, questions: set.questions } satisfies RevealPayload),
    contentType: "application/json" as const,
    attributes: {
      project: str(PROJECT),
      type: str("reveal"),
      exam_id: str(secrets.examId),
      set_code: str(set.code),
      root: bytes32(rootHash(set.questions.map((q, j) => commitHash(set.salts[j], q)))),
      ...(withdrawn.includes(set.code) ? { paper: str("withdrawn") } : {}),
    },
    expires: graceExpiry(opensAtMs, 30),
    flags: { readonly: true, permissionlessExtension: true },
  }))
  // usually one transaction; a many-language paper goes out in back-to-back ones, and verdicts use the earliest
  return createBurned(wallet, creates, (i) => secrets.sets[i].code)
}

export async function createOpenExam(wallet: WalletArkivClient, input: { title: string; opensAtMs: number; notice?: string }) {
  const examId = newOpenExamId(input.title)
  const res = await wallet.createEntity({
    payload: jsonToPayload({ v: 1, title: input.title, notice: input.notice || undefined } satisfies OpenExamPayload),
    contentType: "application/json",
    attributes: {
      project: str(PROJECT),
      type: str("open_exam"),
      exam_id: str(examId),
      opens_at_ms: u64(input.opensAtMs),
    },
    expires: graceExpiry(input.opensAtMs, 60),
    flags: { readonly: true, permissionlessExtension: true },
  })
  return { ...res, examId }
}

export async function witnessPaper(wallet: WalletArkivClient, examId: string, paper: string) {
  const questions = splitQuestions(paper)
  const hashes = questions.map(questionHash)
  if (hashes.length === 0) throw new Error("Paste at least one question")
  // fingerprints that let a copy with one wrong word still match; left out when no question is long enough
  const near = packNear(questions)
  return wallet.createEntity({
    payload: jsonToPayload({ v: 1, hashes, ...(near ? { near } : {}) } satisfies WitnessPayload),
    contentType: "application/json",
    attributes: {
      project: str(PROJECT),
      type: str("witness"),
      exam_id: str(examId),
      n_q: i32(hashes.length),
    },
    expires: ExpirationTime.fromDays(14),
    flags: { readonly: true, permissionlessExtension: true },
  })
}

export async function keepAlive(wallet: WalletArkivClient, entityKey: Hex, currentExpiresAt: bigint, days = 14) {
  // extendEntity(fromDays(n)) means "n days from now", not "+n days", so build the target block ourselves
  const { blockDuration } = await publicClient().getBlockTiming()
  const target = currentExpiresAt + BigInt(Math.round((days * 86_400) / blockDuration))
  return wallet.extendEntity({ entityKey, expires: ExpirationTime.atBlock(target) })
}


const FIELDS = {
  key: true,
  creator: true,
  owner: true,
  createdAt: true,
  expiresAt: true,
  creationFlags: true,
  attributes: true,
  payload: true,
} as const

function toRow(e: Entity): Row {
  const attrs: Row["attrs"] = {}
  for (const [k, v] of Object.entries(e.attributes ?? {})) attrs[k] = v.value as Row["attrs"][string]
  let json: unknown = null
  try {
    json = e.toJson()
  } catch {
    json = null
  }
  return {
    key: e.key!,
    creator: e.creator!,
    owner: e.owner!,
    createdAt: e.createdAt!,
    expiresAt: e.expiresAt!,
    readonly: !!e.creationFlags?.readonly,
    extendable: !!e.creationFlags?.permissionlessExtension,
    attrs,
    json,
  }
}

const base = (type: string) => [eq("project", str(PROJECT)), eq("type", str(type))]

async function rows(client: PublicArkivClient, where: ReturnType<typeof and>, creator?: Address) {
  let q = client.select(FIELDS).where(where).limit(200)
  if (creator) q = q.createdBy(creator)
  const res = await q.fetch()
  return res.entities.map((e) => toRow(e as unknown as Entity))
}

export const commitsFor = (client: PublicArkivClient, examId: string) =>
  rows(client, and([...base("paper_commit"), eq("exam_id", str(examId))]))

export const examsFrom = (client: PublicArkivClient, issuer: Address, sinceMs: number) =>
  rows(client, and([...base("paper_commit"), gte("opens_at_ms", u64(sinceMs))]), issuer)

export const revealsFor = (client: PublicArkivClient, examId: string, issuer: Address) =>
  rows(client, and([...base("reveal"), eq("exam_id", str(examId))]), issuer)

export const openExamsSince = (client: PublicArkivClient, sinceMs: number) =>
  rows(client, and([...base("open_exam"), gte("opens_at_ms", u64(sinceMs))]))

export const openExamEntries = (client: PublicArkivClient, examId: string) =>
  rows(client, and([...base("open_exam"), eq("exam_id", str(examId))]))

// Seals, reveals, open-exam entries and witnesses all carry exam_id, so one query loads a whole exam page.
// Trust is still decided by $creator afterwards; the keyless read budget is only ~100 queries per IP.
export async function examRecords(client: PublicArkivClient, examId: string, cursor?: string) {
  let q = client.select(FIELDS).where(and([eq("project", str(PROJECT)), eq("exam_id", str(examId))])).limit(200)
  if (cursor) q = q.cursor(cursor)
  const res = await q.fetch()
  const all = res.entities.map((e) => toRow(e as unknown as Entity))
  const of = (type: string) => all.filter((r) => r.attrs.type === type)
  return {
    commits: of("paper_commit"),
    reveals: of("reveal"),
    entries: of("open_exam"),
    witnesses: of("witness"),
    next: res.hasNextPage() ? res.cursor : undefined,
  }
}

// The same records through the site's 2s-cached /api/records, which also carries every block time, so a page needs
// one fast request. Rows are rebuilt exactly as toRow builds them; if the endpoint is down the SDK reads Arkiv.
type RawEntity = {
  key: Hex
  creator: Address
  owner: Address
  createdAt: Hex
  expiresAt: Hex
  creationFlags?: { readonly?: boolean; permissionlessExtension?: boolean }
  attributes?: { name: string; type: string; value: string | number }[]
  payload?: Hex
}
export type Records = Awaited<ReturnType<typeof examRecords>>

export function rowFromRaw(e: RawEntity): Row {
  const attrs: Row["attrs"] = {}
  // 64-bit numbers arrive as hex text; the SDK hands them over as bigints, so do the same
  for (const a of e.attributes ?? []) attrs[a.name] = a.type === "u64" ? BigInt(a.value) : a.value
  let json: unknown = null
  try {
    json = e.payload && e.payload !== "0x" ? JSON.parse(new TextDecoder().decode(hexToBytes(e.payload))) : null
  } catch {
    json = null
  }
  return {
    key: e.key,
    creator: e.creator,
    owner: e.owner,
    createdAt: BigInt(e.createdAt),
    expiresAt: BigInt(e.expiresAt),
    readonly: !!e.creationFlags?.readonly,
    extendable: !!e.creationFlags?.permissionlessExtension,
    attrs,
    json,
  }
}

export function recordsFromRaw(raw: { data: RawEntity[]; cursor: string | null; times: Record<string, number> }): Records {
  for (const [b, ms] of Object.entries(raw.times)) blockTimes.set(BigInt(b), ms)
  const all = raw.data.map(rowFromRaw)
  const of = (type: string) => all.filter((r) => r.attrs.type === type)
  return { commits: of("paper_commit"), reveals: of("reveal"), entries: of("open_exam"), witnesses: of("witness"), next: raw.cursor ?? undefined }
}

// version: the exam's /api/status version when the caller knows it changed, so the CDN can't hand back an older copy
export async function fastRecords(client: PublicArkivClient, examId: string, version?: string): Promise<Records> {
  if (viaProxy) {
    try {
      const res = await fetch(`/api/records?exam=${encodeURIComponent(examId)}${version ? `&v=${encodeURIComponent(version)}` : ""}`)
      if (res.ok) {
        const text = await res.text()
        remember(examId, text)
        return recordsFromRaw(JSON.parse(text))
      }
    } catch {
      // fall through to a direct read
    }
  }
  return examRecords(client, examId)
}

// The last records this browser saw for an exam, so a page it has opened before draws at once and then refreshes.
// Records only ever get added, so the worst a stale copy can do is miss the newest ones for a moment.
const STORE = "mohar.rec:"
function remember(examId: string, text: string) {
  try {
    if (text.length < 400_000) localStorage.setItem(STORE + examId, text)
  } catch {
    // private mode or full: the page just loads from the network next time
  }
}
export function rememberedRecords(examId: string): Records | undefined {
  try {
    const text = localStorage.getItem(STORE + examId)
    return text ? recordsFromRaw(JSON.parse(text)) : undefined
  } catch {
    return undefined
  }
}

// Block times already looked up, for a page that wants to draw before asking again.
export const knownBlockTime = (block: bigint) => blockTimes.get(block)

// What happened at a sealed exam, for its row in the list: still waiting for the paper, clean, or how many witnesses
// held real questions before it started. One query for the exam's records plus cached block times.
// "caught": reports matched only a paper the exam body had withdrawn, so the exam itself was held on a clean one.
export type Outcome = { kind: "waiting" } | { kind: "clean" } | { kind: "leak"; n: number } | { kind: "caught"; n: number }
export async function examOutcome(client: PublicArkivClient, examId: string, issuer: Address): Promise<Outcome> {
  const r = await fastRecords(client, examId)
  const exam = groupExams(r.commits, issuer)[0]
  const reveals = r.reveals.filter((x) => sameAddr(x.creator, issuer))
  if (!exam || reveals.length === 0) return { kind: "waiting" }
  const paper = openReveals(exam.sets, reveals)
  const first = reveals.reduce((a, x) => (x.createdAt < a.createdAt ? x : a))
  const deadline = deadlineOf(exam.opensAtMs, await blockTimeMs(client, first.createdAt))
  const verdicts = await Promise.all(r.witnesses.map(async (w) => judge(w, await blockTimeMs(client, w.createdAt), deadline, paper)))
  const n = verdicts.filter((v) => matchKind(v) === "leak").length
  const caught = verdicts.filter((v) => matchKind(v) === "caught").length
  return n ? { kind: "leak", n } : caught ? { kind: "caught", n: caught } : { kind: "clean" }
}

// Every report for an exam, for the private check: a few pages at most, and only the witness rows are kept.
export async function allWitnesses(client: PublicArkivClient, examId: string, maxPages = 25) {
  const rows: Row[] = []
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const r = await examRecords(client, examId, cursor)
    rows.push(...r.witnesses)
    cursor = r.next
    if (!cursor) return { rows, capped: false }
  }
  return { rows, capped: true }
}

export async function witnessesFor(client: PublicArkivClient, examId: string, cursor?: string) {
  let q = client
    .select(FIELDS)
    .where(and([...base("witness"), eq("exam_id", str(examId))]))
    .limit(50)
  if (cursor) q = q.cursor(cursor)
  const res = await q.fetch()
  return {
    rows: res.entities.map((e) => toRow(e as unknown as Entity)),
    next: res.hasNextPage() ? res.cursor : undefined,
  }
}

// How many leaks have been witnessed on Mohar, and the block of the newest one, for the live strip on the home page.
// Counts real witness records only; stops after a few pages so a busy day never costs more than five queries.
export async function witnessStats(client: PublicArkivClient): Promise<{ count: number; capped: boolean; latest?: bigint }> {
  let count = 0
  let latest: bigint | undefined
  let cursor: string | undefined
  for (let page = 0; page < 5; page++) {
    let q = client.select(FIELDS).where(and(base("witness"))).limit(200)
    if (cursor) q = q.cursor(cursor)
    const res = await q.fetch()
    for (const e of res.entities) {
      count++
      const at = (e as unknown as Entity).createdAt
      if (at !== undefined && (latest === undefined || at > latest)) latest = at
    }
    cursor = res.hasNextPage() ? res.cursor : undefined
    if (!cursor) return { count, capped: false, latest }
  }
  return { count, capped: true, latest }
}

const blockTimes = new Map<bigint, number>()
export async function blockTimeMs(client: PublicArkivClient, block: bigint): Promise<number> {
  const hit = blockTimes.get(block)
  if (hit !== undefined) return hit
  const b = await client.getBlock({ blockNumber: block })
  const ms = Number(b.timestamp) * 1000
  blockTimes.set(block, ms)
  return ms
}

export const QUERIES = {
  commits: (examId: string) => and([...base("paper_commit"), eq("exam_id", str(examId))]).toString(),
  reveals: (examId: string) => and([...base("reveal"), eq("exam_id", str(examId))]).toString(),
  openExam: (examId: string) => and([...base("open_exam"), eq("exam_id", str(examId))]).toString(),
  everything: (examId: string) => and([eq("project", str(PROJECT)), eq("exam_id", str(examId))]).toString(),
  witnesses: (examId: string) => and([...base("witness"), eq("exam_id", str(examId))]).toString(),
}
