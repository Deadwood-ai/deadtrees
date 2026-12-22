import { Button, Tooltip, Checkbox, Space, Progress, message } from "antd";
import { CloseOutlined, DownloadOutlined } from "@ant-design/icons";
import { Settings } from "../../config";
import type { IDataset } from "../../types/dataset";
import { supabase } from "../../hooks/useSupabase";
import { useAuth } from "../../hooks/useAuthProvider";
import { resolveDownloadUrl } from "../../utils/downloadUrl";
import DesktopOnlyFeatureNotice from "../DesktopOnlyFeatureNotice";
import { useDesktopOnlyFeature } from "../../hooks/useDesktopOnlyFeature";
import { useAnalytics } from "../../hooks/useAnalytics";
import { canDownloadCompleteDataset } from "../../utils/datasetDownloads";
import { useMyDatasetAccess } from "../../hooks/useDatasetAccess";

interface DownloadSectionProps {
  dataset: IDataset;
  labelsOnly: boolean;
  setLabelsOnly: (value: boolean) => void;
  hasExportableLabels: boolean;
  isDownloading: boolean;
  currentDownloadId: string | null;
  startDownload: (id: string) => boolean;
  finishDownload: () => void;
}

interface DownloadApiResponse {
  status?: string;
  job_id?: string;
  download_path?: string;
  message?: string;
  detail?: string;
  // Share of the file prepared so far (0 to 1), while the server reports it.
  progress?: number | null;
}

