// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ILabelingRow } from "../../../hooks/useLabelingQueue";

const queue = vi.hoisted(() => ({ data: [] as ILabelingRow[], isLoading: false, isError: false, refetch: vi.fn() }));
const add = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
const remove = vi.hoisted(() => vi.fn());

vi.mock("../../../hooks/useSupabase", () => ({ supabase: {} }));
vi.mock("../../../hooks/useLabelingQueue", async (original) => ({
	...(await original<typeof import("../../../hooks/useLabelingQueue")>()),
	useLabelingQueue: () => queue,
	useLabelers: () => ({ data: [{ id: "u1", email: "belqis@example.com" }] }),
	useAddToLabelingQueue: () => ({ mutateAsync: add, isPending: false }),
	useUpdateLabelingQueue: () => ({ mutateAsync: update }),
	useRemoveFromLabelingQueue: () => ({ mutateAsync: remove }),
}));

import LabelingQueueTab from "./LabelingQueueTab";

const row = (dataset_id: number, patch: Partial<ILabelingRow> = {}): ILabelingRow => ({
	dataset_id,
	status: "todo",
	assigned_to: null,
	updated_by: "u1",
	updated_at: "2026-11-30T10:00:00Z",
	started_at: null,
	...patch,
});

const show = () =>
	render(
		<MemoryRouter>
			<LabelingQueueTab />
		</MemoryRouter>,
	);

beforeAll(() => {
	// Ant Design's table reads the breakpoints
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
beforeEach(() => {
	queue.data = [row(5428, { status: "in_progress", assigned_to: "u1", started_at: "2026-11-29T09:00:00Z" }), row(5430)];
	add.mockReset().mockResolvedValue(undefined);
	update.mockReset().mockResolvedValue(undefined);
	remove.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("LabelingQueueTab", () => {
	it("lists each dataset with its status counts, who changed it last and an Open link", () => {
		show();
		const rows = screen.getAllByRole("row").slice(1);
		expect(rows).toHaveLength(2);
		expect(within(rows[0]).getByText("5428")).toBeTruthy();
		expect(within(rows[0]).getByText(/by belqis/)).toBeTruthy();
		expect(within(rows[1]).getByText("–")).toBeTruthy();
		expect(screen.getByText("To do: 1")).toBeTruthy();
		expect(screen.getByText("In progress: 1")).toBeTruthy();
		expect(within(rows[0]).getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/dataset/5428");
	});

	it("adds a dataset by its ID and names a refused one", async () => {
		show();
		const input = screen.getByLabelText("Dataset ID to add");
		fireEvent.change(input, { target: { value: " 7662 " } });
		fireEvent.click(screen.getByRole("button", { name: /Add/ }));
		await waitFor(() => expect(add).toHaveBeenCalledWith(7662));

		add.mockRejectedValueOnce({ code: "23503" });
		fireEvent.change(input, { target: { value: "999999" } });
		fireEvent.click(screen.getByRole("button", { name: /Add/ }));
		await screen.findByText("There is no dataset 999999");
	});

	it("takes a dataset off the list only after the confirm", async () => {
		show();
		fireEvent.click(screen.getByLabelText("Remove dataset 5430"));
		expect(remove).not.toHaveBeenCalled();
		fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
		await waitFor(() => expect(remove).toHaveBeenCalledWith(5430));
	});
});
