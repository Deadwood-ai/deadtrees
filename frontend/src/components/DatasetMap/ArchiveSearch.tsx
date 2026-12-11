import { Button, Dropdown, Input } from "antd";
import {
  CloseCircleOutlined,
  DownOutlined,
  EnterOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { ArchiveSearchMode } from "../../hooks/useArchiveSearch";

interface Props {
  mode: ArchiveSearchMode;
  value: string;
  loading: boolean;
  onChange: (value: string) => void;
  onModeChange: (mode: ArchiveSearchMode) => void;
  onSubmit: () => void;
}

const MODE_LABEL: Record<ArchiveSearchMode, string> = {
  text: "Text",
  visual: "Visual search",
};

/**
 * One search field for the archive. It searches authors, places and the
 * uploaders' additional information by default; the in-field mode menu switches it to
 * visual search, which matches a description against what the imagery shows.
 */
export default function ArchiveSearch({
  mode,
  value,
  loading,
  onChange,
  onModeChange,
  onSubmit,
}: Props) {
  const isVisual = mode === "visual";
  return (
    <div className="dt-archive-search">
      <SearchOutlined aria-hidden className="dt-archive-search-icon" />
      <Input
        variant="borderless"
        aria-label={isVisual ? "Visual search" : "Search authors, places or descriptions"}
        placeholder={isVisual ? "What is visible, e.g. fallen trees" : "Author, place or description"}
        data-testid="dataset-search-input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onPressEnter={onSubmit}
        allowClear={{
          clearIcon: <CloseCircleOutlined aria-label="Clear search" />,
        }}
      />
      <Dropdown
        trigger={["click"]}
        menu={{
          selectedKeys: [mode],
          items: [
            { key: "text", label: MODE_LABEL.text },
            { key: "visual", label: MODE_LABEL.visual },
          ],
          onClick: ({ key }) => onModeChange(key as ArchiveSearchMode),
        }}
      >
        <Button
          type="text"
          size="small"
          aria-label="Search mode"
          className="dt-archive-search-mode"
        >
          {MODE_LABEL[mode]} <DownOutlined />
        </Button>
      </Dropdown>
      {isVisual && (
        <Button
          type="text"
          size="small"
          aria-label="Run visual search"
          icon={<EnterOutlined />}
          loading={loading}
          disabled={!value.trim()}
          onClick={onSubmit}
        />
      )}
    </div>
  );
}
