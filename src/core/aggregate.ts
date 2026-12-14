import type { AgentChartRow, Breakdown, ChartBucket, Model, Period, SessionCard, Tokens, Usage, UsageChartPeriod } from '../shared/types.ts';
import { mode, type Entry, type Step } from './history.ts';

export const zero = (): Tokens => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
export const total = (tokens: Tokens) => tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
export const cached = (tokens: Tokens) => tokens.input + tokens.cache.read ? tokens.cache.read / (tokens.input + tokens.cache.read) : undefined;

export function add(target: Tokens, value: Tokens) {
  target.input += value.input; target.output += value.output; target.reasoning += value.reasoning;
  target.cache.read += value.cache.read; target.cache.write += value.cache.write;
}

export const modelName = (model: Model) => `${model.providerID} / ${model.id}`;
export const periods: Period[] = ['Overall', 'Today', 'This Week', 'This Month', 'Last Month'];
const dayKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const offset = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const monday = (date: Date) => offset(date, -((date.getDay() + 6) % 7));

export function ranges(now: Date): Record<Period, { from?: number; to: number }> {
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  return {
    Overall: { to: +now }, Today: { from: +offset(now, 0), to: +now }, 'This Week': { from: +monday(now), to: +now },
    'This Month': { from: +month, to: +now }, 'Last Month': { from: +new Date(now.getFullYear(), now.getMonth() - 1, 1), to: +month },
  };
}

function push(rows: Map<string, Breakdown>, name: string, step: Step) {
  const key = JSON.stringify([name, step.model.providerID, step.model.id]);
  const row = rows.get(key) ?? { name, model: step.model, calls: 0, tokens: zero() };
  row.calls++;
  if (step.tokens) add(row.tokens, step.tokens);
  rows.set(key, row);
}

const ordered = (rows: Map<string, Breakdown>) => [...rows.values()].sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name));

function inheritedMode(entries: Map<string, Entry>, entry: Entry) {
  const seen = new Set<string>([entry.session.id]);
  let parent = entry.session.parentID;
  let delegated = entry.session.created;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const ancestor = entries.get(parent);
    if (!ancestor) break;
    if (!ancestor.session.parentID) {
      let closest: Step | undefined;
      for (const candidate of ancestor.steps) {
        if (mode(candidate.agent) && candidate.created <= delegated && (!closest || candidate.created > closest.created)) closest = candidate;
      }
      return mode(closest?.agent);
    }
    delegated = ancestor.session.created;
    parent = ancestor.session.parentID;
  }
}

function stepMode(entries: Map<string, Entry>, entry: Entry, step: Step) {
  if (entry.session.parentID) return inheritedMode(entries, entry);
  return mode(step.agent);
}

const inheritedHistory = (entry: Entry, step: Step) => entry.session.forked && step.created < entry.session.created;

export function card(entries: Map<string, Entry>, entry: Entry): SessionCard {
  const agents = new Map<string, Breakdown>(), modes = new Map<string, Breakdown>();
  for (const step of entry.steps) {
    if (inheritedHistory(entry, step)) continue;
    push(agents, step.agent, step);
    const current = stepMode(entries, entry, step);
    if (current) push(modes, current, step);
  }
  const { id, projectID, parentID, title, created, updated, tokens } = entry.session;
  return { id, projectID, parentID, title, created, updated, tokens, agents: ordered(agents), modes: ordered(modes) };
}

const hourMilliseconds = 3_600_000;

function recordBucket(buckets: Map<number, ChartBucket>, start: number, model: string, amount: number) {
  const bucket = buckets.get(start) ?? emptyBucket(start);
  bucket.calls++;
  bucket.tokens += amount;
  if (amount) bucket.models[model] = (bucket.models[model] ?? 0) + amount;
  buckets.set(start, bucket);
}

function emptyBucket(start: number): ChartBucket { return { start, calls: 0, tokens: 0, average: 0, models: Object.create(null) }; }

