import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { add, aggregate, cached, card, total, zero } from '../src/core/aggregate.ts';
import { decodeSSE, OpenCode } from '../src/core/api.ts';
import { Collector } from '../src/core/collector.ts';
import { tokens, type Entry, type Event, type Session, type Step } from '../src/core/history.ts';
import { Activity } from '../src/core/live.ts';
import { latestTodos } from '../src/core/todos.ts';
import { compare, toolStats } from '../src/core/stats.ts';
import { insights, safePermission } from '../src/core/insights.ts';
import { Access } from '../src/http/auth.ts';
import { routes } from '../src/http/routes.ts';
import type { Dashboard } from '../src/shared/types.ts';

const fixture = JSON.parse(await readFile(new URL('./fixtures/opencode-v2-live-steps.json', import.meta.url), 'utf8')) as (Omit<Event, 'id' | 'created'> & { elapsedMilliseconds: number })[];
const local = (day: number, hour = 12) => +new Date(2026, 11, day, hour);
const fixtureEvents = () => fixture.map((event, index) => ({ ...event, id: `fixture-${index}`, created: local(12) + event.elapsedMilliseconds }));
const model = { id: 'model', providerID: 'provider' };
const session = (id: string, projectID = 'project', parentID?: string): Session => ({ id, projectID, parentID, created: local(12), updated: local(13), tokens: zero() });

test('aggregates four real step samples, local ranges, trailing average, and project scope', () => {
  const steps = fixtureEvents().filter(event => event.type === 'session.step.ended').map((event, index): Step => ({
    id: String(event.data.assistantMessageID), agent: 'build', model, created: local(12 + Math.floor(index / 2)), tokens: tokens(event.data.tokens),
  }));
  const entries = new Map<string, Entry>([['root', { session: session('root'), steps }], ['other', { session: session('other', 'other'), steps }]]);
  const usage = aggregate(entries, 'project', new Date(local(14)));
  assert.equal(usage.charts.Overall.buckets.length, 3);
  assert.equal(usage.charts.Today.buckets.length, 12);
  assert.equal(usage.sessions, 1);
  assert.equal(usage.currentStreak, 2);
  assert.equal(usage.longestStreak, 2);
  assert.equal(usage.agents[0].calls, 4);
  assert.equal(usage.totals.Overall.input, 12);
  assert.equal(usage.totals.Overall.output, 36);
  assert.equal(usage.totals.Overall.cache.read, 13_111);
  assert.equal(usage.totals.Overall.cache.write, 4_403);
  assert.equal(cached(usage.totals.Overall), 13_111 / 13_123);
  assert.equal(total(usage.totals['This Month']), 17_562);
  assert.equal(total(usage.totals['This Week']), 0);
  assert.equal(usage.charts['This Month'].buckets.at(-1)?.average, 17_562 / 5);
});

test('mode is attributed to the parent mode at child creation, not its latest mode', () => {
  const rootSteps = [
    { id: 'first', created: local(12, 10), agent: 'build', model },
    { id: 'second', created: local(12, 15), agent: 'plan', model },
  ];
  const entry = { session: session('child', 'project', 'root'), steps: [{ id: 'agent', created: local(12, 13), agent: 'explore', model }] };
  const entries = new Map<string, Entry>([['root', { session: session('root'), steps: rootSteps }], ['child', entry]]);
  assert.equal(card(entries, entry).agents[0].name, 'explore');
  assert.equal(card(entries, entry).modes[0].name, 'build');
});

test('omits history inherited before a fork from token and step totals', () => {
  const entry = { session: { ...session('fork'), forked: true }, steps: [
    { id: 'inherited', created: local(11), agent: 'build', model, tokens: { ...zero(), input: 99 } },
    { id: 'new', created: local(12), agent: 'build', model, tokens: { ...zero(), input: 1 } },
  ] };
  const entries = new Map([['fork', entry]]);
  assert.equal(aggregate(entries, '', new Date(local(13))).totals.Overall.input, 1);
  assert.equal(card(entries, entry).agents[0].calls, 1);
});

