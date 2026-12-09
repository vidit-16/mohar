import type { Page } from "@playwright/test"
import { expect, test } from "./fixtures"

const HELD = "/?exam=DSPSC-PRE26-10170937"
const UPCOMING = "/?exam=DSPSC-PRE26-U10170941"
const OPEN = "/?exam=open-demo-mock-test-open-exam-e96c10"
const LEAK_WITNESS = "0x518da20dea6de595ad70e631b9263b6d154ad18f235e77c0869be83fc7429d6a"

const errors = new WeakMap<Page, string[]>()
test.beforeEach(async ({ page }) => {
  const list: string[] = []
  errors.set(page, list)
  page.on("pageerror", (e) => list.push(e.message))
  // a rate-limited socket handshake is the network pushing back on parallel test workers, and the OCR engine
  // prints tuning notices for its Hindi model; neither is an app error
  page.on("console", (m) => m.type() === "error" && !/WebSocket connection to .* 429|^Warning: Parameter not found/.test(m.text()) && list.push(m.text()))
  // start every test from defaults once, without undoing choices a test makes before a reload
  await page.addInitScript(() => {
    if (sessionStorage.getItem("e2e.fresh")) return
    sessionStorage.setItem("e2e.fresh", "1")
    localStorage.setItem("mohar.lang", "en")
    localStorage.removeItem("mohar.theme")
  })
})
test.afterEach(async ({ page }) => {
  expect(errors.get(page), "console errors").toEqual([])
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow, "horizontal overflow").toBeLessThanOrEqual(0)
})

test("landing shows the pitch, the seal and live exams", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Prove who had the paper")
  await expect(page.getByRole("img", { name: "Mohar seal" })).toBeVisible()
  await expect(page.getByRole("link", { name: /See a leak get caught/ })).toBeVisible()
  await expect(page.locator(".exam-row").nth(1)).toBeVisible()
  await page.getByRole("tab", { name: /Open exams/ }).click()
  await expect(page.getByText("Demo Mock Test, Open Exam")).toBeVisible()
  await expect(page.locator(".net code")).toHaveText(/#\d+/, { timeout: 30_000 }).catch(async () => {
    // on phones the block number is hidden and only the status dot shows
    await expect(page.locator(".net i")).toBeVisible()
  })
})

test("language and theme switch and stick", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "हिं" }).click()
  await expect(page.getByRole("heading", { level: 1 })).toContainText("पेपर")
  await page.getByRole("button", { name: /Switch to (light|dark) mode/ }).click()
  const theme = await page.evaluate(() => document.documentElement.dataset.theme)
  await page.reload()
  await expect(page.getByRole("heading", { level: 1 })).toContainText("पेपर")
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme)
})

test("held exam shows the leak, the seal check and the forged seal", async ({ page }) => {
  await page.goto(HELD)
  await expect(page.locator(".meaning")).toContainText("3 real questions")
  await expect(page.locator(".stat").nth(2)).toContainText("10/10")
  await expect(page.locator(".stat").nth(3)).toContainText("1")
  await expect(page.locator(".tl-dot")).toHaveCount(2)
  await expect(page.locator(".pq.hit")).toHaveCount(3)
  await expect(page.locator(".live")).toContainText("Connected")
  await page.getByRole("button", { name: "View evidence" }).click()
  const drawer = page.getByRole("dialog", { name: "Witness evidence" })
  await expect(drawer).toContainText("Held 3 real questions before the exam")
  await expect(drawer.locator(".match-list li")).toHaveCount(3)
  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
})

test("a shared evidence link opens the drawer directly", async ({ page }) => {
  await page.goto(`${HELD}&w=${LEAK_WITNESS}`)
  await expect(page.getByRole("dialog", { name: "Witness evidence" })).toContainText("A-Q2")
})

test("technical details toggle reveals chain data", async ({ page }) => {
  await page.goto(HELD)
  await expect(page.locator(".wrow").first()).toBeVisible()
  await expect(page.locator(".tech-only").first()).toBeHidden()
  await page.getByText("Technical details").click()
  await expect(page.locator(".wrow .tech-only").first()).toContainText("#")
})

test("witness sheet hashes on the device before anything is sent", async ({ page }) => {
  await page.goto(UPCOMING)
  await page.getByRole("button", { name: "Witness a leak" }).click()
  await page.getByRole("dialog").locator("textarea").fill("Q1. Which river is known as the Dakshin Ganga?\nQ2. Something made up")
  await expect(page.getByText("2 questions found")).toBeVisible()
  await expect(page.getByRole("button", { name: "Seal 2 fingerprints" })).toBeVisible()
  await page.getByText("What gets sealed").click()
  await expect(page.locator(".hash-list li")).toHaveCount(2)
  await expect(page.locator(".hash-list code").first()).toHaveText(/^0x[0-9a-f]{16}…$/)
  await expect(page.locator(".wallet-card")).toBeVisible()
})

