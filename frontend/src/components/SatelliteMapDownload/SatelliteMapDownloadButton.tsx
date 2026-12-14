import { useEffect, useState, type ReactNode } from "react";
import { Button, type ButtonProps } from "antd";
import { DownloadOutlined } from "@ant-design/icons";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { useAuth } from "../../hooks/useAuthProvider";
import SatelliteMapDownloadModal from "./SatelliteMapDownloadModal";

// Added to the return address so the dialog reopens after signing in.
const OPEN_DOWNLOAD_PARAM = "download";

type SatelliteMapDownloadButtonProps = Omit<ButtonProps, "onClick"> & {
  children: ReactNode;
};

/**
 * Opens the satellite map download dialog. Downloading needs an account, so
 * signed-out visitors are sent to sign in first and come back to the dialog.
 */
export default function SatelliteMapDownloadButton({
  children,
  ...buttonProps
}: SatelliteMapDownloadButtonProps) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!user || !searchParams.has(OPEN_DOWNLOAD_PARAM)) return;
    setOpen(true);
    setSearchParams(
      (params) => {
        params.delete(OPEN_DOWNLOAD_PARAM);
        return params;
      },
      { replace: true },
    );
  }, [user, searchParams, setSearchParams]);

  const handleClick = () => {
    if (user) {
      setOpen(true);
      return;
    }
    const params = new URLSearchParams(location.search);
    params.set(OPEN_DOWNLOAD_PARAM, "1");
    const returnTo = `${location.pathname}?${params}${location.hash}`;
    navigate(`/sign-in?returnTo=${encodeURIComponent(returnTo)}`);
  };

  return (
    <>
      <Button icon={<DownloadOutlined />} {...buttonProps} onClick={handleClick}>
        {user ? children : "Sign in to download"}
      </Button>
      {user && (
        <SatelliteMapDownloadModal
          user={user}
          open={open}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
