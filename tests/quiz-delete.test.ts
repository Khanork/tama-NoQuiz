import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMockBrowserStorage } from "./helpers/browser-env";

const executeMock = vi.fn();
const selectMock = vi.fn();

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: vi.fn(async () => ({
      execute: executeMock,
      select: selectMock,
    })),
  },
}));

import { deleteAllQuizzes, deleteQuiz } from "@/services/storage";

describe("quiz history deletion storage helpers", () => {
  beforeEach(() => {
    installMockBrowserStorage();
    localStorage.setItem("tama_sqlite_migrated", "1");
    executeMock.mockReset();
    selectMock.mockReset();
  });

  it("deletes a single quiz by id and returns whether a row was removed", async () => {
    executeMock.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql === "DELETE FROM quizzes WHERE id = $1") {
        return { rowsAffected: params?.[0] === "quiz-123" ? 1 : 0 };
      }
      return { rowsAffected: 0 };
    });

    await expect(deleteQuiz("quiz-123")).resolves.toBe(true);
    expect(executeMock).toHaveBeenCalledWith("DELETE FROM quizzes WHERE id = $1", ["quiz-123"]);

    await expect(deleteQuiz("missing-quiz")).resolves.toBe(false);
  });

  it("deletes all quizzes and returns deleted count", async () => {
    executeMock.mockImplementation(async (sql: string) => {
      if (sql === "DELETE FROM quizzes") {
        return { rowsAffected: 4 };
      }
      return { rowsAffected: 0 };
    });

    await expect(deleteAllQuizzes()).resolves.toBe(4);
    expect(executeMock).toHaveBeenCalledWith("DELETE FROM quizzes");
  });
});
