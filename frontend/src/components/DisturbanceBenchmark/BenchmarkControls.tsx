import {
  LeftOutlined,
  MinusOutlined,
  PlusOutlined,
  RightOutlined,
  InfoCircleOutlined,
} from "@ant-design/icons";
import { Button, Popover, Radio, Space } from "antd";
import type { BenchmarkResampling } from "./types";

export function BenchmarkResamplingControl({
  value,
  onChange,
}: {
  value: BenchmarkResampling;
  onChange: (value: BenchmarkResampling) => void;
}) {
  return (
    <div className="db-resampling-control">
      <Radio.Group
        size="small"
        value={value}
        aria-label="Product resampling"
        onChange={(event) =>
          onChange(event.target.value as BenchmarkResampling)
        }
      >
        <Radio.Button value="bilinear">Bilinear</Radio.Button>
        <Radio.Button value="nearest">Nearest Neighbour</Radio.Button>
      </Radio.Group>
      <Popover
        trigger={["hover", "focus", "click"]}
        title="Product resampling"
        content={
          <p className="db-product-popover">
            Both settings use 15% for DTE tree-cover loss and standing deadwood
            increase, and 10% for TCD. Bilinear interpolates cover values before
            thresholding. Nearest neighbour thresholds each source pixel first,
            then transfers its class to the evaluation grid. The maps and scores
            switch together.
          </p>
        }
      >
        <Button
          type="text"
          size="small"
          icon={<InfoCircleOutlined />}
          aria-label="About product resampling"
        />
      </Popover>
    </div>
  );
}

/** Minus / value / plus / reset, for the tile size and the linked image zoom. */
export function BenchmarkZoomControl({
  value,
  min,
  max,
  label,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  onChange: (value: number) => void;
}) {
  return (
    <Space.Compact size="small" aria-label={label}>
      <Button
        icon={<MinusOutlined />}
        disabled={value <= min}
        onClick={() => onChange(Math.max(min, value - 0.5))}
        aria-label={`${label}: smaller`}
      />
      <Button className="pointer-events-none min-w-12 tabular-nums">
        {value.toFixed(1)}×
      </Button>
      <Button
        icon={<PlusOutlined />}
        disabled={value >= max}
        onClick={() => onChange(Math.min(max, value + 0.5))}
        aria-label={`${label}: larger`}
      />
      <Button disabled={value === min} onClick={() => onChange(min)}>
        Reset
      </Button>
    </Space.Compact>
  );
}

/** Previous / position / next, for image sequences. */
export function BenchmarkPager({
  position,
  label,
  canPrevious,
  canNext,
  onPrevious,
  onNext,
}: {
  position: string;
  label: string;
  canPrevious: boolean;
  canNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
}) {
  return (
    <Space size={8} align="center">
      <Button
        size="small"
        icon={<LeftOutlined />}
        disabled={!canPrevious}
        onClick={onPrevious}
        aria-label={`Previous ${label}`}
      />
      <span className="min-w-14 text-center text-[13px] tabular-nums text-gray-600">
        {position}
      </span>
      <Button
        size="small"
        icon={<RightOutlined />}
        disabled={!canNext}
        onClick={onNext}
        aria-label={`Next ${label}`}
      />
    </Space>
  );
}
