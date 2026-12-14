import { Tag, Tooltip } from "antd";
import { FALLBACK_AOI_HELP, isManualAoi } from "../../utils/aoiVersion";

/** Tags a person's AOI: "manual", or "fallback" when it counts only without a model AOI. */
export default function AoiKindTag({ source, fallback }: { source: string | null; fallback: boolean }) {
	if (fallback) {
		return (
			<Tooltip title={FALLBACK_AOI_HELP}>
				<Tag color="gold" className="m-0">fallback</Tag>
			</Tooltip>
		);
	}
	return isManualAoi(source) ? <Tag color="purple" className="m-0">manual</Tag> : null;
}
