import { invoke } from "@tauri-apps/api/core";

export type SecretKeyName =
  | "anthropic_api_key"
  | "openrouter_api_key"
  | "openai_api_key"
  | "local_llm_api_key";

export const LEGACY_SECRET_STORAGE_KEYS: Readonly<Record<SecretKeyName, string>> = {
  anthropic_api_key: "tama_anthropic_api_key",
  openrouter_api_key: "tama_openrouter_api_key",
  openai_api_key: "tama_openai_api_key",
  local_llm_api_key: "tama_local_llm_api_key",
};

export const ALL_SECRET_KEYS: readonly SecretKeyName[] = [
  "anthropic_api_key",
  "openrouter_api_key",
  "openai_api_key",
  "local_llm_api_key",
];

export interface SecretLoadResult {
  available: boolean;
  backend: string;
  error: string | null;
  secrets: Record<string, string>;
}

export interface SecretStoreStatus {
  hydrated: boolean;
  available: boolean;
  backend: string;
  error: string | null;
  migratedCount: number;
}

export interface SecretBackend {
  getAll: () => Promise<SecretLoadResult>;
  get: (key: SecretKeyName) => Promise<string | null>;
  set: (key: SecretKeyName, value: string) => Promise<void>;
  delete: (key: SecretKeyName) => Promise<void>;
  clearAll: () => Promise<void>;
}

const tauriSecretBackend: SecretBackend = {
  getAll: () => invoke<SecretLoadResult>("get_all_secrets"),
  get: (key) => invoke<string | null>("get_secret", { key }),
  set: (key, value) => invoke<void>("set_secret", { key, value }),
  delete: (key) => invoke<void>("delete_secret", { key }),
  clearAll: () => invoke<void>("clear_all_secrets"),
};

const memorySecrets = new Map<SecretKeyName, string>();

let storeStatus: SecretStoreStatus = {
  hydrated: false,
  available: true,
  backend: "OS Keychain",
  error: null,
  migratedCount: 0,
};

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getSecretStoreStatus(): SecretStoreStatus {
  return { ...storeStatus };
}

export function getCachedSecret(key: SecretKeyName): string | null {
  return memorySecrets.get(key) ?? null;
}

