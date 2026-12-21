import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";

import { acceptCookieConsent } from "./support/localAuth";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const localDataRoot = process.env.LOCAL_DATA_ROOT || path.join(repoRoot, "data");
const rgbGeoTiffFixture = path.resolve(
  __dirname,
  "../test/fixtures/geotiff/upload-validation/rgb-real-crop.tif",
);

const localSupabaseUrl =
  process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "http://127.0.0.1:54321";
const localApiUrl = process.env.VITE_LOCAL_API_URL || "http://localhost:8080/api/v1";
const localMailpitUrl = process.env.LOCAL_MAILPIT_HTTP_PORT
  ? `http://127.0.0.1:${process.env.LOCAL_MAILPIT_HTTP_PORT}`
  : "http://127.0.0.1:54324";

type MailpitMessageSummary = {
  ID: string;
  Subject?: string;
  To?: Array<{ Address?: string }>;
};

type LocalSession = {
  access_token: string;
  user: {
    id: string;
    email?: string;
  };
};

const uniqueRunId = `${Date.now()}-${randomUUID()}`;
const contributorEmail = `local-write-${uniqueRunId}@example.com`;
const changedEmail = `changed-${uniqueRunId}@example.com`;
const initialPassword = `Initial-${uniqueRunId}!`;
const resetPassword = `Reset-${uniqueRunId}!`;
const contributorName = "Local Write Contributor";
const uploadDoi = `https://doi.org/10.1234/deadtrees.local-write-${uniqueRunId}`;

let adminClient: SupabaseClient;
let anonClient: SupabaseClient;
const uploadedDatasetIds: number[] = [];
let contributorAccessToken = "";

