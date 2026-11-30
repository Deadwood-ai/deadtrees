import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Plugin } from "vite";

import { fetchDatasetPages, type DatasetPage } from "../src/seo/datasetPages";
import { getStaticPagePaths } from "../src/seo/pageMeta";
import {
  renderLlmsTxt,
  renderShell,
  renderSitemap,
  renderStaticPage,
} from "../src/seo/staticPages";

// Fills the shell and, after the build, writes sitemap.xml, llms.txt and one
// HTML file per public page next to the bundled index.html. `/` stays the
// plain shell because Hosting also serves that file for every URL without a
// static page.
//
// Production builds (VITE_MODE=production, as the deploy workflows set) also
// read the public archive and write a page per dataset. A failed read fails
// the build, so a deploy never drops the dataset pages from the sitemap.
const WRITE_BATCH = 500;

const loadDatasetPages = async (
  env: Record<string, string>,
): Promise<DatasetPage[]> => {
  if (env.VITE_MODE !== "production") return [];
  const url = env.VITE_SUPABASE_URL;
  const key = env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) {
    throw new Error(
      "seo pages: production build needs VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY",
    );
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetchDatasetPages(url, key);
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, attempt * 5000));
    }
  }
};

export const seoPagesPlugin = (): Plugin => {
  let outDir = "dist";
  let env: Record<string, string> = {};

  return {
    name: "deadtrees-seo-pages",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      env = { ...config.env, ...process.env } as Record<string, string>;
    },
    transformIndexHtml: renderShell,
    async closeBundle() {
      // Rollup also calls this after a failed build; keep its error in front.
      const shell = await readFile(join(outDir, "index.html"), "utf8").catch(
        () => null,
      );
      if (!shell) return;

      const datasetPages = await loadDatasetPages(env);
      const pages = [
        ...getStaticPagePaths()
          .filter((path) => path !== "/")
          .map((path) => ({ path, meta: undefined })),
        ...datasetPages,
      ];

      await writeFile(
        join(outDir, "sitemap.xml"),
        renderSitemap(datasetPages.map(({ path }) => path)),
      );
      await writeFile(join(outDir, "llms.txt"), renderLlmsTxt());
      for (let start = 0; start < pages.length; start += WRITE_BATCH) {
        await Promise.all(
          pages.slice(start, start + WRITE_BATCH).map(async ({ path, meta }) => {
            const file = join(outDir, path.slice(1), "index.html");
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, renderStaticPage(shell, path, meta));
          }),
        );
      }
      if (datasetPages.length) {
        console.log(`seo pages: wrote ${datasetPages.length} dataset pages`);
      }
    },
  };
};
