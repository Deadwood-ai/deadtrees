import type { ComponentProps } from "react";
import { Button, Select, Tag, Tooltip, message } from "antd";
import { LockOutlined } from "@ant-design/icons";
import type { IAuditDatasetResult } from "../../../types/auditChecks";
import { useDatasetAOIVersions, usePickDatasetAOI } from "../../../hooks/useDatasetAudit";
import { isAuditLeaseConflict } from "../../../hooks/useAuditLock";
import { FROZEN_AOI_HELP, aoiVersionLabel, isManualAoi } from "../../../utils/aoiVersion";
import AuditAOICard from "../AuditAOICard";

const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "–");

export interface AoiPickProps {
	/** this page's audit lease; without it the pick cannot change */
	leaseId: string | null;
	/** unsaved AOI edits on the map: save or discard them before choosing another AOI */
	editsPending: boolean;
}

interface AoiStepProps {
	datasetId: number;
	result: IAuditDatasetResult | null | undefined;
	editor: ComponentProps<typeof AuditAOICard>;
	pick: AoiPickProps;
}

/** Step 2: the area of interest that counts, which of the dataset's AOIs it is, and its editing
 * on the map. A reviewer can choose any model version's or manual AOI, which freezes it: it is
 * used for exports and shown to users, and stays when a new model version arrives. Unfrozen, a
 * manual AOI counts, else the newest model version's. */
export default function AoiStep({ datasetId, result, editor, pick }: AoiStepProps) {
	const { data: versions = [] } = useDatasetAOIVersions(datasetId);
	const { mutate: pickAOI, isPending } = usePickDatasetAOI();
	const exists = !result?.aoi_exists ? "No" : result.aoi_empty ? "Empty: the model found no usable area" : "Yes";
	const rows: [string, string][] = [
		["Exists", exists],
		["Created", day(result?.aoi_created_at)],
		["Model version", result?.aoi_model_version ?? "–"],
	];
	const locked = !pick.leaseId || pick.editsPending || isPending;
	const choose = (aoiId: number | null) => {
		if (!pick.leaseId) return;
		pickAOI(
			{ datasetId, aoiId, leaseId: pick.leaseId },
			{
				onError: (error) =>
					message.error(isAuditLeaseConflict(error) ? "Another review page holds this dataset. The AOI was not changed." : "The AOI was not changed. Please try again."),
			},
		);
	};
	return (
		<div className="flex flex-col gap-2" data-testid="audit-aoi-step">
			<div className="flex flex-col gap-1">
				<span className="text-xs text-gray-500">AOI used for exports and shown to users</span>
				<Select
					size="small"
					data-testid="audit-aoi-pick"
					value={result?.aoi_id ?? undefined}
					placeholder="No AOI yet"
					disabled={locked || versions.length < 2}
					loading={isPending}
					onChange={(aoiId: number) => choose(aoiId)}
					options={versions.map((v) => ({ value: v.id, label: `${aoiVersionLabel(v)} · ${day(v.created_at)}` }))}
				/>
				{result?.aoi_exists && (
					<span className="flex flex-wrap items-center gap-1 text-xs text-gray-500">
						{result.aoi_selected && (
							<Tooltip title={FROZEN_AOI_HELP}>
								<Tag color="blue" icon={<LockOutlined />} className="m-0">
									Frozen · {day(result.aoi_selected_at)}
								</Tag>
							</Tooltip>
						)}
						{isManualAoi(result.aoi_source) && <Tag color="purple" className="m-0">manual</Tag>}
						{result.aoi_selected ? (
							<Button size="small" type="link" className="px-1" disabled={locked} onClick={() => choose(null)}>
								Unfreeze
							</Button>
						) : (
							"Default: a manual AOI, else the newest model version's. Choosing one freezes it."
						)}
					</span>
				)}
				{pick.editsPending && <span className="text-xs text-gray-500">Save or discard the AOI edits to choose another AOI.</span>}
			</div>
			<dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
				{rows.map(([label, value]) => (
					<div key={label} className="contents">
						<dt className="text-gray-500">{label}</dt>
						<dd className="m-0">{value}</dd>
					</div>
				))}
			</dl>
			<div className="text-xs text-gray-600">Edit the area of interest on the map. The later checks run inside it.</div>
			<AuditAOICard {...editor} />
		</div>
	);
}
