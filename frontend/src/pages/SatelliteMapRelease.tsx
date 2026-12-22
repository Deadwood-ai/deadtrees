import {
  ArrowLeftOutlined,
  EditOutlined,
  FileTextOutlined,
  GlobalOutlined,
} from "@ant-design/icons";
import { Button, Skeleton } from "antd";
import { Fragment, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import SatelliteMapReleaseNotesEditor from "../components/Releases/SatelliteMapReleaseNotesEditor";
import SatelliteMapDownloadButton from "../components/SatelliteMapDownload/SatelliteMapDownloadButton";
import {
  getReleaseStats,
  type SatelliteMapRelease as SatelliteMapReleaseData,
} from "../data/releases";
import {
  LATEST_SATELLITE_MAP_VERSION,
  SATELLITE_MAP_CONTACT_EMAIL,
  type SatelliteMapVersion,
} from "../data/satelliteMapVersions";
import { useSatelliteMapReleaseNotes } from "../hooks/useSatelliteMapReleaseNotes";
import { useCanOperate } from "../hooks/useUserPrivileges";

const PREPRINT_URL = "https://eartharxiv.org/repository/view/11912/";

interface SatelliteMapReleaseProps {
  release: SatelliteMapReleaseData;
}

const LINK_PATTERN = /(https?:\/\/[^\s]+[^\s.,;:)]|[^\s@]+@[^\s@]+\.[a-z]{2,})/gi;

/** Plain text with its web and email addresses as links. */
function LinkedText({ text }: { text: string }) {
  return (
    <>
      {text.split(LINK_PATTERN).map((part, index) =>
        index % 2 === 0 ? (
          <Fragment key={index}>{part}</Fragment>
        ) : (
          <a
            key={index}
            href={part.includes("@") && !part.startsWith("http") ? `mailto:${part}` : part}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all"
          >
            {part}
          </a>
        ),
      )}
    </>
  );
}

function VersionNotes({
  title,
  items,
}: {
  title: string;
  items: string[];
}) {
  return (
    <div>
      <h3 className="m-0 text-xs font-semibold uppercase tracking-wide text-gray-500">
        {title}
      </h3>
      <ul className="mb-0 mt-3 space-y-2 pl-5 text-sm leading-6 text-gray-700">
        {items.map((item) => (
          <li key={item}>
            <LinkedText text={item} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function VersionCard({ version }: { version: SatelliteMapVersion }) {
  return (
    <article
      className="rounded-lg border border-gray-200 bg-white p-5 md:p-6"
      data-testid={`satellite-map-version-${version.version}`}
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="m-0 text-2xl font-semibold text-gray-950">
          {version.version}
        </h2>
        <span className="text-sm text-gray-500">
          {version.released}
        </span>
      </div>
      <div className="mt-5 grid gap-6 md:grid-cols-2">
        <VersionNotes title="Change notes" items={version.changes} />
        <VersionNotes title="Known issues" items={version.knownIssues} />
      </div>
    </article>
  );
}

function SatelliteMapVersions() {
  const { notes, isLoading } = useSatelliteMapReleaseNotes();
  const { canOperate } = useCanOperate();
  const [isEditing, setIsEditing] = useState(false);

  return (
    <section
      id="versions"
      className="mx-auto max-w-7xl scroll-mt-28 px-4 py-10 md:px-8 md:py-12"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="m-0 text-2xl font-semibold text-gray-950">Versions</h2>
        {canOperate && !isEditing && !isLoading && (
          <Button
            size="small"
            icon={<EditOutlined />}
            onClick={() => setIsEditing(true)}
            data-testid="release-notes-edit-button"
          >
            Edit text
          </Button>
        )}
      </div>
      {isLoading ? (
        <Skeleton active className="mt-6" paragraph={{ rows: 8 }} />
      ) : isEditing ? (
        <SatelliteMapReleaseNotesEditor
          notes={notes}
          onDone={() => setIsEditing(false)}
        />
      ) : (
        <>
          <p className="mb-0 mt-2 max-w-3xl text-sm leading-6 text-gray-600">
            {notes.intro}{" "}
            <a href={`mailto:${SATELLITE_MAP_CONTACT_EMAIL}`}>
              {SATELLITE_MAP_CONTACT_EMAIL}
            </a>
          </p>
          <div className="mt-6 space-y-4">
            {notes.versions.map((version) => (
              <VersionCard key={version.version} version={version} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

export default function SatelliteMapRelease({
  release,
}: SatelliteMapReleaseProps) {
  const navigate = useNavigate();
  const { hash } = useLocation();

  // The map links straight to #versions; the router does not scroll to anchors.
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);

  return (
    <main
      className="min-h-screen bg-[#f8faf9] pt-24 md:pt-32"
      data-testid="release-detail-page"
    >
      <section className="border-b border-gray-200/80 bg-white">
        <div className="mx-auto max-w-7xl px-4 pt-8 md:px-8">
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => navigate("/releases")}
            type="text"
            className="px-0"
          >
            Back to releases
          </Button>
        </div>

        <div className="mx-auto grid max-w-7xl gap-10 px-4 pb-16 pt-8 md:grid-cols-[minmax(0,1.05fr)_minmax(360px,0.95fr)] md:gap-12 md:px-8 md:pb-24">
          <div>
            <p className="m-0 text-sm font-semibold uppercase tracking-wider text-[#1B5E35] md:text-base">
              {release.typeLabel} · {LATEST_SATELLITE_MAP_VERSION.version}
            </p>
            <h1 className="m-0 mt-3 text-4xl font-semibold leading-[1.1] text-gray-950 md:text-5xl">
              {release.name}
            </h1>
            <p className="mt-5 max-w-3xl text-lg leading-8 text-gray-600">
              {release.title}
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button
                type="primary"
                size="large"
                icon={<GlobalOutlined />}
                onClick={() => navigate(release.links.artifact)}
                className="min-h-11"
              >
                Open map
              </Button>
              <SatelliteMapDownloadButton
                size="large"
                className="min-h-11"
                data-testid="release-download-link"
              >
                Download
              </SatelliteMapDownloadButton>
              <Button
                size="large"
                icon={<FileTextOutlined />}
                href={PREPRINT_URL}
                target="_blank"
                rel="noreferrer"
                className="min-h-11"
              >
                Read the preprint
              </Button>
            </div>
            <div className="mt-8 grid max-w-lg grid-cols-2 gap-3">
              {getReleaseStats(release).map((stat) => (
                <div
                  key={stat.label}
                  className="rounded-lg border border-gray-200 bg-[#f8faf9] p-5"
                >
                  <div className="text-2xl font-semibold text-[#1B5E35]">
                    {stat.value}
                  </div>
                  <div className="mt-1 text-xs font-semibold uppercase text-gray-500">
                    {stat.label}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <img
            src={release.map.previewImage}
            alt={release.map.previewAlt}
            className="aspect-[16/10] w-full rounded-lg border border-gray-200 object-cover"
          />
        </div>
      </section>

      <SatelliteMapVersions />
    </main>
  );
}
