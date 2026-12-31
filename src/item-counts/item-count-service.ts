import type { z } from "zod";
import { authorizeBranchRead, type ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { updateCountStatement, warnBelowSql } from "@/item-counts/sale-counts";
import type {
  countSettingsSchema,
  recordCountSchema,
  removeCountSchema,
  saveCountSchema,
} from "@/item-counts/schemas";
import {
  defaultItemCountSettings,
  levelOf,
  type CountableItem,
  type ItemCount,
  type ItemCountKind,
  type ItemCountMovement,
  type ItemCountRights,
  type ItemCountSettings,
} from "@/item-counts/types";
import type { D1Database } from "@/server/database/d1";
import { ServerOperationError } from "@/server/errors";

type CountRow = {
  id: string;
  kind: ItemCountKind;
  name: string;
  quantity: number;
  low_below: number | null;
  warn_below: number;
  level_since: string;
  version: number;
  updated_at: string;
};

const refuse = (message: string, status = 400): never => {
  throw new ServerOperationError(
    status === 409 ? "CONFLICT" : status === 403 ? "PERMISSION_DENIED" : "VALIDATION_FAILED",
    status,
    message,
  );
};

/** Portions of cooked food and bought goods, counted per branch. See docs/ITEM_COUNTS.md. */
export class ItemCountService {
  constructor(
    private readonly db: D1Database,
    private readonly actor: ServerActor,
  ) {}

  /** Everyone at the branch may see the counts: the till, the kitchen and the warnings use them. */
  async list(
    branchId: string,
  ): Promise<{ counts: ItemCount[]; settings: ItemCountSettings; may: ItemCountRights }> {
    authorizeBranchRead(this.actor, this.actor.tenantId, branchId);
    const { tenantId } = this.actor;
    const [counts, items, settings] = await Promise.all([
      this.db
        .prepare(
          `SELECT c.id,c.kind,c.name,c.quantity,c.low_below,${warnBelowSql} AS warn_below,
                  c.level_since,c.version,c.updated_at
           FROM item_counts c
           LEFT JOIN item_count_settings s ON s.tenant_id=c.tenant_id AND s.branch_id=c.branch_id
           WHERE c.tenant_id=? AND c.branch_id=? AND c.active=1 ORDER BY c.name`,
        )
        .bind(tenantId, branchId)
        .all<CountRow>(),
      this.db
        .prepare(
          `SELECT i.count_id,i.menu_item_id,i.units_per_sale,m.name FROM item_count_items i
           JOIN item_counts c ON c.tenant_id=i.tenant_id AND c.id=i.count_id
           JOIN menu_catalog_items m ON m.tenant_id=i.tenant_id AND m.id=i.menu_item_id
           WHERE i.tenant_id=? AND c.branch_id=? AND c.active=1 ORDER BY m.name`,
        )
        .bind(tenantId, branchId)
        .all<{ count_id: string; menu_item_id: string; units_per_sale: number; name: string }>(),
      this.settings(branchId),
    ]);
    const linked = new Map<string, ItemCount["items"]>();
    for (const row of items.results ?? [])
      linked.set(row.count_id, [
        ...(linked.get(row.count_id) ?? []),
        { menuItemId: row.menu_item_id, name: row.name, unitsPerSale: Number(row.units_per_sale) },
      ]);
    return {
      counts: (counts.results ?? []).map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        quantity: Number(row.quantity),
        lowBelow: row.low_below === null ? null : Number(row.low_below),
        warnBelow: Number(row.warn_below),
        level: levelOf(Number(row.quantity), Number(row.warn_below)),
        levelSince: row.level_since,
        version: Number(row.version),
        updatedAt: row.updated_at,
        items: linked.get(row.id) ?? [],
      })),
      settings,
      may: this.rights(),
    };
  }

  /** The branch's menu, for choosing which items a count covers. */
  async menu(branchId: string): Promise<CountableItem[]> {
    authorizeBranchRead(this.actor, this.actor.tenantId, branchId);
    const rows = await this.db
      .prepare(
        `SELECT m.id,m.name,m.category_code,st.station_type FROM menu_catalog_items m
         JOIN menu_item_branch_settings b ON b.tenant_id=m.tenant_id AND b.menu_item_id=m.id
           AND b.branch_id=?
         LEFT JOIN stations st ON st.tenant_id=m.tenant_id
           AND st.id=COALESCE(b.station_id,m.station_id)
         WHERE m.tenant_id=? AND m.active=1 AND m.sellable=1 ORDER BY m.name LIMIT 5000`,
      )
      .bind(branchId, this.actor.tenantId)
      .all<{ id: string; name: string; category_code: string; station_type: string | null }>();
    return (rows.results ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      category: row.category_code,
      fromKitchen: !["BAR", "COFFEE"].includes(row.station_type ?? "KITCHEN"),
    }));
  }

  async history(branchId: string, countId: string): Promise<ItemCountMovement[]> {
    authorizeBranchRead(this.actor, this.actor.tenantId, branchId);
    const rows = await this.db
      .prepare(
        `SELECT m.id,m.reason,m.quantity_change,m.quantity_after,m.order_id,m.note,m.actor_name,
                m.created_at
         FROM item_count_movements m
         JOIN item_counts c ON c.tenant_id=m.tenant_id AND c.id=m.count_id
         WHERE m.tenant_id=? AND m.count_id=? AND c.branch_id=?
         ORDER BY m.created_at DESC,m.id LIMIT 50`,
      )
      .bind(this.actor.tenantId, countId, branchId)
      .all<{
        id: string;
        reason: ItemCountMovement["reason"];
        quantity_change: number;
        quantity_after: number;
        order_id: string | null;
        note: string | null;
        actor_name: string;
        created_at: string;
      }>();
    return (rows.results ?? []).map((row) => ({
      id: row.id,
      reason: row.reason,
      change: Number(row.quantity_change),
      after: Number(row.quantity_after),
      orderId: row.order_id,
      note: row.note,
      actorName: row.actor_name,
      createdAt: row.created_at,
    }));
  }

  /** The number of portions or goods, entered by someone allowed to. Safe to send twice. */
  async record(input: z.infer<typeof recordCountSchema>) {
    authorizeBranchRead(this.actor, this.actor.tenantId, input.branchId);
    const { tenantId } = this.actor;
    return this.atomic(async (db) => {
      const count = await this.require(db, input.branchId, input.countId);
      this.requireKind(count.kind, "record");
      const repeated = await db
        .prepare(
          "SELECT id FROM item_count_movements WHERE tenant_id=? AND count_id=? AND idempotency_key=?",
        )
        .bind(tenantId, count.id, input.idempotencyKey)
        .first<{ id: string }>();
      if (repeated) return;
      const held = Number(count.quantity);
      const change =
        input.mode === "ADD"
          ? input.quantity
          : input.mode === "SET"
            ? input.quantity - held
            : -input.quantity;
      if (input.mode === "REMOVE" && input.quantity > held)
        refuse(`There are only ${Math.max(0, held)} of ${count.name}.`);
      const stamp = new Date().toISOString();
      await db.batch([
        updateCountStatement(db, {
          tenantId,
          countId: count.id,
          change,
          warnBelow: Number(count.warn_below),
          stamp,
        }),
        db
          .prepare(
            `INSERT INTO item_count_movements
              (tenant_id,id,count_id,reason,quantity_change,quantity_after,note,actor_id,actor_name,
               idempotency_key,created_at)
             SELECT tenant_id,?,id,?,?,quantity,?,?,?,?,? FROM item_counts WHERE tenant_id=? AND id=?`,
          )
          .bind(
            crypto.randomUUID(),
            { ADD: "ADDED", SET: "COUNTED", REMOVE: "REMOVED" }[input.mode],
            change,
            input.note || null,
            this.actor.id,
            this.actor.name,
            input.idempotencyKey,
            stamp,
            tenantId,
            count.id,
          ),
      ]);
    });
  }

  /** Creates a count or changes its name, warning level and the menu items that take from it. */
  async save(input: z.infer<typeof saveCountSchema>): Promise<string> {
    authorizeBranchRead(this.actor, this.actor.tenantId, input.branchId);
    this.requireKind(input.kind, "manage");
    const { tenantId } = this.actor;
    const ids = [...new Set(input.items.map((item) => item.menuItemId))];
    if (ids.length !== input.items.length) refuse("Choose each menu item once.");
    return this.atomic(async (db) => {
      const known = await db
        .prepare(
          `SELECT m.id FROM menu_catalog_items m
           JOIN menu_item_branch_settings b ON b.tenant_id=m.tenant_id AND b.menu_item_id=m.id
             AND b.branch_id=?
           WHERE m.tenant_id=? AND m.active=1
             AND m.id IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
        )
        .bind(input.branchId, tenantId, JSON.stringify(ids))
        .all<{ id: string }>();
      if ((known.results ?? []).length !== ids.length)
        refuse("One of these items is no longer on this branch's menu.");
      const sameName = await db
        .prepare(
          `SELECT id FROM item_counts WHERE tenant_id=? AND branch_id=? AND active=1
             AND LOWER(name)=LOWER(?) AND id<>?`,
        )
        .bind(tenantId, input.branchId, input.name, input.id ?? "")
        .first<{ id: string }>();
      if (sameName) refuse(`${input.name} is already counted. Open it to change it.`);
      const settings = await this.settings(input.branchId, db);
      const warnBelow =
        input.lowBelow ?? (input.kind === "FOOD" ? settings.foodLowBelow : settings.goodsLowBelow);
      const stamp = new Date().toISOString();
      const existing = input.id ? await this.require(db, input.branchId, input.id) : undefined;
      if (existing && existing.kind !== input.kind) refuse("A count cannot change its type.");
      if (existing && input.expectedVersion === undefined) refuse("Open the count again first.");
      const countId = existing?.id ?? crypto.randomUUID();
      if (existing) {
        const level = levelOf(Number(existing.quantity), warnBelow);
        const updated = await db
          .prepare(
            `UPDATE item_counts SET name=?,low_below=?,
               level_since=CASE WHEN level<>? THEN ? ELSE level_since END,level=?,
               version=version+1,updated_at=?
             WHERE tenant_id=? AND id=? AND version=? RETURNING id`,
          )
          .bind(
            input.name,
            input.lowBelow,
            level,
            stamp,
            level,
            stamp,
            tenantId,
            countId,
            input.expectedVersion!,
          )
          .first<{ id: string }>();
        if (!updated) refuse("This count just changed. Open it again to see the new number.", 409);
      }
      const quantity = existing ? undefined : (input.quantity ?? 0);
      await db.batch([
        ...(quantity === undefined
          ? []
          : [
              db
                .prepare(
                  `INSERT INTO item_counts
                    (tenant_id,id,branch_id,kind,name,quantity,low_below,level,level_since,
                     created_by,created_at,updated_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                )
                .bind(
                  tenantId,
                  countId,
                  input.branchId,
                  input.kind,
                  input.name,
                  quantity,
                  input.lowBelow,
                  levelOf(quantity, warnBelow),
                  stamp,
                  this.actor.id,
                  stamp,
                  stamp,
                ),
              db
                .prepare(
                  `INSERT INTO item_count_movements
                    (tenant_id,id,count_id,reason,quantity_change,quantity_after,actor_id,
                     actor_name,idempotency_key,created_at)
                   VALUES (?,?,?,'COUNTED',?,?,?,?,?,?)`,
                )
                .bind(
                  tenantId,
                  crypto.randomUUID(),
                  countId,
                  quantity,
                  quantity,
                  this.actor.id,
                  this.actor.name,
                  `created:${countId}`,
                  stamp,
                ),
            ]),
        db
          .prepare("DELETE FROM item_count_items WHERE tenant_id=? AND count_id=?")
          .bind(tenantId, countId),
        ...input.items.map((item) =>
          db
            .prepare(
              "INSERT INTO item_count_items (tenant_id,count_id,menu_item_id,units_per_sale) VALUES (?,?,?,?)",
            )
            .bind(tenantId, countId, item.menuItemId, item.unitsPerSale),
        ),
      ]);
      return countId;
    });
  }

  /** Stops counting. Its items are no longer limited; the history stays. */
  async remove(input: z.infer<typeof removeCountSchema>) {
    authorizeBranchRead(this.actor, this.actor.tenantId, input.branchId);
    const count = await this.require(this.db, input.branchId, input.id);
    this.requireKind(count.kind, "manage");
    await this.db
      .prepare(
        "UPDATE item_counts SET active=0,version=version+1,updated_at=? WHERE tenant_id=? AND id=?",
      )
      .bind(new Date().toISOString(), this.actor.tenantId, count.id)
      .run();
  }

  async saveSettings(input: z.infer<typeof countSettingsSchema>) {
    authorizeBranchRead(this.actor, this.actor.tenantId, input.branchId);
    if (!this.rights().manage) refuse("You can't change these settings.", 403);
    const stamp = new Date().toISOString();
    const { tenantId } = this.actor;
    const level = (warn: string) =>
      `CASE WHEN quantity<=0 THEN 'OUT' WHEN quantity<${warn} THEN 'LOW' ELSE 'OK' END`;
    const warn =
      "COALESCE(low_below,CASE WHEN kind='FOOD' THEN CAST(? AS INTEGER) ELSE CAST(? AS INTEGER) END)";
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO item_count_settings
            (tenant_id,branch_id,food_low_below,goods_low_below,stop_at_zero,updated_by,updated_at)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(tenant_id,branch_id) DO UPDATE SET
             food_low_below=excluded.food_low_below,goods_low_below=excluded.goods_low_below,
             stop_at_zero=excluded.stop_at_zero,updated_by=excluded.updated_by,
             updated_at=excluded.updated_at`,
        )
        .bind(
          tenantId,
          input.branchId,
          input.foodLowBelow,
          input.goodsLowBelow,
          input.stopAtZero ? 1 : 0,
          this.actor.id,
          stamp,
        ),
      this.db
        .prepare(
          `UPDATE item_counts SET
             level_since=CASE WHEN level<>${level(warn)} THEN ? ELSE level_since END,
             level=${level(warn)}
           WHERE tenant_id=? AND branch_id=?`,
        )
        .bind(
          input.foodLowBelow,
          input.goodsLowBelow,
          stamp,
          input.foodLowBelow,
          input.goodsLowBelow,
          tenantId,
          input.branchId,
        ),
    ]);
  }

  private async settings(branchId: string, db = this.db): Promise<ItemCountSettings> {
    const row = await db
      .prepare(
        `SELECT food_low_below,goods_low_below,stop_at_zero FROM item_count_settings
         WHERE tenant_id=? AND branch_id=?`,
      )
      .bind(this.actor.tenantId, branchId)
      .first<{ food_low_below: number; goods_low_below: number; stop_at_zero: number }>();
    return row
      ? {
          foodLowBelow: Number(row.food_low_below),
          goodsLowBelow: Number(row.goods_low_below),
          stopAtZero: Number(row.stop_at_zero) === 1,
        }
      : defaultItemCountSettings;
  }

  private async require(db: D1Database, branchId: string, countId: string) {
    const row = await db
      .prepare(
        `SELECT c.id,c.kind,c.name,c.quantity,c.version,${warnBelowSql} AS warn_below
         FROM item_counts c
         LEFT JOIN item_count_settings s ON s.tenant_id=c.tenant_id AND s.branch_id=c.branch_id
         WHERE c.tenant_id=? AND c.branch_id=? AND c.id=? AND c.active=1`,
      )
      .bind(this.actor.tenantId, branchId, countId)
      .first<Pick<CountRow, "id" | "kind" | "name" | "quantity" | "version" | "warn_below">>();
    return row ?? refuse("This item is no longer counted. Refresh the page.", 409);
  }

  private rights() {
    const has = (code: string) => this.actor.permissions.includes(code as never);
    return {
      recordFood: has(permissions.kitchenPortionsRecord),
      recordGoods: has(permissions.inventoryAdjust),
      manage: has(permissions.inventoryAdjust),
    };
  }

  private requireKind(kind: ItemCountKind, right: "record" | "manage") {
    const may = this.rights();
    const allowed =
      right === "manage" ? may.manage : kind === "FOOD" ? may.recordFood : may.recordGoods;
    if (!allowed)
      refuse(
        kind === "FOOD"
          ? "You can't change portions. Ask a manager to give your role this."
          : "You can't change stock. Ask a manager to give your role this.",
        403,
      );
  }

  private atomic<T>(operation: (db: D1Database) => Promise<T>): Promise<T> {
    if (!this.db.transaction)
      throw new ServerOperationError("DATABASE_UNAVAILABLE", 503, "Counts can't be saved now.");
    return this.db.transaction(operation);
  }
}