test('all charts follow the selected local period and project', () => {
  const now = new Date(2026, 11, 16, 12, 30);
  const steps = [
    { id: 'old', created: +new Date(2026, 8, 1), agent: 'old', model, tokens: { ...zero(), input: 9 } },
    { id: 'prior', created: +new Date(2026, 10, 1), agent: 'plan', model, tokens: { ...zero(), input: 4 } },
    { id: 'this-month', created: +new Date(2026, 11, 1), agent: 'build', model, tokens: { ...zero(), input: 2 } },
    { id: 'this-week', created: +new Date(2026, 11, 14), agent: 'build', model, tokens: { ...zero(), input: 3 } },
    { id: 'today', created: +now - 1, agent: 'build', model: { ...model, id: 'second' }, tokens: { ...zero(), output: 5 } },
    { id: 'future', created: +now, agent: 'build', model, tokens: { ...zero(), input: 99 } },
  ];
  const entries = new Map([['root', { session: session('root'), steps }],
    ['other', { session: session('other', 'other'), steps: [steps[4]] }]]);
  const { charts, totals } = aggregate(entries, 'project', now);
  const expected = { Overall: 23, Today: 5, 'This Week': 8, 'This Month': 10, 'Last Month': 4 } as const;
  for (const period of Object.keys(expected) as (keyof typeof expected)[]) {
    const { agents, buckets } = charts[period];
    assert.equal(buckets.reduce((sum, bucket) => sum + bucket.tokens, 0), expected[period]);
    assert.equal(agents.reduce((sum, agent) => sum + agent.tokens, 0), total(totals[period]));
    assert.equal(buckets.reduce((sum, bucket) => sum + Object.values(bucket.models).reduce((inner, value) => inner + value, 0), 0), expected[period]);
  }
  assert.equal(charts.Today.unit, 'hour');
  assert.equal(charts.Today.buckets.at(-1)?.start, +new Date(2026, 11, 16, 12));
  assert.equal(charts.Today.buckets.at(-1)?.calls, 1);
  assert.equal(charts['This Week'].buckets.length, 3);
  assert.equal(charts['Last Month'].buckets.length, 30);
  assert.deepEqual(charts['Last Month'].agents, [{ name: 'plan', calls: 1, tokens: 4 }]);
  assert.ok(charts.Overall.buckets.length > 60);
});

test('replays real events idempotently and preserves only display-safe activity', () => {
  const events = fixtureEvents(), activity = new Activity();
  for (const event of [...events, ...events]) activity.apply(event);
  const id = String(events[0].data.sessionID);
  const sessions = new Map([[id, session(id, 'project-2')]]);
  assert.equal(activity.list(sessions, local(12) + 20_000)[0].status, 'done');
  assert.equal(activity.feed(sessions)[0].label, 'Execution succeeded');
  assert.equal(activity.feed(sessions).length, 13);
  const sample: Event[] = [
    { id: 'shell-start', created: local(14), type: 'session.shell.started', data: { sessionID: id, shell: { id: 'shell', command: 'private command' } } },
    { id: 'waiting', created: local(14) + 1, type: 'permission.asked', data: { sessionID: id, id: 'request', message: 'private message' } },
  ];
  for (const event of sample) activity.apply(event);
  assert.equal(activity.list(sessions, local(14) + 2)[0].status, 'waiting');
  assert.doesNotMatch(JSON.stringify(activity.feed(sessions)), /private/);
});

