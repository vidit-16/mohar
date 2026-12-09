import type { Address, Hex } from "viem"
import { type Exam, matchKind, type PaperQuestion, type Row, sourceOf, type Suspect, uniqueQuestions, type Verdict, type Handoff } from "./rules"

// The evidence pack: one HTML file that holds every record of an exam, the verdicts, and a small checker that
// recomputes those verdicts from the records inside the file, with no network. It is meant to be attached to a
// complaint, an RTI reply or a court filing, and to still open years later if this site is gone.

export type PackInput = {
  exam: Exam
  issuer: Address
  issuerName: string
  reveals: Row[]
  witnesses: Row[]
  /** block number -> block time in ms */
  times: Map<bigint, number>
  verdicts: Map<Hex, Verdict>
  deadlineMs: number
  /** the official paper someone pasted, for an exam with no seal */
  pasted: PaperQuestion[]
  /** the revealed paper, with any published answers; and the answer-key records */
  paper?: PaperQuestion[]
  keys?: Row[]
  /** the custody log, and (when a report held the paper) who it rules in and out */
  custody?: Handoff[]
  suspects?: Suspect[]
  /** more witnesses exist than this page has loaded */
  partial: boolean
  madeAtMs: number
  site: string
  explorer: string
  rpc: string
}

type PackRow = { key: Hex; creator: Address; block: string; timeMs: number | null; attrs: Record<string, string | number | boolean>; json: unknown }
export type PackData = {
  v: 1
  examId: string
  kind: "sealed" | "open"
  title: string
  issuer: Address
  opensAtMs: number
  deadlineMs: number
  commits: PackRow[]
  forged: PackRow[]
  reveals: PackRow[]
  witnesses: PackRow[]
  keys: PackRow[]
  custody: PackRow[]
  pasted: string[]
  recorded: Record<string, { before: boolean; hits: string[]; near: string[] }>
}

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
const qid = (q: { set: string; index: number }) => (q.set ? `${q.set}-Q${q.index}` : `Q${q.index}`)
const utc = (ms: number | null | undefined) => (ms === null || ms === undefined ? "time not loaded" : `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`)
const ist = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? "" : new Date(ms).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" }) + " IST"

export function packData(p: PackInput): PackData {
  const row = (r: Row): PackRow => ({
    key: r.key,
    creator: r.creator,
    block: String(r.createdAt),
    timeMs: p.times.get(r.createdAt) ?? null,
    attrs: Object.fromEntries(Object.entries(r.attrs).map(([k, v]) => [k, typeof v === "bigint" ? String(v) : v])),
    json: r.json,
  })
  const recorded: PackData["recorded"] = {}
  for (const w of p.witnesses) {
    const v = p.verdicts.get(w.key)
    if (v) recorded[w.key] = { before: v.before, hits: v.matches.map(qid), near: v.near.map(qid) }
  }
  return {
    v: 1,
    examId: p.exam.examId,
    kind: p.exam.kind,
    title: p.exam.title,
    issuer: p.issuer,
    opensAtMs: p.exam.opensAtMs,
    deadlineMs: p.deadlineMs,
    commits: p.exam.sets.map(row),
    forged: p.exam.forged.map(row),
    reveals: p.reveals.map(row),
    witnesses: [...p.witnesses].sort((a, b) => Number(a.createdAt - b.createdAt)).map(row),
    keys: (p.keys ?? []).map(row),
    custody: (p.custody ?? []).map((h) => row(h.row)),
    pasted: p.pasted.map((q) => q.text),
    recorded,
  }
}

