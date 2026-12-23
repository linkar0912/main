import { notFound } from "next/navigation";

import { AdminSecurityScreen } from "@/src/components/admin/admin-security-screen";
import { OWNER_EMAIL } from "../../fixtures";

/** The step with the link from an email; `?step=app` shows the one after it. */
export default async function SecuritySetupPreview({ searchParams }: { searchParams: Promise<{ step?: string }> }) {
  if (process.env.NODE_ENV !== "development") notFound();
  const proofNeeded = (await searchParams).step !== "app";
  return <AdminSecurityScreen ownerEmail={OWNER_EMAIL} initialSecurity={{ aal: "aal1", nextAal: "aal1", factors: [], proofNeeded }} />;
}
