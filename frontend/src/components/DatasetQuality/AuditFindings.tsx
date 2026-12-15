import { Popover, Tag, Typography } from "antd";
import { InfoCircleOutlined } from "@ant-design/icons";
import { useDatasetAuditSummary } from "../../hooks/useDatasetAuditSummary";
import { georefFinding, predictionFinding } from "../../utils/datasetAuditSummary";
import { InlineSkeleton } from "../SectionStates";
import { InfoRow, Pending } from "./InfoRow";

/** The georeferencing finding of the audit. */
export const GeorefRow = ({ datasetId }: { datasetId: number }) => {
  const { data: summary, isLoading } = useDatasetAuditSummary(datasetId);
  return (
    <InfoRow label="Georeferencing" tooltip="How far the image is off compared with reference aerial or satellite imagery: about 90% of the image lies within this distance.">
      {isLoading ? (
        <InlineSkeleton label="Loading georeferencing" className="h-4 w-16" />
      ) : (
        <Typography.Text data-testid="dataset-audit-georef">{georefFinding(summary) ?? <Pending />}</Typography.Text>
      )}
    </InfoRow>
  );
};

const TILES_TOOLTIP =
  "Of the 51 m tiles at least 90% inside the area of interest (e.g. 12/400): how many show major errors (20% or more of the tile wrong) and minor ones, as judged by a trained image classifier. Tiles it finds ambiguous are not counted.";

/** One prediction's quality: its tile counts. */
const QualityRow = ({ label, finding, testId }: { label: string; finding: React.ReactNode; testId: string }) => (
  <div data-testid={testId}>
    <InfoRow label={label} tooltip={TILES_TOOLTIP}>
      <Typography.Text className="whitespace-nowrap">{finding}</Typography.Text>
    </InfoRow>
  </div>
);

/** What the segmentation model audit is and what its categories mean, behind the (i) of its panel. */
const AuditExplanation = () => (
  <div className="max-w-xs space-y-2 text-xs text-gray-600">
    <div>Output of an automated check by a trained image classifier on every 51 m tile of the orthophoto inside its area of interest.</div>
    <ul className="m-0 list-disc space-y-0.5 pl-4">
      <li>
        <b>Major</b>: 20% or more of the tile's prediction is wrong
      </li>
      <li>
        <b>Minor</b>: errors on under 20% of the tile
      </li>
      <li>
        <b>OK</b>: no relevant error
      </li>
    </ul>
    <div>Tiles on which no one could reliably tell what is right are not counted.</div>
  </div>
);

/** The quality of the predictions, from the patch classifier: how many of the tiles inside the
 * area of interest each prediction gets wrong. No person reviews them: pending until the
 * classifier scored the dataset, then shown. Marked experimental; the (i) explains it. Never the
 * cover estimates themselves. */
export const PredictionQuality = ({ datasetId }: { datasetId: number }) => {
  const { data: summary, isLoading } = useDatasetAuditSummary(datasetId);
  const finding = (total: number | null | undefined, major: number | null | undefined, minor: number | null | undefined) =>
    isLoading ? (
      <InlineSkeleton label="Loading prediction quality" className="h-4 w-16" />
    ) : (
      (predictionFinding(total ?? null, major ?? null, minor ?? null) ?? <Pending />)
    );
  return (
    <div className="space-y-3" data-testid="dataset-audit-findings">
      <div className="flex items-center gap-2">
        <Typography.Text strong>Segmentation model audit</Typography.Text>
        <Popover content={<AuditExplanation />} placement="left" trigger={["hover", "click"]}>
          <InfoCircleOutlined className="cursor-help text-gray-400" aria-label="About the segmentation model audit" data-testid="dataset-audit-info" />
        </Popover>
        <Tag color="purple" style={{ margin: 0, marginLeft: "auto" }}>
          Experimental
        </Tag>
      </div>
      <QualityRow label="Deadwood cover quality" testId="dataset-audit-deadwood" finding={finding(summary?.deadwood_total, summary?.deadwood_major, summary?.deadwood_minor)} />
      <QualityRow label="Tree cover quality" testId="dataset-audit-tree-cover" finding={finding(summary?.forest_cover_total, summary?.forest_cover_major, summary?.forest_cover_minor)} />
    </div>
  );
};