test('decodes fractured SSE frames and rejects upstream failure frames', async () => {
  const wire = 'data: {"type":\r\ndata: "server.connected"}\r\n\r\nevent: effect/http-api/stream/failure\r\n\r\n';
  const body = new ReadableStream({ start(controller) {
    for (const part of wire.match(/.{1,7}|\n|\r/g) ?? []) controller.enqueue(new TextEncoder().encode(part));
    controller.close();
  } });
  const frames = decodeSSE(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
  assert.deepEqual((await frames.next()).value, { type: 'server.connected' });
  await assert.rejects(frames.next(), /SSE reported a failure/);
});

test('live activity shows phases and project association without exposing command or response content', () => {
  const activity = new Activity();
  const sessions = new Map([['root', session('root', 'project-one')]]);
  const started = local(14);
  const send = (type: string, offset: number, data: Event['data'] = {}) => activity.apply({
    id: `phase-${offset}`, type, created: started + offset, data: { sessionID: 'root', ...data },
  });
  const current = () => activity.list(sessions, started + 50)[0];
  send('session.execution.started', 1);
  send('session.reasoning.started', 2, { text: 'private reasoning' });
  assert.equal(current().activity, 'Model reasoning');
  send('session.text.started', 3, { text: 'private response' });
  assert.equal(current().activity, 'Writing a response');
  send('session.shell.started', 4, { shell: { id: 'shell', command: 'private command' } });
  assert.equal(current().activity, 'Running a shell command');
  send('permission.asked', 5, { id: 'request', action: 'shell', resources: ['git private argument'] });
  assert.equal(current().activity, 'Waiting for permission: git');
  assert.equal(current().projectID, 'project-one');
  assert.equal(activity.feed(sessions)[0].projectID, 'project-one');
  assert.doesNotMatch(JSON.stringify([current(), activity.feed(sessions)]), /private/);
  send('session.execution.succeeded', 6);
  assert.equal(current().activity, undefined);
});

test('validates stats and makes differences visible', async () => {
  const asOf = local(14), usage = aggregate(new Map(), '', new Date(asOf));
  add(usage.totals.Today, { ...zero(), input: 3 });
  const checks = await compare(async path => {
    const query = new URL(path, 'http://localhost').searchParams;
    assert.equal(query.get('timezone'), usage.timezone);
    return { data: { range: { from: 0, to: Number(query.get('to')) }, tokens: zero(), models: [], activity: [] } };
  }, usage, '', asOf);
  assert.equal(checks[0].status, 'match');
  assert.match(checks[1].detail, /input \+3/);
  assert.equal((await compare(async () => ({ data: {} }), usage, '', asOf))[0].status, 'unavailable');
});

test('reads the latest successful todo list, applies live updates, and handles clearing', () => {
  const activity = new Activity();
  const sessions = new Map([['root', session('root')]]);
  const at = local(14), todo = { content: 'Check the layout', status: 'in_progress' };
  const tool = (status: string, completed: number, todos: unknown[]) => ({ type: 'tool', name: 'todowrite',
    time: { completed }, state: { status, input: { todos }, content: [{ text: 'not the todo list' }] } });
  const snapshot = latestTodos([{ type: 'assistant', content: [tool('completed', at, [todo]),
    tool('error', at + 2, []), tool('completed', at - 1, [])] }]);
  assert.deepEqual(snapshot, { updated: at, todos: [todo] });
  activity.seed(sessions.get('root')!, true, []);
  activity.seedTodos('root', snapshot!);
  const current = () => activity.list(sessions, at + 10)[0].todos;
  assert.deepEqual(current(), [todo]);
  const send = (type: string, offset: number, data: Event['data']) => activity.apply({
    id: `todo-${offset}`, type, created: at + offset, data: { sessionID: 'root', id: 'call', ...data },
  });
  send('session.tool.input.started', 1, { name: 'todowrite' });
  send('session.tool.failed', 2, { metadata: { todos: [] } });
  assert.deepEqual(current(), [todo]);
  send('session.tool.success', 3, { executed: true, metadata: { todos: [] } });
  assert.deepEqual(current(), []);
  activity.seedTodos('root', snapshot!);
  assert.deepEqual(current(), []);
  send('session.execution.succeeded', 4, {});
  assert.equal(current(), undefined);
});

test('todo API falls back to persisted assistant history and reads the exact completed tool call', async mock => {
  const client = new OpenCode('http://127.0.0.1:49374', 'test');
  const todos = [{ content: 'Saved checklist item', status: 'pending' }];
  const message = { type: 'assistant', content: [{ type: 'tool', id: 'todo-call', name: 'todowrite', time: { completed: 42 },
    state: { status: 'completed', input: { todos } } }] };
  const paths: string[] = [];
  mock.mock.method(client, 'json', async (path: string) => {
    paths.push(path);
    if (path.endsWith('/context')) return { data: [] };
    if (path.includes('/message?')) return { data: [message], cursor: {} };
    return { data: message };
  });
  assert.deepEqual(await client.sessionTodos('ses-1'), { updated: 42, todos });
  assert.equal(paths[0], '/api/session/ses-1/context');
  assert.match(paths[1], /type=assistant/);
  assert.deepEqual(await client.messageTodos('ses-1', 'msg-1', 'todo-call'), { updated: 42, todos });
  assert.equal(await client.messageTodos('ses-1', 'msg-1', 'different-call'), undefined);
});

test('ranks historical skill loads and agent handoffs by project', () => {
  const root: Entry = { session: session('root'), steps: [{ id: 'earlier', created: local(12, 9), agent: 'plan', model },
    { id: 'later', created: local(12, 18), agent: 'build', model }] };
  const child: Entry = { session: { ...session('child', 'project', 'root'), outcome: 'succeeded' },
    steps: [{ id: 'child-step', created: local(12, 13), agent: 'explore', model }], skills: [
      { id: 'skill-1', name: 'test-skill', created: local(12, 13) }, { id: 'skill-2', name: 'test-skill', created: local(13) }] };
  const entries = new Map([['root', root], ['child', child], ['other', { ...child, session: session('other', 'other', 'missing') }]]);
  const ranked = insights(entries, 'project');
  assert.deepEqual(ranked.flows, [{ from: 'plan', to: 'explore', sessions: 1, tokens: 0, succeeded: 1, failed: 0 }]);
  assert.deepEqual(ranked.skills, [{ name: 'test-skill', loads: 2, sessions: 1, latest: local(13) }]);
  assert.equal(ranked.agents.length, 3);
  assert.equal(insights(entries, '').unattributedFlows, 1);
});

test('permission rankings only retain safe categories and resolve matching requests', () => {
  const activity = new Activity();
  const sessions = new Map([['root', session('root')]]);
  const payload = { sessionID: 'root', id: 'request', action: 'bash', resources: ['/usr/bin/git clone https://secret.test/private'], message: 'secret' };
  activity.apply({ id: 'asked', type: 'permission.asked', created: local(12), data: payload });
  assert.deepEqual(activity.permissionSummary(sessions, 'project').permissions, [{ name: 'git', scope: 'command', requests: 1, rejected: 0, approved: 0, pending: 1 }]);
  activity.apply({ id: 'reply', type: 'permission.replied', created: local(12) + 1, data: { sessionID: 'root', requestID: 'request', reply: 'reject' } });
  const stored = activity.permissionCache(sessions);
  assert.equal(stored[0].result, 'rejected');
  assert.doesNotMatch(JSON.stringify(stored), /secret|clone|usr\/bin/);
  assert.equal(safePermission({ action: 'bash', resources: ['/private/sensitive-command secret'] }).name, 'Other shell commands');
  assert.equal(safePermission({ action: 'my-secret-action', resources: [] }).name, 'Other actions');
  const restored = new Activity();
  restored.restorePermissions(stored, local(12));
  assert.equal(restored.permissionSummary(sessions, 'project').permissions[0].rejected, 1);
  assert.deepEqual(restored.permissionSummary(sessions, 'another').permissions, []);
});

test('tool rankings request detailed, period-scoped OpenCode statistics', async () => {
  const tools = await toolStats(async path => {
    const url = new URL(path, 'http://localhost');
    assert.equal(url.pathname, '/api/experimental/session/stats');
    assert.equal(url.searchParams.get('project'), 'one');
    assert.equal(url.searchParams.get('tools'), 'detail');
    assert.ok(url.searchParams.has('from'));
    return { data: { tools: { mode: 'detail', usage: [
      { name: 'grep', calls: 1, succeeded: 0, failed: 1, unfinished: 0 },
      { name: 'read', calls: 3, succeeded: 2, failed: 0, unfinished: 1, durationP50: 12 },
    ] } } };
  }, 'one', 'This Week');
  assert.equal(tools[0].name, 'read');
  assert.equal(tools[0].durationP50, 12);
  await assert.rejects(toolStats(async () => ({ data: { tools: { mode: 'summary' } } }), '', 'Overall'), /response changed/);
});

test('collector reads paginated history and active snapshot with GET only', async mock => {
  const directory = await mkdtemp(join(tmpdir(), 'opencode-dashboard-test-'));
  const created = Date.now() - 5000;
  const sessionData = { id: 'ses-root', projectID: 'project', time: { created, updated: created + 1 }, tokens: zero(), title: '<script>safe text</script>' };
  const newerIdle = { ...sessionData, id: 'ses-newer-idle', time: { created: created + 2, updated: created + 3 } };
  let releaseHistory = () => {};
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
  let readHistory = 0;
  let emit: (event: Event) => void = () => { throw new Error('Event stream not open'); };
  mock.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, 'http://127.0.0.1:49374');
    assert.equal(options.method, 'GET');
    if (url.pathname === '/api/event') {
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected"}\n\n'));
        emit = event => { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)); };
        options.signal?.addEventListener('abort', () => controller.close(), { once: true });
      } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === '/api/project') return Response.json([{ id: 'project', canonical: '/local/project' }]);
    if (url.pathname === '/api/session/active') return Response.json({ data: { 'ses-root': { type: 'running' } } });
    if (url.pathname === '/api/session') return url.searchParams.has('cursor') ? Response.json({ data: [sessionData], cursor: {} }) : Response.json({ data: [newerIdle], cursor: { next: 'next' } });
    if (url.pathname.endsWith('/message')) {
      if (!url.pathname.includes('/ses-root/')) return Response.json({ data: [], cursor: {} });
      if (url.searchParams.get('type') === 'skill') return Response.json({ data: [], cursor: {} });
      if (url.searchParams.get('type') === 'user') return Response.json({ data: [{ type: 'user', id: 'prompt', time: { created },
        text: 'never expose', skills: [{ id: 'attached', name: 'attached-skill', text: 'never expose' }] }], cursor: {} });
      readHistory++;
      await historyGate;
      return Response.json({ data: [{ type: 'assistant', id: 'message', agent: 'build', model, time: { created }, tokens: { ...zero(), input: 2 }, content: [
        { type: 'tool', id: 'loaded', name: 'skill', time: { created }, state: { status: 'completed', content: [{ type: 'text', text: '<skill_content name="tool-skill">\nnever expose' }] } },
        { type: 'tool', id: 'failed', name: 'skill', time: { created }, state: { status: 'error', content: [{ type: 'text', text: '<skill_content name="not-loaded">' }] } },
        { type: 'text', text: '<skill_content name="not-a-tool">' },
      ] }], cursor: {} });
    }
    if (url.pathname.endsWith('/permission')) return Response.json({ data: [{ id: 'ask' }] });
    if (url.pathname.endsWith('/context')) return Response.json({ data: [{ type: 'assistant', content: [{ type: 'tool', name: 'todowrite',
      time: { completed: created }, state: { status: 'completed', input: { todos: [{ content: 'Check the layout', status: 'pending' }] } } }] }] });
    if (url.pathname.endsWith('/message/msg-live')) return Response.json({ data: { type: 'assistant', content: [{ type: 'tool', id: 'call-live', name: 'todowrite',
      time: { completed: created + 10 }, state: { status: 'completed', input: { todos: [{ content: 'Live update', status: 'completed' }] } } }] } });
    if (url.pathname.endsWith('/log')) return new Response('data: {"type":"log.synced"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    throw new Error('Unexpected mock path');
  });
  const collector = new Collector(directory, async () => new OpenCode('http://127.0.0.1:49374', 'test'));
  const task = collector.run();
  try {
    const deadline = Date.now() + 2000;
    while (collector.snapshot('', 1).live.every(item => item.status !== 'waiting') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(collector.snapshot('', 1).sessions[0]?.id, 'ses-root');
    releaseHistory();
    while (Date.now() < deadline) {
      const current = collector.snapshot('', 5);
      if (current.usage) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const result = collector.snapshot('', 5);
    assert.equal(result.live.find(item => item.id === 'ses-root')?.status, 'waiting');
    assert.equal(result.live.find(item => item.id === 'ses-root')?.todos?.[0]?.content, 'Check the layout');
    assert.equal(collector.snapshot('', 1).sessions[0]?.id, 'ses-root');
    assert.equal(result.usage?.totals.Overall.input, 2);
    assert.equal(result.projects[0].name, 'project');
    assert.deepEqual(result.insights?.skills.map(skill => skill.name), ['attached-skill', 'tool-skill']);
    assert.doesNotMatch(JSON.stringify(result), /never expose/);
    assert.equal(readHistory, 1);
    emit({ id: 'input', type: 'session.tool.input.started', created: created + 5, data: { sessionID: 'ses-root', id: 'call-live', name: 'todowrite' } });
    emit({ id: 'success', type: 'session.tool.success', created: created + 10, data: { sessionID: 'ses-root', id: 'call-live', assistantMessageID: 'msg-live', executed: true } });
    const liveTodo = () => collector.snapshot('', 5).live.find(item => item.id === 'ses-root')?.todos?.[0]?.content;
    const liveDeadline = Date.now() + 2000;
    while (liveTodo() !== 'Live update' && Date.now() < liveDeadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(liveTodo(), 'Live update');
    const agentEvents = collector.snapshot('project', 5).live.find(item => item.id === 'ses-root')?.recentEvents;
    assert.ok(agentEvents);
    assert.ok(agentEvents.some(event => event.label === 'todowrite succeeded'));
    assert.ok(agentEvents.every(event => event.sessionID === 'ses-root'));
  } finally { releaseHistory(); collector.stop(); await task; await rm(directory, { recursive: true, force: true }); }
});

test('OpenCode replies only to the reviewed, unchanged request and sends no persistent approval', async mock => {
  const client = new OpenCode('http://127.0.0.1:49374', 'test');
  let resources = ['git status'];
  let reply: unknown;
  mock.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, 'http://127.0.0.1:49374');
    if (options.method === 'GET') return Response.json({ data: { id: 'per-1', sessionID: 'ses-1', action: 'shell', resources, metadata: { private: 'not exposed' } } });
    assert.equal(url.pathname, '/api/session/ses-1/permission/per-1/reply');
    reply = JSON.parse(String(options.body));
    return new Response(null, { status: 204 });
  });
  const first = await client.reviewPermission('ses-1', 'per-1');
  assert.equal('metadata' in first, false);
  resources = ['git diff'];
  await assert.rejects(client.replyPermission('ses-1', 'per-1', 'once', first.fingerprint), { status: 409 });
  assert.equal(reply, undefined);
  const current = await client.reviewPermission('ses-1', 'per-1');
  await client.replyPermission('ses-1', 'per-1', 'once', current.fingerprint);
  assert.deepEqual(reply, { decision: 'once' });
  await client.replyPermission('ses-1', 'per-1', 'reject', current.fingerprint);
  assert.deepEqual(reply, { decision: 'reject' });
});

