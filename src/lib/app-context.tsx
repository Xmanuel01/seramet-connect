import { resolvePosTimeZone } from "@/lib/pos-workflow";
import { StartupScreen } from "@/components/auth/StartupScreen";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { DEVELOPMENT_TENANT_FALLBACK, DEVELOPMENT_USER_FALLBACK } from "@/platform/pilot-defaults";
import { isPersonalRoleId } from "@/platform/personal-access";
import { permissions } from "@/platform/permissions";
import {
  getConfigurationRepository,
  type ConfigurationRepository,
} from "@/platform/repositories/configuration-repository";
import { getSerametAccessToken } from "@/lib/access-token";
import {
  clearHubPinSignIn,
  clearInteractiveSignIn,
  CloudSignInRequiredError,
  deviceStartup,
  hasHubPinSignIn,
  hasInteractiveSignIn,
  installHubPinCloudGuard,
  markHubPinSignIn,
} from "@/lib/auth-client";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { hubClient } from "@/lib/hub-client-instance";
import {
  browserOfflineShellDependencies,
  offlineBootConfiguration,
  offlineStart,
  offlineStartScope,
  rememberForOfflineStart,
  type OfflineBootRecord,
} from "@/lib/pos-offline-shell";
import { OfflineHubStart } from "@/components/auth/OfflineHubStart";
import { posConnectivity } from "@/lib/pos-connectivity";
import { tracePos } from "@/lib/pos-lifecycle-trace";
import {
  buildModuleAccessProfile,
  moduleDecision,
  type ModuleAccessProfile,
  type ModuleAction,
  type ModuleKey,
} from "@/platform/module-access-registry";
import type {
  Branch,
  BranchId,
  BranchScope,
  CurrentUserSession,
  PermissionCode,
  PlatformState,
  RoleDefinition,
  TenantId,
} from "@/platform/types";

export type AppRole = string;
export type AppTheme = "light" | "dark";
export type { BranchScope } from "@/platform/types";

export type CurrentUser = CurrentUserSession & {
  role: AppRole;
  branch: string;
  branchId: BranchId;
  deviceId?: string;
};

const defaultTheme: AppTheme = "light";
const sessionTenantStorageKey = "seramet.session.tenant-id";
const sessionUserStorageKey = "seramet.session.user-id";
const branchScopeStorageKey = "seramet.session.branch-scope.v2";

const applyTheme = (next: AppTheme) => {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", next === "dark");
  document.documentElement.style.colorScheme = next;
};

const store = (key: string, value: string) => {
  if (typeof window !== "undefined") window.localStorage.setItem(key, value);
};

const readSessionValue = (key: string, fallback: string) => {
  if (typeof window === "undefined") return fallback;
  return window.localStorage.getItem(key)?.trim() || fallback;
};

const readBranchScope = (allowedBranchIds: BranchId[], canSeeAllBranches: boolean): BranchScope => {
  const fallback: BranchScope = { type: "BRANCH", branchId: allowedBranchIds[0] ?? "" };
  if (typeof window === "undefined") return fallback;
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(branchScopeStorageKey) ?? "null",
    ) as BranchScope | null;
    if (parsed?.type === "ALL" && canSeeAllBranches) return parsed;
    if (parsed?.type === "BRANCH" && allowedBranchIds.includes(parsed.branchId)) return parsed;
  } catch {
    window.localStorage.removeItem(branchScopeStorageKey);
  }
  return fallback;
};

