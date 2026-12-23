import { vi } from "vitest";
import { resetSecretsForTests } from "@/services/secrets";

export function installMockBrowserStorage() {
  resetSecretsForTests();
  const store = new Map<string, string>();
  const dispatchedEvents: string[] = [];

  const mockLocalStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };

  const classes = new Set<string>();
  vi.stubGlobal("document", {
    documentElement: {
      style: {
        fontSize: "",
      },
      classList: {
        toggle(name: string, force?: boolean) {
          const shouldAdd = force ?? !classes.has(name);
          if (shouldAdd) classes.add(name);
          else classes.delete(name);
          return shouldAdd;
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
    },
  });

  vi.stubGlobal("localStorage", mockLocalStorage);
  vi.stubGlobal("window", {
    dispatchEvent: (event: Event) => {
      dispatchedEvents.push(event.type);
      return true;
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });

  return { store, dispatchedEvents, classes };
}