export function aggregate(entries: Map<string, Entry>, projectID: string, now = new Date()): Usage {
  const totals = { Overall: zero(), Today: zero(), 'This Week': zero(), 'This Month': zero(), 'Last Month': zero() };
  const windows = ranges(now), days = new Map<number, ChartBucket>(), todayHours = new Map<number, ChartBucket>(), hours = new Map<number, number>();
  const todayStart = +offset(now, 0);
  const agentRows = new Map<string, Breakdown>(), modeRows = new Map<string, Breakdown>(), counts = new Map<string, number>();
  const chartAgents = new Map(periods.map(period => [period, new Map<string, AgentChartRow>()]));
  let earliest: number | undefined;
  let sessions = 0;
  for (const entry of entries.values()) {
    if (projectID && entry.session.projectID !== projectID) continue;
    sessions++;
    for (const step of entry.steps) {
      if (step.created >= +now || inheritedHistory(entry, step)) continue;
      const date = new Date(step.created), start = +offset(date, 0);
      const model = modelName(step.model), amount = step.tokens ? total(step.tokens) : 0;
      earliest = Math.min(earliest ?? start, start);
      recordBucket(days, start, model, amount);
      if (step.created >= todayStart) recordBucket(todayHours, todayStart + Math.floor((step.created - todayStart) / hourMilliseconds) * hourMilliseconds, model, amount);
      hours.set(date.getHours(), (hours.get(date.getHours()) ?? 0) + 1);
      counts.set(step.agent, (counts.get(step.agent) ?? 0) + 1);
      push(agentRows, step.agent, step);
      const current = stepMode(entries, entry, step);
      if (current) push(modeRows, current, step);
      for (const period of periods) {
        if (step.created < (windows[period].from ?? -Infinity) || step.created >= windows[period].to) continue;
        if (step.tokens) add(totals[period], step.tokens);
        const agents = chartAgents.get(period)!;
        const agent = agents.get(step.agent) ?? { name: step.agent, calls: 0, tokens: 0 };
        agent.calls++;
        agent.tokens += amount;
        agents.set(step.agent, agent);
      }
    }
  }
  const charts = Object.fromEntries(periods.map(period => {
    const hourly = period === 'Today', { from, to } = windows[period];
    const buckets: ChartBucket[] = [];
    const source = hourly ? todayHours : days;
    let rolling = 0;
    for (let start = from ?? earliest ?? to; start < to; start = hourly ? start + hourMilliseconds : +offset(new Date(start), 1)) {
      const bucket = source.get(start) ?? emptyBucket(start);
      rolling += bucket.tokens - (buckets.at(-5)?.tokens ?? 0);
      buckets.push({ ...bucket, average: rolling / Math.min(buckets.length + 1, 5) });
    }
    const chart: UsageChartPeriod = { unit: hourly ? 'hour' : 'day', buckets, agents: [...chartAgents.get(period)!.values()] };
    return [period, chart];
  })) as Usage['charts'];
  const best = <Key,>(values: Iterable<[Key, number]>) => [...values].sort((left, right) => right[1] - left[1] || String(left[0]).localeCompare(String(right[0])))[0]?.[0];
  let currentStreak = 0, longestStreak = 0, run = 0, last = '';
  const active = [...days.keys()].sort((left, right) => left - right).map(start => dayKey(new Date(start)));
  for (const key of active) {
    const date = new Date(`${key}T12:00:00`);
    run = dayKey(offset(date, -1)) === last ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    last = key;
  }
  if (last === dayKey(now) || last === dayKey(offset(now, -1))) currentStreak = run;
  return { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, totals, charts,
    sessions, agents: ordered(agentRows), modes: ordered(modeRows), currentStreak, longestStreak,
    mostActiveDay: best([...days].map(([start, day]) => [dayKey(new Date(start)), day.calls])), busiestHour: best(hours), topAgent: best(counts) };
}
