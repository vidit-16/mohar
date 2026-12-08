import type { WalletArkivClient } from "@arkiv-network/sdk"
import { ArrowLeft, BadgeCheck, Download, FileUp, Lock, RefreshCw, ShieldAlert, ShieldCheck, Unlock } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { formatEther, type Hex } from "viem"
import { reader, useNow } from "../hooks/useChain"
import { useT } from "../i18n"
import { burner } from "../lib/burner"
import { parseKeyCsv, parsePaperCsv } from "../lib/csv"
import { connectInjected, hasInjectedWallet } from "../lib/injected"
import { allWitnesses, DAY_MS, ISSUERS, keepAlive, logCustody, revealExam, revealKeys, type Row, type SealSecrets, sealExam } from "../lib/mohar"
import { checkReports, type Level, matchedKeys, type Warning } from "../lib/warning"
import { errText, fmtDateTime, fmtDuration, fmtWhen } from "./format"
import { LacSeal } from "./brand"
import { Badge, FileButton, Mono, Spinner, type Tone } from "./primitives"
import { useToast } from "./toast"

type Saved = SealSecrets & { opensAtMs: number; issuer: string; title: string }

const LEVEL_TONE: Record<Level, Tone> = { clear: "good", watch: "warn", alert: "danger" }

const istToMs = (local: string) => Date.parse(`${local}:00+05:30`)
const slug = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)

