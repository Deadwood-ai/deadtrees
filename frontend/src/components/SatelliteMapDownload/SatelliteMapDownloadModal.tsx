import { useState } from "react";
import { Alert, Button, Form, Input, Modal, Spin } from "antd";
import {
  DownloadOutlined,
  FileTextOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { User } from "@supabase/supabase-js";

import {
  SATELLITE_MAP_CONTACT_EMAIL,
  SATELLITE_MAP_DOWNLOAD,
  type SatelliteMapDownloadFile,
} from "../../data/satelliteMapVersions";
import {
  hasSubmittedDownloadRequest,
  MIN_PLANNED_USE_LENGTH,
  submitDownloadRequest,
  type SatelliteMapDownloadRequest,
} from "./satelliteMapDownloadRequest";

const SATELLITE_MAP_CITATION =
  "Mosig, C., Kattenborn, T., Montero Loaiza, D., et al. (2026). Sub-pixel mapping of disturbance and tree mortality dynamics from Sentinel-2 time series around the globe. EarthArXiv. https://doi.org/10.31223/X5B18W";

function FileLink({ file }: { file: SatelliteMapDownloadFile }) {
  return (
    <a
      href={file.url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 whitespace-nowrap"
    >
      <DownloadOutlined />
      {file.label}
      <span className="text-gray-400">{file.size}</span>
    </a>
  );
}

function DownloadLinks() {
  return (
    <div data-testid="satellite-download-links">
      <p className="text-sm leading-6 text-gray-600">
        Annual 10 m GeoTIFFs of tree cover and standing deadwood cover for
        Europe in EPSG:3035. The files are large: the README explains the
        encoding and how to stream or clip just your area with QGIS or GDAL
        instead of downloading whole files.
      </p>
      <div className="flex gap-2">
        <Button
          icon={<FileTextOutlined />}
          href={SATELLITE_MAP_DOWNLOAD.readmeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-1"
        >
          Read the README first
        </Button>
        <Button
          icon={<SafetyCertificateOutlined />}
          href={SATELLITE_MAP_DOWNLOAD.licenseUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="satellite-download-license"
        >
          License
        </Button>
      </div>
      <ul className="mb-0 mt-4 max-h-72 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-200 p-0 text-sm">
        {SATELLITE_MAP_DOWNLOAD.years.map(({ year, treeCover, deadwood }) => (
          <li
            key={year}
            className="flex flex-wrap items-center gap-x-5 gap-y-1 px-3 py-2"
          >
            <span className="w-10 font-semibold text-gray-800">{year}</span>
            <FileLink file={treeCover} />
            <FileLink file={deadwood} />
          </li>
        ))}
        <li className="flex flex-wrap items-center gap-x-5 gap-y-1 px-3 py-2">
          <span className="text-gray-800">All years</span>
          <FileLink file={SATELLITE_MAP_DOWNLOAD.inferenceDayOfYear} />
        </li>
      </ul>
      <p className="mb-0 mt-4 text-xs leading-5 text-gray-500">
        Please cite: {SATELLITE_MAP_CITATION}
      </p>
      <p className="mb-0 mt-2 text-xs leading-5 text-gray-500">
        Questions and feedback:{" "}
        <a href={`mailto:${SATELLITE_MAP_CONTACT_EMAIL}`}>
          {SATELLITE_MAP_CONTACT_EMAIL}
        </a>
      </p>
    </div>
  );
}

function DownloadRequestForm({ onSubmitted }: { onSubmitted: () => void }) {
  const [form] = Form.useForm<SatelliteMapDownloadRequest>();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const handleSubmit = async (values: SatelliteMapDownloadRequest) => {
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      await submitDownloadRequest(values);
      onSubmitted();
    } catch {
      setSubmitError(
        `We could not save your answers. Please try again, or write to ${SATELLITE_MAP_CONTACT_EMAIL}.`,
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Form
      form={form}
      layout="vertical"
      requiredMark={false}
      onFinish={handleSubmit}
      data-testid="satellite-download-form"
    >
      <Form.Item
        label="Name"
        name="name"
        rules={[{ required: true, whitespace: true, max: 200 }]}
      >
        <Input autoComplete="name" />
      </Form.Item>
      <Form.Item
        label="Affiliation"
        name="affiliation"
        rules={[{ required: true, whitespace: true, max: 300 }]}
      >
        <Input autoComplete="organization" />
      </Form.Item>
      <Form.Item
        label="Planned use"
        name="intendedUse"
        rules={[
          { required: true, whitespace: true, max: 2000 },
          {
            validator: (_, value?: string) =>
              (value ?? "").trim().length >= MIN_PLANNED_USE_LENGTH
                ? Promise.resolve()
                : Promise.reject(
                    new Error(
                      `Please describe your planned use in at least ${MIN_PLANNED_USE_LENGTH} characters.`,
                    ),
                  ),
          },
        ]}
      >
        <Input.TextArea
          rows={3}
          placeholder="For example: monitoring bark beetle outbreaks in our region"
        />
      </Form.Item>
      {submitError && (
        <Alert type="error" showIcon message={submitError} className="mb-4" />
      )}
      <Button type="primary" htmlType="submit" loading={isSubmitting} block>
        Download
      </Button>
    </Form>
  );
}

interface SatelliteMapDownloadModalProps {
  user: User;
  open: boolean;
  onClose: () => void;
}

/** The download form, then the links. Only for signed-in users. */
export default function SatelliteMapDownloadModal({
  user,
  open,
  onClose,
}: SatelliteMapDownloadModalProps) {
  const queryClient = useQueryClient();
  const queryKey = [
    "satellite-map-download-request",
    user.id,
    SATELLITE_MAP_DOWNLOAD.version,
  ];
  const { data: hasAccess, isLoading } = useQuery({
    queryKey,
    queryFn: hasSubmittedDownloadRequest,
    enabled: open,
  });

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      title={`Download the satellite maps (${SATELLITE_MAP_DOWNLOAD.version})`}
      destroyOnClose
    >
      {isLoading ? (
        <div className="flex justify-center py-8">
          <Spin />
        </div>
      ) : hasAccess ? (
        <DownloadLinks />
      ) : (
        <DownloadRequestForm
          onSubmitted={() => queryClient.setQueryData(queryKey, true)}
        />
      )}
    </Modal>
  );
}