// Runs inside the downloaded file. It only reads the records embedded in the file, so it works offline; it carries
// its own copy of the matching rules, the same ones as verify.mjs and check.html (test/pack.test.ts keeps them equal).
export const PACK_CHECKER = `
const normalise = (t) =>
  t.normalize("NFKC").toLowerCase().replace(/^\\s*(q(uestion)?\\s*|प्रश्न\\s*|प्र\\.?\\s*)?(no\\.?\\s*)?\\(?[0-9०-९]{1,3}[).:।-]?\\s+/u, "").replace(/[^\\p{L}\\p{N}\\p{M}]+/gu, " ").trim()
const sha = async (s) => "0x" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("")
const nearPrints = async (t) => {
  const words = normalise(t).split(" ")
  if (words.length < 8 || words.length > 400) return []
  const out = new Set()
  for (const [i, w] of words.entries()) if (!/\\p{N}/u.test(w)) out.add((await sha([...words.slice(0, i), ...words.slice(i + 1)].join(" "))).slice(2, 18))
  return [...out]
}
const heldBy = (payload) => {
  const hashes = new Set((Array.isArray(payload?.hashes) ? payload.hashes : []).filter((h) => typeof h === "string"))
  const near = new Set()
  const packed = payload?.near
  if (typeof packed === "string" && /^[0-9a-f]*$/.test(packed)) for (let i = 0; i + 16 <= packed.length; i += 16) near.add(packed.slice(i, i + 16))
  return { hashes, short: new Set([...hashes].map((h) => h.slice(2, 18))), near }
}
const holds = (held, q) => {
  if (held.hashes.has(q.hash)) return "exact"
  if (held.near.has(q.hash.slice(2, 18))) return "near"
  return q.prints.some((f) => held.near.has(f) || held.short.has(f)) ? "near" : "none"
}
async function recompute(D) {
  const paper = []
  if (D.kind === "sealed") {
    const reveals = [...D.reveals].sort((a, b) => String(a.attrs.set_code).localeCompare(String(b.attrs.set_code)))
    for (const r of reveals) {
      const sealed = D.commits.find((c) => c.attrs.set_code === r.attrs.set_code)?.json?.commits ?? []
      for (const [i, q] of (r.json?.questions ?? []).entries())
        paper.push({ id: r.attrs.set_code + "-Q" + (i + 1), hash: await sha(normalise(q)), prints: await nearPrints(q), ok: sealed[i] === (await sha(r.json.salts[i] + "|" + normalise(q))) })
    }
  } else {
    for (const [i, q] of D.pasted.entries()) paper.push({ id: "Q" + (i + 1), hash: await sha(normalise(q)), prints: await nearPrints(q), ok: true })
  }
  const revealTimes = D.kind === "sealed" ? D.reveals.map((r) => r.timeMs).filter((t) => t !== null) : []
  const deadline = revealTimes.length ? Math.min(D.opensAtMs, ...revealTimes) : D.opensAtMs
  const out = {}
  for (const w of D.witnesses) {
    if (w.timeMs === null) continue
    const held = heldBy(w.json)
    const matched = paper.filter((q) => q.ok).map((q) => ({ id: q.id, how: holds(held, q) })).filter((m) => m.how !== "none")
    out[w.key] = { before: w.timeMs < deadline, hits: matched.map((m) => m.id), near: matched.filter((m) => m.how === "near").map((m) => m.id) }
  }
  return { deadline, sealOk: paper.filter((q) => q.ok).length, sealTotal: paper.length, verdicts: out }
}
`

const RUNNER = `
const D = JSON.parse(document.getElementById("mohar-data").textContent)
const say = (cls, text) => { const el = document.getElementById("recheck"); el.className = cls; el.textContent = text }
recompute(D).then((r) => {
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
  const keys = Object.keys(D.recorded)
  const bad = keys.filter((k) => !r.verdicts[k] || r.verdicts[k].before !== D.recorded[k].before || !same(r.verdicts[k].hits, D.recorded[k].hits) || !same(r.verdicts[k].near, D.recorded[k].near))
  if (r.deadline !== D.deadlineMs) say("bad", "Rechecked on this device: the deadline worked out from the records does not equal the one printed here. Do not rely on this file.")
  else if (bad.length) say("bad", "Rechecked on this device: " + bad.length + " of " + keys.length + " verdicts do not follow from the records in this file. Do not rely on this file.")
  else say("ok", "Rechecked on this device just now, with no network: all " + keys.length + " verdicts printed here follow from the records in this file" + (r.sealTotal ? ", and " + r.sealOk + " of " + r.sealTotal + " revealed questions match their seal." : "."))
}).catch((e) => say("bad", "Could not recheck on this device: " + e.message))
`

