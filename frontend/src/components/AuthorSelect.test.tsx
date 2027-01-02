// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

const { requests } = vi.hoisted(() => ({
  requests: [] as { table: string; settle: (answer: { data: unknown; error: unknown }) => void }[],
}));

vi.mock("../hooks/useAuthProvider", () => ({
  useAuth: () => ({ status: "authenticated", user: { id: "user-1" }, session: null }),
}));

vi.mock("../hooks/useSupabase", () => ({
  supabase: {
    from: (table: string) => ({
      select: () => ({
        maybeSingle: () => new Promise((settle) => requests.push({ table, settle })),
      }),
    }),
  },
}));

import AuthorSelect from "./AuthorSelect";

const NAMES = { data: { contributor_names: ["Grace  Hopper", "Ada Lovelace"] }, error: null };

function AuthorField() {
  const [value, setValue] = useState<string[]>([]);
  return (
    <>
      <AuthorSelect value={value} onChange={setValue} />
      <p data-testid="value">{value.join("|")}</p>
    </>
  );
}

function renderField() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuthorField />
    </QueryClientProvider>,
  );
  return screen.getByRole("combobox") as HTMLInputElement;
}

const suggestions = () =>
  [...document.querySelectorAll(".ant-select-item-option")].map((option) => option.textContent);

beforeAll(() => {
  // rc-virtual-list and antd read layout APIs that jsdom lacks.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  requests.length = 0;
});

describe("AuthorSelect", () => {
  it("suggests contributors from one home stats request, never the dataset archive", async () => {
    const input = renderField();
    fireEvent.mouseDown(input);
    expect(screen.getByRole("status", { name: "Loading author suggestions" })).toBeTruthy();

    await act(async () => requests[0].settle(NAMES));

    await waitFor(() => expect(suggestions()).toEqual(["Ada Lovelace", "Grace Hopper"]));
    expect(requests.map((request) => request.table)).toEqual(["public_home_stats"]);
  });

  it("keeps names and text typed before the suggestions arrive", async () => {
    const input = renderField();
    fireEvent.change(input, { target: { value: "New Person" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    fireEvent.change(input, { target: { value: "Ada" } });

    await act(async () => requests[0].settle(NAMES));

    expect(screen.getByTestId("value").textContent).toBe("New Person");
    expect(input.value).toBe("Ada");
    await waitFor(() => expect(suggestions()).toContain("Ada Lovelace"));
  });

  it("takes typed names when suggestions fail, and retries on request", async () => {
    const input = renderField();
    await act(async () => requests[0].settle({ data: null, error: new Error("offline") }));
    fireEvent.change(input, { target: { value: "New Person" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    expect(screen.getByTestId("value").textContent).toBe("New Person");

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await act(async () => requests[1].settle(NAMES));

    await waitFor(() => expect(suggestions()).toEqual(expect.arrayContaining(["Ada Lovelace", "Grace Hopper"])));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("value").textContent).toBe("New Person");
  });
});
