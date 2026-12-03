import { useMemo, useState } from "react";
import { Input, Segmented } from "antd";
import { useBenchmarkAsset } from "./BenchmarkAccess";
import { filterBenchmarkSites } from "./benchmarkData";
import type { IBenchmarkSiteSummary } from "./types";

interface BenchmarkSitePickerProps {
  sites: IBenchmarkSiteSummary[];
  selected: string;
  onSelect: (id: string) => void;
}
export default function BenchmarkSitePicker({
  sites,
  selected,
  onSelect,
}: BenchmarkSitePickerProps) {
  const benchmarkAsset = useBenchmarkAsset();
  const [region, setRegion] = useState("global");
  const [query, setQuery] = useState("");
  const visible = useMemo(
    () => filterBenchmarkSites(sites, region, query),
    [sites, region, query],
  );
  return (
    <aside className="db-site-picker" aria-label="Reference site selection">
      <div className="db-picker-heading">
        <h2>Reference sites</h2>
        <span>N = {visible.length}</span>
      </div>
      <Input.Search
        className="mb-2"
        allowClear
        aria-label="Filter by site or drone dataset ID"
        placeholder="Site or dataset ID"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <Segmented
        block
        size="small"
        className="mb-3"
        aria-label="Filter sites by geography"
        value={region}
        onChange={(value) => setRegion(value as string)}
        options={[
          { value: "global", label: "Global" },
          { value: "europe", label: "Europe" },
          { value: "tropical", label: "Tropical" },
        ]}
      />
      <div className="db-site-list">
        {!visible.length && <p role="status">No matching sites.</p>}
        {visible.map((site) => (
          <button
            key={site.id}
            className={`db-site-card ${selected === site.id ? "is-selected" : ""}`}
            aria-pressed={selected === site.id}
            onClick={() => onSelect(site.id)}
          >
            <img src={benchmarkAsset(site.thumbnail)} alt="" loading="lazy" />
            <span>
              <strong>{site.name}</strong>
              <small>{site.id}</small>
            </span>
            <span className="db-site-arrow" aria-hidden="true">
              →
            </span>
          </button>
        ))}
      </div>
    </aside>
  );
}
