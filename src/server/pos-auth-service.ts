import { hybridSyncRevocationStatements } from "@/server/hybrid-sync-store";
import { invalidateAuthoritativeConfiguration } from "@/server/database/authoritative-configuration";
import type { ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { isPersonalRoleId, personalRoleSql } from "@/platform/personal-access";
import { runStandalone, type D1Database, D1PreparedStatement } from "@/server/database/d1";
import { ServerOperationError } from "@/server/errors";

// Cloudflare Workers refuses PBKDF2 above 100,000 rounds per call, so a PIN is hashed in
// chained passes: each pass's output is the next pass's password, with the same salt.
// algorithm_version 2 marks this scheme; the stored iterations are the total rounds.
const PIN_ROUNDS_PER_PASS = 100_000;
const PIN_PASSES = 4;
const PIN_ALGORITHM_VERSION = 2;
const DEVICE_CREDENTIAL_DAYS = 365;
const POS_SESSION_HOURS = 8;

type DeviceContext = {
  tenantId: string;
  deviceId: string;
  branchId: string;
  branchName: string;
  tenantName: string;
  deviceName: string;
  lifecycleState: string;
  allowEmployeeTiles: boolean;
  pinLength: 4 | 6;
  inactivityLockMinutes: number;
  maximumFailures: number;
  lockoutMinutes: number;
};

/** Where a PIN sign-in happens: an enrolled till, or (deviceId null) any other device. */
type SignInScope = {
  tenantId: string;
  deviceId: string | null;
  branchId: string;
  pinLength: 4 | 6;
  inactivityLockMinutes: number;
  maximumFailures: number;
  lockoutMinutes: number;
};

type AttemptScope = { tenantId: string | null; deviceId: string | null };

/**
 * A sign-in from a device that is not a till. `refusal` is only told to the person once
 * their PIN is proven correct, so a stranger can't learn which emails or codes exist.
 */
type AnyDeviceSignIn =
  | {
      kind: "FOUND";
      scope: SignInScope;
      employee: Record<string, unknown>;
      refusal: "AMBIGUOUS" | "NO_BRANCH" | null;
    }
  | { kind: "NONE" };

export type EmployeeCreateInput = {
  idempotencyKey: string;
  fullName: string;
  email?: string;
  /** Leave empty to use the next code with the business's prefix, such as MONA-004. */
  employeeCode: string;
  phone?: string;
  jobTitle: string;
  roleId: string;
  assignedBranchIds: string[];
  primaryBranchId: string;
  pin: string;
  pinConfirmation: string;
  effectiveFrom: string;
  effectiveUntil?: string;
  temporaryPin?: boolean;
};

export type EmployeeUpdateInput = Pick<
  EmployeeCreateInput,
  "fullName" | "employeeCode" | "jobTitle"
> & {
  email: string;
  phone: string;
  /** Ignored for the account owner, whose role is fixed. */ roleId?: string;
};

export type OwnershipTransferInput = {
  targetUserId: string;
  confirmation: string;
  reason: string;
};

export class PosIdentityService {
  constructor(private readonly db: D1Database) {}

  async deviceStartup(rawCredential?: string) {
    if (!rawCredential) return { state: "UNREGISTERED" as const };
    const context = await this.resolveDeviceCredential(rawCredential);
    if (!context) return { state: "UNREGISTERED" as const };
    const employees =
      context.allowEmployeeTiles && context.lifecycleState === "ACTIVE"
        ? await this.db
            .prepare(
              `SELECT u.employee_code,u.name
             FROM users u JOIN user_branches ub
               ON ub.tenant_id=u.tenant_id AND ub.user_id=u.id AND ub.branch_id=?
             WHERE u.tenant_id=? AND u.active=1 AND u.employment_status='ACTIVE'
               AND u.employee_code IS NOT NULL
             ORDER BY u.name LIMIT 100`,
            )
            .bind(context.branchId, context.tenantId)
            .all<{ employee_code: string; name: string }>()
        : { results: [] as Array<{ employee_code: string; name: string }> };
    await this.db
      .prepare(
        `UPDATE hardware_devices SET last_seen_at=?
         WHERE tenant_id=? AND id=?`,
      )
      .bind(now(), context.tenantId, context.deviceId)
      .run();
    return {
      state: context.lifecycleState,
      device: {
        id: context.deviceId,
        name: context.deviceName,
        tenantName: context.tenantName,
        branchId: context.branchId,
        branchName: context.branchName,
      },
      policy: {
        pinLength: context.pinLength,
        allowEmployeeTiles: context.allowEmployeeTiles,
        inactivityLockMinutes: context.inactivityLockMinutes,
      },
      employees: (employees.results ?? []).map((employee) => ({
        employeeCode: employee.employee_code,
        displayName: employee.name,
      })),
    };
  }

  async issueDeviceCredential(actor: ServerActor, deviceId: string, appVersion?: string) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.deviceActivate);
    const device = await this.db
      .prepare(
        `SELECT id,branch_id,lifecycle_state,credential_version FROM hardware_devices
         WHERE tenant_id=? AND id=?`,
      )
      .bind(actor.tenantId, deviceId)
      .first<{
        id: string;
        branch_id: string;
        lifecycle_state: string;
        credential_version: number;
      }>();
    if (!device) throw operation("VALIDATION_FAILED", 404, "Device was not found");
    if (!actor.assignedBranchIds.includes(device.branch_id) && actor.branchScope.type !== "ALL") {
      throw operation("PERMISSION_DENIED", 403, "Device branch is outside your authority");
    }
    if (["RETIRED"].includes(device.lifecycle_state)) {
      throw operation("INVALID_STATE_TRANSITION", 409, "Retired devices cannot be activated");
    }
    const secret = randomToken();
    const tokenHash = await sha256(secret);
    const version = Number(device.credential_version) + 1;
    const stamp = now();
    const expiresAt = new Date(Date.now() + DEVICE_CREDENTIAL_DAYS * 86_400_000).toISOString();
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE device_credentials SET revoked_at=?
           WHERE tenant_id=? AND device_id=? AND revoked_at IS NULL`,
        )
        .bind(stamp, actor.tenantId, deviceId),
      this.db
        .prepare(
          `INSERT INTO device_credentials
            (tenant_id,device_id,version,token_hash,issued_at,expires_at,last_used_at,revoked_at,
             rotated_from_version,metadata_json)
           VALUES (?,?,?,?,?,?,?,NULL,?,?)`,
        )
        .bind(
          actor.tenantId,
          deviceId,
          version,
          tokenHash,
          stamp,
          expiresAt,
          stamp,
          device.credential_version || null,
          JSON.stringify({ activatedBy: actor.id, appVersion: appVersion ?? null }),
        ),
      this.db
        .prepare(
          `UPDATE hardware_devices SET trust_status='ACTIVE',lifecycle_state='ACTIVE',
             activated_at=?,activated_by=?,revoked_at=NULL,credential_version=?,app_version=?
           WHERE tenant_id=? AND id=?`,
        )
        .bind(stamp, actor.id, version, appVersion ?? null, actor.tenantId, deviceId),
      audit(this.db, actor, "DEVICE_ACTIVATED", "HARDWARE_DEVICE", deviceId, {
        branchId: device.branch_id,
        credentialVersion: version,
      }),
    ]);
    return { credential: `${deviceId}.${secret}`, expiresAt, version };
  }

  async revokeDevice(actor: ServerActor, deviceId: string, reason: string) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.deviceActivate);
    if (reason.trim().length < 3) throw operation("VALIDATION_FAILED", 400, "Reason is required");
    const stamp = now();
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE hardware_devices SET trust_status='REVOKED',lifecycle_state='REVOKED',revoked_at=?
           WHERE tenant_id=? AND id=?`,
        )
        .bind(stamp, actor.tenantId, deviceId),
      this.db
        .prepare(
          `UPDATE device_credentials SET revoked_at=?
           WHERE tenant_id=? AND device_id=? AND revoked_at IS NULL`,
        )
        .bind(stamp, actor.tenantId, deviceId),
      this.db
        .prepare(
          `UPDATE pos_sessions SET revoked_at=?,revoke_reason='DEVICE_REVOKED'
           WHERE tenant_id=? AND device_id=? AND revoked_at IS NULL`,
        )
        .bind(stamp, actor.tenantId, deviceId),
      // A revoked device loses its hybrid sync enrollment with it (docs/hybrid/phase-2), and
      // the restaurant stops recording sync events once no enrolled installation remains.
      ...hybridSyncRevocationStatements(this.db, actor, deviceId, stamp),
      audit(this.db, actor, "DEVICE_REVOKED", "HARDWARE_DEVICE", deviceId, {
        reason: reason.trim(),
      }),
    ]);
  }

  async createEmployee(actor: ServerActor, input: EmployeeCreateInput) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.usersManage);
    requirePermission(actor, permissions.employeeCredentialsManage);
    validateEmployeeInput(input);
    if (
      actor.branchScope.type !== "ALL" &&
      input.assignedBranchIds.some((id) => !actor.assignedBranchIds.includes(id))
    ) {
      throw operation("PERMISSION_DENIED", 403, "Employee branch is outside your authority");
    }
    const replay = await this.db
      .prepare(
        `SELECT response_json,request_hash,created_by FROM employee_creation_attempts
         WHERE tenant_id=? AND idempotency_key=?`,
      )
      .bind(actor.tenantId, input.idempotencyKey)
      .first<{ response_json: string; request_hash: string; created_by: string }>();
    const requestHash = await sha256(stableJson(input));
    if (!replay && !input.employeeCode.trim())
      input = { ...input, employeeCode: (await this.nextEmployeeCode(actor.tenantId)).code };
    if (replay) {
      if (replay.request_hash !== requestHash || replay.created_by !== actor.id) {
        throw operation("CONFLICT", 409, "Idempotency key was reused with different employee data");
      }
      return JSON.parse(replay.response_json) as { id: string; employeeCode: string };
    }
    const branchIds = [...new Set(input.assignedBranchIds)];
    if (!branchIds.includes(input.primaryBranchId)) {
      throw operation("VALIDATION_FAILED", 400, "Primary branch must be assigned");
    }
    if (branchIds.length > 1 && !actor.permissions.includes(permissions.tenantScopeAllBranches)) {
      throw operation("PERMISSION_DENIED", 403, "Multi-branch assignment is not authorized");
    }
    if (
      branchIds.some((id) => !actor.assignedBranchIds.includes(id)) &&
      actor.branchScope.type !== "ALL"
    ) {
      throw operation("PERMISSION_DENIED", 403, "Employee branch is outside your authority");
    }
    const placeholders = branchIds.map(() => "?").join(",");
    const branches = await this.db
      .prepare(
        `SELECT id FROM branches WHERE tenant_id=? AND lifecycle_state IN ('DRAFT','CONFIGURING','ACTIVE')
         AND id IN (${placeholders})`,
      )
      .bind(actor.tenantId, ...branchIds)
      .all<{ id: string }>();
    if ((branches.results ?? []).length !== branchIds.length) {
      throw operation("VALIDATION_FAILED", 400, "Employee branch assignment is invalid");
    }
    const rolePermissions = await this.db
      .prepare(
        `SELECT rp.permission_code FROM roles r JOIN role_permissions rp
           ON rp.tenant_id=r.tenant_id AND rp.role_id=r.id
         WHERE r.tenant_id=? AND r.id=? AND r.active=1 AND r.code<>'ACCOUNT_OWNER'
             AND NOT (${personalRoleSql})`,
      )
      .bind(actor.tenantId, input.roleId)
      .all<{ permission_code: string }>();
    if (!(rolePermissions.results ?? []).length)
      throw operation("VALIDATION_FAILED", 400, "Role is invalid");
    const forbidden = (rolePermissions.results ?? [])
      .map((row) => row.permission_code)
      .filter((code) => !actor.permissions.includes(code));
    if (forbidden.length) {
      throw operation("PERMISSION_DENIED", 403, "Cannot grant permissions outside your authority");
    }
    const policy = await this.policy(actor.tenantId);
    validatePin(input.pin, input.pinConfirmation, policy.pinLength);
    const duplicate = await this.db
      .prepare(
        `SELECT id FROM users WHERE tenant_id=? AND active=1
         AND (normalized_email=? OR employee_code=?) LIMIT 1`,
      )
      .bind(actor.tenantId, normalizeEmail(input.email), normalizeCode(input.employeeCode))
      .first();
    if (duplicate)
      throw operation("DUPLICATE", 409, "An active employee already uses that identity");
    const userId = crypto.randomUUID();
    const stamp = now();
    const credential = await derivePin(input.pin);
    const response = { id: userId, employeeCode: normalizeCode(input.employeeCode) };
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO users
            (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at,
             employee_code,normalized_email,phone,job_title,employment_status,effective_from,effective_until)
           VALUES (?,?,?,?,1,1,'{}',?,?,?,?,?,?,'ACTIVE',?,?)`,
        )
        .bind(
          actor.tenantId,
          userId,
          input.email?.trim() || null,
          input.fullName.trim(),
          stamp,
          stamp,
          normalizeCode(input.employeeCode),
          normalizeEmail(input.email),
          input.phone?.trim() || null,
          input.jobTitle.trim(),
          input.effectiveFrom,
          input.effectiveUntil ?? null,
        ),
      this.db
        .prepare("INSERT INTO user_roles (tenant_id,user_id,role_id) VALUES (?,?,?)")
        .bind(actor.tenantId, userId, input.roleId),
      this.db
        .prepare(
          `INSERT INTO employee_pin_credentials
            (tenant_id,user_id,algorithm,algorithm_version,iterations,salt_base64,hash_base64,pin_length,
             failed_attempts,locked_until,temporary,must_change,changed_at,changed_by,version)
           VALUES (?,?,'PBKDF2-SHA256',?,?,?,?,?,0,NULL,?,?,?, ?,1)`,
        )
        .bind(
          actor.tenantId,
          userId,
          credential.algorithmVersion,
          credential.iterations,
          credential.salt,
          credential.hash,
          input.pin.length,
          input.temporaryPin ? 1 : 0,
          input.temporaryPin ? 1 : 0,
          stamp,
          actor.id,
        ),
    ];
    for (const branchId of branchIds) {
      statements.push(
        this.db
          .prepare("INSERT INTO user_branches (tenant_id,user_id,branch_id) VALUES (?,?,?)")
          .bind(actor.tenantId, userId, branchId),
      );
    }
    statements.push(
      this.db
        .prepare(
          `INSERT INTO user_primary_branches
            (tenant_id,user_id,branch_id,assigned_by,assigned_at,reason)
           VALUES (?,?,?,?,?,'Employee creation')`,
        )
        .bind(actor.tenantId, userId, input.primaryBranchId, actor.id, stamp),
      this.db
        .prepare(
          `INSERT INTO employee_creation_attempts
            (tenant_id,idempotency_key,request_hash,response_json,created_by,created_at)
           VALUES (?,?,?,?,?,?)`,
        )
        .bind(
          actor.tenantId,
          input.idempotencyKey,
          requestHash,
          JSON.stringify(response),
          actor.id,
          stamp,
        ),
      audit(this.db, actor, "EMPLOYEE_CREATED", "USER", userId, {
        employeeCode: response.employeeCode,
        roleId: input.roleId,
        branchIds,
        primaryBranchId: input.primaryBranchId,
        temporaryPin: Boolean(input.temporaryPin),
      }),
    );
    try {
      await this.db.batch(statements);
    } catch (error) {
      const duplicate =
        (error as { code?: string } | null)?.code === "23505" ||
        (error instanceof Error && /UNIQUE constraint failed/.test(error.message));
      if (!duplicate) throw error;
      const completed = await this.db
        .prepare(
          "SELECT request_hash,response_json,created_by FROM employee_creation_attempts WHERE tenant_id=? AND idempotency_key=?",
        )
        .bind(actor.tenantId, input.idempotencyKey)
        .first<{ request_hash: string; response_json: string; created_by: string }>();
      if (completed?.request_hash === requestHash && completed.created_by === actor.id)
        return JSON.parse(completed.response_json) as { id: string; employeeCode: string };
      throw operation(
        "CONFLICT",
        409,
        completed
          ? "Idempotency key was reused with different employee data"
          : "Employee identity was created concurrently; refresh the employee register",
      );
    }
    return response;
  }

  async updateEmployee(actor: ServerActor, userId: string, input: EmployeeUpdateInput) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.usersManage);
    requirePermission(actor, permissions.employeeCredentialsManage);
    validateEmployeeDetails(input);
    const current = await this.db
      .prepare(
        `SELECT u.id,u.normalized_email,pb.branch_id AS primary_branch_id,
                CASE WHEN EXISTS (SELECT 1 FROM account_owners o WHERE o.tenant_id=u.tenant_id
                  AND o.user_id=u.id AND o.status='ACTIVE') THEN 1 ELSE 0 END AS owner
         FROM users u LEFT JOIN user_primary_branches pb
           ON pb.tenant_id=u.tenant_id AND pb.user_id=u.id
         WHERE u.tenant_id=? AND u.id=?`,
      )
      .bind(actor.tenantId, userId)
      .first<{
        id: string;
        normalized_email: string | null;
        primary_branch_id: string | null;
        owner: number;
      }>();
    if (!current) throw operation("VALIDATION_FAILED", 404, "Employee was not found");
    // The account owner edits their own name and contact details. Their role and sign-in
    // email belong to account ownership, so neither changes here.
    const owner = Number(current.owner) === 1;
    if (owner && actor.id !== userId)
      throw operation(
        "PERMISSION_DENIED",
        403,
        "Only the account owner can edit their own details",
      );
    if (owner && normalizeEmail(input.email) !== current.normalized_email)
      throw operation(
        "VALIDATION_FAILED",
        400,
        "The account owner's email is their sign-in and can't be changed here",
      );
    // Every branch the employee works at must be within the editor's authority.
    if (actor.branchScope.type !== "ALL") {
      const assigned = await this.db
        .prepare("SELECT branch_id FROM user_branches WHERE tenant_id=? AND user_id=?")
        .bind(actor.tenantId, userId)
        .all<{ branch_id: string }>();
      const branchIds = [
        ...(assigned.results ?? []).map((row) => row.branch_id),
        ...(current.primary_branch_id ? [current.primary_branch_id] : []),
      ];
      if (!branchIds.length || branchIds.some((id) => !actor.assignedBranchIds.includes(id)))
        throw operation("PERMISSION_DENIED", 403, "Employee branch is outside your authority");
    }
    // Nobody edits someone whose access goes beyond their own.
    const held = await this.db
      .prepare(
        `SELECT ur.role_id,rp.permission_code FROM user_roles ur LEFT JOIN role_permissions rp
           ON rp.tenant_id=ur.tenant_id AND rp.role_id=ur.role_id
         WHERE ur.tenant_id=? AND ur.user_id=?`,
      )
      .bind(actor.tenantId, userId)
      .all<{ role_id: string; permission_code: string | null }>();
    const heldRows = held.results ?? [];
    if (
      heldRows.some(
        (row) => row.permission_code && !actor.permissions.includes(row.permission_code),
      )
    ) {
      throw operation("PERMISSION_DENIED", 403, "This employee has access beyond yours");
    }
    // Extra permissions belong to the person, so they stay when the job role changes.
    const currentRoleIds = [...new Set(heldRows.map((row) => row.role_id))].filter(
      (id) => !isPersonalRoleId(id),
    );
    // An employee already holding this role keeps every role they have.
    if (!owner && !input.roleId) throw operation("VALIDATION_FAILED", 400, "Choose a role");
    const roleId = input.roleId ?? "";
    const roleChanged = !owner && !currentRoleIds.includes(roleId);
    if (roleChanged) {
      const rolePermissions = await this.db
        .prepare(
          `SELECT rp.permission_code FROM roles r JOIN role_permissions rp
             ON rp.tenant_id=r.tenant_id AND rp.role_id=r.id
           WHERE r.tenant_id=? AND r.id=? AND r.active=1 AND r.code<>'ACCOUNT_OWNER'
             AND NOT (${personalRoleSql})`,
        )
        .bind(actor.tenantId, roleId)
        .all<{ permission_code: string }>();
      if (!(rolePermissions.results ?? []).length)
        throw operation("VALIDATION_FAILED", 400, "Role is invalid");
      if (
        (rolePermissions.results ?? []).some(
          (row) => !actor.permissions.includes(row.permission_code),
        )
      )
        throw operation(
          "PERMISSION_DENIED",
          403,
          "Cannot grant permissions outside your authority",
        );
    }
    const duplicate = await this.db
      .prepare(
        `SELECT id FROM users WHERE tenant_id=? AND id<>?
         AND (normalized_email=? OR employee_code=?) LIMIT 1`,
      )
      .bind(actor.tenantId, userId, normalizeEmail(input.email), normalizeCode(input.employeeCode))
      .first();
    if (duplicate)
      throw operation("DUPLICATE", 409, "Another employee already uses that code or email");
    const stamp = now();
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE users SET name=?,email=?,normalized_email=?,phone=?,job_title=?,employee_code=?,
             updated_at=? WHERE tenant_id=? AND id=?`,
        )
        .bind(
          input.fullName.trim(),
          input.email.trim(),
          normalizeEmail(input.email),
          input.phone.trim(),
          input.jobTitle.trim(),
          normalizeCode(input.employeeCode),
          stamp,
          actor.tenantId,
          userId,
        ),
    ];
    // An invitation sent to the old address could never be accepted, so it is cancelled.
    if (normalizeEmail(input.email) !== current.normalized_email) {
      const pending = await this.db
        .prepare(
          "SELECT id FROM employee_account_invitations WHERE tenant_id=? AND user_id=? AND status IN ('PREPARING','PENDING','ACCEPTING','FAILED')",
        )
        .bind(actor.tenantId, userId)
        .all<{ id: string }>();
      statements.push(
        this.db
          .prepare(
            "UPDATE employee_account_invitations SET status='REVOKED' WHERE tenant_id=? AND user_id=? AND status IN ('PREPARING','PENDING','ACCEPTING','FAILED')",
          )
          .bind(actor.tenantId, userId),
        ...(pending.results ?? []).map((row) =>
          this.db
            .prepare(
              "INSERT INTO staff_access_events(tenant_id,id,entity_type,entity_id,version,actor_id,branch_id,event_type,at,details_json) VALUES(?,?,'INVITATION',?,4,?,?,'INVITATION_REVOKED',?,'{\"reason\":\"EMAIL_CHANGED\"}') ON CONFLICT DO NOTHING",
            )
            .bind(
              actor.tenantId,
              crypto.randomUUID(),
              row.id,
              actor.id,
              current.primary_branch_id,
              stamp,
            ),
        ),
      );
    }
    if (roleChanged)
      statements.push(
        ...currentRoleIds.map((id) =>
          this.db
            .prepare("DELETE FROM user_roles WHERE tenant_id=? AND user_id=? AND role_id=?")
            .bind(actor.tenantId, userId, id),
        ),
        this.db
          .prepare("INSERT INTO user_roles (tenant_id,user_id,role_id) VALUES (?,?,?)")
          .bind(actor.tenantId, userId, roleId),
      );
    statements.push(
      audit(this.db, actor, "EMPLOYEE_UPDATED", "USER", userId, {
        employeeCode: normalizeCode(input.employeeCode),
        ...(roleChanged ? { roleId: roleId, previousRoleIds: currentRoleIds } : {}),
      }),
    );
    try {
      await this.db.batch(statements);
    } catch (error) {
      if (
        (error as { code?: string } | null)?.code === "23505" ||
        (error instanceof Error && /UNIQUE constraint failed/.test(error.message))
      )
        throw operation("DUPLICATE", 409, "Another employee already uses that code or email");
      throw error;
    }
    return { id: userId, employeeCode: normalizeCode(input.employeeCode) };
  }

  async resetPin(
    actor: ServerActor,
    userId: string,
    input: { pin: string; pinConfirmation: string; reason: string; temporary?: boolean },
  ) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.employeeCredentialsManage);
    if (input.reason.trim().length < 8)
      throw operation("VALIDATION_FAILED", 400, "Reset reason is required");
    const policy = await this.policy(actor.tenantId);
    validatePin(input.pin, input.pinConfirmation, policy.pinLength);
    const current = await this.db
      .prepare(
        `SELECT version,algorithm,algorithm_version,iterations,salt_base64,hash_base64
         FROM employee_pin_credentials WHERE tenant_id=? AND user_id=?`,
      )
      .bind(actor.tenantId, userId)
      .first<{
        version: number;
        algorithm: string;
        algorithm_version: number;
        iterations: number;
        salt_base64: string;
        hash_base64: string;
      }>();
    if (!current) throw operation("VALIDATION_FAILED", 404, "Employee credential was not found");
    if (await verifyPin(input.pin, current)) {
      throw operation("VALIDATION_FAILED", 400, "New PIN must differ from the current PIN");
    }
    const credential = await derivePin(input.pin);
    const stamp = now();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO employee_pin_history
            (tenant_id,user_id,version,algorithm,iterations,salt_base64,hash_base64,replaced_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .bind(
          actor.tenantId,
          userId,
          current.version,
          current.algorithm,
          current.iterations,
          current.salt_base64,
          current.hash_base64,
          stamp,
        ),
      this.db
        .prepare(
          `UPDATE employee_pin_credentials SET algorithm_version=?,iterations=?,salt_base64=?,
             hash_base64=?,pin_length=?,failed_attempts=0,locked_until=NULL,temporary=?,must_change=?,changed_at=?,changed_by=?,
             version=version+1 WHERE tenant_id=? AND user_id=?`,
        )
        .bind(
          credential.algorithmVersion,
          credential.iterations,
          credential.salt,
          credential.hash,
          input.pin.length,
          input.temporary ? 1 : 0,
          input.temporary ? 1 : 0,
          stamp,
          actor.id,
          actor.tenantId,
          userId,
        ),
      this.db
        .prepare(
          `UPDATE pos_sessions SET revoked_at=?,revoke_reason='PIN_RESET'
           WHERE tenant_id=? AND user_id=? AND revoked_at IS NULL`,
        )
        .bind(stamp, actor.tenantId, userId),
      this.db
        .prepare(
          `INSERT INTO credential_reset_records
            (tenant_id,id,user_id,reset_by,reason,temporary,created_at) VALUES (?,?,?,?,?,?,?)`,
        )
        .bind(
          actor.tenantId,
          crypto.randomUUID(),
          userId,
          actor.id,
          input.reason.trim(),
          input.temporary ? 1 : 0,
          stamp,
        ),
      audit(this.db, actor, "EMPLOYEE_PIN_RESET", "USER", userId, {
        temporary: Boolean(input.temporary),
        reason: input.reason.trim(),
      }),
    ]);
    await this.credentialsChanged(actor.tenantId);
  }

  /**
   * Tills keep a copy of each PIN verifier and only download it again when the restaurant's
   * configuration revision moves, so every PIN reset, change or lockout bumps it.
   */
  private async credentialsChanged(tenantId: string) {
    await invalidateAuthoritativeConfiguration(this.db, tenantId).catch(() => undefined);
  }

  /**
   * Statements that give an invited employee the PIN they chose, replacing any temporary
   * PIN. Every statement only takes effect while `guard` (an EXISTS condition with its
   * values) holds, so a revocation racing the activation leaves the credential untouched.
   */
  async invitationPinStatements(
    tenantId: string,
    userId: string,
    pin: string,
    pinConfirmation: string,
    guard: { clause: string; values: unknown[] },
  ): Promise<D1PreparedStatement[]> {
    const policy = await this.policy(tenantId);
    validatePin(pin, pinConfirmation, policy.pinLength);
    const current = await this.db
      .prepare("SELECT version FROM employee_pin_credentials WHERE tenant_id=? AND user_id=?")
      .bind(tenantId, userId)
      .first<{ version: number }>();
    const credential = await derivePin(pin);
    const stamp = now();
    const statements: D1PreparedStatement[] = current
      ? [
          this.db
            .prepare(
              `INSERT INTO employee_pin_history
                (tenant_id,user_id,version,algorithm,iterations,salt_base64,hash_base64,replaced_at)
               SELECT tenant_id,user_id,version,algorithm,iterations,salt_base64,hash_base64,?
               FROM employee_pin_credentials
               WHERE tenant_id=? AND user_id=? AND version=? AND ${guard.clause}`,
            )
            .bind(stamp, tenantId, userId, current.version, ...guard.values),
          this.db
            .prepare(
              `UPDATE employee_pin_credentials SET algorithm_version=?,iterations=?,salt_base64=?,
                 hash_base64=?,pin_length=?,failed_attempts=0,locked_until=NULL,temporary=0,
                 must_change=0,changed_at=?,changed_by=?,version=version+1
               WHERE tenant_id=? AND user_id=? AND version=? AND ${guard.clause}`,
            )
            .bind(
              credential.algorithmVersion,
              credential.iterations,
              credential.salt,
              credential.hash,
              pin.length,
              stamp,
              userId,
              tenantId,
              userId,
              current.version,
              ...guard.values,
            ),
        ]
      : [
          this.db
            .prepare(
              `INSERT INTO employee_pin_credentials
                (tenant_id,user_id,algorithm,algorithm_version,iterations,salt_base64,hash_base64,
                 pin_length,failed_attempts,locked_until,temporary,must_change,changed_at,changed_by,
                 version)
               SELECT ?,?,'PBKDF2-SHA256',?,?,?,?,?,0,NULL,0,0,?,?,1 WHERE ${guard.clause}`,
            )
            .bind(
              tenantId,
              userId,
              credential.algorithmVersion,
              credential.iterations,
              credential.salt,
              credential.hash,
              pin.length,
              stamp,
              userId,
              ...guard.values,
            ),
        ];
    statements.push(
      this.db
        .prepare(
          `UPDATE pos_sessions SET revoked_at=?,revoke_reason='EMPLOYEE_PIN_CHANGED'
           WHERE tenant_id=? AND user_id=? AND revoked_at IS NULL AND ${guard.clause}`,
        )
        .bind(stamp, tenantId, userId, ...guard.values),
    );
    return statements;
  }

  async transferOwnership(actor: ServerActor, input: OwnershipTransferInput) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.ownershipTransfer);
    if (input.confirmation !== "TRANSFER OWNERSHIP") {
      throw operation("VALIDATION_FAILED", 400, "Ownership transfer confirmation is invalid");
    }
    if (input.reason.trim().length < 8) {
      throw operation("VALIDATION_FAILED", 400, "Ownership transfer reason is required");
    }
    if (input.targetUserId === actor.id) {
      throw operation("VALIDATION_FAILED", 400, "Select another verified user as the new owner");
    }
    const recentThreshold = new Date(Date.now() - 15 * 60_000).toISOString();
    const [currentOwner, session, target, ownerRole] = await Promise.all([
      this.db
        .prepare(
          "SELECT status FROM account_owners WHERE tenant_id=? AND user_id=? AND status='ACTIVE'",
        )
        .bind(actor.tenantId, actor.id)
        .first<{ status: string }>(),
      this.db
        .prepare(
          `SELECT issued_at FROM auth_sessions
           WHERE tenant_id=? AND id=? AND user_id=? AND revoked_at IS NULL AND issued_at>=?`,
        )
        .bind(actor.tenantId, actor.sessionId ?? "", actor.id, recentThreshold)
        .first<{ issued_at: string }>(),
      this.db
        .prepare(
          `SELECT u.id,u.name FROM users u
           JOIN identity_accounts ia ON ia.tenant_id=u.tenant_id AND ia.user_id=u.id
           WHERE u.tenant_id=? AND u.id=? AND u.active=1 AND u.employment_status='ACTIVE'
             AND ia.email_verified=1 LIMIT 1`,
        )
        .bind(actor.tenantId, input.targetUserId)
        .first<{ id: string; name: string }>(),
      this.db
        .prepare("SELECT id FROM roles WHERE tenant_id=? AND code='ACCOUNT_OWNER' AND active=1")
        .bind(actor.tenantId)
        .first<{ id: string }>(),
    ]);
    if (!currentOwner)
      throw operation(
        "PERMISSION_DENIED",
        403,
        "Only an active account owner can transfer ownership",
      );
    if (!session)
      throw operation(
        "AUTHENTICATION_REQUIRED",
        401,
        "Sign in again before transferring ownership",
      );
    if (!target)
      throw operation(
        "VALIDATION_FAILED",
        400,
        "The new owner must be an active verified tenant user",
      );
    if (!ownerRole)
      throw operation("INVALID_STATE_TRANSITION", 409, "Account Owner role is not configured");
    const existingOwner = await this.db
      .prepare(
        "SELECT status FROM account_owners WHERE tenant_id=? AND user_id=? AND status='ACTIVE'",
      )
      .bind(actor.tenantId, target.id)
      .first();
    if (existingOwner)
      throw operation("DUPLICATE", 409, "The selected user is already an active owner");
    const stamp = now();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO account_owners (tenant_id,user_id,status,granted_by,granted_at,reason)
           VALUES (?,?,'ACTIVE',?,?,?)
           ON CONFLICT(tenant_id,user_id) DO UPDATE SET status='ACTIVE',granted_by=excluded.granted_by,
             granted_at=excluded.granted_at,reason=excluded.reason,ended_at=NULL`,
        )
        .bind(actor.tenantId, target.id, actor.id, stamp, input.reason.trim()),
      this.db
        .prepare(
          "INSERT INTO user_roles (tenant_id,user_id,role_id) VALUES (?,?,?) ON CONFLICT DO NOTHING",
        )
        .bind(actor.tenantId, target.id, ownerRole.id),
      this.db
        .prepare(
          `INSERT INTO user_branches (tenant_id,user_id,branch_id)
           SELECT tenant_id,?,id FROM branches WHERE tenant_id=? AND lifecycle_state<>'CLOSED'
           ON CONFLICT DO NOTHING`,
        )
        .bind(target.id, actor.tenantId),
      this.db
        .prepare(
          `UPDATE account_owners SET status='TRANSFERRED',ended_at=?,reason=?
           WHERE tenant_id=? AND user_id=? AND status='ACTIVE'`,
        )
        .bind(stamp, input.reason.trim(), actor.tenantId, actor.id),
      this.db
        .prepare("DELETE FROM user_roles WHERE tenant_id=? AND user_id=? AND role_id=?")
        .bind(actor.tenantId, actor.id, ownerRole.id),
      this.db
        .prepare(
          `UPDATE auth_sessions SET revoked_at=? WHERE tenant_id=? AND user_id IN (?,?)
           AND revoked_at IS NULL`,
        )
        .bind(stamp, actor.tenantId, actor.id, target.id),
      audit(this.db, actor, "ACCOUNT_OWNERSHIP_TRANSFERRED", "TENANT", actor.tenantId, {
        previousOwnerId: actor.id,
        newOwnerId: target.id,
        reason: input.reason.trim(),
      }),
    ]);
    return { previousOwnerId: actor.id, newOwnerId: target.id, transferredAt: stamp };
  }

  /**
   * Signs a staff member in with their email or employee code and PIN. On an enrolled till the
   * session is bound to that device and its branch. On any other phone or computer (no device
   * credential, or one that no longer resolves) the session has no device and opens at the
   * employee's primary branch; the staff device policy then withholds selling, invoicing,
   * payments and cash unless the signed-in person is the account owner. A till that is known
   * but locked, revoked or retired still refuses sign-in: that is an administrator's decision.
   */
  async loginEmployee(
    rawDeviceCredential: string | undefined,
    identifier: string,
    pin: string,
    networkHash?: string,
    options: { beforeAnyDeviceAttempt?: () => Promise<void> } = {},
  ) {
    const resolved = rawDeviceCredential
      ? await this.resolveDeviceCredential(rawDeviceCredential)
      : undefined;
    if (resolved && resolved.lifecycleState !== "ACTIVE") {
      throw operation("DEVICE_REVOKED", 401, "Employee sign-in is unavailable on this device");
    }
    const normalizedIdentifier = identifier.trim().toLowerCase();
    let scope: SignInScope;
    let employee: Record<string, unknown> | null;
    let refusal: "AMBIGUOUS" | "NO_BRANCH" | null = null;
    if (resolved) {
      scope = {
        tenantId: resolved.tenantId,
        deviceId: resolved.deviceId,
        branchId: resolved.branchId,
        pinLength: resolved.pinLength,
        inactivityLockMinutes: resolved.inactivityLockMinutes,
        maximumFailures: resolved.maximumFailures,
        lockoutMinutes: resolved.lockoutMinutes,
      };
      employee = await this.db
        .prepare(
          `SELECT u.id,u.name,u.active,u.employment_status,u.effective_from,u.effective_until,
                c.algorithm,c.algorithm_version,c.iterations,c.salt_base64,c.hash_base64,c.failed_attempts,c.locked_until,
                c.must_change,c.version
         FROM users u JOIN user_branches ub
           ON ub.tenant_id=u.tenant_id AND ub.user_id=u.id AND ub.branch_id=?
         LEFT JOIN employee_pin_credentials c ON c.tenant_id=u.tenant_id AND c.user_id=u.id
         WHERE u.tenant_id=? AND (u.normalized_email=? OR LOWER(u.employee_code)=?) LIMIT 1`,
        )
        .bind(resolved.branchId, resolved.tenantId, normalizedIdentifier, normalizedIdentifier)
        .first<Record<string, unknown>>();
    } else {
      await options.beforeAnyDeviceAttempt?.();
      const found = await this.anyDeviceSignIn(normalizedIdentifier, pin);
      if (found.kind === "NONE") {
        await derivePin(pin, zeroSalt());
        await this.recordAttempt(
          { tenantId: null, deviceId: null },
          undefined,
          "FAILURE",
          "INVALID_CREDENTIAL",
          networkHash,
        );
        throw operation("AUTHENTICATION_REQUIRED", 401, "Employee identifier or PIN is incorrect");
      }
      refusal = found.refusal;
      scope = found.scope;
      employee = found.employee;
    }
    const stamp = now();
    const validEmployee =
      employee &&
      employee["active"] === 1 &&
      employee["employment_status"] === "ACTIVE" &&
      (!employee["effective_from"] ||
        Date.parse(String(employee["effective_from"])) <= Date.now()) &&
      (!employee["effective_until"] ||
        Date.parse(String(employee["effective_until"])) > Date.now());
    if (!validEmployee || !employee?.["hash_base64"]) {
      await derivePin(pin, zeroSalt());
      await this.recordAttempt(scope, undefined, "FAILURE", "INVALID_CREDENTIAL", networkHash);
      throw operation("AUTHENTICATION_REQUIRED", 401, "Employee identifier or PIN is incorrect");
    }
    const userId = String(employee["id"]);
    if (employee["locked_until"] && Date.parse(String(employee["locked_until"])) > Date.now()) {
      await this.recordAttempt(scope, userId, "LOCKED", "TEMPORARY_LOCKOUT", networkHash);
      throw operation("AUTHENTICATION_REQUIRED", 429, "Employee sign-in is temporarily locked");
    }
    const correct = await verifyPin(pin, {
      algorithm: String(employee["algorithm"]),
      algorithm_version: Number(employee["algorithm_version"]),
      iterations: Number(employee["iterations"]),
      salt_base64: String(employee["salt_base64"]),
      hash_base64: String(employee["hash_base64"]),
    });
    if (!correct) {
      const failures = Number(employee["failed_attempts"] ?? 0) + 1;
      const lockedUntil =
        failures >= scope.maximumFailures
          ? new Date(Date.now() + scope.lockoutMinutes * 60_000).toISOString()
          : null;
      await this.db
        .prepare(
          `UPDATE employee_pin_credentials SET failed_attempts=?,locked_until=?
           WHERE tenant_id=? AND user_id=?`,
        )
        .bind(failures, lockedUntil, scope.tenantId, userId)
        .run();
      if (lockedUntil) await this.credentialsChanged(scope.tenantId);
      await this.recordAttempt(
        scope,
        userId,
        lockedUntil ? "LOCKED" : "FAILURE",
        "INVALID_CREDENTIAL",
        networkHash,
      );
      throw operation(
        "AUTHENTICATION_REQUIRED",
        lockedUntil ? 429 : 401,
        "Employee identifier or PIN is incorrect",
      );
    }
    if (refusal) {
      await this.recordAttempt(
        scope,
        userId,
        "FAILURE",
        refusal === "AMBIGUOUS" ? "AMBIGUOUS_IDENTIFIER" : "NO_SIGN_IN_BRANCH",
        networkHash,
      );
      throw operation(
        "CONFLICT",
        409,
        refusal === "AMBIGUOUS"
          ? "This email or code and PIN match more than one business. Sign in on your business's till."
          : "You work at more than one branch and none is set as your main one. Sign in on your branch's till, or ask a manager to set your main branch.",
      );
    }
    const sessionSecret = randomToken();
    const tokenHash = await sha256(sessionSecret);
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + POS_SESSION_HOURS * 3_600_000).toISOString();
    const inactivityExpiresAt = new Date(
      Date.now() + scope.inactivityLockMinutes * 60_000,
    ).toISOString();
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE employee_pin_credentials SET failed_attempts=0,locked_until=NULL
           WHERE tenant_id=? AND user_id=?`,
        )
        .bind(scope.tenantId, userId),
      this.db
        .prepare(
          `INSERT INTO pos_sessions
            (tenant_id,id,user_id,device_id,branch_id,token_hash,auth_level,issued_at,expires_at,
             last_seen_at,inactivity_expires_at,revoked_at,revoke_reason,credential_version,metadata_json)
           VALUES (?,?,?,?,?,?,'POS_PIN',?,?,?,?,NULL,NULL,?,'{}')`,
        )
        .bind(
          scope.tenantId,
          sessionId,
          userId,
          scope.deviceId,
          scope.branchId,
          tokenHash,
          stamp,
          expiresAt,
          stamp,
          inactivityExpiresAt,
          Number(employee["version"]),
        ),
      this.attemptStatement(scope, userId, "SUCCESS", "AUTHENTICATED", networkHash),
    ]);
    return {
      token: sessionSecret,
      expiresAt,
      mustChangePin: Boolean(employee["must_change"]),
      /** The PIN length this business uses, so a new PIN can be checked before it is sent. */
      pinLength: scope.pinLength,
      /** True when signed in on a phone or computer that is not an enrolled till. */
      anyDevice: scope.deviceId === null,
      employee: {
        id: userId,
        name: String(employee["name"]),
        branchId: scope.branchId,
        tenantId: scope.tenantId,
      },
    };
  }

  /**
   * A supervisor approving something on another person's till with their own code and PIN:
   * the same PIN check, lockout and attempt log as signing in, but no session is started.
   * Returns the approver as an actor of the till's branch, or throws as sign-in does.
   */
  async verifyApprover(
    till: Pick<ServerActor, "tenantId" | "branchId" | "deviceId">,
    identifier: string,
    pin: string,
    networkHash?: string,
  ): Promise<ServerActor> {
    const policy = await this.policy(till.tenantId);
    const scope = { tenantId: till.tenantId, deviceId: till.deviceId ?? null };
    const normalizedIdentifier = identifier.trim().toLowerCase();
    const employee = await this.db
      .prepare(
        `SELECT u.id,u.name,u.active,u.employment_status,u.effective_from,u.effective_until,
                c.algorithm,c.algorithm_version,c.iterations,c.salt_base64,c.hash_base64,
                c.failed_attempts,c.locked_until,c.must_change,b.name AS branch_name
         FROM users u JOIN user_branches ub
           ON ub.tenant_id=u.tenant_id AND ub.user_id=u.id AND ub.branch_id=?
         JOIN branches b ON b.tenant_id=u.tenant_id AND b.id=ub.branch_id
         LEFT JOIN employee_pin_credentials c ON c.tenant_id=u.tenant_id AND c.user_id=u.id
         WHERE u.tenant_id=? AND (u.normalized_email=? OR LOWER(u.employee_code)=?) LIMIT 1`,
      )
      .bind(till.branchId, till.tenantId, normalizedIdentifier, normalizedIdentifier)
      .first<Record<string, unknown>>();
    const valid =
      employee &&
      employee["active"] === 1 &&
      employee["employment_status"] === "ACTIVE" &&
      !employee["must_change"] &&
      (!employee["effective_from"] ||
        Date.parse(String(employee["effective_from"])) <= Date.now()) &&
      (!employee["effective_until"] ||
        Date.parse(String(employee["effective_until"])) > Date.now());
    if (!valid || !employee?.["hash_base64"]) {
      await derivePin(pin, zeroSalt());
      await this.recordAttempt(scope, undefined, "FAILURE", "APPROVER_INVALID", networkHash);
      throw operation("AUTHENTICATION_REQUIRED", 401, "Approver code or PIN is incorrect");
    }
    const userId = String(employee["id"]);
    if (employee["locked_until"] && Date.parse(String(employee["locked_until"])) > Date.now()) {
      await this.recordAttempt(scope, userId, "LOCKED", "TEMPORARY_LOCKOUT", networkHash);
      throw operation("AUTHENTICATION_REQUIRED", 429, "This approver's PIN is temporarily locked");
    }
    const correct = await verifyPin(pin, {
      algorithm: String(employee["algorithm"]),
      algorithm_version: Number(employee["algorithm_version"]),
      iterations: Number(employee["iterations"]),
      salt_base64: String(employee["salt_base64"]),
      hash_base64: String(employee["hash_base64"]),
    });
    if (!correct) {
      const failures = Number(employee["failed_attempts"] ?? 0) + 1;
      const lockedUntil =
        failures >= policy.maximumFailures
          ? new Date(Date.now() + policy.lockoutMinutes * 60_000).toISOString()
          : null;
      await this.db
        .prepare(
          `UPDATE employee_pin_credentials SET failed_attempts=?,locked_until=?
           WHERE tenant_id=? AND user_id=?`,
        )
        .bind(failures, lockedUntil, till.tenantId, userId)
        .run();
      if (lockedUntil) await this.credentialsChanged(till.tenantId);
      await this.recordAttempt(
        scope,
        userId,
        lockedUntil ? "LOCKED" : "FAILURE",
        "APPROVER_INVALID",
        networkHash,
      );
      throw operation(
        "AUTHENTICATION_REQUIRED",
        lockedUntil ? 429 : 401,
        "Approver code or PIN is incorrect",
      );
    }
    const [roles, granted] = await Promise.all([
      this.db
        .prepare(
          `SELECT r.id,r.name FROM user_roles ur JOIN roles r
             ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id
           WHERE ur.tenant_id=? AND ur.user_id=? AND r.active=1
           ORDER BY CASE WHEN ${personalRoleSql} THEN 1 ELSE 0 END,r.name`,
        )
        .bind(till.tenantId, userId)
        .all<{ id: string; name: string }>(),
      this.db
        .prepare(
          `SELECT DISTINCT rp.permission_code FROM user_roles ur JOIN role_permissions rp
             ON rp.tenant_id=ur.tenant_id AND rp.role_id=ur.role_id
           JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id AND r.active=1
           WHERE ur.tenant_id=? AND ur.user_id=?`,
        )
        .bind(till.tenantId, userId)
        .all<{ permission_code: string }>(),
    ]);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE employee_pin_credentials SET failed_attempts=0,locked_until=NULL
           WHERE tenant_id=? AND user_id=?`,
        )
        .bind(till.tenantId, userId),
      this.attemptStatement(scope, userId, "SUCCESS", "APPROVER_VERIFIED", networkHash),
    ]);
    const branchName = String(employee["branch_name"]);
    return {
      id: userId,
      name: String(employee["name"]),
      tenantId: till.tenantId,
      ...(till.deviceId ? { deviceId: till.deviceId } : {}),
      roleIds: (roles.results ?? []).map((role) => role.id),
      permissions: (granted.results ?? []).map((row) => row.permission_code),
      assignedBranchIds: [till.branchId],
      assignedBranches: [{ id: till.branchId, name: branchName, isPrimary: true }],
      primaryBranchId: till.branchId,
      branchScope: { type: "BRANCH", branchId: till.branchId },
      branchId: till.branchId,
      branch: branchName,
      role: roles.results?.[0]?.name ?? "Employee",
      authLevel: "POS_PIN",
    };
  }

  async authenticatePosSession(token: string): Promise<ServerActor> {
    const tokenHash = await sha256(token);
    const session = await this.db
      .prepare(
        `SELECT s.tenant_id,s.id,s.user_id,s.device_id,s.branch_id,s.expires_at,
                s.inactivity_expires_at,s.revoked_at,s.credential_version,u.name,
                u.active,u.employment_status,u.effective_from,u.effective_until,d.lifecycle_state,c.must_change,c.version AS current_credential_version,
                b.name AS branch_name
         FROM pos_sessions s
         JOIN users u ON u.tenant_id=s.tenant_id AND u.id=s.user_id
         LEFT JOIN hardware_devices d ON d.tenant_id=s.tenant_id AND d.id=s.device_id
         JOIN employee_pin_credentials c ON c.tenant_id=s.tenant_id AND c.user_id=s.user_id
         JOIN branches b ON b.tenant_id=s.tenant_id AND b.id=s.branch_id
         JOIN user_branches ub ON ub.tenant_id=s.tenant_id AND ub.user_id=s.user_id AND ub.branch_id=s.branch_id
         WHERE s.token_hash=? LIMIT 1`,
      )
      .bind(tokenHash)
      .first<Record<string, unknown>>();
    if (
      !session ||
      session["revoked_at"] ||
      session["active"] !== 1 ||
      session["employment_status"] !== "ACTIVE" ||
      (session["effective_from"] && Date.parse(String(session["effective_from"])) > Date.now()) ||
      (session["effective_until"] && Date.parse(String(session["effective_until"])) <= Date.now())
    ) {
      throw operation("SESSION_REVOKED", 401, "POS session is invalid or revoked");
    }
    // A session started on a till stays bound to it; one started on any other device has none.
    const sessionDeviceId = session["device_id"] == null ? undefined : String(session["device_id"]);
    if (sessionDeviceId && session["lifecycle_state"] !== "ACTIVE")
      throw operation("DEVICE_REVOKED", 401, "POS device is not active");
    if (Number(session["credential_version"]) !== Number(session["current_credential_version"])) {
      throw operation("SESSION_REVOKED", 401, "POS session was invalidated by a credential change");
    }
    if (
      Date.parse(String(session["expires_at"])) <= Date.now() ||
      Date.parse(String(session["inactivity_expires_at"])) <= Date.now()
    ) {
      throw operation("SESSION_REVOKED", 401, "POS session expired");
    }
    const [roles, granted] = await Promise.all([
      this.db
        .prepare(
          `SELECT r.id,r.name FROM user_roles ur JOIN roles r
             ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id
           WHERE ur.tenant_id=? AND ur.user_id=? AND r.active=1
           ORDER BY CASE WHEN ${personalRoleSql} THEN 1 ELSE 0 END,r.name`,
        )
        .bind(String(session["tenant_id"]), String(session["user_id"]))
        .all<{ id: string; name: string }>(),
      this.db
        .prepare(
          `SELECT DISTINCT rp.permission_code FROM user_roles ur JOIN role_permissions rp
             ON rp.tenant_id=ur.tenant_id AND rp.role_id=ur.role_id
           JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id AND r.active=1
           WHERE ur.tenant_id=? AND ur.user_id=?`,
        )
        .bind(String(session["tenant_id"]), String(session["user_id"]))
        .all<{ permission_code: string }>(),
    ]);
    const stamp = now();
    const policy = await this.policy(String(session["tenant_id"]));
    // A till sends several requests at once and each stamps this row. On its own the update waits
    // its turn; inside a serializable transaction all but one would fail the request.
    await runStandalone(
      this.db
        .prepare(
          "UPDATE pos_sessions SET last_seen_at=?,inactivity_expires_at=? WHERE tenant_id=? AND id=?",
        )
        .bind(
          stamp,
          new Date(Date.now() + policy.inactivityLockMinutes * 60_000).toISOString(),
          String(session["tenant_id"]),
          String(session["id"]),
        ),
    );
    return {
      id: String(session["user_id"]),
      name: String(session["name"]),
      tenantId: String(session["tenant_id"]),
      sessionId: String(session["id"]),
      ...(sessionDeviceId ? { deviceId: sessionDeviceId } : {}),
      roleIds: (roles.results ?? []).map((role) => role.id),
      permissions: (granted.results ?? []).map((row) => row.permission_code),
      assignedBranchIds: [String(session["branch_id"])],
      assignedBranches: [
        { id: String(session["branch_id"]), name: String(session["branch_name"]), isPrimary: true },
      ],
      primaryBranchId: String(session["branch_id"]),
      branchScope: { type: "BRANCH", branchId: String(session["branch_id"]) },
      branchId: String(session["branch_id"]),
      branch: String(session["branch_name"]),
      role: roles.results?.[0]?.name ?? "Employee",
      authLevel: "POS_PIN",
      credentialChangeRequired: Boolean(session["must_change"]),
    };
  }

  /** Staff change their own PIN: a temporary one they must replace, or any time they choose. */
  async changeOwnPin(
    token: string,
    deviceCredential: string | undefined,
    input: { currentPin: string; pin: string; pinConfirmation: string },
  ) {
    const actor = await this.authenticatePosSession(token);
    // A session started on a till must finish the PIN change on that till. A session started
    // on any other device has no till to return to, so the tenant's PIN policy applies.
    let pinLength: 4 | 6;
    if (actor.deviceId) {
      const device = deviceCredential
        ? await this.resolveDeviceCredential(deviceCredential)
        : undefined;
      if (
        !device ||
        device.lifecycleState !== "ACTIVE" ||
        device.tenantId !== actor.tenantId ||
        device.deviceId !== actor.deviceId
      )
        throw operation("PERMISSION_DENIED", 403, "The authorized POS device is required");
      pinLength = device.pinLength;
    } else {
      pinLength = (await this.policy(actor.tenantId)).pinLength;
    }
    validatePin(input.pin, input.pinConfirmation, pinLength);
    const current = await this.db
      .prepare(
        "SELECT version,algorithm,algorithm_version,iterations,salt_base64,hash_base64 FROM employee_pin_credentials WHERE tenant_id=? AND user_id=?",
      )
      .bind(actor.tenantId, actor.id)
      .first<{
        version: number;
        algorithm: string;
        algorithm_version: number;
        iterations: number;
        salt_base64: string;
        hash_base64: string;
      }>();
    if (!current || !(await verifyPin(input.currentPin, current)))
      throw operation("PERMISSION_DENIED", 403, "Current PIN could not be verified");
    if (input.currentPin === input.pin)
      throw operation("VALIDATION_FAILED", 400, "New PIN must differ from the current PIN");
    const credential = await derivePin(input.pin);
    const stamp = now();
    try {
      // The existing history primary key serializes this change against an
      // administrator reset using the same prior credential version.
      await this.db.batch([
        this.db
          .prepare(
            "INSERT INTO employee_pin_history(tenant_id,user_id,version,algorithm,iterations,salt_base64,hash_base64,replaced_at) VALUES(?,?,?,?,?,?,?,?)",
          )
          .bind(
            actor.tenantId,
            actor.id,
            current.version,
            current.algorithm,
            current.iterations,
            current.salt_base64,
            current.hash_base64,
            stamp,
          ),
        this.db
          .prepare(
            "UPDATE employee_pin_credentials SET algorithm_version=?,iterations=?,salt_base64=?,hash_base64=?,pin_length=?,temporary=0,must_change=0,failed_attempts=0,locked_until=NULL,changed_at=?,changed_by=?,version=version+1 WHERE tenant_id=? AND user_id=? AND version=?",
          )
          .bind(
            credential.algorithmVersion,
            credential.iterations,
            credential.salt,
            credential.hash,
            input.pin.length,
            stamp,
            actor.id,
            actor.tenantId,
            actor.id,
            current.version,
          ),
        this.db
          .prepare(
            "UPDATE pos_sessions SET revoked_at=?,revoke_reason='EMPLOYEE_PIN_CHANGED' WHERE tenant_id=? AND user_id=? AND revoked_at IS NULL",
          )
          .bind(stamp, actor.tenantId, actor.id),
        audit(this.db, actor, "EMPLOYEE_PIN_CHANGED", "USER", actor.id, { temporary: false }),
      ]);
      await this.credentialsChanged(actor.tenantId);
    } catch (error) {
      if (
        (error as { code?: string })?.code === "23505" ||
        (error instanceof Error && /UNIQUE constraint failed/.test(error.message))
      )
        throw operation("CONFLICT", 409, "Credential changed concurrently; sign in again");
      throw error;
    }
  }

  async logoutPosSession(token: string) {
    const tokenHash = await sha256(token);
    await this.db
      .prepare(
        `UPDATE pos_sessions SET revoked_at=?,revoke_reason='EMPLOYEE_LOGOUT'
         WHERE token_hash=? AND revoked_at IS NULL`,
      )
      .bind(now(), tokenHash)
      .run();
  }

  /** The prefix new employee codes start with: the owner's choice, or the trading name. */
  async employeeCodePrefix(tenantId: string) {
    const tenant = await this.db
      .prepare("SELECT trading_name,payload_json FROM tenants WHERE id=?")
      .bind(tenantId)
      .first<{ trading_name: string; payload_json: string | null }>();
    let chosen: unknown;
    try {
      chosen = (JSON.parse(tenant?.payload_json || "{}") as { employeeCodePrefix?: unknown })
        .employeeCodePrefix;
    } catch {
      chosen = undefined;
    }
    if (typeof chosen === "string" && EMPLOYEE_CODE_PREFIX.test(chosen)) return chosen;
    return defaultEmployeeCodePrefix(tenant?.trading_name ?? "");
  }

  /**
   * The next free code, such as ROOFTOP-004. Every code that is a number, or letters and a
   * number (002, MONA-003), shares one running number, so changing the prefix never
   * reuses one.
   */
  async nextEmployeeCode(tenantId: string) {
    const prefix = await this.employeeCodePrefix(tenantId);
    const rows = await this.db
      .prepare("SELECT employee_code FROM users WHERE tenant_id=? AND employee_code IS NOT NULL")
      .bind(tenantId)
      .all<{ employee_code: string }>();
    const pattern = /^(?:[A-Z0-9]+-)?(\d+)$/;
    const highest = (rows.results ?? []).reduce((max, row) => {
      const match = pattern.exec(row.employee_code.toUpperCase());
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
    return { prefix, code: `${prefix}-${String(highest + 1).padStart(3, "0")}` };
  }

  async setEmployeeCodePrefix(actor: ServerActor, prefix: string) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.usersManage);
    const value = prefix.trim().toUpperCase();
    if (!EMPLOYEE_CODE_PREFIX.test(value))
      throw operation(
        "VALIDATION_FAILED",
        400,
        "Use 2 to 10 letters or numbers for the code prefix, like MONA",
      );
    const tenant = await this.db
      .prepare("SELECT payload_json FROM tenants WHERE id=?")
      .bind(actor.tenantId)
      .first<{ payload_json: string | null }>();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(tenant?.payload_json || "{}") as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const stamp = now();
    await this.db.batch([
      this.db
        .prepare("UPDATE tenants SET payload_json=?,updated_at=? WHERE id=?")
        .bind(JSON.stringify({ ...payload, employeeCodePrefix: value }), stamp, actor.tenantId),
      audit(this.db, actor, "EMPLOYEE_CODE_PREFIX_CHANGED", "TENANT", actor.tenantId, {
        prefix: value,
      }),
    ]);
    return this.nextEmployeeCode(actor.tenantId);
  }

  /**
   * Ends someone's employment (resigned, dismissed, contract ended). Their records stay for
   * history, but they can no longer sign in: open POS sessions and pending invitations end.
   * `reinstate` undoes it.
   */
  async setEmploymentEnded(
    actor: ServerActor,
    userId: string,
    input: { ended: boolean; reason: string; note?: string },
  ) {
    requireFullAuthentication(actor);
    requirePermission(actor, permissions.usersManage);
    requirePermission(actor, permissions.employeeCredentialsManage);
    if (userId === actor.id)
      throw operation("PERMISSION_DENIED", 403, "You can't end your own employment");
    const current = await this.db
      .prepare(
        `SELECT u.id,u.employment_status,pb.branch_id AS primary_branch_id,
                CASE WHEN EXISTS (SELECT 1 FROM account_owners o WHERE o.tenant_id=u.tenant_id
                  AND o.user_id=u.id AND o.status='ACTIVE') THEN 1 ELSE 0 END AS owner
         FROM users u LEFT JOIN user_primary_branches pb
           ON pb.tenant_id=u.tenant_id AND pb.user_id=u.id
         WHERE u.tenant_id=? AND u.id=?`,
      )
      .bind(actor.tenantId, userId)
      .first<{
        id: string;
        employment_status: string;
        primary_branch_id: string | null;
        owner: number;
      }>();
    if (!current) throw operation("VALIDATION_FAILED", 404, "Employee was not found");
    if (Number(current.owner) === 1)
      throw operation("PERMISSION_DENIED", 403, "The account owner's employment can't be ended");
    if (actor.branchScope.type !== "ALL") {
      const assigned = await this.db
        .prepare("SELECT branch_id FROM user_branches WHERE tenant_id=? AND user_id=?")
        .bind(actor.tenantId, userId)
        .all<{ branch_id: string }>();
      const branchIds = [
        ...(assigned.results ?? []).map((row) => row.branch_id),
        ...(current.primary_branch_id ? [current.primary_branch_id] : []),
      ];
      if (!branchIds.length || branchIds.some((id) => !actor.assignedBranchIds.includes(id)))
        throw operation("PERMISSION_DENIED", 403, "Employee branch is outside your authority");
    }
    const held = await this.db
      .prepare(
        `SELECT rp.permission_code FROM user_roles ur JOIN role_permissions rp
           ON rp.tenant_id=ur.tenant_id AND rp.role_id=ur.role_id
         WHERE ur.tenant_id=? AND ur.user_id=?`,
      )
      .bind(actor.tenantId, userId)
      .all<{ permission_code: string }>();
    if ((held.results ?? []).some((row) => !actor.permissions.includes(row.permission_code)))
      throw operation("PERMISSION_DENIED", 403, "This employee has access beyond yours");
    const alreadyEnded = current.employment_status === "TERMINATED";
    if (input.ended === alreadyEnded)
      throw operation(
        "CONFLICT",
        409,
        input.ended ? "This employee has already left" : "This employee is already active",
      );
    const stamp = now();
    const details = { reason: input.reason, ...(input.note ? { note: input.note } : {}) };
    const statements: D1PreparedStatement[] = input.ended
      ? [
          this.db
            .prepare(
              `UPDATE users SET employment_status='TERMINATED',active=0,effective_until=?,updated_at=?
               WHERE tenant_id=? AND id=?`,
            )
            .bind(stamp, stamp, actor.tenantId, userId),
          this.db
            .prepare(
              `UPDATE pos_sessions SET revoked_at=?,revoke_reason='EMPLOYMENT_ENDED'
               WHERE tenant_id=? AND user_id=? AND revoked_at IS NULL`,
            )
            .bind(stamp, actor.tenantId, userId),
          this.db
            .prepare(
              "UPDATE employee_account_invitations SET status='REVOKED' WHERE tenant_id=? AND user_id=? AND status IN ('PREPARING','PENDING','ACCEPTING','FAILED')",
            )
            .bind(actor.tenantId, userId),
          audit(this.db, actor, "EMPLOYEE_EMPLOYMENT_ENDED", "USER", userId, details),
        ]
      : [
          this.db
            .prepare(
              `UPDATE users SET employment_status='ACTIVE',active=1,effective_until=NULL,updated_at=?
               WHERE tenant_id=? AND id=?`,
            )
            .bind(stamp, actor.tenantId, userId),
          audit(this.db, actor, "EMPLOYEE_REINSTATED", "USER", userId, details),
        ];
    await this.db.batch(statements);
    return { id: userId, employmentStatus: input.ended ? "TERMINATED" : "ACTIVE" };
  }

  async listEmployees(actor: ServerActor) {
    requirePermission(actor, permissions.usersView);
    const branchPredicate =
      actor.branchScope.type === "ALL"
        ? ""
        : "AND EXISTS (SELECT 1 FROM user_branches scoped WHERE scoped.tenant_id=u.tenant_id AND scoped.user_id=u.id AND scoped.branch_id=?)";
    const values =
      actor.branchScope.type === "ALL" ? [actor.tenantId] : [actor.tenantId, actor.branchId];
    const rows = await this.db
      .prepare(
        `SELECT u.id,u.name,u.email,u.employee_code,u.phone,u.job_title,u.employment_status,u.active,
                pb.branch_id AS primary_branch_id,c.locked_until,c.must_change,
                (SELECT MIN(ur.role_id) FROM user_roles ur
                  JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id
                  WHERE ur.tenant_id=u.tenant_id AND ur.user_id=u.id AND NOT (${personalRoleSql})
                ) AS role_id,
                CASE WHEN EXISTS (SELECT 1 FROM user_roles ur
                  JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id AND r.active=1
                  WHERE ur.tenant_id=u.tenant_id AND ur.user_id=u.id AND ${personalRoleSql}
                ) THEN 1 ELSE 0 END AS has_extra_permissions,
                CASE WHEN EXISTS (SELECT 1 FROM account_owners o WHERE o.tenant_id=u.tenant_id
                  AND o.user_id=u.id AND o.status='ACTIVE') THEN 1 ELSE 0 END AS account_owner,
                CASE WHEN c.user_id IS NULL THEN 0 ELSE 1 END AS credential_configured
         FROM users u LEFT JOIN user_primary_branches pb
           ON pb.tenant_id=u.tenant_id AND pb.user_id=u.id
         LEFT JOIN employee_pin_credentials c ON c.tenant_id=u.tenant_id AND c.user_id=u.id
         WHERE u.tenant_id=? ${branchPredicate} ORDER BY u.name LIMIT 500`,
      )
      .bind(...values)
      .all<Record<string, unknown>>();
    return rows.results ?? [];
  }

  /**
   * Finds the one current employee an identifier names when there is no till to say which
   * business and branch. Only employees who can sign in (active, employed, with a PIN) count,
   * so a former employee elsewhere does not block anyone. An identifier that names employees
   * at two businesses is refused rather than guessed. The branch is the employee's main
   * branch, or their only branch.
   */
  private async anyDeviceSignIn(
    normalizedIdentifier: string,
    pin: string,
  ): Promise<AnyDeviceSignIn> {
    const stamp = now();
    // Email and employee code are only unique within one business, so several may match.
    const candidates = await this.db
      .prepare(
        `SELECT u.tenant_id,u.id,u.name,u.active,u.employment_status,u.effective_from,u.effective_until,
                c.algorithm,c.algorithm_version,c.iterations,c.salt_base64,c.hash_base64,c.failed_attempts,c.locked_until,
                c.must_change,c.version
         FROM users u
         JOIN employee_pin_credentials c ON c.tenant_id=u.tenant_id AND c.user_id=u.id
         WHERE (u.normalized_email=? OR LOWER(u.employee_code)=?)
           AND u.active=1 AND u.employment_status='ACTIVE'
           AND (u.effective_from IS NULL OR u.effective_from<=?)
           AND (u.effective_until IS NULL OR u.effective_until>?)
         ORDER BY u.tenant_id,u.id
         LIMIT ${ANY_DEVICE_CANDIDATE_LIMIT + 1}`,
      )
      .bind(normalizedIdentifier, normalizedIdentifier, stamp, stamp)
      .all<Record<string, unknown>>();
    const rows = candidates.results ?? [];
    // Never authenticate from a truncated set: an unseen tenant could have the same PIN.
    if (rows.length === 0 || rows.length > ANY_DEVICE_CANDIDATE_LIMIT) return { kind: "NONE" };
    let employee = rows[0]!;
    let refusal: "AMBIGUOUS" | "NO_BRANCH" | null = null;
    if (rows.length > 1) {
      // The PIN tells them apart. A wrong PIN counts against the first account that is not
      // locked, so every match is locked in turn and the lockout can't be dodged.
      const unlocked = rows.filter(
        (row) => !row["locked_until"] || Date.parse(String(row["locked_until"])) <= Date.now(),
      );
      const matching: Record<string, unknown>[] = [];
      // A locked match must not redirect that employee into a different business.
      // loginEmployee enforces the lock before issuing any session.
      for (const row of rows) {
        if (!row["hash_base64"]) continue;
        const correct = await verifyPin(pin, {
          algorithm: String(row["algorithm"]),
          algorithm_version: Number(row["algorithm_version"]),
          iterations: Number(row["iterations"]),
          salt_base64: String(row["salt_base64"]),
          hash_base64: String(row["hash_base64"]),
        });
        if (correct) matching.push(row);
      }
      employee = matching[0] ?? unlocked[0] ?? rows[0]!;
      if (matching.length > 1) refusal = "AMBIGUOUS";
    }
    const tenantId = String(employee["tenant_id"]);
    const userId = String(employee["id"]);
    const branches = await this.db
      .prepare(
        `SELECT ub.branch_id,CASE WHEN pb.branch_id=ub.branch_id THEN 1 ELSE 0 END AS is_primary
         FROM user_branches ub
         JOIN branches b ON b.tenant_id=ub.tenant_id AND b.id=ub.branch_id AND b.active=1
         LEFT JOIN user_primary_branches pb ON pb.tenant_id=ub.tenant_id AND pb.user_id=ub.user_id
         WHERE ub.tenant_id=? AND ub.user_id=?`,
      )
      .bind(tenantId, userId)
      .all<{ branch_id: string; is_primary: number }>();
    const assigned = branches.results ?? [];
    const branchId =
      assigned.find((branch) => Number(branch.is_primary) === 1)?.branch_id ??
      (assigned.length === 1 ? assigned[0]!.branch_id : undefined);
    if (!branchId) refusal ??= "NO_BRANCH";
    const policy = await this.policy(tenantId);
    return {
      kind: "FOUND",
      employee,
      refusal,
      scope: {
        tenantId,
        deviceId: null,
        // Unused when there is a refusal: sign-in stops once the PIN is checked.
        branchId: branchId ?? "",
        pinLength: policy.pinLength,
        inactivityLockMinutes: policy.inactivityLockMinutes,
        maximumFailures: policy.maximumFailures,
        lockoutMinutes: policy.lockoutMinutes,
      },
    };
  }

  private async resolveDeviceCredential(rawCredential: string): Promise<DeviceContext | undefined> {
    const separator = rawCredential.indexOf(".");
    if (separator < 1) return undefined;
    const deviceId = rawCredential.slice(0, separator);
    const secret = rawCredential.slice(separator + 1);
    if (!secret || secret.length > 256) return undefined;
    const tokenHash = await sha256(secret);
    const row = await this.db
      .prepare(
        `SELECT d.tenant_id,d.id,d.branch_id,d.name,d.lifecycle_state,b.name AS branch_name,
                t.trading_name,p.allow_employee_tiles,p.pin_length,p.inactivity_lock_minutes,
                p.maximum_failures,p.lockout_minutes
         FROM device_credentials c JOIN hardware_devices d
           ON d.tenant_id=c.tenant_id AND d.id=c.device_id AND d.credential_version=c.version
         JOIN branches b ON b.tenant_id=d.tenant_id AND b.id=d.branch_id
         JOIN tenants t ON t.id=d.tenant_id
         JOIN pos_security_policies p ON p.tenant_id=d.tenant_id
         WHERE d.id=? AND c.token_hash=? AND c.revoked_at IS NULL AND c.expires_at>? LIMIT 1`,
      )
      .bind(deviceId, tokenHash, now())
      .first<Record<string, unknown>>();
    if (!row) return undefined;
    await this.db
      .prepare("UPDATE device_credentials SET last_used_at=? WHERE token_hash=?")
      .bind(now(), tokenHash)
      .run();
    return {
      tenantId: String(row["tenant_id"]),
      deviceId: String(row["id"]),
      branchId: String(row["branch_id"]),
      branchName: String(row["branch_name"]),
      tenantName: String(row["trading_name"]),
      deviceName: String(row["name"]),
      lifecycleState: String(row["lifecycle_state"]),
      allowEmployeeTiles: Boolean(row["allow_employee_tiles"]),
      pinLength: Number(row["pin_length"]) === 4 ? 4 : 6,
      inactivityLockMinutes: Number(row["inactivity_lock_minutes"]),
      maximumFailures: Number(row["maximum_failures"]),
      lockoutMinutes: Number(row["lockout_minutes"]),
    };
  }

  private async policy(tenantId: string) {
    const row = await this.db
      .prepare(
        `SELECT pin_length,inactivity_lock_minutes,maximum_failures,lockout_minutes
         FROM pos_security_policies WHERE tenant_id=?`,
      )
      .bind(tenantId)
      .first<{
        pin_length: number;
        inactivity_lock_minutes: number;
        maximum_failures: number;
        lockout_minutes: number;
      }>();
    return {
      pinLength: row?.pin_length === 4 ? (4 as const) : (6 as const),
      inactivityLockMinutes: row?.inactivity_lock_minutes ?? 15,
      maximumFailures: row?.maximum_failures ?? 5,
      lockoutMinutes: row?.lockout_minutes ?? 15,
    };
  }

  private attemptStatement(
    device: AttemptScope,
    userId: string | undefined,
    result: "SUCCESS" | "FAILURE" | "THROTTLED" | "LOCKED" | "REVOKED",
    reasonCode: string,
    networkHash?: string,
  ) {
    return this.db
      .prepare(
        `INSERT INTO authentication_attempts
          (id,tenant_id,device_id,user_id,network_hash,credential_type,result,reason_code,occurred_at,metadata_json)
         VALUES (?,?,?,?,?,'EMPLOYEE_PIN',?,?,?,'{}')`,
      )
      .bind(
        crypto.randomUUID(),
        device.tenantId ?? null,
        device.deviceId ?? null,
        userId ?? null,
        networkHash ?? null,
        result,
        reasonCode,
        now(),
      );
  }

  private async recordAttempt(
    device: AttemptScope,
    userId: string | undefined,
    result: "SUCCESS" | "FAILURE" | "THROTTLED" | "LOCKED" | "REVOKED",
    reasonCode: string,
    networkHash?: string,
  ) {
    await this.attemptStatement(device, userId, result, reasonCode, networkHash).run();
  }
}

export function requireFullAuthentication(actor: ServerActor) {
  if (actor.authLevel !== "FULL") {
    throw operation("PERMISSION_DENIED", 403, "Full account authentication is required");
  }
}

export function deviceCredentialCookie(value: string, secure: boolean) {
  return `seramet_device=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${DEVICE_CREDENTIAL_DAYS * 86_400}${secure ? "; Secure" : ""}`;
}

export function posSessionCookie(value: string, secure: boolean) {
  return `seramet_pos_session=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${POS_SESSION_HOURS * 3_600}${secure ? "; Secure" : ""}`;
}

export function clearPosSessionCookie(secure: boolean) {
  return `seramet_pos_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function readCookie(request: Request, name: string) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return undefined;
}

