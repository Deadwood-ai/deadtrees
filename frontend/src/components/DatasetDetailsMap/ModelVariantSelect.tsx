import { Select } from "antd";
import { ILabel } from "../../types/labels";

// Label a model-prediction variant by its module + checkpoint so auditors can
// tell different checkpoints of the same module apart (they share `module`).
export const variantOptionLabel = (label: ILabel): string => {
  const module = label.model_config?.module;
  const checkpoint = label.model_config?.checkpoint_name;
  if (typeof module === "string" && typeof checkpoint === "string") {
    return `${module} · ${checkpoint}`;
  }
  if (typeof checkpoint === "string") return checkpoint;
  if (typeof module === "string") return module;
  return `Label #${label.id}`;
};

interface ModelVariantSelectProps {
  /** the layer's active model-prediction labels (useModelVariantLabels) */
  variants: ILabel[];
  /** the label shown; null shows the first */
  value: number | null | undefined;
  onChange?: (labelId: number) => void;
  /** the preferred model's label, marked "(preferred)" */
  preferredId?: number | null;
  testId?: string;
}

/** Picks which model's prediction of a layer is shown: on the dataset page's layer panel and in
 * the Audit Review (its prediction steps and its map's layer panel, which share the choice). */
export default function ModelVariantSelect({ variants, value, onChange, preferredId, testId }: ModelVariantSelectProps) {
  return (
    <Select
      size="small"
      value={value ?? variants[0]?.id}
      onChange={onChange}
      className="w-full text-xs"
      popupMatchSelectWidth={false}
      options={variants.map((l) => ({
        value: l.id,
        label: l.id === preferredId ? `${variantOptionLabel(l)} (preferred)` : variantOptionLabel(l),
      }))}
      data-testid={testId}
    />
  );
}
