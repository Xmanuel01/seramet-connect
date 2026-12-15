/** Neutral identifiers used only when explicit local-development fixtures need a scope. */
export const LOCAL_PILOT_TENANT_ID = "tenant-local-development";
export const LOCAL_PILOT_BRAND_ID = "brand-local-development";
export const LOCAL_PILOT_USER_ID = "user-local-development";

/**
 * Scope used only when local-development code has none. Production builds get "", so a
 * missing tenant or user never quietly becomes the development fixture.
 */
export const DEVELOPMENT_TENANT_FALLBACK = import.meta.env.DEV ? LOCAL_PILOT_TENANT_ID : "";
export const DEVELOPMENT_USER_FALLBACK = import.meta.env.DEV ? LOCAL_PILOT_USER_ID : "";
