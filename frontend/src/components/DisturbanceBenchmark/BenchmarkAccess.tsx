import { createContext, useContext, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Form, Input } from "antd";
import { Link, useLocation } from "react-router-dom";
import {
  fetchBenchmarkFiles,
  fetchReviewerBenchmarkFiles,
  ReviewerPasswordRefused,
} from "../../api/disturbanceBenchmark";
import { refreshBeforeExpiry } from "../../utils/signedFilesGrant";
import { useAuth } from "../../hooks/useAuthProvider";
import { useCanAudit } from "../../hooks/useUserPrivileges";
import StatusPage from "../StatusPage";
import { PageSkeleton } from "../PageSkeletons";

const BenchmarkFilesContext = createContext<string | null>(null);

/** Absolute URL of a benchmark export file, e.g. `catalog.json` or `/data/<site>/site.json`. */
export function useBenchmarkAsset(): (path: string) => string {
  const filesBase = useContext(BenchmarkFilesContext);
  if (!filesBase)
    throw new Error("useBenchmarkAsset is used outside BenchmarkAccess");
  return (path) => `${filesBase}/${path.replace(/^\/(data\/)?/, "")}`;
}

function RetryPage({ onRetry }: { onRetry: () => void }) {
  return (
    <StatusPage
      kind="offline"
      title="The benchmark couldn’t load"
      description="DeadTrees didn’t respond while checking your access. Check your connection and try again in a moment."
      actions={
        <Button type="primary" onClick={onRetry}>
          Try again
        </Button>
      }
    />
  );
}

const REVIEWER_PASSWORD_KEY = "deadtrees.benchmarkReviewerPassword";

/** The reviewer password lives only in this tab's session, to renew the hourly link. */
function storedReviewerPassword(): string {
  try {
    return sessionStorage.getItem(REVIEWER_PASSWORD_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeReviewerPassword(password: string) {
  try {
    if (password) sessionStorage.setItem(REVIEWER_PASSWORD_KEY, password);
    else sessionStorage.removeItem(REVIEWER_PASSWORD_KEY);
  } catch {
    // Without storage the password is asked again after a reload.
  }
}

function ReviewerPasswordForm({
  error,
  checking,
  onSubmit,
}: {
  error?: string;
  checking: boolean;
  onSubmit: (password: string) => void;
}) {
  const location = useLocation();
  const returnTo = encodeURIComponent(`${location.pathname}${location.search}`);
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-sm flex-col justify-center px-4 py-12">
      <h1 className="mb-2 text-2xl font-semibold">Disturbance benchmark</h1>
      <p className="mb-6 text-gray-600">
        This benchmark is shared with the core team and invited reviewers. Enter
        the reviewer password you were given.
      </p>
      <Form
        layout="vertical"
        requiredMark={false}
        onFinish={({ password }: { password: string }) =>
          onSubmit(password.trim())
        }
      >
        <Form.Item
          label="Reviewer password"
          name="password"
          rules={[{ required: true, message: "Enter the password" }]}
        >
          <Input.Password autoFocus autoComplete="off" />
        </Form.Item>
        {error && (
          <Alert className="mb-4" type="error" showIcon message={error} />
        )}
        <Button type="primary" htmlType="submit" block loading={checking}>
          Open the benchmark
        </Button>
      </Form>
      <p className="mt-6 text-sm text-gray-500">
        Core team? <Link to={`/sign-in?returnTo=${returnTo}`}>Sign in</Link>{" "}
        instead.
      </p>
    </div>
  );
}

/** Reviewer access with the shared password, for everyone outside the core team. */
function ReviewerAccess({ children }: { children: React.ReactNode }) {
  const [password, setPassword] = useState(storedReviewerPassword);
  const grant = useQuery({
    queryKey: ["disturbance-benchmark-reviewer-files", password],
    queryFn: () => fetchReviewerBenchmarkFiles(password),
    enabled: password !== "",
    retry: false,
    staleTime: Infinity,
    refetchInterval: refreshBeforeExpiry,
  });
  const refused = grant.error instanceof ReviewerPasswordRefused;

  if (password && grant.isPending)
    return <PageSkeleton label="Checking the password" />;
  // A replaced or revoked password also ends links that are already open.
  if (grant.data && !refused) {
    storeReviewerPassword(password);
    return (
      <BenchmarkFilesContext.Provider value={grant.data.filesUrl}>
        {children}
      </BenchmarkFilesContext.Provider>
    );
  }
  if (refused) storeReviewerPassword("");
  return (
    <ReviewerPasswordForm
      error={grant.error?.message}
      checking={grant.isFetching}
      onSubmit={(next) =>
        next === password ? void grant.refetch() : setPassword(next)
      }
    />
  );
}

/**
 * Gate for the internal benchmark. Signed-in core-team users get their signed links as
 * before; everyone else, signed in or not, is asked for the shared reviewer password.
 * The API checks the privilege or the password again for every file; this only decides
 * what the visitor sees. The page stays unlisted (noindex, not in the catalogue).
 */
export default function BenchmarkAccess({
  children,
}: {
  children: React.ReactNode;
}) {
  const { user, status } = useAuth();
  const privileges = useCanAudit();
  const grant = useQuery({
    queryKey: ["disturbance-benchmark-files", user?.id],
    queryFn: fetchBenchmarkFiles,
    enabled: privileges.canAudit,
    retry: false,
    staleTime: Infinity,
    refetchInterval: refreshBeforeExpiry,
  });

  if (
    status === "checking" ||
    privileges.isLoading ||
    (privileges.canAudit && grant.isPending)
  )
    return <PageSkeleton label="Checking access" />;
  if (privileges.isError)
    return <RetryPage onRetry={() => void privileges.refetch()} />;
  if (!privileges.canAudit) return <ReviewerAccess>{children}</ReviewerAccess>;
  // A failed refresh keeps the previous link, which stays valid for a few minutes.
  if (!grant.data) return <RetryPage onRetry={() => void grant.refetch()} />;
  return (
    <BenchmarkFilesContext.Provider value={grant.data.filesUrl}>
      {children}
    </BenchmarkFilesContext.Provider>
  );
}
