import { z } from "zod";

const id = z.string().trim().min(1).max(160);
const wholeNumber = z.number().int().min(0).max(100_000);

export const recordCountSchema = z
  .object({
    branchId: id,
    countId: id,
    /** ADD: more are ready. SET: this many are there now. REMOVE: spoiled, given away or eaten. */
    mode: z.enum(["ADD", "SET", "REMOVE"]),
    quantity: wholeNumber,
    note: z.string().trim().max(200).optional(),
    idempotencyKey: z.string().trim().min(8).max(120),
  })
  .strict()
  .refine((value) => value.mode === "SET" || value.quantity > 0, "Enter at least 1.")
  .refine((value) => value.mode !== "REMOVE" || value.note, "Say why they were removed.");

export const saveCountSchema = z
  .object({
    branchId: id,
    id: id.optional(),
    expectedVersion: z.number().int().positive().optional(),
    kind: z.enum(["FOOD", "GOODS"]),
    name: z.string().trim().min(1).max(120),
    lowBelow: wholeNumber.nullable(),
    items: z
      .array(
        z.object({ menuItemId: id, unitsPerSale: z.number().int().min(1).max(1_000) }).strict(),
      )
      .min(1)
      .max(100),
    /** How many are there now, when the count is created. */
    quantity: wholeNumber.optional(),
  })
  .strict();

export const removeCountSchema = z.object({ branchId: id, id }).strict();

export const countSettingsSchema = z
  .object({
    branchId: id,
    foodLowBelow: wholeNumber,
    goodsLowBelow: wholeNumber,
    stopAtZero: z.boolean(),
  })
  .strict();
