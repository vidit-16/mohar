// DRAFT. Seal a question bank, then open the paper a future block picks from it.
//   npm run bank -- seal bank.csv --exam-id ID --title "Title" --opens +30m --pick GK=4,Maths=2 [--in-blocks 60 | --pick-block N]
//   npm run bank -- reveal ID
//   npm run bank -- check ID
// CSV: header "set,question", where set is the section name, one row per bank question.
// seal writes the salts to secrets/<exam-id>.json. Keep that file offline; without it the paper can never be opened.
import "dotenv/config"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createWalletClient } from "@arkiv-network/sdk"
import { tiramisu } from "@arkiv-network/sdk/chains"
import { type Hex, http } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { revealBank, sealBank, verifyBank } from "../src/lib/bankChain"
import { parsePaperCsv } from "../src/lib/csv"
import { publicClient } from "../src/lib/mohar"

const [cmd, ...args] = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const key = process.env.ISSUER_KEY as Hex
if (!key) throw new Error("ISSUER_KEY missing from .env")
const issuer = createWalletClient({ chain: tiramisu, transport: http(), account: privateKeyToAccount(key) })
const reader = publicClient()

if (cmd === "seal") {
  const file = args[0]
  const examId = flag("exam-id")
  const title = flag("title")
  const opensRaw = flag("opens")
  const pickRaw = flag("pick")
  if (!file || !examId || !title || !opensRaw || !pickRaw) throw new Error('usage: npm run bank -- seal bank.csv --exam-id ID --title "Title" --opens +30m --pick GK=4,Maths=2 [--in-blocks 60]')
  if (!/^[A-Za-z0-9._-]{3,100}$/.test(examId)) throw new Error("--exam-id: letters, digits, . _ - only")
  if (existsSync(`secrets/${examId}.json`)) throw new Error(`secrets/${examId}.json already exists; this exam was sealed before`)
  const opensAtMs = opensRaw.startsWith("+") ? Date.now() + Number(opensRaw.slice(1, -1)) * (opensRaw.endsWith("h") ? 3_600_000 : 60_000) : Date.parse(opensRaw)
  if (!Number.isFinite(opensAtMs) || opensAtMs <= Date.now()) throw new Error("--opens must be a future time, e.g. 2026-11-02T09:30+05:30 or +30m")
  const picks = new Map(pickRaw.split(",").map((p) => p.split("=") as [string, string]))
  const sections = parsePaperCsv(readFileSync(file, "utf8")).map((s) => {
    const pick = Number(picks.get(s.code))
    if (!Number.isInteger(pick)) throw new Error(`--pick has no number for section ${s.code}`)
    return { name: s.code, pick, questions: s.questions }
  })
  const head = await reader.getBlockNumber()
  const pickBlock = flag("pick-block") ? BigInt(flag("pick-block")!) : head + BigInt(flag("in-blocks") ?? 60)
  console.log(`sealing bank ${examId}: ${sections.map((s) => `${s.name} (${s.pick} of ${s.questions.length})`).join(", ")}; pick block ${pickBlock} (chain is at ${head}); issuer ${issuer.account.address}`)
  const sealed = await sealBank(issuer, reader, { examId, title, opensAtMs, pickBlock, sections })
  mkdirSync("secrets", { recursive: true })
  writeFileSync(`secrets/${examId}.json`, JSON.stringify({ ...sealed.secrets, opensAtMs }, null, 2))
  console.log(`sealed in tx ${sealed.txHash}\nsalts saved to secrets/${examId}.json (keep offline)`)
} else if (cmd === "reveal") {
  const examId = args[0]
  if (!examId || !existsSync(`secrets/${examId}.json`)) throw new Error("usage: npm run bank -- reveal ID   (needs secrets/ID.json)")
  const secrets = JSON.parse(readFileSync(`secrets/${examId}.json`, "utf8"))
  const out = await revealBank(issuer, reader, secrets, secrets.opensAtMs)
  console.log(`pick block ${secrets.pickBlock} hash ${out.blockHash}`)
  for (const p of out.picks) console.log(`  ${p.name}: bank questions ${p.picked.map((x) => x.index + 1).join(", ")}`)
  console.log(`opened in tx ${out.txHash}`)
} else if (cmd === "check") {
  const v = await verifyBank(reader, args[0], issuer.account.address)
  if (v.state === "waiting") console.log(v.commits.length ? `waiting for pick block ${v.pickBlock}` : "no sealed bank")
  else {
    for (const s of v.sections) console.log(`  ${s.name}: hash picks ${s.expected.map((i) => i + 1).join(", ")}; revealed ${s.revealed.map((i) => i + 1).join(", ") || "nothing"}; ordered ${s.ordered}, right ones ${s.rightOnes}, sealed ${s.sealed}`)
    console.log(v.ok ? "PASS" : "FAIL")
  }
} else throw new Error("usage: npm run bank -- seal|reveal|check ...")
