import { authenticatedFetch } from "@/lib/authenticated-fetch";

const path = "/api/seramet/branches/activation";
type Scope = { tenantId: string; branchId: string };
export type ActivationState = {
  activated: boolean;
  onboarded: boolean;
  /** Masked address a code would go to; null when the restaurant has none saved. */
  email: string | null;
  /** Masked address of a code that still works. */
  codeSentTo: string | null;
};

async function call(scope: Scope, suffix = "", body?: unknown) {
  const response = await authenticatedFetch(`${path}${suffix}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      "x-seramet-tenant-id": scope.tenantId,
      "x-seramet-branch-id": scope.branchId,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok)
    throw new Error(String(value["message"] ?? value["error"] ?? "That didn't work. Try again."));
  return value;
}

export const readActivation = async (scope: Scope) =>
  (await call(scope)) as unknown as ActivationState;
export const sendActivationCode = (scope: Scope) => call(scope, "/send", {});
export const confirmActivation = (scope: Scope, code: string) => call(scope, "/confirm", { code });
