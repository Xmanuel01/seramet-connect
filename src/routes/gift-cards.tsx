import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Panel, PanelHead, Status } from "@/components/app/ui";
import {
  CrmEmpty,
  CrmError,
  CrmLoading,
  minorToMajor,
  readableStatus,
  shortDate,
} from "@/crm/crm-ui";
import { useCrmApi, useCrmQuery } from "@/crm/use-crm";
import { formatMoney } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { matchesSearch } from "@/lib/matches-search";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const Route = createFileRoute("/gift-cards")({
  head: () => ({ meta: [{ title: "Gift Cards - Seramet" }] }),
  component: GiftCards,
});

type GiftCardRow = {
  id: string;
  token_last_four: string;
  status: string;
  currency: string;
  original_value_minor: number;
  balance_minor: number;
  issued_at: string;
  expires_at?: string;
};

function GiftCards() {
  const { activeTenantId, branchLabel, platformState } = useAppContext();
  const tenant = platformState.tenants.find((item) => item.id === activeTenantId);
  const { command } = useCrmApi();
  const { state } = useTransactionEngine();
  const cards = useCrmQuery<{ giftCards: GiftCardRow[] }>("/api/seramet/crm/gift-cards");
  const accounts = useMemo(
    () =>
      state.paymentOperations?.accounts.filter(
        (account) => account.active && account.currency === tenant?.defaultCurrency,
      ) ?? [],
    [state.paymentOperations?.accounts, tenant?.defaultCurrency],
  );
  const [issueOpen, setIssueOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [balanceToken, setBalanceToken] = useState("");
  const [balanceResult, setBalanceResult] = useState<{
    currency: string;
    balanceMinor: number;
    status: string;
  } | null>(null);
  const [form, setForm] = useState({
    amount: "",
    liabilityAccountId: "",
    collectionAccountId: "",
    redemptionAccountId: "",
    expiresAt: "",
  });

  useEffect(() => {
    if (form.liabilityAccountId || !accounts.length) return;
    const liability = accounts.find(
      (account) => account.type === "VOUCHER_LIABILITY" || account.type === "LOYALTY_LIABILITY",
    );
    const collection = accounts.find((account) =>
      ["CASH", "BANK", "MOBILE_MONEY"].includes(account.type),
    );
    const redemption = accounts.find(
      (account) => account.type === "REVENUE" || account.type === "OTHER",
    );
    setForm((current) => ({
      ...current,
      liabilityAccountId: liability?.id ?? "",
      collectionAccountId: collection?.id ?? "",
      redemptionAccountId: redemption?.id ?? "",
    }));
  }, [accounts, form.liabilityAccountId]);

  const rows = cards.data?.giftCards ?? [];
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const statusOf = (card: GiftCardRow) => <Status>{readableStatus(card.status)}</Status>;
  const left = (card: GiftCardRow) => formatMoney(minorToMajor(card.balance_minor));
  const liabilityMinor = rows.reduce((sum, card) => sum + Number(card.balance_minor ?? 0), 0);
  const issue = async () => {
    const amount = Number(form.amount);
    if (
      !tenant ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      !form.liabilityAccountId ||
      !form.collectionAccountId ||
      !form.redemptionAccountId
    )
      return;
    setBusy(true);
    try {
      const result = await command<{ giftCard: { token: string; tokenLastFour: string } }>(
        "/api/seramet/crm/gift-cards/issue",
        {
          amountMinor: Math.round(amount * 100),
          currency: tenant.defaultCurrency,
          liabilityAccountId: form.liabilityAccountId,
          collectionAccountId: form.collectionAccountId,
          redemptionAccountId: form.redemptionAccountId,
          ...(form.expiresAt
            ? { expiresAt: new Date(`${form.expiresAt}T23:59:59.999Z`).toISOString() }
            : {}),
          idempotencyKey: `gift-issue:${crypto.randomUUID()}`,
        },
      );
      setNotice(
        `Gift card issued. Code: ${result.giftCard.token}. Write it down now; it isn't shown again.`,
      );
      setIssueOpen(false);
      setForm((current) => ({ ...current, amount: "", expiresAt: "" }));
      await cards.refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Gift card could not be issued");
    } finally {
      setBusy(false);
    }
  };
  const checkBalance = async () => {
    if (!balanceToken.trim()) return;
    setBusy(true);
    try {
      const result = await command<{
        balance: { currency: string; balanceMinor: number; status: string };
      }>("/api/seramet/crm/gift-cards/balance", { token: balanceToken.trim() });
      setBalanceResult(result.balance);
    } catch (error) {
      setBalanceResult(null);
      setNotice(error instanceof Error ? error.message : "Gift card was not found");
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppShell
      title="Gift cards"
      subtitle={branchLabel}
      actions={
        <Btn variant="primary" onClick={() => setIssueOpen(true)}>
          Issue gift card
        </Btn>
      }
    >
      {notice && (
        <div className="mb-3 rounded-md border border-border bg-secondary/50 px-3 py-2 text-[12px] font-medium break-all">
          {notice}
        </div>
      )}
      {cards.status === "loading" && !cards.data ? (
        <CrmLoading />
      ) : cards.status === "error" ? (
        <Panel>
          <CrmError message={cards.error} retry={() => void cards.refresh()} />
        </Panel>
      ) : (
        <>
          <div className="grid gap-3">
            <TotalsStrip
              items={[
                { label: "In use", value: rows.filter((row) => row.status === "ACTIVE").length },
                {
                  label: "Used up or closed",
                  value: rows.filter((row) =>
                    ["REDEEMED", "EXPIRED", "CANCELLED"].includes(row.status),
                  ).length,
                },
                { label: "Still to be spent", value: formatMoney(minorToMajor(liabilityMinor)) },
              ]}
            />
            <RecordSearch
              label="gift cards"
              placeholder="Last four characters"
              value={search}
              onChange={setSearch}
            />
            <RecordList
              label="Gift cards"
              one="card"
              rows={rows.filter((row) => matchesSearch(search, [row.token_last_four]))}
              name={(card) => `Ending ${card.token_last_four}`}
              openId={openId}
              onOpen={setOpenId}
              columns={[
                {
                  label: "Sold",
                  cell: (card) => shortDate(card.issued_at),
                  className: "text-muted-foreground",
                },
                {
                  label: "Ends",
                  cell: (card) => shortDate(card.expires_at),
                  className: "text-muted-foreground",
                },
                { label: "Status", cell: statusOf },
                { label: "Left", cell: left, right: true },
              ]}
              phone={(card) => ({
                title: `Ending ${card.token_last_four}`,
                sub: `Sold ${shortDate(card.issued_at)}`,
                amount: left(card),
                status: statusOf(card),
              })}
              heading={(card) => ({
                title: left(card),
                description: `Card ending ${card.token_last_four}`,
              })}
              details={(card) => (
                <div className="space-y-3 text-[13px]">
                  {statusOf(card)}
                  <RecordFacts
                    facts={[
                      ["Sold for", formatMoney(minorToMajor(card.original_value_minor))],
                      ["Left on the card", left(card)],
                      ["Sold", shortDate(card.issued_at)],
                      ["Ends", shortDate(card.expires_at)],
                    ]}
                  />
                </div>
              )}
              actions={() => null}
              emptyText={rows.length ? "No cards match this search." : "No gift cards yet."}
            />
            <Panel>
              <PanelHead title="Check a card's balance" />
              <div className="grid gap-3 p-4 sm:max-w-md">
                <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
                  Card code
                  <input
                    value={balanceToken}
                    onChange={(event) => setBalanceToken(event.target.value.trim().slice(0, 200))}
                    className="h-10 rounded-md border border-border bg-card px-3 font-mono text-[12px] text-foreground outline-none focus:border-primary"
                    placeholder="Type or scan the code"
                  />
                </label>
                <Btn
                  className="w-full"
                  disabled={busy || balanceToken.length < 20}
                  onClick={() => void checkBalance()}
                >
                  Check balance
                </Btn>
                {balanceResult && (
                  <div className="rounded-md bg-secondary/50 p-4 text-center">
                    <div className="text-[11px] font-bold uppercase text-muted-foreground">
                      Left on the card
                    </div>
                    <div className="num mt-1 text-[24px] font-bold">
                      {formatMoney(minorToMajor(balanceResult.balanceMinor))}
                    </div>
                    <Status>{readableStatus(balanceResult.status)}</Status>
                  </div>
                )}
              </div>
            </Panel>
          </div>
        </>
      )}
      <Dialog open={issueOpen} onOpenChange={setIssueOpen}>
        <DialogContent className="max-w-[600px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>Issue gift card</DialogTitle>
            <DialogDescription>Choose where the money is paid in.</DialogDescription>
          </DialogHeader>
          {!accounts.length ? (
            <CrmEmpty
              title="No financial accounts"
              body="Set up accounts in Setup Centre before issuing gift cards."
            />
          ) : (
            <div className="grid gap-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Input
                  label={`Amount (${tenant?.defaultCurrency ?? "currency"})`}
                  value={form.amount}
                  onChange={(value) =>
                    setForm((current) => ({ ...current, amount: value.replace(/[^0-9.]/g, "") }))
                  }
                />
                <Input
                  type="date"
                  label="Expires on (optional)"
                  value={form.expiresAt}
                  onChange={(value) => setForm((current) => ({ ...current, expiresAt: value }))}
                />
              </div>
              <AccountSelect
                label="Liability account"
                value={form.liabilityAccountId}
                onChange={(value) =>
                  setForm((current) => ({ ...current, liabilityAccountId: value }))
                }
                accounts={accounts}
              />
              <AccountSelect
                label="Collection account"
                value={form.collectionAccountId}
                onChange={(value) =>
                  setForm((current) => ({ ...current, collectionAccountId: value }))
                }
                accounts={accounts}
              />
              <AccountSelect
                label="Redemption account"
                value={form.redemptionAccountId}
                onChange={(value) =>
                  setForm((current) => ({ ...current, redemptionAccountId: value }))
                }
                accounts={accounts}
              />
              <div className="flex justify-end gap-2 border-t border-border pt-3">
                <Btn onClick={() => setIssueOpen(false)}>Cancel</Btn>
                <Btn variant="primary" disabled={busy} onClick={() => void issue()}>
                  {busy ? "Issuing..." : "Issue gift card"}
                </Btn>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

function Input({
  label,
  value,
  onChange,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
}) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
      {label}
      <input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value.slice(0, 160))}
        className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary"
      />
    </label>
  );
}
function AccountSelect({
  label,
  value,
  onChange,
  accounts,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  accounts: NonNullable<
    ReturnType<typeof useTransactionEngine>["state"]["paymentOperations"]
  >["accounts"];
}) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary"
      >
        <option value="">Choose account</option>
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.code} - {account.name} ({readableStatus(account.type)})
          </option>
        ))}
      </select>
    </label>
  );
}
