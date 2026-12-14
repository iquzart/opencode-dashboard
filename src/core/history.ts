import type { Model, Project, Tokens } from '../shared/types.ts';

export type Session = {
  id: string; projectID: string; parentID?: string; title?: string; agent?: string; created: number;
  updated: number; busy?: number; idle?: number; outcome?: string; tokens: Tokens; forked?: boolean;
};
export type Step = { id: string; created: number; completed?: number; agent: string; model: Model; tokens?: Tokens; skillLoads?: SkillUse[] };
export type SkillUse = { id: string; name: string; created: number };
export type Entry = { session: Session; steps: Step[]; skills?: SkillUse[]; attachments?: SkillUse[]; skillIndex?: number };
export type Event = { id: string; created: number; type: string; data: Record<string, unknown>; seq?: number };

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export const text = (value: unknown) => typeof value === 'string' ? value : undefined;
export const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const mode = (value: unknown) => value === 'build' || value === 'plan' ? value : undefined;

export function tokens(value: unknown): Tokens | undefined {
  const token = record(value);
  const cache = record(token.cache);
  const input = number(token.input), output = number(token.output), reasoning = number(token.reasoning);
  const read = number(cache.read), write = number(cache.write);
  if (input === undefined || output === undefined || reasoning === undefined || read === undefined || write === undefined) return;
  if (Math.min(input, output, reasoning, read, write) < 0) return;
  return { input, output, reasoning, cache: { read, write } };
}

export function session(value: unknown): Session {
  const row = record(value), time = record(row.time);
  const id = text(row.id), projectID = text(row.projectID), usage = tokens(row.tokens);
  const created = number(time.created), updated = number(time.updated);
  if (!id || !projectID || !usage || created === undefined || updated === undefined) throw new Error('Unexpected V2 session shape');
  return { id, projectID, created, updated, tokens: usage, parentID: text(row.parentID), title: text(row.title),
    agent: text(row.agent), busy: number(time.busy), idle: number(time.idle), outcome: text(row.outcome),
    forked: typeof record(row.fork).sessionID === 'string' };
}

export function step(value: unknown): Step {
  const row = record(value), time = record(row.time), model = record(row.model);
  const id = text(row.id), agent = text(row.agent), created = number(time.created);
  const modelID = text(model.id), providerID = text(model.providerID), usage = tokens(row.tokens);
  if (row.type !== 'assistant' || !id || !agent || !modelID || !providerID || created === undefined || (row.tokens != null && !usage)) {
    throw new Error('Unexpected V2 assistant message shape');
  }
  const skillLoads: SkillUse[] = [];
  for (const content of Array.isArray(row.content) ? row.content : []) {
    const tool = record(content), state = record(tool.state), toolTime = record(tool.time), call = text(tool.id);
    if (tool.type !== 'tool' || tool.name !== 'skill' || state.status !== 'completed' || !call || !Array.isArray(state.content)) continue;
    for (const output of state.content) {
      const result = record(output);
      const name = result.type === 'text' ? text(result.text)?.slice(0, 256).match(/^<skill_content name="([^"\r\n]{1,180})">/u)?.[1] : undefined;
      if (!name) continue;
      skillLoads.push({ id: `${id}:skill:${call}`, name, created: number(toolTime.completed) ?? number(toolTime.created) ?? created });
      break;
    }
  }
  return { id, agent, created, completed: number(time.completed), model: { id: modelID, providerID }, tokens: usage, skillLoads };
}

export function page(value: unknown): { data: unknown[]; next?: string } {
  const row = record(value), cursor = record(row.cursor);
  if (!Array.isArray(row.data) || !row.cursor || (cursor.next != null && typeof cursor.next !== 'string')) {
    throw new Error('Unexpected V2 pagination shape');
  }
  return { data: row.data, next: text(cursor.next) };
}

export function project(value: unknown): Project {
  const row = record(value);
  const id = text(row.id), canonical = text(row.canonical);
  if (!id || !canonical) throw new Error('Unexpected V2 project shape');
  return { id, name: text(row.name) || canonical.replace(/\/$/, '').split('/').at(-1) || canonical };
}

export function event(value: unknown): Event | undefined {
  const row = record(value), id = text(row.id), type = text(row.type), created = number(row.created);
  if (!id || !type || created === undefined) return;
  return { id, type, created, data: record(row.data), seq: number(record(row.durable).seq) };
}