test.describe("contributor local write flows", () => {
  test.skip(
    process.env.E2E_LOCAL_WRITE !== "1",
    "Set E2E_LOCAL_WRITE=1 and start local Supabase/API/Mailpit before running this write suite.",
  );

  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(localSupabaseUrl).hostname)) {
      throw new Error("Contributor write tests require local Supabase.");
    }
    adminClient = createLocalSupabaseClient(
      requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    );
    anonClient = createLocalSupabaseClient(
      process.env.VITE_SUPABASE_ANON_KEY || requireEnv("SUPABASE_ANON_KEY"),
    );

    await expectLocalService(
      `${localSupabaseUrl}/auth/v1/settings`,
      "local Supabase",
    );
    await expectLocalService(`${localApiUrl}/`, "local API");
    await expectLocalService(
      `${localMailpitUrl}/api/v1/info`,
      "local Supabase Mailpit",
    );
    await purgeMailpit();
    await deleteAuthUsersByEmail(adminClient, contributorEmail);
  });

  test.afterAll(async () => {
    await cleanupDatasets(adminClient, uploadedDatasetIds);
    await deleteAuthUsersByEmail(adminClient, changedEmail);
    await deleteAuthUsersByEmail(adminClient, contributorEmail);
    await purgeMailpit();
  });

  test("signup creates a local authenticated contributor", async ({ page }) => {
    // The consent banner is fixed to the bottom of the viewport and, since the
    // sign-up form gained the terms checkbox, covers the Sign up button.
    await acceptCookieConsent(page);
    await page.goto("/sign-up");

    await page.getByPlaceholder(/email/i).fill(contributorEmail);
    await page.getByPlaceholder(/password/i).fill(initialPassword);
    await page.getByRole("checkbox", { name: /I agree to the/i }).check();
    // Cloudflare's test site key passes the captcha without a challenge.
    const signUpButton = page.getByRole("button", { name: /sign up/i });
    await expect(signUpButton).toBeEnabled({ timeout: 20_000 });
    await signUpButton.click();
    await expect(page.getByText("Check your inbox")).toBeVisible();

    const confirmationLink = await waitForAuthEmailLink(contributorEmail, /confirm your deadtrees account/i);
    expect(confirmationLink).toContain("type=signup");
    await page.goto(confirmationLink);

    // Supabase leaves an empty fragment after consuming the confirmation tokens.
    await expect(page).toHaveURL(/\/profile#?$/, { timeout: 20_000 });
    await expect(
      page.getByRole("heading", { name: "My Account" }),
    ).toBeVisible();
    await expect(page.getByText(contributorEmail)).toBeVisible();

    const user = await waitForAuthUser(contributorEmail);
    expect(user.email).toBe(contributorEmail);
    expect(user.email_confirmed_at).toBeTruthy();
  });

  test("password reset sends local email and updates the credential", async ({
    page,
  }) => {
    await clearBrowserSession(page);
    await purgeMailpit();

    await page.goto("/forgot-password");
    await page.getByPlaceholder(/email/i).fill(contributorEmail);
    await page.getByRole("button", { name: /reset|send/i }).click();

    const recoveryLink = await waitForAuthEmailLink(contributorEmail, /reset|recover|password/i);
    expect(recoveryLink).toContain("/auth/v1/verify");
    expect(recoveryLink).toContain("type=recovery");

    await page.goto(recoveryLink);
    await expect(page).toHaveURL(/\/reset-password/, { timeout: 20_000 });
    await expect(
      page.getByRole("heading", { name: "Choose your password" }),
    ).toBeVisible();

    await page.getByLabel(/^New Password$/i).fill(resetPassword);
    await page.getByLabel(/^Confirm New Password$/i).fill(resetPassword);
    await page.getByRole("button", { name: /^Save password$/i }).click();

    await expect(page).toHaveURL(/\/profile$/, { timeout: 20_000 });
    await expect(page.getByText(contributorEmail)).toBeVisible();

    const oldLogin = await anonClient.auth.signInWithPassword({
      email: contributorEmail,
      password: initialPassword,
    });
    expect(oldLogin.error?.message).toMatch(/invalid login credentials/i);

    const newLogin = await anonClient.auth.signInWithPassword({
      email: contributorEmail,
      password: resetPassword,
    });
    expect(newLogin.error).toBeNull();
    expect(newLogin.data.user?.email).toBe(contributorEmail);
    await anonClient.auth.signOut();
  });

  test("upload start writes dataset, storage object, and processing queue", async ({
    page,
  }) => {
    await signInContributor(page);
    await expect(
      page.getByRole("heading", { name: "My Account" }),
    ).toBeVisible();
    contributorAccessToken = await getBrowserAccessToken(page);

    const uploadResponsePromise = page.waitForResponse(
      (response) =>
        response.url() === `${localApiUrl}/datasets/chunk` &&
        response.request().method() === "POST",
    );
    const processResponsePromise = page.waitForResponse(
      (response) =>
        /\/datasets\/\d+\/process$/.test(response.url()) &&
        response.request().method() === "PUT",
    );

    await page.getByRole("button", { name: "Upload Data" }).click();
    await page
      .getByTestId("contributor-upload-dropzone")
      .setInputFiles(rgbGeoTiffFixture);

    await addUploadAuthor(page, contributorName);

    const dateInput = page.getByPlaceholder("Select date");
    await dateInput.fill("2024-05-06");
    await dateInput.press("Enter");

    await page.getByLabel("DOI").fill(uploadDoi);
    await page
      .getByLabel("Additional Information")
      .fill("Local write-flow upload start");
    await page.getByRole("checkbox", { name: /I agree to the/i }).check();

    await expect(page.getByTestId("contributor-upload-submit")).toBeEnabled();
    await page.getByTestId("contributor-upload-submit").click();

    const uploadResponse = await uploadResponsePromise;
    expect(uploadResponse.status()).toBe(200);
    const uploadedDataset = await uploadResponse.json();
    const datasetId = Number(uploadedDataset.id);
    expect(datasetId).toBeGreaterThan(0);
    uploadedDatasetIds.push(datasetId);

    const processResponse = await processResponsePromise;
    expect(processResponse.status()).toBe(200);

    await expectDatasetSideEffects(datasetId);
  });

  test("download request creates a local bundle and download audit log", async ({
    request,
  }) => {
    const datasetId = uploadedDatasetIds.at(-1);
    expect(datasetId).toBeTruthy();
    expect(contributorAccessToken).toBeTruthy();

    await markUploadedDatasetDownloadable(datasetId!);

    const status = await startAndWaitForDatasetDownload(
      request,
      datasetId!,
      contributorAccessToken,
    );

    // Cached bundles carry a content-version suffix, so a changed dataset gets a new file.
    // The bundle is delivered through a signed export ticket.
    expect(status.download_path).toMatch(
      new RegExp(`^/api/v1/exports/[^/]+/${datasetId}/${datasetId}_[0-9a-f]+\\.zip$`),
    );

    const downloadFile = path.join(
      localDataRoot,
      "downloads",
      String(datasetId),
      path.basename(status.download_path!),
    );
    expect(fs.existsSync(downloadFile)).toBe(true);

    const { data: logs, error } = await adminClient
      .from("v2_logs")
      .select("id, category, dataset_id, extra")
      .eq("dataset_id", datasetId)
      .eq("category", "download");

    expect(error).toBeNull();
    expect(logs?.some((log) => log.extra?.event === "allowed")).toBe(true);
  });

  test("the new inbox confirms the login and the old inbox gets a notice", async ({ page, browser }) => {
    const settings = await fetch(`${localSupabaseUrl}/auth/v1/settings`);
    expect(settings.ok).toBe(true);
    test.skip(
      (await settings.json()).mailer_autoconfirm,
      "Start the isolated stack with DEADTREES_QA_EMAIL_CONFIRMATIONS=1 to test the email change.",
    );
    await purgeMailpit();
    const original = await waitForAuthUser(contributorEmail);
    const datasetId = uploadedDatasetIds[0];
    const { error } = await adminClient.from("v2_datasets").update({ data_access: "private" }).eq("id", datasetId);
    expect(error).toBeNull();
    await acceptCookieConsent(page);
    await signInContributor(page);
    await page.getByRole("button", { name: "Change email" }).click();
    const address = page.getByLabel("New email address");
    const submit = page.getByRole("button", { name: "Send confirmation link" });
    await address.fill(contributorEmail.toUpperCase());
    await submit.click();
    await expect(page.getByText("Enter a different email address.")).toBeVisible();

    await address.fill(changedEmail);
    await page.screenshot({ path: test.info().outputPath("change-email.png"), animations: "disabled" });
    await submit.click();
    await expect(page.getByText(/Open the confirmation link sent to/)).toContainText(changedEmail);
    await page.reload();
    await expect(page.getByText(/Open the confirmation link sent to/)).toBeVisible();

    const newLink = await waitForAuthEmailLink(changedEmail, /confirm your new DeadTrees email address/i);
    expect(await recipients()).toEqual([changedEmail]);
    const pending = await anonClient.auth.signInWithPassword({ email: contributorEmail, password: resetPassword });
    expect(pending.data.user?.id).toBe(original.id);
    expect(pending.data.user?.new_email).toBe(changedEmail);
    await anonClient.auth.signOut({ scope: "local" });

    // Confirm without access to the original browser session or inbox.
    const otherDevice = await browser.newPage();
    await otherDevice.goto(newLink);
    await expect(otherDevice).toHaveURL(/\/profile#?$/);
    await expect(otherDevice.getByText(changedEmail, { exact: true })).toBeVisible();
    await otherDevice.close();

    const notice = await waitForAuthEmail(contributorEmail, /your DeadTrees sign-in email has changed/i);
    expect(notice).toContain("Didn't authorize this change?");
    expect(notice).toContain("mailto:info@deadtrees.earth");
    expect(notice).not.toContain("/auth/v1/verify");
    expect(notice).not.toContain(changedEmail);
    expect(await recipients()).toEqual([changedEmail, contributorEmail].sort());

    const previous = await anonClient.auth.signInWithPassword({ email: contributorEmail, password: resetPassword });
    expect(previous.error?.message).toMatch(/invalid login credentials/i);
    const current = await anonClient.auth.signInWithPassword({ email: changedEmail, password: resetPassword });
    expect(current.data.user?.id).toBe(original.id);
    const dataset = await anonClient.from("v2_full_dataset_view_owner").select("user_id,data_access").eq("id", datasetId).single();
    expect(dataset.data).toEqual({ user_id: original.id, data_access: "private" });
    await anonClient.auth.signOut({ scope: "local" });

    await page.goto(newLink);
    await expect(page.getByRole("heading", { name: "This link is no longer valid" })).toBeVisible();
  });
});

