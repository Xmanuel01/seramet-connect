import { useState } from "react";
import { Btn, Panel, PanelHead } from "@/components/app/ui";
import { useCrmApi, useCrmQuery } from "@/crm/use-crm";
import type { GuestServiceMode, PublicProfileSettings, PublicProfileSetup } from "@/guest/types";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";

const weekdays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

const serviceModeLabels: Record<GuestServiceMode, string> = {
  QR_TABLE: "Order from the table (QR)",
  PICKUP: "Pick up",
  WEB_ORDER: "Order online",
  DIRECT_DELIVERY: "Delivery by the restaurant",
  KIOSK: "Kiosk",
};

const statusLabels: Record<PublicProfileSettings["status"], string> = {
  OPEN: "Open",
  ORDERING_PAUSED: "Ordering paused",
  RESERVATIONS_ONLY: "Reservations only",
  CLOSED: "Closed",
  COMING_SOON: "Coming soon",
};

type TypedFields = "minimumOrderMinor" | "description" | "phone" | "email";

type Draft = Omit<PublicProfileSettings, TypedFields> & {
  description: string;
  phone: string;
  email: string;
  minimumOrder: string;
};

function draftFrom(setup: PublicProfileSetup): Draft {
  const profile = setup.profile;
  if (profile) {
    return {
      ...profile,
      description: profile.description ?? "",
      phone: profile.phone ?? "",
      email: profile.email ?? "",
      minimumOrder: String(majorFromMinor(profile.minimumOrderMinor, setup.currency)),
    };
  }
  // A new page starts with table QR ordering only and stays private until staff switch it on.
  return {
    ...setup.suggested,
    description: "",
    address: "",
    phone: "",
    email: "",
    status: "OPEN",
    serviceModes: ["QR_TABLE"],
    operatingHours: {},
    orderingEnabled: true,
    reservationsEnabled: false,
    publiclyEnabled: false,
    minimumOrder: "0",
  };
}

/**
 * Sets up the branch's public guest page. Table QR codes, online ordering and reservations all
 * open this page, so a branch needs it, switched on, before staff can issue a table QR.
 */
export function PublicProfileSetupPanel({
  branchId,
  onSaved,
}: {
  branchId: string;
  onSaved: () => void | Promise<unknown>;
}) {
  const setupQuery = useCrmQuery<{ setup: PublicProfileSetup }>(
    `/api/seramet/guest-admin/public-profile?branchId=${encodeURIComponent(branchId)}`,
  );
  const setup = setupQuery.data?.setup;
  if (setupQuery.status === "error") {
    return (
      <Panel className="mb-4">
        <PanelHead title="Guest page" />
        <div role="alert" className="p-4 text-[13px]">
          <p>The guest page settings could not be loaded: {setupQuery.error}</p>
          <Btn className="mt-3" onClick={() => void setupQuery.refresh()}>
            Retry
          </Btn>
        </div>
      </Panel>
    );
  }
  if (!setup) return null;
  return <PublicProfileForm branchId={branchId} initial={setup} onSaved={onSaved} />;
}

