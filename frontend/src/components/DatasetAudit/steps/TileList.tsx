import { useEffect, useMemo, useState } from "react";
import { Table } from "antd";
import { usePatchQualityTiles } from "../../../hooks/usePatchQuality";
import type { IPatchQualityLayer, IPatchQualityTile, ITileReview } from "../../../types/auditChecks";
import { insideAoi, newestTileReview, probability } from "../../../utils/patchQuality";
import { InlineEmpty, InlineLoadError, TableSkeleton } from "../../SectionStates";
import { VerdictTag } from "../review/ClassifierVerdict";

const PAGE = 10;

interface TileListProps {
	datasetId: number;
	scoring: IPatchQualityLayer;
	/** the selected tile, whose page the list shows */
	tile: string | null;
	onSelectTile: (tile: string) => void;
	/** the dataset's tile reviews, newest first */
	reviews: ITileReview[];
}

/** A scoring's tiles ranked by p major, the highest first: the classifier's verdict, p major, the
 * share inside the AOI (tiles under 90 % are not counted and shown faint) and the newest verdict a
 * person gave on this prediction. A click opens the tile on the map. */
export default function TileList({ datasetId, scoring, tile, onSelectTile, reviews }: TileListProps) {
	const { data: tiles, isLoading, isError, refetch } = usePatchQualityTiles(datasetId, scoring.scoring_id);
	const rank = useMemo(() => new Map((tiles ?? []).map((t, i) => [t.id, i + 1])), [tiles]);
	const [page, setPage] = useState(1);
	// a tile picked on the map or in the panel brings its page
	const position = tile ? (rank.get(tile) ?? 0) : 0;
	useEffect(() => {
		if (position) setPage(Math.ceil(position / PAGE));
	}, [position]);

	if (isLoading) return <TableSkeleton rows={4} label="Loading the tiles" />;
	if (isError) return <InlineLoadError message="The tiles couldn’t load." onRetry={() => void refetch()} />;
	if (!tiles?.length) return <InlineEmpty>The classifier stored no tiles for this prediction.</InlineEmpty>;
	return (
		<div data-testid="audit-tile-list">
			<Table<IPatchQualityTile>
				size="small"
				rowKey="id"
				dataSource={tiles}
				pagination={{ current: page, pageSize: PAGE, onChange: setPage, simple: true, size: "small", showSizeChanger: false }}
				onRow={(t) => ({ onClick: () => onSelectTile(t.id), className: "cursor-pointer" })}
				rowClassName={(t) => `${t.id === tile ? "bg-sky-50" : ""} ${insideAoi(t) ? "" : "text-gray-400 opacity-70"}`}
				columns={[
					{ title: "#", key: "rank", width: 48, render: (_, t) => rank.get(t.id) },
					{ title: "Verdict", key: "verdict", render: (_, t) => <VerdictTag verdict={t.verdict} /> },
					{ title: "p major", dataIndex: "p_major", align: "right", render: (p: number) => probability(p) },
					{ title: "In AOI", dataIndex: "aoi_share", align: "right", render: (share: number) => `${Math.round(share * 100)}%` },
					{
						title: "Person",
						key: "person",
						render: (_, t) => {
							const review = newestTileReview(reviews, t.tile_id, scoring.layer, scoring.label_id);
							return review ? <VerdictTag verdict={review.verdict} /> : null;
						},
					},
				]}
			/>
		</div>
	);
}
