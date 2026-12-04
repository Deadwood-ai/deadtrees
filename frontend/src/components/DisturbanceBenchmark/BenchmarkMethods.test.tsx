// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import BenchmarkMethods from "./BenchmarkMethods";
import type { IBenchmarkSite } from "./types";

vi.mock("./BenchmarkAccess", () => ({
  useBenchmarkAsset: () => (path: string) => `/files/ticket/${path}`,
}));

afterEach(cleanup);

const site = {
  id: "Flooding_NewZeland_2024",
  crs: "EPSG:32760",
  notes: [],
  provenance: {
    imageryVersion: "v8",
    evaluationVersion: "v8",
    window: "2023-2025",
    threshold: null,
  },
} as unknown as IBenchmarkSite;

describe("benchmark data download", () => {
  it("offers only the all-sites GeoPackage", () => {
    render(<BenchmarkMethods site={site} products={[]} downloadsReady />);
    fireEvent.click(screen.getByText("Benchmark data download"));
    const links = screen.getAllByRole("link", { name: /^Download/ });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/files/ticket/downloads/reference-polygons.gpkg",
    ]);
  });
});
