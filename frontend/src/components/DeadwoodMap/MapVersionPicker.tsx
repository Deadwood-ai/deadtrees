import { Alert, Button, Select } from "antd";
import { HistoryOutlined } from "@ant-design/icons";
import { Link, useNavigate } from "react-router-dom";

import {
  LATEST_SATELLITE_MAP_VERSION,
  SATELLITE_MAP_RELEASE_SLUG,
} from "../../data/satelliteMapVersions";
import { useSatelliteMapReleaseNotes } from "../../hooks/useSatelliteMapReleaseNotes";
import type { MapModelVersion } from "../../utils/getDeadwoodCOGUrl";

const RELEASE_NOTES_PATH = `/releases/${SATELLITE_MAP_RELEASE_SLUG}#versions`;
const LATEST = LATEST_SATELLITE_MAP_VERSION.version;


interface MapVersionPickerProps {
  value: MapModelVersion;
  onChange: (version: MapModelVersion) => void;
  size?: "small" | "middle";
}

/** Dataset version dropdown, release notes link, and a note on older versions. */
export default function MapVersionPicker({
  value,
  onChange,
  size = "middle",
}: MapVersionPickerProps) {
  const navigate = useNavigate();
  // Newest first, with the release dates from the (editable) release notes.
  const { notes } = useSatelliteMapReleaseNotes();
  const options = notes.versions.map(({ version, released }) => ({
    value: version,
    label: `${version} – ${released}`,
  }));

  return (
    <div className="flex flex-col gap-1.5">
      <Select
        size={size}
        value={value}
        onChange={onChange}
        options={options}
        className="w-full"
        data-testid="map-version-select"
      />
      {value !== LATEST && (
        <Alert
          type="info"
          showIcon
          className="px-2 py-1.5 text-xs"
          data-testid="map-version-outdated-note"
          message={
            <span>
              {value} is an older version of the maps. See the{" "}
              <Link to={RELEASE_NOTES_PATH}>release notes</Link> for what
              changed in {LATEST}.
            </span>
          }
        />
      )}
      <Button
        size={size}
        icon={<HistoryOutlined />}
        onClick={() => navigate(RELEASE_NOTES_PATH)}
        block
        data-testid="satellite-map-release-notes-button"
      >
        Release notes
      </Button>
    </div>
  );
}
