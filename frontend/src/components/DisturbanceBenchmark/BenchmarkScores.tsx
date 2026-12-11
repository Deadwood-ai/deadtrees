import type { IBenchmarkEvaluation } from "./types";

export default function BenchmarkScores({
  counts,
}: {
  counts?: IBenchmarkEvaluation["counts"];
}) {
  const percent = (numerator: number, denominator: number) =>
    denominator > 0 ? `${((100 * numerator) / denominator).toFixed(0)}%` : "NA";

  return (
    <div className="db-product-scores" aria-label="Validation results">
      <span title="Precision = TP / (TP + FP). NA means no predicted positives, or missing counts.">
        <abbr title="Precision">
          <span className="db-score-full">Precision</span>
          <span className="db-score-short" aria-label="Precision">
            P
          </span>
        </abbr>{" "}
        <strong>
          {counts ? percent(counts.tp, counts.tp + counts.fp) : "NA"}
        </strong>
      </span>

      <span title="Recall = TP / (TP + FN). NA means no reference positives, or missing counts.">
        <abbr title="Recall">
          <span className="db-score-full">Recall</span>
          <span className="db-score-short" aria-label="Recall">
            R
          </span>
        </abbr>{" "}
        <strong>
          {counts ? percent(counts.tp, counts.tp + counts.fn) : "NA"}
        </strong>
      </span>

      <span title="F1 = 2TP / (2TP + FP + FN). NA means an undefined score or missing counts.">
        F1{" "}
        <strong>
          {counts
            ? percent(2 * counts.tp, 2 * counts.tp + counts.fp + counts.fn)
            : "NA"}
        </strong>
      </span>
    </div>
  );
}