test("a photo of the paper is read on the device into the witness box", async ({ page }) => {
  await page.goto(UPCOMING)
  await page.getByRole("button", { name: "Witness a leak" }).click()
  const png = await page.evaluate(async () => {
    const c = document.createElement("canvas")
    c.width = 1400
    c.height = 300
    const g = c.getContext("2d")!
    g.fillStyle = "#fff"
    g.fillRect(0, 0, c.width, c.height)
    g.fillStyle = "#111"
    g.font = "36px Arial"
    g.fillText("Q1. Which river is known as the Dakshin Ganga?", 50, 100)
    g.fillText("प्रश्न 2. भारत की राजधानी क्या है?", 50, 210)
    return c.toDataURL("image/png").split(",")[1]
  })
  await page.locator('input[type="file"][accept="image/*"]').setInputFiles({ name: "leak.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") })
  const box = page.getByRole("dialog").locator("textarea")
  await expect(box).toHaveValue(/Dakshin Ganga/, { timeout: 60_000 })
  await expect(box).toHaveValue(/राजधानी/)
  await expect(page.getByText("2 questions found")).toBeVisible()
})

test("try it turns a question into its fingerprint as you type, ignoring numbering and case", async ({ page }) => {
  await page.goto("/#how")
  const box = page.getByLabel("Type any question")
  const fp = page.locator(".try-fp")
  await box.fill("Q4) Which river is known as the DAKSHIN GANGA?")
  await expect(fp).toHaveText(/^0x[0-9a-f]{64}$/)
  const first = await fp.textContent()
  await box.fill("4. which river is known as the dakshin ganga")
  await expect(fp).toHaveText(first!)
  await box.fill("A different question")
  await expect(fp).not.toHaveText(first!)
})

test("the exam list says what happened at each exam", async ({ page }) => {
  await page.goto("/#exams")
  const row = page.locator(".exam-row", { hasText: "Demo State PSC Prelims 2026, Shift 1" })
  // outcomes load when the list scrolls into view, as a visitor would bring it
  await row.scrollIntoViewIfNeeded()
  await expect(row.locator(".tag")).toHaveText("1 leak caught", { timeout: 30_000 })
})

test("open exam checks witnesses against a pasted official paper", async ({ page }) => {
  await page.goto(OPEN)
  await page.locator("[data-tour=check] textarea").fill("Q1) Which planet is known as the RED planet\nQ2. Who is known as the Missile Man of India?")
  await page.getByRole("button", { name: "Check witnesses" }).click()
  await expect(page.locator(".meaning")).toContainText("1 witness held real questions")
  await expect(page.locator(".wrow").first()).toContainText("Leak · 1/2")
})

test("a later entry that moves an open exam's start is shown and ignored", async ({ page }) => {
  await page.goto(OPEN)
  const conflicts = page.locator(".conflicts")
  await expect(conflicts).toContainText("1 later entry with this ID ignored")
  await conflicts.locator("summary").click()
  await expect(conflicts).toContainText("3h later")
  await expect(page.getByText("Started 17 Oct 2026, 07:18:00 pm IST")).toBeVisible()
})

test("an unknown exam id is handled, not crashed", async ({ page }) => {
  await page.goto("/?exam=does-not-exist-123")
  await expect(page.getByText("No official seal for this exam")).toBeVisible()
})

test("the tour runs, opens evidence and can be exited", async ({ page }) => {
  await page.goto("/?tour=1&step=0")
  await expect(page.locator(".tour-spot")).toBeVisible()
  await expect(page.locator(".tour-text")).toContainText("leaked paper")
  await page.keyboard.press("ArrowRight")
  await expect(page).toHaveURL(/step=1/)
  await page.goto(`${HELD}&tour=1&step=8`)
  await expect(page.getByRole("dialog", { name: "Witness evidence" })).toBeVisible()
  await expect(page.locator(".tour-spot")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page).not.toHaveURL(/tour=1/)
})

test("issuer console validates the paper and won't reveal early", async ({ page }) => {
  await page.goto("/?issue=1")
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Seal a question paper")
  const seal = page.getByRole("button", { name: "Seal paper" })
  await expect(seal).toBeDisabled()
  await page.getByRole("button", { name: "Use this browser's wallet" }).click()
  await page.getByPlaceholder("UPPSC Prelims 2026, Shift 1").fill("E2E Paper")
  await page.locator('input[type="datetime-local"]').fill("2030-01-01T10:00")
  await page.locator("textarea").first().fill("set,question\nA-en,One?\nA-hi,एक?\nA-en,Two?")
  await expect(page.getByText("3 questions in this paper")).toBeVisible()
  await expect(seal).toBeEnabled()
  await page.locator("textarea").first().fill("question\nno header")
  await expect(page.getByText(/First line must be/)).toBeVisible()
  await expect(seal).toBeDisabled()

  await page.getByRole("tab", { name: /Reveal/ }).click()
  const salts = JSON.stringify({ examId: "E2E-PAPER", title: "E2E Paper", opensAtMs: Date.parse("2030-01-01T10:00:00+05:30"), issuer: "0x0000000000000000000000000000000000000001", sets: [{ code: "A", salts: ["0x" + "11".repeat(32)], questions: ["One?"] }] })
  await page.locator('input[type="file"][accept*="json"]').setInputFiles({ name: "salts.json", mimeType: "application/json", buffer: Buffer.from(salts) })
  await expect(page.getByText(/Revealing early would let anyone/)).toBeVisible()
  await expect(page.getByRole("button", { name: "Reveal paper" })).toBeDisabled()
})