type AppContextValue = {
  authenticationLevel: "FULL" | "POS_PIN" | "DEVELOPMENT" | undefined;
  sessionId: string | undefined;
  deviceId: string | undefined;
  salesTerminal: boolean;
  activeTenantId: TenantId;
  activeBrandId: string | undefined;
  branchScope: BranchScope;
  branchId: BranchId;
  branch: string;
  branches: string[];
  branchRecords: Branch[];
  switchableBranchRecords: Branch[];
  role: AppRole;
  roles: AppRole[];
  roleRecords: RoleDefinition[];
  permissions: PermissionCode[];
  moduleAccess: ModuleAccessProfile;
  platformState: PlatformState;
  currency: string;
  locale: string;
  timeZone: string;
  theme: AppTheme;
  branchLabel: string;
  isAllBranches: boolean;
  currentUser: CurrentUser;
  canSwitchBranch: boolean;
  canUseAllBranchScope: boolean;
  hasPermission: (permission: PermissionCode) => boolean;
  canAccessModule: (moduleKey: ModuleKey, action?: ModuleAction) => boolean;
  setBranch: (branchIdOrName: string) => void;
  setBranchScope: (scope: BranchScope) => void;
  setTheme: (theme: AppTheme) => void;
  toggleTheme: () => void;
  matchesBranch: (branchIdOrName?: string) => boolean;
  refreshConfiguration: () => Promise<void>;
  refreshAccess: () => Promise<void>;
};

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const repository = useMemo(() => getConfigurationRepository(), []);
  const [bootstrap, setBootstrap] = useState<
    | { status: "LOADING" }
    | { status: "DEVELOPMENT" }
    | { status: "AUTHENTICATED"; actor: AuthoritativeActor }
    | { status: "ERROR"; kind: BootstrapFailureKind; message: string }
    | {
        status: "OFFLINE_LOCKED";
        saved: OfflineBootRecord<AuthoritativeActor, PlatformState>;
      }
  >({ status: "LOADING" });
  const actorRef = useRef<AuthoritativeActor | undefined>(undefined);
  const configurationCheckedAt = useRef(Date.now());
  const lifetime = useRef(crypto.randomUUID());
  /** The shown person and set-up came from the cloud (not from the offline start-up record). */
  const cloudConfirmedRef = useRef(false);
  /**
   * The shown person came from a hub PIN check, not from a cloud sign-in in this tab. Such a tab
   * never takes on the browser's cloud cookie, which may belong to someone else on a shared till.
   */
  const hubPinStartRef = useRef(false);
  const aliveRef = useRef(true);
  const startFromSaved = useCallback(
    (saved: OfflineBootRecord<AuthoritativeActor, PlatformState>, viaHubPin: boolean) => {
      tracePos("OFFLINE_HUB_START", lifetime.current);
      cloudConfirmedRef.current = false;
      hubPinStartRef.current = viaHubPin;
      // The saved set-up may be old: the first cloud check after the internet returns reloads it.
      configurationCheckedAt.current = 0;
      repository.configurePersistence({ persistBrowser: false });
      repository.replaceState(saved.configuration);
      actorRef.current = saved.actor;
      setBootstrap({ status: "AUTHENTICATED", actor: saved.actor });
    },
    [repository],
  );
  // A tab with no cloud sign-in of its own (newly opened, or its hub PIN session ended): an
  // existing server cookie must not silently unlock it, so it goes to the sign-in page.
  // Exception: a hub till without internet offers its saved person a PIN check on the branch hub
  // instead of a sign-in page it cannot load.
  const startWithoutCloudSignIn = useCallback(
    (isActive: () => boolean) => {
      const run = () => {
        void offlineStart<AuthoritativeActor, PlatformState>(
          hubClient(),
          browserOfflineShellDependencies(),
          {
            tenantId: window.localStorage.getItem(sessionTenantStorageKey)?.trim() || null,
            requireCloudUnreachable: true,
          },
        )
          .catch(() => null)
          .then((saved) => {
            if (!isActive()) return;
            if (hasHubPinSignIn()) {
              // A reload during this tab's hub PIN session starts again without a second PIN.
              if (saved && hubClient().token(offlineStartScope(saved.actor))) {
                startFromSaved(saved, true);
                return;
              }
              // That hub session is over. The cloud was not asked while it lasted (see
              // installHubPinCloudGuard), so decide again as a tab with no sign-in at all.
              clearHubPinSignIn();
              run();
              return;
            }
            if (saved) setBootstrap({ status: "OFFLINE_LOCKED", saved });
            else window.location.replace("/pos-login");
          });
      };
      run();
    },
    [startFromSaved],
  );
  /**
   * The hub PIN session of this tab ended (signed out on the hub, idle limit, expired). The tab
   * goes back to the rules for a tab with no sign-in: with internet, a normal cloud sign-in;
   * without, the hub PIN check of the saved person. The cloud cookie is never taken on.
   */
  const endHubPinSession = useCallback(() => {
    if (!hubPinStartRef.current) return;
    hubPinStartRef.current = false;
    tracePos("HUB_PIN_ENDED", lifetime.current);
    clearHubPinSignIn();
    actorRef.current = undefined;
    cloudConfirmedRef.current = false;
    setBootstrap({ status: "LOADING" });
    startWithoutCloudSignIn(() => aliveRef.current);
  }, [startWithoutCloudSignIn]);
  useEffect(() => {
    aliveRef.current = true;
    // Installed before the start-up check below, which may ask the cloud for the hub status.
    const removeGuard = installHubPinCloudGuard();
    return () => {
      aliveRef.current = false;
      removeGuard();
    };
  }, []);
  useEffect(() => {
    const id = lifetime.current;
    tracePos("APP_MOUNT", id);
    const exiting = () => tracePos("PAGE_EXIT", id);
    window.addEventListener("pagehide", exiting);
    return () => {
      tracePos("APP_UNMOUNT", id);
      window.removeEventListener("pagehide", exiting);
    };
  }, []);
  const revalidate = useCallback(
    async (forceConfiguration = false) => {
      // A tab started by a hub PIN check keeps that person when the internet returns and never
      // becomes the cloud cookie's user. Once its hub session is over it needs a cloud sign-in.
      if (hubPinStartRef.current && !hasInteractiveSignIn()) {
        const actor = actorRef.current;
        if (!actor || !hasHubPinSignIn() || !hubClient().token(offlineStartScope(actor)))
          endHubPinSession();
        // Recoverable for the connectivity check: to this tab the cloud stays unavailable.
        throw new CloudSignInRequiredError();
      }
      try {
        const refreshConfiguration =
          forceConfiguration || Date.now() - configurationCheckedAt.current >= 5 * 60_000;
        const result = await bootstrapAuthoritativeSession(
          repository,
          actorRef.current,
          refreshConfiguration,
        );
        if (result.status !== "AUTHENTICATED")
          throw new SerametBootstrapError(
            "SERVICE_UNAVAILABLE",
            "Secure authentication is unavailable",
          );
        actorRef.current = result.actor;
        cloudConfirmedRef.current = true;
        if (refreshConfiguration) configurationCheckedAt.current = Date.now();
        setBootstrap((previous) =>
          previous.status === "AUTHENTICATED" && previous.actor === result.actor
            ? previous
            : result,
        );
      } catch (error) {
        const failure = bootstrapFailure(error);
        if (failure.kind === "AUTHENTICATION") {
          tracePos("AUTH_REJECTED", lifetime.current);
          clearInteractiveSignIn();
          setBootstrap({ status: "ERROR", ...failure });
        }
        // Recoverable failures retain the provider and safe in-memory forms.
        throw error;
      }
    },
    [repository, endHubPinSession],
  );

  useEffect(() => {
    // An existing server cookie must not silently unlock a newly opened POS tab.
    if (!hasInteractiveSignIn()) {
      let waiting = true;
      startWithoutCloudSignIn(() => waiting);
      return () => {
        waiting = false;
      };
    }
    let active = true;
    const startupController = new AbortController();
    void bootstrapAuthoritativeSession(repository)
      .then((result) => {
        if (active) {
          if (result.status === "AUTHENTICATED") {
            actorRef.current = result.actor;
            cloudConfirmedRef.current = true;
            posConnectivity.verified();
          }
          setBootstrap(result);
        }
      })
      .catch(async (error) => {
        if (!active) return;
        const failure = bootstrapFailure(error);
        if (failure.kind !== "AUTHENTICATION") {
          // The cloud could not be reached. A till whose branch sells through its hub starts
          // from its saved start-up record while the hub holds the branch
          // (src/lib/pos-offline-shell.ts); every other till shows the usual message.
          const saved = await offlineStart<AuthoritativeActor, PlatformState>(
            hubClient(),
            browserOfflineShellDependencies(),
            { tenantId: window.localStorage.getItem(sessionTenantStorageKey)?.trim() || null },
          ).catch(() => null);
          if (!active) return;
          if (saved) {
            startFromSaved(saved, false);
            return;
          }
          setBootstrap({ status: "ERROR", ...failure });
          return;
        }
        void deviceStartup(startupController.signal)
          .then((device) => {
            if (!active) return;
            if (device.state === "ACTIVE") {
              window.location.assign("/pos-login");
              return;
            }
            setBootstrap({ status: "ERROR", ...failure });
          })
          .catch(() => {
            if (active) setBootstrap({ status: "ERROR", ...failure });
          });
      });
    return () => {
      active = false;
      startupController.abort();
    };
  }, [repository, startFromSaved, startWithoutCloudSignIn]);

  // Watch the hub session of a tab started by a hub PIN check, so its end is noticed at once.
  useEffect(() => {
    if (bootstrap.status !== "AUTHENTICATED" || !hubPinStartRef.current) return;
    const client = hubClient();
    const scope = offlineStartScope(bootstrap.actor);
    const check = () => {
      if (!hubPinStartRef.current) return;
      if (hasInteractiveSignIn()) {
        // A cloud sign-in in this tab replaced the hub PIN check; the usual checks apply.
        hubPinStartRef.current = false;
        return;
      }
      if (!hasHubPinSignIn() || client.signInRequired(scope) || !client.token(scope))
        endHubPinSession();
    };
    check();
    const unsubscribe = client.subscribe(check);
    return () => {
      unsubscribe();
    };
  }, [bootstrap, endHubPinSession]);

  // On a till whose branch sells through its hub, keep the offline page and start-up record
  // current after each cloud start; on a cloud-only till, remove them. Runs after start-up so it
  // never delays the first screen.
  useEffect(() => {
    if (bootstrap.status !== "AUTHENTICATED" || !cloudConfirmedRef.current) return;
    const actor = bootstrap.actor;
    const timer = window.setTimeout(() => {
      void rememberForOfflineStart(
        hubClient(),
        actor,
        offlineBootConfiguration(repository.snapshot(), actor.branchId),
        browserOfflineShellDependencies(),
      ).catch(() => undefined);
    }, 3_000);
    return () => window.clearTimeout(timer);
  }, [bootstrap, repository]);

  useEffect(() => {
    if (bootstrap.status !== "AUTHENTICATED") return;
    const stop = posConnectivity.start(() => revalidate(), {
      visible: () => document.visibilityState !== "hidden",
      online: () => navigator.onLine,
    });
    const refresh = () => void posConnectivity.requestVerification();
    const offline = () => posConnectivity.failure(undefined, true);
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visible);
    return () => {
      stop();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [bootstrap.status, revalidate]);

  // Without internet the app cannot start again on most tills, so a refresh or an accidental
  // close would lock the cashier out. Ask first; online, leaving is untouched.
  useEffect(() => {
    if (bootstrap.status !== "AUTHENTICATED") return;
    const confirmLeaving = (event: BeforeUnloadEvent) => {
      if (!navigator.onLine) event.preventDefault();
    };
    window.addEventListener("beforeunload", confirmLeaving);
    return () => window.removeEventListener("beforeunload", confirmLeaving);
  }, [bootstrap.status]);

  if (bootstrap.status === "LOADING") {
    return <StartupScreen />;
  }
  if (bootstrap.status === "OFFLINE_LOCKED") {
    const saved = bootstrap.saved;
    return (
      <OfflineHubStart
        name={saved.actor.name}
        signIn={async (pin) => {
          await hubClient().signIn(offlineStartScope(saved.actor), pin);
          // Hub only: the tab keeps this person when the internet returns and never takes on
          // the browser's cloud cookie; a cloud sign-in is needed once the hub session ends.
          markHubPinSignIn();
          startFromSaved(saved, true);
        }}
      />
    );
  }
  if (bootstrap.status === "ERROR") {
    const serviceUnavailable = bootstrap.kind === "SERVICE_UNAVAILABLE";
    return (
      <SessionGate
        title={
          serviceUnavailable ? "Seramet is temporarily unavailable" : "Authentication required"
        }
        detail={bootstrap.message}
        action={serviceUnavailable ? "RETRY" : "AUTH"}
        onRetry={() => {
          setBootstrap({ status: "LOADING" });
          void bootstrapAuthoritativeSession(repository)
            .then((result) => {
              if (result.status === "AUTHENTICATED") {
                actorRef.current = result.actor;
                cloudConfirmedRef.current = true;
                posConnectivity.verified();
              }
              setBootstrap(result);
            })
            .catch((error) => setBootstrap({ status: "ERROR", ...bootstrapFailure(error) }));
        }}
      />
    );
  }
  return (
    <ConfiguredAppProvider
      repository={repository}
      refreshAccess={() => revalidate(true)}
      key={
        bootstrap.status === "AUTHENTICATED"
          ? `${bootstrap.actor.tenantId}:${bootstrap.actor.id}:${bootstrap.actor.deviceId ?? "account"}`
          : "development"
      }
      {...(bootstrap.status === "AUTHENTICATED" ? { actor: bootstrap.actor } : {})}
    >
      {children}
    </ConfiguredAppProvider>
  );
}

