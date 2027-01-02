import { expect, test, type Page } from "@playwright/test";

import { acceptCookieConsent } from "./support/localAuth";

// Regression for the archive map redrawing every marker on each hover, drag frame
// and sort. Counts marker draws instead of time, so it does not depend on the
// machine. The archive is mocked and the basemap is blocked; no seeded DB is needed.

const localSupabaseUrl =
  process.env.VITE_SUPABASE_URL ||
  process.env.SUPABASE_URL ||
  "http://127.0.0.1:54321";

const ARCHIVE_SIZE = 5000;

const archiveItems = Array.from({ length: ARCHIVE_SIZE }, (_, index) => {
  const lon = ((index * 37) % 340) - 170;
  const lat = ((index * 17) % 120) - 60;
  return {
    id: index + 1,
    created_at: "2026-02-02T03:04:05Z",
    license: "CC BY",
    platform: "drone",
    authors: ["Anna Müller"],
    aquisition_year: "2024",
    aquisition_month: "5",
    aquisition_day: "6",
    data_access: "public",
    bbox: `BOX(${lon} ${lat},${lon + 0.01} ${lat + 0.01})`,
    thumbnail_path: null,
    admin_level_1: "DEU",
    admin_level_2: "Baden-Württemberg",
    admin_level_3: "Freiburg im Breisgau",
    biome_name: "Temperate Broadleaf and Mixed Forests",
    has_labels: false,
    has_deadwood_prediction: true,
  };
});

const openArchive = async (page: Page) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await acceptCookieConsent(page);
  await page.addInitScript(() => {
    window.sessionStorage.setItem("deadtrees-preview-warning-shown", "true");
    const counter = { draws: 0 };
    Object.assign(window, { __markerDraws: counter });
    const { drawImage } = CanvasRenderingContext2D.prototype;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      counter.draws += 1;
      return (drawImage as (...rest: unknown[]) => void).apply(this, args);
    } as typeof drawImage;
  });
  await page.route(/openfreemap|openstreetmap/, (route) => route.abort());
  await page.route(`${localSupabaseUrl}/rest/v1/**`, (route) =>
    route.fulfill({
      contentType: "application/json",
      headers: { "content-range": "0-0/1" },
      json: new URL(route.request().url()).pathname.endsWith("/public_dataset_archive_items")
        ? archiveItems
        : [],
    }),
  );
  await page.goto("/dataset");
  await expect(page.getByTestId("dataset-list-item").first()).toBeVisible();
  await expect.poll(() => readDraws(page)).toBeGreaterThanOrEqual(ARCHIVE_SIZE);
  await page.waitForTimeout(1000);
};

const readDraws = (page: Page) =>
  page.evaluate(() => (window as unknown as { __markerDraws: { draws: number } }).__markerDraws.draws);

const drawsDuring = async (page: Page, action: () => Promise<void>) => {
  const before = await readDraws(page);
  await action();
  await page.waitForTimeout(500);
  return (await readDraws(page)) - before;
};

const tooltip = (page: Page) => page.locator(".ol-viewport .tooltip:not(.hidden)");

const hoverSomeMarker = async (page: Page) => {
  for (let x = 700; x < 1000; x += 4) {
    await page.mouse.move(x, 420);
    if (await tooltip(page).isVisible()) return x;
  }
  throw new Error("No marker under the sweep");
};

test("hovering, dragging and sorting reuse the painted markers", async ({ page }) => {
  await openArchive(page);

  const hoverDraws = await drawsDuring(page, async () => {
    await hoverSomeMarker(page);
    await expect(tooltip(page)).toContainText("Freiburg im Breisgau");
  });
  expect(hoverDraws).toBeLessThan(ARCHIVE_SIZE / 10);

  const sortDraws = await drawsDuring(page, () =>
    page.locator("button:has(.anticon-arrow-up), button:has(.anticon-arrow-down)").first().click(),
  );
  expect(sortDraws).toBeLessThan(ARCHIVE_SIZE / 10);

  // Within the painted margin a drag only moves the picture.
  await page.mouse.move(900, 780);
  await page.mouse.down();
  const dragDraws = await drawsDuring(page, () => page.mouse.move(800, 780, { steps: 20 }));
  expect(dragDraws).toBeLessThan(ARCHIVE_SIZE / 10);

  // Beyond it the markers are painted again before the button is released.
  const longDragDraws = await drawsDuring(page, () => page.mouse.move(500, 780, { steps: 20 }));
  expect(longDragDraws).toBeGreaterThanOrEqual(ARCHIVE_SIZE);
  await page.mouse.up();
});

test("an empty result clears the markers and a click opens the marked dataset", async ({ page }) => {
  await openArchive(page);
  const x = await hoverSomeMarker(page);

  const search = page.getByTestId("dataset-search-input");
  await search.fill("nothing matches this");
  await expect(page.getByTestId("dataset-list-item")).toHaveCount(0);
  await page.mouse.move(x + 1, 420);
  await page.mouse.move(x, 420);
  await expect(tooltip(page)).toHaveCount(0);

  await search.fill("");
  await expect(page.getByTestId("dataset-list-item").first()).toBeVisible();
  await page.waitForTimeout(1000);
  await hoverSomeMarker(page);
  await page.mouse.down();
  await page.mouse.up();
  await expect(page).toHaveURL(/\/dataset\/\d+/);
});
