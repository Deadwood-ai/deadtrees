import { describe, expect, it, vi } from "vitest";

import {
  handlePreloadError,
  importWithOwnRetry,
  isStaleBuildError,
  reloadForNewBuild,
} from "./staleBuild";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

describe("isStaleBuildError", () => {
  it.each([
    "Failed to fetch dynamically imported module: https://deadtrees.earth/assets/About-abc.js",
    "Importing a module script failed.",
    "error loading dynamically imported module",
    "Unable to preload CSS for /assets/Dataset-123.css",
  ])("recognises %s", (message) => {
    expect(isStaleBuildError(new TypeError(message))).toBe(true);
  });

  it("ignores ordinary render errors", () => {
    expect(
      isStaleBuildError(new TypeError("Cannot read properties of undefined")),
    ).toBe(false);
    expect(isStaleBuildError(null)).toBe(false);
  });
});

describe("reloadForNewBuild", () => {
  it("reloads once, then leaves the next failure to the error page", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(reloadForNewBuild(storage, reload, 1_000_000)).toBe(true);
    expect(reloadForNewBuild(storage, reload, 1_010_000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again after the cooldown", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    reloadForNewBuild(storage, reload, 1_000_000);
    expect(reloadForNewBuild(storage, reload, 1_031_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not reload without storage to guard the loop", () => {
    const reload = vi.fn();
    expect(reloadForNewBuild(undefined, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("handlePreloadError", () => {
  const preloadError = () =>
    new Event("vite:preloadError", { cancelable: true });

  it("reloads the page when a route chunk is gone", () => {
    const event = preloadError();
    handlePreloadError(event, () => true);
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves the page alone while a chunk with its own retry fails", async () => {
    const event = preloadError();
    const reload = vi.fn(() => true);
    await expect(
      importWithOwnRetry(async () => {
        handlePreloadError(event, reload);
        throw new Error("no address in this message");
      }),
    ).rejects.toThrow("no address");
    expect(reload).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);

    handlePreloadError(event, reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("importWithOwnRetry", () => {
  const failed = (url: string) =>
    new TypeError(`Failed to fetch dynamically imported module: ${url}`);

  it("asks for the failed chunk under a new URL, which Chromium has not cached", async () => {
    const chunk = "https://deadtrees.earth/assets/PolygonStatsChart-abc.js";
    const loadUrl = vi.fn(async () => "chart");
    await expect(
      importWithOwnRetry(() => Promise.reject(failed(chunk)), loadUrl),
    ).resolves.toBe("chart");
    expect(loadUrl).toHaveBeenCalledWith(
      expect.stringMatching(/PolygonStatsChart-abc\.js\?retry=\d+$/),
    );
  });

  it("fails when the second request fails too", async () => {
    const chunk = "https://deadtrees.earth/assets/PolygonStatsChart-abc.js";
    await expect(
      importWithOwnRetry(
        () => Promise.reject(failed(chunk)),
        (url) => Promise.reject(failed(url)),
      ),
    ).rejects.toThrow("retry=");
  });
});
