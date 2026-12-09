import { describe, expect, it } from "vitest";
import { FeedbackParseError, parseFeedbackResponse } from "@/services/feedback-parser";

describe("parseFeedbackResponse", () => {
  it("parses fenced JSON feedback with preamble text and sanitizes vocabulary examples", () => {
    const raw = `Here is the evaluation:
\`\`\`json
{
  "grammar_points": [
    {
      "issue": "コーヒーを行きます",
      "correction": "コーヒーを注文します",
      "explanation": "Use 注文します when ordering."
    },
    { "issue": "", "correction": "", "explanation": "" }
  ],
  "vocabulary": [
    {
      "word": "注文",
      "reading": "ちゅうもん",
      "meaning": "order",
      "example": "コーヒーを注文しました。(I ordered coffee.)",
      "source_session": "2026-01-01"
    },
    {
      "word": "会計",
      "reading": "かいけい",
      "meaning": "bill",
      "example": "This sentence has untranslated English mixed in 会計",
      "source_session": "2026-01-01"
    }
  ],
  "fluency_notes": ["Natural polite tone", "  "],
  "summary": {
    "topics_covered": ["Ordering drinks"],
    "performance_rating": "excellent",
    "next_session_hint": "Practice asking about menu recommendations"
  }
}
\`\`\``;

    const feedback = parseFeedbackResponse(raw);
    expect(feedback.grammar_points).toHaveLength(1);
    expect(feedback.grammar_points[0].correction).toBe("コーヒーを注文します");

    expect(feedback.vocabulary).toHaveLength(2);
    // Parenthetical English gloss stripped while keeping Japanese sentence intact
    expect(feedback.vocabulary[0].example).toBe("コーヒーを注文しました。");
    // Mixed-language example with bare English dropped completely
    expect(feedback.vocabulary[1].example).toBe("");

    expect(feedback.fluency_notes).toEqual(["Natural polite tone"]);
    expect(feedback.summary.performance_rating).toBe("excellent");
    expect(feedback.summary.topics_covered).toEqual(["Ordering drinks"]);
  });

  it("recovers truncated JSON responses and defaults invalid performance_rating to good", () => {
    const truncated = `{
      "grammar_points": [
        { "issue": "A", "correction": "B", "explanation": "C" }
      ],
      "vocabulary": [
        { "word": "予約", "reading": "よやく", "meaning": "reservation", "example": "予約しました。", "source_session": "" }
      ],
      "fluency_notes": ["Good pace"],
      "summary": {
        "topics_covered": ["Hotel"],
        "performance_rating": "superb",
        "next_session_hint": "Keep practicing`;

    const feedback = parseFeedbackResponse(truncated);
    expect(feedback.grammar_points).toHaveLength(1);
    expect(feedback.vocabulary[0].word).toBe("予約");
    expect(feedback.summary.performance_rating).toBe("good");
  });

  it("throws FeedbackParseError on completely unparseable input", () => {
    expect(() => parseFeedbackResponse("no json anywhere here")).toThrow(FeedbackParseError);
    expect(() => parseFeedbackResponse("")).toThrow(FeedbackParseError);
  });
});
