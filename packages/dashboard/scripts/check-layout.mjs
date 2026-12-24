// Run against a dashboard seeded with scripts/seed.ts, with Playwright and Chromium installed:
// node scripts/check-layout.mjs [dashboard URL]
import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage();
const base = process.argv[2] ?? "http://127.0.0.1:4319/";

async function checkLayout(selector) {
  await page.waitForSelector(selector);
  const clipped = await page.evaluate(() => {
    const elements = document.querySelectorAll(
      "html, .tree-row, .tree-time, .stats, .request-list a, .request-list .mono, .status, td",
    );
    return [...elements]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className || el.tagName);
  });
  assert.deepEqual(clipped, [], page.url());
}

async function checkList(mobile) {
  await checkLayout(".runs-table tbody a");
  const table = page.getByRole("table");
  assert.equal(await table.count(), 1);
  const headers = await table.getByRole("columnheader").allTextContents();
  assert.ok(headers.length > 0);
  assert.equal(await table.getByRole("row").nth(1).getByRole("cell").count(), headers.length);
  assert.equal(
    await table.evaluate((el) => getComputedStyle(el).display),
    mobile ? "block" : "table",
  );
  if (mobile) {
    const labels = await table
      .locator("tbody tr")
      .first()
      .locator("td")
      .evaluateAll((cells) => cells.map((cell) => cell.dataset.label));
    assert.deepEqual(labels, headers);
  }
}

try {
  for (const width of [400, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}#/`);
    await checkList(width === 400);
    await page.locator("tr").filter({ hasText: "Error · tool" }).locator("a").first().click();
    await checkLayout(".tree-failed .tree-time");
    await page.locator(".tree-failed").first().click();
    await checkLayout(".detail-head .status-error");

    await page.goto(`${base}#/batches`);
    await checkList(width === 400);
    await page.locator(".runs-table tbody a").first().click();
    await page.getByLabel("left agent").selectOption({ label: "claude" });
    await page.getByLabel("right agent").selectOption({ label: "codex" });
    await checkLayout(".compare-grid .request-list .status-error");
    const matrix = page.locator(".matrix-scroll");
    assert.ok(
      await matrix.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
        const last = el.querySelector("thead th:last-child").getBoundingClientRect();
        return last.right <= el.getBoundingClientRect().right + 1;
      }),
    );
    const columns = await page
      .locator(".compare-grid > div")
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().left));
    assert.equal(columns.length, 2);
    assert.equal(columns[0] === columns[1], width === 400);
  }
} finally {
  await browser.close();
}