const CSS = `
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#161616;background:#fff;max-width:880px;margin:0 auto;padding:32px 20px 60px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:34px 0 8px;border-bottom:1px solid #ccc;padding-bottom:4px}
p{margin:8px 0}table{border-collapse:collapse;width:100%;font-size:13px;margin:8px 0}th,td{border:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f3f3f3}.mono,code{font-family:ui-monospace,Consolas,monospace;font-size:12px;word-break:break-all}.muted{color:#555}
.verdict{border:2px solid #161616;padding:12px 14px;margin:14px 0;font-size:17px}.ok{border:1px solid #1a7f37;background:#eefaf0;padding:10px 12px}
.bad{border:1px solid #b42318;background:#fdf0ee;padding:10px 12px}.wait{border:1px solid #999;padding:10px 12px}.leak{color:#b42318;font-weight:600}
ol,ul{padding-left:22px}@media print{body{padding:0}a{color:inherit}h2{break-after:avoid}tr{break-inside:avoid}}
`

export function packHtml(p: PackInput): string {
  const D = packData(p)
  const link = (kind: "entity" | "block", id: string, text = id) => `<a class="mono" href="${esc(`${p.explorer}/${kind}/${id}`)}">${esc(text)}</a>`
  const verdictOf = (w: Row) => p.verdicts.get(w.key)
  const judged = p.witnesses.map(verdictOf).filter((v): v is Verdict => !!v)
  const leaks = judged.filter((v) => matchKind(v) === "leak")
  const caught = judged.filter((v) => matchKind(v) === "caught")
  const hasPaper = p.exam.kind === "sealed" ? p.reveals.length > 0 : p.pasted.length > 0
  const headline = !hasPaper
    ? "The official paper has not been revealed yet, so no report can be checked against it. This pack records who reported what, and when."
    : leaks.length
      ? `${leaks.length} report(s) held real questions of this paper before the exam started.`
      : caught.length
        ? `${caught.length} report(s) held questions of a paper the exam body sealed but withdrew before the exam. No report held the paper that was used.`
        : "No report made before the exam matches the official paper."

  const firstSeal = D.commits.map((c) => c.timeMs).filter((t): t is number => t !== null).sort((a, b) => a - b)[0]
  const firstReveal = D.reveals.map((r) => r.timeMs).filter((t): t is number => t !== null).sort((a, b) => a - b)[0]
  const events: { ms: number; what: string }[] = []
  if (firstSeal !== undefined) events.push({ ms: firstSeal, what: p.exam.kind === "sealed" ? `Paper sealed by the exam body (${D.commits.length} set(s))` : "Exam added to Mohar" })
  for (const w of D.witnesses) {
    const v = D.recorded[w.key]
    if (w.timeMs !== null) events.push({ ms: w.timeMs, what: `Report ${w.key.slice(0, 12)}… recorded${v && v.before && v.hits.length ? ` (holds ${v.hits.length} official question(s))` : ""}` })
  }
  events.push({ ms: p.exam.opensAtMs, what: "Announced start of the exam" })
  if (firstReveal !== undefined) events.push({ ms: firstReveal, what: "Official paper revealed" })
  events.sort((a, b) => a.ms - b.ms)

  const paperOf = new Map<string, PaperQuestion>()
  for (const v of judged) for (const m of v.matches) paperOf.set(qid(m), m)
  const matchedQs = [...paperOf.entries()].sort((a, b) => a[1].set.localeCompare(b[1].set) || a[1].index - b[1].index)

  const witnessRows = D.witnesses
    .map((w) => {
      const v = D.recorded[w.key]
      const n = Array.isArray((w.json as { hashes?: unknown } | null)?.hashes) ? (w.json as { hashes: unknown[] }).hashes.length : 0
      const full = verdictOf(p.witnesses.find((x) => x.key === w.key)!)
      const from = full && full.before && p.paper ? sourceOf(full, p.paper).map((s) => `<br>Came from version <b>${esc(s.label ? `${s.label} (${s.set})` : s.set)}</b>: holds ${s.held} of the ${s.markers} questions that differ between versions.`).join("") : ""
      const unique = full ? uniqueQuestions(full.matches) : 0
      const result = !v ? "not judged" : !v.before ? "after the deadline: proves nothing" : !hasPaper ? "before the deadline; waiting for the paper" : v.hits.length ? `<span class="leak">before the deadline; holds ${unique} official question(s) in a report of ${n}: ${esc(v.hits.map((h) => (v.near.includes(h) ? `${h}~` : h)).join(", "))}</span>${from}` : "before the deadline; no question matches"
      return `<tr><td>${link("entity", w.key, `${w.key.slice(0, 18)}…`)}<br><span class="muted mono">wallet ${esc(w.creator)}</span></td><td>${esc(utc(w.timeMs))}<br><span class="muted">${esc(ist(w.timeMs))}</span></td><td>${link("block", w.block)}</td><td>${result}</td></tr>`
    })
    .join("")

  const answered = (p.paper ?? []).filter((q) => q.keySealed)
  const published = answered.filter((q) => q.answer)
  const changed = published.filter((q) => !q.answer!.sealed)
  const keySection = !answered.length
    ? ""
    : `<h2>Answer key</h2>
<p>${
        !published.length
          ? `The answer key for ${answered.length} question(s) was sealed with the paper. It has not been published yet.`
          : changed.length
            ? `<span class="leak">${changed.length} of ${published.length} published answers differ from the key sealed before the exam.</span>`
            : `All ${published.length} published answers are the ones sealed before the exam.`
      }</p>
${changed.length ? `<table><thead><tr><th>Question</th><th>Published answer</th><th>Check</th></tr></thead><tbody>${changed.map((q) => `<tr><td>${esc(qid(q))}</td><td>${esc(q.answer!.text)}</td><td class="leak">does not match the sealed answer</td></tr>`).join("")}</tbody></table>` : ""}`
  const stateText: Record<string, string> = { possible: "held it before the first report", after: "received it after the first report", "other-version": "held a different version", unverified: "not verified" }
  const custodySection = !p.custody?.length
    ? ""
    : `<h2>Chain of custody</h2>
<p>Each handoff was sealed when it happened, so its time is its block's. The holder and sets were opened with the paper and are shown only where they match that seal.${p.suspects?.length ? ` The first report that held the paper narrows the possible source to <b>${p.suspects.filter((s) => s.state === "possible").length} of ${p.suspects.length}</b> holders. This rules holders out; it does not prove who leaked the paper.` : ""}</p>
<table><thead><tr><th>Step</th><th>Sealed at (UTC)</th><th>Holder</th><th>Sets</th><th>Against the first report</th></tr></thead><tbody>${p.custody
        .map((h) => {
          const s = p.suspects?.find((x) => x.step === h.step)
          return `<tr><td>${h.step}</td><td>${esc(utc(p.times.get(h.row.createdAt)))}</td><td>${h.sealed ? esc(h.holder) : p.custody!.some((x) => x.sealed) ? "does not match its seal" : "sealed, not opened yet"}</td><td>${h.sealed ? esc(h.sets!.join(", ")) : ""}</td><td>${s ? esc(stateText[s.state]) : ""}</td></tr>`
        })
        .join("")}</tbody></table>`

  const recordRows = [...D.commits.map((r) => ["seal", r] as const), ...D.reveals.map((r) => ["reveal", r] as const), ...D.keys.map((r) => ["answer key", r] as const), ...D.custody.map((r) => ["custody handoff", r] as const), ...D.witnesses.map((r) => ["report", r] as const), ...D.forged.map((r) => ["look-alike seal (ignored)", r] as const)]
    .map(([kind, r]) => `<tr><td>${esc(kind)}${r.attrs.set_code !== undefined ? ` ${esc(r.attrs.set_code)}` : ""}${r.attrs.paper === "withdrawn" ? " (withdrawn)" : ""}</td><td>${link("entity", r.key)}</td><td class="mono">${esc(r.creator)}</td><td>${link("block", r.block)}</td><td>${esc(utc(r.timeMs))}</td></tr>`)
    .join("")

  const json = JSON.stringify(D).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, "")
  const cmd = `npx mohar-verify ${D.examId} ${D.issuer}`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mohar evidence pack: ${esc(D.examId)}</title>
