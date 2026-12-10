/**
 * Shared JSON Schemas for Tama structured-output evaluation.
 * Mirrors `FEEDBACK_RESPONSE_SCHEMA` in src/services/claude.ts
 * and the Sensei quiz structure in src/services/sensei.ts.
 */

export const FEEDBACK_SCHEMA = {
  name: "tama_session_feedback",
  schema: {
    type: "object",
    properties: {
      grammar_points: {
        type: "array",
        items: {
          type: "object",
          properties: {
            issue: { type: "string" },
            correction: { type: "string" },
            explanation: { type: "string" },
          },
          required: ["issue", "correction", "explanation"],
          additionalProperties: false,
        },
      },
      vocabulary: {
        type: "array",
        items: {
          type: "object",
          properties: {
            word: { type: "string" },
            reading: { type: "string" },
            meaning: { type: "string" },
            example: { type: "string" },
            source_session: { type: "string" },
          },
          required: ["word", "reading", "meaning", "example", "source_session"],
          additionalProperties: false,
        },
      },
      fluency_notes: {
        type: "array",
        items: { type: "string" },
      },
      summary: {
        type: "object",
        properties: {
          topics_covered: {
            type: "array",
            items: { type: "string" },
          },
          performance_rating: {
            type: "string",
            enum: ["needs_work", "good", "excellent"],
          },
          next_session_hint: { type: "string" },
        },
        required: ["topics_covered", "performance_rating", "next_session_hint"],
        additionalProperties: false,
      },
    },
    required: ["grammar_points", "vocabulary", "fluency_notes", "summary"],
    additionalProperties: false,
  },
};

export const QUIZ_SCHEMA = {
  name: "tama_sensei_quiz",
  schema: {
    type: "object",
    properties: {
      reply: { type: "string" },
      quiz: {
        type: "object",
        properties: {
          title: { type: "string" },
          instructions: { type: "string" },
          questions: {
            type: "array",
            minItems: 3,
            maxItems: 6,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                type: {
                  type: "string",
                  enum: ["multiple_choice", "fill_blank", "dropdown"],
                },
                prompt: { type: "string" },
                options: {
                  type: "array",
                  items: { type: "string" },
                },
                correctAnswer: { type: "string" },
                explanation: { type: "string" },
              },
              required: ["id", "type", "prompt", "options", "correctAnswer", "explanation"],
              additionalProperties: false,
            },
          },
        },
        required: ["title", "instructions", "questions"],
        additionalProperties: false,
      },
    },
    required: ["reply", "quiz"],
    additionalProperties: false,
  },
};

export const SCHEMAS_BY_NAME = {
  feedback: FEEDBACK_SCHEMA,
  quiz: QUIZ_SCHEMA,
};
