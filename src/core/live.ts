import type { FeedItem, LiveSession } from '../shared/types.ts';
import { add, zero } from './aggregate.ts';
import { number, record, text, tokens, type Event, type Session } from './history.ts';
import { safePermission } from './insights.ts';
import type { PermissionRank } from '../shared/types.ts';
import { readTodos, type TodoSnapshot } from './todos.ts';

export type ObservedPermission = Pick<PermissionRank, 'name' | 'scope'> & { id: string; sessionID: string; time: number; result: 'pending' | 'approved' | 'rejected'; projectID?: string };

type Run = { status: LiveSession['status']; started?: number; updated: number; outcome?: string; tool?: string; skill?: string; phase?: string;
  pending: Set<string>; calls: Map<string, string>; agent?: string; tokens?: ReturnType<typeof zero>; todo?: TodoSnapshot };

const finishes: Record<string, string> = {
  'session.execution.succeeded': 'succeeded', 'session.execution.failed': 'failed', 'session.execution.interrupted': 'interrupted',
};

export class Activity {
  private runs = new Map<string, Run>();
  private seen = new Set<string>();
  private shellSessions = new Map<string, string>();
  private reportedShells = new Set<string>();
  private items: FeedItem[] = [];
  private observed = new Map<string, ObservedPermission>();
  private since?: number;

  observeFrom(time: number) { this.since ??= time; }

  restorePermissions(rows: ObservedPermission[], since?: number) {
    this.since = since;
    for (const row of rows) this.observed.set(row.id, row);
  }

  permissionCache(sessions: Map<string, Session>) {
    return [...this.observed.values()].map(row => ({ ...row, projectID: sessions.get(row.sessionID)?.projectID ?? row.projectID }));
  }

  permissionSummary(sessions: Map<string, Session>, project: string) {
    const ranks = new Map<string, PermissionRank>();
    for (const item of this.observed.values()) {
      if (project && (sessions.get(item.sessionID)?.projectID ?? item.projectID) !== project) continue;
      const key = `${item.scope}:${item.name}`;
      const row = ranks.get(key) ?? { name: item.name, scope: item.scope, requests: 0, rejected: 0, approved: 0, pending: 0 };
      row.requests++; if (item.result !== 'pending') row[item.result]++;
      else if (this.runs.get(item.sessionID)?.pending.has(item.id)) row.pending++;
      ranks.set(key, row);
    }
    return { permissions: [...ranks.values()].sort((left, right) => right.requests - left.requests || left.name.localeCompare(right.name)), permissionsSince: this.since };
  }

  private observe(id: string, sessionID: string, data: unknown, time: number) {
    if (this.observed.has(id)) return;
    this.observeFrom(time);
    this.observed.set(id, { id, sessionID, time, ...safePermission(data), result: 'pending' });
    if (this.observed.size > 10_000) {
      const oldest = this.observed.values().next().value!;
      this.observed.delete(oldest.id);
      this.since = this.observed.values().next().value?.time;
    }
  }

  private run(id: string, time: number) {
    let run = this.runs.get(id);
    if (!run) {
      run = { status: 'idle', updated: time, pending: new Set(), calls: new Map() };
      this.runs.set(id, run);
    }
    return run;
  }

  forget(id: string) { this.runs.delete(id); }

  seedTodos(id: string, snapshot: TodoSnapshot) {
    const run = this.run(id, snapshot.updated);
    if (!run.todo || snapshot.updated >= run.todo.updated) run.todo = snapshot;
  }

  toolName(sessionID: string, callID: string) { return this.runs.get(sessionID)?.calls.get(callID); }

  isPending(sessionID: string, requestID: string) { return this.runs.get(sessionID)?.pending.has(requestID) ?? false; }

  resolvedPermission(sessionID: string, requestID: string, decision: 'once' | 'reject') {
    this.runs.get(sessionID)?.pending.delete(requestID);
    const observed = this.observed.get(requestID);
    if (observed) observed.result = decision === 'once' ? 'approved' : 'rejected';
  }

  inFlight() {
    return [...this.runs].filter(([, run]) => run.status === 'running' || run.pending.size > 0).map(([id]) => id);
  }