<style>${CSS}</style>
</head>
<body>
<p class="muted">Mohar evidence pack · made ${esc(utc(p.madeAtMs))}</p>
<h1>${esc(D.title)}</h1>
<p>Exam ID <code>${esc(D.examId)}</code> · ${p.exam.kind === "sealed" ? `sealed by ${esc(p.issuerName)} <span class="mono">${esc(D.issuer)}</span>` : `no official seal; added by <span class="mono">${esc(p.exam.creator)}</span>`}</p>
<div class="verdict">${esc(headline)}</div>
<div id="recheck" class="wait">Rechecking the verdicts from the records in this file…</div>
<noscript><p class="bad">Scripts are off, so this file could not recheck itself. The records and instructions below still let you check by hand.</p></noscript>
${p.partial ? `<p class="bad">This pack holds the first ${D.witnesses.length} reports only. The exam has more; open the exam page, load them all, and download again for a complete pack.</p>` : ""}

<h2>1. Timeline</h2>
<p>Every time below is the time of the block that holds the record, set by the Arkiv network. Nobody's own clock is used.</p>
<table><thead><tr><th>Time (UTC)</th><th>Time (India)</th><th>What happened</th></tr></thead><tbody>
${events.map((e) => `<tr><td>${esc(utc(e.ms))}</td><td>${esc(ist(e.ms))}</td><td>${esc(e.what)}</td></tr>`).join("")}
</tbody></table>
<p>Deadline used for every report: <b>${esc(utc(p.deadlineMs))}</b> (${esc(ist(p.deadlineMs))}). It is the earlier of the announced start and the moment the paper was revealed.</p>

