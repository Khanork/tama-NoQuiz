import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("history deletion helpers (sessions, ongoing chats, Sensei threads)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("deletes a single session and all sessions cleanly", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_sqlite_migrated", "1");

    const deleteCalls: Array<{ sql: string; params?: unknown[] }> = [];
    executeMock.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("PRAGMA")) {
        return { rowsAffected: 0 };
      }
      deleteCalls.push({ sql, params });
      if (sql === "DELETE FROM sessions WHERE id = $1") {
        return { rowsAffected: params?.[0] === "session-1" ? 1 : 0 };
      }
      if (sql === "DELETE FROM sessions") {
        return { rowsAffected: 4 };
      }
      return { rowsAffected: 0 };
    });

    const { deleteSession, deleteAllSessions } = await import("@/services/storage");

    expect(await deleteSession("session-1")).toBe(true);
    expect(await deleteSession("missing-session")).toBe(false);
    expect(await deleteAllSessions()).toBe(4);

    expect(deleteCalls).toEqual([
      { sql: "DELETE FROM sessions WHERE id = $1", params: ["session-1"] },
      { sql: "DELETE FROM sessions WHERE id = $1", params: ["missing-session"] },
      { sql: "DELETE FROM sessions", params: undefined },
    ]);
  });

  it("deletes all ongoing chats and all Sensei threads", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_sqlite_migrated", "1");

    const deleteCalls: string[] = [];
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.startsWith("PRAGMA")) {
        return { rowsAffected: 0 };
      }
      deleteCalls.push(sql);
      if (sql === "DELETE FROM ongoing_chats") return { rowsAffected: 3 };
      if (sql === "DELETE FROM sensei_threads") return { rowsAffected: 5 };
      return { rowsAffected: 0 };
    });

    const { deleteAllOngoingChats, deleteAllSenseiThreads } = await import("@/services/storage");

    expect(await deleteAllOngoingChats()).toBe(3);
    expect(await deleteAllSenseiThreads()).toBe(5);
    expect(deleteCalls).toEqual(["DELETE FROM ongoing_chats", "DELETE FROM sensei_threads"]);
  });

  it("removeAllSenseiThreads wipes all threads and initializes a fresh active thread", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_sqlite_migrated", "1");
    localStorage.setItem("tama_sensei_active_thread_id", "old-thread");

    const executedSql: string[] = [];
    executeMock.mockImplementation(async (sql: string) => {
      if (sql.startsWith("PRAGMA")) {
        return { rowsAffected: 0 };
      }
      executedSql.push(sql);
      return { rowsAffected: 1 };
    });

    const { getActiveSenseiThreadId, removeAllSenseiThreads } = await import("@/services/sensei");

    const fresh = await removeAllSenseiThreads();
    expect(fresh.id).not.toBe("old-thread");
    expect(fresh.messages).toEqual([]);
    expect(fresh.totalMessages).toBe(0);
    expect(getActiveSenseiThreadId()).toBe(fresh.id);
    expect(executedSql[0]).toBe("DELETE FROM sensei_threads");
    expect(executedSql[1]).toContain("INSERT OR REPLACE INTO sensei_threads");
  });
});
