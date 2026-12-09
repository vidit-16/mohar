import { expect, test } from "./fixtures"

// A synthetic exam sealed in two regional versions, with an answer key, a custody log and one early report of the
// South copy. The revised key changed one answer after sealing.
const TRACE = "TEST-TRACE-12082304"

test("answer key, versions and custody show on the exam page", async ({ page }) => {
  await page.goto(`/?exam=${TRACE}`)
  await expect(page.getByTestId("key-note")).toContainText("2 of 12 answers differ from the key sealed before the exam")
  await expect(page.locator(".pq", { hasText: "Changed after sealing" })).toHaveCount(2)
  await expect(page.locator(".pq", { hasText: "As sealed" })).toHaveCount(10)
  const custody = page.getByTestId("custody")
  await expect(custody).toContainText("narrows the possible source to 3 of 5 holders")
  await expect(custody.locator(".pq")).toHaveCount(5)
  await expect(custody.locator(".pq.hit")).toHaveCount(3)
  await expect(custody).toContainText("Held a different version")
  await expect(custody).toContainText("Received it after the first report")
  await expect(page.getByTestId("evidence-pack")).toBeVisible()
})

test("the evidence drawer names the version a copy came from and lists each question once", async ({ page }) => {
  await page.goto(`/?exam=${TRACE}`)
  await page.getByRole("button", { name: "View evidence" }).click()
  const drawer = page.getByRole("dialog", { name: "Witness evidence" })
  await expect(drawer).toContainText("Held 6 real questions before the exam")
  await expect(drawer.getByTestId("source")).toContainText("South region (S)")
  await expect(drawer.locator(".match-list li")).toHaveCount(6)
  await expect(drawer).toContainText("One word off")
})

test("the standalone checker page agrees", async ({ page }) => {
  await page.goto(`/check.html?exam=${TRACE}`)
  const out = page.locator("#out")
  await expect(out).toContainText("2 of 12 published answers differ from the sealed key: N-Q3, S-Q3", { timeout: 40_000 })
  await expect(out).toContainText("came from version South region (S): 2 of 2 differing questions")
})
