import { describe, expect, test } from "bun:test";
import { evaluateQuorum } from "../src/quorum/quorum.ts";
import { confirmStep } from "../src/confirm/confirm-window.ts";
import type { Observation, ResultStatus } from "../src/domain/types.ts";
import { canTransition, stateForResult } from "../src/match-state/match-state.ts";

const SRC = ["a", "b", "c"] as const;
const F = "fb:EPL:2026-12-06:tottenham:arsenal";
const t = (min: number) => new Date(Date.UTC(2026, 11, 6, 18, min));
const ob = (source: string, hs: number | null, as: number | null, min: number, status: ResultStatus = "final"): Observation => ({
  fixtureId: F, source, homeScore: hs, awayScore: as, status, seenAt: t(min),
});

describe("quorum 2-of-3 (B§3)", () => {
  test("two matching sources reach quorum at the second report", () => {
    const q = evaluateQuorum([ob("a", 1, 1, 0), ob("c", 2, 1, 1), ob("b", 1, 1, 3)], SRC);
    expect(q.kind).toBe("quorum");
    if (q.kind !== "quorum") return;
    expect(q.outcome).toEqual({ homeScore: 1, awayScore: 1, status: "final" });
    expect(q.quorumAt).toEqual(t(3));
    expect(q.dissenting).toEqual(["c"]);
  });

  test("one report, or two disagreeing, is pending", () => {
    expect(evaluateQuorum([ob("a", 1, 1, 0)], SRC).kind).toBe("pending");
    expect(evaluateQuorum([ob("a", 1, 1, 0), ob("b", 1, 2, 0)], SRC).kind).toBe("pending");
  });

  test("three disagreeing sources → HOLD", () => {
    expect(evaluateQuorum([ob("a", 1, 1, 0), ob("b", 1, 2, 0), ob("c", 0, 0, 0)], SRC).kind).toBe("hold");
  });

  test("status must match too", () => {
    const q = evaluateQuorum([ob("a", 1, 1, 0, "final"), ob("b", 1, 1, 0, "final_aet"), ob("c", 1, 1, 0, "final_pens_home")], SRC);
    expect(q.kind).toBe("hold");
  });

  test("only the latest report per source counts; unknown sources ignored", () => {
    const q = evaluateQuorum([ob("a", 1, 0, 0), ob("a", 1, 1, 5), ob("b", 1, 1, 6), ob("zzz", 1, 0, 0)], SRC);
    expect(q.kind).toBe("quorum");
    if (q.kind === "quorum") expect(q.outcome.awayScore).toBe(1);
  });

  test("fewer than 3 configured sources is refused", () => {
    expect(() => evaluateQuorum([], ["a", "b"])).toThrow();
  });
});

describe("confirm window 10 min (B§3)", () => {
  const q = evaluateQuorum([ob("a", 2, 1, 0), ob("b", 2, 1, 2)], SRC);
  test("quorum is recorded, then applied exactly 10 minutes later", () => {
    const rec = confirmStep(q, null, t(2));
    expect(rec.kind).toBe("record");
    const stored = { outcome: { homeScore: 2, awayScore: 1, status: "final" as const }, quorumAt: t(2), appliedAt: null };
    expect(confirmStep(q, stored, new Date(t(12).getTime() - 1)).kind).toBe("waiting");
    expect(confirmStep(q, stored, t(12)).kind).toBe("apply");
    expect(confirmStep(q, { ...stored, appliedAt: t(12) }, t(30)).kind).toBe("none");
  });

  test("a correction inside the window restarts it", () => {
    const stored = { outcome: { homeScore: 2, awayScore: 1, status: "final" as const }, quorumAt: t(2), appliedAt: null };
    const q2 = evaluateQuorum([ob("a", 2, 2, 5), ob("b", 2, 2, 6), ob("c", 2, 1, 1)], SRC);
    const a = confirmStep(q2, stored, t(6));
    expect(a).toMatchObject({ kind: "record", quorumAt: t(6) });
    expect((a as { audit?: string }).audit).toBeUndefined();
  });

  test("a later official change is a normal update with an audit note", () => {
    const stored = { outcome: { homeScore: 2, awayScore: 1, status: "final" as const }, quorumAt: t(2), appliedAt: t(12) };
    const q3 = evaluateQuorum([ob("a", 0, 3, 600, "awarded"), ob("b", 0, 3, 601, "awarded")], SRC);
    const a = confirmStep(q3, stored, t(601));
    expect(a.kind).toBe("record");
    expect((a as { audit?: string }).audit).toContain("official change");
  });
});

describe("match-state (B§1)", () => {
  test("result statuses map onto the five states", () => {
    expect(stateForResult("final_pens_home")).toBe("final");
    expect(stateForResult("postponed")).toBe("abandoned");
    expect(stateForResult("awarded")).toBe("awarded");
    expect(canTransition("abandoned", "final")).toBe(true);
    expect(canTransition("final", "scheduled")).toBe(false);
  });
});
