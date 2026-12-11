import { Button, Card, Space, Divider } from "antd";
import {
  SaveOutlined,
  StopOutlined,
  EditOutlined,
  ScissorOutlined,
  MergeCellsOutlined,
  RobotOutlined,
  DeleteOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import AreaToolsPanel, { type AreaToolsPanelProps } from "./AreaToolsPanel";

interface Props {
  type: "deadwood" | "forest_cover";
  isDrawing: boolean;
  hasSelection: boolean;
  selectionCount: number;
  isAIActive: boolean;
  isAIProcessing: boolean;
  onToggleDraw: () => void;
  onCutHole: () => void;
  onMerge: () => void;
  onClip: () => void;
  onToggleAI: () => void;
  /** Layer switch, area tools and copy between layers; editors without them leave this out. */
  areaTools?: AreaToolsPanelProps;
  onDeleteSelected: () => void;
  /** An AI outline is being shaped: Delete removes it. */
  canDeleteAIOutline?: boolean;
  onUndo: () => void;
  canUndo: boolean;
  onSave: () => void;
  /** A save is running: the Save button shows it and takes no second click. */
  isSaving?: boolean;
  onCancel: () => void;
  position?: "top-right" | "top-left";
  title?: string; // Allow custom title
  className?: string; // Allow custom container classes like overriding top offset
}

export default function EditorToolbar({
  type,
  isDrawing,
  hasSelection,
  selectionCount,
  isAIActive,
  isAIProcessing,
  onToggleDraw,
  onCutHole,
  onMerge,
  onClip,
  onToggleAI,
  areaTools,
  onDeleteSelected,
  canDeleteAIOutline = false,
  onUndo,
  canUndo,
  onSave,
  isSaving = false,
  onCancel,
  position = "top-right",
  title,
  className,
}: Props) {
  const displayTitle = title || `Editing ${type === "deadwood" ? "deadwood cover" : "tree cover"}`;

  return (
    // The toolbar never grows past the map's bottom edge; its body scrolls instead, so Save and
    // Cancel stay reachable on short screens.
    <div
      className={`absolute ${position === "top-right" ? "right-4" : "left-4"} ${className || "top-32"} z-20 flex`}
      style={{ maxHeight: "calc(100% - 9rem)" }}
    >
      <Card
        title={displayTitle}
        className="flex max-h-full flex-col shadow-lg"
        style={{ width: areaTools ? 200 : 180 }}
        styles={{ body: { overflowY: "auto", minHeight: 0 } }}
        size="small"
      >
        <Space direction="vertical" size="small" className="w-full">
          {/* Draw Toggle */}
          <Button
            icon={isDrawing ? <StopOutlined /> : <EditOutlined />}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleDraw();
            }}
            block
            type={isDrawing ? "primary" : "default"}
            htmlType="button"
            title="Draw polygon (A) - Click to draw vertices, or hold Shift for freehand"
          >
            {isDrawing ? "Stop (A)" : "Draw (A)"}
          </Button>

          {/* Cut Hole */}
          <Button
            icon={<ScissorOutlined />}
            onClick={onCutHole}
            disabled={!hasSelection || selectionCount !== 1}
            block
            title="Cut hole or trim (C) - Select one polygon, then draw. Hold Shift for freehand."
          >
            Cut (C) {hasSelection && selectionCount === 1 ? "✓" : ""}
          </Button>

          {/* Merge */}
          <Button
            icon={<MergeCellsOutlined />}
            onClick={onMerge}
            disabled={!hasSelection || selectionCount !== 2}
            block
            title="Merge 2 polygons (G) - Works with overlapping or nested polygons"
          >
            Merge (G) {hasSelection && selectionCount === 2 ? `✓` : ""}
          </Button>

          {/* Clip */}
          <Button
            icon={<ScissorOutlined rotate={90} />}
            onClick={onClip}
            disabled={!hasSelection || selectionCount !== 2}
            block
            title="Clip overlap (X) - Removes smaller polygon from larger"
          >
            Clip (X) {hasSelection && selectionCount === 2 ? `✓` : ""}
          </Button>

          {/* AI Segmentation */}
          <Button
            icon={<RobotOutlined />}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleAI();
            }}
            loading={isAIProcessing}
            block
            type={isAIActive ? "primary" : "default"}
            title={
              isAIActive
                ? "Finish AI (S): keeps the outline and selects it. Clicking the outline does the same."
                : "AI outline (S): drag a box around one crown or patch; the AI outlines it"
            }
            htmlType="button"
          >
            {isAIActive ? "Finish AI (S)" : "AI (S)"}
          </Button>

          {areaTools && (
            <>
              <Divider style={{ margin: "4px 0" }} />
              <AreaToolsPanel {...areaTools} />
              <Divider style={{ margin: "4px 0" }} />
            </>
          )}

          {/* Delete */}
          <Button
            icon={<DeleteOutlined />}
            onClick={onDeleteSelected}
            disabled={!canDeleteAIOutline && (!hasSelection || selectionCount === 0)}
            danger
            block
            title={
              canDeleteAIOutline
                ? "Delete the AI outline (D)"
                : "Delete selected (D). Shift+click or Shift+drag a box to select several."
            }
          >
            Delete (D) {hasSelection && selectionCount > 0 ? `(${selectionCount})` : ""}
          </Button>

          {/* Undo */}
          <Button
            icon={<UndoOutlined />}
            onClick={onUndo}
            disabled={!canUndo}
            block
            title="Undo last action (Ctrl/Cmd+Z)"
          >
            Undo (⌘Z)
          </Button>

          <Divider style={{ margin: "8px 0" }} />

          {/* Save/Cancel */}
          <Button
            type="primary"
            icon={<SaveOutlined />}
            onClick={onSave}
            loading={isSaving}
            block
            htmlType="button"
            title="Save changes (Ctrl/Cmd+S)"
          >
            Save (⌘S)
          </Button>

          <Button onClick={onCancel} block htmlType="button">
            Cancel
          </Button>
        </Space>
      </Card>
    </div>
  );
}
