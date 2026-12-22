import { beforeEach, describe, expect, it, vi } from "vitest";

const supabaseMock = vi.hoisted(() => {
  const insert = vi.fn();
  const eq = vi.fn();
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ insert, select }));
  return { from, insert, select, eq };
});

vi.mock("../../hooks/useSupabase", () => ({
  supabase: { from: supabaseMock.from },
}));

import {
  hasSubmittedDownloadRequest,
  submitDownloadRequest,
} from "./satelliteMapDownloadRequest";

describe("satellite map download request", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the trimmed answers for the latest version", async () => {
    supabaseMock.insert.mockResolvedValue({ error: null });

    await submitDownloadRequest({
      name: " Ada Lovelace ",
      affiliation: " Example University",
      intendedUse: " Mapping bark beetle outbreaks ",
    });

    expect(supabaseMock.from).toHaveBeenCalledWith(
      "satellite_product_download_requests",
    );
    expect(supabaseMock.insert).toHaveBeenCalledWith({
      name: "Ada Lovelace",
      affiliation: "Example University",
      intended_use: "Mapping bark beetle outbreaks",
      product_version: "v5",
    });
  });

  it("surfaces a failed save", async () => {
    supabaseMock.insert.mockResolvedValue({ error: new Error("rls") });

    await expect(
      submitDownloadRequest({ name: "a", affiliation: "b", intendedUse: "c" }),
    ).rejects.toThrow("rls");
  });

  it("knows whether the user already asked for the latest version", async () => {
    supabaseMock.eq.mockResolvedValueOnce({ count: 1, error: null });
    await expect(hasSubmittedDownloadRequest()).resolves.toBe(true);
    expect(supabaseMock.eq).toHaveBeenCalledWith("product_version", "v5");

    supabaseMock.eq.mockResolvedValueOnce({ count: 0, error: null });
    await expect(hasSubmittedDownloadRequest()).resolves.toBe(false);
  });
});
