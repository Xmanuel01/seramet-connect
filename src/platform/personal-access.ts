/**
 * Extra permissions for one person. They are kept as a role of their own that only that person
 * holds, beside their job role, because every place that works out access already adds up all of
 * a person's roles: the API, PIN sign-in, approvals, report emails and offline tills. The role is
 * never offered or listed as one; it is edited from the employee's record.
 */
const ID_PREFIX = "role-personal-";
/** Role codes made from a typed name hold no colon, so none can take this shape. */
const CODE_PREFIX = "PERSONAL:";

/** SQL for a query with roles as `r`: true for a personal role. */
export const personalRoleSql = `r.code LIKE '${CODE_PREFIX}%'`;
export const personalRoleName = "Extra permissions";

export const personalRoleId = (userId: string) => `${ID_PREFIX}${userId}`;
export const personalRoleCode = (userId: string) => `${CODE_PREFIX}${userId}`;
export const isPersonalRoleId = (roleId: string) => roleId.startsWith(ID_PREFIX);
export const isPersonalRole = (role: { code: string }) => role.code.startsWith(CODE_PREFIX);
