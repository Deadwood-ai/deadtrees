import { Segmented, Tag, Typography } from "antd";
import { EditOutlined } from "@ant-design/icons";
import type { LayerType } from "../../hooks/useSaveCorrections";

interface EditingSidebarProps {
  layerType: LayerType;
  /** Shows the layer switch (also keys 1 and 2). */
  onSwitchLayer?: (layer: LayerType) => void;
  switchDisabled?: boolean;
}

const SHORTCUTS: [string, string][] = [
  ["A", "Draw"],
  ["D", "Delete"],
  ["G", "Merge 2"],
  ["X", "Clip 2"],
  ["C", "Cut hole"],
  ["S", "AI box"],
  ["Q", "Add area"],
  ["E", "Remove area"],
  ["F", "Find in area"],
  ["T", "Copy over"],
  ["⌘Z", "Undo"],
  ["⌘S", "Save"],
  ["Esc", "Stop tool"],
];

/** The editing panel beside the map: which layer is edited, and the editor's keys. */
export default function EditingSidebar({ layerType, onSwitchLayer, switchDisabled }: EditingSidebarProps) {
  const layerName = layerType === "deadwood" ? "Deadwood cover" : "Tree cover";

  return (
    <div className="space-y-3 p-1 text-xs">
      <div>
        <div className="mb-2 flex items-center gap-2">
          <EditOutlined className="text-blue-600" />
          <Typography.Text strong className="text-sm">
            {onSwitchLayer ? "Editing" : `Editing ${layerName}`}
          </Typography.Text>
        </div>
        {/* The active layer is filled in its own colour, so it is plain which one is edited. */}
        {onSwitchLayer && (
          <Segmented
            block
            size="small"
            className="dt-editing-switch"
            data-layer={layerType}
            value={layerType}
            disabled={switchDisabled}
            onChange={(value) => onSwitchLayer(value as LayerType)}
            options={[
              { label: "Deadwood (1)", value: "deadwood" },
              { label: "Tree cover (2)", value: "forest_cover" },
            ]}
          />
        )}
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        {SHORTCUTS.map(([key, label]) => (
          <div key={key} className="flex items-center gap-1.5">
            <Tag className="m-0 w-8 text-center font-mono text-[10px]">{key}</Tag>
            <span className="truncate text-gray-600">{label}</span>
          </div>
        ))}
      </div>

      <div className="text-gray-500">Click a polygon to select it. Shift+click or Shift+drag a box adds more.</div>
    </div>
  );
}
