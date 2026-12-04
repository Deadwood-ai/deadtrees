// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import BenchmarkAccess, { useBenchmarkAsset } from "./BenchmarkAccess";

const privileges = vi.hoisted(() => ({
  canAudit: true,
  isLoading: false,
  isError: false,
  refetch: () => Promise.resolve(),
}));
const files = vi.hoisted(() => {
  class ReviewerPasswordRefused extends Error {}
  return {
    fetchBenchmarkFiles: vi.fn(),
    fetchReviewerBenchmarkFiles: vi.fn(),
    ReviewerPasswordRefused,
  };
});
const auth = vi.hoisted(() => ({
  user: { id: "core-user" } as { id: string } | null,
  status: "authenticated",
}));
vi.mock("../../hooks/useAuthProvider", () => ({ useAuth: () => auth }));
vi.mock("../../hooks/useUserPrivileges", () => ({
  useCanAudit: () => privileges,
}));
vi.mock("../../api/disturbanceBenchmark", () => files);

beforeAll(() => {
  // antd's form layout reads media queries, which jsdom lacks.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
});

afterEach(() => {
  cleanup();
  files.fetchBenchmarkFiles.mockReset();
  files.fetchReviewerBenchmarkFiles.mockReset();
  Object.assign(privileges, { canAudit: true, isError: false });
  Object.assign(auth, { user: { id: "core-user" }, status: "authenticated" });
  sessionStorage.clear();
});

const REVIEWER_LINK =
  "https://storage.test/api/v1/disturbance-benchmark/files/rev.sig";

function enterPassword(password: string) {
  fireEvent.change(screen.getByLabelText("Reviewer password"), {
    target: { value: password },
  });
  fireEvent.click(screen.getByRole("button", { name: "Open the benchmark" }));
}

function Viewer() {
  const asset = useBenchmarkAsset();
  return <p>{asset("/data/Fire_Peru_2024/site.json")}</p>;
}

function renderGate() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/releases/disturbance-benchmark"]}>
        <Routes>
          <Route
            path="/releases/disturbance-benchmark"
            element={
              <BenchmarkAccess>
                <Viewer />
              </BenchmarkAccess>
            }
          />
          <Route path="/releases" element={<p>Public releases</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Disturbance benchmark core-team gate", () => {
  it("asks users outside the core team for the reviewer password", async () => {
    privileges.canAudit = false;
    renderGate();
    await screen.findByLabelText("Reviewer password");
    expect(files.fetchBenchmarkFiles).not.toHaveBeenCalled();
    expect(files.fetchReviewerBenchmarkFiles).not.toHaveBeenCalled();
  });

  it("waits for the session check, then asks signed-out visitors too", async () => {
    Object.assign(auth, { user: null, status: "checking" });
    privileges.canAudit = false;
    renderGate();
    expect(screen.queryByLabelText("Reviewer password")).toBeNull();
    cleanup();
    Object.assign(auth, { status: "anonymous" });
    renderGate();
    await screen.findByLabelText("Reviewer password");
  });

  it("opens the viewer with the right password and keeps it for this tab only", async () => {
    privileges.canAudit = false;
    files.fetchReviewerBenchmarkFiles.mockResolvedValue({
      filesUrl: REVIEWER_LINK,
      expiresAt: Date.now() / 1000 + 3600,
    });
    renderGate();
    enterPassword(" abcd-efgh-jkmn-pqrs ");
    await screen.findByText(`${REVIEWER_LINK}/Fire_Peru_2024/site.json`);
    expect(files.fetchReviewerBenchmarkFiles).toHaveBeenCalledWith(
      "abcd-efgh-jkmn-pqrs",
    );
    expect(sessionStorage.getItem("deadtrees.benchmarkReviewerPassword")).toBe(
      "abcd-efgh-jkmn-pqrs",
    );
  });

  it("says when the password is refused and forgets it", async () => {
    privileges.canAudit = false;
    sessionStorage.setItem("deadtrees.benchmarkReviewerPassword", "old-one");
    files.fetchReviewerBenchmarkFiles.mockRejectedValue(
      new files.ReviewerPasswordRefused("That password isn’t valid."),
    );
    renderGate();
    await screen.findByText("That password isn’t valid.");
    expect(screen.getByLabelText("Reviewer password")).toBeTruthy();
    expect(
      sessionStorage.getItem("deadtrees.benchmarkReviewerPassword"),
    ).toBeNull();
    expect(screen.queryByText(/site\.json/)).toBeNull();
  });

  it("offers a retry when the privilege check fails, instead of redirecting", async () => {
    Object.assign(privileges, { canAudit: false, isError: true });
    renderGate();
    await screen.findByText("The benchmark couldn’t load");
    expect(screen.queryByText("Public releases")).toBeNull();
  });

  it("serves the export from the signed storage link", async () => {
    files.fetchBenchmarkFiles.mockResolvedValue({
      filesUrl:
        "https://storage.test/api/v1/disturbance-benchmark/files/abc.sig",
      expiresAt: Date.now() / 1000 + 3600,
    });
    renderGate();
    await screen.findByText(
      "https://storage.test/api/v1/disturbance-benchmark/files/abc.sig/Fire_Peru_2024/site.json",
    );
  });

  it("shows a retry instead of the viewer when the server refuses the links", async () => {
    files.fetchBenchmarkFiles.mockRejectedValue(new Error("Denied"));
    renderGate();
    await screen.findByText("The benchmark couldn’t load");
    expect(screen.queryByText(/site\.json/)).toBeNull();
  });
});
