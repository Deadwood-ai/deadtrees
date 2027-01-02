import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test, type Page, type Route } from "@playwright/test";
import { installLocalSession } from "./support/localAuth";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rgbGeoTiffFixture = path.resolve(
  __dirname,
  "../test/fixtures/geotiff/upload-validation/rgb-real-crop.tif",
);

const localSupabaseUrl =
  process.env.VITE_SUPABASE_URL ||
  process.env.SUPABASE_URL ||
  "http://127.0.0.1:54321";
const localApiUrl =
  process.env.VITE_LOCAL_API_URL || "http://localhost:8080/api/v1";
const contributor = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "contributor-local-e2e@example.com",
};

const installAuthenticatedContributor = async (page: Page) => {
  await installLocalSession(page, {
    user: contributor,
    supabaseUrl: localSupabaseUrl,
    refreshToken: "local-e2e-refresh-token",
  });

  await page.route(`${localSupabaseUrl}/rest/v1/**`, async (route) => {
    const url = new URL(route.request().url());
    const table = url.pathname.split("/").pop();

    if (table === "privileged_users") {
      await route.fulfill({
        contentType: "application/json",
        json: {
          id: 1,
          user_id: contributor.id,
          can_upload_private: false,
          can_audit: false,
          can_view_all_private: false,
          created_at: new Date().toISOString(),
        },
      });
      return;
    }

    await route.fulfill({
      contentType: "application/json",
      headers: { "content-range": "0-0/0" },
      json: [],
    });
  });
};

const extractMultipartText = (route: Route) =>
  route.request().postDataBuffer()?.toString("latin1") ?? "";

