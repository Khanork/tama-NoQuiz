import { formatLocalDate } from "@/services/local-date";
import type { VocabItem } from "@/types";

function sanitizeTsvCell(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\t/g, " ")
    .trim();
}

/**
 * Format vocabulary items into an Anki-importable TSV file with Anki 2.1.54+
 * file headers (`#separator:tab`, `#html:false`, `#tags column:5`).
 * Columns: Word (Front), Meaning (Back), Reading, Example, Tags.
 */
export function formatAnkiTsv(items: Pick<VocabItem, "word" | "reading" | "meaning" | "example">[]): string {
  const header = [
    "#separator:tab",
    "#html:false",
    "#columns:Front\tBack\tReading\tExample\tTags",
    "#tags column:5",
  ];

  const rows = items.map((item) =>
    [
      sanitizeTsvCell(item.word),
      sanitizeTsvCell(item.meaning),
      sanitizeTsvCell(item.reading),
      sanitizeTsvCell(item.example),
      "tama",
    ].join("\t")
  );

  return [...header, ...rows].join("\n") + "\n";
}

export function exportVocabularyToAnkiTsv(
  items: Pick<VocabItem, "word" | "reading" | "meaning" | "example">[],
  dateStr: string = formatLocalDate()
): void {
  const content = formatAnkiTsv(items);
  const blob = new Blob([content], { type: "text/tab-separated-values;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `tama-anki-${dateStr}.tsv`;
  anchor.click();
  URL.revokeObjectURL(url);
}
