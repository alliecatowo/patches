/**
 * Time labels for E2EE message threads (issue #330), shared by web and TUI. Absolute local
 * time only: "Today"/"Yesterday" would go stale in a thread left open across midnight.
 */
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `HH:MM`, 24-hour, local time. */
export function formatMessageTime(atMs: number): string {
  const date = new Date(atMs);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** `Mon, 5 Jan 2026`, local time. */
export function formatMessageDay(atMs: number): string {
  const date = new Date(atMs);
  return `${WEEKDAYS[date.getDay()] ?? ''}, ${String(date.getDate())} ${MONTHS[date.getMonth()] ?? ''} ${String(date.getFullYear())}`;
}

/**
 * The rows that open a new local day, keyed by row id, with the separator text. Rows
 * without a time (stored before times were kept, or system notices) never open or end a day.
 */
export function daySeparators(
  rows: readonly { readonly id: string; readonly atMs?: number | undefined }[],
): ReadonlyMap<string, string> {
  const separators = new Map<string, string>();
  let previous: string | undefined;
  for (const row of rows) {
    if (row.atMs === undefined) continue;
    const day = formatMessageDay(row.atMs);
    if (day !== previous) separators.set(row.id, day);
    previous = day;
  }
  return separators;
}
