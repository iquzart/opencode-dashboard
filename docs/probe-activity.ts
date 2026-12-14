type RecordValue = Record<string, unknown>;
type Read = (path: string, accept?: string, signal?: AbortSignal) => Promise<Response>;

const eventTypes = [
  'session.created', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted', 'session.step.started',
  'session.step.ended', 'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'session.shell.started', 'session.shell.ended', 'shell.exited', 'session.skill.activated',
  'permission.asked', 'permission.replied',
];

function object(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}

function finite(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function tokenFields(value: unknown) {
  const { input, output, reasoning, cache } = object(value);
  const { read, write } = object(cache);
  const values = [input, output, reasoning, read, write];
  if (values.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) return undefined;
  return { input, output, reasoning, cache: { read, write } };
}

function sanitizer() {
  const aliases = new Map<string, string>();
  let start: number | undefined;
  function alias(kind: string, value: unknown) {
    if (typeof value !== 'string' || !value) return undefined;
    const key = `${kind}:${value}`;
    if (!aliases.has(key)) aliases.set(key, `${kind}-${aliases.size + 1}`);
    return aliases.get(key);
  }
  return (value: unknown) => {
    const event = object(value);
    if (typeof event.type !== 'string' || !eventTypes.includes(event.type)) return undefined;
    const source = object(event.data);
    const data: RecordValue = { sessionID: alias('session', source.sessionID) };
    switch (event.type) {
      case 'session.created':
        data.parentID = alias('session', source.parentID);
        data.projectID = alias('project', source.projectID);
        break;
      case 'session.step.started': {
        data.assistantMessageID = alias('message', source.assistantMessageID);
        data.agent = source.agent === 'build' || source.agent === 'plan' ? source.agent : alias('agent', source.agent);
        const model = object(source.model);
        data.model = { id: alias('model', model.id), providerID: alias('provider', model.providerID) };
        break;
      }
      case 'session.step.ended':
        data.assistantMessageID = alias('message', source.assistantMessageID);
        data.tokens = tokenFields(source.tokens);
        break;
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed':
        data.id = alias('tool-call', source.id);
        data.assistantMessageID = alias('message', source.assistantMessageID);
        break;
      case 'session.shell.started':
      case 'session.shell.ended': {
        const shell = object(source.shell);
        data.shell = { id: alias('shell', shell.id), exit: finite(shell.exit) };
        break;
      }
      case 'shell.exited':
        data.id = alias('shell', source.id);
        data.exit = finite(source.exit);
        break;
      case 'session.skill.activated':
        data.name = alias('skill', source.name);
        break;
      case 'permission.asked':
        data.id = alias('permission', source.id);
        break;
      case 'permission.replied':
        data.requestID = alias('permission', source.requestID);
        if (source.reply === 'once' || source.reply === 'always' || source.reply === 'reject') data.reply = source.reply;
        break;
    }
    const created = finite(event.created);
    start ??= created;
    return { type: event.type, elapsedMilliseconds: created === undefined || start === undefined ? undefined : created - start, data };
  };
}

async function inventory(get: Read) {
  const json = async (path: string): Promise<unknown> => (await get(path)).json();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [projects, sessions, active, stats] = await Promise.all([
    json('/api/project?archived=true'), json('/api/session?limit=50'), json('/api/session/active'),
    json(`/api/experimental/session/stats?${new URLSearchParams({ timezone, tools: 'none' })}`),
  ]);
  const sessionsPage = object(sessions);
  const cursor = object(sessionsPage.cursor).next;
  const nextPage = typeof cursor === 'string'
    ? object(await json(`/api/session?${new URLSearchParams({ cursor })}`)).data : undefined;
  const firstPage = Array.isArray(sessionsPage.data) ? sessionsPage.data : undefined;
  const sessionID = object(firstPage?.[0]).id;
  const messages = typeof sessionID === 'string'
    ? object(await json(`/api/session/${encodeURIComponent(sessionID)}/message?type=assistant&limit=25`)).data : undefined;
  const statsData = object(object(stats).data);
  const activeData = object(active).data;
  return {
    projects: Array.isArray(projects) ? projects.length : null,
    firstPage: firstPage?.length ?? null,
    nextPage: Array.isArray(nextPage) ? nextPage.length : null,
    projectsRepresented: firstPage ? new Set([...firstPage, ...(Array.isArray(nextPage) ? nextPage : [])]
      .map(session => object(session).projectID).filter(id => typeof id === 'string')).size : null,
    assistantMessagesSampled: Array.isArray(messages) ? messages.length : null,
    assistantMessagesWithTokenFields: Array.isArray(messages) ? messages.filter(message => tokenFields(object(message).tokens)).length : null,
    activeSessions: activeData && typeof activeData === 'object' && !Array.isArray(activeData)
      ? Object.values(activeData).filter(entry => object(entry).type === 'running').length : null,
    statsSteps: finite(statsData.steps) ?? null,
    statsHasExpectedTokenFields: tokenFields(statsData.tokens) !== undefined,
  };
}

export async function captureActivity(get: Read, seconds: number) {
  const snapshot = await inventory(get);
  const timeout = AbortSignal.timeout(seconds * 1000);
  const interrupt = new AbortController();
  const query = new URLSearchParams(eventTypes.map(type => ['types', type]));
  const signal = AbortSignal.any([timeout, interrupt.signal]);
  const response = await get(`/api/event?${query}`, 'text/event-stream', signal);
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('OpenCode did not return an event stream.');
  }
  console.error(`Listening for ${seconds} seconds. Use OpenCode normally; press Ctrl-C to save and stop early.`);
  const sanitize = sanitizer();
  const events: NonNullable<ReturnType<typeof sanitize>>[] = [];
  let connected = false;
  let termination = 'closed';
  let framesRejected = 0;
  let dataLines: string[] = [];
  let packetSize = 0;
  let lineBuffer = '';
  function consume(line: string) {
    if (line === '') {
      if (packetSize > 2_000_000) framesRejected++;
      else if (dataLines.length) {
        try {
          const payload: unknown = JSON.parse(dataLines.join('\n'));
          if (object(payload).type === 'server.connected') connected = true;
          const event = sanitize(payload);
          if (event) events.push(event);
        } catch {
          framesRejected++;
        }
      }
      dataLines = [];
      packetSize = 0;
    } else if (line.startsWith('data:')) {
      packetSize += line.length;
      if (packetSize <= 2_000_000) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const stop = () => interrupt.abort();
  process.on('SIGINT', stop);
  try {
    while (events.length < 500 && termination !== 'stream-failure') {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (lineBuffer + value).split('\n');
      lineBuffer = lines.pop() ?? '';
      if (lineBuffer.length > 2_000_000) {
        termination = 'line-limit';
        break;
      }
      for (const line of lines) {
        const normalized = line.replace(/\r$/, '');
        if (/^event: ?effect\/http-api\/stream\/failure$/.test(normalized)) {
          termination = 'stream-failure';
          break;
        }
        consume(normalized);
        if (events.length === 500) break;
      }
    }
    if (events.length === 500) termination = 'event-limit';
  } catch {
    termination = 'read-error';
  } finally {
    try {
      await reader.cancel().catch(() => undefined);
    } finally {
      process.removeListener('SIGINT', stop);
    }
  }
  if (interrupt.signal.aborted) termination = 'interrupted';
  else if (timeout.aborted) termination = 'timeout';
  return { snapshot, connected, termination, framesRejected, events };
}
