import { Fragment, useEffect, useState, type ReactNode } from "react";
import {
  analyzeJapaneseText,
  getCachedJapaneseAnalysis,
  hasJapaneseScript,
  isTauriRuntime,
  type JapaneseAnalysis,
  type JapaneseToken,
} from "@/services/japanese";
import {
  getTokenLookupParams,
  isClickableDictionaryToken,
  shouldRenderRubyForToken,
} from "@/lib/japanese-text";
import { WordLookupDialog } from "@/components/japanese/WordLookupDialog";
import { cn } from "@/lib/utils";

interface JapaneseTextProps {
  text: string;
  showFurigana: boolean;
  interactive?: boolean;
  className?: string;
  sourceSession?: string;
}

interface InlineRun {
  text: string;
  bold: boolean;
}

/**
 * Splits a single line into plain and `**bold**` runs while preserving order.
 */
function splitBoldRuns(line: string): InlineRun[] {
  const runs: InlineRun[] = [];
  const regex = /\*\*(.+?)\*\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      runs.push({ text: line.slice(lastIndex, match.index), bold: false });
    }
    runs.push({ text: match[1], bold: true });
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    runs.push({ text: line.slice(lastIndex), bold: false });
  }

  return runs;
}

function renderTokenContent(token: JapaneseToken, showFurigana: boolean): ReactNode {
  if (!shouldRenderRubyForToken(token, showFurigana)) {
    return token.surface;
  }

  return (
    <ruby className="[ruby-position:over]">
      {token.ruby_segments.map((seg, idx) =>
        seg.reading ? (
          <Fragment key={idx}>
            {seg.text}
            <rt className="text-[0.58em] font-normal select-none opacity-80 leading-none">
              {seg.reading}
            </rt>
          </Fragment>
        ) : (
          <Fragment key={idx}>{seg.text}</Fragment>
        )
      )}
    </ruby>
  );
}

function AnalyzedRun({
  text,
  showFurigana,
  interactive,
  onSelectToken,
}: {
  text: string;
  showFurigana: boolean;
  interactive: boolean;
  onSelectToken: (token: JapaneseToken) => void;
}) {
  const needsAnalysis = hasJapaneseScript(text) && isTauriRuntime();
  const [analysis, setAnalysis] = useState<JapaneseAnalysis | null>(() =>
    needsAnalysis ? (getCachedJapaneseAnalysis(text) ?? null) : null
  );

  useEffect(() => {
    if (!needsAnalysis) {
      setAnalysis(null);
      return;
    }

    const cached = getCachedJapaneseAnalysis(text);
    if (cached) {
      setAnalysis(cached);
      return;
    }

    let cancelled = false;
    void analyzeJapaneseText(text)
      .then((res) => {
        if (!cancelled) {
          setAnalysis(res);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAnalysis(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [needsAnalysis, text]);

  if (!analysis) {
    return <>{text}</>;
  }

  return (
    <>
      {analysis.tokens.map((token, idx) => {
        const content = renderTokenContent(token, showFurigana);
        if (!interactive || !isClickableDictionaryToken(token)) {
          return <Fragment key={`${token.byte_start}-${idx}`}>{content}</Fragment>;
        }

        return (
          <button
            key={`${token.byte_start}-${idx}`}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectToken(token);
            }}
            className="inline p-0 m-0 border-0 bg-transparent font-inherit text-inherit leading-inherit align-baseline rounded-sm hover:bg-primary/15 hover:underline hover:decoration-dotted hover:underline-offset-4 cursor-pointer transition-colors"
          >
            {content}
          </button>
        );
      })}
    </>
  );
}

export function JapaneseText({
  text,
  showFurigana,
  interactive = true,
  className,
  sourceSession = "dictionary",
}: JapaneseTextProps) {
  const [lookupState, setLookupState] = useState<{
    query: string;
    readingHint: string | null;
    sentenceContext: string;
  } | null>(null);

  const lines = text.split("\n");

  return (
    <>
      <span className={cn(showFurigana ? "leading-[2.15]" : "leading-relaxed", className)}>
        {lines.map((line, lineIdx) => {
          const runs = splitBoldRuns(line);
          return (
            <Fragment key={lineIdx}>
              {lineIdx > 0 && <br />}
              {runs.map((run, runIdx) => {
                const node = (
                  <AnalyzedRun
                    text={run.text}
                    showFurigana={showFurigana}
                    interactive={interactive}
                    onSelectToken={(token) => {
                      const { query, readingHint } = getTokenLookupParams(token);
                      setLookupState({
                        query,
                        readingHint,
                        sentenceContext: line.trim() || text.trim(),
                      });
                    }}
                  />
                );
                return run.bold ? (
                  <strong key={runIdx} className="font-semibold">
                    {node}
                  </strong>
                ) : (
                  <Fragment key={runIdx}>{node}</Fragment>
                );
              })}
            </Fragment>
          );
        })}
      </span>

      {interactive && (
        <WordLookupDialog
          open={lookupState !== null}
          onOpenChange={(open) => {
            if (!open) setLookupState(null);
          }}
          initialQuery={lookupState?.query ?? ""}
          readingHint={lookupState?.readingHint ?? null}
          sentenceContext={lookupState?.sentenceContext ?? ""}
          sourceSession={sourceSession}
        />
      )}
    </>
  );
}