export default function DownloadSection({
  dataset,
  labelsOnly,
  setLabelsOnly,
  hasExportableLabels,
  isDownloading,
  currentDownloadId,
  startDownload,
  finishDownload,
}: DownloadSectionProps) {
  const { session } = useAuth();
  const { isMobile } = useDesktopOnlyFeature();
  const { track } = useAnalytics("dataset_detail");
  const { data: myAccess } = useMyDatasetAccess(dataset.id);
  // The server decides: orthophotos need public visibility, ownership or a download
  // grant; predictions are also open on view-only datasets.
  const orthophotoAllowed = myAccess?.can_download ?? dataset.data_access === "public";
  const predictionsAllowed = myAccess?.can_download_labels ?? dataset.data_access !== "private";
  const completeDatasetAvailable = canDownloadCompleteDataset(dataset, orthophotoAllowed);
  const forcedLabelsOnly = predictionsAllowed && hasExportableLabels && !completeDatasetAvailable;
  const effectiveLabelsOnly = labelsOnly || forcedLabelsOnly;
  const shouldUseLabelsDownload = predictionsAllowed && hasExportableLabels && effectiveLabelsOnly;
  const hasAvailableDownload = completeDatasetAvailable || shouldUseLabelsDownload;

  const getAuthHeaders = async (): Promise<Record<string, string>> => {
    const accessToken = session?.access_token;

    if (accessToken) {
      return { Authorization: `Bearer ${accessToken}` };
    }

    const { data } = await supabase.auth.getSession();
    const fallbackToken = data.session?.access_token;

    if (!fallbackToken) {
      throw new Error("Please log in to download datasets");
    }

    return { Authorization: `Bearer ${fallbackToken}` };
  };

  const parseJsonResponse = async (response: Response): Promise<DownloadApiResponse> => {
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      if (!response.ok) {
        throw new Error(downloadServiceUnavailable(response.status));
      }
      throw new Error("Invalid API response");
    }

    if (!response.ok) {
      const parsed = (data && typeof data === "object" ? data : {}) as DownloadApiResponse;
      const detail = parsed.detail || parsed.message || downloadServiceUnavailable(response.status);
      throw new Error(detail);
    }

    return (data && typeof data === "object" ? data : {}) as DownloadApiResponse;
  };

  const handleDownload = () => {
    if (!session) {
      message.info("Please log in to download datasets.");
      return;
    }

    if (!hasAvailableDownload) {
      message.info("This dataset is not ready for download yet.");
      return;
    }

    if (isDownloading) {
      if (currentDownloadId !== dataset.id.toString()) {
        message.info("A download is already in progress. Please wait.");
      }
      return;
    }

    const downloadStarted = startDownload(dataset.id.toString());
    if (!downloadStarted) return;

    const downloadType = shouldUseLabelsDownload ? "labels" : "dataset";
    track("dataset_download_started", {
      dataset_id: dataset.id,
      download_type: downloadType,
    });

    const baseUrl = shouldUseLabelsDownload
      ? `${Settings.API_URL}/download/datasets/${dataset.id}/labels.gpkg`
      : `${Settings.API_URL}/download/datasets/${dataset.id}/dataset.zip`;

    // One message per download: it shows the preparation, then turns into the result.
    const messageKey = `dataset-download-${dataset.id}`;
    const preparing = `Preparing ${shouldUseLabelsDownload ? "predictions" : "complete dataset"} for download...`;
    const showPreparing = (progress: number | null) =>
      message.loading({ key: messageKey, duration: 0, content: <PreparingMessage text={preparing} progress={progress} /> });
    const fail = (reason: string) => {
      finishDownload();
      showFailure(messageKey, reason);
    };
    showPreparing(null);

    getAuthHeaders()
      .then((headers) =>
        fetch(baseUrl, { headers })
          .then(parseJsonResponse)
          .then((data) => ({ data, headers })),
      )
      .then(({ data, headers }) => {
        const jobId = data.job_id;
        if (!jobId) {
          throw new Error("Missing job ID in download response");
        }
        const statusEndpoint = shouldUseLabelsDownload
          ? `${Settings.API_URL}/download/datasets/${dataset.id}/labels/status`
          : `${Settings.API_URL}/download/datasets/${jobId}/status`;
        const downloadEndpoint = shouldUseLabelsDownload
          ? `${Settings.API_URL}/download/datasets/${dataset.id}/labels/download`
          : `${Settings.API_URL}/download/datasets/${jobId}/download`;

        const checkStatus = () => {
          fetch(statusEndpoint, { headers })
            .then(parseJsonResponse)
            .then((statusData) => {
              if (statusData.status === "completed") {
                const downloadUrl = resolveDownloadUrl(statusData.download_path, downloadEndpoint);
                if (!downloadUrl) {
                  throw new Error("Missing download URL in status response");
                }

                finishDownload();
                track("dataset_download_completed", {
                  dataset_id: dataset.id,
                  download_type: downloadType,
                });
                window.location.href = downloadUrl;
                message.success({
                  key: messageKey,
                  content: `${shouldUseLabelsDownload ? "Predictions" : "Dataset"} download started!`,
                  duration: 5,
                });
              } else if (statusData.status === "failed") {
                track("dataset_download_failed", {
                  dataset_id: dataset.id,
                  download_type: downloadType,
                  failure_reason: statusData.message || "preparation_failed",
                });
                fail(statusData.message || "Download preparation failed. Please try again.");
              } else {
                showPreparing(typeof statusData.progress === "number" ? statusData.progress : null);
                setTimeout(checkStatus, 1000);
              }
            })
            .catch((error) => {
              track("dataset_download_failed", {
                dataset_id: dataset.id,
                download_type: downloadType,
                failure_reason: error.message,
              });
              fail(`The download stopped. ${error.message}`);
            });
        };

        checkStatus();
      })
      .catch((error) => {
        track("dataset_download_failed", {
          dataset_id: dataset.id,
          download_type: downloadType,
          failure_reason: error.message,
        });
        fail(`The download couldn’t start. ${error.message}`);
      });
  };

  const tooltipTitle = !predictionsAllowed
    ? "Ask the owner for download permission."
    : isDownloading
    ? currentDownloadId === dataset.id.toString()
      ? "This dataset is currently being prepared for download..."
      : "Another download is in progress. Only one download can be active at a time."
    : !session
      ? "Please log in to download datasets."
    : !hasAvailableDownload
      ? "Downloads are available after dataset processing finishes."
    : forcedLabelsOnly && !labelsOnly
      ? "Only labels/predictions are available for this dataset."
      : shouldUseLabelsDownload
        ? "Download vector data of tree mortality predictions (GPKG format)"
        : "Download both orthophoto and tree mortality predictions";

  if (isMobile) {
    return (
      <DesktopOnlyFeatureNotice
        title="Desktop Only"
        description="Open on desktop to download files."
      />
    );
  }

  return (
    <div className="shrink-0" data-testid="dataset-download-section">
      <div className="rounded-2xl border border-slate-300/80 bg-white/98 p-4 shadow-md">
        <Space direction="vertical" className="w-full">
          {isDownloading && currentDownloadId !== dataset.id.toString() && (
            <div className="mb-2 text-center text-sm text-orange-500">Another download is in progress</div>
          )}
          {!orthophotoAllowed && (
            <div className="rounded-md bg-amber-50 px-3 py-2 text-center text-xs text-amber-700">
              {predictionsAllowed
                ? "Orthophoto download is restricted. Predictions (GPKG) are available."
                : "Your access includes online viewing. Ask the owner for permission to download files or predictions."}
            </div>
          )}
          <Tooltip title={tooltipTitle}>
            <Button
              type="primary"
              size="large"
              icon={<DownloadOutlined />}
              className="w-full shadow-sm"
              disabled={!session || isDownloading || !hasAvailableDownload}
              loading={isDownloading && currentDownloadId === dataset.id.toString()}
              onClick={handleDownload}
            >
              {!hasAvailableDownload
                ? "Download unavailable"
                : shouldUseLabelsDownload
                  ? "Download Predictions (GPKG)"
                  : "Download Complete Dataset"}
            </Button>
          </Tooltip>
          {hasExportableLabels && (
            <Tooltip title="Only download the vector data containing tree mortality predictions, without the orthophoto">
              <Checkbox
                checked={effectiveLabelsOnly}
                disabled={!completeDatasetAvailable}
                onChange={(e) => setLabelsOnly(e.target.checked)}
                className="mt-2 flex justify-center text-gray-600"
              >
                Download predictions only
              </Checkbox>
            </Tooltip>
          )}
        </Space>
      </div>
    </div>
  );
}

// The share of the file prepared so far (0 to 1) goes below the text, once the server reports it.
function PreparingMessage({ text, progress }: { text: string; progress: number | null }) {
  return (
    <span className="inline-block min-w-[16rem] text-left align-top">
      {text}
      {progress !== null && (
        <Progress
          percent={Math.floor(progress * 100)}
          size="small"
          status="active"
          aria-label="Download preparation progress"
          data-testid="dataset-download-progress"
        />
      )}
    </span>
  );
}

// A failed download keeps its message until it is closed, so someone coming back to the tab
// still sees why nothing was downloaded.
function showFailure(key: string, reason: string) {
  message.error({
    key,
    duration: 0,
    content: (
      <span data-testid="dataset-download-failure">
        {reason}
        <Button
          type="text"
          size="small"
          className="ml-2"
          icon={<CloseOutlined />}
          aria-label="Close message"
          onClick={() => message.destroy(key)}
        />
      </span>
    ),
  });
}

// Gateways answer outages with HTML, so there is no server detail to show.
function downloadServiceUnavailable(status: number) {
  return `The download service isn’t responding right now (error ${status}). Please try again in a few minutes.`;
}