function ConfiguredAppProvider({
  children,
  repository,
  actor,
  refreshAccess,
}: {
  children: ReactNode;
  repository: ConfigurationRepository;
  actor?: AuthoritativeActor;
  refreshAccess: () => Promise<void>;
}) {
  const [, setRevision] = useState(0);
  const [theme, setThemeState] = useState<AppTheme>(() => {
    const stored = readSessionValue("seramet.theme", defaultTheme);
    return stored === "dark" ? "dark" : "light";
  });
  const platformState = repository.snapshot();
  const developmentTenantId = platformState.tenants.find((tenant) => tenant.active)?.id;
  const activeTenantId =
    actor?.tenantId ??
    readSessionValue(sessionTenantStorageKey, developmentTenantId ?? DEVELOPMENT_TENANT_FALLBACK);
  const developmentUserId = platformState.users.find(
    (user) => user.tenantId === activeTenantId && user.active,
  )?.id;
  const userId =
    actor?.id ??
    readSessionValue(sessionUserStorageKey, developmentUserId ?? DEVELOPMENT_USER_FALLBACK);
  const activeTenant = platformState.tenants.find((tenant) => tenant.id === activeTenantId);
  const [formattedTenantId, setFormattedTenantId] = useState("");

  const session = actor
    ? authoritativeSession(actor, repository)
    : repository.getUserSession(activeTenantId, userId);
  const branchRecords = repository.listBranches(activeTenantId);
  const assignedBranchIds = useMemo(() => {
    const valid = session.assignedBranchIds.filter((branchId) =>
      branchRecords.some((branch) => branch.id === branchId),
    );
    const primaryBranchId =
      session.primaryBranchId && valid.includes(session.primaryBranchId)
        ? session.primaryBranchId
        : valid[0];
    return primaryBranchId
      ? [primaryBranchId, ...valid.filter((branchId) => branchId !== primaryBranchId)]
      : valid;
  }, [branchRecords, session.assignedBranchIds, session.primaryBranchId]);
  const primaryBranchId = assignedBranchIds[0] ?? "";
  const hasBranchSwitchPermission = session.permissions.includes(permissions.branchSwitch);
  const canUseAllBranchScope =
    hasBranchSwitchPermission && session.permissions.includes(permissions.tenantScopeAllBranches);
  const switchableBranchRecords = useMemo(
    () => branchRecords.filter((branch) => assignedBranchIds.includes(branch.id)),
    [assignedBranchIds, branchRecords],
  );
  const canSwitchBranch =
    hasBranchSwitchPermission && (switchableBranchRecords.length > 1 || canUseAllBranchScope);
  const [branchScope, setBranchScopeState] = useState<BranchScope>(() =>
    readBranchScope(
      canSwitchBranch ? assignedBranchIds : primaryBranchId ? [primaryBranchId] : [],
      canUseAllBranchScope,
    ),
  );

  const displayBranch =
    branchScope.type === "BRANCH"
      ? branchRecords.find((item) => item.id === branchScope.branchId)
      : branchRecords.find((item) => assignedBranchIds.includes(item.id));
  const displayTimeZone = resolvePosTimeZone(
    displayBranch?.timezone,
    activeTenant?.timezone,
    activeTenant?.countryCode,
    activeTenant?.defaultCurrency,
  );
  useLayoutEffect(() => {
    if (!activeTenant || typeof document === "undefined") return;
    document.documentElement.lang = activeTenant.locale;
    document.documentElement.dataset["currency"] = activeTenant.defaultCurrency;
    document.documentElement.dataset["timeZone"] = displayTimeZone;
    setFormattedTenantId(activeTenant.id);
  }, [activeTenant, displayTimeZone]);

  useEffect(() => repository.subscribe(() => setRevision((value) => value + 1)), [repository]);

  useEffect(() => {
    applyTheme(theme);
    store("seramet.theme", theme);
  }, [theme]);

  useEffect(() => {
    if (
      (branchScope.type === "ALL" && !canUseAllBranchScope) ||
      (branchScope.type === "BRANCH" &&
        !canSwitchBranch &&
        branchScope.branchId !== primaryBranchId)
    ) {
      const next: BranchScope = { type: "BRANCH", branchId: primaryBranchId };
      setBranchScopeState(next);
      store(branchScopeStorageKey, JSON.stringify(next));
      return;
    }
    if (
      branchScope.type === "BRANCH" &&
      (!branchScope.branchId || !assignedBranchIds.includes(branchScope.branchId))
    ) {
      const next: BranchScope = { type: "BRANCH", branchId: primaryBranchId };
      setBranchScopeState(next);
      store(branchScopeStorageKey, JSON.stringify(next));
    }
  }, [assignedBranchIds, branchScope, canSwitchBranch, canUseAllBranchScope, primaryBranchId]);

  const value = useMemo<AppContextValue>(() => {
    const selectedBranch =
      branchScope.type === "BRANCH"
        ? branchRecords.find((item) => item.id === branchScope.branchId)
        : undefined;
    const fallbackBranch =
      selectedBranch ?? branchRecords.find((item) => assignedBranchIds.includes(item.id));
    if (!fallbackBranch) throw new Error("No active branch");
    const isAllBranches = branchScope.type === "ALL";
    const roleRecords = repository.listRoles(activeTenantId);
    const role = session.roleNames[0] ?? "Configured user";
    const currentUser: CurrentUser = {
      ...session,
      role,
      branch: fallbackBranch.name,
      branchId: fallbackBranch.id,
      ...(actor?.deviceId ? { deviceId: actor.deviceId } : {}),
    };
    const moduleAccess =
      actor?.moduleAccess ??
      buildModuleAccessProfile({
        permissions: session.permissions,
        organizationalScopes: session.permissions.includes(permissions.tenantScopeAllBranches)
          ? [
              "GROUP",
              "LEGAL_ENTITY",
              "BRAND",
              "REGION",
              "AREA",
              "BRANCH",
              "WAREHOUSE",
              "COMMISSARY",
            ]
          : ["BRANCH"],
        entitlements: [],
        entitlementsEnforced: false,
      });

    const changeBranchScope = (next: BranchScope) => {
      if (next.type === "ALL" && !canUseAllBranchScope) return;
      if (
        next.type === "BRANCH" &&
        (!assignedBranchIds.includes(next.branchId) ||
          (!canSwitchBranch && next.branchId !== primaryBranchId))
      ) {
        return;
      }
      setBranchScopeState(next);
      store(branchScopeStorageKey, JSON.stringify(next));
    };

    return {
      activeTenantId,
      authenticationLevel: actor?.authLevel,
      sessionId: actor?.sessionId,
      deviceId: actor?.deviceId,
      salesTerminal: actor?.authLevel === "DEVELOPMENT" || actor?.salesTerminal === true,
      activeBrandId: platformState.brands.find((brand) => brand.tenantId === activeTenantId)?.id,
      branchScope,
      branchId: fallbackBranch.id,
      branch: isAllBranches ? "All Branches" : fallbackBranch.name,
      branches: branchRecords.map((item) => item.name),
      branchRecords,
      switchableBranchRecords,
      role,
      roles: roleRecords.map((item) => item.name),
      roleRecords,
      permissions: session.permissions,
      moduleAccess,
      platformState,
      currency: activeTenant?.defaultCurrency ?? "XXX",
      locale: activeTenant?.locale ?? "en",
      timeZone: displayTimeZone,
      theme,
      branchLabel: isAllBranches
        ? "All branches"
        : // "Pilot Branch A" stays as it is instead of becoming "Pilot Branch A Branch".
          /\bbranch\b/i.test(fallbackBranch.name)
          ? fallbackBranch.name
          : `${fallbackBranch.name} Branch`,
      isAllBranches,
      currentUser,
      canSwitchBranch,
      canUseAllBranchScope,
      hasPermission: (permission) => session.permissions.includes(permission),
      canAccessModule: (moduleKey, action = "READ") => {
        const decision = moduleDecision(moduleAccess, moduleKey);
        return action === "READ" ? Boolean(decision?.route) : Boolean(decision?.actions[action]);
      },
      setBranch: (branchIdOrName) => {
        if (/^all(?:\s+branches)?$/i.test(branchIdOrName.trim())) {
          changeBranchScope({ type: "ALL" });
          return;
        }
        const target = switchableBranchRecords.find(
          (item) => item.id === branchIdOrName || item.name === branchIdOrName,
        );
        if (target) changeBranchScope({ type: "BRANCH", branchId: target.id });
      },
      setBranchScope: changeBranchScope,
      setTheme: (next) => setThemeState(next),
      toggleTheme: () => setThemeState((current) => (current === "dark" ? "light" : "dark")),
      matchesBranch: (candidate) => {
        if (!candidate || candidate === "All") return true;
        if (isAllBranches) return true;
        return candidate === fallbackBranch.id || candidate === fallbackBranch.name;
      },
      refreshConfiguration: refreshAccess,
      refreshAccess,
    };
  }, [
    activeTenantId,
    activeTenant?.defaultCurrency,
    activeTenant?.locale,
    displayTimeZone,
    actor?.moduleAccess,
    actor?.authLevel,
    actor?.salesTerminal,
    actor?.deviceId,
    actor?.sessionId,
    assignedBranchIds,
    branchRecords,
    branchScope,
    canSwitchBranch,
    canUseAllBranchScope,
    platformState,
    primaryBranchId,
    repository,
    refreshAccess,
    session,
    switchableBranchRecords,
    theme,
  ]);

  if (activeTenant && formattedTenantId !== activeTenant.id) {
    return <StartupScreen />;
  }

  return (
    <AppContext.Provider value={value}>
      {actor && primaryBranchId ? (
        <RealtimeBridge
          tenantId={activeTenantId}
          branchId={branchScope.type === "BRANCH" ? branchScope.branchId : primaryBranchId}
        />
      ) : null}
      {children}
    </AppContext.Provider>
  );
}

