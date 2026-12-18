import { useI18n } from "@/i18n";
import {
  PITCH_CATEGORY_META,
  computePitchPattern,
  type PitchAccentCategory,
} from "@/lib/pitch-accent";
import type { SentencePitchToken } from "@/services/japanese";
import { cn } from "@/lib/utils";

interface PitchAccentDiagramProps {
  reading: string;
  downstep: number;
  showCategoryBadge?: boolean;
  compact?: boolean;
  className?: string;
}

function getCategoryTooltipKey(category: PitchAccentCategory) {
  switch (category) {
    case "heiban":
      return "pitch.heiban" as const;
    case "atamadaka":
      return "pitch.atamadaka" as const;
    case "nakadaka":
      return "pitch.nakadaka" as const;
    case "odaka":
      return "pitch.odaka" as const;
  }
}

/**
 * Renders a Tokyo Japanese pitch accent step/contour diagram with one dot per
 * mora plus a trailing hollow particle node (distinguishing Heiban vs Odaka).
 */
export function PitchAccentDiagram({
  reading,
  downstep,
  showCategoryBadge = true,
  compact = false,
  className,
}: PitchAccentDiagramProps) {
  const { t } = useI18n();
  const pattern = computePitchPattern(reading, downstep);
  if (!pattern) return null;

  const meta = PITCH_CATEGORY_META[pattern.category];
  const stepWidth = compact ? 18 : 22;
  const padX = compact ? 10 : 12;
  const highY = compact ? 7 : 8;
  const lowY = compact ? 20 : 23;
  const textY = compact ? 34 : 39;
  const svgHeight = compact ? 39 : 45;
  const nodeCount = pattern.morae.length + 1; // +1 for following particle preview
  const svgWidth = padX * 2 + Math.max(0, nodeCount - 1) * stepWidth;

  const points: Array<{ x: number; y: number; high: boolean; isParticle: boolean }> =
    pattern.levels.map((high, idx) => ({
      x: padX + idx * stepWidth,
      y: high ? highY : lowY,
      high,
      isParticle: false,
    }));

  points.push({
    x: padX + pattern.morae.length * stepWidth,
    y: pattern.particleHigh ? highY : lowY,
    high: pattern.particleHigh,
    isParticle: true,
  });

  const polylinePoints = points.map((pt) => `${pt.x},${pt.y}`).join(" ");
  const tooltip = `${meta.kanji} [${pattern.downstep}] — ${t(getCategoryTooltipKey(pattern.category))}`;

  return (
    <span
      className={cn("inline-flex items-center gap-1.5 align-middle", className)}
      title={tooltip}
    >
      <svg
        width={svgWidth}
        height={svgHeight}
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        className="overflow-visible shrink-0"
        aria-label={`${reading} ${meta.kanji} [${pattern.downstep}]`}
        role="img"
      >
        <polyline
          points={polylinePoints}
          fill="none"
          stroke={meta.strokeColor}
          strokeWidth={compact ? 1.5 : 1.75}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {points.map((pt, idx) => {
          const isDropMora = !pt.isParticle && pattern.dropAfterIndex === idx;
          return (
            <g key={idx}>
              {pt.isParticle ? (
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={compact ? 2.6 : 3}
                  fill="var(--background, #ffffff)"
                  stroke={meta.strokeColor}
                  strokeWidth={1.4}
                  strokeDasharray="2 1"
                />
              ) : (
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={isDropMora ? (compact ? 3.5 : 4) : compact ? 2.7 : 3.2}
                  fill={meta.strokeColor}
                />
              )}
              {isDropMora && (
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={compact ? 5.2 : 6}
                  fill="none"
                  stroke={meta.strokeColor}
                  strokeWidth={1}
                  opacity={0.45}
                />
              )}
              <text
                x={pt.x}
                y={textY}
                textAnchor="middle"
                className={cn(
                  "fill-foreground select-none",
                  compact ? "text-[10px]" : "text-[11px]",
                  pt.isParticle && "fill-muted-foreground opacity-65"
                )}
              >
                {pt.isParticle ? "◦" : pattern.morae[idx]}
              </text>
            </g>
          );
        })}
      </svg>
      {showCategoryBadge && (
        <span
          className={cn(
            "inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 font-medium leading-none tabular-nums",
            compact ? "text-[10px]" : "text-[11px]",
            meta.badgeClass
          )}
        >
          <span>{meta.kanji}</span>
          <span>[{pattern.downstep}]</span>
        </span>
      )}
    </span>
  );
}

interface SentencePitchStripProps {
  tokens: SentencePitchToken[];
  className?: string;
}

/**
 * Compact strip displaying Kanjium pitch accent patterns for matched content
 * words in a Japanese sentence (used in Shadow Mode).
 */
export function SentencePitchStrip({ tokens, className }: SentencePitchStripProps) {
  const { t } = useI18n();
  const annotated = tokens.filter(
    (tok) => tok.is_japanese && tok.accents.length > 0 && (tok.reading || tok.surface)
  );

  if (annotated.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "rounded-md border border-border/70 bg-muted/20 px-3 py-2 space-y-1.5",
        className
      )}
    >
      <p className="text-[11px] font-medium text-muted-foreground">
        {t("pitch.sentenceStripLabel")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {annotated.map((tok, idx) => {
          const reading = tok.reading?.trim() || tok.surface;
          const primaryAccent = tok.accents[0];
          const extraAccents = tok.accents.slice(1, 2);
          return (
            <div
              key={`${tok.surface}-${idx}`}
              className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background/80 px-2 py-1"
            >
              {tok.surface !== reading && (
                <span className="text-xs font-medium text-foreground">{tok.surface}</span>
              )}
              <PitchAccentDiagram
                reading={reading}
                downstep={primaryAccent}
                compact
              />
              {extraAccents.map((alt) => (
                <span
                  key={alt}
                  className="text-[10px] text-muted-foreground tabular-nums"
                  title={`[${alt}]`}
                >
                  /[{alt}]
                </span>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
