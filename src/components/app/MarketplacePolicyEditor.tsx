import { useEffect, useState } from "react";
import { Save, RefreshCw } from "lucide-react";
import {
  marketplacePolicySchema,
  type MarketplacePolicy,
  type AvailabilityDuration,
} from "@/integrations/marketplace/policies";
import { Btn } from "./ui";
import { MarketplaceDuration } from "./MarketplaceDuration";

export function MarketplacePolicyEditor({
  connectionId,
  headers,
  timeZone,
  onSaved,
}: {
  connectionId: string;
  headers: Record<string, string>;
  timeZone: string;
  onSaved: () => Promise<void>;
}) {
  const [policy, setPolicy] = useState<MarketplacePolicy>();
  const [canReject, setCanReject] = useState(false);
  const [revision, setRevision] = useState("");
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setPolicy(undefined);
    void fetch(
      `/api/seramet/integrations/marketplace/policy?connectionId=${encodeURIComponent(connectionId)}`,
      { headers, signal: abort.signal },
    )
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok || result.ok !== true)
          throw new Error(result.message ?? "Cannot load store defaults");
        if (!abort.signal.aborted) {
          setPolicy(marketplacePolicySchema.parse(result.policy));
          setCanReject(result.canReject === true);
          setRevision(result.revision);
          setNotice("");
        }
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setNotice(error instanceof Error ? error.message : "Cannot load store defaults");
      });
    return () => abort.abort();
  }, [connectionId, headers, reload]);
  async function save() {
    if (!policy) return;
    setWorking(true);
    try {
      const response = await fetch("/api/seramet/integrations/marketplace/policy", {
        method: "POST",
        headers,
        body: JSON.stringify({ connectionId, revision, policy, reason }),
      });
      const result = await response.json();
      if (!response.ok || result.ok !== true)
        throw new Error(result.message ?? "Defaults were not saved");
      const saved = marketplacePolicySchema.parse(result.policy);
      setPolicy(saved);
      setRevision(result.revision);
      setReason("");
      setNotice("Store defaults saved. No marketplace update sent.");
      try {
        await onSaved();
      } catch {
        setNotice("Store defaults saved. Reload the page to refresh operational controls.");
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Defaults were not saved");
    } finally {
      setWorking(false);
    }
  }
  return (
    <section className="space-y-3 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">Store defaults</h3>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {policy && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">
              Unmapped items or modifiers
              <select
                className="mt-1 block h-10 w-full rounded-md border border-border bg-card px-2"
                value={policy.unmappedItemPolicy}
                onChange={(event) =>
                  setPolicy({
                    ...policy,
                    unmappedItemPolicy: event.target.value as NonNullable<
                      MarketplacePolicy["unmappedItemPolicy"]
                    >,
                  })
                }
              >
                <option value="MANAGER_REVIEW">Hold for manager review</option>
                {canReject && <option value="AUTO_REJECT">Request rejection</option>}
                {policy.unmappedItemPolicy === "USE_EXTERNAL_DESCRIPTION" && (
                  <option value="USE_EXTERNAL_DESCRIPTION">Use provider descriptions</option>
                )}
              </select>
            </label>
            {policy.uberOrderApi && (
              <label className="text-sm">
                Uber order API
                <select
                  className="mt-1 block h-10 w-full rounded-md border border-border bg-card px-2"
                  value={policy.uberOrderApi}
                  onChange={(event) =>
                    setPolicy({
                      ...policy,
                      uberOrderApi: event.target.value === "EATS_POS" ? "EATS_POS" : "DELIVERY",
                    })
                  }
                >
                  <option value="DELIVERY">Order Fulfillment</option>
                  <option value="EATS_POS">Eats POS</option>
                </select>
              </label>
            )}
            {(
              [
                ["defaultPrepMinutes", "Preparation minutes", 1, 240],
                ["maximumPrepMinutes", "Maximum preparation minutes", 1, 480],
                ["slaWarningMinutes", "SLA warning minutes", 1, 240],
                ["defaultPauseDelayMinutes", "Pause delay minutes", 0, 10080],
              ] as const
            ).map(([key, label, min, max]) => (
              <label key={key} className="text-sm">
                {label}
                <input
                  className="mt-1 block h-10 w-full rounded-md border border-border bg-card px-2"
                  type="number"
                  min={min}
                  max={max}
                  step={1}
                  value={Number.isNaN(policy[key]) ? "" : policy[key]}
                  onChange={(event) =>
                    setPolicy({
                      ...policy,
                      [key]: event.target.value === "" ? NaN : Number(event.target.value),
                    })
                  }
                />
              </label>
            ))}
          </div>
          <MarketplaceDuration
            label="Default pause duration"
            value={policy.defaultPauseDuration as AvailabilityDuration}
            onChange={(value) => setPolicy({ ...policy, defaultPauseDuration: value })}
            timeZone={timeZone}
          />
          <MarketplaceDuration
            label="Default item unavailability"
            value={policy.defaultUnavailableDuration as AvailabilityDuration}
            onChange={(value) => setPolicy({ ...policy, defaultUnavailableDuration: value })}
            timeZone={timeZone}
          />
          <label className="block text-sm">
            Reason for change
            <input
              className="mt-1 block h-10 w-full rounded-md border border-border bg-card px-2"
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <Btn
            disabled={
              working ||
              reason.trim().length < 8 ||
              !marketplacePolicySchema.safeParse(policy).success
            }
            onClick={() => void save()}
          >
            <Save className="h-4 w-4" />
            Save defaults
          </Btn>
        </>
      )}
      <Btn disabled={working} onClick={() => setReload((value) => value + 1)}>
        <RefreshCw className="h-4 w-4" />
        Reload defaults
      </Btn>
    </section>
  );
}
