/**
 * Unified Asia/Shanghai (UTC+8) calendar date and exam countdown utilities.
 * Always use these helpers for learning days, daily plans, streaks, and countdowns
 * instead of `new Date().toISOString().slice(0, 10)` (which is UTC and shifts days at 08:00 CST).
 */

const shanghaiDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function toDate(input?: Date | string | number): Date {
  if (input === undefined || input === null) return new Date();
  if (input instanceof Date) return input;
  return new Date(input);
}

/**
 * Returns YYYY-MM-DD in Asia/Shanghai timezone.
 */
export function getShanghaiDate(input?: Date | string | number): string {
  const d = toDate(input);
  if (Number.isNaN(d.getTime())) {
    return shanghaiDateFormatter.format(new Date());
  }
  return shanghaiDateFormatter.format(d);
}

/**
 * Returns { date: 'YYYY-MM-DD', month: 'YYYY-MM' } in Asia/Shanghai timezone.
 */
export function getShanghaiDateParts(input?: Date | string | number): { date: string; month: string } {
  const date = getShanghaiDate(input);
  return { date, month: date.slice(0, 7) };
}

/**
 * Shifts a Shanghai calendar date by `daysOffset` days and returns YYYY-MM-DD.
 * Uses noon UTC+8 anchor to avoid any DST/boundary artifacts.
 */
export function shiftShanghaiDate(daysOffset: number, baseInput?: Date | string | number): string {
  const baseDateStr = typeof baseInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(baseInput)
    ? baseInput
    : getShanghaiDate(baseInput);
  const anchor = new Date(`${baseDateStr}T12:00:00+08:00`);
  const shifted = new Date(anchor.getTime() + daysOffset * 86_400_000);
  return shanghaiDateFormatter.format(shifted);
}

/**
 * Computes exact whole calendar days from today (Asia/Shanghai) until `examDateStr` (YYYY-MM-DD).
 * Returns 0 on exam day, positive before exam day, negative after exam day, null if invalid/empty.
 */
export function computeDaysUntilShanghai(examDateStr: string, nowInput?: Date | string | number): number | null {
  const raw = (examDateStr || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const targetNoon = new Date(`${raw}T12:00:00+08:00`);
  if (Number.isNaN(targetNoon.getTime())) return null;
  const todayStr = getShanghaiDate(nowInput);
  const todayNoon = new Date(`${todayStr}T12:00:00+08:00`);
  return Math.round((targetNoon.getTime() - todayNoon.getTime()) / 86_400_000);
}

/**
 * Computes consecutive learning days ending today or yesterday in Asia/Shanghai timezone.
 */
export function computeStreakDays(shanghaiDates: Iterable<string>, nowInput?: Date | string | number): number {
  const dateSet = new Set<string>();
  for (const d of shanghaiDates) {
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) dateSet.add(d);
  }
  if (dateSet.size === 0) return 0;

  const today = getShanghaiDate(nowInput);
  const yesterday = shiftShanghaiDate(-1, today);
  let cursor = dateSet.has(today) ? today : dateSet.has(yesterday) ? yesterday : null;
  if (!cursor) return 0;

  let streak = 0;
  while (cursor && dateSet.has(cursor)) {
    streak += 1;
    cursor = shiftShanghaiDate(-1, cursor);
  }
  return streak;
}
