import { describe, expect, it } from "vitest";
import {
  computePitchPattern,
  splitIntoPitchMorae,
} from "@/lib/pitch-accent";
import { lookupSentencePitchAccents } from "@/services/japanese";

describe("pitch-accent helpers (3B.1)", () => {
  it("splits Japanese readings into morae with small yoon combined and sokuon/choonpu kept separate", () => {
    expect(splitIntoPitchMorae("はし")).toEqual(["は", "し"]);
    expect(splitIntoPitchMorae("しゃかい")).toEqual(["しゃ", "か", "い"]);
    expect(splitIntoPitchMorae("きょう")).toEqual(["きょ", "う"]);
    expect(splitIntoPitchMorae("がっこう")).toEqual(["が", "っ", "こ", "う"]);
    expect(splitIntoPitchMorae("コーヒー")).toEqual(["コ", "ー", "ヒ", "ー"]);
    expect(splitIntoPitchMorae("")).toEqual([]);
  });

  it("distinguishes the classic はし minimal triplet (端[0], 箸[1], 橋[2])", () => {
    const hashiEdge = computePitchPattern("はし", 0);
    expect(hashiEdge).toEqual({
      morae: ["は", "し"],
      downstep: 0,
      category: "heiban",
      levels: [false, true],
      particleHigh: true,
      dropAfterIndex: null,
    });

    const hashiChopsticks = computePitchPattern("はし", 1);
    expect(hashiChopsticks).toEqual({
      morae: ["は", "し"],
      downstep: 1,
      category: "atamadaka",
      levels: [true, false],
      particleHigh: false,
      dropAfterIndex: 0,
    });

    const hashiBridge = computePitchPattern("はし", 2);
    expect(hashiBridge).toEqual({
      morae: ["は", "し"],
      downstep: 2,
      category: "odaka",
      levels: [false, true],
      particleHigh: false,
      dropAfterIndex: 1,
    });
  });

  it("computes nakadaka, atamadaka with digraphs, katakana loanwords, and 1-mora words", () => {
    const taberu = computePitchPattern("たべる", 2);
    expect(taberu?.category).toBe("nakadaka");
    expect(taberu?.levels).toEqual([false, true, false]);
    expect(taberu?.dropAfterIndex).toBe(1);
    expect(taberu?.particleHigh).toBe(false);

    const shakai = computePitchPattern("しゃかい", 1);
    expect(shakai?.morae).toEqual(["しゃ", "か", "い"]);
    expect(shakai?.category).toBe("atamadaka");
    expect(shakai?.levels).toEqual([true, false, false]);

    const coffee = computePitchPattern("コーヒー", 3);
    expect(coffee?.category).toBe("nakadaka");
    expect(coffee?.levels).toEqual([false, true, true, false]);

    const kiHeiban = computePitchPattern("き", 0);
    expect(kiHeiban?.category).toBe("heiban");
    expect(kiHeiban?.levels).toEqual([false]);
    expect(kiHeiban?.particleHigh).toBe(true);

    const kiAtamadaka = computePitchPattern("き", 1);
    expect(kiAtamadaka?.category).toBe("atamadaka");
    expect(kiAtamadaka?.levels).toEqual([true]);
    expect(kiAtamadaka?.particleHigh).toBe(false);
  });

  it("rejects out-of-range or non-integer downsteps cleanly", () => {
    expect(computePitchPattern("はし", -1)).toBeNull();
    expect(computePitchPattern("はし", 3)).toBeNull();
    expect(computePitchPattern("はし", 1.5)).toBeNull();
    expect(computePitchPattern("", 0)).toBeNull();
  });

  it("returns empty array safely for lookupSentencePitchAccents outside Tauri runtime", async () => {
    expect(await lookupSentencePitchAccents("雨の日に橋を渡る")).toEqual([]);
  });
});
