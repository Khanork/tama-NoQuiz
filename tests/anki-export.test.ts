import { describe, expect, it } from "vitest";
import { formatAnkiTsv } from "@/services/anki-export";

describe("formatAnkiTsv", () => {
  it("outputs Anki headers and tab-separated rows with sanitized whitespace", () => {
    const tsv = formatAnkiTsv([
      {
        word: "予約",
        reading: "よやく",
        meaning: "reservation\tbooking",
        example: "レストランを予約しました。\n二人です。",
      },
      {
        word: "会計",
        reading: "かいけい",
        meaning: "bill / check",
        example: "お会計をお願いします。",
      },
    ]);

    const lines = tsv.trimEnd().split("\n");
    expect(lines[0]).toBe("#separator:tab");
    expect(lines[1]).toBe("#html:false");
    expect(lines[2]).toBe("#columns:Front\tBack\tReading\tExample\tTags");
    expect(lines[3]).toBe("#tags column:5");
    expect(lines[4]).toBe(
      "予約\treservation booking\tよやく\tレストランを予約しました。 二人です。\ttama"
    );
    expect(lines[5]).toBe("会計\tbill / check\tかいけい\tお会計をお願いします。\ttama");
  });

  it("handles empty vocabulary arrays without crashing", () => {
    const tsv = formatAnkiTsv([]);
    expect(tsv.trimEnd().split("\n")).toHaveLength(4);
  });
});
