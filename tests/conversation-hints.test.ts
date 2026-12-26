import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { setAppLocale } from "@/services/app-config";
import { ConversationHintsPanel } from "@/components/conversation/ConversationHintsPanel";
import type { ScenarioPhrase } from "@/data/scenario-phrases";
import {
  DEFAULT_MAX_CONVERSATION_HINTS,
  INITIAL_CONVERSATION_HINT_PANEL_STATE,
  VOICE_HINT_PANEL_LIMIT,
  canOpenConversationHints,
  getConversationHintsForScenario,
  hasConversationHintContent,
  reduceConversationHintPanelState,
  shouldShowConversationHintsPanel,
} from "@/lib/conversation-hints";
import type { VoiceConversationState } from "@/lib/voice-turn";
import { installMockBrowserStorage } from "./helpers/browser-env";

function makePhrase(
  id: string,
  ja: string,
  reviewed: boolean,
  situation = "test situation"
): ScenarioPhrase {
  return {
    id,
    ja,
    gloss: { en: `EN ${id}`, es: `ES ${id}` },
    situation,
    reviewed,
  };
}

describe("getConversationHintsForScenario", () => {
  it("filters by scenario id, defaults to 5, and honors explicit limit options", () => {
    const phraseBank: Record<string, ScenarioPhrase[]> = {
      restaurant: [
        makePhrase("r1", "お水をください。", true, "ask for water"),
        makePhrase("r2", "おすすめは何ですか。", true, "ask recommendation"),
        makePhrase("r3", "メニューを見せてください。", true, "ask for menu"),
        makePhrase("r4", "これを一つお願いします。", true, "order dish"),
        makePhrase("r5", "お会計をお願いします。", true, "ask for bill"),
        makePhrase("r6", "とてもおいしかったです。", true, "compliment food"),
      ],
      intro: [makePhrase("i1", "はじめまして。", true, "greet")],
    };

    const defaultHints = getConversationHintsForScenario("restaurant", { phraseBank });
    expect(defaultHints).toHaveLength(DEFAULT_MAX_CONVERSATION_HINTS);
    expect(defaultHints.map((h) => h.id)).toEqual(["r1", "r2", "r3", "r4", "r5"]);

    const expanded = getConversationHintsForScenario("restaurant", {
      phraseBank,
      limit: VOICE_HINT_PANEL_LIMIT,
    });
    expect(expanded).toHaveLength(6);
    expect(expanded.map((h) => h.id)).toEqual(["r1", "r2", "r3", "r4", "r5", "r6"]);

    const builtInAllEight = getConversationHintsForScenario("restaurant", {
      limit: VOICE_HINT_PANEL_LIMIT,
    });
    expect(builtInAllEight).toHaveLength(8);

    const limited = getConversationHintsForScenario("restaurant", {
      phraseBank,
      limit: 2,
    });
    expect(limited.map((h) => h.id)).toEqual(["r1", "r2"]);
  });

  it("skips all phrases with reviewed: false while returning reviewed entries from the built-in bank", () => {
    const phraseBank: Record<string, ScenarioPhrase[]> = {
      weather: [
        makePhrase("w1", "今日はいい天気ですね。", false),
        makePhrase("w2", "今日はちょっと寒いですね。", true),
        makePhrase("w3", "雨が降りそうですね。", false),
      ],
    };

    const hints = getConversationHintsForScenario("weather", { phraseBank });
    expect(hints.map((h) => h.id)).toEqual(["w2"]);

    // Built-in entries in SCENARIO_PHRASES are reviewed and default to 5
    const restaurantHints = getConversationHintsForScenario("restaurant");
    expect(restaurantHints).toHaveLength(DEFAULT_MAX_CONVERSATION_HINTS);
    expect(restaurantHints[0]?.id).toBe("restaurant-01");
  });

  it("deduplicates entries with identical ids or identical Japanese text", () => {
    const phraseBank: Record<string, ScenarioPhrase[]> = {
      convenience: [
        makePhrase("c1", "袋は大丈夫です。", true),
        makePhrase("c1", "別の文章です。", true),
        makePhrase("c2", "  袋は大丈夫です。 ", true),
        makePhrase("c3", "カードで払えますか。", true),
      ],
    };

    const hints = getConversationHintsForScenario("convenience", { phraseBank });
    expect(hints.map((h) => h.id)).toEqual(["c1", "c3"]);
  });

  it("returns an empty array without throwing for missing, empty, or invalid inputs", () => {
    expect(getConversationHintsForScenario("non-existent-scenario")).toEqual([]);
    expect(getConversationHintsForScenario("")).toEqual([]);
    expect(getConversationHintsForScenario("   ")).toEqual([]);
    expect(getConversationHintsForScenario(null)).toEqual([]);
    expect(getConversationHintsForScenario(undefined)).toEqual([]);
    expect(getConversationHintsForScenario("toString")).toEqual([]);
    expect(getConversationHintsForScenario("restaurant", { phraseBank: {} })).toEqual([]);
    expect(
      getConversationHintsForScenario("restaurant", {
        phraseBank: { restaurant: [makePhrase("r1", "お水をください。", true)] },
        limit: 0,
      })
    ).toEqual([]);
    expect(
      getConversationHintsForScenario("restaurant", {
        phraseBank: { restaurant: [makePhrase("r1", "お水をください。", true)] },
        limit: -3,
      })
    ).toEqual([]);
    expect(
      getConversationHintsForScenario("restaurant", {
        phraseBank: { restaurant: [makePhrase("r1", "お水をください。", true)] },
        limit: Number.NaN,
      })
    ).toEqual([]);
  });
});

