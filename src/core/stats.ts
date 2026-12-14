import { periods, ranges } from './aggregate.ts';
import { number, record, text, tokens } from './history.ts';
import type { Comparison, Period, Tokens, Usage } from '../shared/types.ts';
import { sortTools } from './insights.ts';

export async function toolStats(json: (path: string) => Promise<unknown>, project: string, period: Period) {
  const { from, to } = ranges(new Date())[period];
  const query = new URLSearchParams({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, to: String(to), tools: 'detail' });
  if (from !== undefined) query.set('from', String(from));
  if (project) query.set('project', project);
  const data = record(record(await json(`/api/experimental/session/stats?${query}`)).data);
  const tools = record(data.tools);
  if (tools.mode !== 'detail' || !Array.isArray(tools.usage)) throw new Error('OpenCode tool statistics response changed');
  return sortTools(tools.usage.map(value => {
    const row = record(value), name = text(row.name), calls = number(row.calls), succeeded = number(row.succeeded), failed = number(row.failed), unfinished = number(row.unfinished);
    if (!name || calls === undefined || succeeded === undefined || failed === undefined || unfinished === undefined) throw new Error('OpenCode tool statistics response changed');
    return { name, calls, succeeded, failed, unfinished, durationP50: number(row.durationP50) };
  }));
}

function stats(value: unknown) {
  const data = record(record(value).data), range = record(data.range);
  const usage = tokens(data.tokens), from = number(range.from), to = number(range.to);
  if (!usage || from === undefined || to === undefined || !Array.isArray(data.activity) || !Array.isArray(data.models)) {
    throw new Error('Experimental OpenCode stats response shape changed');
  }
  return { usage, from, to };
}

function deltas(local: Tokens, remote: Tokens) {
  return Object.entries({ input: local.input - remote.input, output: local.output - remote.output,
    reasoning: local.reasoning - remote.reasoning, 'cache read': local.cache.read - remote.cache.read,
    'cache write': local.cache.write - remote.cache.write }).filter(([, delta]) => delta !== 0);
}

export async function compare(json: (path: string) => Promise<unknown>, usage: Usage, project: string, asOf: number): Promise<Comparison[]> {
  const bounds = ranges(new Date(asOf));
  return Promise.all(periods.map(async period => {
    try {
      const { from, to } = bounds[period];
      const query = new URLSearchParams({ timezone: usage.timezone, to: String(to), tools: 'none' });
      if (from !== undefined) query.set('from', String(from));
      if (project) query.set('project', project);
      const remote = stats(await json(`/api/experimental/session/stats?${query}`));
      const differences = deltas(usage.totals[period], remote.usage);
      if (!differences.length) return { period, status: 'match', detail: 'All five token counters match OpenCode.' };
      const detail = differences.map(([field, delta]) => `${field} ${delta > 0 ? '+' : ''}${delta.toLocaleString()}`).join(', ');
      return { period, status: 'different', detail: `Assistant history minus OpenCode stats: ${detail}. The source totals differ; cause not verified.` };
    } catch (error) {
      return { period, status: 'unavailable', detail: error instanceof Error && /^(Experimental OpenCode|OpenCode returned|Could not connect)/.test(error.message)
        ? error.message : 'Experimental OpenCode stats could not be read' };
    }
  }));
}
