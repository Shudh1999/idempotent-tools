/** A duration in milliseconds, or a string such as `"500ms"`, `"30s"`, `"10m"`, `"24h"` or `"7d"`. */
export type Duration = number | `${number}${'ms' | 's' | 'm' | 'h' | 'd'}`;

const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function toMs(value: Duration, name: string): number {
  let ms: number;
  if (typeof value === 'number') {
    ms = value;
  } else {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/.exec(String(value));
    if (!match) throw new TypeError(`idempotent-tools: invalid ${name} "${String(value)}". Use a number of ms or a string like "30s", "10m", "24h".`);
    ms = Number(match[1]) * UNITS[match[2]!]!;
  }
  if (!Number.isFinite(ms) || ms <= 0) throw new RangeError(`idempotent-tools: ${name} must be a positive duration.`);
  return Math.round(ms);
}
