// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const owner = "00000000-0000-4000-8000-00000000a001";

vi.mock("./useAuthProvider", () => ({ useAuth: () => ({ user: { id: owner } }) }));
vi.mock("./useSupabase", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  // Requests go through the stubbed fetch, so the tests read the real URL.
  const supabase = createClient("http://localhost:54321", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (...args: Parameters<typeof fetch>) => fetch(...args) },
  });
  return { supabase };
});

import { useQueuePositions } from "./useQueuePositions";

const respond = vi.fn<() => Response>();
const request = vi.fn<typeof fetch>(async () => respond());
const rows = (...positions: [dataset_id: number, current_position: number][]) => () =>
  Response.json(positions.map(([dataset_id, current_position]) => ({ dataset_id, current_position })));

function setup(datasetIds: number[] | undefined) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ ids }) => useQueuePositions(ids), { wrapper, initialProps: { ids: datasetIds } });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal("fetch", request);
  respond.mockImplementation(rows());
});

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useQueuePositions", () => {
  it("asks once for the owner's queued datasets, however many datasets the account has", async () => {
    respond.mockImplementation(rows([7, 1], [9000, 12]));
    const { result } = setup(Array.from({ length: 7705 }, (_, id) => id));
    await waitFor(() => expect(result.current.data).toBeDefined());

    expect(result.current.data).toEqual({
      7: { dataset_id: 7, current_position: 1 },
      9000: { dataset_id: 9000, current_position: 12 },
    });
    expect(request).toHaveBeenCalledTimes(1);
    const url = new URL(String(request.mock.calls[0][0]));
    expect(url.pathname).toBe("/rest/v1/v2_queue_positions");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      select: "dataset_id,current_position,v2_datasets!inner()",
      "v2_datasets.user_id": `eq.${owner}`,
      order: "current_position.asc",
      offset: "0",
      limit: "1000",
    });
  });

  it("reads on when more datasets wait than one answer holds", async () => {
    const waiting = Array.from({ length: 1216 }, (_, i): [number, number] => [i + 1, i + 1]);
    respond.mockImplementationOnce(rows(...waiting.slice(0, 1000))).mockImplementationOnce(rows(...waiting.slice(1000)));
    const { result } = setup([1216]);
    await waitFor(() => expect(result.current.data?.[1216]?.current_position).toBe(1216));

    expect(request).toHaveBeenCalledTimes(2);
    expect(new URL(String(request.mock.calls[1][0])).searchParams.get("offset")).toBe("1000");
  });

  it("keeps the later position of a dataset that waits twice", async () => {
    respond.mockImplementation(rows([7, 2], [7, 30]));
    const { result } = setup([7]);
    await waitFor(() => expect(result.current.data?.[7]?.current_position).toBe(30));
  });

  it("asks nothing for an account without datasets", async () => {
    setup(undefined);
    setup([]);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(request).not.toHaveBeenCalled();
  });

  it("finds a dataset that is queued between polls, and checks at once when a dataset is added", async () => {
    const { result, rerender } = setup([7]);
    await waitFor(() => expect(result.current.data).toEqual({}));

    respond.mockImplementation(rows([7, 3]));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(result.current.data?.[7]?.current_position).toBe(3));

    respond.mockImplementation(rows([7, 3], [8, 4]));
    const before = request.mock.calls.length;
    rerender({ ids: [7, 8] });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.data?.[8]?.current_position).toBe(4));
    expect(request).toHaveBeenCalledTimes(before + 1);
  });

  it("stops polling in a hidden tab and while offline", async () => {
    const { result } = setup([7]);
    await waitFor(() => expect(result.current.data).toEqual({}));
    expect(request).toHaveBeenCalledTimes(1);

    act(() => focusManager.setFocused(false));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(request).toHaveBeenCalledTimes(1);

    act(() => onlineManager.setOnline(false));
    act(() => focusManager.setFocused(true));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(request).toHaveBeenCalledTimes(1);

    respond.mockImplementation(rows([7, 3]));
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(result.current.data?.[7]?.current_position).toBe(3));
  });

  it("reports a failed check and recovers on the next poll", async () => {
    respond.mockImplementation(() => Response.json({ message: "unavailable" }, { status: 503 }));
    const { result } = setup([7]);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(request).toHaveBeenCalledTimes(2);

    respond.mockImplementation(rows([7, 3]));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(result.current.data?.[7]?.current_position).toBe(3));
  });
});
