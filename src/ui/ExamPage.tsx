import { ArrowLeft, ChevronRight, CircleX, FileDown, Fingerprint } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import type { Address, Hex } from "viem"
import { useChain, useNow } from "../hooks/useChain"
import { useExam } from "../hooks/useExam"
import type { IssuerSource } from "../hooks/useIssuer"
import { useT } from "../i18n"
import { BURN, narrowCustody, pastedPaper, QUERIES, sameAddr, sourceOf, uniqueQuestions, type WitnessPayload } from "../lib/mohar"
import { EvidenceDrawer, KeepAlive } from "./EvidenceDrawer"
import { EXPLORER, fmtDateTime, fmtDuration, fmtRelative, fmtTime, RPC, shownTitle } from "./format"
import { packHtml } from "../lib/pack"
import { LacSeal } from "./brand"
import { CopyButton, Empty, Mono, Skeleton, Stat, Tag } from "./primitives"
import { Timeline } from "./Timeline"
import { describe } from "./verdict"
import { WitnessSheet } from "./WitnessSheet"

type Filter = "all" | "leak" | "before" | "late"
export type TourAction = { action: "evidence-leak" | "close" | "witness" | "tech-on" | "tech-off" | "forged-open"; prefill?: string }

export function ExamPage({ examId, issuer, issuerName, source, domain, homeHref }: { examId: string; issuer: Address; issuerName: string; source: IssuerSource; domain?: string; homeHref: string }) {
  const { t } = useT()
  const [pasteText, setPasteText] = useState("")
  const [pasteApplied, setPasteApplied] = useState("")
  const pasted = useMemo(() => pastedPaper(pasteApplied), [pasteApplied])
  const x = useExam(examId, issuer, pasted)
  // a paper too big for one transaction is revealed in a few back-to-back ones (see packBatches)
  const revealBlocks = [...new Set(x.reveals.map((r) => r.createdAt))].sort((a, b) => (a < b ? -1 : 1))
  const revealTxs = revealBlocks.length
  const firstRevealBlock = revealBlocks[0]
  const { msUntilBlock } = useChain()
  const now = useNow(1000)
  const [witnessOpen, setWitnessOpen] = useState(false)
  const [prefill, setPrefill] = useState<string>()
  const [picked, setPicked] = useState<Hex | undefined>(() => (new URLSearchParams(location.search).get("w") as Hex | null) ?? undefined)
  const [filter, setFilter] = useState<Filter>("all")
  const [tech, setTech] = useState(false)
  const [forgedOpen, setForgedOpen] = useState(false)

  const exam = x.exam
  const sealed = exam?.kind === "sealed"
  // a paper made public before its start time has opened the exam: the deadline moved up to that moment
  const opened = exam ? now >= exam.opensAtMs || x.hasPaper : false
  const startMs = exam?.sets.length ? Math.min(...exam.sets.map((s) => x.times.get(s.createdAt) ?? Infinity)) : undefined

  const rows = useMemo(() => {
    const list = [...x.witnesses].sort((a, b) => Number(a.createdAt - b.createdAt))
    return list.map((w) => {
      const v = x.verdicts.get(w.key)
      const n = (w.json as WitnessPayload | null)?.hashes?.length ?? 0
      return { w, v, d: describe(t, v, x.hasPaper, n), n }
    })
  }, [x.witnesses, x.verdicts, x.hasPaper, t])

  const leaks = rows.filter((r) => r.d.kind === "leak")
  // reports that matched only a withdrawn paper: real, but the exam was held on a different one
  const caught = rows.filter((r) => r.d.kind === "caught")
  const counts = { before: rows.filter((r) => r.v?.before).length, late: rows.filter((r) => r.d.kind === "late").length, leak: leaks.length }
  const filtered = rows.filter((r) => (filter === "all" ? true : filter === "leak" ? r.d.kind === "leak" : filter === "before" ? r.v?.before : r.d.kind === "late"))
  const firstLeak = leaks[0]
  const integrity = sealed && x.paper.length ? x.paper.filter((q) => q.sealed).length : 0
  const pickedRow = rows.find((r) => r.w.key === picked)

  // a NEET-sized paper is hundreds of questions: show the first ones plus anything that leaked or
  // doesn't match its seal, and let people expand the rest
  const [showAllPaper, setShowAllPaper] = useState(false)
  const allPaper = x.paper.map((q) => ({ q, hits: [...leaks, ...caught].filter((r) => r.v!.matches.some((m) => m.set === q.set && m.index === q.index)).length }))
  const paperRows = showAllPaper || allPaper.length <= 60 ? allPaper : allPaper.filter(({ q, hits }, i) => i < 30 || hits > 0 || !q.sealed)

  // a paper that arrives while the page is open is revealed question by question, slower than on a fresh load
  const [sawSealedPaper, setSawSealedPaper] = useState(false)
  if (sealed && x.exam && !x.hasPaper && !sawSealedPaper) setSawSealedPaper(true)
  const liveReveal = sawSealedPaper && x.hasPaper
  // witnesses that land while the page is open pulse the count; the first load doesn't
  const [baseCount, setBaseCount] = useState<number>()
  if (x.status === "ready" && baseCount === undefined) setBaseCount(x.witnesses.length)
  const arrived = new Set(x.feed.filter((f) => f.kind === "witness").map((f) => f.id))

  useEffect(() => {
    const onTour = (e: Event) => {
      const d = (e as CustomEvent<TourAction>).detail
      if (d.action === "evidence-leak" && firstLeak) setPicked(firstLeak.w.key)
      if (d.action === "close") {
        setPicked(undefined)
        setWitnessOpen(false)
      }
      if (d.action === "witness") {
        setPrefill(d.prefill)
        setWitnessOpen(true)
      }
      if (d.action === "tech-on") setTech(true)
      if (d.action === "tech-off") setTech(false)
      if (d.action === "forged-open") setForgedOpen(true)
    }
    window.addEventListener("mohar:tour", onTour)
    return () => window.removeEventListener("mohar:tour", onTour)
  }, [firstLeak])

  if (x.status === "loading") return <ExamSkeleton homeHref={homeHref} />
  if (x.status === "error")
    return (
      <div className="card">
        <Empty title={t("exams.offline")}>
          {x.error}{" "}
          <button className="link" onClick={x.reload}>
            {t("exams.retry")}
          </button>
        </Empty>
      </div>
    )
  if (x.status === "missing" || !exam)
    return (
      <>
        <BackLink href={homeHref} />
        <div className="card">
          <Empty title={t("exam.missing")}>
            {t("exam.missingHint")} <code>{examId}</code>
          </Empty>
        </div>
      </>
    )

  // one self-checking HTML file with every record and verdict of this exam, built on this device
  const downloadPack = () => {
    const html = packHtml({ exam, issuer, issuerName, reveals: x.reveals, witnesses: x.witnesses, times: x.times, verdicts: x.verdicts, deadlineMs: x.deadlineMs, pasted: sealed ? [] : pasted, paper: x.paper, keys: x.keys, custody: x.custody, suspects, partial: !!x.cursor, madeAtMs: now, site: "https://mohar.live", explorer: EXPLORER, rpc: RPC })
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }))
    const a = document.createElement("a")
    a.href = url
    a.download = `mohar-evidence-${exam.examId.replace(/[^A-Za-z0-9._-]+/g, "_")}.html`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
  // chain of custody: who could have been the source of the earliest report that held the paper
  const firstHit = [...leaks, ...caught].map((r) => r.v!).sort((a, b) => a.witnessedAtMs - b.witnessedAtMs)[0]
  const hitSources = firstHit ? sourceOf(firstHit, x.paper) : []
  const sourceSets = hitSources.map((s) => s.set)
  const custodyOpen = x.custody.some((h) => h.sealed)
  const suspects = firstHit && custodyOpen ? narrowCustody(x.custody, (row) => x.times.get(row.createdAt), firstHit.witnessedAtMs, sourceSets) : []
  const possible = suspects.filter((s) => s.state === "possible").length
  // the answer key: sealed with the paper, published later, and every published answer checked against its seal
  const keyed = x.paper.filter((q) => q.keySealed)
  const answered = keyed.filter((q) => q.answer)
  const keyChanged = answered.filter((q) => !q.answer!.sealed).length
  const keyNote = !keyed.length ? "" : !answered.length ? t("exam.keyWaiting", { n: keyed.length }) : keyChanged ? t("exam.keyChanged", { n: keyChanged, total: answered.length }) : t("exam.keyOk", { n: answered.length })
  const timeStr = fmtDateTime(exam.opensAtMs)
  // until every witness has a verdict, saying "nobody leaked it" could be wrong, so say we are still checking
  const judging = x.hasPaper && rows.some((r) => !r.v)
  const meaning = sealed
    ? !opened
      ? t("mean.upcoming", { time: timeStr })
      : !x.hasPaper
        ? t("mean.awaiting")
        : judging && !firstLeak
          ? t("mean.judging")
          : firstLeak?.v
          ? t("mean.leak", { n: uniqueQuestions(firstLeak.v.matches), t: fmtDuration(firstLeak.v.deadlineMs - firstLeak.v.witnessedAtMs) })
          : caught.length
            ? t("mean.caught", { n: caught.length })
            : t("mean.clean")
    : !opened
      ? t("mean.openUpcoming", { time: timeStr })
      : x.hasPaper
        ? judging
          ? t("mean.judging")
          : t("mean.openChecked", { n: counts.leak })
        : t("mean.openAfter")

  const status = !sealed ? (
    <Tag tone="info" dot>
      {t("exam.status.open")}
    </Tag>
  ) : !opened ? (
    <Tag tone="info" dot>
      {t("exam.status.accepting")}
    </Tag>
  ) : x.hasPaper ? (
    <Tag dot>{t("exam.status.revealed")}</Tag>
  ) : (
    <Tag tone="warn" dot>
      {t("exam.status.awaiting")}
    </Tag>
  )

  return (
    <div className={tech ? "show-tech" : ""}>
      <BackLink href={homeHref} />

      <header className="exam-head" data-tour="exam-head">
        <div className="grow">
          <div className="exam-meta">
            {status}
            <span className="muted small">
              {exam.shift ? `Shift ${exam.shift} · ` : ""}
              <code>{exam.examId}</code> <CopyButton value={exam.examId} label="Copy exam ID" />
            </span>
          </div>
          <h1>{shownTitle(exam.title, opened)}</h1>
          <p className="muted">
            {opened ? t("exam.opened") : t("exam.opens")} <b className="ink">{timeStr}</b>
          </p>
          {!opened ? <Countdown opensAtMs={exam.opensAtMs} now={now} /> : sealed && !x.hasPaper && <p className="bell bell-started"><i aria-hidden="true" /> {t("exam.bell.started", { t: fmtDuration(now - exam.opensAtMs) })}</p>}
        </div>
        <div className="head-actions">
          <label className="switch">
            <input type="checkbox" checked={tech} onChange={(e) => setTech(e.target.checked)} />
            <span className="switch-ui" aria-hidden />
            {t("exam.tech")}
          </label>
          {opened && (x.witnesses.length > 0 || x.hasPaper) && (
            <button className="btn btn-secondary btn-lg" onClick={downloadPack} disabled={rows.some((r) => !r.v)} title={t("exam.packHint")} data-testid="evidence-pack">
              <FileDown size={18} /> {t("exam.pack")}
            </button>
          )}
          <button className={`btn ${opened ? "btn-secondary" : "btn-primary"} btn-lg`} onClick={() => setWitnessOpen(true)} data-tour="witness-btn">
            <Fingerprint size={18} /> {t("exam.witness")}
          </button>
        </div>
      </header>

      <section className={`meaning ${firstLeak ? "meaning-leak" : ""}`} data-tour="meaning">
        <div className="grow">
          <div className="meaning-k">{firstLeak ? t("hero.app.caught") : t("exam.meaning")}</div>
          <p>{meaning}</p>
        </div>
        {firstLeak && (
          <LacSeal size={120} className="meaning-seal" label={t("hero.app.sealLabel")} />
        )}
        {firstLeak && (
          <button className="btn btn-sm btn-danger" onClick={() => setPicked(firstLeak.w.key)}>
            {t("exam.viewEvidence")}
          </button>
        )}
      </section>

      <section className="stats" data-tour="stats">
        {sealed ? (
          <Stat label={t("exam.stat.seal")} value={exam.sets.length} hint={issuerName} />
        ) : (
          <Stat label={t("exam.stat.entry")} value={<span className="stat-addr">{exam.creator.slice(0, 6)}…{exam.creator.slice(-4)}</span>} hint={t("exam.status.open")} />
        )}
        <Stat
          label={t("exam.stat.witnesses")}
          value={
            <span key={x.witnesses.length} className={baseCount !== undefined && x.witnesses.length > baseCount ? "stat-bump" : undefined}>
              {x.witnesses.length + (x.cursor ? "+" : "")}
            </span>
          } hint={`${counts.before} ${t("exam.stat.before")} · ${counts.late} ${t("exam.stat.after")}`} />
        {sealed ? (
          <Stat label={t("exam.stat.integrity")} value={x.hasPaper ? `${integrity}/${x.paper.length}` : "—"} hint={x.hasPaper ? (integrity === x.paper.length ? t("exam.stat.allMatch") : t("exam.stat.someDont")) : t("exam.status.awaiting")} />
        ) : (
          <Stat label={t("exam.filter.leak")} value={x.hasPaper ? counts.leak : "—"} hint={x.hasPaper ? "" : t("exam.check")} />
        )}
        {sealed ? <Stat label={t("exam.stat.forged")} value={exam.forged.length} /> : <Stat label={t("exam.filter.late")} value={counts.late} />}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>{t("exam.timeline")}</h2>
          <span className="muted small">{t("exam.timelineHint")}</span>
        </div>
        <Timeline
          startMs={startMs !== undefined && Number.isFinite(startMs) ? startMs : undefined}
          startLabel={sealed ? t("how.1.t") : t("exam.stat.entry")}
          official={sealed}
          opensAtMs={exam.opensAtMs}
          deadlineMs={x.deadlineMs}
          revealMs={x.revealMs}
          now={now}
          onPick={setPicked}
          points={rows.flatMap((r) => (r.v ? [{ key: r.w.key, ms: r.v.witnessedAtMs, tone: r.d.tone, label: r.d.short }] : []))}
        />
      </section>

      {!sealed && opened && (
        <section className="card" data-tour="check">
          <div className="card-head">
            <h2>
              {t("exam.check")}
            </h2>
          </div>
          <p className="muted small">{t("exam.checkHint")}</p>
          <textarea rows={5} value={pasteText} aria-label={t("exam.check")} onChange={(e) => setPasteText(e.target.value)} placeholder={"1. …\n2. …"} />
          <div className="row-gap" style={{ marginTop: 10 }}>
            <button className="btn btn-primary btn-sm" disabled={!pasteText.trim()} onClick={() => setPasteApplied(pasteText)}>
              {t("exam.checkBtn")}
            </button>
            {pasteApplied && (
              <button className="btn btn-ghost btn-sm" onClick={() => (setPasteApplied(""), setPasteText(""))}>
                {t("exam.checkClear")}
              </button>
            )}
          </div>
        </section>
      )}

      <div className="split">
        <div className="side">
          <section className="card" data-tour="witnesses">
            <div className="card-head">
              <h2>{t("exam.witnesses")}</h2>
              {rows.length >= 6 && (
              <div className="seg seg-sm" role="tablist">
                {(
                  [
                    ["all", t("exam.filter.all"), rows.length],
                    ["leak", t("exam.filter.leak"), counts.leak],
                    ["before", t("exam.filter.before"), counts.before],
                    ["late", t("exam.filter.late"), counts.late],
                  ] as const
                ).map(([k, label, n]) => (
                  <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>
                    {label} {n}
                  </button>
                ))}
              </div>
              )}
            </div>
            {rows.length === 0 ? (
              <Empty title={t("exam.noWitnesses")}>
                {!opened && t("exam.noWitnessesHint")}
              </Empty>
            ) : (
              <ul className="wlist">
                {filtered.map(({ w, v, d, n }) => (
                  <li key={w.key}>
                    <button className={`wrow ${d.kind === "leak" ? "wrow-leak" : ""} ${arrived.has(w.key) ? "wrow-new" : ""}`} onClick={() => setPicked(w.key)} data-tour={`w-${d.kind}`}>
                      <span className={`wdot tone-${d.tone}`} />
                      <span className="grow">
                        <span className="wtitle">{d.title}</span>
                        <span className="muted small">
                          {n === 1 ? t("exam.nQ1") : t("exam.nQs", { n })} · {v ? `${fmtTime(v.witnessedAtMs)} · ${fmtDuration(Math.abs(v.deadlineMs - v.witnessedAtMs))} ${v.before ? t("v.before") : t("v.after")}` : "…"}
                          <span className="tech-only"> · {w.creator.slice(0, 6)}…{w.creator.slice(-4)} · #{String(w.createdAt)}</span>
                        </span>
                      </span>
                      <Tag tone={d.tone}>{d.short}</Tag>
                      <ChevronRight size={16} className="muted hide-sm" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {x.cursor && (
              <button className="btn btn-secondary btn-block" onClick={x.loadMore} disabled={x.loadingMore}>
                {t("exam.loadMore")}
              </button>
            )}
          </section>
            <section className="card" data-tour="live">
              <div className="card-head">
                <h2>
                  {t("exam.live")}
                </h2>
                <span className={`live live-${x.live}`}>
                  <i /> {x.live === "down" ? t("exam.liveOff") : t("exam.liveOn")}
                </span>
              </div>
              {x.feed.length === 0 ? (
                <p className="muted small">{t("exam.liveHint")}</p>
              ) : (
                <ul className="feed">
                  {x.feed.map((f) => (
                    <li key={f.id} className="feed-in">
                      <span className={`feed-dot ${f.kind}`} />
                      <span className="grow">{f.kind === "witness" ? `${t("exam.witness")} · ${f.who.slice(0, 6)}…` : t("ev.kept")}</span>
                      <a href={f.href} target="_blank" rel="noreferrer" className="muted small">
                        {fmtTime(f.at)} ↗
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>
        </div>

        <aside className="side">
          {sealed ? (
            <section className="card" data-tour="seal">
              <div className="card-head">
                <h2>{t("exam.seal")}</h2>
                <Tag tone="good" dot>
                  {t("exam.verified")}
                </Tag>
              </div>
              <p className="muted small">
                {t("exam.sealNote")}{" "}
                <span className={`trust-${source}`}>{source === "domain" ? t("trust.domain").replace("{domain}", domain ?? "") : source === "link" ? t("trust.link") : t("trust.registry")}</span>
              </p>
              <p className="small tech-only">
                <Mono value={issuer} kind="address" /> {issuerName}
              </p>
              <ul className="sets">
                {exam.sets.map((s) => (
                  <li key={s.key}>
                    <div className="set-top">
                      <b>Set {String(s.attrs.set_code)}</b>
                      <span className="muted small">
                        {String(s.attrs.n_q)} Q{s.attrs.n_key ? ` · ${t("exam.keySealed")}` : ""}
                      </span>
                      <span className="grow" />
                      <Tag tone={sameAddr(s.owner, BURN) ? "good" : "warn"}>{t("exam.undeletable")}</Tag>
                    </div>
                    <div className="muted small">
                      {x.times.get(s.createdAt) ? fmtRelative(x.times.get(s.createdAt)!, now) : "…"}
                      <span className="tech-only">
                        {" "}
                        · #{String(s.createdAt)} · <Mono value={s.key} kind="entity" head={8} tail={4} />
                      </span>
                    </div>
                    <KeepAlive row={s} msLeft={msUntilBlock(s.expiresAt)} onDone={x.reload} compact />
                  </li>
                ))}
              </ul>
              {exam.forged.length > 0 && (
                <details className="forged" open={forgedOpen} onToggle={(e) => setForgedOpen((e.target as HTMLDetailsElement).open)} data-tour="forged">
                  <summary>
                    {t("exam.forgedTitle", { n: exam.forged.length })}
                  </summary>
                  <p className="muted small">{t("exam.forgedNote")}</p>
                  {exam.forged.map((f) => (
                    <div key={f.key} className="small forged-row">
                      Set {String(f.attrs.set_code)} · <Mono value={f.creator} kind="address" />
                    </div>
                  ))}
                </details>
              )}
            </section>
          ) : (
            <section className="card" data-tour="seal">
              <div className="card-head">
                <h2>{t("exam.entry")}</h2>
              </div>
              <p className="muted small">{t("exam.entryNote")}</p>
              <dl className="kv kv-tight">
                <dt>{t("exam.stat.entry")}</dt>
                <dd>
                  <Mono value={exam.creator} kind="address" />
                </dd>
                <dt>{t("exam.opens")}</dt>
                <dd>{timeStr}</dd>
                {exam.notice && (
                  <>
                    <dt>{t("exam.notice")}</dt>
                    <dd>
                      <a href={exam.notice} target="_blank" rel="noreferrer nofollow">
                        {new URL(exam.notice).hostname} ↗
                      </a>
                    </dd>
                  </>
                )}
              </dl>
              {exam.conflicts.length > 0 && (
                <details className="conflicts">
                  <summary className="small warn-text">
                    {t("exam.conflicts", { n: exam.conflicts.length })}
                  </summary>
                  <p className="muted small">{t("exam.conflictsWhy")}</p>
                  <ul>
                    {exam.conflicts.map((c) => {
                      const claimed = Number(c.attrs.opens_at_ms)
                      const at = x.times.get(c.createdAt)
                      return (
                        <li key={c.key} className="small">
                          <Mono value={c.creator} kind="address" /> · {t("exam.conflictAdded")} {at ? fmtDateTime(at) : "…"}
                          <br />
                          {t("exam.conflictClaims")} <b>{fmtDateTime(claimed)}</b>
                          {claimed !== exam.opensAtMs && <Tag tone="warn">{fmtDuration(Math.abs(claimed - exam.opensAtMs))} {claimed > exam.opensAtMs ? t("exam.conflictLater") : t("exam.conflictEarlier")}</Tag>}
                        </li>
                      )
                    })}
                  </ul>
                </details>
              )}
              <KeepAlive row={exam.sets[0]} msLeft={msUntilBlock(exam.sets[0].expiresAt)} onDone={x.reload} compact />
            </section>
          )}

        </aside>
      </div>

      {sealed && x.hasPaper && (
        <section className="card" data-tour="paper">
          <div className="card-head">
            <h2>
              {t("exam.paper")}
            </h2>
            <span className="muted small">
              {revealTxs > 1 ? t("exam.paperNoteSplit", { n: revealTxs }) : t("exam.paperNote")}
              {x.revealMs ? ` · ${fmtTime(x.revealMs)}` : ""}
              <span className="tech-only"> · #{String(firstRevealBlock)}</span>
            </span>
          </div>
          {keyNote && <p className={`small ${keyChanged ? "bad" : "muted"}`} data-testid="key-note">{keyNote}</p>}
          <div className="paper">
            {paperRows.map(({ q, hits }, i) => {
              return (
                <div key={`${q.set}${q.index}`} className={`pq ${hits ? "hit" : ""}`} style={{ animationDelay: `${Math.min(i, 20) * (liveReveal ? 0.08 : 0.04)}s` }}>
                  <span className="pq-n">
                    {q.set}-Q{q.index}
                  </span>
                  <span className="grow">
                    {q.text}
                    {q.answer && (
                      <span className="pq-ans">
                        {t("exam.answer")} <b>{q.answer.text}</b>
                      </span>
                    )}
                  </span>
                  {q.label && <Tag>{q.label}</Tag>}
                  {q.answer && <Tag tone={q.answer.sealed ? "good" : "danger"}>{q.answer.sealed ? t("exam.answerSealed") : t("exam.answerChanged")}</Tag>}
                  {q.withdrawn && <Tag tone="warn">{t("exam.withdrawn")}</Tag>}
                  {hits > 0 && (
                    <Tag tone="danger">
                      {t("exam.heldEarly")} {hits}
                    </Tag>
                  )}
                  {!q.sealed && <CircleX size={16} className="bad" aria-label="doesn't match seal" />}
                </div>
              )
            })}
          </div>
          {paperRows.length < x.paper.length && (
            <button className="btn btn-ghost btn-sm paper-more" onClick={() => setShowAllPaper(true)}>
              {t("exam.paperAll", { n: x.paper.length })}
            </button>
          )}
        </section>
      )}

      {sealed && x.custody.length > 0 && (
        <section className="card" data-testid="custody">
          <div className="card-head">
            <h2>{t("cust.title")}</h2>
            <span className="muted small">{custodyOpen ? t("cust.opened") : t("cust.sealed", { n: x.custody.length })}</span>
          </div>
          {suspects.length > 0 && (
            <p className="small">
              <b>{t("cust.narrow", { n: possible, total: suspects.length })}</b> {t("cust.limit")}
            </p>
          )}
          <div className="paper">
            {x.custody.map((h) => {
              const at = x.times.get(h.row.createdAt)
              const s = suspects.find((v) => v.step === h.step)
              return (
                <div key={h.step} className={`pq ${s?.state === "possible" ? "hit" : ""}`}>
                  <span className="pq-n">{h.step}</span>
                  <span className="grow">
                    {h.sealed ? h.holder : custodyOpen ? t("cust.bad") : t("cust.hidden")}
                    <span className="pq-ans">
                      {at ? fmtDateTime(at) : "…"}
                      {h.sealed && ` · ${h.sets!.join(", ")}`}
                      <span className="tech-only"> · #{String(h.row.createdAt)}</span>
                    </span>
                  </span>
                  {s && <Tag tone={s.state === "possible" ? "danger" : s.state === "unverified" ? "warn" : "good"}>{t(`cust.${s.state}`)}</Tag>}
                </div>
              )
            })}
          </div>
        </section>
      )}

      <details className="card verify-card" data-tour="verify">
        <summary>
          {t("exam.verify")}
        </summary>
        <p className="muted small">{t("exam.verifyHint")}</p>
        <div className="verify">
          <div className="verify-row">
            <div className="row-between">
              <b className="small">check.html</b>
              <a className="btn btn-ghost btn-sm" href={`check.html?exam=${encodeURIComponent(examId)}`} target="_blank" rel="noopener">
                {t("exam.checker")}
              </a>
            </div>
            <p className="muted small">{t("exam.checkerHint")}</p>
          </div>
          {(sealed ? (["commits", "reveals", "witnesses"] as const) : (["openExam", "witnesses"] as const)).map((k) => {
            const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "arkiv_query", params: [QUERIES[k](examId), { select: { key: true, creator: true, createdAt: true, attributes: true, payload: true } }] })
            const cmd = `curl -s ${RPC} -H 'content-type: application/json' -d '${body.replace(/'/g, "'\\''")}'`
            return (
              <div key={k} className="verify-row">
                <div className="row-between">
                  <b className="small">{k}</b>
                  <CopyButton value={cmd} label="Copy command" />
                </div>
                <pre className="code">{cmd}</pre>
              </div>
            )
          })}
          <div className="verify-row">
            <div className="row-between">
              <b className="small">mohar-verify</b>
              <CopyButton value={`npx mohar-verify ${examId}`} label="Copy command" />
            </div>
            <pre className="code">npx mohar-verify {examId}</pre>
          </div>
        </div>
      </details>

      {witnessOpen && (
        <WitnessSheet key={prefill ?? "manual"} open onClose={() => (setWitnessOpen(false), setPrefill(undefined))} examId={exam.examId} examTitle={shownTitle(exam.title, opened)} deadlineMs={x.deadlineMs} onSealed={x.reload} prefill={prefill} />
      )}
      <EvidenceDrawer
        row={pickedRow?.w}
        verdict={pickedRow?.v}
        hasPaper={x.hasPaper}
        sources={pickedRow?.v ? sourceOf(pickedRow.v, x.paper) : undefined}
        examTitle={shownTitle(exam.title, opened)}
        msLeft={pickedRow ? msUntilBlock(pickedRow.w.expiresAt) : NaN}
        onClose={() => {
          setPicked(undefined)
          const url = new URL(location.href)
          if (url.searchParams.has("w")) {
            url.searchParams.delete("w")
            history.replaceState(null, "", url)
          }
        }}
        onChanged={x.reload}
      />
    </div>
  )
}

// The time to the bell, ticking every second; only the seconds move.
function Countdown({ opensAtMs, now }: { opensAtMs: number; now: number }) {
  const { t } = useT()
  const s = Math.max(0, Math.floor((opensAtMs - now) / 1000))
  const parts = [
    ["d", Math.floor(s / 86400)],
    ["h", Math.floor((s % 86400) / 3600)],
    ["m", Math.floor((s % 3600) / 60)],
    ["s", s % 60],
  ] as const
  return (
    <p className="bell" role="timer" aria-label={`${t("exam.bell.opens")} ${fmtDuration(opensAtMs - now)}`}>
      <span className="bell-k">{t("exam.bell.opens")}</span>
      {parts
        .filter(([u]) => u !== "d" || parts[0][1] > 0)
        .map(([u, v]) => (
          <span className="bell-seg" key={u} aria-hidden="true">
            <b key={u === "s" ? v : u} className={u === "s" ? "bell-tick" : undefined}>
              {String(v).padStart(2, "0")}
            </b>
            <small>{t(`exam.bell.${u}`)}</small>
          </span>
        ))}
    </p>
  )
}

function BackLink({ href }: { href: string }) {
  const { t } = useT()
  return (
    <a className="back" href={href}>
      <ArrowLeft size={16} /> {t("exam.back")}
    </a>
  )
}

function ExamSkeleton({ homeHref }: { homeHref: string }) {
  return (
    <>
      <BackLink href={homeHref} />
      <div className="exam-head">
        <div className="grow stack-xs">
          <Skeleton w={140} h={22} r={999} />
          <Skeleton w="60%" h={34} />
          <Skeleton w="40%" h={14} />
        </div>
      </div>
      <Skeleton h={64} r={14} />
      <section className="stats" style={{ marginTop: 16 }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="stat">
            <Skeleton w="50%" h={12} />
            <Skeleton w="40%" h={26} />
          </div>
        ))}
      </section>
      <div className="card">
        <Skeleton h={140} r={10} />
      </div>
    </>
  )
}