describe("conversation hint panel gating and lifecycle", () => {
  it("hides button when there are neither reviewed phrases nor objectives", () => {
    expect(hasConversationHintContent([], [])).toBe(false);
    expect(hasConversationHintContent([], ["   ", ""])).toBe(false);
    expect(hasConversationHintContent([], ["Order a drink"])).toBe(true);
    expect(
      hasConversationHintContent(
        [
          {
            id: "r1",
            ja: "お水をください。",
            gloss: { en: "Water, please.", es: "Agua, por favor." },
            situation: "ask for water",
          },
        ],
        []
      )
    ).toBe(true);
  });

  it("gates opening strictly to listening or idle states", () => {
    const allowed: VoiceConversationState[] = ["listening", "idle"];
    const blocked: VoiceConversationState[] = [
      "transcribing",
      "reviewing",
      "thinking",
      "speaking",
    ];

    for (const state of allowed) {
      expect(canOpenConversationHints(state), state).toBe(true);
      const opened = reduceConversationHintPanelState(
        INITIAL_CONVERSATION_HINT_PANEL_STATE,
        { type: "toggle", conversationState: state, hasContent: true }
      );
      expect(opened.isOpen, `open in ${state}`).toBe(true);
      expect(opened.expandedHintId).toBeNull();
    }

    for (const state of blocked) {
      expect(canOpenConversationHints(state), state).toBe(false);
      const unchanged = reduceConversationHintPanelState(
        INITIAL_CONVERSATION_HINT_PANEL_STATE,
        { type: "toggle", conversationState: state, hasContent: true }
      );
      expect(unchanged.isOpen, `blocked in ${state}`).toBe(false);
    }

    // Also cannot open when there is no content
    const noContent = reduceConversationHintPanelState(
      INITIAL_CONVERSATION_HINT_PANEL_STATE,
      { type: "toggle", conversationState: "listening", hasContent: false }
    );
    expect(noContent.isOpen).toBe(false);
  });

  it("supports manual open, phrase expand/collapse, manual close, and never auto-opens", () => {
    expect(INITIAL_CONVERSATION_HINT_PANEL_STATE).toEqual({
      isOpen: false,
      expandedHintId: null,
    });

    // State changes alone never auto-open
    const afterListening = reduceConversationHintPanelState(
      INITIAL_CONVERSATION_HINT_PANEL_STATE,
      { type: "conversation-state-changed", nextState: "listening" }
    );
    expect(afterListening.isOpen).toBe(false);

    // Open on click
    const opened = reduceConversationHintPanelState(afterListening, {
      type: "toggle",
      conversationState: "listening",
      hasContent: true,
    });
    expect(opened).toEqual({ isOpen: true, expandedHintId: null });

    // Click phrase reveals it; clicking again collapses it
    const expanded = reduceConversationHintPanelState(opened, {
      type: "toggle-phrase",
      phraseId: "restaurant-01",
    });
    expect(expanded).toEqual({ isOpen: true, expandedHintId: "restaurant-01" });

    const collapsed = reduceConversationHintPanelState(expanded, {
      type: "toggle-phrase",
      phraseId: "restaurant-01",
    });
    expect(collapsed).toEqual({ isOpen: true, expandedHintId: null });

    // Close button resets both open and expanded state
    const closed = reduceConversationHintPanelState(expanded, { type: "close" });
    expect(closed).toEqual(INITIAL_CONVERSATION_HINT_PANEL_STATE);
  });

  it("auto-closes when a turn is submitted, when entering reviewing, or when leaving screen", () => {
    const opened = { isOpen: true, expandedHintId: "restaurant-04" };

    expect(
      reduceConversationHintPanelState(opened, { type: "turn-submitted" })
    ).toEqual(INITIAL_CONVERSATION_HINT_PANEL_STATE);

    expect(
      reduceConversationHintPanelState(opened, {
        type: "conversation-state-changed",
        nextState: "reviewing",
      })
    ).toEqual(INITIAL_CONVERSATION_HINT_PANEL_STATE);

    // Stays open while playing a sample ("speaking") so user can read/stop it
    expect(
      reduceConversationHintPanelState(opened, {
        type: "conversation-state-changed",
        nextState: "speaking",
      })
    ).toEqual(opened);

    expect(
      reduceConversationHintPanelState(opened, { type: "screen-reset" })
    ).toEqual(INITIAL_CONVERSATION_HINT_PANEL_STATE);

    expect(
      shouldShowConversationHintsPanel({
        isOpen: true,
        conversationState: "reviewing",
        hasContent: true,
      })
    ).toBe(false);
    expect(
      shouldShowConversationHintsPanel({
        isOpen: true,
        conversationState: "listening",
        hasContent: true,
      })
    ).toBe(true);
    expect(
      shouldShowConversationHintsPanel({
        isOpen: true,
        conversationState: "listening",
        hasContent: false,
      })
    ).toBe(false);
  });
});