function RealtimeBridge({ tenantId, branchId }: { tenantId: string; branchId: string }) {
  useEffect(() => {
    const query = `tenant=${encodeURIComponent(tenantId)}&branchId=${encodeURIComponent(branchId)}`;
    let transportHealthy = false;
    let lastFallbackRefresh = 0;
    let stopped = false;
    // Reconnects (and the SSE fallback) can repeat recent events: dispatch each once.
    const seenEventIds = new Set<string>();
    const requestRefresh = (reason: string) => {
      // A transport reconnect should not trigger repeated competing full transaction
      // refreshes on an otherwise healthy cashier terminal.
      const now = Date.now();
      if (reason !== "focus" && reason !== "online" && now - lastFallbackRefresh < 5_000) {
        return;
      }
      lastFallbackRefresh = now;
      window.dispatchEvent(new CustomEvent("seramet:refresh", { detail: { reason } }));
    };
    const deliver = (detail: Record<string, unknown>) => {
      const eventId = typeof detail["id"] === "string" ? detail["id"] : "";
      if (eventId) {
        if (seenEventIds.has(eventId)) return;
        seenEventIds.add(eventId);
        if (seenEventIds.size > 256) {
          const oldest = seenEventIds.values().next().value;
          if (oldest) seenEventIds.delete(oldest);
        }
      }
      window.dispatchEvent(new CustomEvent("seramet:realtime", { detail }));
    };

    let closeTransport = () => {};

    // Fallback for one release: the 25-second SSE stream the server polls for.
    const startEventSource = () => {
      if (stopped || typeof EventSource === "undefined") return;
      const stream = new EventSource(`/api/seramet/realtime/events?${query}`, {
        withCredentials: true,
      });
      stream.addEventListener("seramet", ((event: MessageEvent<string>) => {
        try {
          deliver(JSON.parse(event.data) as Record<string, unknown>);
        } catch {
          // Ignore malformed transport data; authoritative refresh remains available.
        }
      }) as EventListener);
      stream.onopen = () => {
        transportHealthy = true;
      };
      stream.addEventListener("unavailable", () => {
        transportHealthy = false;
        requestRefresh("stream-unavailable");
      });
      stream.onerror = () => {
        // The server routinely closes long-lived SSE responses for reconnect.
        transportHealthy = false;
      };
      closeTransport = () => stream.close();
    };

    // Server push: one hibernating WebSocket per tab. On reconnect the cursor of the last
    // event seen lets the server replay exactly what was missed.
    let cursor: string | undefined;
    let everOpened = false;
    let retryDelay = 2_000;
    let reconnectTimer: number | undefined;
    // A hidden tab does not hold a socket after it drops: it reconnects (and catches up from
    // its cursor) when shown again, so a deploy only reconnects the screens people look at.
    let reconnectWhenVisible = false;
    const startWebSocket = () => {
      if (stopped) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const resume = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      let socket: WebSocket;
      try {
        socket = new WebSocket(
          `${protocol}//${window.location.host}/api/seramet/realtime/socket?${query}${resume}`,
        );
      } catch {
        startEventSource();
        return;
      }
      let opened = false;
      let lastMessageAt = Date.now();
      // A server that never answers the upgrade (an old proxy, a dev server) must not leave
      // the tab without updates: give up on this attempt after a few seconds.
      const openTimer = window.setTimeout(() => {
        if (!opened) socket.close();
      }, 5_000);
      const heartbeat = window.setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        // A dead connection (sleeping laptop, dropped Wi-Fi) is noticed within a minute.
        if (Date.now() - lastMessageAt > 65_000) {
          socket.close();
          return;
        }
        socket.send("ping");
      }, 30_000);
      socket.onopen = () => {
        opened = true;
        everOpened = true;
        window.clearTimeout(openTimer);
        retryDelay = 2_000;
        transportHealthy = true;
      };
      socket.onmessage = (message: MessageEvent<unknown>) => {
        lastMessageAt = Date.now();
        if (typeof message.data !== "string" || message.data === "pong") return;
        try {
          const data = JSON.parse(message.data) as {
            type?: string;
            cursor?: string;
            event?: Record<string, unknown>;
          };
          if (data.type === "event" && data.event) {
            if (data.cursor && (!cursor || data.cursor > cursor)) cursor = data.cursor;
            deliver(data.event);
          } else if (data.type === "ready") {
            if (data.cursor && (!cursor || data.cursor > cursor)) cursor = data.cursor;
          } else if (data.type === "resync") {
            requestRefresh("realtime-resync");
          }
        } catch {
          // Ignore malformed transport data; authoritative refresh remains available.
        }
      };
      socket.onclose = () => {
        window.clearInterval(heartbeat);
        window.clearTimeout(openTimer);
        transportHealthy = false;
        if (stopped) return;
        // Push never worked in this tab (no hub on this server, a proxy, a dev server): use
        // the SSE stream. Once push has worked, keep retrying it; the 30-second fallback
        // refresh covers the gap, and no tab is left on the costlier stream.
        if (!everOpened) {
          startEventSource();
          return;
        }
        if (document.visibilityState === "hidden") {
          reconnectWhenVisible = true;
          return;
        }
        scheduleReconnect(opened);
      };
      closeTransport = () => {
        window.clearInterval(heartbeat);
        window.clearTimeout(openTimer);
        socket.onclose = null;
        socket.close();
      };
    };

    const scheduleReconnect = (droppedAfterOpen: boolean) => {
      window.clearTimeout(reconnectTimer);
      // A connection that was working dropped: usually a deploy restarting every hub, so
      // every device of every restaurant reconnects at once. Spread them over ~8 seconds;
      // after that, back off exponentially (with jitter) while the server stays unreachable.
      const delay = droppedAfterOpen
        ? 500 + Math.random() * 7_500
        : retryDelay + Math.random() * 1_000;
      if (!droppedAfterOpen) retryDelay = Math.min(retryDelay * 2, 30_000);
      reconnectTimer = window.setTimeout(startWebSocket, delay);
    };

    if (typeof WebSocket !== "undefined") startWebSocket();
    else startEventSource();

    const focus = () => requestRefresh("focus");
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      requestRefresh("visible");
      if (reconnectWhenVisible) {
        reconnectWhenVisible = false;
        scheduleReconnect(false);
      }
    };
    const interval = window.setInterval(() => {
      // Poll only when the realtime transport is unavailable, never alongside
      // an established connection.
      if (!transportHealthy && document.visibilityState === "visible" && navigator.onLine) {
        requestRefresh("fallback-poll");
      }
    }, 30_000);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visible);
    return () => {
      stopped = true;
      window.clearInterval(interval);
      window.clearTimeout(reconnectTimer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visible);
      closeTransport();
    };
  }, [branchId, tenantId]);
  return null;
}

