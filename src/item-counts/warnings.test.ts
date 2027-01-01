import { expect, it } from "vitest";
import { afterOrder, isRunningLow, levelOf, sellableOf, type ItemCount } from "./types";
import { countWarning, lowCounts, newWarnings, warningLine } from "./warnings";

const count = (
  id: string,
  quantity: number,
  items: [string, number][],
  since = "1",
): ItemCount => ({
  id,
  kind: "FOOD",
  name: id,
  quantity,
  lowBelow: null,
  warnBelow: 5,
  level: levelOf(quantity, 5),
  levelSince: since,
  version: 1,
  updatedAt: "1",
  items: items.map(([menuItemId, unitsPerSale]) => ({
    menuItemId,
    name: menuItemId,
    unitsPerSale,
  })),
});

it("pops up once when an item runs low, again when it sells out, and again after a top-up", () => {
  let seen = {};
  const look = (rows: ItemCount[]) => {
    const result = newWarnings(lowCounts(rows), seen);
    seen = result.now;
    return result.fresh;
  };
  const beans = (quantity: number, since: string) =>
    count("Beans", quantity, [["beans", 1]], since);
  expect(look([beans(5, "1")])).toEqual([]);
  expect(look([beans(4, "2")])).toEqual(["Beans"]);
  expect(look([beans(3, "2")])).toEqual([]);
  expect(look([beans(0, "3")])).toEqual(["Beans"]);
  expect(look([beans(25, "4")])).toEqual([]);
  expect(look([beans(4, "5")])).toEqual(["Beans"]);
  expect(countWarning(beans(4, "5"))).toBe("Beans is running low: 4 left");
  expect(countWarning(beans(-1, "5"))).toBe("Beans is sold out");
});

it("limits the order by what shares the pot, before anything is sent", () => {
  const pot = [
    count("Pot", 6, [
      ["plate", 1],
      ["family", 4],
    ]),
    count("Chapati", 40, [["family", 6]]),
  ];
  expect(sellableOf(pot, "plate")).toBe(6);
  expect(sellableOf(pot, "family")).toBe(1);
  const left = afterOrder(pot, { plate: 3 });
  expect(sellableOf(left, "plate")).toBe(3);
  expect(sellableOf(left, "family")).toBe(0);
  expect(sellableOf(left, "soda")).toBeUndefined();
  // Fewer than were already sent gives nothing back until it is saved.
  expect(afterOrder(pot, { plate: -2 })).toEqual(pot);
  expect(isRunningLow([count("Pot", 4, [["plate", 1]])], "plate")).toBe(true);
  expect(isRunningLow(pot, "plate")).toBe(false);
});

it("says everything that ran low in one line", () => {
  const beans = count("Beans", 4, [["beans", 1]]);
  expect(warningLine([beans])).toEqual({ title: "Beans is running low: 4 left", detail: "" });
  expect(warningLine([count("Tusker", 0, [["tusker", 1]]), beans])).toEqual({
    title: "2 items are low or sold out",
    detail: "Tusker sold out, Beans 4",
  });
});
