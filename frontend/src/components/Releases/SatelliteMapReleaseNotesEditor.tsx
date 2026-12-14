import { useState } from "react";
import { Alert, Button, Input } from "antd";

import {
  useSaveSatelliteMapReleaseNotes,
  type SatelliteMapReleaseNotes,
} from "../../hooks/useSatelliteMapReleaseNotes";

// One bullet per paragraph: bullets are separated by an empty line.
const toText = (items: string[]) => items.join("\n\n");
const toItems = (text: string) =>
  text
    .split(/\n\s*\n/)
    .map((item) => item.replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean);

/** Lets operators edit the release notes text in place. */
export default function SatelliteMapReleaseNotesEditor({
  notes,
  onDone,
}: {
  notes: SatelliteMapReleaseNotes;
  onDone: () => void;
}) {
  const save = useSaveSatelliteMapReleaseNotes();
  const [intro, setIntro] = useState(notes.intro);
  const [versions, setVersions] = useState(
    notes.versions.map((v) => ({
      ...v,
      changes: toText(v.changes),
      knownIssues: toText(v.knownIssues),
    })),
  );

  const update = (index: number, field: string, value: string) =>
    setVersions((all) =>
      all.map((v, i) => (i === index ? { ...v, [field]: value } : v)),
    );

  const handleSave = () =>
    save.mutate(
      {
        intro: intro.replace(/\s*\n\s*/g, " ").trim(),
        versions: versions.map((v) => ({
          ...v,
          released: v.released.trim(),
          changes: toItems(v.changes),
          knownIssues: toItems(v.knownIssues),
        })),
      },
      { onSuccess: onDone },
    );

  return (
    <div className="mt-4 space-y-4" data-testid="release-notes-editor">
      <Alert
        type="info"
        showIcon
        message="Separate bullets with an empty line. Saving publishes the text right away."
      />
      <Input.TextArea
        autoSize
        value={intro}
        onChange={(e) => setIntro(e.target.value)}
      />
      {versions.map((v, index) => (
        <div
          key={v.version}
          className="rounded-lg border border-gray-200 bg-white p-5"
        >
          <div className="flex items-center gap-3">
            <h2 className="m-0 text-2xl font-semibold">{v.version}</h2>
            <Input
              className="max-w-xs"
              value={v.released}
              onChange={(e) => update(index, "released", e.target.value)}
            />
          </div>
          <div className="mt-4 grid gap-6 md:grid-cols-2">
            {(["changes", "knownIssues"] as const).map((field) => (
              <label key={field} className="block">
                <span className="text-xs font-semibold uppercase text-gray-500">
                  {field === "changes" ? "Change notes" : "Known issues"}
                </span>
                <Input.TextArea
                  className="mt-2"
                  autoSize={{ minRows: 4 }}
                  value={v[field]}
                  onChange={(e) => update(index, field, e.target.value)}
                />
              </label>
            ))}
          </div>
        </div>
      ))}
      {save.isError && (
        <Alert type="error" message="Saving failed. Please try again." />
      )}
      <div className="flex gap-3">
        <Button type="primary" loading={save.isPending} onClick={handleSave}>
          Save
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}