function download(saved: Saved) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], { type: "application/json" }))
  const a = Object.assign(document.createElement("a"), { href: url, download: `mohar-salts-${saved.examId}.json` })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function IssuerPage({ homeHref }: { homeHref: string }) {
  const { t } = useT()
  const toast = useToast()
  const now = useNow(1000)
  const [tab, setTab] = useState<"seal" | "watch" | "custody" | "reveal">("seal")
  const [wallet, setWallet] = useState<WalletArkivClient>()
  const [balance, setBalance] = useState<bigint>()
  const [title, setTitle] = useState("")
  const [examId, setExamId] = useState("")
  const [start, setStart] = useState("")
  const [shift, setShift] = useState(1)
  const [csv, setCsv] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const [sealed, setSealed] = useState<{ saved: Saved; tx: Hex }>()
  const [loaded, setLoaded] = useState<Saved>()
  const [revealed, setRevealed] = useState<Hex>()
  // sets sealed as the backup paper, and (at the reveal) sets that candidates did not sit
  const [backup, setBackup] = useState<Set<string>>(new Set())
  const [unused, setUnused] = useState<Set<string>>(new Set())
  const [watching, setWatching] = useState<Saved>()
  const [watch, setWatch] = useState<{ warning: Warning; rows: Row[]; capped: boolean; at: number }>()
  const [checking, setChecking] = useState(false)
  const [kept, setKept] = useState(false)
  // optional extras at the seal: the answer key, and which sets are another set's paper in a different version
  const [keyCsv, setKeyCsv] = useState("")
  const [versions, setVersions] = useState<Record<string, { of?: string; label?: string }>>({})
  const [keyTx, setKeyTx] = useState<Hex>()
  const [chain, setChain] = useState<Saved>()
  const [holder, setHolder] = useState("")
  const [handed, setHanded] = useState<Set<string>>(new Set())
  const [logged, setLogged] = useState<Hex>()

  const address = wallet?.account?.address
  const registered = !!address && Object.keys(ISSUERS).some((a) => a.toLowerCase() === address.toLowerCase())
  const paper = useMemo(() => {
    if (!csv.trim()) return { sets: [] as ReturnType<typeof parsePaperCsv>, error: undefined }
    try {
      return { sets: parsePaperCsv(csv), error: undefined }
    } catch (e) {
      return { sets: [], error: errText(e) }
    }
  }, [csv])
  const total = paper.sets.reduce((n, s) => n + s.questions.length, 0)
  const key = (() => {
    if (!keyCsv.trim()) return { map: undefined, error: undefined }
    try {
      const map = parseKeyCsv(keyCsv)
      for (const [code, answers] of map) {
        const set = paper.sets.find((s) => s.code === code)
        if (!set) return { map: undefined, error: `Answer key has set "${code}", which is not in the paper` }
        if (set.questions.length !== answers.length) return { map: undefined, error: `Set ${code}: ${answers.length} answers for ${set.questions.length} questions` }
      }
      return { map, error: undefined }
    } catch (e) {
      return { map: undefined, error: errText(e) }
    }
  })()
  // a set can only be a version of a set that is not itself a version
  const versionOf = (code: string) => {
    const of = versions[code]?.of
    return of && of !== code && paper.sets.some((s) => s.code === of) && !versions[of]?.of ? of : undefined
  }
  const opensAtMs = start ? istToMs(start) : NaN
  const id = examId || slug(title)
  const ready = !!wallet && title.trim().length >= 4 && /^[A-Za-z0-9._-]{3,100}$/.test(id) && opensAtMs > now && total > 0 && !paper.error && !key.error

  const use = async (pick: "metamask" | "burner") => {
    setErr(undefined)
    try {
      const w = pick === "metamask" ? await connectInjected() : burner()
      setWallet(w)
      reader.getBalance({ address: w.account!.address }).then(setBalance).catch(() => undefined)
    } catch (e) {
      setErr(errText(e))
    }
  }

  const seal = async () => {
    if (!wallet || !ready) return
    setBusy(true)
    setErr(undefined)
    try {
      const sets = paper.sets.map((s) => {
        const of = versionOf(s.code)
        const label = versions[s.code]?.label?.trim()
        const answers = key.map?.get(s.code)
        return { ...s, role: backup.has(s.code) ? ("backup" as const) : ("main" as const), ...(of ? { of } : {}), ...(label ? { label } : {}), ...(answers ? { answers } : {}) }
      })
      const res = await sealExam(wallet, { examId: id, title: title.trim(), shift, opensAtMs, sets })
      const saved: Saved = { ...res.secrets, opensAtMs, issuer: address!, title: title.trim() }
      setSealed({ saved, tx: res.txHash })
      download(saved)
      toast({ tone: "good", title: t("iss.sealed") })
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const readSalts = async (file: File) => {
    const saved = JSON.parse(await file.text()) as Saved
    if (!saved.examId || !Array.isArray(saved.sets) || !saved.opensAtMs) throw new Error("That isn't a Mohar salts file")
    return saved
  }

  const loadSalts = async (file: File) => {
    setErr(undefined)
    setRevealed(undefined)
    setKeyTx(undefined)
    try {
      const saved = await readSalts(file)
      setLoaded(saved)
      setUnused(new Set(saved.sets.filter((s) => s.role === "backup").map((s) => s.code)))
    } catch (e) {
      setErr(errText(e))
    }
  }

  const loadWatch = async (file: File) => {
    setErr(undefined)
    setWatch(undefined)
    setKept(false)
    try {
      setWatching(await readSalts(file))
    } catch (e) {
      setErr(errText(e))
    }
  }

  // the private check: read every public witness for the exam and compare it with the paper in the salts file
  const check = useCallback(async (saved: Saved) => {
    setChecking(true)
    try {
      const { rows, capped } = await allWitnesses(reader, saved.examId)
      setWatch({ warning: checkReports(saved, rows), rows, capped, at: Date.now() })
      setErr(undefined)
    } catch (e) {
      setErr(errText(e))
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    if (tab !== "watch" || !watching) return
    const first = setTimeout(() => check(watching), 0)
    const timer = setInterval(() => document.visibilityState === "visible" && check(watching), 60_000)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [tab, watching, check])

  // witnesses expire after 14 days; one that matched the paper is evidence, so the exam body can extend it
  const keepMatched = async () => {
    if (!wallet || !watch) return
    setBusy(true)
    setErr(undefined)
    try {
      for (const key of matchedKeys(watch.warning)) {
        const row = watch.rows.find((r) => r.key === key)
        if (row) await keepAlive(wallet, key, row.expiresAt)
      }
      setKept(true)
      toast({ tone: "good", title: t("iss.watch.kept") })
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const reveal = async () => {
    if (!wallet || !loaded) return
    setBusy(true)
    setErr(undefined)
    try {
      const res = await revealExam(wallet, loaded, loaded.opensAtMs, [...unused])
      setRevealed(res.txHash)
      toast({ tone: "good", title: t("iss.revealed") })
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const loadChain = async (file: File) => {
    setErr(undefined)
    setLogged(undefined)
    try {
      const saved = await readSalts(file)
      setChain(saved)
      setHanded(new Set(saved.sets.map((s) => s.code)))
    } catch (e) {
      setErr(errText(e))
    }
  }

  // one handoff: a seal on chain now, the holder and sets added to the salts file, which is downloaded again
  const logHandoff = async () => {
    if (!wallet || !chain) return
    setBusy(true)
    setErr(undefined)
    try {
      const res = await logCustody(wallet, chain, chain.opensAtMs, holder, [...handed])
      const next: Saved = { ...chain, custody: [...(chain.custody ?? []), res.entry] }
      setChain(next)
      setLogged(res.txHash)
      setHolder("")
      download(next)
      toast({ tone: "good", title: t("iss.cust.log") })
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const publishKey = async () => {
    if (!wallet || !loaded) return
    setBusy(true)
    setErr(undefined)
    try {
      const res = await revealKeys(wallet, loaded, loaded.opensAtMs)
      setKeyTx(res.txHash)
      toast({ tone: "good", title: t("iss.keyDone") })
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const examLink = (examId: string, issuer: string) => `?exam=${encodeURIComponent(examId)}${ISSUERS[issuer] ? "" : `&issuer=${issuer}`}`

  return (
    <div className="issuer">
      <a className="back" href={homeHref}>
        <ArrowLeft size={16} /> {t("exam.back")}
      </a>
      <header className="exam-head">
        <div className="grow">
          <h1>{t("iss.title")}</h1>
          <p className="muted">{t("iss.lead")}</p>
        </div>
      </header>

      <section className="wallet-row">
        <div className="grow stack-xs">
          <span className="field-label">{t("iss.wallet")}</span>
          {address ? (
            <div className="row-gap">
              <Mono value={address} kind="address" />
              {balance !== undefined && <span className="muted small">{Number(formatEther(balance)).toFixed(3)} GLM</span>}
              {registered && <span className="good small">{t("iss.registered")}</span>}
            </div>
          ) : (
            <span className="muted small">{t("iss.needWallet")}</span>
          )}
          {address && !registered && <p className="small muted">{t("iss.unregistered")}</p>}
        </div>
        {!address && (
          <div className="row-gap">
            {hasInjectedWallet() && (
              <button className="btn btn-primary" onClick={() => use("metamask")}>
                {t("iss.metamask")}
              </button>
            )}
            <button className="btn btn-secondary" onClick={() => use("burner")}>
              {t("iss.burner")}
            </button>
          </div>
        )}
      </section>

      <div className="seg issuer-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "seal"} className={tab === "seal" ? "on" : ""} onClick={() => setTab("seal")}>
          {t("iss.tabSeal")}
        </button>
        <button role="tab" aria-selected={tab === "watch"} className={tab === "watch" ? "on" : ""} onClick={() => setTab("watch")}>
          {t("iss.tabWatch")}
        </button>
        <button role="tab" aria-selected={tab === "custody"} className={tab === "custody" ? "on" : ""} onClick={() => setTab("custody")}>
          {t("iss.tabCustody")}
        </button>
        <button role="tab" aria-selected={tab === "reveal"} className={tab === "reveal" ? "on" : ""} onClick={() => setTab("reveal")}>
          {t("iss.tabReveal")}
        </button>
      </div>

      {err && <div className="callout callout-danger">{err}</div>}

      {tab === "seal" && (
        <div className="issue-grid">
          <div>
      {!sealed && (
        <section className="card stack">
          <div className="form-grid">
            <label className="field">
              <span className="field-label">{t("iss.examTitle")}</span>
              <input className="input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="UPPSC Prelims 2026, Shift 1" />
            </label>
            <label className="field">
              <span className="field-label">{t("iss.examId")}</span>
              <input className="input mono-input" value={examId} spellCheck={false} autoComplete="off" placeholder={slug(title) || "UPPSC-PRE-2026-S1"} onChange={(e) => setExamId(e.target.value.trim())} />
              <span className="field-hint">{t("iss.examIdHint")}</span>
            </label>
            <label className="field">
              <span className="field-label">{t("add.start")}</span>
              <input className="input" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
              {Number.isFinite(opensAtMs) && opensAtMs <= now && <span className="bad small">{t("add.past")}</span>}
            </label>
            <label className="field">
              <span className="field-label">{t("iss.shift")}</span>
              <input className="input" type="number" min={1} max={9} value={shift} onChange={(e) => setShift(Math.max(1, Math.min(9, Number(e.target.value) || 1)))} />
            </label>
          </div>
          <div className="field">
            <div className="row-between">
              <span className="field-label">{t("iss.csv")}</span>
              <span className="row-gap small">
                <a href="./sample-paper.csv" download>
                  {t("iss.sample")}
                </a>
                <label className="link">
                  <FileUp size={13} /> {t("iss.upload")}
                  <input type="file" accept=".csv,text/csv" hidden onChange={async (e) => e.target.files?.[0] && setCsv(await e.target.files[0].text())} />
                </label>
              </span>
            </div>
            <span className="field-hint">{t("iss.csvHint")}</span>
            <textarea rows={8} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={"set,question\nA-en,Which river is known as the Dakshin Ganga?\nA-hi,किस नदी को दक्षिण गंगा कहा जाता है?"} />
            {paper.error && <span className="bad small">{paper.error}</span>}
          </div>
          <details className="field">
            <summary className="field-label">{t("iss.key")}</summary>
            <span className="field-hint">{t("iss.keyHint")}</span>
            <textarea rows={5} value={keyCsv} aria-label={t("iss.key")} onChange={(e) => setKeyCsv(e.target.value)} placeholder={"set,answer\nA-en,Godavari\nA-hi,गोदावरी"} />
            {key.error && <span className="bad small">{key.error}</span>}
            {key.map && <span className="field-hint">{t("iss.keyCount", { n: [...key.map.values()].reduce((n, a) => n + a.length, 0) })}</span>}
          </details>
          {total > 0 && (
            <div className="paper">
              <div className="pq">
                <b>{t("iss.preview", { n: total })}</b>
              </div>
              {paper.sets.map((s) => (
                <div key={s.code} className="pq">
                  <span className="pq-n">{s.code}</span>
                  <span className="grow ellipsis">{s.questions[0]}</span>
                  <Badge>{s.questions.length} Q</Badge>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-pressed={backup.has(s.code)}
                    onClick={() =>
                      setBackup((b) => {
                        const next = new Set(b)
                        if (!next.delete(s.code)) next.add(s.code)
                        return next
                      })
                    }
                  >
                    {backup.has(s.code) ? t("iss.role.backup") : t("iss.role.main")}
                  </button>
                </div>
              ))}
              {paper.sets.length > 1 && (
                <details className="pq pq-versions">
                  <summary>{t("iss.versions")}</summary>
                  <span className="field-hint">{t("iss.versionsHint")}</span>
                  {paper.sets.map((s) => (
                    <div key={s.code} className="row-gap">
                      <span className="pq-n">{s.code}</span>
                      <select className="input" aria-label={`${s.code}: ${t("iss.versionOf")}`} value={versionOf(s.code) ?? ""} onChange={(e) => setVersions((v) => ({ ...v, [s.code]: { ...v[s.code], of: e.target.value || undefined } }))}>
                        <option value="">{t("iss.versionOwn")}</option>
                        {paper.sets
                          .filter((o) => o.code !== s.code && !versions[o.code]?.of && o.questions.length === s.questions.length)
                          .map((o) => (
                            <option key={o.code} value={o.code}>
                              {t("iss.versionOf")} {o.code}
                            </option>
                          ))}
                      </select>
                      <input className="input" maxLength={60} aria-label={`${s.code}: ${t("iss.versionLabel")}`} placeholder={t("iss.versionLabel")} value={versions[s.code]?.label ?? ""} onChange={(e) => setVersions((v) => ({ ...v, [s.code]: { ...v[s.code], label: e.target.value } }))} />
                    </div>
                  ))}
                </details>
              )}
            </div>
          )}
          {paper.sets.length > 1 && <span className="field-hint">{t("iss.roleHint")}</span>}
          <div className="row-between">
            <span className="muted small">{Number.isFinite(opensAtMs) ? fmtDateTime(opensAtMs) : ""}</span>
            <button className="btn btn-primary" disabled={!ready || busy} onClick={seal} title={wallet ? undefined : t("iss.needWallet")}>
              {busy ? <Spinner /> : <Lock size={16} />} {busy ? t("iss.sealing") : t("iss.seal")}
            </button>
          </div>
        </section>
      )}

      {sealed && (
        <section className="card stack">
          <div className="callout">
            <BadgeCheck size={16} />
            <div>
              <b>{t("iss.sealed")}</b> <Mono value={sealed.tx} kind="tx" />
            </div>
          </div>
          <div className="callout callout-warn">{t("iss.saltsWarn")}</div>
          <div className="row-gap">
            <button className="btn btn-primary" onClick={() => download(sealed.saved)}>
              <Download size={16} /> {t("iss.download")}
            </button>
            <a className="btn btn-secondary" href={examLink(sealed.saved.examId, sealed.saved.issuer)}>
              {t("iss.openExam")}
            </a>
          </div>
        </section>
      )}

          </div>
          <aside className="chain-panel" aria-live="polite">
            <h2>{t("iss.chain.title")}</h2>
            {sealed && <LacSeal size={150} className="stamp-slam lac-drop chain-seal" label={t("iss.sealed")} />}
            <dl className="chain-kv">
              <div>
                <dt>{t("iss.chain.qs")}</dt>
                <dd>{total || "—"}</dd>
              </div>
              <div>
                <dt>{t("iss.chain.sets")}</dt>
                <dd>{paper.sets.length || "—"}</dd>
              </div>
              <div>
                <dt>{t("iss.chain.opens")}</dt>
                <dd>{Number.isFinite(opensAtMs) ? fmtWhen(opensAtMs) : "—"}</dd>
              </div>
              <div>
                <dt>{t("iss.chain.leaves")}</dt>
                <dd>{t("iss.chain.leavesV")}</dd>
              </div>
            </dl>
            <ol className="chain-steps">
              <li className={sealed ? "done" : "now"}>{t("iss.chain.s1")}</li>
              <li>{Number.isFinite(opensAtMs) ? t("iss.chain.s2at", { t: fmtWhen(opensAtMs) }) : t("iss.chain.s2")}</li>
              <li>{t("iss.chain.s3")}</li>
            </ol>
          </aside>
        </div>
      )}

      {tab === "watch" && (
        <section className="card stack">
          <p className="muted">{t("iss.watch.lead")}</p>
          <div className="row-gap">
            <FileButton className="btn btn-secondary file-btn" accept="application/json,.json" onFile={loadWatch}>
              <FileUp size={16} /> {t("iss.loadSalts")}
            </FileButton>
            {watching && (
              <button className="btn btn-ghost" disabled={checking} onClick={() => check(watching)}>
                {checking ? <Spinner /> : <RefreshCw size={16} />} {checking ? t("iss.watch.checking") : t("iss.watch.check")}
              </button>
            )}
          </div>
          {watching && (
            <dl className="kv">
              <dt>{t("w.exam")}</dt>
              <dd>{watching.title ?? watching.examId}</dd>
              <dt>{t("exam.opens")}</dt>
              <dd>{fmtDateTime(watching.opensAtMs)}</dd>
            </dl>
          )}
          {watching && watch && (
            <div aria-live="polite" className="stack">
              <div className={`callout ${watch.warning.advice === "clear" ? "" : watch.warning.advice === "watch" ? "callout-warn" : "callout-danger"}`} data-advice={watch.warning.advice}>
                {watch.warning.advice === "clear" ? <ShieldCheck size={16} /> : <ShieldAlert size={16} />}
                <div>
                  <b>{t(`iss.watch.${watch.warning.advice}.t`)}</b>
                  <div className="small">{t(`iss.watch.${watch.warning.advice}.d`)}</div>
                </div>
              </div>
              <div className="paper">
                {watch.warning.sets.map((s) => (
                  <div key={s.code} className="pq" data-set={s.code} data-level={s.level}>
                    <span className="pq-n">{s.code}</span>
                    <Badge>{t(`iss.role.${s.role}`)}</Badge>
                    <span className="grow small muted">{s.hits[0] ? t("iss.watch.best", { m: s.hits[0].matched, total: s.total, size: s.hits[0].size }) + (s.hits[0].near ? ` · ${t("iss.watch.near", { n: s.hits[0].near })}` : "") : `${s.total} Q`}</span>
                    <Badge tone={LEVEL_TONE[s.level]}>{t(`iss.watch.level.${s.level}`)}</Badge>
                  </div>
                ))}
              </div>
              {watch.warning.traced.flatMap((x) => x.sources).map((s, i) => (
                <div key={i} className="small" data-testid="watch-source">
                  <b>{t("ev.source.t", { v: s.label ? `${s.label} (${s.set})` : s.set })}</b> {t("ev.source.d", { held: s.held, n: s.markers })}
                </div>
              ))}
              <div className="row-between">
                <span className="muted small">
                  {t("iss.watch.count", { n: watch.warning.reports })}
                  {watch.warning.oversized > 0 && ` · ${t("iss.watch.oversized", { n: watch.warning.oversized })}`}
                  {watch.capped && ` · ${t("iss.watch.capped")}`}
                  {` · ${fmtWhen(watch.at)}`}
                </span>
                {matchedKeys(watch.warning).length > 0 && !kept && (
                  <button className="btn btn-secondary btn-sm" disabled={!wallet || busy} onClick={keepMatched} title={wallet ? undefined : t("iss.needWallet")}>
                    {busy ? <Spinner /> : null} {t("iss.watch.keep")}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {tab === "custody" && (
        <section className="card stack">
          <p className="muted">{t("iss.cust.lead")}</p>
          <FileButton className="btn btn-secondary file-btn" accept="application/json,.json" onFile={loadChain}>
            <FileUp size={16} /> {t("iss.loadSalts")}
          </FileButton>
          {chain && (
            <>
              <div className="paper">
                <div className="pq">
                  <b>{chain.title ?? chain.examId}</b>
                </div>
                {(chain.custody ?? []).length === 0 && <div className="pq muted">{t("iss.cust.none")}</div>}
                {(chain.custody ?? []).map((e) => (
                  <div key={e.step} className="pq">
                    <span className="pq-n">{e.step}</span>
                    <span className="grow">{e.holder}</span>
                    <Badge>{e.sets.join(", ")}</Badge>
                  </div>
                ))}
              </div>
              <label className="field">
                <span className="field-label">{t("iss.cust.holder")}</span>
                <input className="input" value={holder} maxLength={80} onChange={(e) => setHolder(e.target.value)} placeholder={t("iss.cust.holderPh")} />
                <span className="field-hint">{t("iss.cust.holderHint")}</span>
              </label>
              <fieldset className="field">
                <legend className="field-label">{t("iss.cust.sets")}</legend>
                {chain.sets.map((s) => (
                  <label key={s.code} className="row-gap">
                    <input
                      type="checkbox"
                      checked={handed.has(s.code)}
                      onChange={() =>
                        setHanded((h) => {
                          const next = new Set(h)
                          if (!next.delete(s.code)) next.add(s.code)
                          return next
                        })
                      }
                    />
                    <span>
                      {s.code}
                      {s.label ? ` · ${s.label}` : ""}
                    </span>
                  </label>
                ))}
              </fieldset>
              {logged && (
                <div className="callout">
                  <BadgeCheck size={16} />
                  <div>
                    {t("iss.cust.done")} <Mono value={logged} kind="tx" />
                  </div>
                </div>
              )}
              <button className="btn btn-primary" disabled={!wallet || busy || holder.trim().length < 2 || handed.size === 0} onClick={logHandoff}>
                {busy ? <Spinner /> : <Lock size={16} />} {t("iss.cust.log")}
              </button>
            </>
          )}
        </section>
      )}

      {tab === "reveal" && (
        <section className="card stack">
          <p className="muted">{t("iss.revealLead")}</p>
          <FileButton className="btn btn-secondary file-btn" accept="application/json,.json" onFile={loadSalts}>
            <FileUp size={16} /> {t("iss.loadSalts")}
          </FileButton>
          {loaded && (
            <>
              <dl className="kv">
                <dt>{t("w.exam")}</dt>
                <dd>{loaded.title ?? loaded.examId}</dd>
                <dt>{t("iss.examId")}</dt>
                <dd>
                  <code>{loaded.examId}</code>
                </dd>
                <dt>{t("exam.opens")}</dt>
                <dd>{fmtDateTime(loaded.opensAtMs)}</dd>
                <dt>{t("iss.csv")}</dt>
                <dd>{loaded.sets.map((s) => `${s.code} (${s.questions.length})`).join(", ")}</dd>
              </dl>
              {loaded.sets.length > 1 && (
                <fieldset className="field">
                  <legend className="field-label">{t("iss.used")}</legend>
                  <span className="field-hint">{t("iss.usedHint")}</span>
                  {loaded.sets.map((s) => (
                    <label key={s.code} className="row-gap">
                      <input
                        type="checkbox"
                        checked={!unused.has(s.code)}
                        disabled={!!revealed}
                        onChange={() =>
                          setUnused((u) => {
                            const next = new Set(u)
                            if (!next.delete(s.code)) next.add(s.code)
                            return next
                          })
                        }
                      />
                      <span>
                        {s.code} ({s.questions.length}){s.role === "backup" ? ` · ${t("iss.role.backup")}` : ""}
                      </span>
                    </label>
                  ))}
                  {unused.size >= loaded.sets.length && <span className="bad small">{t("iss.needUsed")}</span>}
                </fieldset>
              )}
              {now < loaded.opensAtMs && <div className="callout callout-warn">{t("iss.tooEarly", { t: fmtDuration(loaded.opensAtMs - now) })}</div>}
              {revealed ? (
                <div className="callout">
                  <BadgeCheck size={16} />
                  <div>
                    <b>{t("iss.revealed")}</b> <Mono value={revealed} kind="tx" />{" "}
                    <a href={examLink(loaded.examId, loaded.issuer)}>{t("iss.openExam")}</a>
                  </div>
                </div>
              ) : (
                <button className="btn btn-primary" disabled={!wallet || busy || unused.size >= loaded.sets.length || now < loaded.opensAtMs || now > loaded.opensAtMs + 30 * DAY_MS} onClick={reveal}>
                  {busy ? <Spinner /> : <Unlock size={16} />} {busy ? t("iss.revealing") : t("iss.revealNow")}
                </button>
              )}
              {loaded.sets.some((s) => s.answers && s.keySalts) && (
                <div className="field">
                  <span className="field-label">{t("iss.key")}</span>
                  <span className="field-hint">{t("iss.keyPublishHint")}</span>
                  {keyTx ? (
                    <div className="callout">
                      <BadgeCheck size={16} />
                      <div>
                        <b>{t("iss.keyDone")}</b> <Mono value={keyTx} kind="tx" />
                      </div>
                    </div>
                  ) : (
                    <button className="btn btn-secondary" disabled={!wallet || busy || now < loaded.opensAtMs} onClick={publishKey}>
                      {busy ? <Spinner /> : <Unlock size={16} />} {t("iss.keyPublish")}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  )
}
