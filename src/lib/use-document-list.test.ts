import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  documentQueryOptions,
  mergeDocuments,
  recentDocumentWindow,
  refreshDocumentScope,
} from "./use-document-list";

describe("merging server and till documents", () => {
  it("keeps every record once, preferring the till's copy", () => {
    const server = [
      { id: "RCP-1", amount: 100 },
      { id: "RCP-2", amount: 200 },
    ];
    const local = [
      { id: "RCP-2", amount: 250 }, // changed on this till, not yet on the server
      { id: "RCP-3", amount: 300 }, // made offline
    ];
    expect(mergeDocuments(server, local)).toEqual([
      { id: "RCP-1", amount: 100 },
      { id: "RCP-2", amount: 250 },
      { id: "RCP-3", amount: 300 },
    ]);
  });

  it("puts the newest record first, wherever it came from", () => {
    const server = [
      { id: "RCP-2", issuedAt: "2026-11-02T09:00:00Z" },
      { id: "RCP-1", issuedAt: "2026-11-02T08:00:00Z" },
    ];
    const local = [{ id: "RCP-3", issuedAt: "2026-11-02T10:00:00Z" }];
    expect(mergeDocuments(server, local).map((row) => row.id)).toEqual(["RCP-3", "RCP-2", "RCP-1"]);
  });

  it("uses the till's copy alone until the server answers", () => {
    const local = [{ id: "RCP-3" }];
    expect(mergeDocuments(undefined, local)).toBe(local);
  });
});

describe("document list requests", () => {
  it("asks for one business date, branch and status", async () => {
    const fetchPage = vi.fn(async (_path: string) => ({ rows: [], hasMore: false }));
    const observer = new QueryObserver(
      new QueryClient(),
      documentQueryOptions(
        {
          tenantId: "t",
          userId: "u",
          branchId: "westlands",
          kind: "invoices",
          date: "2026-11-02",
          status: "paid",
        },
        fetchPage,
      ),
    );
    await new Promise<void>((resolve) => {
      const stop = observer.subscribe((result) => {
        if (result.isSuccess) {
          stop();
          resolve();
        }
      });
    });
    const url = new URL(fetchPage.mock.calls[0]![0], "https://pos.example");
    expect(url.pathname).toBe("/api/seramet/documents/invoices");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      from: "2026-11-02",
      to: "2026-11-02",
      limit: "200",
      offset: "0",
      branchId: "westlands",
      status: "paid",
    });
  });

  it("keeps different days, branches and lists apart", () => {
    const base = {
      tenantId: "t",
      userId: "u",
      branchId: "b",
      kind: "receipts" as const,
      date: "2026-11-02",
    };
    const key = (request: Parameters<typeof documentQueryOptions>[0]) =>
      JSON.stringify(documentQueryOptions(request).queryKey);
    expect(key(base)).not.toBe(key({ ...base, date: "2026-11-01" }));
    expect(key(base)).not.toBe(key({ ...base, branchId: "c" }));
    expect(key(base)).not.toBe(key({ ...base, kind: "invoices" }));
    // Another person signing in on this device never sees the last one's list.
    expect(key(base)).not.toBe(key({ ...base, userId: "someone-else" }));
  });

  it("reads every page of a busy day", async () => {
    const fetchPage = vi.fn(async (path: string) => {
      const offset = Number(new URL(path, "https://pos.example").searchParams.get("offset"));
      return { rows: [{ id: `R-${offset}` }], hasMore: offset < 400 };
    });
    const observer = new QueryObserver(
      new QueryClient(),
      documentQueryOptions(
        { tenantId: "t", userId: "u", kind: "receipts", date: "2026-11-02" },
        fetchPage,
      ),
    );
    await new Promise<void>((resolve) => {
      const stop = observer.subscribe((result) => {
        if (result.isSuccess) {
          stop();
          resolve();
        }
      });
    });
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(observer.getCurrentResult().data).toEqual({
      rows: [{ id: "R-0" }, { id: "R-200" }, { id: "R-400" }],
      hasMore: false,
    });
  });
});

describe("scoped live document refresh", () => {
  it("invalidates only the matching tenant, operator, branch and document kind", async () => {
    const client = new QueryClient();
    const base = {
      tenantId: "tenant-a",
      userId: "cashier-a",
      branchId: "westlands",
      kind: "invoices" as const,
      date: "2026-12-14",
    };
    const keys = [
      base,
      { ...base, date: "2026-12-15" },
      { ...base, tenantId: "tenant-b" },
      { ...base, userId: "cashier-b" },
      { ...base, branchId: "ngong-road" },
      { ...base, kind: "receipts" as const },
    ].map((request) => documentQueryOptions(request).queryKey);
    for (const key of keys) client.setQueryData(key, { rows: [], hasMore: false });
    await refreshDocumentScope(client, ["tenant-a", "cashier-a", "westlands", "invoices"], true);
    expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    client.clear();
  });

  it("does not fetch a mounted document list while the browser is hidden", async () => {
    const client = new QueryClient();
    const fetchPage = vi.fn(async () => ({ rows: [], hasMore: false }));
    const options = documentQueryOptions(
      { tenantId: "t", userId: "u", branchId: "b", kind: "invoices", date: "2026-12-15" },
      fetchPage,
    );
    await client.fetchQuery(options);
    const observer = new QueryObserver(client, options);
    const stop = observer.subscribe(() => undefined);
    try {
      await refreshDocumentScope(client, ["t", "u", "b", "invoices"], true);
      expect(fetchPage).toHaveBeenCalledTimes(1);
      expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(true);
      await refreshDocumentScope(client, ["t", "u", "b", "invoices"], false);
      expect(fetchPage).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      client.clear();
    }
  });
});

describe("all dates", () => {
  it("covers the last 90 business days, ending today", () => {
    expect(recentDocumentWindow("2026-12-25")).toEqual({ from: "2026-09-27", to: "2026-12-25" });
    expect(recentDocumentWindow("2026-03-01", 2)).toEqual({ from: "2026-02-28", to: "2026-03-01" });
  });

  it("asks the server for the whole range, not just today", async () => {
    const fetchPage = vi.fn(async (_path: string) => ({ rows: [], hasMore: false }));
    const window = recentDocumentWindow("2026-12-25");
    const observer = new QueryObserver(
      new QueryClient(),
      documentQueryOptions(
        {
          tenantId: "t",
          userId: "u",
          branchId: "ngong",
          kind: "invoices",
          date: window.from,
          to: window.to,
          status: "all",
        },
        fetchPage,
      ),
    );
    await new Promise<void>((resolve) => {
      const stop = observer.subscribe((result) => {
        if (result.isSuccess) {
          stop();
          resolve();
        }
      });
    });
    const url = new URL(fetchPage.mock.calls[0]![0], "https://pos.example");
    expect(url.searchParams.get("from")).toBe("2026-09-27");
    expect(url.searchParams.get("to")).toBe("2026-12-25");
  });

  it("keeps a range apart from a single day", () => {
    const base = { tenantId: "t", userId: "u", branchId: "b", kind: "invoices" as const };
    const day = documentQueryOptions({ ...base, date: "2026-12-25" }).queryKey;
    const range = documentQueryOptions({ ...base, date: "2026-09-27", to: "2026-12-25" }).queryKey;
    expect(JSON.stringify(day)).not.toBe(JSON.stringify(range));
  });
});
