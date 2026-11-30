import { datasetPageMeta, type DatasetFields } from "./datasetMeta";
import { getPageMeta, type PageMeta } from "./pageMeta";

// Build-time list of the public dataset pages. Without it every /dataset/:id
// URL first answers with the home page's HTML, which Google reports as
// "duplicate without user-selected canonical".

/** The datasets the public archive lists: the ones worth a page in search. */
const ARCHIVE_VIEW = "public_dataset_archive_items";
/** The archive view leaves out the DOI, which the Dataset markup cites. */
const DETAIL_VIEW = "v2_full_dataset_view_public";
const DETAIL_COLUMNS = [
  "id",
  "license",
  "platform",
  "authors",
  "aquisition_year",
  "aquisition_month",
  "aquisition_day",
  "citation_doi",
  "admin_level_1",
  "admin_level_2",
  "admin_level_3",
].join(",");
const PAGE_SIZE = 5000;

export interface DatasetPage {
  path: string;
  meta: PageMeta;
}

type Fetch = typeof fetch;

const fetchAllRows = async <Row>(
  fetchImpl: Fetch,
  supabaseUrl: string,
  anonKey: string,
  view: string,
  columns: string,
): Promise<Row[]> => {
  const rows: Row[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const url = `${supabaseUrl}/rest/v1/${view}?select=${columns}&order=id&limit=${PAGE_SIZE}&offset=${offset}`;
    const response = await fetchImpl(url, {
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
    });
    if (!response.ok) {
      throw new Error(`${view}: HTTP ${response.status} at offset ${offset}`);
    }
    const page = (await response.json()) as Row[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
};

/** One page per dataset in the public archive, read as an anonymous visitor. */
export const fetchDatasetPages = async (
  supabaseUrl: string,
  anonKey: string,
  fetchImpl: Fetch = fetch,
): Promise<DatasetPage[]> => {
  const [archive, details] = await Promise.all([
    fetchAllRows<{ id: number }>(fetchImpl, supabaseUrl, anonKey, ARCHIVE_VIEW, "id"),
    fetchAllRows<DatasetFields>(fetchImpl, supabaseUrl, anonKey, DETAIL_VIEW, DETAIL_COLUMNS),
  ]);
  const listed = new Set(archive.map(({ id }) => id));
  // The detail view repeats a few datasets (one row per extra joined record).
  const byId = new Map(details.map((dataset) => [dataset.id, dataset]));
  return [...byId.values()]
    .filter(({ id }) => listed.has(id))
    .map((dataset) => {
      const path = `/dataset/${dataset.id}`;
      return { path, meta: { ...getPageMeta(path), ...datasetPageMeta(dataset) } };
    });
};
