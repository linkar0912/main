import { z } from "zod";

/**
 * A Supabase Auth user id, in small letters. Supabase accepts capitals too,
 * but Linkar's own tables hold the id as Supabase gave it, and a person would
 * seem to have no workspace.
 */
export const AdminUserId = z.string().uuid().toLowerCase();

/**
 * The id from an address, or null. Supabase Auth rejects a malformed user id
 * with a thrown validation error instead of a not-found result, so routes and
 * pages read it first and answer 404 like any other unknown user.
 */
export function readAdminUserId(value: string): string | null {
  return AdminUserId.safeParse(value).data ?? null;
}