test('permission review preserves long messages and resources without truncation', async mock => {
  const client = new OpenCode('http://127.0.0.1:49374', 'test');
  const message = 'Long OpenCode question. '.repeat(3000);
  let resources = Array.from({ length: 40 }, (_, index) => `resource-${index}-${'x'.repeat(5000)}`);
  mock.mock.method(client, 'json', async () => ({ data: { id: 'per-1', sessionID: 'ses-1', action: 'shell', message, resources } }));
  const review = await client.reviewPermission('ses-1', 'per-1');
  assert.equal(review.message, message);
  assert.deepEqual(review.resources, resources);
  resources = [];
  assert.deepEqual((await client.reviewPermission('ses-1', 'per-1')).resources, []);
  resources = ['x'.repeat(512 * 1024)];
  await assert.rejects(client.reviewPermission('ses-1', 'per-1'), { status: 413 });
});

test('HTTP handler rejects unauthenticated, wrong Host, cross-origin and replayed token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'opencode-dashboard-http-'));
  const tokenFile = join(directory, 'token');
  const host = '127.0.0.1:4747', access = new Access(host);
  await writeFile(tokenFile, access.bootstrap, { mode: 0o600 });
  await writeFile(join(directory, 'opencode.svg'), '<svg/>');
  const dashboard: Dashboard = { status: 'connected', projects: [], sessions: [], sessionCount: 0, feed: [], live: [], comparisons: [] };
  const source = { snapshot: () => dashboard, stats: async () => [], tools: async () => [], subscribe: () => () => undefined };
  const handle = routes(source, access, directory, tokenFile);
  const fingerprint = 'a'.repeat(64);
  let replies = 0;
  const enabled = routes(source, access, directory, tokenFile, {
    reviewPermission: async () => ({ action: 'shell', resources: ['git status'], fingerprint }),
    replyPermission: async (session, request, decision) => {
      assert.deepEqual([session, request, decision], ['ses-1', 'per-1', 'once']); replies++;
    },
  });
  async function invoke(url: string, headers: Record<string, string> = {}, method = 'GET', body = '', handler = handle) {
    const request = Object.assign(Readable.from([body]), { url, method, headers: { host, ...headers } }) as unknown as IncomingMessage;
    const result = { status: 0, body: '', headers: {} as Record<string, string> };
    const response = { setHeader: () => undefined, writeHead: (status: number, headers: Record<string, string>) => {
      result.status = status; result.headers = headers;
    }, end: (text: string) => { result.body = text; } } as unknown as ServerResponse;
    await handler(request, response);
    return result;
  }
  try {
    assert.equal((await invoke('/api/dashboard')).status, 401);
    assert.equal((await invoke('/api/tools')).status, 401);
    assert.equal((await invoke('/api/live')).status, 401);
    assert.equal((await invoke('/login', { host: 'example.test' })).status, 403);
    const form = { origin: `http://${host}`, 'content-type': 'application/x-www-form-urlencoded' };
    const body = new URLSearchParams({ token: access.bootstrap }).toString();
    assert.match((await invoke('/login')).body, /src="\/opencode.svg"/);
    assert.equal((await invoke('/opencode.svg')).status, 200);
    assert.match((await invoke('/auth/exchange', form, 'POST', 'token=wrong')).body, /role="alert"/);
    assert.equal((await invoke('/auth/exchange', { ...form, origin: 'null' }, 'POST', body)).status, 403);
    const exchange = await invoke('/auth/exchange', form, 'POST', body);
    assert.equal(exchange.status, 303);
    assert.match(exchange.headers['Set-Cookie'], /HttpOnly; SameSite=Strict/);
    await assert.rejects(readFile(tokenFile), { code: 'ENOENT' });
    const cookie = exchange.headers['Set-Cookie'].split(';')[0];
    const json = { origin: `http://${host}`, 'content-type': 'application/json', cookie };
    const target = { sessionID: 'ses-1', requestID: 'per-1' };
    const review = '/api/permissions/review', reply = '/api/permissions/reply';
    assert.equal((await invoke(review, json, 'POST', JSON.stringify(target))).status, 403);
    assert.equal((await invoke(review, { ...json, cookie: '' }, 'POST', JSON.stringify(target), enabled)).status, 401);
    assert.equal((await invoke(review, { ...json, origin: 'http://wrong' }, 'POST', JSON.stringify(target), enabled)).status, 403);
    assert.equal(JSON.parse((await invoke(review, json, 'POST', JSON.stringify(target), enabled)).body).fingerprint, fingerprint);
    assert.equal((await invoke(reply, json, 'POST', JSON.stringify({ ...target, decision: 'always', fingerprint }), enabled)).status, 400);
    assert.equal((await invoke(reply, json, 'POST', JSON.stringify({ ...target, decision: 'once' }), enabled)).status, 400);
    assert.equal((await invoke(reply, json, 'POST', JSON.stringify({ ...target, decision: 'once', fingerprint }), enabled)).status, 204);
    assert.equal(replies, 1);
    assert.equal((await invoke('/api/dashboard', { cookie })).status, 200);
    assert.equal((await invoke('/api/tools?period=wrong', { cookie })).status, 400);
    assert.equal((await invoke('/api/tools?period=Today', { cookie })).status, 200);
    assert.equal((await invoke('/api/dashboard', { cookie, host: 'wrong' })).status, 403);
    assert.equal((await invoke('/api/dashboard', { cookie, origin: 'http://wrong' })).status, 403);
    assert.equal((await invoke('/auth/exchange', form, 'POST', body)).status, 401);
    assert.equal((await invoke('/auth/logout', { cookie }, 'POST')).status, 403);
    assert.equal((await invoke('/auth/logout', form, 'POST')).status, 401);
    let streamClosed = false;
    access.onLogout(() => { streamClosed = true; });
    const logout = await invoke('/auth/logout', { ...form, cookie }, 'POST');
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.Location, '/login');
    assert.match(logout.headers['Set-Cookie'], /Max-Age=0/);
    assert.ok(streamClosed);
    assert.equal((await invoke('/api/dashboard', { cookie })).status, 401);
    assert.equal((await invoke('/auth/exchange', form, 'POST', body)).status, 401);
    assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
    const fresh = new URLSearchParams({ token: (await readFile(tokenFile, 'utf8')).trim() }).toString();
    assert.equal((await invoke('/auth/exchange', form, 'POST', fresh)).status, 303);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