function validateEmployeeInput(input: EmployeeCreateInput) {
  validateEmployeeDetails(input);
  if (!/^\d{4}-\d{2}-\d{2}/.test(input.effectiveFrom))
    throw operation("VALIDATION_FAILED", 400, "Effective date is invalid");
}

function validateEmployeeDetails(
  input: Pick<EmployeeCreateInput, "fullName" | "employeeCode" | "jobTitle" | "email">,
) {
  if (input.fullName.trim().length < 2 || input.fullName.length > 120)
    throw operation("VALIDATION_FAILED", 400, "Employee name is invalid");
  // An empty code on a new employee is filled in from the business's prefix.
  if (
    input.employeeCode.trim() &&
    !/^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/.test(input.employeeCode.trim())
  )
    throw operation("VALIDATION_FAILED", 400, "Employee code is invalid");
  if (input.jobTitle.trim().length < 2 || input.jobTitle.length > 100)
    throw operation("VALIDATION_FAILED", 400, "Job title is invalid");
  if (input.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()))
    throw operation("VALIDATION_FAILED", 400, "Employee email is invalid");
}

function validatePin(pin: string, confirmation: string, requiredLength: 4 | 6) {
  if (pin !== confirmation)
    throw operation("VALIDATION_FAILED", 400, "PIN confirmation does not match");
  if (!new RegExp(`^\\d{${requiredLength}}$`).test(pin))
    throw operation("VALIDATION_FAILED", 400, `PIN must contain exactly ${requiredLength} digits`);
  const ascending = "01234567890123456789".includes(pin);
  const descending = "98765432109876543210".includes(pin);
  const repeated = new Set(pin).size === 1;
  if (ascending || descending || repeated)
    throw operation("VALIDATION_FAILED", 400, "Choose a less predictable PIN");
}

