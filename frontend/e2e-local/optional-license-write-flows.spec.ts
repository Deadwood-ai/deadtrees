import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Local-only write suite: a core-team member uploads a private orthophoto without a
 * license, which then stays private; an ordinary contributor never sees the option.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const localDataRoot = process.env.LOCAL_DATA_ROOT || path.join(repoRoot, "data");
const rgbGeoTiffFixture = path.resolve(__dirname, "../../assets/test_data/test-data-small.tif");

const localSupabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "http://127.0.0.1:54321";
const localApiUrl = process.env.VITE_LOCAL_API_URL || "http://localhost:8080/api/v1";

const runId = randomUUID().replaceAll("-", "").slice(0, 12);
const accounts = {
  core: { email: `license-core-${runId}@example.com`, password: `Core-${runId}!` },
  contributor: { email: `license-contributor-${runId}@example.com`, password: `Contributor-${runId}!` },
};

let adminClient: SupabaseClient;
let anonClient: SupabaseClient;
const users: Partial<Record<keyof typeof accounts, User>> = {};
let uploadedDatasetId = 0;

test.describe("uploads without a license (local write)", () => {
  test.skip(
    process.env.E2E_LOCAL_SHARING_WRITE !== "1",
    "Set E2E_LOCAL_SHARING_WRITE=1 and start the isolated local stack before running this write suite.",
  );
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    for (const url of [localSupabaseUrl, localApiUrl]) {
      if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)) {
        throw new Error("License write tests require local API and Supabase endpoints.");
      }
    }
    adminClient = localClient(requireEnv("SUPABASE_SERVICE_ROLE_KEY"));
    anonClient = localClient(process.env.VITE_SUPABASE_ANON_KEY || requireEnv("SUPABASE_ANON_KEY"));
    for (const [name, account] of Object.entries(accounts)) {
      const { data, error } = await adminClient.auth.admin.createUser({ ...account, email_confirm: true });
      if (error || !data.user) throw error ?? new Error(`could not create ${name}`);
      users[name as keyof typeof accounts] = data.user;
    }
    const privilege = await adminClient.from("privileged_users").insert({ user_id: users.core!.id, can_audit: true });
    expect(privilege.error).toBeNull();
  });

  test.afterAll(async () => {
    if (uploadedDatasetId) {
      await adminClient.from("v2_queue").delete().eq("dataset_id", uploadedDatasetId);
      await adminClient.from("v2_datasets").delete().eq("id", uploadedDatasetId);
      fs.rmSync(path.join(localDataRoot, "archive", `${uploadedDatasetId}_ortho.tif`), { force: true });
    }
    if (users.core) await adminClient.from("privileged_users").delete().eq("user_id", users.core.id);
    for (const user of Object.values(users)) if (user) await adminClient.auth.admin.deleteUser(user.id);
  });

  test("ordinary contributors are not offered an upload without a license", async ({ page }) => {
    await openUploadForm(page, "contributor");
    await expect(page.getByTestId("visibility-choice")).toBeVisible();
    await expect(page.getByTestId("upload-without-license")).toHaveCount(0);
    await snapshot(page.getByTestId("visibility-choice"), "0-contributor-upload-form.png");
  });

  test("core team uploads a private orthophoto without a license", async ({ page }) => {
    await openUploadForm(page, "core");
    const visibility = page.getByTestId("visibility-choice");
    await page.getByTestId("upload-without-license").check();
    await expect(visibility.getByRole("radio", { name: /Private/ })).toBeChecked();
    await expect(visibility.getByRole("radio", { name: /Public/ })).toBeDisabled();
    await expect(visibility.getByRole("radio", { name: /View only/ })).toBeDisabled();
    await expect(page.getByTestId("visibility-private-only-reason")).toBeVisible();
    await snapshot(page.getByTestId("visibility-choice"), "1-core-upload-without-license.png");

    await page.getByRole("checkbox", { name: /I agree to the/i }).check();
    const uploaded = page.waitForResponse(
      (response) => response.url() === `${localApiUrl}/datasets/chunk` && response.request().method() === "POST",
    );
    await page.getByTestId("contributor-upload-submit").click();
    const response = await uploaded;
    expect(response.status()).toBe(200);
    uploadedDatasetId = Number((await response.json()).id);
    const row = await adminClient.from("v2_datasets").select("license,data_access").eq("id", uploadedDatasetId).single();
    expect(row.data).toEqual({ license: null, data_access: "private" });
  });

  test("the unlicensed dataset can only stay private and shows no license", async ({ page }) => {
    await signIn(page, "core");
    await page.goto("/profile");
    const row = page.locator("tr", { hasText: "test-data-small.tif" });
    await row.getByRole("button", { name: /Actions/ }).click();
    await page.getByRole("menuitem", { name: /Change Visibility/ }).click();
    const dialog = page.getByRole("dialog", { name: /Who can see this dataset/ });
    await expect(dialog.getByRole("radio", { name: /Public/ })).toBeDisabled();
    await expect(dialog.getByRole("radio", { name: /View only/ })).toBeDisabled();
    await expect(dialog.getByTestId("visibility-private-only-reason")).toContainText("no license");
    await snapshot(dialog, "2-core-visibility-private-only.png");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await page.goto(`/dataset/${uploadedDatasetId}`);
    await expect(page.getByTestId("dataset-no-license")).toBeVisible();
    await snapshot(page.getByTestId("dataset-no-license"), "3-core-dataset-no-license.png");
  });
});

/** Screenshot the area around an element once its transitions have finished. */
async function snapshot(locator: Locator, name: string) {
  await locator.scrollIntoViewIfNeeded();
  // Ant Design dialogs zoom in; measure once the transition is over.
  await locator.page().waitForTimeout(500);
  const box = (await locator.boundingBox())!;
  const x = Math.max(0, box.x - 320);
  const y = Math.max(0, box.y - 120);
  await locator.page().screenshot({
    path: test.info().outputPath(name),
    animations: "disabled",
    clip: { x, y, width: box.x - x + box.width + 120, height: box.y - y + box.height + 120 },
  });
}

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set for the local license write suite.`);
  return value;
}

function localClient(key: string) {
  return createClient(localSupabaseUrl, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function signIn(page: Page, who: keyof typeof accounts) {
  const login = await anonClient.auth.signInWithPassword(accounts[who]);
  expect(login.error).toBeNull();
  await page.addInitScript((session) => {
    window.localStorage.setItem("sb-127-auth-token", JSON.stringify(session));
  }, login.data.session);
  await page.goto("/");
  await page.getByRole("button", { name: "Accept" }).click({ timeout: 2_000 }).catch(() => undefined);
}

async function openUploadForm(page: Page, who: keyof typeof accounts) {
  await signIn(page, who);
  await page.goto("/profile");
  await page.getByRole("button", { name: "Upload Data" }).click();
  await page.getByTestId("contributor-upload-dropzone").setInputFiles(rgbGeoTiffFixture);
  const author = page.getByTestId("contributor-upload-author-select").locator("input");
  await author.fill("Local License Test");
  await author.press("Enter");
  const date = page.getByPlaceholder("Select date");
  await date.fill("2025-06-12");
  await date.press("Enter");
}