function readLegacyLocalStorage(key: SecretKeyName): string | null {
  try {
    const raw = localStorage.getItem(LEGACY_SECRET_STORAGE_KEYS[key]);
    const trimmed = raw?.trim() ?? "";
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function removeLegacyLocalStorage(key: SecretKeyName): void {
  try {
    localStorage.removeItem(LEGACY_SECRET_STORAGE_KEYS[key]);
  } catch {
    // ignore storage errors in restricted environments
  }
}

/**
 * Hydrate in-memory API keys from the OS Keychain and safely migrate any legacy
 * plaintext keys from localStorage:
 * 1. Write legacy key into OS Keychain (`set_secret`)
 * 2. Explicitly read it back from OS Keychain (`get_secret`) and verify equality
 * 3. Delete the legacy localStorage entry ONLY after readback verification succeeds
 *
 * If OS Keychain / Secret Service is unavailable, records a clear error and
 * NEVER writes new plaintext keys to localStorage.
 */
export async function hydrateSecrets(
  backendOverride?: SecretBackend
): Promise<SecretStoreStatus> {
  const backend = backendOverride ?? (isTauriRuntime() ? tauriSecretBackend : null);
  if (!backend) {
    storeStatus = {
      hydrated: true,
      available: true,
      backend: "Memory (non-Tauri)",
      error: null,
      migratedCount: 0,
    };
    return getSecretStoreStatus();
  }

  let loaded: SecretLoadResult;
  try {
    loaded = await backend.getAll();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    storeStatus = {
      hydrated: true,
      available: false,
      backend: "OS Keychain",
      error: message,
      migratedCount: 0,
    };
    return getSecretStoreStatus();
  }

  memorySecrets.clear();
  for (const key of ALL_SECRET_KEYS) {
    const val = loaded.secrets[key]?.trim();
    if (val) {
      memorySecrets.set(key, val);
    }
  }

  if (!loaded.available) {
    storeStatus = {
      hydrated: true,
      available: false,
      backend: loaded.backend,
      error:
        loaded.error ??
        `${loaded.backend} is unavailable. API keys cannot be stored without a working OS keychain / Secret Service.`,
      migratedCount: 0,
    };
    return getSecretStoreStatus();
  }

  let migratedCount = 0;
  let migrationError: string | null = null;

  for (const key of ALL_SECRET_KEYS) {
    const legacyValue = readLegacyLocalStorage(key);
    if (!legacyValue) continue;

    try {
      const existing = memorySecrets.get(key);
      if (existing) {
        // Confirm keyring still holds a readable entry before clearing legacy copy
        const verifiedExisting = await backend.get(key);
        if (verifiedExisting && verifiedExisting.trim().length > 0) {
          removeLegacyLocalStorage(key);
        }
        continue;
      }

      await backend.set(key, legacyValue);
      const readBack = await backend.get(key);
      if (readBack !== legacyValue) {
        throw new Error(
          `Keychain verification failed while migrating ${key}: readback did not match.`
        );
      }

      memorySecrets.set(key, legacyValue);
      removeLegacyLocalStorage(key);
      migratedCount += 1;
    } catch (err) {
      // Do NOT remove legacy localStorage entry if keyring migration/verification failed.
      const msg = err instanceof Error ? err.message : String(err);
      if (!migrationError) {
        migrationError = msg;
      }
    }
  }

  storeStatus = {
    hydrated: true,
    available: migrationError === null,
    backend: loaded.backend,
    error: migrationError,
    migratedCount,
  };
  return getSecretStoreStatus();
}

/**
 * Persist an API key to the OS Keychain. Never silently falls back to plaintext
 * localStorage when OS Keychain / Secret Service is unavailable.
 */
export async function saveSecret(
  key: SecretKeyName,
  value: string,
  backendOverride?: SecretBackend
): Promise<void> {
  const trimmed = value.trim();
  const backend = backendOverride ?? (isTauriRuntime() ? tauriSecretBackend : null);

  if (!trimmed) {
    await deleteSecret(key, backendOverride);
    return;
  }

  if (!backend) {
    // Non-Tauri unit-test environment: RAM only, never plaintext localStorage.
    memorySecrets.set(key, trimmed);
    return;
  }

  try {
    await backend.set(key, trimmed);
    const readBack = await backend.get(key);
    if (readBack !== trimmed) {
      throw new Error(
        `Failed to verify ${key} in ${storeStatus.backend} after saving.`
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    storeStatus = {
      ...storeStatus,
      available: false,
      error: msg,
    };
    throw new Error(msg);
  }

  memorySecrets.set(key, trimmed);
  removeLegacyLocalStorage(key);
  storeStatus = {
    ...storeStatus,
    available: true,
    error: null,
  };
}

export async function deleteSecret(
  key: SecretKeyName,
  backendOverride?: SecretBackend
): Promise<void> {
  const backend = backendOverride ?? (isTauriRuntime() ? tauriSecretBackend : null);
  memorySecrets.delete(key);
  removeLegacyLocalStorage(key);

  if (!backend) {
    return;
  }

  await backend.delete(key);
}

export async function clearAllSecrets(
  backendOverride?: SecretBackend
): Promise<void> {
  const backend = backendOverride ?? (isTauriRuntime() ? tauriSecretBackend : null);
  memorySecrets.clear();
  for (const key of ALL_SECRET_KEYS) {
    removeLegacyLocalStorage(key);
  }

  if (!backend) {
    return;
  }

  await backend.clearAll();
}

/**
 * Test-only reset to keep Vitest suites isolated when stubbing browser storage.
 */
export function resetSecretsForTests(): void {
  memorySecrets.clear();
  storeStatus = {
    hydrated: false,
    available: true,
    backend: "OS Keychain",
    error: null,
    migratedCount: 0,
  };
}
