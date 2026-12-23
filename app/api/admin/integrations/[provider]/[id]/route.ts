import { z } from "zod";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { consumeAdminChallenge, createAdminChallenge } from "@/src/lib/admin/challenges";
import { integrationAuditSnapshot } from "@/src/lib/admin/integrations/audit-snapshot";
import { executeAdminIntegration, IntegrationActionSchema, loadAdminIntegration } from "@/src/lib/admin/integrations/service";
import { requireAdminRead, requireAdminWrite } from "@/src/lib/admin/request-guard";
import { readJson } from "@/src/lib/security/request-body";
const Provider = z.enum(["instagram", "facebook"]);
export async function GET(request: Request, context: RouteContext<"/api/admin/integrations/[provider]/[id]">) { try { await requireAdminRead(request); const { provider: raw, id } = await context.params; return adminJson({ data: await loadAdminIntegration(Provider.parse(raw), id) }); } catch (error) { return adminRouteError(error, "integration_unavailable"); } }
export async function PATCH(request: Request, context: RouteContext<"/api/admin/integrations/[provider]/[id]">) { try { const { provider: raw, id } = await context.params; const provider = Provider.parse(raw); const input = IntegrationActionSchema.parse(await readJson(request)); const actionName = input.action === "prepare_disconnect" ? "integration.prepare_disconnect" : `integration.${input.action}`; const guard = await requireAdminWrite(request, { action: actionName, targetType: `${provider}_connection`, targetId: id });
    const before = await integrationAuditSnapshot(provider, id);
    const located = { ...guard, workspaceId: before?.workspaceId };
    if (input.action === "prepare_disconnect") { const confirmationPhrase = `DISCONNECT ${provider.toUpperCase()} ${id}`; const challenge = await runAuditedAdminMutation(located, () => createAdminChallenge({ userId: guard.owner.userId, sessionId: guard.owner.sessionId, action: "integration.disconnect", targetType: `${provider}_connection`, targetId: id, expectedVersion: String(input.version), confirmation: confirmationPhrase }), { summarize: () => ({ id, provider, challengeCreated: true }) }); return adminJson({ data: { ...challenge, confirmationPhrase } }); }
    const providerAction = z.enum(["refresh_token", "mark_expired", "repair_subscription", "disconnect"]).parse(input.action);
    // The challenge is consumed inside the audited command so a wrong or
    // expired confirmation is recorded as a failed disconnect attempt.
    return adminJson({ data: await runAuditedAdminMutation(located, async () => {
      if (input.action === "disconnect") await consumeAdminChallenge({ userId: guard.owner.userId, sessionId: guard.owner.sessionId, action: "integration.disconnect", targetType: `${provider}_connection`, targetId: id, expectedVersion: String(input.version), confirmation: input.confirmation, token: input.challengeToken });
      return executeAdminIntegration(provider, id, providerAction, input.version);
    }, { before: before?.record, summarize: async (value) => ({ ...(await integrationAuditSnapshot(provider, id))?.record, ...value }) }) });
  } catch (error) { return adminRouteError(error, "integration_command_failed"); } }