type BootstrapFailureKind = "AUTHENTICATION" | "SERVICE_UNAVAILABLE";

class SerametBootstrapError extends Error {
  constructor(
    readonly kind: BootstrapFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "SerametBootstrapError";
  }
  get httpStatus() {
    return this.kind === "AUTHENTICATION" ? 401 : 503;
  }
}

function bootstrapFailure(error: unknown): { kind: BootstrapFailureKind; message: string } {
  if (error instanceof SerametBootstrapError) {
    return { kind: error.kind, message: error.message };
  }
  return {
    kind: "SERVICE_UNAVAILABLE",
    message: error instanceof Error ? error.message : "Secure session initialization failed",
  };
}

type AuthoritativeActor = {
  authLevel?: "FULL" | "POS_PIN" | "DEVELOPMENT";
  id: string;
  name: string;
  tenantId: string;
  branchId: string;
  branch: string;
  roles: string[];
  permissions: string[];
  assignedBranches: Array<{ id: string; name: string; isPrimary?: boolean }>;
  primaryBranchId?: string;
  sessionId?: string;
  deviceId?: string;
  moduleAccess: ModuleAccessProfile;
  salesTerminal?: boolean;
};

async function bootstrapAuthoritativeSession(
  repository: ConfigurationRepository,
  previousActor?: AuthoritativeActor,
  refreshConfiguration = false,
): Promise<{ status: "DEVELOPMENT" } | { status: "AUTHENTICATED"; actor: AuthoritativeActor }> {
  const token = getSerametAccessToken();
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const selectedTenant =
    typeof window === "undefined"
      ? undefined
      : window.localStorage.getItem(sessionTenantStorageKey)?.trim();
  if (selectedTenant) headers["x-seramet-tenant-id"] = selectedTenant;
  const readSession = () =>
    authenticatedFetch("/api/seramet/auth/session", {
      headers,
      signal: AbortSignal.timeout(12_000),
    });
  const readConfiguration = () =>
    authenticatedFetch("/api/seramet/configuration", {
      headers,
      signal: AbortSignal.timeout(12_000),
    });
  // Opening the app needs readiness, the session and the configuration. They used to be asked
  // for one after another (three round trips before the page could draw); now they are asked
  // for together and still checked in that order. The server authenticates each request.
  // The early configuration read is a plain request: a rejected one must not refresh the
  // session or leave the page, since the session result decides what happens next. It is used
  // only if it succeeded; otherwise the configuration is asked for again once the session holds.
  // The readiness probe is asked for only in development, where it tells the app to run without
  // a database. In production every API request already refuses to run on a wrong schema or a
  // missing database, so asking first cost two database queries and a request on every app open
  // for nothing; it is read only to explain a failure.
  const startup = previousActor
    ? undefined
    : {
        health: import.meta.env.DEV
          ? fetch("/api/seramet/health/operational", {
              cache: "no-store",
              signal: AbortSignal.timeout(12_000),
            })
          : undefined,
        session: readSession(),
        configuration: fetch("/api/seramet/configuration", {
          headers,
          credentials: "same-origin",
          signal: AbortSignal.timeout(12_000),
        }),
      };
  // A failure is reported by the step that awaits it; never as an unhandled rejection.
  if (startup) for (const pending of Object.values(startup)) pending?.catch(() => undefined);
  if (startup?.health) {
    const healthResponse = await startup.health;
    if (!healthResponse.ok) {
      throw new SerametBootstrapError(
        "SERVICE_UNAVAILABLE",
        await readinessFailureMessage(healthResponse.status),
      );
    }
    const health = (await healthResponse.json()) as { database?: string; environment?: string };
    if (health.database !== "authoritative") {
      if (import.meta.env.DEV && health.environment === "development") {
        return { status: "DEVELOPMENT" };
      }
      throw new SerametBootstrapError(
        "SERVICE_UNAVAILABLE",
        "Secure database is unavailable. Access is blocked until the service recovers.",
      );
    }
  }
  const sessionResponse = await (startup?.session ?? readSession());
  if (!sessionResponse.ok) {
    if (sessionResponse.status === 401 || sessionResponse.status === 403) {
      throw new SerametBootstrapError(
        "AUTHENTICATION",
        "A valid, non-revoked Seramet session is required",
      );
    }
    throw new SerametBootstrapError(
      "SERVICE_UNAVAILABLE",
      // A server-side failure is explained by the readiness probe (schema, database, setup).
      sessionResponse.status >= 500
        ? await readinessFailureMessage(sessionResponse.status)
        : `Session service is temporarily unavailable (${sessionResponse.status}).`,
    );
  }
  const session = (await sessionResponse.json()) as { actor?: AuthoritativeActor };
  if (!session.actor) {
    throw new SerametBootstrapError(
      "AUTHENTICATION",
      "Authenticated session did not resolve an actor",
    );
  }
  if (
    previousActor &&
    !refreshConfiguration &&
    previousActor.id === session.actor.id &&
    previousActor.tenantId === session.actor.tenantId &&
    previousActor.deviceId === session.actor.deviceId &&
    JSON.stringify(previousActor) === JSON.stringify(session.actor)
  )
    return { status: "AUTHENTICATED", actor: previousActor };
  const early = await startup?.configuration.catch(() => undefined);
  const configurationResponse = early?.ok ? early : await readConfiguration();
  if (!configurationResponse.ok) {
    if (configurationResponse.status === 401 || configurationResponse.status === 403) {
      throw new SerametBootstrapError(
        "AUTHENTICATION",
        "Your session does not have access to this restaurant configuration",
      );
    }
    throw new SerametBootstrapError(
      "SERVICE_UNAVAILABLE",
      `Restaurant configuration is temporarily unavailable (${configurationResponse.status}).`,
    );
  }
  const configuration = (await configurationResponse.json()) as { configuration?: PlatformState };
  if (!configuration.configuration) {
    throw new SerametBootstrapError(
      "SERVICE_UNAVAILABLE",
      "Restaurant configuration response was incomplete",
    );
  }
  repository.configurePersistence({
    persistBrowser: false,
  });
  repository.replaceState(configuration.configuration);
  return { status: "AUTHENTICATED", actor: session.actor };
}

