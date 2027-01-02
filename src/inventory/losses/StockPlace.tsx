import { useState } from "react";
import { BranchField, Field, fieldClass, openStores } from "@/inventory/inventory-ui";
import { amount } from "@/inventory/inventory-words";
import type { InventoryBranchPayload } from "@/inventory/use-inventory-control-centre";

/** Which item, in which store. The branch is asked only when there is a choice. */
export function useStockPlace(branches: readonly InventoryBranchPayload[], startItemId = "") {
  const start = branches.find((branch) =>
    branch.items.some((candidate) => candidate.id === startItemId),
  );
  const first = start ?? branches[0];
  const [branchId, setBranchId] = useState(first?.branchId ?? "");
  const branch = branches.find((row) => row.branchId === branchId);
  const [itemId, setItemId] = useState(start ? startItemId : "");
  const storeFor = (data: InventoryBranchPayload | undefined, id: string) => {
    const stores = openStores(data?.warehouses);
    const usual = data?.items.find((row) => row.id === id)?.default_warehouse_id;
    return (stores.find((store) => store.id === usual) ?? stores[0])?.id ?? "";
  };
  const [storeId, setStoreId] = useState(storeFor(first, start ? startItemId : ""));
  const item = branch?.items.find((row) => row.id === itemId);
  return {
    branchId,
    storeId,
    itemId,
    item,
    stores: openStores(branch?.warehouses),
    setStoreId,
    branchField: (
      <BranchField
        branchIds={branches.map((row) => row.branchId)}
        value={branchId}
        onChange={(next) => {
          setBranchId(next);
          setItemId("");
          setStoreId(
            storeFor(
              branches.find((row) => row.branchId === next),
              "",
            ),
          );
        }}
      />
    ),
    itemField: (
      <Field label="Item">
        <select
          className={fieldClass}
          value={itemId}
          onChange={(event) => {
            setItemId(event.target.value);
            setStoreId(storeFor(branch, event.target.value));
          }}
        >
          <option value="">Choose</option>
          {(branch?.items ?? []).map((row) => (
            <option key={row.id} value={row.id}>
              {row.name} · {amount(row.quantity_available_minor, row.base_unit_symbol)} in stock
            </option>
          ))}
        </select>
      </Field>
    ),
    storeField: (
      <Field label="Store">
        <select
          className={fieldClass}
          value={storeId}
          onChange={(event) => setStoreId(event.target.value)}
        >
          {openStores(branch?.warehouses).map((row) => (
            <option key={row.id} value={row.id}>
              {row.name}
            </option>
          ))}
        </select>
      </Field>
    ),
  };
}
