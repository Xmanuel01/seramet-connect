import { useState } from "react";
import { Btn } from "@/components/app/ui";
import { filterFieldClass, filterLabelClass, SideSheet, Toggle } from "@/components/app/page-parts";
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
 * open this page, so a branch needs it, switched on, before staff can make a table QR code.
 */
export function GuestPageSheet({
  branchId,
  open,
  onOpenChange,
  onSaved,
}: {
  branchId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void | Promise<unknown>;
}) {
  return (
    <SideSheet open={open} onOpenChange={onOpenChange} title="Guest page">
      <GuestPage branchId={branchId} onSaved={onSaved} />
    </SideSheet>
  );
}

function GuestPage({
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
  if (setupQuery.status === "error")
    return (
      <div role="alert" className="text-[13px]">
        <p>The guest page could not be loaded: {setupQuery.error}</p>
        <Btn className="mt-3" onClick={() => void setupQuery.refresh()}>
          Retry
        </Btn>
      </div>
    );
  if (!setup) return <p className="text-[13px] text-muted-foreground">Loading…</p>;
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
  // A page can't be saved without an address, so the fields that hold it start open until it has one.
  const [more, setMore] = useState(!setup.profile?.address);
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
          ? "Saved. The page is on."
          : "Saved. Guests can't see it until you switch it on.",
      );
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : "The guest page could not be saved");
    } finally {
      setSaving(false);
    }
  };

  const saved = setup.profile;

  return (
    <div className="grid gap-4">
      <div className="divide-y divide-border">
        {(
          [
            ["Page on", "publiclyEnabled"],
            ["Ordering", "orderingEnabled"],
            ["Bookings", "reservationsEnabled"],
          ] as const
        ).map(([label, key]) => (
          <div key={key} className="flex items-center justify-between gap-3 py-1 text-[14px]">
            <span className="font-semibold">{label}</span>
            <Toggle label={label} on={draft[key]} onChange={(on) => set(key, on)} />
          </div>
        ))}
      </div>
      <Field label="Name" value={draft.publicName} onChange={(value) => set("publicName", value)} />
      <Field label="Phone" value={draft.phone} onChange={(value) => set("phone", value)} />
      <Btn aria-expanded={more} onClick={() => setMore((current) => !current)}>
        Hours, address and more
      </Btn>
      {more && (
        <>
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
          <label className={filterLabelClass}>
            Status
            <select
              value={draft.status}
              onChange={(event) =>
                set("status", event.target.value as PublicProfileSettings["status"])
              }
              className={filterFieldClass}
            >
              {Object.entries(statusLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="grid gap-2">
            <legend className="text-[12px] font-semibold">How guests can order</legend>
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
            <legend className="text-[12px] font-semibold">
              Hours for online orders and bookings
            </legend>
            <div className="grid gap-2">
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
                          className="h-10 rounded-md border border-border bg-card px-2"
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
                          className="h-10 rounded-md border border-border bg-card px-2"
                        />
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>
        </>
      )}
      {notice && (
        <p role="status" className="text-[13px] font-medium">
          {notice}
        </p>
      )}
      <Btn variant="primary" onClick={() => void save()} disabled={saving}>
        {saving ? "Saving" : "Save"}
      </Btn>
      {saved?.publiclyEnabled && (
        <a
          href={`/guest/${saved.restaurantSlug}/menu?branch=${saved.branchSlug}`}
          target="_blank"
          rel="noreferrer"
          className="text-center text-[13px] font-semibold underline underline-offset-2"
        >
          See the page
        </a>
      )}
    </div>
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
    <label className={filterLabelClass}>
      {label}
      <input
        value={value}
        inputMode={inputMode}
        onChange={(event) => onChange(event.target.value)}
        className={filterFieldClass}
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
