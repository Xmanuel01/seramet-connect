import { describe, expect, it } from "vitest";
import { stationConflicts } from "./printer-configuration";

const stations = [
  { code: "BAR", name: "Bar" },
  { code: "MK", name: "Main Kitchen" },
];

describe("stationConflicts", () => {
  it("names the other enabled printer that already prints a station", () => {
    expect(
      stationConflicts(
        { stations: ["BAR"], enabled: true },
        [
          { id: "a", name: "DISPATCH", enabled: true, stations: ["BAR", "Bar"] },
          {
            id: "b",
            name: "KITCHEN",
            enabled: true,
            stations: ["MK", "Main Kitchen", "MAIN KITCHEN"],
          },
        ],
        stations,
      ),
    ).toEqual([{ printer: "DISPATCH", stations: ["Bar"] }]);
  });

  it("matches a station saved under its name and ignores the printer being edited", () => {
    expect(
      stationConflicts(
        { id: "b", stations: ["MK"], enabled: true },
        [
          { id: "a", name: "PASS", enabled: true, stations: ["MAIN KITCHEN"] },
          { id: "b", name: "KITCHEN", enabled: true, stations: ["MK"] },
        ],
        stations,
      ),
    ).toEqual([{ printer: "PASS", stations: ["Main Kitchen"] }]);
  });

  it("does not warn about disabled printers or a disabled draft", () => {
    const others = [{ id: "a", name: "DISPATCH", enabled: false, stations: ["BAR"] }];
    expect(stationConflicts({ stations: ["BAR"], enabled: true }, others, stations)).toEqual([]);
    expect(
      stationConflicts(
        { stations: ["BAR"], enabled: false },
        [{ ...others[0], enabled: true }],
        stations,
      ),
    ).toEqual([]);
  });
});
