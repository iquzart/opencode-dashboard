import type { Tokens } from '../src/shared/types.ts';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const quantity = (value: number) => compact.format(value).toLowerCase();
export const count = (value: number) => value.toLocaleString('en-US');
export const moment = (time: number) => new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(time);
export const clock = (time: number) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(time);
export const fullTokens = (value: Tokens) => value.input + value.output + value.reasoning + value.cache.read + value.cache.write;
export const cachePercent = (value: Tokens) => value.input + value.cache.read ? `${Math.round(100 * value.cache.read / (value.input + value.cache.read))}% cached` : 'cache n/a';

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const tail = `${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  return hours ? `${hours}:${tail}` : tail;
}
