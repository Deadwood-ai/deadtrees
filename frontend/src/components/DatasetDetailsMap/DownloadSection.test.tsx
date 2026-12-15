// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { IDataset } from "../../types/dataset";

vi.mock("../../config", () => ({ Settings: { API_URL: "http://api.test" } }));
vi.mock("../../hooks/useSupabase", () => ({ supabase: { auth: { getSession: vi.fn() } } }));
vi.mock("../../hooks/useAuthProvider", () => ({ useAuth: () => ({ session: { access_token: "token" } }) }));
vi.mock("../../hooks/useDesktopOnlyFeature", () => ({ useDesktopOnlyFeature: () => ({ isMobile: false }) }));
vi.mock("../../hooks/useAnalytics", () => ({ useAnalytics: () => ({ track: vi.fn() }) }));
vi.mock("../../hooks/useDatasetAccess", () => ({
  useMyDatasetAccess: () => ({ data: { can_download: false, can_download_labels: true } }),
}));

import DownloadSection from "./DownloadSection";

const dataset = { id: 666, data_access: "viewonly" } as unknown as IDataset;

function Section() {
  const [currentDownloadId, setCurrentDownloadId] = useState<string | null>(null);
  return (
    <DownloadSection
      dataset={dataset}
      labelsOnly
      setLabelsOnly={vi.fn()}
      hasExportableLabels
      isDownloading={currentDownloadId !== null}
      currentDownloadId={currentDownloadId}
      startDownload={(id) => {
        setCurrentDownloadId(id);
        return true;
      }}
      finishDownload={() => setCurrentDownloadId(null)}
    />
  );
}

const answer = (body: object) => Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DownloadSection", () => {
  it("shows how much of the predictions file is prepared until the job ends (DT-1681)", async () => {
    const statuses = [
      { status: "processing", job_id: "labels_666", progress: 0.4 },
      { status: "failed", job_id: "labels_666", message: "Stopped" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.endsWith("/labels.gpkg") ? answer({ status: "processing", job_id: "labels_666" }) : answer(statuses.shift()!),
      ),
    );
    render(<Section />);

    fireEvent.click(screen.getByRole("button", { name: /Download Predictions/ }));

    expect((await screen.findByTestId("dataset-download-progress")).textContent).toContain("40%");
    await waitFor(() => expect(screen.queryByTestId("dataset-download-progress")).toBeNull(), { timeout: 3000 });
  });
});
