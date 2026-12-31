import { useRef, useState } from "react";
import { Btn } from "@/components/app/ui";
import type { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { cashControls, type ClosingMode, type ClosingPolicy } from "@/payments/daily-closing";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import { readOverpaymentPolicy } from "@/payments/overpayments";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

const extraChoices = [
  ["cash", "Give it back in cash"],
  ["invoice", "Use it on another bill"],
  ["credit", "Keep it for the customer"],
  ["tip", "Save it as a tip"],
  ["refund", "Send it back by M-Pesa, card or bank"],
] as const;

/** How this branch closes its day, handles till cash and who gets the closing report. */
export function ClosingSettings({
  engine,
  policy,
  currency,
  unavailable,
  onNotice,
}: {
  engine: ReturnType<typeof useTransactionEngine>;
  policy: ClosingPolicy;
  currency: string;
  unavailable: boolean;
  onNotice: (notice: string) => void;
}) {
  const { activeTenantId, branchId } = useAppContext();
  const { mutate } = engine;
  const repository = getConfigurationRepository();
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<ClosingMode>(policy.mode);
  const [threshold, setThreshold] = useState(
    String(majorFromMinor(policy.materialVarianceMinor, currency)),
  );
  const [recipients, setRecipients] = useState<string[]>(policy.recipientUserIds);
  // Branch cash handling. Blank amount: not set (no float check; every pay-out approved).
  const savedCash = cashControls(policy);
  const savedExtra = readOverpaymentPolicy(policy.overpayments);
  const minorText = (minor: number | undefined) =>
    minor === undefined ? "" : String(majorFromMinor(minor, currency));
  const [standardFloat, setStandardFloat] = useState(minorText(savedCash.standardFloatMinor));
  const [extra, setExtra] = useState(savedExtra);
  const [extraLimit, setExtraLimit] = useState(minorText(savedExtra.approvalLimitMinor));
  const [approvalLimit, setApprovalLimit] = useState(minorText(savedCash.payoutApprovalLimitMinor));
  const [blindCount, setBlindCount] = useState(savedCash.blindCount);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settingsVersion = useRef("");
  const lock = useRef(false);
  function beginSettingsEdit() {
    if (!settingsDirty) {
      settingsVersion.current = policy.updatedAt;
      setMode(policy.mode);
      setThreshold(String(majorFromMinor(policy.materialVarianceMinor, currency)));
      setRecipients([...policy.recipientUserIds]);
      setStandardFloat(minorText(savedCash.standardFloatMinor));
      setApprovalLimit(minorText(savedCash.payoutApprovalLimitMinor));
      setBlindCount(savedCash.blindCount);
      setExtra(savedExtra);
      setExtraLimit(minorText(savedExtra.approvalLimitMinor));
    }
    setSettingsDirty(true);
  }
  const eligible = repository.snapshot().users.filter((user) => {
    if (user.tenantId !== activeTenantId || !user.active || !user.email) return false;
    const session = repository.getUserSession(activeTenantId, user.id);
    return (
      session.assignedBranchIds.includes(branchId) &&
      session.permissions.includes(permissions.reconciliationView)
    );
  });
  return (
    <details className="rounded-xl border border-border bg-card p-4 shadow-card">
      <summary className="cursor-pointer text-sm font-semibold">Branch closing settings</summary>
      <div className="mt-3 grid max-w-xl gap-3">
        <label className="grid gap-1 text-sm">
          Closing mode
          <select
            value={settingsDirty ? mode : policy.mode}
            onChange={(e) => {
              beginSettingsEdit();
              setMode(e.target.value as ClosingMode);
            }}
            className="rounded-md border p-2"
          >
            <option value="SUPERVISOR_DAILY_CLOSE">One person closes the day</option>
            <option value="MULTI_CASHIER_SHIFTS">Multiple cashier shifts</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Material variance threshold ({currency})
          <input
            type="number"
            min="0"
            step="any"
            value={
              settingsDirty
                ? threshold
                : String(majorFromMinor(policy.materialVarianceMinor, currency))
            }
            onChange={(e) => {
              beginSettingsEdit();
              setThreshold(e.target.value);
            }}
            className="rounded-md border p-2"
          />
        </label>
        <fieldset className="grid gap-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-semibold">Cash at the tills</legend>
          <label className="grid gap-1 text-sm">
            Standard float ({currency})
            <input
              type="number"
              min="0"
              step="any"
              value={settingsDirty ? standardFloat : minorText(savedCash.standardFloatMinor)}
              onChange={(e) => {
                beginSettingsEdit();
                setStandardFloat(e.target.value);
              }}
              className="rounded-md border p-2"
              placeholder="Not set"
            />
            <span className="text-xs text-muted-foreground">
              The cash every drawer starts with. A different count needs a reason.
            </span>
          </label>
          <label className="grid gap-1 text-sm">
            Pay-outs a cashier may make without approval, up to ({currency})
            <input
              type="number"
              min="0"
              step="any"
              value={settingsDirty ? approvalLimit : minorText(savedCash.payoutApprovalLimitMinor)}
              onChange={(e) => {
                beginSettingsEdit();
                setApprovalLimit(e.target.value);
              }}
              className="rounded-md border p-2"
              placeholder="Not set: every pay-out is approved"
            />
            <span className="text-xs text-muted-foreground">
              Paid out and petty cash above this need a role with Approve till pay-outs (set in
              Roles). Safe drops never do.
            </span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={settingsDirty ? blindCount : savedCash.blindCount}
              onChange={(e) => {
                beginSettingsEdit();
                setBlindCount(e.target.checked);
              }}
            />
            Blind count: cashiers count without seeing the expected cash
          </label>
        </fieldset>
        <fieldset className="grid gap-3 rounded-md border p-3">
          <legend className="px-1 text-sm font-semibold">When a customer pays too much</legend>
          {extraChoices.map(([key, label]) => (
            <label key={key} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={(settingsDirty ? extra : savedExtra)[key]}
                onChange={(e) => {
                  beginSettingsEdit();
                  setExtra((current) => ({ ...current, [key]: e.target.checked }));
                }}
              />
              {label}
            </label>
          ))}
          <label className="grid gap-1 text-sm">
            Cash, tips and refunds without approval, up to ({currency})
            <input
              type="number"
              min="0"
              step="any"
              value={settingsDirty ? extraLimit : minorText(savedExtra.approvalLimitMinor)}
              onChange={(e) => {
                beginSettingsEdit();
                setExtraLimit(e.target.value);
              }}
              className="rounded-md border p-2"
              placeholder="Not set: each one is approved"
            />
            <span className="text-xs text-muted-foreground">
              Above this, cash and tips need Approve till pay-outs, and refunds need Approve refunds
              (set in Roles).
            </span>
          </label>
        </fieldset>
        <fieldset>
          <legend className="text-sm">Management report recipients</legend>
          {eligible.map((user) => (
            <label key={user.id} className="mt-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={(settingsDirty ? recipients : policy.recipientUserIds).includes(user.id)}
                onChange={(e) => {
                  beginSettingsEdit();
                  setRecipients((ids) =>
                    e.target.checked ? [...ids, user.id] : ids.filter((id) => id !== user.id),
                  );
                }}
              />
              {user.name}
            </label>
          ))}
        </fieldset>
        <Btn
          disabled={unavailable || busy || !settingsDirty}
          onClick={async () => {
            if (lock.current) return;
            if (!settingsDirty) return;
            if (policy.updatedAt !== settingsVersion.current) {
              onNotice("Closing settings changed on another till. Reload before saving.");
              return;
            }
            lock.current = true;
            setBusy(true);
            try {
              await mutate("configureDailyClosing", {
                branchId,
                mode,
                materialVarianceMinor: parseMajorAmount(threshold, currency),
                recipientUserIds: recipients,
                cashControls: {
                  standardFloatMinor: standardFloat.trim()
                    ? parseMajorAmount(standardFloat.trim(), currency)
                    : null,
                  payoutApprovalLimitMinor: approvalLimit.trim()
                    ? parseMajorAmount(approvalLimit.trim(), currency)
                    : null,
                  blindCount,
                },
                overpayments: {
                  cash: extra.cash,
                  invoice: extra.invoice,
                  credit: extra.credit,
                  tip: extra.tip,
                  refund: extra.refund,
                  approvalLimitMinor: extraLimit.trim()
                    ? parseMajorAmount(extraLimit.trim(), currency)
                    : null,
                },
              });
              onNotice("Closing settings saved.");
              setSettingsDirty(false);
            } catch (e) {
              onNotice(e instanceof Error ? e.message : "Settings were not saved");
              await engine.syncFromBackend().catch(() => undefined);
            } finally {
              lock.current = false;
              setBusy(false);
            }
          }}
        >
          Save closing settings
        </Btn>
        <Btn onClick={() => setSettingsDirty(false)} disabled={busy || !settingsDirty}>
          Reload settings
        </Btn>
      </div>
    </details>
  );
}
