import { Navigate, useLocation } from "react-router-dom";
import { PageSkeleton } from "../../components/PageSkeletons";
import { useAuth } from "../../hooks/useAuthProvider";
import AuthCard, { AuthLink } from "./AuthCard";

export default function EmailChange() {
  const { status } = useAuth();
  const { hash, search } = useLocation();
  const fragment = new URLSearchParams(hash.slice(1));
  const query = new URLSearchParams(search);

  if (status === "checking") return <PageSkeleton label="Checking your email change" />;
  if (fragment.has("error") || query.has("error")) {
    return (
      <AuthCard title="This link is no longer valid">
        <p>It may have expired or already been used. Check your account and request a fresh link if needed.</p>
        <AuthLink to="/profile">Go to my account</AuthLink>
      </AuthCard>
    );
  }
  return <Navigate replace to="/profile" />;
}