  seed(session: Session, active: boolean, permissions: Record<string, unknown>[]) {
    if (!active && !permissions.length && !this.runs.has(session.id)) return;
    const run = this.run(session.id, session.updated);
    run.pending = new Set();
    for (const permission of permissions) {
      const id = text(permission.id);
      if (id) { run.pending.add(id); this.observe(id, session.id, permission, Date.now()); }
    }
    if (active) {
      run.status = 'running';
      run.started ??= session.busy;
    } else {
      if (run.status === 'running') run.status = session.outcome ? 'done' : 'idle';
      if (run.status !== 'done') run.started = undefined;
    }
  }

  apply(event: Event) {
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    if (this.seen.size > 12_000) this.seen.delete(this.seen.values().next().value!);
    const { type, data, created } = event;
    const shell = record(data.shell), shellID = text(shell.id) ?? text(data.id);
    const id = text(data.sessionID) ?? (type === 'shell.exited' && shellID ? this.shellSessions.get(shellID) : undefined);
    const call = text(data.id), skill = text(data.name);
    let label: string | undefined;
    const run = id ? this.run(id, created) : undefined;
    const current = run && created >= run.updated;
    if (run && current) run.updated = created;
    if (run && current && type === 'session.execution.started') {
      run.status = 'running'; run.started = created; run.tool = undefined; run.skill = undefined;
      run.phase = 'Starting execution';
      run.calls.clear(); run.pending.clear(); run.tokens = zero(); run.outcome = undefined;
    } else if (run && current && finishes[type]) {
      run.status = 'done'; run.outcome = finishes[type]; run.pending.clear(); run.tool = undefined; run.phase = undefined;
    }
    switch (type) {
      case 'session.created': label = data.parentID ? 'Subagent started' : 'Session created'; break;
      case 'session.execution.started': label = 'Execution started'; break;
      case 'session.execution.succeeded': case 'session.execution.failed': case 'session.execution.interrupted': label = `Execution ${finishes[type]}`; break;
      case 'session.status':
        if (current && record(data.status).type === 'busy') run.status = 'running';
        if (current && record(data.status).type === 'idle' && run.status !== 'done') run.status = 'idle';
        break;
      case 'session.idle': if (current && run.status !== 'done') run.status = 'idle'; break;
      case 'session.step.started':
        if (current) { run.status = 'running'; run.started ??= created; run.agent = text(data.agent); run.phase = 'Starting a model step'; }
        break;
      case 'session.text.started': if (current) run.phase = 'Writing a response'; break;
      case 'session.reasoning.started': if (current) run.phase = 'Model reasoning'; break;
      case 'session.compaction.started': if (current) run.phase = 'Compacting context'; label = 'Context compaction started'; break;
      case 'session.compaction.ended': if (current) run.phase = 'Context compacted'; label = 'Context compacted'; break;
      case 'session.retry.scheduled': if (current) run.phase = 'Waiting to retry'; label = 'Retry scheduled'; break;
      case 'session.step.ended': {
        const usage = tokens(data.tokens);
        if (current && run.tokens && usage) add(run.tokens, usage);
        if (current) run.phase = 'Model step finished';
        label = 'Step ended'; break;
      }
      case 'session.step.failed': label = 'Step failed'; break;
      case 'session.tool.input.started':
        if (run && call && skill) { run.calls.set(call, skill); if (current) { run.tool = skill; run.phase = `Preparing ${skill}`; } }
        break;
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const name = (call && run?.calls.get(call)) || undefined;
        if (id && name === 'todowrite' && type === 'session.tool.success' && data.executed === true) {
          const todos = readTodos(record(data.metadata).todos);
          if (todos) this.seedTodos(id, { updated: created, todos });
        }
        const outcome = type === 'session.tool.called' ? 'started' : type === 'session.tool.success' ? 'succeeded' : 'failed';
        if (current) {
          run.tool = outcome === 'started' ? name ?? 'Tool' : undefined;
          run.phase = outcome === 'started' ? (name ? `Running ${name}` : 'Running a tool') : `${name ?? 'Tool'} ${outcome}`;
        }
        label = name ? `${name} ${outcome}` : `Tool ${outcome}`;
        break;
      }
      case 'session.shell.started':
        if (id && shellID) this.shellSessions.set(shellID, id);
        if (current) { run.tool = 'Shell'; run.phase = 'Running a shell command'; }
        label = 'Shell started'; break;
      case 'session.shell.ended': case 'shell.exited': {
        const code = number(shell.exit) ?? number(data.exit);
        if (current) { run.tool = undefined; run.phase = code === undefined ? 'Shell finished' : `Shell exited (${code})`; }
        if (shellID) this.shellSessions.delete(shellID);
        if (!shellID || !this.reportedShells.has(shellID)) {
          label = code === undefined ? 'Shell ended' : `Shell exited (${code})`;
          if (shellID && code !== undefined) {
            this.reportedShells.add(shellID);
            if (this.reportedShells.size > 1000) this.reportedShells.delete(this.reportedShells.values().next().value!);
          }
        }
        break;
      }
      case 'session.skill.activated':
        if (current) { run.skill = skill; run.phase = skill ? `Loaded ${skill} skill` : 'Loaded a skill'; }
        label = skill ? `Skill loaded: ${skill}` : 'Skill loaded'; break;
      case 'permission.asked':
        if (current && call) run.pending.add(call);
        if (id && call) this.observe(call, id, data, created);
        label = `Permission requested: ${safePermission(data).name}`; break;
      case 'permission.replied': {
        const request = text(data.requestID);
        if (current && request) run.pending.delete(request);
        const observed = request && this.observed.get(request);
        if (observed && (data.reply === 'reject' || data.reply === 'always' || data.reply === 'once')) {
          observed.result = data.reply === 'reject' ? 'rejected' : 'approved';
        }
        label = data.reply === 'reject' ? 'Permission rejected' : 'Permission answered'; break;
      }
    }
    if (label) {
      this.items.push({ id: event.id, time: created, sessionID: id, projectID: text(data.projectID), kind: type, label });
      this.items.sort((left, right) => right.time - left.time);
      this.items.length = Math.min(200, this.items.length);
    }
  }

  list(sessions: Map<string, Session>, now: number) {
    const recent = [...sessions.values()].sort((left, right) => right.updated - left.updated).slice(0, 8);
    const ids = new Set([...this.runs.keys(), ...recent.map(session => session.id)]);
    const results: LiveSession[] = [];
    for (const id of ids) {
      const session = sessions.get(id), run = this.runs.get(id);
      if (!session) continue;
      if (!recent.includes(session) && !(run && (run.status === 'running' || run.pending.size || run.updated > now - 30 * 60_000))) continue;
      const requestID = run?.pending.values().next().value;
      const request = requestID ? this.observed.get(requestID) : undefined;
      const activity = requestID ? request ? `Waiting for permission: ${request.name}` : 'Waiting for permission' :
        run?.status === 'running' ? run.phase ?? 'Execution in progress' : undefined;
      results.push({ id, projectID: session.projectID, parentID: session.parentID, label: run?.agent || session.agent || session.title || id,
        status: run?.pending.size ? 'waiting' : run?.status ?? (session.outcome ? 'done' : 'idle'),
        started: run?.started, updated: run?.updated ?? session.updated, outcome: run?.outcome ?? session.outcome,
        tool: run?.tool, skill: run?.skill, tokens: run?.tokens, activity, todos: run?.status === 'running' || run?.pending.size ? run?.todo?.todos : undefined,
        pendingPermissions: run?.pending.size ? [...run.pending].map(id => ({ id, label: this.observed.get(id)?.name ?? 'Permission request' })) : undefined });
    }
    const present = new Set(results.map(session => session.id));
    for (const item of results) {
      if (!item.parentID || present.has(item.parentID)) continue;
      const parent = sessions.get(item.parentID);
      if (!parent) continue;
      present.add(parent.id);
      results.push({ id: parent.id, projectID: parent.projectID, parentID: parent.parentID,
        label: parent.agent || parent.title || parent.id, status: parent.outcome ? 'done' : 'idle', updated: parent.updated, tokens: parent.tokens });
    }
    return results.sort((left, right) => right.updated - left.updated);
  }

  feed(sessions: Map<string, Session>) {
    return this.items.map(item => ({ ...item, projectID: item.projectID ?? (item.sessionID ? sessions.get(item.sessionID)?.projectID : undefined) }));
  }
}
