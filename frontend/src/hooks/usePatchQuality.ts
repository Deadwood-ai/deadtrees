import { useQuery, useQueryClient } from "@tanstack/react-query";
import { audit } from "./useAuditChecks";
import { allRows } from "../utils/allRows";
import { tileKey } from "../utils/patchQuality";
import type { IPatchQualityTile } from "../types/auditChecks";

type TileRow = Omit<IPatchQualityTile, "id">;

/** Every scoring of a dataset starts with this key: they share the grid, so a new audit tile id reaches them all. */
const datasetTilesKey = (datasetId: number) => ["patch-quality-tiles", datasetId];

/** A scoring's tiles with footprints and verdicts, the highest p_major first (audit.patch_quality_tiles, auditors only). */
export function usePatchQualityTiles(datasetId: number, scoringId: number | undefined) {
	return useQuery({
		queryKey: [...datasetTilesKey(datasetId), scoringId],
		queryFn: async (): Promise<IPatchQualityTile[]> => {
			const rows = await allRows<TileRow>((from, to) =>
				audit()
					.rpc("patch_quality_tiles", { p_scoring_id: scoringId })
					.order("p_major", { ascending: false })
					.order("pixel_y0")
					.order("pixel_x0")
					.range(from, to),
			);
			return rows.map((t) => ({ ...t, id: tileKey(t) }));
		},
		enabled: scoringId !== undefined,
		// a scoring's verdicts never change: a new one is a new scoring
		staleTime: 10 * 60_000,
	});
}

/** The audit tile of a classifier tile, made on first use (audit.ensure_tile): a tile review and the
 * frozen pictures point to it. The dataset's tile lists learn its id. */
export function useEnsureTile(datasetId: number) {
	const queryClient = useQueryClient();
	return async (tile: Pick<IPatchQualityTile, "pixel_x0" | "pixel_y0" | "tile_id">): Promise<number> => {
		if (tile.tile_id !== null) return tile.tile_id;
		const { data, error } = await audit().rpc("ensure_tile", { p_dataset_id: datasetId, p_pixel_x0: tile.pixel_x0, p_pixel_y0: tile.pixel_y0 });
		if (error) throw error;
		const id = data as number;
		const same = (t: IPatchQualityTile) => t.pixel_x0 === tile.pixel_x0 && t.pixel_y0 === tile.pixel_y0;
		queryClient.setQueriesData<IPatchQualityTile[]>({ queryKey: datasetTilesKey(datasetId) }, (tiles) => tiles?.map((t) => (same(t) ? { ...t, tile_id: id } : t)));
		return id;
	};
}
