import { describe, expect, it } from "vitest";
import { setupSections, type SetupStage } from "@/onboarding/types";
import {
  journeyStepFor,
  setupJourney,
  setupJourneyProgress,
  setupSectionNames,
} from "@/onboarding/setup-journey";

const stage = (section: SetupStage["section"], status: SetupStage["status"], blockers = 0) =>
  ({
    section,
    label: section,
    status,
    readinessStatus: "READY",
    progressBps: 0,
    weightBps: 100,
    blockers,
    warnings: 0,
    evidence: {},
  }) satisfies SetupStage;

describe("setup journey", () => {
  it("has ten steps that hold every Setup Centre section exactly once", () => {
    expect(setupJourney).toHaveLength(10);
    const held = setupJourney.flatMap((step) => [...step.sections]);
    expect([...held].sort()).toEqual([...setupSections].sort());
    expect(new Set(held).size).toBe(held.length);
    for (const section of setupSections) {
      expect(setupSectionNames[section]).toBeTruthy();
      expect(journeyStepFor(section).sections).toContain(section);
    }
  });

  it("marks a step done only when all of its sections are, and points at the next one", () => {
    const progress = setupJourneyProgress([
      stage("BUSINESS_PROFILE", "COMPLETE"),
      stage("BRANCHES", "READY"),
      stage("USERS_ROLES", "COMPLETE"),
      stage("MENU", "COMPLETE"),
      stage("RECIPES_UOM", "IN_PROGRESS"),
      stage("TAX_SERVICE", "BLOCKED", 2),
    ]);
    const state = Object.fromEntries(progress.steps.map((step) => [step.key, step.state]));
    expect(state).toMatchObject({
      business: "DONE",
      branches: "DONE",
      team: "DONE",
      menu: "IN_PROGRESS",
      stock: "NOT_STARTED",
      taxes: "BLOCKED",
    });
    expect(progress.done).toBe(3);
    expect(progress.next?.key).toBe("menu");
    expect(progress.steps.find((step) => step.key === "taxes")?.blockers).toBe(2);
  });

  it("has nothing next once every step is done", () => {
    const progress = setupJourneyProgress(
      setupSections.map((section) => stage(section, "COMPLETE")),
    );
    expect(progress.done).toBe(10);
    expect(progress.next).toBeUndefined();
  });
});