<h2>2. Reports</h2>
<p>A report is a list of fingerprints (SHA-256 hashes) of questions someone held. The questions themselves were never uploaded. "~" marks a question the report held with one word different.</p>
${D.witnesses.length ? `<table><thead><tr><th>Record</th><th>Recorded at</th><th>Block</th><th>Result</th></tr></thead><tbody>${witnessRows}</tbody></table>` : `<p class="muted">No reports.</p>`}

<h2>3. Official questions held before the exam</h2>
${matchedQs.length ? `<table><thead><tr><th>Question</th><th>Text, as revealed by the exam body</th></tr></thead><tbody>${matchedQs.map(([id, q]) => `<tr><td>${esc(id)}${q.withdrawn ? "<br><span class=\"muted\">withdrawn paper</span>" : ""}</td><td>${esc(q.text)}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">None.</p>`}

${keySection}
${custodySection}
<h2>4. Every record in this pack</h2>
<table><thead><tr><th>Kind</th><th>Record key</th><th>Written by</th><th>Block</th><th>Block time (UTC)</th></tr></thead><tbody>${recordRows}</tbody></table>

<h2>5. How to check this yourself</h2>
<ol>
<li><b>Without trusting this file's verdicts.</b> The box at the top was computed on your device, from the records embedded in this file, when you opened it. It needs no network.</li>
<li><b>Without trusting this file's records.</b> Open any record key above in the Arkiv explorer (<span class="mono">${esc(p.explorer)}</span>) and compare its block, its writer and its contents with what is printed here.</li>
<li><b>Without trusting Mohar at all.</b> Run <code>${esc(cmd)}</code> (Node 18 or newer). It is one file with no dependencies; it reads the public Arkiv RPC (<span class="mono">${esc(p.rpc)}</span>) and rebuilds every verdict. The same check runs in a browser at <span class="mono">${esc(p.site)}/check.html?exam=${esc(encodeURIComponent(D.examId))}</span>.</li>
</ol>

<h2>6. What this does and does not show</h2>
<ul>
<li>It shows that whoever wrote a report held those exact questions at the block time shown. It does not show who that person is, or how they got the paper.</li>
<li>A seal shows the paper existed, unchanged, when it was sealed. It does not show which paper was handed out in an exam hall.</li>
<li>A report made after the deadline proves nothing, because the paper was public by then.</li>
<li>The records are on Arkiv's Tiramisu test network. Its block times come from that network's operator; treat them as a strong record, not yet as a court-grade timestamp.</li>
<li>Reports expire unless someone extends them. This file keeps their contents, and each record's creation stays in the chain's history.</li>
</ul>

<script type="application/json" id="mohar-data">${json}</script>
<script>${PACK_CHECKER}${RUNNER}</script>
</body>
</html>
`
}
