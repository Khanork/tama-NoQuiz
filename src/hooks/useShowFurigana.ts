import { useCallback, useEffect, useState } from "react";
import { getShowFurigana, setShowFurigana } from "@/services/app-config";

export function useShowFurigana(): [boolean, (next: boolean) => void, () => void] {
  const [showFurigana, setShowFuriganaState] = useState<boolean>(() => getShowFurigana());

  useEffect(() => {
    const sync = () => setShowFuriganaState(getShowFurigana());
    window.addEventListener("tama-config-changed", sync);
    return () => window.removeEventListener("tama-config-changed", sync);
  }, []);

  const update = useCallback((next: boolean) => {
    setShowFurigana(next);
    setShowFuriganaState(next);
  }, []);

  const toggle = useCallback(() => {
    update(!getShowFurigana());
  }, [update]);

  return [showFurigana, update, toggle];
}