async function readinessFailureMessage(status: number) {
  try {
    const response = await fetch("/api/seramet/health/operational", { cache: "no-store" });
    const payload = (await response.json()) as {
      issues?: Array<{ code?: string; message?: string }>;
    };
    const issues = (payload.issues ?? [])
      .map((issue) => issue.code?.trim())
      .filter((code): code is string => Boolean(code))
      .slice(0, 3);
    if (issues.length > 0) {
      return `Seramet services are not ready (${issues.join(", ")}). Please retry after the deployment is healthy.`;
    }
  } catch {
    // Keep the public message generic when readiness diagnostics are unavailable.
  }
  return `Seramet services are temporarily unavailable (HTTP ${status}). Please retry shortly.`;
}

function authoritativeSession(
  actor: AuthoritativeActor,
  repository: ConfigurationRepository,
): CurrentUserSession {
  const roleRecords = repository.listRoles(actor.tenantId);
  const primaryBranchId =
    actor.primaryBranchId ?? actor.assignedBranches.find((branch) => branch.isPrimary)?.id;
  return {
    id: actor.id,
    tenantId: actor.tenantId,
    name: actor.name,
    active: true,
    roleIds: actor.roles,
    assignedBranchIds: actor.assignedBranches.map((branch) => branch.id),
    ...(primaryBranchId ? { primaryBranchId } : {}),
    roleNames: actor.roles
      .filter((roleId) => !isPersonalRoleId(roleId))
      .map((roleId) => roleRecords.find((role) => role.id === roleId)?.name ?? "Configured user"),
    permissions: actor.permissions,
  };
}

