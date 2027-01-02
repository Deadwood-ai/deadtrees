// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Answer = { data: unknown; error: unknown };
const { requests, answers } = vi.hoisted(() => ({
  requests: [] as string[],
  answers: {} as Record<string, () => Promise<Answer>>,
}));

// The network boundary: a PostgREST query is sent when it is awaited.
vi.mock("./useSupabase", () => ({
  supabase: {
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        then: (resolve: (value: Answer) => void, reject: (reason: unknown) => void) => {
          requests.push(table);
          return answers[table]().then(resolve, reject);
        },
      };
      return query;
    },
  },
}));

import { Settings } from "../config";
import { useDatasetLabels } from "./useDatasetLabels";

const label = (id: number, module: string) => ({
  id,
  label_source: "model_prediction",
  model_config: { module },
  is_active: true,
});
const labelRequests = () => requests.filter((table) => table === Settings.LABELS_TABLE);

function renderLabels() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useDatasetLabels({ datasetId: 7 }), { wrapper });
}

beforeEach(() => {
  requests.length = 0;
  answers[Settings.LABELS_TABLE] = async () => ({ data: [label(1, "old"), label(2, "new")], error: null });
  answers.v2_model_preferences = async () => ({
    data: [{ label_data: "deadwood", model_config: { module: "new" } }],
    error: null,
  });
});
afterEach(cleanup);

describe("useDatasetLabels", () => {
  it("fetches the labels once and shows none until the preferred model is known", async () => {
    let answerPreferences: (answer: Answer) => void = () => {};
    const preferences = await answers.v2_model_preferences();
    answers.v2_model_preferences = () => new Promise((resolve) => (answerPreferences = resolve));

    const { result } = renderLabels();
    // Both requests go out together.
    await waitFor(() => expect(requests).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result.current.data).toBeUndefined();

    answerPreferences(preferences);
    await waitFor(() => expect(result.current.data?.id).toBe(2));
    expect(labelRequests()).toHaveLength(1);
  });

  it("shows a dataset's only label without waiting for the preferences", async () => {
    answers[Settings.LABELS_TABLE] = async () => ({ data: [label(1, "old")], error: null });
    answers.v2_model_preferences = () => new Promise(() => {});

    const { result } = renderLabels();
    await waitFor(() => expect(result.current.data?.id).toBe(1));
  });
});