async function pbkdf2(password: Uint8Array, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: Uint8Array.from(salt).buffer, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** Version 2: chained passes of at most 100,000 rounds, the most a Worker allows per call. */
async function chainedPbkdf2(pin: string, salt: Uint8Array, passes: number) {
  let output = new TextEncoder().encode(pin);
  for (let pass = 0; pass < passes; pass += 1)
    output = await pbkdf2(output, salt, PIN_ROUNDS_PER_PASS);
  return output;
}

export async function derivePin(pin: string, providedSalt?: Uint8Array) {
  const salt = Uint8Array.from(providedSalt ?? crypto.getRandomValues(new Uint8Array(16)));
  return {
    algorithmVersion: PIN_ALGORITHM_VERSION,
    iterations: PIN_ROUNDS_PER_PASS * PIN_PASSES,
    salt: base64(salt),
    hash: base64(await chainedPbkdf2(pin, salt, PIN_PASSES)),
  };
}

export async function verifyPin(
  pin: string,
  credential: {
    algorithm: string;
    algorithm_version?: number;
    iterations: number;
    salt_base64: string;
    hash_base64: string;
  },
) {
  if (credential.algorithm !== "PBKDF2-SHA256" || credential.iterations < 310_000) return false;
  const salt = fromBase64(credential.salt_base64);
  const version = Number(credential.algorithm_version ?? 1);
  let bits: Uint8Array;
  if (version === PIN_ALGORITHM_VERSION) {
    if (credential.iterations % PIN_ROUNDS_PER_PASS !== 0) return false;
    bits = await chainedPbkdf2(pin, salt, credential.iterations / PIN_ROUNDS_PER_PASS);
  } else if (version === 1) {
    // Single-call PBKDF2 from before version 2. Workers refuses it above 100,000 rounds,
    // so such a credential can't be checked there; production never stored one.
    bits = await pbkdf2(new TextEncoder().encode(pin), salt, credential.iterations);
  } else return false;
  return constantTimeEqual(bits, fromBase64(credential.hash_base64));
}

/** Most businesses that can share one email or employee code on a sign-in from any device. */
const ANY_DEVICE_CANDIDATE_LIMIT = 5;

function zeroSalt() {
  return new Uint8Array(16);
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array) {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1)
    difference |= (left[index % left.length] ?? 0) ^ (right[index % right.length] ?? 0);
  return difference === 0;
}