function PublicProfileForm({
  branchId,
  initial,
  onSaved,
}: {
  branchId: string;
  initial: PublicProfileSetup;
  onSaved: () => void | Promise<unknown>;
}) {
  const { command } = useCrmApi();
  const [setup, setSetup] = useState(initial);
  const [open, setOpen] = useState(!setup.profile?.publiclyEnabled);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(setup));
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const save = async () => {
    setSaving(true);
    setNotice("");
    try {
      let minimumOrderMinor: number;
      try {
        minimumOrderMinor = parseMajorAmount(draft.minimumOrder || "0", setup.currency);
      } catch {
        throw new Error("Enter the minimum order as an amount, such as 500");
      }
      if (minimumOrderMinor < 0) throw new Error("The minimum order cannot be negative");
      const { minimumOrder: _minimumOrder, ...settings } = draft;
      const response = await command<{ setup: PublicProfileSetup }>(
        "/api/seramet/guest-admin/public-profile",
        { ...settings, branchId, minimumOrderMinor },
        "PUT",
      );
      setSetup(response.setup);
      setDraft(draftFrom(response.setup));
      await onSaved();
      setNotice(
        response.setup.profile?.publiclyEnabled
          ? "Guest page saved and switched on."
          : "Guest page saved. It stays hidden from guests until you switch it on.",
      );
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : "The guest page could not be saved");
    } finally {
      setSaving(false);
    }
  };

  const guestLink = `/guest/${draft.restaurantSlug}/menu?branch=${draft.branchSlug}`;

  return (
    <Panel className="mb-4">
      <PanelHead
        title="Guest page"
        sub={
          setup.profile
            ? setup.profile.publiclyEnabled
              ? `On · ${guestLink}`
              : "Set up, but switched off"
            : `Not set up for ${setup.branchName}`
        }
        right={
          setup.profile?.publiclyEnabled ? (
            <Btn onClick={() => setOpen((current) => !current)}>{open ? "Close" : "Edit"}</Btn>
          ) : undefined
        }
      />
      {open && (
        <div className="grid gap-4 p-4">
          <p className="text-[13px] text-muted-foreground">
            Guests who scan a table QR open this page. With it switched on, anyone with the link can
            see the menu, and can order or book when those are allowed below.
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <Field
              label="Public name"
              value={draft.publicName}
              onChange={(value) => set("publicName", value)}
            />
            <Field
              label="Address"
              value={draft.address}
              onChange={(value) => set("address", value)}
            />
            <Field
              label="Restaurant web name"
              value={draft.restaurantSlug}
              onChange={(value) => set("restaurantSlug", value.toLowerCase())}
            />
            <Field
              label="Branch web name"
              value={draft.branchSlug}
              onChange={(value) => set("branchSlug", value.toLowerCase())}
            />
            <Field label="Phone" value={draft.phone} onChange={(value) => set("phone", value)} />
            <Field label="Email" value={draft.email} onChange={(value) => set("email", value)} />
            <Field
              label="Description"
              value={draft.description}
              onChange={(value) => set("description", value)}
            />
            <Field
              label={`Minimum order (${setup.currency})`}
              value={draft.minimumOrder}
              onChange={(value) => set("minimumOrder", value)}
              inputMode="decimal"
            />
            <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
              Status
              <select
                value={draft.status}
                onChange={(event) =>
                  set("status", event.target.value as PublicProfileSettings["status"])
                }
                className="h-9 rounded-md border border-border bg-card px-3 text-[13px] text-foreground"
              >
                {Object.entries(statusLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <fieldset className="grid gap-2">
            <legend className="text-[12px] font-semibold text-muted-foreground">
              How guests can order
            </legend>
            <div className="flex flex-wrap gap-2">
              {(Object.keys(serviceModeLabels) as GuestServiceMode[]).map((mode) => (
                <Check
                  key={mode}
                  label={serviceModeLabels[mode]}
                  checked={draft.serviceModes.includes(mode)}
                  onChange={(checked) =>
                    set(
                      "serviceModes",
                      checked
                        ? [...draft.serviceModes, mode]
                        : draft.serviceModes.filter((candidate) => candidate !== mode),
                    )
                  }
                />
              ))}
            </div>
          </fieldset>
          <fieldset className="grid gap-2">
            <legend className="text-[12px] font-semibold text-muted-foreground">
              Opening hours for online orders and bookings (table orders are not limited)
            </legend>
            <div className="grid gap-2 md:grid-cols-2">
              {weekdays.map((day) => {
                const hours = draft.operatingHours[day];
                return (
                  <div key={day} className="flex items-center gap-2 text-[13px]">
                    <Check
                      label={day[0]!.toUpperCase() + day.slice(1)}
                      checked={Boolean(hours)}
                      onChange={(checked) => {
                        const next = { ...draft.operatingHours };
                        if (checked) next[day] = ["08:00", "22:00"];
                        else delete next[day];
                        set("operatingHours", next);
                      }}
                    />
                    {hours && (
                      <>
                        <input
                          type="time"
                          aria-label={`${day} opens`}
                          value={hours[0]}
                          onChange={(event) =>
                            set("operatingHours", {
                              ...draft.operatingHours,
                              [day]: [event.target.value, hours[1]],
                            })
                          }
                          className="h-9 rounded-md border border-border bg-card px-2"
                        />
                        <span>to</span>
                        <input
                          type="time"
                          aria-label={`${day} closes`}
                          value={hours[1]}
                          onChange={(event) =>
                            set("operatingHours", {
                              ...draft.operatingHours,
                              [day]: [hours[0], event.target.value],
                            })
                          }
                          className="h-9 rounded-md border border-border bg-card px-2"
                        />
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Check
              label="Allow ordering"
              checked={draft.orderingEnabled}
              onChange={(checked) => set("orderingEnabled", checked)}
            />
            <Check
              label="Allow reservations"
              checked={draft.reservationsEnabled}
              onChange={(checked) => set("reservationsEnabled", checked)}
            />
            <Check
              label="Guest page switched on"
              checked={draft.publiclyEnabled}
              onChange={(checked) => set("publiclyEnabled", checked)}
            />
          </div>
          {notice && (
            <p role="status" className="text-[13px]">
              {notice}
            </p>
          )}
          <div>
            <Btn variant="primary" onClick={() => void save()} disabled={saving}>
              {saving ? "Saving" : "Save guest page"}
            </Btn>
          </div>
        </div>
      )}
      {!open && notice && (
        <p role="status" className="px-4 pb-4 text-[13px]">
          {notice}
        </p>
      )}
    </Panel>
  );
}

function Field({
  label,
  value,
  onChange,
  inputMode,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputMode?: "decimal";
}) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
      {label}
      <input
        value={value}
        inputMode={inputMode}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary"
      />
    </label>
  );
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-9 items-center gap-2 rounded-md border border-border bg-card px-3 text-[12px] font-semibold text-foreground">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}
