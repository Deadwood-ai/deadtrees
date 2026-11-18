// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BenchmarkResamplingControl } from "./BenchmarkControls";
import type { BenchmarkResampling } from "./types";

afterEach(cleanup);

function Control() {
  const [value, setValue] = useState<BenchmarkResampling>("bilinear");
  return <BenchmarkResamplingControl value={value} onChange={setValue} />;
}

describe("product resampling control", () => {
  it("defaults to bilinear, switches both ways and explains its DTE/TCD scope", async () => {
    render(<Control />);
    const bilinear = screen.getByRole("radio", {
      name: "Bilinear",
    }) as HTMLInputElement;
    const nearest = screen.getByRole("radio", {
      name: "Nearest Neighbour",
    }) as HTMLInputElement;
    expect(bilinear.checked).toBe(true);
    fireEvent.click(nearest);
    expect(nearest.checked).toBe(true);
    expect(bilinear.checked).toBe(false);
    fireEvent.click(bilinear);
    expect(bilinear.checked).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "About product resampling" }),
    );
    expect(
      await screen.findByText(
        /Applies to DTE and TCD at the same 10% threshold/,
      ),
    ).toBeTruthy();
  });
});
