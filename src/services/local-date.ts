/**
 * Format a Date using the user's local calendar day rather than UTC.
 */
export function formatLocalDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addLocalDays(date: Date, days: number): string {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return formatLocalDate(next);
}

/**
 * Parse a date string safely in local time.
 * Plain `YYYY-MM-DD` strings are parsed as local calendar dates (avoiding the
 * UTC midnight shift of `new Date("YYYY-MM-DD")`), while full ISO timestamps
 * with a time/offset component are parsed normally.
 */
export function parseLocalDateString(raw: string | null | undefined): Date | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const localDate = new Date(year, month - 1, day);
    if (
      localDate.getFullYear() === year &&
      localDate.getMonth() === month - 1 &&
      localDate.getDate() === day
    ) {
      return localDate;
    }
    return null;
  }

  const direct = new Date(trimmed);
  if (!Number.isNaN(direct.getTime())) return direct;

  const prefixMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!prefixMatch) return null;
  const year = Number(prefixMatch[1]);
  const month = Number(prefixMatch[2]);
  const day = Number(prefixMatch[3]);
  const fallback = new Date(year, month - 1, day);
  if (
    fallback.getFullYear() === year &&
    fallback.getMonth() === month - 1 &&
    fallback.getDate() === day
  ) {
    return fallback;
  }
  return null;
}
