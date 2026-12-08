import type { useT } from "../i18n"
import { matchKind, type Verdict } from "../lib/mohar"
import type { Tone } from "./primitives"

export type VerdictView = { tone: Tone; title: string; short: string; explain: string; kind: "checking" | "late" | "wait" | "leak" | "caught" | "fake" }

export function describe(t: ReturnType<typeof useT>["t"], v: Verdict | undefined, hasPaper: boolean, total: number): VerdictView {
  if (!v) return { kind: "checking", tone: "neutral", title: t("v.checking"), short: "…", explain: "" }
  if (!v.before) return { kind: "late", tone: "warn", title: t("v.late.t"), short: t("v.late.s"), explain: t("v.late.d") }
  const near = v.near.length > 0 ? ` ${t("v.near.d", { n: v.near.length })}` : ""
  if (!hasPaper) return { kind: "wait", tone: "info", title: t("v.wait.t"), short: t("v.wait.s"), explain: t("v.wait.d") }
  // every match is on a paper the exam body withdrew: a real leak, caught before anyone sat it
  if (hasPaper && matchKind(v) === "caught")
    return { kind: "caught", tone: "warn", title: t("v.caught.t", { n: v.matches.length }), short: `${t("v.caught.s")} · ${v.matches.length}/${total}`, explain: t("v.caught.d") + near }
  if (v.matches.length > 0)
    return { kind: "leak", tone: "danger", title: t("v.leak.t", { n: v.matches.length }), short: `${t("v.leak.s")} · ${v.matches.length}/${total}`, explain: t("v.leak.d") + near }
  return { kind: "fake", tone: "good", title: t("v.fake.t"), short: `${t("v.fake.s")} · 0/${total}`, explain: t("v.fake.d") }
}
