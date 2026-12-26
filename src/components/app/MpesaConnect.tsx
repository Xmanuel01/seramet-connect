import { useState, type FormEvent } from "react";
import { CheckCircle2, AlertTriangle, Smartphone } from "lucide-react";
import { Btn, InfoTip, Panel, PanelHead } from "@/components/app/ui";
import type { useSetupCentre } from "@/onboarding/use-setup-centre";

const inputClass =
  "h-9 w-full rounded-md border border-border bg-background px-3 text-[13px] text-foreground outline-none focus:border-primary";
const labelClass = "grid gap-1 text-[12px] font-semibold text-muted-foreground";

type Centre = ReturnType<typeof useSetupCentre>;
type AccountType = "TILL" | "PAYBILL";

/**
 * Connects a restaurant's own M-Pesa till or Paybill. Daraja keys are sent once, stored encrypted
 * on the server and never shown again; leaving a key blank keeps the one already saved.
 */
export function MpesaConnect({ centre }: { centre: Centre }) {
  const branches = centre.structure.branches;
  const [accountType, setAccountType] = useState<AccountType>("TILL");
  const [branchId, setBranchId] = useState(branches.length === 1 ? (branches[0]?.id ?? "") : "");
  const [environment, setEnvironment] = useState<"SANDBOX" | "PRODUCTION">("PRODUCTION");
  const [shortcode, setShortcode] = useState("");
  const [tillNumber, setTillNumber] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [pullOrganizationName, setPullOrganizationName] = useState("");
  const [pullQueryTransport, setPullQueryTransport] = useState("");
  const [keys, setKeys] = useState({
    consumerKey: "",
    consumerSecret: "",
    passkey: "",
    initiatorName: "",
    securityCredential: "",
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const existing = centre.integrations.find(
    (item) => item.providerId === "provider-daraja" && (item.branchId ?? "") === branchId,
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const credentials = Object.fromEntries(
        Object.entries(keys).filter(
          ([key, value]) =>
            value.trim() &&
            (environment === "SANDBOX" || !["initiatorName", "securityCredential"].includes(key)),
        ),
      );
      await centre.command("/api/seramet/setup/provider-connections", {
        providerId: "provider-daraja",
        ...(branchId ? { branchId } : {}),
        environment,
        configuration: {
          accountType,
          shortcode: shortcode.trim(),
          ...(accountType === "TILL" ? { tillNumber: tillNumber.trim() } : {}),
          ...(businessName.trim() ? { qrMerchantName: businessName.trim() } : {}),
          ...(environment === "SANDBOX" && pullOrganizationName.trim()
            ? { pullOrganizationName: pullOrganizationName.trim() }
            : {}),
          ...(environment === "SANDBOX" && pullQueryTransport ? { pullQueryTransport } : {}),
        },
        ...(Object.keys(credentials).length ? { credentials } : {}),
        enabled: true,
      });
      setKeys({
        consumerKey: "",
        consumerSecret: "",
        passkey: "",
        initiatorName: "",
        securityCredential: "",
      });
      setNotice({
        kind: "success",
        message: "M-Pesa saved. Next, turn on payment notifications.",
      });
    } catch (error) {
      setNotice({
        kind: "error",
        message: error instanceof Error ? error.message : "M-Pesa could not be saved",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel>
      <PanelHead title="Connect M-Pesa" right={<Smartphone className="h-4 w-4 text-primary" />} />
      <form onSubmit={(event) => void submit(event)} className="space-y-3 p-4">
        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="mb-1 text-[12px] font-semibold text-muted-foreground">
            How do customers pay you?
          </legend>
          {(
            [
              ["TILL", "Till number", "Lipa na M-Pesa Buy Goods"],
              ["PAYBILL", "Paybill", "Business number and account"],
            ] as const
          ).map(([value, title, detail]) => (
            <label
              key={value}
              className={`cursor-pointer rounded-md border p-2.5 text-[12px] ${
                accountType === value ? "border-primary bg-primary/5" : "border-border"
              }`}
            >
              <input
                type="radio"
                name="mpesa-account-type"
                className="sr-only"
                checked={accountType === value}
                onChange={() => setAccountType(value)}
              />
              <span className="block font-semibold text-foreground">{title}</span>
              <span className="text-muted-foreground">{detail}</span>
            </label>
          ))}
        </fieldset>
        {accountType === "TILL" ? (
          <div className="grid grid-cols-2 gap-2">
            <label className={labelClass}>
              Till number
              <input
                required
                inputMode="numeric"
                value={tillNumber}
                onChange={(event) => setTillNumber(event.target.value)}
                className={inputClass}
              />
            </label>
            <label className={labelClass}>
              Store number
              <input
                required
                inputMode="numeric"
                value={shortcode}
                onChange={(event) => setShortcode(event.target.value)}
                className={inputClass}
              />
            </label>
            <p className="col-span-2 flex items-center gap-1 text-[11px] text-muted-foreground">
              Often different from the till number.
              <InfoTip label="Where to find the store number">
                It is on your Lipa na M-Pesa registration.
              </InfoTip>
            </p>
          </div>
        ) : (
          <label className={labelClass}>
            Paybill number
            <input
              required
              inputMode="numeric"
              value={shortcode}
              onChange={(event) => setShortcode(event.target.value)}
              className={inputClass}
            />
          </label>
        )}
        <div className="grid grid-cols-2 gap-2">
          <label className={labelClass}>
            Branch
            <select
              value={branchId}
              onChange={(event) => setBranchId(event.target.value)}
              className={inputClass}
            >
              <option value="">All branches</option>
              {branches.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Mode
            <select
              value={environment}
              onChange={(event) => setEnvironment(event.target.value as "SANDBOX" | "PRODUCTION")}
              className={inputClass}
            >
              <option value="PRODUCTION">Live payments</option>
              <option value="SANDBOX">Safaricom sandbox (testing)</option>
            </select>
          </label>
        </div>
        <label className={labelClass}>
          Business name on QR codes (optional)
          <input
            value={businessName}
            onChange={(event) => setBusinessName(event.target.value)}
            className={inputClass}
          />
        </label>
        <div className="space-y-2 rounded-md border border-border bg-secondary/30 p-3">
          <p className="text-[12px] font-semibold text-foreground">Daraja app keys</p>
          <p className="text-[11px] text-muted-foreground">
            From your app on developer.safaricom.co.ke after going live.
            {existing ? " Leave blank to keep the keys already saved." : ""}
          </p>
          {(
            [
              ["consumerKey", "Consumer key"],
              ["consumerSecret", "Consumer secret"],
              ["passkey", "Passkey"],
            ] as const
          ).map(([key, label]) => (
            <label className={labelClass} key={key}>
              {label}
              <input
                type="password"
                autoComplete="off"
                required={!existing}
                placeholder={existing ? "Saved" : ""}
                value={keys[key]}
                onChange={(event) => setKeys({ ...keys, [key]: event.target.value })}
                className={inputClass}
              />
            </label>
          ))}
          {environment === "SANDBOX" && (
            <>
              <p className="text-[11px] text-muted-foreground">
                Optional: sandbox balance, reversal and payout credentials. Enter the encrypted
                SecurityCredential from Daraja, not the operator password.
              </p>
              {(
                [
                  ["initiatorName", "API initiator"],
                  ["securityCredential", "Encrypted security credential"],
                ] as const
              ).map(([key, label]) => (
                <label className={labelClass} key={key}>
                  {label}
                  <input
                    type="password"
                    autoComplete="off"
                    className={inputClass}
                    value={keys[key]}
                    onChange={(event) => setKeys({ ...keys, [key]: event.target.value })}
                  />
                </label>
              ))}
              <label className={labelClass}>
                Pull Transactions organization name
                <input
                  className={inputClass}
                  value={pullOrganizationName}
                  onChange={(e) => setPullOrganizationName(e.target.value)}
                />
              </label>
              <label className={labelClass}>
                Sandbox history transport (confirm with Safaricom)
                <select
                  className={inputClass}
                  value={pullQueryTransport}
                  onChange={(e) => setPullQueryTransport(e.target.value)}
                >
                  <option value="">Not configured</option>
                  <option value="POST_JSON">POST JSON</option>
                  <option value="GET_QUERY">GET query parameters</option>
                </select>
              </label>
            </>
          )}
        </div>
        {notice && (
          <p
            role="status"
            className={`flex items-start gap-2 text-[12px] ${
              notice.kind === "error" ? "text-danger" : "text-success"
            }`}
          >
            {notice.kind === "error" ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            {notice.message}
          </p>
        )}
        <Btn type="submit" variant="primary" className="w-full" disabled={busy}>
          {busy ? "Saving…" : existing ? "Update M-Pesa" : "Connect M-Pesa"}
        </Btn>
      </form>
    </Panel>
  );
}

/** Registers the till or Paybill with Safaricom so payments made without a prompt reach Seramet. */
export function MpesaNotificationsButton({
  centre,
  connectionId,
}: {
  centre: Centre;
  connectionId: string;
}) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  const register = async () => {
    setState("busy");
    try {
      await centre.command(
        `/api/seramet/integrations/connections/${encodeURIComponent(connectionId)}/payment-notifications`,
        {},
      );
      setState("done");
      setMessage("Payment notifications are on");
    } catch (error) {
      setState("error");
      setMessage(error instanceof Error ? error.message : "Could not turn on notifications");
    }
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <Btn disabled={state === "busy"} onClick={() => void register()}>
        {state === "busy" ? "Turning on…" : "Turn on notifications"}
      </Btn>
      {message && (
        <span
          role="status"
          className={`text-[11px] ${state === "error" ? "text-danger" : "text-success"}`}
        >
          {message}
        </span>
      )}
    </div>
  );
}

type BalanceResponse = {
  requestId: string;
  status: string;
  balances?: Array<{ account: string; currency: string; amountsMinor: number[] }>;
};
export function MpesaBalanceButton({
  centre,
  connectionId,
}: {
  centre: Centre;
  connectionId: string;
}) {
  const [result, setResult] = useState<BalanceResponse | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const root = `/api/seramet/integrations/connections/${encodeURIComponent(connectionId)}/mpesa-balance`;
  const query = async (check: boolean) => {
    setBusy(true);
    setError("");
    try {
      setResult(
        await centre.send<BalanceResponse>(
          check && result ? `${root}/${encodeURIComponent(result.requestId)}` : root,
          {},
        ),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Balance inquiry failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 flex flex-col items-end gap-1">
      <Btn
        disabled={busy || result?.status === "PENDING" || result?.status === "UNKNOWN"}
        onClick={() => void query(false)}
      >
        Request sandbox balance
      </Btn>
      {(result?.status === "PENDING" || result?.status === "UNKNOWN") && (
        <Btn disabled={busy} onClick={() => void query(true)}>
          Check result
        </Btn>
      )}
      {result && (
        <span role="status" className="text-xs">
          Balance inquiry: {result.status}
        </span>
      )}
      {result?.balances?.map((row) => (
        <div key={row.account} className="text-xs text-right">
          <p className="font-semibold">{row.account}</p>
          <p>
            {row.currency} {row.amountsMinor.map((n) => (n / 100).toFixed(2)).join(" / ")}
          </p>
        </div>
      ))}
      {result?.balances && (
        <span className="text-xs text-muted-foreground">
          Balances in provider-reported field order (sandbox).
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      )}
    </div>
  );
}

type MpesaOperationsResponse = {
  accounts: Array<{ id: string; name: string; type: string }>;
  refunds: Array<{ id: string; invoiceId: string; amount: number }>;
  operations: Array<{
    id: string;
    status: string;
    payload: { kind: string; amountMinor: number; requestedBy: string };
    lastError?: string;
  }>;
};
type HistoryResponse = {
  nextOffset: number | null;
  outcomes: Array<{ receipt: string; status: string }>;
  needsReview: boolean;
};
export function MpesaOperationsPanel({
  centre,
  connectionId,
}: {
  centre: Centre;
  connectionId: string;
}) {
  const root = `/api/seramet/integrations/connections/${encodeURIComponent(connectionId)}`;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [data, setData] = useState<MpesaOperationsResponse | null>(null);
  const [number, setNumber] = useState("");
  const localTime = (ms: number) =>
    new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const [start, setStart] = useState(() => localTime(Date.now() - 86400000));
  const [end, setEnd] = useState(() => localTime(Date.now()));
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [form, setForm] = useState({
    kind: "B2C",
    amount: "",
    recipient: "",
    accountReference: "",
    sourceAccountId: "",
    expenseAccountId: "",
    refundId: "",
    remarks: "",
  });
  const [key, setKey] = useState(() => crypto.randomUUID());
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Operation failed");
    } finally {
      setBusy(false);
    }
  };
  const refresh = async () =>
    setData(await centre.send<MpesaOperationsResponse>(root + "/mpesa-operations/list", {}));
  const pull = async (offset: number) =>
    setHistory(
      await centre.send<HistoryResponse>(root + "/mpesa-history/pull", {
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        offset,
      }),
    );
  const update = (name: keyof typeof form, value: string) =>
    setForm((f) => ({ ...f, [name]: value }));
  return (
    <details className="mt-3 text-left border rounded-md p-2 min-w-[230px]">
      <summary className="cursor-pointer text-xs font-semibold">Sandbox M-Pesa operations</summary>
      <div className="grid gap-2 pt-3">
        <p className="text-xs font-semibold">Transaction history</p>
        <label className={labelClass}>
          Nominated merchant number
          <input
            className={inputClass}
            value={number}
            onChange={(e) => setNumber(e.target.value)}
          />
        </label>
        <Btn
          disabled={busy || !number}
          onClick={() =>
            void run(async () => {
              await centre.send(root + "/mpesa-history/register", { nominatedNumber: number });
              setMessage("Registration acknowledged; confirm entitlement with Safaricom.");
            })
          }
        >
          Register history access
        </Btn>
        <label className={labelClass}>
          From (local time)
          <input
            type="datetime-local"
            className={inputClass}
            value={start}
            onChange={(e) => {
              setStart(e.target.value);
              setHistory(null);
            }}
          />
        </label>
        <label className={labelClass}>
          To (local time)
          <input
            type="datetime-local"
            className={inputClass}
            value={end}
            onChange={(e) => {
              setEnd(e.target.value);
              setHistory(null);
            }}
          />
        </label>
        <Btn disabled={busy} onClick={() => void run(() => pull(0))}>
          Recover history (last 48 hours)
        </Btn>
        {history && (
          <div className="text-xs">
            <p>
              {history.outcomes.length} rows processed;{" "}
              {history.needsReview ? "review required" : "no reported conflicts"}.
            </p>
            {history.outcomes.map((row) => (
              <p key={row.receipt}>
                {row.receipt}: {row.status}
              </p>
            ))}
            {history.nextOffset !== null && (
              <Btn disabled={busy} onClick={() => void run(() => pull(history.nextOffset!))}>
                Next page
              </Btn>
            )}
          </div>
        )}
        <p className="text-xs font-semibold mt-2">Settlement reconciliation</p>
        <Btn
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const r = await centre.send<{ matches: string[]; review: string[] }>(
                root + "/mpesa-settlement/sync",
                {},
              );
              setMessage(
                `${r.matches.length} exact bank credits matched; ${r.review.length} require review.`,
              );
            })
          }
        >
          Reconcile imported bank credits
        </Btn>
        <p className="text-xs font-semibold mt-2">Refund reversals and business payments</p>
        <Btn disabled={busy} onClick={() => void run(refresh)}>
          Load requests and accounts
        </Btn>
        {data && (
          <>
            <label className={labelClass}>
              Operation
              <select
                className={inputClass}
                value={form.kind}
                onChange={(e) => update("kind", e.target.value)}
              >
                <option value="B2C">Pay customer / mobile number</option>
                <option value="BUSINESS_BUY_GOODS">Pay business till</option>
                <option value="BUSINESS_PAYBILL">Pay business Paybill</option>
                <option value="REVERSAL">Reverse approved refund</option>
              </select>
            </label>
            {form.kind === "REVERSAL" ? (
              <label className={labelClass}>
                Approved refund
                <select
                  className={inputClass}
                  value={form.refundId}
                  onChange={(e) => update("refundId", e.target.value)}
                >
                  <option value="">Select refund</option>
                  {data.refunds.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.invoiceId} · KES {r.amount}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <>
                <label className={labelClass}>
                  Recipient (254… or shortcode)
                  <input
                    className={inputClass}
                    value={form.recipient}
                    onChange={(e) => update("recipient", e.target.value)}
                  />
                </label>
                {form.kind !== "B2C" && (
                  <label className={labelClass}>
                    Account reference
                    <input
                      className={inputClass}
                      value={form.accountReference}
                      onChange={(e) => update("accountReference", e.target.value)}
                    />
                  </label>
                )}
                <label className={labelClass}>
                  Amount (whole KES)
                  <input
                    type="number"
                    min="1"
                    step="1"
                    className={inputClass}
                    value={form.amount}
                    onChange={(e) => update("amount", e.target.value)}
                  />
                </label>
                {(["sourceAccountId", "expenseAccountId"] as const).map((field) => (
                  <label className={labelClass} key={field}>
                    {field === "sourceAccountId" ? "Linked M-Pesa account" : "Expense account"}
                    <select
                      className={inputClass}
                      value={form[field]}
                      onChange={(e) => update(field, e.target.value)}
                    >
                      <option value="">Select account</option>
                      {data.accounts
                        .filter(
                          (a) =>
                            a.type === (field === "sourceAccountId" ? "MOBILE_MONEY" : "EXPENSE"),
                        )
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
              </>
            )}
            <label className={labelClass}>
              Reason
              <input
                className={inputClass}
                maxLength={100}
                value={form.remarks}
                onChange={(e) => update("remarks", e.target.value)}
              />
            </label>
            <Btn
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await centre.send(root + "/mpesa-operations/request", {
                    ...form,
                    amountMinor: Number(form.amount) * 100,
                    requestKey: key,
                  });
                  setKey(crypto.randomUUID());
                  setMessage("Request recorded. A different authorized user must approve.");
                  await refresh();
                })
              }
            >
              Submit for approval
            </Btn>
            {data.operations.map((op) => (
              <div className="border-t pt-2 text-xs" key={op.id}>
                <p className="font-semibold">
                  {op.payload.kind} · KES {(op.payload.amountMinor / 100).toFixed(2)}
                </p>
                <p>{op.status}</p>
                {op.lastError && <p>{op.lastError}</p>}
                {op.status === "QUEUED" && (
                  <Btn
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await centre.send(root + "/mpesa-operations/approve", { requestId: op.id });
                        await refresh();
                      })
                    }
                  >
                    Approve sandbox request
                  </Btn>
                )}
              </div>
            ))}
          </>
        )}
        {message && (
          <p className="text-xs text-success" role="status">
            {message}
          </p>
        )}
        {error && (
          <p className="text-xs text-danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}