test.describe("contributor local e2e", () => {
  test("authenticated contributor can open the upload workflow", async ({
    page,
  }) => {
    await installAuthenticatedContributor(page);

    await page.goto("/profile");

    await expect(
      page.getByRole("heading", { name: "My Account" }),
    ).toBeVisible();
    await expect(page.getByText(contributor.email)).toBeVisible();

    await page.getByRole("button", { name: "Upload Data" }).click();

    const modal = page.getByTestId("contributor-upload-modal");
    await expect(modal).toBeVisible();
    await expect(modal.getByText("Orthophoto Upload")).toBeVisible();
    await expect(
      page.getByTestId("contributor-upload-dropzone"),
    ).toBeAttached();
    await expect(
      page.getByText("Click or drag file to this area"),
    ).toBeVisible();
    await expect(
      page.getByTestId("contributor-upload-author-select"),
    ).toBeVisible();
    await expect(page.getByTestId("contributor-upload-submit")).toBeDisabled();
    // Labels upload was removed: its API route is not mounted, so offering it blocked processing.
    await expect(modal.getByText("Add Labels / Annotations (Optional)")).toHaveCount(0);
  });

  test("author names load with the upload form, never the dataset archive", async ({ page }) => {
    await installAuthenticatedContributor(page);
    const requested: string[] = [];
    let sendNames = () => {};
    const namesReleased = new Promise<void>((resolve) => (sendNames = resolve));
    page.on("request", (request) => {
      if (request.url().startsWith(`${localSupabaseUrl}/rest/v1/`)) {
        requested.push(new URL(request.url()).pathname.split("/").pop() ?? "");
      }
    });
    await page.route(`${localSupabaseUrl}/rest/v1/public_home_stats*`, async (route) => {
      await namesReleased;
      await route.fulfill({ json: [{ contributor_names: ["Ada Lovelace", "Grace Hopper"] }] });
    });

    await page.goto("/profile");
    await expect(page.getByTestId("journey-getting-started")).toBeVisible();
    expect(requested).not.toContain("public_home_stats");

    await page.getByRole("button", { name: "Upload Data" }).click();
    const authors = page.getByTestId("contributor-upload-author-select");
    const input = authors.locator("input");
    await input.click();
    await expect(page.getByRole("status", { name: "Loading author suggestions" })).toBeVisible();
    // Typing works before the names arrive, and survives their arrival.
    await addUploadAuthor(page, "New Person");
    await input.pressSequentially("Ada");
    sendNames();
    await page.locator(".ant-select-item-option", { hasText: "Ada Lovelace" }).click();
    await expect(authors.locator(".ant-select-selection-item")).toHaveText(["New Person", "Ada Lovelace"]);

    expect(requested.filter((table) => table === "public_home_stats")).toHaveLength(1);
    expect(requested).not.toContain("public_dataset_archive_items");
  });

  test("ZIP validation explains a broken index before upload and clears after a valid selection", async ({ page }) => {
    await installAuthenticatedContributor(page);
    let uploadRequests = 0;
    await page.route(`${localApiUrl}/datasets/chunk`, async (route) => {
      uploadRequests += 1;
      await route.abort();
    });
    await page.goto("/profile");
    await page.getByRole("button", { name: "Upload Data" }).click();
    const modal = page.getByTestId("contributor-upload-modal");
    const input = page.getByTestId("contributor-upload-dropzone");
    const bytes = await readFile(path.resolve(__dirname, "../test/fixtures/zip/mixed-stored.zip"));
    // Point the ZIP index at the local file header, reproducing an invalid directory offset.
    bytes.writeUInt32LE(0, bytes.length - 6);
    await input.setInputFiles({ name: "broken-index.zip", mimeType: "application/zip", buffer: bytes });
    const error = modal.getByRole("alert");
    await expect(error).toContainText("File could not be added");
    await expect(error).toContainText("ZIP_INDEX_INVALID");
    await expect(error).toContainText("ZIP64-capable archiver");
    await expect(error).toContainText("No upload has started");
    await expect(modal.getByTestId("contributor-upload-submit")).toBeDisabled();
    await expect(modal.locator(".ant-upload-list-item")).toHaveCount(0);

    await input.setInputFiles(path.resolve(__dirname, "../test/fixtures/zip/rgb-photos.zip"));
    await expect(error).toHaveCount(0);
    await expect(modal.locator(".ant-upload-list-item")).toContainText("rgb-photos.zip");
    expect(uploadRequests).toBe(0);
  });

  test("a file that is already on the platform is refused before upload", async ({ page }) => {
    await installAuthenticatedContributor(page);
    let uploadRequests = 0;
    await page.route(`${localApiUrl}/datasets/chunk`, async (route) => {
      uploadRequests += 1;
      await route.abort();
    });
    let existingDatasetId: number | null = 4242;
    const fingerprints: string[] = [];
    await page.route(`${localSupabaseUrl}/rest/v1/rpc/find_duplicate_upload`, async (route) => {
      fingerprints.push(route.request().postDataJSON().p_fingerprint);
      await route.fulfill({ json: [{ dataset_id: existingDatasetId, is_own: existingDatasetId !== null }] });
    });
    await page.goto("/profile");
    await page.getByRole("button", { name: "Upload Data" }).click();
    const modal = page.getByTestId("contributor-upload-modal");
    const input = page.getByTestId("contributor-upload-dropzone");
    const notice = modal.getByTestId("upload-duplicate-notice");

    await input.setInputFiles(rgbGeoTiffFixture);
    await expect(notice).toContainText("already on deadtrees.earth as dataset 4242");
    await expect(notice.getByRole("link", { name: "dataset 4242" })).toHaveAttribute("href", "/dataset/4242");
    await expect(notice).toContainText("we will rerun it");
    await expect(notice).toContainText("info@deadtrees.earth");
    await expect(modal.locator(".ant-upload-list-item")).toHaveCount(0);
    await expect(modal.getByTestId("contributor-upload-submit")).toBeDisabled();
    expect(fingerprints[0]).toMatch(/^[0-9a-f]{64}$/);

    // A dataset the contributor may not see blocks too, without being named.
    existingDatasetId = null;
    await input.setInputFiles(rgbGeoTiffFixture);
    await expect(notice).toContainText("This file has already been uploaded to deadtrees.earth.");
    await expect(notice.getByRole("link", { name: /dataset/ })).toHaveCount(0);
    await expect(modal.locator(".ant-upload-list-item")).toHaveCount(0);
    expect(uploadRequests).toBe(0);
  });

  test("upload pre-checks reject inputs that cannot process and warn on risky ones", async ({ page }) => {
    await installAuthenticatedContributor(page);
    let uploadRequests = 0;
    await page.route(`${localApiUrl}/datasets/chunk`, async (route) => {
      uploadRequests += 1;
      await route.abort();
    });
    await page.goto("/profile");
    await page.getByRole("button", { name: "Upload Data" }).click();
    const modal = page.getByTestId("contributor-upload-modal");
    const input = page.getByTestId("contributor-upload-dropzone");
    const error = modal.getByRole("alert").filter({ hasText: "File could not be added" });
    const warning = modal.getByTestId("upload-validation-warning");

    await input.setInputFiles(path.resolve(__dirname, "../test/fixtures/zip/multispectral-only.zip"));
    await expect(error).toContainText("only contains multispectral band images");
    await expect(modal.locator(".ant-upload-list-item")).toHaveCount(0);

    await input.setInputFiles(path.resolve(__dirname, "../test/fixtures/photo-gps/no-gps-flight.zip"));
    await expect(error).toContainText("None of the checked photos in this ZIP has a GPS position");
    await expect(modal.locator(".ant-upload-list-item")).toHaveCount(0);

    await input.setInputFiles(
      path.resolve(__dirname, "../test/fixtures/geotiff/upload-validation/no-crs-coordinates-real-crop.tif"),
    );
    await expect(error).toContainText("coordinates but no coordinate system");
    await expect(modal.locator(".ant-upload-list-item")).toHaveCount(0);

    await input.setInputFiles(path.resolve(__dirname, "../test/fixtures/zip/few-dng.zip"));
    await expect(error).toHaveCount(0);
    await expect(warning).toContainText("only 3 photos");
    await expect(warning).toContainText("raw DNG photos");
    await expect(modal.locator(".ant-upload-list-item")).toContainText("few-dng.zip");

    await input.setInputFiles(rgbGeoTiffFixture);
    await expect(warning).toHaveCount(0);
    expect(uploadRequests).toBe(0);
  });

  test("an upload the API rejects shows the API's reason after the dialog closes", async ({ page }) => {
    await installAuthenticatedContributor(page);
    const reason = "File has coordinates (origin: 1.0, 2.0) but no CRS definition.";
    let processRequests = 0;
    await page.route(`${localApiUrl}/datasets/chunk`, (route) =>
      route.fulfill({ status: 400, contentType: "application/json", json: { detail: reason } }),
    );
    await page.route(`${localApiUrl}/datasets/*/process`, async (route) => {
      processRequests += 1;
      await route.abort();
    });

    await page.goto("/profile");
    await page.getByRole("button", { name: "Upload Data" }).click();
    await page.getByTestId("contributor-upload-dropzone").setInputFiles(rgbGeoTiffFixture);
    await addUploadAuthor(page, "Local E2E Contributor");
    const dateInput = page.getByPlaceholder("Select date");
    await dateInput.fill("2024-05-06");
    await dateInput.press("Enter");
    await page.getByRole("checkbox", { name: /I agree to the/i }).check();
    await page.getByTestId("contributor-upload-submit").click();

    const notice = page.locator(".ant-notification-notice").filter({ hasText: "Upload Failed" });
    await expect(notice).toContainText(reason);
    expect(processRequests).toBe(0);
  });

  test("GeoTIFF contribution sends upload and processing contracts", async ({
    page,
  }) => {
    await installAuthenticatedContributor(page);

    let uploadMultipartBody = "";
    let processRequestBody: Record<string, unknown> | undefined;

    await page.route(`${localApiUrl}/datasets/chunk`, async (route) => {
      uploadMultipartBody = extractMultipartText(route);
      await route.fulfill({
        contentType: "application/json",
        json: {
          id: 4242,
          file_name: "rgb-real-crop.tif",
          user_id: contributor.id,
          license: "CC BY",
          platform: "drone",
          authors: ["Local E2E Contributor"],
          data_access: "public",
        },
      });
    });

    await page.route(`${localApiUrl}/datasets/4242/process`, async (route) => {
      processRequestBody = route.request().postDataJSON();
      await route.fulfill({
        contentType: "application/json",
        json: {
          id: 99,
          dataset_id: 4242,
          task_types: processRequestBody?.task_types,
          priority: processRequestBody?.priority,
          is_processing: false,
        },
      });
    });

    await page.goto("/profile");
    await page.getByRole("button", { name: "Upload Data" }).click();

    await page
      .getByTestId("contributor-upload-dropzone")
      .setInputFiles(rgbGeoTiffFixture);

    await addUploadAuthor(page, "Local E2E Contributor");

    const dateInput = page.getByPlaceholder("Select date");
    await dateInput.fill("2024-05-06");
    await dateInput.press("Enter");

    await page
      .getByLabel("DOI")
      .fill("https://doi.org/10.1234/deadtrees.local-e2e");
    await page
      .getByLabel("Additional Information")
      .fill("Local contributor smoke metadata");
    await page.getByRole("checkbox", { name: /I agree to the/i }).check();

    await expect(page.getByTestId("contributor-upload-submit")).toBeEnabled();
    await page.getByTestId("contributor-upload-submit").click();

    await expect
      .poll(() => uploadMultipartBody)
      .toContain('name="upload_type"');
    expect(uploadMultipartBody).toContain("\r\n\r\ngeotiff\r\n");
    expect(uploadMultipartBody).toContain('name="platform"');
    expect(uploadMultipartBody).toContain("\r\n\r\ndrone\r\n");
    expect(uploadMultipartBody).toContain('name="authors"');
    expect(uploadMultipartBody).toContain("\r\n\r\nLocal E2E Contributor\r\n");
    expect(uploadMultipartBody).toContain('name="aquisition_year"');
    expect(uploadMultipartBody).toContain("\r\n\r\n2024\r\n");
    expect(uploadMultipartBody).toContain('name="aquisition_month"');
    expect(uploadMultipartBody).toContain("\r\n\r\n5\r\n");
    expect(uploadMultipartBody).toContain('name="aquisition_day"');
    expect(uploadMultipartBody).toContain("\r\n\r\n6\r\n");
    expect(uploadMultipartBody).toContain('name="data_access"');
    expect(uploadMultipartBody).toContain("\r\n\r\npublic\r\n");
    expect(uploadMultipartBody).toContain('name="citation_doi"');
    expect(uploadMultipartBody).toContain(
      "https://doi.org/10.1234/deadtrees.local-e2e",
    );

    await expect
      .poll(() => processRequestBody)
      .toEqual({
        task_types: [
          "geotiff",
          "cog",
          "thumbnail",
          "metadata",
          "aoi_v2",
          "deadwood_v1",
          "treecover_v1",
          "deadwood_treecover_combined_v2",
          "embeddings_v1",
          "doy_estimation_v1",
          "georef_check_v2",
          "evaluation_gate_v1",
        ],
        priority: 4,
      });
  });
});

async function addUploadAuthor(page: Page, author: string) {
  const authorSelect = page.getByTestId("contributor-upload-author-select");
  await authorSelect.locator("input").fill(author);
  await authorSelect.locator("input").press("Enter");
  await expect(authorSelect).toContainText(author);
}
