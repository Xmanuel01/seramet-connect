import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SerametEnv } from "@/lib/seramet-auth";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { publicError } from "@/server/errors";
import { handleSupabaseAuthApi } from "@/server/supabase-auth-api";

const origin = "https://pos.seramet.test";
const subject = "account-1";
const jwt = (claims: object) =>
  `${btoa('{"alg":"none"}')}.${btoa(JSON.stringify(claims))}.x`.replaceAll("=", "");
const now = () => Math.floor(Date.now() / 1000);

let db: SqliteD1TestDatabase;
/** What the identity provider was asked, and its answers by path. */
let calls: { method: string; path: string; body: unknown; bearer: string | null }[];
let answers: Record<string, () => Response>;

beforeEach(async () => {
  db = createMigratedTestDatabase();
  calls = [];
  answers = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/auth/v1", "") + url.search;
    calls.push({
      method: init?.method ?? "GET",
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      bearer: new Headers(init?.headers).get("authorization"),
    });
    return answers[path]?.() ?? new Response(null, { status: 204 });
  });
  const stamp = new Date().toISOString();
  const later = new Date(Date.now() + 3_600_000).toISOString();
  for (const tenant of ["one", "two"]) {
    db.sqlite
      .prepare(
        "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
      )
      .run(tenant, tenant, tenant, tenant, stamp, stamp);
    for (const user of ["owner", "other"]) {
      db.sqlite
        .prepare(
          "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,?,1,'{}',?,?)",
        )
        .run(tenant, user, user, stamp, stamp);
      db.sqlite
        .prepare(
          "INSERT INTO identity_accounts (tenant_id,user_id,provider,subject,linked_at) VALUES (?,?,'supabase',?,?)",
        )
        .run(tenant, user, user === "owner" ? subject : "account-2", stamp);
      for (const session of ["old", "phone", "new"])
        db.sqlite
          .prepare(
            "INSERT INTO auth_sessions (tenant_id,id,user_id,issued_at,expires_at,last_seen_at,token_version,metadata_json) VALUES (?,?,?,?,?,?,1,'{}')",
          )
          .run(tenant, `supabase:${user}-${session}`, user, stamp, later, stamp);
    }
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

const env = () =>
  ({
    SERAMET_ENVIRONMENT: "test",
    SERAMET_DB: db,
    SERAMET_IDENTITY_PROVIDER: "supabase",
    SERAMET_SUPABASE_URL: "https://example.supabase.co",
    SERAMET_SUPABASE_PUBLISHABLE_KEY: "publishable",
    SERAMET_IDENTITY_VERIFIER: {
      verify: async (token: string) => {
        if (token === "bad") throw new Error("invalid");
        return {
          provider: "supabase" as const,
          subject,
          sessionId: `supabase:owner-${token === "fresh" ? "new" : "old"}`,
          email: "owner@example.test",
          emailVerified: true,
          issuedAt: now(),
          expiresAt: now() + 3600,
        };
      },
    },
  }) as unknown as SerametEnv;

async function post(action: string, body: unknown, cookie = "", from = origin) {
  const request = new Request(`${origin}/api/seramet/public/auth/${action}`, {
    method: "POST",
    headers: { origin: from, cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    return (await handleSupabaseAuthApi(request, env()))!;
  } catch (error) {
    const failure = publicError(error, "test");
    return Response.json(failure.body, { status: failure.status });
  }
}

const liveSessions = () =>
  db.sqlite
    .prepare(
      "SELECT tenant_id||'/'||id AS id FROM auth_sessions WHERE revoked_at IS NULL ORDER BY 1",
    )
    .all()
    .map((row) => row["id"]);
const others = ["one", "two"].flatMap((tenant) =>
  ["new", "old", "phone"].map((session) => `${tenant}/supabase:other-${session}`),
);

const signedIn = () =>
  Response.json({ access_token: "fresh", refresh_token: "r2", user: { id: subject } });
const passwords = { currentPassword: "old-password-1", newPassword: "new-password-1" };

describe("changing the password while signed in", () => {
  it("checks the current one, keeps this browser signed in and signs out every other", async () => {
    answers["/token?grant_type=password"] = signedIn;
    const response = await post("change-password", passwords, "seramet_access=mine");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, signedOutElsewhere: true });
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/token?grant_type=password",
        body: { email: "owner@example.test", password: "old-password-1" },
        bearer: null,
      },
      {
        method: "PUT",
        path: "/user",
        body: { password: "new-password-1" },
        bearer: "Bearer fresh",
      },
      { method: "POST", path: "/logout?scope=others", body: undefined, bearer: "Bearer fresh" },
    ]);
    expect(response.headers.get("set-cookie")).toContain("seramet_access=fresh");
    expect(liveSessions()).toEqual(
      [...others, "one/supabase:owner-new", "two/supabase:owner-new"].sort(),
    );
  });

  it("changes nothing when the current password is wrong", async () => {
    answers["/token?grant_type=password"] = () => new Response("{}", { status: 400 });
    const response = await post("change-password", passwords, "seramet_access=mine");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: "Your current password is incorrect",
    });
    expect(calls).toHaveLength(1);
    expect(liveSessions()).toHaveLength(12);
  });

  it("says why a weak password was refused and closes the session opened for the check", async () => {
    answers["/token?grant_type=password"] = signedIn;
    answers["/user"] = () => Response.json({ error_code: "weak_password" }, { status: 422 });
    const response = await post("change-password", passwords, "seramet_access=mine");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining("easy to guess"),
    });
    expect(calls.at(-1)).toMatchObject({ path: "/logout?scope=local", bearer: "Bearer fresh" });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(liveSessions()).toHaveLength(12);
  });

  it("refuses without a sign-in, from another site, and for a short or unchanged password", async () => {
    expect((await post("change-password", passwords)).status).toBe(401);
    expect((await post("change-password", passwords, "seramet_access=bad")).status).toBe(401);
    const mine = "seramet_access=mine";
    expect((await post("change-password", passwords, mine, "https://evil.example")).status).toBe(
      403,
    );
    for (const newPassword of ["short", passwords.currentPassword])
      expect((await post("change-password", { ...passwords, newPassword }, mine)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("stops someone guessing the current password", async () => {
    answers["/token?grant_type=password"] = () => new Response("{}", { status: 400 });
    const statuses = [];
    for (let attempt = 0; attempt < 6; attempt += 1)
      statuses.push((await post("change-password", passwords, "seramet_access=mine")).status);
    expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(statuses[5]).not.toBe(400);
    expect(calls).toHaveLength(5);
  });
});

describe("a forgotten password", () => {
  it("answers the same whether or not the email has an account", async () => {
    const path = `/recover?redirect_to=${encodeURIComponent(`${origin}/reset-password`)}`;
    const known = await post("forgot-password", { email: "owner@example.test" });
    answers[path] = () => new Response("{}", { status: 400 });
    const unknown = await post("forgot-password", { email: "nobody@example.test" });
    expect([known.status, unknown.status]).toEqual([202, 202]);
    expect(await known.json()).toEqual(await unknown.json());
    expect(calls.map((call) => call.path)).toEqual([path, path]);
  });

  it("sets the new password from the emailed link and signs out every device", async () => {
    const token = jwt({ amr: [{ method: "otp", timestamp: now() }] });
    const response = await post("reset-password", { token, newPassword: "new-password-1" });
    expect(response.status).toBe(200);
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "PUT /user",
      "POST /logout?scope=global",
    ]);
    expect(liveSessions()).toEqual([...others].sort());
  });

  it("refuses a token from an ordinary sign-in or an old link", async () => {
    for (const amr of [
      [{ method: "password", timestamp: now() }],
      [{ method: "otp", timestamp: now() - 7200 }],
      undefined,
    ])
      expect(
        (await post("reset-password", { token: jwt({ amr }), newPassword: "new-password-1" }))
          .status,
      ).toBe(401);
    expect(calls).toEqual([]);
  });
});
