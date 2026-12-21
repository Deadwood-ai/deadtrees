import { Navigate, useLocation } from "react-router-dom";
import { PageSkeleton } from "../../components/PageSkeletons";
import { useAuth } from "../../hooks/useAuthProvider";
import AuthCard, { AuthLink } from "./AuthCard";

export default function EmailChange() {
  const { status, user } = useAuth();
  const { hash, search } = useLocation();
  const fragment = new URLSearchParams(hash.slice(1));
  const query = new URLSearchParams(search);

  // The first link returns a message without a session. The second signs
  // the user in, even when they opened it in a different browser.
  if (status === "checking") return <PageSkeleton label="Checking your email change" />;
  if (fragment.has("error") || query.has("error")) {
    return (
      <AuthCard title="This link is no longer valid">
        <p>It may have expired or already been used. Check your account and request fresh links if needed.</p>
        <AuthLink to="/profile">Go to my account</AuthLink>
      </AuthCard>
    );
  }
  if (fragment.has("message") || query.has("message") || user?.new_email) {
    return (
      <AuthCard title="Check your other inbox">
        <p>Open the confirmation link in the other inbox to finish changing your email. Until then, sign in with your current address.</p>
        <AuthLink to="/profile">Go to my account</AuthLink>
      </AuthCard>
    );
  }
  return <Navigate replace to="/profile" />;
}
