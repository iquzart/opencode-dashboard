import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { event, number, page, project, record, session, step, text, type Event, type SkillUse, type Step } from './history.ts';
import { latestTodos } from './todos.ts';
import { createHmac, randomBytes } from 'node:crypto';
import type { PermissionDecision, PermissionReview } from '../shared/types.ts';

export const eventTypes = [
  'project.updated', 'session.created', 'session.deleted', 'session.renamed', 'session.moved',
  'session.archived', 'session.unarchived', 'session.agent.selected', 'session.status', 'session.idle',
  'session.usage.updated', 'session.revert.staged', 'session.revert.committed', 'session.revert.cleared',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.step.ended', 'session.step.failed', 'session.tool.input.started',
  'session.text.started', 'session.reasoning.started', 'session.compaction.started', 'session.compaction.ended', 'session.retry.scheduled',
  'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.shell.started', 'session.shell.ended',
  'shell.exited', 'session.skill.activated', 'permission.asked', 'permission.replied',
];

export async function* decodeSSE(response: Response): AsyncGenerator<unknown> {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error('Expected OpenCode SSE');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', lines: string[] = [], bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
      if (buffer.length > 32_000_000) throw new Error('OpenCode SSE frame exceeds limit');
      const batch = buffer.split('\n');
      buffer = batch.pop() ?? '';
      for (const raw of batch) {
        const line = raw.replace(/\r$/, '');
        if (!line) {
          if (lines.length) yield JSON.parse(lines.join('\n')) as unknown;
          lines = []; bytes = 0;
        } else if (line.startsWith('data:')) {
          bytes += line.length;
          if (bytes > 32_000_000) throw new Error('OpenCode SSE frame exceeds limit');
          lines.push(line.slice(5).replace(/^ /, ''));
        } else if (/^event: ?effect\/http-api\/stream\/failure$/.test(line)) throw new Error('OpenCode SSE reported a failure');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class OpenCode {
  private permissionKey = randomBytes(32);
  private origin: string;
  private authorization: string;

  constructor(origin: string, password: string) {
    if (!/^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(origin) || !password) throw new Error('Invalid OpenCode loopback service settings');
    this.origin = new URL(origin).origin;
    this.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  }

  static async discover() {
    const home = homedir(), xdg = process.env.XDG_STATE_HOME;
    const stateRoot = xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'state');
    try {
      const [state, config] = await Promise.all([readFile(join(stateRoot, 'opencode', 'service.json'), 'utf8'),
        readFile(join(home, '.config', 'opencode', 'service.json'), 'utf8')]);
      return new OpenCode(text(record(JSON.parse(state)).url) ?? '', text(record(JSON.parse(config)).password) ?? '');
    } catch {
      throw new Error('Cannot discover OpenCode. Start the V2 background service and check its state and config files.');
    }
  }

  private async get(path: string, signal: AbortSignal, accept = 'application/json') {
    return this.request(path, signal, accept);
  }

  private async request(path: string, signal: AbortSignal, accept: string, body?: { decision: PermissionDecision }) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error('Refusing non-local OpenCode request');
    let response: Response;
    try {
      response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: 'manual', signal,
        headers: { Accept: accept, Authorization: this.authorization, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw new Error('Could not connect to the local OpenCode service');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(response.status);
    }
    return response;
  }

  private permissionPath(sessionID: string, requestID: string) {
    return `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}`;
  }

  async reviewPermission(sessionID: string, requestID: string): Promise<PermissionReview> {
    const data = record(record(await this.json(this.permissionPath(sessionID, requestID))).data);
    if (data.id !== requestID || data.sessionID !== sessionID) throw new HttpError(404);
    const action = text(data.action), message = text(data.message), resources: unknown = data.resources;
    if (!action || (data.message !== undefined && message === undefined) || !Array.isArray(resources) ||
      !resources.every((value): value is string => typeof value === 'string')) throw new HttpError(422);
    const review = { action, message, resources };
    const payload = JSON.stringify([sessionID, requestID, review]);
    if (resources.length > 2048 || Buffer.byteLength(payload) > 512 * 1024) throw new HttpError(413);
    const fingerprint = createHmac('sha256', this.permissionKey).update(payload).digest('hex');
    return { ...review, fingerprint };
  }

  async replyPermission(sessionID: string, requestID: string, decision: PermissionDecision, fingerprint: string) {
    if (decision !== 'once' && decision !== 'reject') throw new HttpError(400);
    if ((await this.reviewPermission(sessionID, requestID)).fingerprint !== fingerprint) throw new HttpError(409);
    const response = await this.request(`${this.permissionPath(sessionID, requestID)}/reply`, AbortSignal.timeout(10_000), 'application/json', { decision });
    if (response.status !== 204) { await response.body?.cancel(); throw new HttpError(502); }
  }

  async json(path: string): Promise<unknown> { return (await this.get(path, AbortSignal.timeout(15_000))).json(); }

  async listProjects() {
    const data = await this.json('/api/project?archived=true');
    if (!Array.isArray(data)) throw new Error('Unexpected V2 projects shape');
    return data.map(project);
  }

  async *pages(path: string, filters: Record<string, string>) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const params = new URLSearchParams(cursor ? { ...(filters.type ? { type: filters.type } : {}), cursor } : filters);
      const result = page(await this.json(`${path}?${params}`));
      yield result.data;
      cursor = result.next;
      if (cursor && seen.has(cursor)) throw new Error('OpenCode pagination returned a repeated cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
  }

  async getSession(id: string) {
    return session(record(await this.json(`/api/session/${encodeURIComponent(id)}`)).data);
  }

  async assistantMessages(id: string, previous: Step[] = []) {
    const known = new Map(previous.map(entry => [entry.id, entry]));
    const collected = new Map<string, Step>();
    for await (const rows of this.pages(`/api/session/${encodeURIComponent(id)}/message`, { type: 'assistant', limit: '100', order: 'desc' })) {
      const current = rows.map(step);
      for (const message of current) collected.set(message.id, message);
      if (current.some(message => known.has(message.id) && message.completed !== undefined && known.get(message.id)?.completed === message.completed)) {
        const boundary = current.at(-1)?.created ?? Infinity;
        for (const message of previous) if (message.created <= boundary && !collected.has(message.id)) collected.set(message.id, message);
        break;
      }
    }
    return [...collected.values()];
  }

  async active() {
    const data = record(await this.json('/api/session/active')).data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Unexpected V2 active sessions shape');
    return Object.entries(data).filter(([, value]) => record(value).type === 'running').map(([id]) => id);
  }

  async sessionTodos(id: string) {
    const path = `/api/session/${encodeURIComponent(id)}`;
    const { data } = record(await this.json(`${path}/context`));
    if (!Array.isArray(data)) throw new Error('Unexpected V2 session context shape');
    const current = latestTodos(data);
    if (current) return current;
    for await (const rows of this.pages(`${path}/message`, { type: 'assistant', limit: '100', order: 'desc' })) {
      const snapshot = latestTodos(rows);
      if (snapshot) return snapshot;
    }
  }

  async messageTodos(id: string, messageID: string, callID: string) {
    const path = `/api/session/${encodeURIComponent(id)}/message/${encodeURIComponent(messageID)}`;
    return latestTodos([record(await this.json(path)).data], callID);
  }

  async skillMessages(id: string, previous: SkillUse[] = []): Promise<SkillUse[]> {
    const skills = new Map<string, SkillUse>();
    const known = new Set(previous.map(item => item.id));
    for await (const rows of this.pages(`/api/session/${encodeURIComponent(id)}/message`, { type: 'skill', limit: '100', order: 'desc' })) {
      let converged = false;
      let boundary = Infinity;
      for (const value of rows) {
        const row = record(value), id = text(row.id), name = text(row.name), created = number(record(row.time).created);
        if (row.type !== 'skill' || !id || !name || created === undefined) throw new Error('Unexpected V2 skill message shape');
        skills.set(id, { id, name, created });
        boundary = Math.min(boundary, created);
        if (known.has(id)) converged = true;
      }
      if (converged) {
        for (const item of previous) if (item.created <= boundary && !skills.has(item.id)) skills.set(item.id, item);
        break;
      }
    }
    return [...skills.values()];
  }

  async attachedSkills(id: string, previous: SkillUse[] = []): Promise<SkillUse[]> {
    const skills = new Map<string, SkillUse>();
    const newestKnown = previous.reduce((latest, item) => Math.max(latest, item.created), -Infinity);
    for await (const rows of this.pages(`/api/session/${encodeURIComponent(id)}/message`, { type: 'user', limit: '100', order: 'desc' })) {
      let boundary = Infinity;
      for (const value of rows) {
        const row = record(value), id = text(row.id), created = number(record(row.time).created);
        if (row.type !== 'user' || !id || created === undefined) throw new Error('Unexpected V2 user message shape');
        boundary = Math.min(boundary, created);
        for (const attachment of Array.isArray(row.skills) ? row.skills : []) {
          const skill = record(attachment), name = text(skill.name), skillID = text(skill.id);
          if (name && skillID) {
            const key = `${id}:attachment:${skillID}`;
            skills.set(key, { id: key, name, created });
          }
        }
      }
      if (rows.length && boundary <= newestKnown) {
        for (const item of previous) if (item.created <= boundary && !skills.has(item.id)) skills.set(item.id, item);
        break;
      }
    }
    return [...skills.values()];
  }

  async permissions(id: string) {
    const { data } = record(await this.json(`/api/session/${encodeURIComponent(id)}/permission`));
    if (!Array.isArray(data)) throw new Error('Unexpected V2 pending permissions shape');
    return data.map(record).filter(item => typeof item.id === 'string');
  }

  async *stream(signal: AbortSignal) {
    const query = new URLSearchParams(eventTypes.map(type => ['types', type]));
    const response = await this.get(`/api/event?${query}`, signal, 'text/event-stream');
    for await (const value of decodeSSE(response)) {
      if (record(value).type === 'server.connected') { yield 'connected' as const; continue; }
      const parsed = event(value);
      if (parsed) yield parsed;
    }
  }

  async *log(id: string, after: number | undefined): AsyncGenerator<Event> {
    const query = new URLSearchParams({ follow: 'false' });
    if (after !== undefined) query.set('after', String(after));
    const response = await this.get(`/api/experimental/session/${encodeURIComponent(id)}/log?${query}`, AbortSignal.timeout(15_000), 'text/event-stream');
    for await (const value of decodeSSE(response)) {
      if (record(value).type === 'log.synced') break;
      const parsed = event(value);
      if (parsed) yield parsed;
    }
  }
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number) { super(`OpenCode returned HTTP ${status}`); this.status = status; }
}