function SessionGate({
  title,
  detail,
  action = "NONE",
  onRetry,
}: {
  title: string;
  detail: string;
  action?: "NONE" | "AUTH" | "RETRY";
  onRetry?: () => void;
}) {
  return (
    <main className="grid min-h-screen place-items-center bg-background p-6 text-foreground">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-sm">
        <h1 className="text-base font-semibold">{title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{detail}</p>
        {action === "AUTH" && (
          <div className="mt-4 flex gap-2">
            <a
              href="/pos-login"
              className="inline-flex h-10 flex-1 items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground"
            >
              Sign in
            </a>
            <a
              href="/register"
              className="inline-flex h-10 flex-1 items-center justify-center rounded-md border border-border bg-card px-4 text-sm font-semibold"
            >
              Create restaurant
            </a>
          </div>
        )}
        {action === "RETRY" && (
          <button
            type="button"
            className="mt-4 inline-flex h-10 w-full items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground"
            onClick={onRetry}
          >
            Retry connection
          </button>
        )}
      </div>
    </main>
  );
}

export function useAppContext() {
  const context = useContext(AppContext);
  if (!context) throw new Error("useAppContext must be used inside AppProvider");
  return context;
}

export function useBranchRows<T extends { branchId?: string; branch?: string }>(rows: T[]) {
  const { matchesBranch } = useAppContext();
  return useMemo(
    () => rows.filter((row) => matchesBranch(row.branchId ?? row.branch)),
    [matchesBranch, rows],
  );
}

export function useBranchStores<
  T extends { store?: string; warehouse?: string; from?: string; to?: string; branchId?: string },
>(rows: T[]) {
  const { activeTenantId, branchId, isAllBranches } = useAppContext();
  const repository = getConfigurationRepository();
  return useMemo(() => {
    if (isAllBranches) return rows;
    const warehouseNames = new Set(
      repository.listWarehouses(activeTenantId, branchId).map((warehouse) => warehouse.name),
    );
    return rows.filter((row) => {
      if (row.branchId) return row.branchId === branchId;
      return [row.store, row.warehouse, row.from, row.to].some(
        (value) => value !== undefined && warehouseNames.has(value),
      );
    });
  }, [activeTenantId, branchId, isAllBranches, repository, rows]);
}

export function branchMetric(value: number, _branch?: string) {
  return value;
}
