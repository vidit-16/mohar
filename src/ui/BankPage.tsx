import { ArrowLeft, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import type { Address } from "viem"
import { useChain } from "../hooks/useChain"
import { useT } from "../i18n"
import { verifyBank } from "../lib/bankChain"
import { liveClient } from "../lib/mohar"
import { errText, EXPLORER, fmtDateTime, fmtDuration } from "./format"
import { Empty, Spinner, Tag } from "./primitives"

// DRAFT: the public page for a paper picked from a sealed question bank (see lib/bank.ts). Open it with ?bank=EXAM-ID.
type Result = Awaited<ReturnType<typeof verifyBank>>

export function BankPage({ examId, issuer, homeHref }: { examId: string; issuer: Address; homeHref: string }) {
  const { t } = useT()
  const { msUntilBlock } = useChain()
  const [result, setResult] = useState<Result>()
  const [error, setError] = useState<string>()
  const [round, setRound] = useState(0)
  const [done, setDone] = useState(-1)
  const busy = done !== round
  const load = useCallback(() => setRound((n) => n + 1), [])

  useEffect(() => {
    let live = true
    verifyBank(liveClient(), examId, issuer)
      .then((r) => {
        if (!live) return
        setResult(r)
        setError(undefined)
      })
      .catch((e: unknown) => live && setError(errText(e)))
      .finally(() => live && setDone(round))
    return () => {
      live = false
    }
  }, [examId, issuer, round])

  // a moment after the pick block is due, look again: the page turns from "nobody knows" to "this is the paper" by itself
  useEffect(() => {
    if (result?.state !== "waiting" || result.pickBlock === undefined) return
    const ms = msUntilBlock(result.pickBlock)
    if (!Number.isFinite(ms)) return
    const id = setTimeout(load, Math.max(ms, 0) + 4000)
    return () => clearTimeout(id)
  }, [result, msUntilBlock, load])

  const head = (
    <>
      <a className="back" href={homeHref}>
        <ArrowLeft size={16} /> {t("exam.back")}
      </a>
      <header className="exam-head">
        <div className="grow">
          <h1>{t("bank.title")}</h1>
          <p className="muted">{t("bank.lead")}</p>
        </div>
      </header>
    </>
  )
  if (error && !result)
    return (
      <div className="issuer" data-testid="bank">
        {head}
        <Empty title={t("bank.failed")}>
          <p className="muted small">{error}</p>
          <button className="btn" onClick={load}>
            {t("bank.again")}
          </button>
        </Empty>
      </div>
    )
  if (!result)
    return (
      <div className="issuer" data-testid="bank">
        {head}
        <Empty icon={<Spinner size={22} />} title="" />
      </div>
    )
  if (!result.commits.length)
    return (
      <div className="issuer" data-testid="bank">
        {head}
        <Empty title={t("bank.none")} />
      </div>
    )

  const title = (result.commits[0].json as { title?: string } | null)?.title ?? examId
  const pickBlock = result.pickBlock!
  const again = (
    <button className="btn" onClick={load} disabled={busy}>
      {busy ? <Spinner /> : <RefreshCw size={15} />} {t("bank.again")}
    </button>
  )

  if (result.state === "waiting") {
    const ms = msUntilBlock(pickBlock)
    return (
      <div className="issuer" data-testid="bank">
        {head}
        <section className="card stack" data-testid="bank-state" data-state="waiting">
          <div className="card-head">
            <h2>{title}</h2>
            <Tag tone="info" dot>
              {t("bank.wait.tag")}
            </Tag>
          </div>
          <p>
            <b>{t("bank.wait.title")}</b> {t("bank.wait.body", { block: String(pickBlock), eta: Number.isFinite(ms) && ms > 0 ? fmtDuration(ms) : t("bank.wait.soon") })}
          </p>
          <div className="paper">
            {result.commits.map((c) => (
              <div key={c.key} className="pq">
                <span className="pq-n">{String(c.attrs.section)}</span>
                <span className="grow">{t("bank.section", { pick: String(c.attrs.pick), n: String(c.attrs.n_q) })}</span>
                <Tag tone="seal">{t("bank.sealedTag")}</Tag>
              </div>
            ))}
          </div>
          <p className="muted small">{t("bank.limit")}</p>
        </section>
      </div>
    )
  }

  const opened = result.reveals.length > 0
  const state = !opened ? "picked" : result.ok ? "ok" : "bad"
  return (
    <div className="issuer" data-testid="bank">
      {head}
      <section className="card stack" data-testid="bank-state" data-state={state}>
        <div className="card-head">
          <h2>{title}</h2>
          <Tag tone={state === "ok" ? "good" : state === "bad" ? "danger" : "info"} dot>
            {t(`bank.${state}.tag` as const)}
          </Tag>
        </div>
        <p>
          <b>{t(`bank.${state}.title` as const)}</b> {t(`bank.${state}.body` as const, { block: String(pickBlock) })}
        </p>
        <p className="muted small">
          {t("bank.hash")}:{" "}
          <a href={`${EXPLORER}/block/${String(pickBlock)}`} target="_blank" rel="noreferrer">
            <code>{result.blockHash}</code>
          </a>
        </p>
        {again}
      </section>

      {result.sections.map((s) => {
        const missing = s.expected.filter((i) => !s.revealed.includes(i))
        return (
          <section key={s.name} className="card" data-testid="bank-section">
            <div className="card-head">
              <h2>{s.name}</h2>
              <span className="muted small">{t("bank.section", { pick: String(s.pick), n: String(s.bankSize) })}</span>
            </div>
            {!opened || !result.reveals.some((r) => r.attrs.section === s.name) ? (
              <p className="small">{t("bank.unopened", { list: s.expected.map((i) => i + 1).join(", ") })}</p>
            ) : (
              <>
                {!s.ordered && (
                  <p className="small">
                    <Tag tone="danger">{t("bank.sec.late")}</Tag>
                  </p>
                )}
                {missing.length > 0 && (
                  <p className="small">
                    <Tag tone="danger">{t("bank.sec.missing", { list: missing.map((i) => i + 1).join(", ") })}</Tag>
                  </p>
                )}
                <div className="paper">
                  {result.paper
                    .filter((q) => q.set === s.name)
                    .map((q) => {
                      const picked = s.expected.includes(q.index - 1)
                      return (
                        <div key={q.index} className={`pq ${q.sealed ? "" : "hit"}`}>
                          <span className="pq-n">{q.index}</span>
                          <span className="grow">{q.text}</span>
                          <Tag tone={q.sealed ? "good" : "danger"}>{q.sealed ? t("bank.tag.ok") : !picked ? t("bank.tag.wrong") : t("bank.tag.swap")}</Tag>
                        </div>
                      )
                    })}
                </div>
              </>
            )}
          </section>
        )
      })}
      {opened && (
        <section className="card" data-testid="bank-reports">
          <div className="card-head">
            <h2>{t("bank.rep.title")}</h2>
            <span className="muted small">{t("bank.rep.count", { n: result.reportCount })}</span>
          </div>
          {result.reports.length === 0 ? (
            <p className="small muted">{t("bank.rep.none")}</p>
          ) : (
            <div className="paper">
              {result.reports.map((v, i) => (
                <div key={v.witness.key} className={`pq ${v.before ? "hit" : ""}`}>
                  <span className="pq-n">{i + 1}</span>
                  <span className="grow">
                    {t("bank.rep.held", { n: v.matches.length, total: result.paper.filter((q) => q.sealed).length })}
                    <span className="pq-ans">
                      {fmtDateTime(v.witnessedAtMs)}
                      <span className="tech-only"> · #{String(v.witness.createdAt)}</span>
                    </span>
                  </span>
                  <Tag tone={v.before ? "danger" : "neutral"}>{v.beforePick ? t("bank.rep.prepick") : v.before ? t("bank.rep.early") : t("bank.rep.late")}</Tag>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      <p className="muted small">
        {t("bank.limit")} {t("bank.recheck")} <code>node verify/bank.mjs {examId}</code>
      </p>
    </div>
  )
}
