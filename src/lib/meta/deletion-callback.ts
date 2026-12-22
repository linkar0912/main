import { createHash } from "node:crypto";
import { logger } from "../logger";
import { enqueueDataDeletion, isQueueConfigured } from "../queue";
import type { AutomationProvider, AutomationRepository, DataDeletionRequestRecord } from "../repository";
import { payloadTooLargeResponse, readBoundedFormData, RequestBodyTooLargeError } from "../security/request-body";
import { createDeletionConfirmationCode, createDeletionResponse, isFreshDeletionRequest, parseSignedRequest } from "./data-deletion";
import { processDataDeletion } from "./deletion-requests";

/**
 * Meta's "delete my data" callback, the same for Instagram and Facebook. It
 * writes the request down and answers at once with the page to follow it on;
 * the worker does the deleting. If the database is out of reach the queue
 * keeps the request instead, so Meta only gets an error when both are.
 */
export async function answerDataDeletionCallback(
  request: Request,
  { provider, appSecret, appUrl, repository }: {
    provider: AutomationProvider;
    appSecret: string;
    appUrl: string;
    repository: AutomationRepository;
  },
): Promise<Response> {
  let form: FormData;
  try {
    form = await readBoundedFormData(request);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return payloadTooLargeResponse();
    return new Response("signed_request is required", { status: 400 });
  }
  const signedRequest = form.get("signed_request");
  if (typeof signedRequest !== "string") return new Response("signed_request is required", { status: 400 });

  const payload = parseSignedRequest(signedRequest, appSecret);
  if (!payload) return new Response("Invalid signed request", { status: 403 });

  const signedRequestHash = createHash("sha256").update(signedRequest).digest("hex");
  const metaUserId = payload.user_id;
  let confirmationCode = createDeletionConfirmationCode(signedRequestHash, appSecret);
  let recorded: DataDeletionRequestRecord | null = null;
  let databaseError: unknown;
  try {
    recorded = await repository.findDataDeletionByRequestHash(signedRequestHash);
    if (!recorded && !isFreshDeletionRequest(payload)) return new Response("Expired signed request", { status: 403 });
    recorded = recorded?.status === "COMPLETED"
      ? recorded
      : await repository.openDataDeletion({ provider, metaUserId, confirmationCode, signedRequestHash });
    confirmationCode = recorded.confirmationCode;
  } catch (error) {
    if (!isFreshDeletionRequest(payload)) throw error;
    databaseError = error;
    logger.error("Data deletion request could not be written down; handing it to the queue", {
      confirmationCode, provider, error: error instanceof Error ? error.message : String(error),
    });
  }

  if (recorded?.status !== "COMPLETED") {
    if (isQueueConfigured()) {
      try {
        await enqueueDataDeletion(recorded ? { confirmationCode } : { confirmationCode, request: { provider, metaUserId, signedRequestHash } });
      } catch (error) {
        if (!recorded) throw error;
        // The worker looks for open requests every few minutes.
        logger.warn("Data deletion request is waiting for the next sweep", {
          confirmationCode, error: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (recorded) {
      // No queue, so no worker either: a local or test setup.
      await processDataDeletion(confirmationCode, repository);
    } else {
      throw databaseError;
    }
  }

  const statusUrl = new URL(`/data-deletion/status/${encodeURIComponent(confirmationCode)}`, appUrl).toString();
  return Response.json(createDeletionResponse(confirmationCode, statusUrl));
}
