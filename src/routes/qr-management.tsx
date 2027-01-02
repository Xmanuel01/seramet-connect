import { createFileRoute, Link } from "@tanstack/react-router";
import QRCode from "qrcode";
import { useState } from "react";
import { createPortal } from "react-dom";
import { AppShell } from "@/components/app/AppShell";
import {
  filterFieldClass,
  filterLabelClass,
  TotalsStrip,
  ViewChips,
} from "@/components/app/page-parts";
import { RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { useCrmApi, useCrmQuery } from "@/crm/use-crm";
import { GuestPageSheet } from "@/guest/GuestPageSheet";
import type { QrReadiness } from "@/guest/types";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";

const modes = {
  ORDERING_ENABLED: { label: "Order", card: "Scan to order" },
  ORDER_AND_PAY: { label: "Order and pay", card: "Scan to order" },
  MENU_ONLY: { label: "See the menu", card: "Scan to view the menu" },
  CALL_WAITER_ONLY: { label: "Call a waiter", card: "Scan to call your waiter" },
} as const;
type Mode = keyof typeof modes;

type QrRow = {
  id: string;
  table_id: string;
  mode: Mode;
  status: string;
  expires_at: string | null;
};
type TableRow = { id: string; code: string; area: string | null };
/** A code's picture exists only from when it is made until the page is left. */
type IssuedQr = { id: string; mode: Mode; guestPath: string; tableCode: string; dataUrl: string };

const views = [
  { key: "ALL", label: "All" },
  { key: "ON", label: "With code" },
  { key: "NONE", label: "No code" },
] as const;

export const Route = createFileRoute("/qr-management")({ component: QrManagement });

function QrManagement() {
  const { activeTenantId, branchId } = useAppContext();
  return <QrWorkspace key={`${activeTenantId}:${branchId}`} />;
}

function QrWorkspace() {
  const { branchId, isAllBranches, hasPermission } = useAppContext();
  const enabled = !isAllBranches && hasPermission(permissions.qrManage);
  const { command } = useCrmApi();
  const query = useCrmQuery<{ tokens: QrRow[]; readiness?: QrReadiness }>(
    `/api/seramet/guest-admin/qr?branchId=${encodeURIComponent(branchId)}`,
    enabled,
  );
  const host = useCrmQuery<{ tables: TableRow[] }>(
    `/api/seramet/guest-admin/qr/tables?branchId=${encodeURIComponent(branchId)}`,
    enabled,
  );
  const [view, setView] = useState<(typeof views)[number]["key"]>("ALL");
  const [openId, setOpenId] = useState("");
  const [modeChoice, setModeChoice] = useState<Record<string, Mode>>({});
  const [issued, setIssued] = useState<Record<string, IssuedQr>>({});
  const [guestPageOpen, setGuestPageOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  if (!enabled)
    return (
      <AppShell title="Table QR codes">
        <p role="alert" className="text-[13px]">
          {isAllBranches ? "Choose one branch." : "Your role can't change table QR codes."}
        </p>
      </AppShell>
    );

  const readiness = query.data?.readiness;
  const canSetUpGuestPage = hasPermission(permissions.digitalMenuManage);
  const guestPageReady = !readiness || readiness.publicProfile === "ENABLED";
  const qrChannelReady = !readiness || readiness.qrChannelConfigured;
  const error = host.error || query.error;
  const loaded = host.status === "ready" && query.status === "ready";
  const rows = (host.data?.tables ?? []).map((table) => ({
    ...table,
    token: query.data?.tokens.find(
      (token) =>
        token.table_id === table.id &&
        token.status === "ACTIVE" &&
        (!token.expires_at || Date.parse(token.expires_at) > Date.now()),
    ),
  }));
  type Row = (typeof rows)[number];
  const withCode = rows.filter((row) => row.token).length;
  const shown = rows.filter((row) => view === "ALL" || Boolean(row.token) === (view === "ON"));
  const printable = issued[openId];

  const makeCode = async (table: Row, mode: Mode) => {
    if (
      table.token &&
      !window.confirm(`Make a new code for ${table.code}? The printed one will stop working.`)
    )
      return;
    setBusy(true);
    setNotice("");
    try {
      const { qr } = await command<{ qr: Pick<IssuedQr, "id" | "mode" | "guestPath"> }>(
        "/api/seramet/guest-admin/qr/rotate",
        { branchId, tableId: table.id, mode },
      );
      // The old code stops working even if drawing the new one fails.
      setIssued(({ [table.id]: _old, ...others }) => others);
      const dataUrl = await QRCode.toDataURL(
        new URL(qr.guestPath, window.location.origin).toString(),
        {
          width: 640,
          margin: 2,
          errorCorrectionLevel: "H",
          color: { dark: "#17231f", light: "#ffffff" },
        },
      );
      setIssued((current) => ({
        ...current,
        [table.id]: { ...qr, tableCode: table.code, dataUrl },
      }));
      setNotice("Ready. Print or download it now.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "The code could not be made";
      setNotice(
        message === "Public branch was not found" ? "Switch on the guest page first." : message,
      );
    } finally {
      await query.refresh();
      setBusy(false);
    }
  };

  const turnOff = async (table: Row) => {
    if (
      !table.token ||
      !window.confirm(`Turn off the code for ${table.code}? Guests can't use it any more.`)
    )
      return;
    setBusy(true);
    setNotice("");
    try {
      await command(
        `/api/seramet/guest-admin/qr/${table.token.id}?branchId=${encodeURIComponent(branchId)}`,
        undefined,
        "DELETE",
      );
      setIssued(({ [table.id]: _old, ...others }) => others);
      setNotice("Code turned off.");
      await query.refresh();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : "The code could not be turned off");
    } finally {
      setBusy(false);
    }
  };

  const download = (code: IssuedQr) => {
    const link = document.createElement("a");
    link.href = code.dataUrl;
    link.download = `table-${code.tableCode}-qr.png`;
    link.click();
  };

  const status = (row: Row) => (
    <Status className={row.token ? "bg-success/15 text-success" : undefined}>
      {row.token ? "On" : "No code"}
    </Status>
  );

  return (
    <AppShell title="Table QR codes">
      <div className="grid gap-4">
        <TotalsStrip
          items={[
            { label: "Tables", value: rows.length },
            { label: "With code", value: withCode },
            { label: "No code", value: rows.length - withCode },
          ]}
          loading={loaded ? false : error ? "failed" : true}
        />
        {error && (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]">
            <span>Tables could not be loaded: {error}</span>
            <Btn
              onClick={() => {
                void host.refresh();
                void query.refresh();
              }}
            >
              Retry
            </Btn>
          </div>
        )}
        {!guestPageReady && (
          <p role="status" className="text-[13px] font-medium">
            {canSetUpGuestPage
              ? "Switch on the guest page first. Codes open it."
              : "The guest page is off. Ask someone who manages the digital menu."}
          </p>
        )}
        {!qrChannelReady && (
          <p role="status" className="text-[13px] font-medium">
            QR orders are not set up.{" "}
            {hasPermission(permissions.settingsChannelManage) ? (
              <Link to="/settings" className="underline underline-offset-2">
                Add a QR channel in Settings
              </Link>
            ) : (
              "Ask someone who manages order channels."
            )}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ViewChips label="Which tables" views={views} value={view} onChange={setView} />
          {canSetUpGuestPage && (
            <Btn className="max-sm:w-full" onClick={() => setGuestPageOpen(true)}>
              Guest page
            </Btn>
          )}
        </div>
        {notice && (
          <p role="status" className="text-[13px] font-medium max-lg:hidden">
            {notice}
          </p>
        )}
        <RecordList
          label="Tables"
          one="table"
          rows={shown}
          name={(row) => row.code}
          openId={openId}
          onOpen={(id) => {
            setNotice("");
            setOpenId(id);
          }}
          columns={[
            { label: "Area", cell: (row) => row.area ?? "" },
            { label: "Guests can", cell: (row) => (row.token ? modes[row.token.mode].label : "") },
            { label: "Code", cell: status },
          ]}
          phone={(row) => ({
            title: row.code,
            sub: [row.area, row.token && modes[row.token.mode].label].filter(Boolean).join(" · "),
            amount: "",
            status: status(row),
          })}
          heading={(row) => ({ title: `Table ${row.code}`, description: row.area ?? "" })}
          emptyText={rows.length ? "No tables here." : "No tables yet. Add them in Front of House."}
          loading={loaded ? false : error ? "failed" : true}
          notice={notice}
          details={(row) => {
            const code = issued[row.id];
            if (!code)
              return row.token ? (
                <p className="text-[13px] text-muted-foreground">
                  To print again, make a new code.
                </p>
              ) : null;
            return (
              <img
                src={code.dataUrl}
                alt={`Table ${row.code} QR code`}
                className="mx-auto w-full max-w-56"
              />
            );
          }}
          actions={(row) => {
            const code = issued[row.id];
            const mode = modeChoice[row.id] ?? row.token?.mode ?? "ORDERING_ENABLED";
            const makeable = loaded && guestPageReady && qrChannelReady && !busy;
            return (
              <div className="grid gap-3">
                <label className={filterLabelClass}>
                  Guests can
                  <select
                    value={mode}
                    disabled={busy}
                    onChange={(event) =>
                      setModeChoice((current) => ({
                        ...current,
                        [row.id]: event.target.value as Mode,
                      }))
                    }
                    className={filterFieldClass}
                  >
                    {Object.entries(modes).map(([value, { label }]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  {row.token && row.token.mode !== mode && (
                    <span className="font-normal text-muted-foreground">
                      Starts with a new code.
                    </span>
                  )}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {code && (
                    <>
                      <Btn variant="primary" onClick={() => window.print()}>
                        Print
                      </Btn>
                      <Btn onClick={() => download(code)}>Download</Btn>
                    </>
                  )}
                  <Btn
                    variant={code ? "default" : "primary"}
                    className={row.token ? undefined : "col-span-2"}
                    disabled={!makeable}
                    onClick={() => void makeCode(row, mode)}
                  >
                    {busy ? "Working" : row.token ? "New code" : "Make code"}
                  </Btn>
                  {row.token && (
                    <Btn variant="danger" disabled={busy} onClick={() => void turnOff(row)}>
                      Turn off
                    </Btn>
                  )}
                </div>
              </div>
            );
          }}
        />
      </div>
      {canSetUpGuestPage && (
        <GuestPageSheet
          branchId={branchId}
          open={guestPageOpen}
          onOpenChange={setGuestPageOpen}
          onSaved={() => query.refresh()}
        />
      )}
      {printable &&
        createPortal(
          <div data-print-card className="hidden">
            <p className="text-3xl font-bold">{modes[printable.mode].card}</p>
            <img src={printable.dataUrl} alt="" className="h-80 w-80" />
            <p className="text-2xl font-bold">Table {printable.tableCode}</p>
          </div>,
          document.body,
        )}
    </AppShell>
  );
}
