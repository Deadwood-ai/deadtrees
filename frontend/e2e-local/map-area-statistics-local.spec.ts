import { expect, test, type Page } from "@playwright/test";

const CHART_CHUNK = /PolygonStatsChart/;

const years = [2023, 2024, 2025].map((year, index) => ({
  year,
  deadwood_pixel_count: 100,
  deadwood_area_ha: 10 + index,
  tree_cover_pixel_count: 1000,
  tree_cover_area_ha: 120 - index,
  deadwood_continuous_area_ha: 12,
  deadwood_mean_pct: 4,
  tree_cover_continuous_area_ha: 110,
  tree_cover_mean_pct: 60,
}));

const openMap = async (page: Page) => {
  await page.route("**/dte-stats/polygon", (route) =>
    route.fulfill({
      json: {
        polygon_area_km2: 2,
        tree_cover_threshold_pct: 10,
        deadwood_threshold_pct: 50,
        available_years: years.map(({ year }) => year),
        stats: years,
        inference_day_of_year: null,
      },
    }),
  );
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/deadtrees");
  await page.getByRole("button", { name: "I Understand" }).click();
  const reject = page.getByRole("button", { name: "Reject", exact: true });
  if (await reject.isVisible()) await reject.click();
  await expect(page.locator(".ol-viewport canvas").first()).toBeVisible();
};

const drawArea = async (page: Page) => {
  // Zoom in far enough to stay below the area limit.
  await page.mouse.move(683, 384);
  for (let step = 0; step < 9; step += 1) {
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: "Analyze Area" }).click();
  for (const [x, y] of [[563, 264], [803, 264], [803, 504]]) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(350);
  }
  await page.mouse.dblclick(563, 504);
};

test("the chart library waits for the first drawing", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (/PolygonStatsChart|ant-design_charts/.test(request.url())) {
      requests.push(request.url());
    }
  });
  await openMap(page);
  expect(requests).toEqual([]);

  const chunk = page.waitForRequest(CHART_CHUNK);
  await page.getByRole("button", { name: "Analyze Area" }).click();
  await chunk;
  await page.getByRole("button", { name: "Cancel Drawing" }).click();

  await drawArea(page);
  const statistics = page.getByRole("dialog", { name: /Area Statistics/ });
  await expect(statistics.locator("canvas").first()).toBeVisible();
});

test("a chart that fails to load keeps the map and offers a retry", async ({ page }) => {
  await page.route(CHART_CHUNK, (route) => route.abort("connectionreset"));
  await openMap(page);
  const viewport = await page.locator(".ol-viewport").first().elementHandle();
  await drawArea(page);

  const statistics = page.getByRole("dialog", { name: /Area Statistics/ });
  await expect(statistics.getByText("2.00 km²")).toBeVisible();
  await expect(statistics.getByText("The chart couldn’t load")).toBeVisible();

  // Same map element: neither a page reload nor a remount.
  expect(await viewport!.evaluate((element) => element.isConnected)).toBe(true);

  await page.unroute(CHART_CHUNK);
  await statistics.getByRole("button", { name: "Try again" }).click();
  await expect(statistics.locator("canvas").first()).toBeVisible();
});
