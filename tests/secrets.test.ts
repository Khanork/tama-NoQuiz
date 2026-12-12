import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_SECRET_STORAGE_KEYS,
  clearAllSecrets,
  deleteSecret,
  getCachedSecret,
  getSecretStoreStatus,
  hydrateSecrets,
  saveSecret,
  type SecretBackend,
  type SecretKeyName,
} from "@/services/secrets";
import { installMockBrowserStorage } from "./helpers/browser-env";

function makeMemoryKeyringBackend(initial: Partial<Record<SecretKeyName, string>> = {}): {
  backend: SecretBackend;
  vault: Map<SecretKeyName, string>;
} {
  const vault = new Map<SecretKeyName, string>(
    Object.entries(initial) as Array<[SecretKeyName, string]>
  );
  const backend: SecretBackend = {
    async getAll() {
      const secrets: Record<string, string> = {};
      for (const [k, v] of vault.entries()) secrets[k] = v;
      return {
        available: true,
        backend: "Linux Secret Service",
        error: null,
        secrets,
      };
    },
    async get(key) {
      return vault.get(key) ?? null;
    },
    async set(key, value) {
      vault.set(key, value);
    },
    async delete(key) {
      vault.delete(key);
    },
    async clearAll() {
      vault.clear();
    },
  };
  return { backend, vault };
}

describe("secrets (OS Keychain service)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("migrates legacy localStorage keys to keyring and deletes localStorage ONLY after verified readback", async () => {
    const { store } = installMockBrowserStorage();
    store.set(LEGACY_SECRET_STORAGE_KEYS.anthropic_api_key, "sk-ant-legacy-123");
    store.set(LEGACY_SECRET_STORAGE_KEYS.openai_api_key, "sk-openai-legacy-456");

    const callOrder: string[] = [];
    const { backend: base, vault } = makeMemoryKeyringBackend();
    const tracedBackend: SecretBackend = {
      ...base,
      async set(key, value) {
        callOrder.push(`set:${key}`);
        await base.set(key, value);
        // Legacy key MUST still exist until readback succeeds
        expect(store.has(LEGACY_SECRET_STORAGE_KEYS[key])).toBe(true);
      },
      async get(key) {
        callOrder.push(`get:${key}`);
        return base.get(key);
      },
    };

    const status = await hydrateSecrets(tracedBackend);

    expect(status.available).toBe(true);
    expect(status.migratedCount).toBe(2);
    expect(vault.get("anthropic_api_key")).toBe("sk-ant-legacy-123");
    expect(vault.get("openai_api_key")).toBe("sk-openai-legacy-456");
    expect(getCachedSecret("anthropic_api_key")).toBe("sk-ant-legacy-123");
    expect(getCachedSecret("openai_api_key")).toBe("sk-openai-legacy-456");
    // Legacy plaintext keys removed only after readback
    expect(store.has(LEGACY_SECRET_STORAGE_KEYS.anthropic_api_key)).toBe(false);
    expect(store.has(LEGACY_SECRET_STORAGE_KEYS.openai_api_key)).toBe(false);
    expect(callOrder).toEqual([
      "set:anthropic_api_key",
      "get:anthropic_api_key",
      "set:openai_api_key",
      "get:openai_api_key",
    ]);
  });

  it("preserves legacy localStorage key if keyring readback fails or mismatches", async () => {
    const { store } = installMockBrowserStorage();
    store.set(LEGACY_SECRET_STORAGE_KEYS.openrouter_api_key, "sk-or-legacy-789");

    const brokenReadbackBackend: SecretBackend = {
      async getAll() {
        return {
          available: true,
          backend: "Linux Secret Service",
          error: null,
          secrets: {},
        };
      },
      async set() {},
      async get() {
        return null; // Simulates mock/volatile store that failed to persist
      },
      async delete() {},
      async clearAll() {},
    };

    const status = await hydrateSecrets(brokenReadbackBackend);

    expect(status.available).toBe(false);
    expect(status.error).toMatch(/verification failed/i);
    expect(status.migratedCount).toBe(0);
    // Legacy key was NOT deleted because readback failed
    expect(store.get(LEGACY_SECRET_STORAGE_KEYS.openrouter_api_key)).toBe(
      "sk-or-legacy-789"
    );
  });

  it("reports clear error and NEVER writes plaintext to localStorage when Secret Service is unavailable", async () => {
    const { store } = installMockBrowserStorage();

    const unavailableBackend: SecretBackend = {
      async getAll() {
        return {
          available: false,
          backend: "Linux Secret Service",
          error: "Linux Secret Service is unavailable (NoStorageAccess)",
          secrets: {},
        };
      },
      async get() {
        throw new Error("Linux Secret Service is unavailable");
      },
      async set() {
        throw new Error("Linux Secret Service is unavailable");
      },
      async delete() {
        throw new Error("Linux Secret Service is unavailable");
      },
      async clearAll() {
        throw new Error("Linux Secret Service is unavailable");
      },
    };

    const status = await hydrateSecrets(unavailableBackend);
    expect(status.available).toBe(false);
    expect(status.error).toMatch(/Secret Service is unavailable/i);

    await expect(
      saveSecret("anthropic_api_key", "sk-ant-secret", unavailableBackend)
    ).rejects.toThrow(/Secret Service is unavailable/i);

    // Must NEVER silently store plaintext in localStorage or RAM cache
    expect(store.size).toBe(0);
    expect(getCachedSecret("anthropic_api_key")).toBeNull();
    expect(getSecretStoreStatus().available).toBe(false);
  });

  it("saves, reads back, deletes, and clears keys cleanly without touching localStorage", async () => {
    const { store } = installMockBrowserStorage();
    const { backend, vault } = makeMemoryKeyringBackend();

    await hydrateSecrets(backend);
    await saveSecret("anthropic_api_key", "sk-ant-fresh", backend);
    await saveSecret("local_llm_api_key", "local-token", backend);

    expect(vault.get("anthropic_api_key")).toBe("sk-ant-fresh");
    expect(getCachedSecret("anthropic_api_key")).toBe("sk-ant-fresh");
    expect(store.size).toBe(0);

    await deleteSecret("local_llm_api_key", backend);
    expect(vault.has("local_llm_api_key")).toBe(false);
    expect(getCachedSecret("local_llm_api_key")).toBeNull();

    await clearAllSecrets(backend);
    expect(vault.size).toBe(0);
    expect(getCachedSecret("anthropic_api_key")).toBeNull();
  });
});
