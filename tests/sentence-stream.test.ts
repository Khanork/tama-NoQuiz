import { describe, expect, it } from "vitest";
import {
  SentenceStreamSplitter,
  isSpeakableSentence,
  splitSentencesForTTS,
} from "@/lib/sentence-stream";

describe("sentence-stream.ts", () => {
  it("emits Japanese sentences incrementally as SSE tokens arrive", () => {
    const splitter = new SentenceStreamSplitter();

    expect(splitter.push("漫画が趣味")).toEqual([]);
    expect(splitter.push("なんですね。私も")).toEqual(["漫画が趣味なんですね。"]);
    expect(splitter.push("漫画が好きです！")).toEqual(["私も漫画が好きです！"]);
    expect(splitter.push("どんなお話ですか？")).toEqual(["どんなお話ですか？"]);
    expect(splitter.push("面白いですか")).toEqual([]);
    expect(splitter.flush()).toEqual(["面白いですか"]);
  });

  it("keeps repeated punctuation and closing quotes attached without splitting decimals", () => {
    expect(splitSentencesForTTS("「すごい！？」と驚きました。ver 2.5です。")).toEqual([
      "「すごい！？」",
      "と驚きました。",
      "ver 2.5です。",
    ]);
  });

  it("ignores stray closing quotes or punctuation-only chunks across token boundaries", () => {
    const splitter = new SentenceStreamSplitter();

    expect(splitter.push("「こんにちは。")).toEqual(["「こんにちは。"]);
    expect(splitter.push("」")).toEqual([]);
    expect(splitter.push("元気ですか？")).toEqual(["元気ですか？"]);
    expect(splitter.push("！")).toEqual([]);
    expect(splitter.flush()).toEqual([]);
  });

  it("splits on blank lines when sentences lack ending punctuation", () => {
    expect(splitSentencesForTTS("おはようございます\n\n今日はいい天気ですね")).toEqual([
      "おはようございます",
      "今日はいい天気ですね",
    ]);
    expect(isSpeakableSentence("...！？」")).toBe(false);
    expect(isSpeakableSentence("はい")).toBe(true);
  });
});
