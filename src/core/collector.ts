import type { Dashboard, Period, PermissionDecision, Project } from '../shared/types.ts';
import { aggregate, card } from './aggregate.ts';
import { HttpError, OpenCode } from './api.ts';
import { loadCache, saveCache } from './cache.ts';
import { session, text, type Entry, type Event, type Session } from './history.ts';
import { Activity } from './live.ts';
import { compare, toolStats } from './stats.ts';
import { insights } from './insights.ts';

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const skillIndex = 1;
const metadataEvents = new Set(['session.created', 'session.renamed', 'session.moved', 'session.archived', 'session.unarchived', 'session.agent.selected']);
const historyEvents = new Set(['session.step.ended', 'session.step.failed', 'session.usage.updated', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted', 'session.revert.staged', 'session.revert.committed', 'session.revert.cleared', 'session.skill.activated']);

async function each<Value>(items: Value[], callback: (item: Value) => Promise<void>, workers = 5) {
  let index = 0;
  const results = await Promise.allSettled(Array.from({ length: Math.min(workers, items.length) }, async () => {
    while (index < items.length) await callback(items[index++]);
  }));
  const failure = results.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

export class Collector {
  private directory: string;
  private discover: () => Promise<OpenCode>;
  private client?: OpenCode;
  private controller = new AbortController();
  private state: Dashboard['status'] = 'loading';
  private historyError?: string;
  private liveError?: string;
  private entries = new Map<string, Entry>();
  private sessions = new Map<string, Session>();
  private sequences = new Map<string, number>();
  private activity = new Activity();
  private projects: Project[] = [];
  private dirty = new Map<string, boolean>();
  private savedAt = 0;
  private ready = false;
  private busy = false;
  private dirtyTimer?: ReturnType<typeof setTimeout>;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private views = new Map<string, { updated: number; usage: ReturnType<typeof aggregate> }>();
  private comparisons = new Map<string, { time: number; value: ReturnType<typeof compare> }>();
  private toolsCache = new Map<string, { time: number; value: ReturnType<typeof toolStats> }>();
  private permissionTimer?: ReturnType<typeof setTimeout>;
  private saveQueue = Promise.resolve();
  private todoReads = new Map<string, Promise<void>>();
  private permissionReplies = new Set<string>();

  async reviewPermission(session: string, request: string) {
    if (!this.client || this.state !== 'connected') throw new HttpError(503);
    if (!this.activity.isPending(session, request)) throw new HttpError(404);
    return this.client.reviewPermission(session, request);
  }

  async replyPermission(session: string, request: string, decision: PermissionDecision, fingerprint: string) {
    const client = this.client;
    if (!client || this.state !== 'connected') throw new HttpError(503);
    if (!this.activity.isPending(session, request)) throw new HttpError(404);
    const key = `${session}/${request}`;
    if (this.permissionReplies.has(key)) throw new HttpError(409);
    this.permissionReplies.add(key);
    try {
      await client.replyPermission(session, request, decision, fingerprint);
      this.activity.resolvedPermission(session, request, decision);
      this.notify();
      if (this.ready) void this.persist();
    } finally { this.permissionReplies.delete(key); }
  }

  constructor(directory: string, discover = OpenCode.discover) { this.directory = directory; this.discover = discover; }

  private notify() {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => { this.notifyTimer = undefined; for (const listener of this.listeners) listener(); }, 120);
    this.notifyTimer.unref();
  }

  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  private changed() { this.views.clear(); this.insightCache.clear(); this.notify(); }

  private usage(projectID: string) {
    if (!this.ready) return;
    let view = this.views.get(projectID);
    if (!view || Date.now() - view.updated > 30_000) {
      const updated = Date.now();
      view = { updated, usage: aggregate(this.entries, projectID, new Date(updated)) };
      if (this.views.size >= 32) this.views.delete(this.views.keys().next().value!);
      this.views.set(projectID, view);
    }
    return view;
  }

  private insightCache = new Map<string, ReturnType<typeof insights>>();

  private insights(project: string) {
    if (!this.ready) return;
    let result = this.insightCache.get(project);
    if (!result) {
      result = insights(this.entries, project);
      if (this.insightCache.size >= 32) this.insightCache.delete(this.insightCache.keys().next().value!);
      this.insightCache.set(project, result);
    }
    return { ...result, ...this.activity.permissionSummary(this.sessions, project) };
  }

  snapshot(projectID: string, limit: number): Dashboard {
    const feed = this.activity.feed(this.sessions).filter(item => !projectID || item.projectID === projectID);
    const bySession = new Map<string, Dashboard['feed']>();
    for (const event of feed) {
      if (!event.sessionID) continue;
      const events = bySession.get(event.sessionID) ?? [];
      if (events.length < 15) events.push(event);
      bySession.set(event.sessionID, events);
    }
    const live = this.activity.list(this.sessions, Date.now()).filter(item => !projectID || item.projectID === projectID)
      .map(item => ({ ...item, recentEvents: bySession.get(item.id) }));
    const active = new Set(live.filter(item => item.status === 'running' || item.status === 'waiting').map(item => item.id));
    const scoped = new Map([...this.entries].filter(([, entry]) => !projectID || entry.session.projectID === projectID));
    for (const id of active) {
      const session = this.sessions.get(id);
      if (session && !scoped.has(id)) scoped.set(id, { session, steps: [] });
    }
    const entries = [...scoped.values()].sort((left, right) => Number(active.has(right.session.id)) - Number(active.has(left.session.id)) ||
      right.session.updated - left.session.updated);
    return { status: this.state, historyError: this.historyError, liveError: this.liveError, projects: this.projects,
      usage: this.usage(projectID)?.usage, sessions: entries.slice(0, limit).map(entry => card(this.entries, entry)), sessionCount: entries.length,
      live,
      feed: feed.slice(0, 60), comparisons: [],
      updated: this.savedAt || undefined, insights: this.insights(projectID) };
  }

  async tools(project: string, period: Period) {
    const client = this.client;
    if (!client) throw new Error('OpenCode is not connected');
    const key = JSON.stringify([project, period]);
    const entry = this.toolsCache.get(key);
    if (entry && Date.now() - entry.time < 45_000) return entry.value;
    const value = toolStats(path => client.json(path), project, period).catch((error: unknown) => { this.toolsCache.delete(key); throw error; });
    if (this.toolsCache.size >= 32) this.toolsCache.delete(this.toolsCache.keys().next().value!);
    this.toolsCache.set(key, { time: Date.now(), value });
    return value;
  }

  async stats(projectID: string) {
    const view = this.usage(projectID), client = this.client;
    if (!view || !client) return [];
    let entry = this.comparisons.get(projectID);
    if (!entry || Date.now() - entry.time > 60_000) {
      entry = { time: Date.now(), value: compare(path => client.json(path), view.usage, projectID, view.updated) };
      if (this.comparisons.size >= 32) this.comparisons.delete(this.comparisons.keys().next().value!);
      this.comparisons.set(projectID, entry);
    }
    return entry.value;
  }

  private persist() {
    this.saveQueue = this.saveQueue.then(async () => {
      this.savedAt = Date.now();
      try { await saveCache(this.directory, { savedAt: this.savedAt, entries: [...this.entries.values()], sequences: [...this.sequences],
        permissions: this.activity.permissionCache(this.sessions), permissionsSince: this.activity.permissionSummary(this.sessions, '').permissionsSince }); }
      catch { this.historyError = 'History is available, but its local cache could not be saved.'; }
    });
    return this.saveQueue;
  }

  private async update(client: OpenCode, current: Session, full: boolean) {
    const old = this.entries.get(current.id);
    this.sessions.set(current.id, current);
    if (!old) this.notify();
    const reindex = full || old?.skillIndex !== skillIndex;
    const [steps, skills, attachments] = await Promise.all([client.assistantMessages(current.id, reindex ? [] : old?.steps),
      client.skillMessages(current.id, full ? [] : old?.skills), client.attachedSkills(current.id, reindex ? [] : old?.attachments)]);
    this.entries.set(current.id, { session: current, steps, skills, attachments, skillIndex });
  }

  private apply(event: Event) {
    this.activity.apply(event);
    if ((event.type === 'permission.asked' || event.type === 'permission.replied') && !this.permissionTimer) {
      this.permissionTimer = setTimeout(() => { this.permissionTimer = undefined; if (this.ready) void this.persist(); }, 2000);
      this.permissionTimer.unref();
    }
    const id = text(event.data.sessionID);
    const client = this.client;
    if (id && client && event.type === 'session.execution.started') {
      void this.refreshTodos(client, id).catch(() => undefined);
    }
    if (id && client && event.type === 'session.tool.success') {
      const call = text(event.data.id), message = text(event.data.assistantMessageID);
      if (call && message && this.activity.toolName(id, call) === 'todowrite') void this.refreshTodoMessage(client, id, message, call);
    }
    if (id && event.seq !== undefined) this.sequences.set(id, Math.max(event.seq, this.sequences.get(id) ?? -1));
    if (event.type === 'session.deleted' && id) {
      this.entries.delete(id); this.sessions.delete(id); this.sequences.delete(id); this.activity.forget(id); this.dirty.delete(id);
      this.changed();
    } else if (id && (metadataEvents.has(event.type) || historyEvents.has(event.type) ||
      (!this.sessions.has(id) && (event.type === 'session.execution.started' || event.type === 'permission.asked')))) {
      this.dirty.set(id, this.dirty.get(id) || event.type.startsWith('session.revert.'));
      this.queue();
    } else if (event.type === 'project.updated') {
      void this.client?.listProjects().then(projects => { this.projects = projects; this.notify(); }).catch(() => undefined);
    }
    this.notify();
  }

  private refreshTodos(client: OpenCode, id: string) {
    const pending = this.todoReads.get(id);
    if (pending) return pending;
    const request = client.sessionTodos(id).then(snapshot => {
      if (snapshot) this.activity.seedTodos(id, snapshot);
    }).finally(() => { this.todoReads.delete(id); this.notify(); });
    this.todoReads.set(id, request);
    return request;
  }

  private async refreshTodoMessage(client: OpenCode, id: string, message: string, call: string) {
    for (const delay of [0, 250, 750]) {
      if (delay) await wait(delay);
      if (this.controller.signal.aborted) return;
      try {
        const snapshot = await client.messageTodos(id, message, call);
        if (snapshot) { this.activity.seedTodos(id, snapshot); this.notify(); return; }
      } catch { continue; }
    }
    await this.refreshTodos(client, id).catch(() => undefined);
  }

  private queue() {
    if (this.dirtyTimer || this.busy || !this.dirty.size || this.controller.signal.aborted) return;
    this.dirtyTimer = setTimeout(() => { this.dirtyTimer = undefined; void this.flush(); }, 1000);
    this.dirtyTimer.unref();
  }

  private async flush() {
    const client = this.client;
    if (!client || this.busy || !this.dirty.size) return;
    this.busy = true;
    const items = [...this.dirty];
    this.dirty.clear();
    try {
      let failed = false;
      await each(items, async ([id, full]) => {
        try { await this.update(client, await client.getSession(id), full); }
        catch (error) {
          if (error instanceof HttpError && error.status === 404) { this.entries.delete(id); this.sessions.delete(id); }
          else { failed = true; this.dirty.set(id, full || Boolean(this.dirty.get(id))); }
        }
      });
      this.historyError = failed ? 'Some sessions could not be refreshed; retrying.' : undefined;
      await this.persist();
    } finally { this.busy = false; this.changed(); this.queue(); }
  }

  private async reconcile(client: OpenCode, watermarks: Map<string, number>) {
    while (this.busy && !this.controller.signal.aborted) await wait(100);
    this.busy = true;
    try {
      const [projects, active] = await Promise.all([client.listProjects(), client.active()]);
      this.projects = projects;
      const fresh = new Map<string, Session>();
      for await (const rows of client.pages('/api/session', { limit: '100', order: 'desc' })) {
        for (const raw of rows) { const current = session(raw); fresh.set(current.id, current); }
      }
      for (const id of active) if (!fresh.has(id)) fresh.set(id, await client.getSession(id));
      const changed = [...fresh.values()].filter(current => {
        const old = this.entries.get(current.id)?.session;
        return !old || this.entries.get(current.id)?.skillIndex !== skillIndex || old.updated !== current.updated || old.projectID !== current.projectID || JSON.stringify(old.tokens) !== JSON.stringify(current.tokens);
      });
      const activeSet = new Set(active);
      const previouslyActive = this.activity.inFlight().filter(id => fresh.has(id));
      for (const current of fresh.values()) this.sessions.set(current.id, current);
      for (const id of this.entries.keys()) if (!fresh.has(id) && !this.dirty.has(id)) {
        this.entries.delete(id); this.sessions.delete(id); this.sequences.delete(id); this.activity.forget(id);
      }
      const backfill = new Set([...active, ...previouslyActive, ...changed.filter(current => current.updated > Date.now() - 15 * 60_000).map(current => current.id),
        ...[...fresh.values()].sort((left, right) => right.updated - left.updated).slice(0, 10).map(current => current.id)]);
      let partial = false;
      await each([...backfill], async id => {
        try {
          for await (const item of client.log(id, watermarks.get(id))) {
            this.activity.apply(item);
            if (item.seq !== undefined) this.sequences.set(id, Math.max(this.sequences.get(id) ?? -1, item.seq));
          }
        } catch { partial = true; }
      });
      const currentActive = new Set(await client.active());
      const permissionIDs = new Set([...activeSet, ...currentActive, ...previouslyActive]);
      await each([...permissionIDs], async id => {
        try {
          const current = this.sessions.get(id) ?? await client.getSession(id);
          this.sessions.set(id, current);
          const pending = await client.permissions(id);
          this.activity.seed(current, currentActive.has(id), pending);
        } catch { partial = true; }
      });
      await each(this.activity.inFlight(), async id => {
        try { await this.refreshTodos(client, id); } catch { partial = true; }
      });
      this.liveError = partial ? 'Some live activity could not be backfilled.' : undefined;
      this.notify();
      await each(changed, current => {
        const old = this.entries.get(current.id);
        const unchanged = old?.session.updated === current.updated && JSON.stringify(old.session.tokens) === JSON.stringify(current.tokens);
        return this.update(client, current, !unchanged);
      });
      this.ready = true;
      this.historyError = undefined;
      await this.persist();
    } catch {
      this.historyError = 'Could not synchronize OpenCode history or active sessions. Retrying; cached data may be stale.';
      throw new Error('OpenCode reconciliation failed');
    } finally { this.busy = false; this.changed(); this.queue(); }
  }

  async run() {
    const cached = await loadCache(this.directory);
    if (cached) {
      for (const entry of cached.entries) { this.entries.set(entry.session.id, entry); this.sessions.set(entry.session.id, entry.session); }
      this.sequences = new Map(cached.sequences); this.savedAt = cached.savedAt; this.ready = true; this.changed();
      this.activity.restorePermissions(cached.permissions ?? [], cached.permissionsSince);
    }
    let delay = 1000;
    let first = true;
    while (!this.controller.signal.aborted) {
      const connection = new AbortController();
      let sync: Promise<boolean> | undefined;
      const signal = AbortSignal.any([this.controller.signal, connection.signal]);
      const opening = setTimeout(() => connection.abort(), 15_000);
      opening.unref();
      try {
        const client = this.client = await this.discover();
        for await (const item of client.stream(signal)) {
          if (item === 'connected') {
            clearTimeout(opening);
            this.activity.observeFrom(Date.now());
            const watermark = first ? new Map<string, number>() : new Map(this.sequences);
            this.state = 'connected'; this.liveError = undefined; delay = 1000; this.notify();
            sync ??= this.reconcile(client, watermark).then(() => true, () => { connection.abort(); return false; });
          } else this.apply(item);
        }
      } catch { this.liveError = 'Could not read the OpenCode event stream.'; }
      finally { clearTimeout(opening); if (sync && await sync) first = false; }
      if (this.controller.signal.aborted) break;
      this.state = 'reconnecting'; this.liveError = 'OpenCode stream disconnected. Reconnecting…'; this.notify();
      await wait(delay);
      delay = Math.min(15_000, delay * 2);
    }
  }

  stop() { this.controller.abort(); if (this.dirtyTimer) clearTimeout(this.dirtyTimer); if (this.permissionTimer) { clearTimeout(this.permissionTimer); if (this.ready) void this.persist(); } }
}
