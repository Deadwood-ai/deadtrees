import { describe, expect, it, vi } from "vitest";

import { fetchDatasetPages } from "./datasetPages";
import { renderShell, renderSitemap, renderStaticPage } from "./staticPages";

const DETAIL = {
  id: 6262,
  license: "CC BY",
  platform: "drone",
  authors: ["Ada Example"],
  aquisition_year: 2023,
  aquisition_month: 7,
  aquisition_day: 14,
  citation_doi: "10.1234/example",
  admin_level_1: "Germany",
  admin_level_2: "Baden-Württemberg",
  admin_level_3: "Freiburg",
};

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });

const fakeFetch = (archiveIds: number[], details: object[]) =>
  vi.fn(async (url: string | URL | Request) =>
    String(url).includes("public_dataset_archive_items")
      ? jsonResponse(archiveIds.map((id) => ({ id })))
      : jsonResponse(details),
  );

describe("fetchDatasetPages", () => {
  it("gives each archive dataset its own title, canonical path and Dataset markup", async () => {
    const fetchImpl = fakeFetch([6262], [DETAIL]);
    const [page] = await fetchDatasetPages("https://db.example", "anon", fetchImpl);

    expect(page.path).toBe("/dataset/6262");
    expect(page.meta.title).toBe(
      "Aerial forest orthophoto of Freiburg, Germany (2023) | deadtrees.earth",
    );
    expect(page.meta.noindex).toBe(false);
    expect(page.meta.jsonLd?.["@type"]).toBe("Dataset");
    expect(page.meta.jsonLd?.citation).toBe("10.1234/example");
    expect(String(fetchImpl.mock.calls[0][0])).toContain("&limit=5000&offset=0");
  });

  it("skips datasets the public archive does not list", async () => {
    const pages = await fetchDatasetPages(
      "https://db.example",
      "anon",
      fakeFetch([6262], [DETAIL, { ...DETAIL, id: 7000 }]),
    );
    expect(pages.map(({ path }) => path)).toEqual(["/dataset/6262"]);
  });

  it("writes one page for a dataset the detail view repeats", async () => {
    const pages = await fetchDatasetPages(
      "https://db.example",
      "anon",
      fakeFetch([6262], [DETAIL, DETAIL]),
    );
    expect(pages).toHaveLength(1);
  });

  it("fails when the database does not answer", async () => {
    const fetchImpl = vi.fn(async () => new Response("down", { status: 503 }));
    await expect(
      fetchDatasetPages("https://db.example", "anon", fetchImpl),
    ).rejects.toThrow("HTTP 503");
  });

  it("renders a dataset page and lists it in the sitemap", async () => {
    const [page] = await fetchDatasetPages(
      "https://db.example",
      "anon",
      fakeFetch([6262], [DETAIL]),
    );
    const shell = renderShell(
      "<html lang=\"en\"><head><!-- seo-head --><!-- /seo-head --></head><body><!-- seo-body --><!-- /seo-body --></body></html>",
    );
    const html = renderStaticPage(shell, page.path, page.meta);

    expect(html).toContain(
      '<link rel="canonical" href="https://deadtrees.earth/dataset/6262" />',
    );
    expect(html).toContain("<noscript><h1>Aerial forest orthophoto of Freiburg, Germany (2023)</h1>");
    expect(html).toContain('"@type":"Dataset"');
    expect(renderSitemap([page.path])).toContain(
      "<loc>https://deadtrees.earth/dataset/6262</loc>",
    );
  });
});