async function expectLocalService(url: string, name: string) {
  const response = await fetch(url).catch((error) => {
    throw new Error(`${name} is not reachable at ${url}: ${String(error)}`);
  });

  if (!response.ok) {
    throw new Error(`${name} returned ${response.status} for ${url}`);
  }
}

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set for the local write E2E suite.`);
  }
  return value;
}

function createLocalSupabaseClient(key: string) {
  return createClient(localSupabaseUrl, key, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

async function clearBrowserSession(page: Page) {
  await page.goto("/");
  await page.evaluate(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
}

async function signInContributor(page: Page) {
  await page.goto("/sign-in");
  await page.getByPlaceholder(/email/i).fill(contributorEmail);
  await page.getByPlaceholder(/password/i).fill(resetPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/profile$/, { timeout: 20_000 });
}

async function addUploadAuthor(page: Page, author: string) {
  const authorSelect = page.getByTestId("contributor-upload-author-select");
  await authorSelect.locator("input").fill(author);
  await authorSelect.locator("input").press("Enter");
  await expect(authorSelect).toContainText(author);
}

async function purgeMailpit() {
  const response = await fetch(`${localMailpitUrl}/api/v1/messages`, {
    method: "DELETE",
  });

  if (!response.ok) {
    throw new Error(
      `Failed to purge Mailpit: ${response.status} ${await response.text()}`,
    );
  }
}

async function waitForAuthUser(email: string) {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    const user = await findAuthUserByEmail(adminClient, email);
    if (user) {
      return user;
    }
    await delay(250);
  }

  throw new Error(`Timed out waiting for local auth user ${email}`);
}

async function findAuthUserByEmail(client: SupabaseClient, email: string) {
  for (let page = 1; page <= 10; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({
      page,
      perPage: 100,
    });

    if (error) {
      throw error;
    }

    const user = data.users.find((candidate) => candidate.email === email);
    if (user) {
      return user;
    }

    if (data.users.length < 100) {
      return null;
    }
  }

  return null;
}

async function deleteAuthUsersByEmail(client: SupabaseClient, email: string) {
  let user = await findAuthUserByEmail(client, email);

  while (user) {
    const { error } = await client.auth.admin.deleteUser(user.id);
    if (error) {
      throw error;
    }
    user = await findAuthUserByEmail(client, email);
  }
}

async function mailpitMessages(): Promise<MailpitMessageSummary[]> {
  const response = await fetch(`${localMailpitUrl}/api/v1/messages`);
  return (await response.json()).messages;
}

async function recipients() {
  const messages = await mailpitMessages();
  return messages.flatMap((message) => message.To?.map((recipient) => recipient.Address) ?? []).sort();
}

async function waitForAuthEmail(email: string, subject: RegExp) {
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    const message = (await mailpitMessages()).find(
      (candidate) =>
        candidate.To?.some((recipient) => recipient.Address === email) &&
        subject.test(candidate.Subject ?? ""),
    );

    if (message) {
      const detailResponse = await fetch(
        `${localMailpitUrl}/api/v1/message/${message.ID}`,
      );
      const detail = await detailResponse.json();
      return [detail.HTML, detail.Text, detail.Snippet]
        .filter(Boolean)
        .join("\n")
        .replaceAll("&amp;", "&");
    }

    await delay(500);
  }

  throw new Error(`Timed out waiting for auth email to ${email}`);
}

async function waitForAuthEmailLink(email: string, subject: RegExp) {
  const body = await waitForAuthEmail(email, subject);
  const match = body.match(
    /https?:\/\/[^"'<>\s]+\/auth\/v1\/verify\?[^"'<>\s]+/,
  );
  if (!match || new URL(match[0]).origin !== new URL(localSupabaseUrl).origin) {
    throw new Error("Missing local confirmation link in auth email");
  }
  return match[0];
}

async function expectDatasetSideEffects(datasetId: number) {
  const { data: datasetRows, error: datasetError } = await adminClient
    .from("v2_datasets")
    .select(
      "id, file_name, authors, data_access, citation_doi, aquisition_year, aquisition_month, aquisition_day",
    )
    .eq("id", datasetId);

  expect(datasetError).toBeNull();
  expect(datasetRows).toEqual([
    expect.objectContaining({
      id: datasetId,
      file_name: "rgb-real-crop.tif",
      authors: [contributorName],
      data_access: "public",
      citation_doi: uploadDoi,
      aquisition_year: 2024,
      aquisition_month: 5,
      aquisition_day: 6,
    }),
  ]);

  const { data: orthoRows, error: orthoError } = await adminClient
    .from("v2_orthos")
    .select("dataset_id, ortho_file_name")
    .eq("dataset_id", datasetId);

  expect(orthoError).toBeNull();
  expect(orthoRows).toEqual([]);

  const archiveFile = path.join(
    localDataRoot,
    "archive",
    `${datasetId}_ortho.tif`,
  );
  expect(fs.existsSync(archiveFile)).toBe(true);
  expect(fs.statSync(archiveFile).size).toBeGreaterThan(0);

  const { data: statusRows, error: statusError } = await adminClient
    .from("v2_statuses")
    .select("dataset_id, current_status, is_upload_done, has_error")
    .eq("dataset_id", datasetId);

  expect(statusError).toBeNull();
  expect(statusRows).toEqual([
    expect.objectContaining({
      dataset_id: datasetId,
      current_status: "idle",
      is_upload_done: true,
      has_error: false,
    }),
  ]);

  const { data: queueRows, error: queueError } = await adminClient
    .from("v2_queue")
    .select("dataset_id, task_types, priority, is_processing")
    .eq("dataset_id", datasetId);

  expect(queueError).toBeNull();
  expect(queueRows).toEqual([
    {
      dataset_id: datasetId,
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
        "patch_quality_v1",
      ],
      priority: 4,
      is_processing: false,
    },
  ]);
}

async function markUploadedDatasetDownloadable(datasetId: number) {
  const archiveFile = path.join(
    localDataRoot,
    "archive",
    `${datasetId}_ortho.tif`,
  );
  const fileSizeMb = Math.max(
    1,
    Math.ceil(fs.statSync(archiveFile).size / 1024 / 1024),
  );

  const { error: orthoError } = await adminClient.from("v2_orthos").insert({
    dataset_id: datasetId,
    ortho_file_name: `${datasetId}_ortho.tif`,
    version: 1,
    ortho_file_size: fileSizeMb,
    ortho_upload_runtime: 0.1,
  });
  expect(orthoError).toBeNull();

  const { error: statusError } = await adminClient
    .from("v2_statuses")
    .update({ is_ortho_done: true })
    .eq("dataset_id", datasetId);
  expect(statusError).toBeNull();
}

async function getBrowserAccessToken(page: Page) {
  const session = await page.evaluate(() => {
    const storageKey = Object.keys(window.localStorage).find(
      (key) => key.startsWith("sb-") && key.endsWith("-auth-token"),
    );

    if (!storageKey) {
      return null;
    }

    return JSON.parse(window.localStorage.getItem(storageKey) || "null");
  });

  expect(session).toBeTruthy();
  return (session as LocalSession).access_token;
}

async function startAndWaitForDatasetDownload(
  request: APIRequestContext,
  datasetId: number,
  accessToken: string,
) {
  const startResponse = await request.get(
    `${localApiUrl}/download/datasets/${datasetId}/dataset.zip`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );

  expect(startResponse.status()).toBe(200);
  const started = await startResponse.json();
  expect(started.job_id).toBe(String(datasetId));

  const deadline = Date.now() + 20_000;
  let lastStatus = started;

  while (Date.now() < deadline) {
    const statusResponse = await request.get(
      `${localApiUrl}/download/datasets/${datasetId}/status`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    expect(statusResponse.status()).toBe(200);
    lastStatus = await statusResponse.json();

    if (lastStatus.status === "completed") {
      return lastStatus;
    }

    if (lastStatus.status === "failed") {
      throw new Error(`Download failed: ${lastStatus.message}`);
    }

    await delay(500);
  }

  throw new Error(
    `Timed out waiting for dataset ${datasetId} download; last status: ${JSON.stringify(lastStatus)}`,
  );
}

async function cleanupDatasets(client: SupabaseClient, datasetIds: number[]) {
  for (const datasetId of datasetIds) {
    await client.from("v2_logs").delete().eq("dataset_id", datasetId);
    await client.from("v2_queue").delete().eq("dataset_id", datasetId);
    await client.from("v2_statuses").delete().eq("dataset_id", datasetId);
    await client.from("v2_orthos").delete().eq("dataset_id", datasetId);
    await client.from("v2_metadata").delete().eq("dataset_id", datasetId);
    await client.from("v2_datasets").delete().eq("id", datasetId);

    fs.rmSync(
      path.join(localDataRoot, "archive", `${datasetId}_ortho.tif`),
      {
        force: true,
      },
    );
    removeContainerOutput(path.join(localDataRoot, "downloads", String(datasetId)));
  }
}

// On Linux the API container writes download bundles as root, so the test user
// cannot delete them. A leftover bundle would be served for a reused dataset ID,
// so remove it through the container that owns it.
function removeContainerOutput(target: string) {
  try {
    fs.rmSync(target, { force: true, recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    const containerPath = path.posix.join("/data", path.relative(localDataRoot, target));
    execFileSync("docker", [
      "exec",
      `${requireEnv("COMPOSE_PROJECT_NAME")}-api-test-1`,
      "rm",
      "-rf",
      containerPath,
    ]);
  }
  expect(fs.existsSync(target)).toBe(false);
}

function delay(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