describe("ConversationHintsPanel rendering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders objectives and collapsed situations without revealing Japanese until expanded", () => {
    const env = installMockBrowserStorage();
    setAppLocale("en");
    const hints = getConversationHintsForScenario("restaurant", { limit: 2 });

    const collapsedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ConversationHintsPanel, {
          objectives: ["Ask for a table", "Order food"],
          hints,
          expandedHintId: null,
          showFurigana: true,
          ttsAvailable: true,
          playingHintId: null,
          onTogglePhrase: () => {},
          onPlaySample: () => {},
          onStopSample: () => {},
          onClose: () => {},
        })
      )
    );

    expect(collapsedHtml).toContain("Conversation hints");
    expect(collapsedHtml).toContain("Objectives");
    expect(collapsedHtml).toContain("Ask for a table");
    expect(collapsedHtml).toContain("ask for a table when entering");
    expect(collapsedHtml).not.toContain("一人です。空いていますか。");
    expect(collapsedHtml).not.toContain("Play sample");
    expect(collapsedHtml).toContain('aria-label="Close hints"');
    // Does not persist any hint keys to localStorage
    expect(Array.from(env.store.keys()).some((k) => k.includes("hint"))).toBe(false);
  });

  it("reveals Japanese text, localized gloss, and sample playback button when a phrase is expanded", () => {
    installMockBrowserStorage();
    setAppLocale("es");
    const hints = getConversationHintsForScenario("restaurant", { limit: 4 });

    const expandedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ConversationHintsPanel, {
          objectives: ["Pedir comida"],
          hints,
          expandedHintId: "restaurant-04",
          showFurigana: true,
          ttsAvailable: true,
          playingHintId: null,
          onTogglePhrase: () => {},
          onPlaySample: () => {},
          onStopSample: () => {},
          onClose: () => {},
        })
      )
    );

    expect(expandedHtml).toContain("Pistas de conversación");
    expect(expandedHtml).toContain("Objetivos");
    expect(expandedHtml).toContain("Frases útiles");
    expect(expandedHtml).toContain("お水をください。");
    expect(expandedHtml).toContain("Agua, por favor.");
    expect(expandedHtml).toContain("Escuchar ejemplo");
    // Non-expanded rows remain collapsed without Japanese text
    expect(expandedHtml).not.toContain("メニューを見せてください。");
  });
});
