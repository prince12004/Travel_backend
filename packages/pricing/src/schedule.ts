const DAY = 86_400_000;
const EPOCH = Date.UTC(2026, 0, 3);

/**
 * Departures on a fixed schedule (every `everyDays` from a set epoch), so the
 * same dates come back whichever day the list is generated. Only dates at
 * least three weeks out are offered.
 */
export function upcomingDepartures(count: number, everyDays: number, phase: number, now = Date.now()) {
  const earliest = Math.floor(now / DAY) * DAY + 21 * DAY;
  const anchor = EPOCH + (phase % everyDays) * DAY;
  const first = anchor + Math.ceil((earliest - anchor) / (everyDays * DAY)) * everyDays * DAY;
  return Array.from({ length: count }, (_, index) => new Date(first + index * everyDays * DAY).toISOString().slice(0, 10));
}