function randomToken() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64(bytes: Uint8Array) {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}

function fromBase64(value: string) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function base64Url(bytes: Uint8Array) {
  return base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function normalizeEmail(value?: string) {
  return value?.trim().toLowerCase() || null;
}

const EMPLOYEE_CODE_PREFIX = /^[A-Z0-9]{2,10}$/;

export function defaultEmployeeCodePrefix(tradingName: string) {
  const word = (tradingName.trim().split(/\s+/)[0] ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return word.length >= 2 ? word.slice(0, 10) : "EMP";
}

function normalizeCode(value: string) {
  return value.trim().toUpperCase();
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function requirePermission(actor: ServerActor, permission: string) {
  if (!actor.permissions.includes(permission))
    throw operation("PERMISSION_DENIED", 403, `${permission} permission is required`);
}

function operation(
  code: ConstructorParameters<typeof ServerOperationError>[0],
  status: number,
  message: string,
) {
  return new ServerOperationError(code, status, message);
}

function audit(
  db: D1Database,
  actor: ServerActor,
  action: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown>,
) {
  return db
    .prepare(
      `INSERT INTO audit_events
      (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,
       correlation_id,session_id,metadata_json,created_at)
     VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?,?)`,
    )
    .bind(
      actor.tenantId,
      crypto.randomUUID(),
      actor.branchId,
      actor.id,
      actor.deviceId ?? null,
      action,
      entityType,
      entityId,
      crypto.randomUUID(),
      actor.sessionId ?? null,
      JSON.stringify(metadata),
      now(),
    );
}

function now() {
  return new Date().toISOString();
}
