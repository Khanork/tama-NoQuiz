import { describe, expect, it } from "vitest";
import { resolveShadowProgression } from "@/services/shadow-progression";

describe("resolveShadowProgression", () => {
  it("holds the current turn for the learner after reviewing a practice attempt", () => {
    expect(
      resolveShadowProgression(
        { currentPairIndex: 1, phase: "transcribing" },
        "attempt-reviewed",
        3
      )
    ).toEqual({ currentPairIndex: 1, phase: "result" });
  });

  it("advances a reviewed practice turn only on explicit continue", () => {
    expect(
      resolveShadowProgression(
        { currentPairIndex: 1, phase: "result" },
        "continue",
        3
      )
    ).toEqual({ currentPairIndex: 2, phase: "playing" });

    expect(
      resolveShadowProgression(
        { currentPairIndex: 1, phase: "waiting" },
        "continue",
        3
      )
    ).toEqual({ currentPairIndex: 1, phase: "waiting" });
  });

  it("completes the practice session when continuing the final reviewed turn", () => {
    expect(
      resolveShadowProgression(
        { currentPairIndex: 2, phase: "result" },
        "continue",
        3
      )
    ).toEqual({ currentPairIndex: 2, phase: "complete" });
  });
});
