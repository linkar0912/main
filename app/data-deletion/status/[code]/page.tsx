import type { Metadata } from "next";
import { headers } from "next/headers";
import { PublicPage } from "@/src/components/public-page";
import { StatusBadge } from "@/src/components/ui/status-badge";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { getServerEnv } from "@/src/lib/env";
import { describeDataDeletion } from "@/src/lib/meta/deletion-status";
import { getRepository } from "@/src/lib/repository-provider";
import { consumeDeletionStatusCheck } from "@/src/lib/security/deletion-status-rate-limit";

export const dynamic = "force-dynamic";

// The confirmation code in the URL is a lookup token; keep these pages out of
// search indexes and never leak the URL as a Referer.
export const metadata: Metadata = {
  title: `Deletion request status · ${PRODUCT_NAME}`,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type StatusPageProps = { params: Promise<{ code: string }> };

export default async function DataDeletionStatusPage({ params }: StatusPageProps) {
  const { code } = await params;
  if (!(await consumeDeletionStatusCheck(await headers()))) {
    return (
      <PublicPage title="Deletion request status" intro="This page has been opened many times from your network in the last few minutes.">
        <h2>Status</h2>
        <p>Please try again in ten minutes. Your deletion request is not affected.</p>
      </PublicPage>
    );
  }
  const request = await getRepository().getDataDeletionRequest(code);

  const completed = request?.status === "COMPLETED";
  const outcome = request && describeDataDeletion(request);
  const { supportEmail } = getServerEnv();
  return (
    <PublicPage title="Deletion request status" intro={completed ? "This Meta data deletion request has been completed." : request ? "This Meta data deletion request is still being completed." : "We could not find a deletion request with this confirmation code."}>
      <h2>Status</h2>
      {request ? (
        <>
          <p className="legal-status-line">
            <StatusBadge tone={completed ? "success" : "neutral"} label={completed ? "Completed" : "In progress"} />
          </p>
          <p>{outcome?.text} Confirmation code: <code>{request.confirmationCode}</code>.</p>
          {outcome?.offerHelp && <p>If you think {PRODUCT_NAME} still has data about you, write to <a href={`mailto:${supportEmail}`}>{supportEmail}</a> with this confirmation code and we will look by hand.</p>}
        </>
      ) : (
        <p>Check the confirmation code returned by Meta and try the exact status URL again. If you asked only a moment ago, wait a few minutes first. This page does not expose Instagram or Facebook identifiers.</p>
      )}
    </PublicPage>
  );
}
