#!/usr/bin/env node
// DRAFT. Checks a paper picked from a sealed question bank, straight from the public Arkiv RPC.
// Zero dependencies, like verify.mjs: copy both files anywhere with Node 18+ and run
//
//   node bank.mjs <exam-id> [issuer-address]
//
// It answers three questions: was the bank sealed before the pick block, are the revealed questions exactly the
// ones that block's hash picks, and does each revealed question match its seal.

import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { normalise, sha } from "./verify.mjs"

const RPC = process.env.ARKIV_RPC || "https://rpc.tiramisu.db-chain.testnet.arkiv.network"
const DEFAULT_ISSUER = "0x6A473f5cE4AfB5acC58a56C4988b1fCb7A5E36A6"

export const pickSeed = (blockHash, examId, section) => sha(`${blockHash.toLowerCase()}|${examId}|${section}`)

// k of n positions, every subset equally likely: a partial Fisher-Yates shuffle fed by SHA-256 in counter mode.
// A draw that would favour low numbers is thrown away and drawn again.
export function pickIndices(seed, n, k) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || n < 0 || k < 0 || k > n) throw new Error(`cannot pick ${k} of ${n}`)
  const pool = Array.from({ length: n }, (_, i) => i)
  let counter = 0
  const below = (limit) => {
    const span = BigInt(limit)
    const ceiling = (1n << 64n) - ((1n << 64n) % span)
    for (;;) {
      const draw = BigInt("0x" + sha(`${seed}|${counter++}`).slice(2, 18))
      if (draw < ceiling) return Number(draw % span)
    }
  }
  for (let i = 0; i < k; i++) {
    const j = i + below(n - i)
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }
  return pool.slice(0, k).sort((a, b) => a - b)
}

// commits, reveals: [{ section, block, pick, pickBlock, payload }] from the exam body's own records
export function check(examId, commits, reveals, blockHash) {
  const blocks = new Set(commits.map((c) => String(c.pickBlock)))
  const pickBlock = blocks.size === 1 && /^(0x[0-9a-f]+|[0-9]+)$/i.test([...blocks][0]) ? BigInt([...blocks][0]) : undefined
  const sections = []
  for (const c of [...commits].sort((a, b) => String(a.section).localeCompare(String(b.section)))) {
    const sealedCommits = c.payload?.commits ?? []
    // the first reveal stands
    const r = reveals.filter((x) => x.section === c.section).sort((a, b) => Number(BigInt(a.block) - BigInt(b.block)))[0]
    const picked = Array.isArray(r?.payload?.picked) ? r.payload.picked : []
    const valid = Number.isInteger(c.pick) && c.pick >= 0 && c.pick <= sealedCommits.length
    const expected = valid ? pickIndices(pickSeed(blockHash, examId, c.section), sealedCommits.length, c.pick) : []
    const revealed = picked.map((p) => p.index)
    const ordered = pickBlock !== undefined && BigInt(c.block) < pickBlock && !!r && BigInt(r.block) > pickBlock
    const rightOnes = valid && revealed.length === expected.length && revealed.every((x, i) => x === expected[i])
    const sealed = picked.length > 0 && picked.every((p) => typeof p.question === "string" && sealedCommits[p.index] === sha(`${p.salt}|${normalise(p.question)}`))
    sections.push({ name: c.section, bankSize: sealedCommits.length, pick: c.pick, expected, revealed, ordered, rightOnes, sealed, ok: ordered && rightOnes && sealed })
  }
  return { ok: sections.length > 0 && sections.every((s) => s.ok), pickBlock, sections }
}

async function rpc(method, params) {
  for (let i = 0; ; i++) {
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
    const body = await res.json().catch(() => ({}))
    if (res.ok && !body.error) return body.result
    if (res.status !== 429 || i >= 5) throw new Error(`${method}: ${res.status} ${JSON.stringify(body.error ?? body).slice(0, 200)}`)
    await new Promise((r) => setTimeout(r, 5000))
  }
}

async function main() {
  const [examId, issuer = DEFAULT_ISSUER] = process.argv.slice(2)
  if (!examId) {
    console.error("usage: node bank.mjs <exam-id> [issuer-address]")
    process.exit(2)
  }
  const select = { key: true, creator: true, createdAt: true, attributes: true, payload: true }
  const r = await rpc("arkiv_query", [`project = str('mohar-v1') AND exam_id = str('${examId.replace(/'/g, "")}')`, { select, limit: "0xc8" }])
  const attr = (e, name) => e.attributes?.find((a) => a.name === name)?.value
  const rows = (type) =>
    r.data
      .filter((e) => attr(e, "type") === type && e.creator.toLowerCase() === issuer.toLowerCase())
      .map((e) => {
        let payload = null
        try {
          payload = JSON.parse(Buffer.from(e.payload.slice(2), "hex").toString("utf8"))
        } catch {}
        return { section: attr(e, "section"), block: BigInt(e.createdAt), pick: Number(attr(e, "pick") ?? NaN), pickBlock: attr(e, "pick_block"), payload }
      })
  const commits = rows("bank_commit")
  if (!commits.length) {
    console.log(`No sealed bank for ${examId} from ${issuer}.`)
    process.exit(1)
  }
  if (!/^(0x[0-9a-f]+|[0-9]+)$/i.test(String(commits[0].pickBlock))) {
    console.log("FAIL: the seal does not name a pick block.")
    process.exit(1)
  }
  const named = BigInt(commits[0].pickBlock)
  const head = BigInt(await rpc("eth_blockNumber", []))
  console.log(`${examId}: ${commits.length} section(s) sealed by ${issuer}; pick block ${named}; chain is at ${head}`)
  if (head <= named) {
    console.log("The pick block has not been produced yet, so nobody, the exam body included, knows the paper.")
    return
  }
  const block = await rpc("eth_getBlockByNumber", ["0x" + named.toString(16), false])
  console.log(`pick block hash ${block.hash}`)
  const result = check(examId, commits, rows("bank_reveal"), block.hash)
  for (const s of result.sections)
    console.log(
      `  ${s.name}: ${s.pick} of ${s.bankSize}; the hash picks ${s.expected.map((i) => i + 1).join(", ")}; revealed ${s.revealed.map((i) => i + 1).join(", ") || "nothing"}\n` +
        `    sealed before the pick block and revealed after it: ${s.ordered ? "yes" : "NO"}; the right questions: ${s.rightOnes ? "yes" : "NO"}; each matches its seal: ${s.sealed ? "yes" : "NO"}`,
    )
  console.log(result.ok ? "PASS: the paper is exactly what the block hash picked from the sealed bank." : "FAIL: this paper is not what the block hash picks from the sealed bank.")
  process.exit(result.ok ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.message)
    process.exit(2)
  })
}
