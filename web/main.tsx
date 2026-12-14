import { useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Breakdown, Comparison, Dashboard, LiveSession, Period, SessionCard, Tokens, Usage } from '../src/shared/types.ts';
import { Heatmap, TopAgentsChart, UsageChart } from './charts.tsx';
import { cachePercent, clock, count, elapsed, fullTokens, moment, quantity } from './format.ts';
import { Empty, InsightsPage } from './insights.tsx';
import './style.css';
import { PermissionControls } from './permissions.tsx';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="usage-section"><h2>{title}</h2>{children}</section>;
}

function Badge({ name, mode = false }: { name: string; mode?: boolean }) {
  return <span className={`badge${mode ? ` ${name}` : ''}`}>{mode && name === 'build' ? 'Build' : mode && name === 'plan' ? 'Plan' : name}</span>;
}

function TokensLine({ tokens }: { tokens: Tokens }) {
  return <span className="tokens"><span className="input">{quantity(tokens.input + tokens.cache.read)} in</span> ({cachePercent(tokens)})
    <span className="token-info" title={`Input excluding cache reads: ${count(tokens.input)} · Cache read: ${count(tokens.cache.read)} · Cache write: ${count(tokens.cache.write)} · Reasoning: ${count(tokens.reasoning)}`}> ⓘ </span>
    / <span className="output">{quantity(tokens.output)} out</span></span>;
}

function UsagePanel({ usage, comparisons, error, period, setPeriod }: { usage?: Usage; comparisons: Comparison[]; error?: string; period: Period; setPeriod: (period: Period) => void }) {
  if (!usage) return <article className="panel usage-panel"><h2>Usage history</h2><p className="muted">{error || 'Reading OpenCode session history. The first scan may take a while.'}</p></article>;
  const comparison = comparisons.find(item => item.period === period);
  const chart = usage.charts[period];
  const grouping = chart.unit === 'hour' ? 'Hourly' : 'Daily';
  const mostActive = usage.mostActiveDay ? new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(`${usage.mostActiveDay}T12:00:00`)) : '—';
  const summary = [
    ['Total sessions', count(usage.sessions)], ['Current / longest streak', `${usage.currentStreak} / ${usage.longestStreak} days`],
    ['Most active day · busiest hour', `${mostActive} · ${usage.busiestHour === undefined ? '—' : `${String(usage.busiestHour).padStart(2, '0')}:00`}`],
    ['Top agent', usage.topAgent ?? '—'],
  ];
  return <article className="panel usage-panel">
    <div className="periods" aria-label="Usage totals">
      {Object.entries(usage.totals).map(([key, value]) => <button key={key} type="button" className={period === key ? 'selected' : ''}
        aria-pressed={period === key} onClick={() => setPeriod(key as Period)} title={`${count(fullTokens(value))} tokens`}>{key}: <b>{quantity(fullTokens(value))}</b></button>)}
    </div>
    <div className="period-detail"><span>{usage.timezone}</span><TokensLine tokens={usage.totals[period]} /></div>
    {comparison && <p className={`reconciliation ${comparison.status}`}>{comparison.detail}</p>}
    <Section title={`${grouping} token usage · ${period}`}><UsageChart chart={chart} timezone={usage.timezone} /></Section>
    <Section title={`${grouping} token usage by model · ${period}`}><UsageChart chart={chart} timezone={usage.timezone} stacked /></Section>
    <Section title={`Top agents · ${period}`}><TopAgentsChart agents={chart.agents} /></Section>
    <Section title={`Usage activity · ${period}`}><Heatmap chart={chart} timezone={usage.timezone} /></Section>
    <Section title="All-time activity summary">
      <dl className="summary">{summary.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </Section>
  </article>;
}

const todoLabels = { pending: 'Pending', in_progress: 'In progress', completed: 'Done', cancelled: 'Cancelled' };

function LivePanel({ data, now }: { data?: Dashboard; now: number }) {
  const [inspected, setInspected] = useState<string>();
  const live = data?.live ?? [];
  const projects = new Map(data?.projects.map(project => [project.id, project.name]));
  const running = live.filter(item => item.status === 'running').length, waiting = live.filter(item => item.status === 'waiting').length;
  const byParent = new Map<string, LiveSession[]>();
  const ids = new Set(live.map(item => item.id));
  for (const item of live) {
    const key = item.parentID && ids.has(item.parentID) && item.parentID !== item.id ? item.parentID : '';
    byParent.set(key, [...(byParent.get(key) ?? []), item]);
  }
  const visited = new Set<string>();
  function render(item: LiveSession, depth: number): ReactNode {
    if (visited.has(item.id)) return null;
    visited.add(item.id);
    const active = item.status === 'running' || item.status === 'waiting';
    const expanded = inspected === item.id;
    return <div key={item.id} className={depth ? 'nested' : ''}>
      <div className="live-row" data-session-state={active ? item.status : undefined}>
        <div className="live-name"><button type="button" className="agent-inspect" aria-expanded={expanded}
          onClick={() => setInspected(expanded ? undefined : item.id)}>{depth > 0 && '↳ '}{item.label}
          <span className="inspect-hint">{expanded ? 'Hide details' : 'View details'}</span></button> <span className={`state ${item.status}`}>{item.status}</span></div>
        <div className="live-context"><span className="project-tag" title={item.projectID}>{projects.get(item.projectID) ?? item.projectID}</span>
          {item.activity && <span className="live-phase">{item.activity}</span>}</div>
        <div className="muted live-detail">{[
          !item.activity && item.tool && `tool ${item.tool}`, item.skill && `skill ${item.skill}`,
          active && item.started !== undefined && elapsed(now - item.started), active && item.tokens && `${quantity(fullTokens(item.tokens))} tok`,
          !active && item.outcome, !active && `last active ${elapsed(now - item.updated)} ago`,
        ].filter(Boolean).join(' · ')}</div>
        {expanded && <section className="agent-detail" aria-label={`Activity for ${item.label}`}>
          <dl><div><dt>Session</dt><dd>{item.id}</dd></div>
            <div><dt>Activity</dt><dd>{item.activity ?? item.outcome ?? (active ? 'No activity details received yet' : item.status)}</dd></div>
            {item.tool && <div><dt>Tool</dt><dd>{item.tool}</dd></div>}
            {item.skill && <div><dt>Skill</dt><dd>{item.skill}</dd></div>}
            {item.tokens && <div><dt>Tokens</dt><dd><TokensLine tokens={item.tokens} /></dd></div>}
          </dl>
          <h3>Recent session events</h3>
          {item.recentEvents?.length ? <ol className="feed">{item.recentEvents.map(event => <li key={event.id}>
            <time>{clock(event.time)}</time><span className={event.kind.endsWith('failed') ? 'failure' : ''}>{event.label}</span>
          </li>)}</ol> : <p className="muted">No recent events received for this session.</p>}
        </section>}
        {active && !!item.todos?.length && <details className="session-todos" open>
          <summary>Todos <span>{item.todos.filter(todo => todo.status === 'completed').length}/{item.todos.length} done</span></summary>
          <ul>{item.todos.map((todo, index) => <li key={index} data-status={todo.status}>
            <span>{todo.content}</span><small>{todoLabels[todo.status]}</small>
          </li>)}</ul>
        </details>}
        {active && !item.todos?.length && <p className="live-detail muted">{item.todos ? 'Todo list is empty.' : 'No todo list received from OpenCode yet.'}</p>}
        {item.status === 'waiting' && (data?.permissionRepliesEnabled && item.pendingPermissions?.length ? item.pendingPermissions.map(request =>
          <PermissionControls key={request.id} sessionID={item.id} requestID={request.id} label={request.label} />) :
          <p className="live-detail muted">Review and respond to the request in OpenCode.</p>)}
      </div>
      {byParent.get(item.id)?.map(child => render(child, depth + 1))}
    </div>;
  }
  const tree = byParent.get('')?.map(item => render(item, 0));
  return <section className="panel live-panel">
    <h2><i className={`dot ${data?.status === 'connected' ? 'online' : ''}`} /> Live activity{data ? ` · ${running} running · ${waiting} waiting` : ''}</h2>
    {data?.liveError && <p className="warning">{data.liveError}</p>}
    {live.length ? <div className="live-list">{tree}{live.filter(item => !visited.has(item.id)).map(item => render(item, 0))}</div>
      : <p className="muted">{data?.status === 'connected' ? 'No live or recent sessions for this selection.' : 'Waiting for live data.'}</p>}
    <h3>Event feed</h3>
    {data?.feed.length ? <ol className="feed">{data.feed.map(event => <li key={event.id}><time>{clock(event.time)}</time>
      <span className={event.kind.endsWith('failed') ? 'failure' : ''}>{event.label}</span>
      {event.projectID && <small className="project-tag" title={event.sessionID}>{projects.get(event.projectID) ?? event.projectID}</small>}</li>)}</ol>
      : <p className="muted">No events received for this selection.</p>}
  </section>;
}

function BreakdownRows({ title, rows, mode = false }: { title: string; rows: Breakdown[]; mode?: boolean }) {
  return <section className="card-breakdown"><h3>{title}</h3>{rows.length ? <ul>{rows.map(row =>
    <li key={JSON.stringify([row.name, row.model])}><Badge name={row.name} mode={mode} /> <span>{row.calls}{mode ? ' msgs' : '×'}</span>
      <span className="model" title={`${row.model.providerID} / ${row.model.id}`}>{row.model.id}</span><TokensLine tokens={row.tokens} /></li>)}</ul>
    : <p className="muted">{mode ? 'No build or plan attribution.' : 'No assistant messages.'}</p>}</section>;
}

function Card({ session, project, active }: { session: SessionCard; project?: string; active?: 'running' | 'waiting' }) {
  return <article className="panel session-card" data-session-state={active}>
    <div className="card-heading"><h2>{session.title || 'Untitled session'} {active && <span className={`state ${active}`}>{active}</span>}</h2><time dateTime={new Date(session.updated).toISOString()}>{moment(session.updated)}</time></div>
    <div className="session-meta">{project || session.projectID} <span>|</span> {session.id}{session.parentID && ' · subagent'}</div>
    <div className="session-tokens">Tokens: <TokensLine tokens={session.tokens} /></div>
    <BreakdownRows title="Agents" rows={session.agents} /><BreakdownRows title="Mode" rows={session.modes} mode />
  </article>;
}

const tabs = [
  { id: 'overview', icon: '◫', label: 'Overview', description: 'Usage and activity across your OpenCode workspace.' },
  { id: 'activity', icon: '∿', label: 'Live activity', description: 'Follow executions, waiting permissions, and nested subagents.' },
  { id: 'sessions', icon: '▤', label: 'Sessions', description: 'Inspect session history, token use, agents, and modes.' },
  { id: 'agents', icon: '◉', label: 'Agents', description: 'See which agents and modes account for your usage.' },
  { id: 'flows', icon: '↳', label: 'Agent flows', description: 'See which agents delegate work and where it goes.' },
  { id: 'skills', icon: '✦', label: 'Skills', description: 'Review which skills your sessions actually load.' },
  { id: 'tools', icon: '⌘', label: 'Tools', description: 'Track tool volume, reliability, and median runtime.' },
  { id: 'permissions', icon: '◇', label: 'Permissions', description: 'Find the most frequently requested commands and actions.' },
] as const;
type Tab = typeof tabs[number]['id'];
const readTab = (): Tab => tabs.find(item => item.id === location.hash.slice(1))?.id ?? 'overview';
const toolPeriods: Period[] = ['Overall', 'Today', 'This Week', 'This Month', 'Last Month'];
function App() {
  const [project, setProject] = useState(''), [limit, setLimit] = useState(12);
  const [tab, setTab] = useState<Tab>(readTab), [period, setPeriod] = useState<Period>('Overall');
  const [sessionQuery, setSessionQuery] = useState('');
  const [snapshot, setSnapshot] = useState<{ project: string; data: Dashboard }>(), [comparisons, setComparisons] = useState<Comparison[]>([]);
  const [disconnected, setDisconnected] = useState(false), [now, setNow] = useState(Date.now);
  const data = snapshot?.project === project ? snapshot.data : undefined;
  const ready = Boolean(data?.usage);

  useEffect(() => {
    const query = new URLSearchParams({ project, limit: String(limit) });
    const source = new EventSource(`/api/live?${query}`);
    const cancel = new AbortController();
    source.onmessage = event => {
      try { setSnapshot({ project, data: JSON.parse(event.data) as Dashboard }); setDisconnected(false); }
      catch { setDisconnected(true); }
    };
    source.onerror = () => {
      setDisconnected(true);
      void fetch(`/api/dashboard?${query}`, { signal: cancel.signal }).then(async response => {
        if (response.status === 401) location.replace('/login');
        else if (response.ok) setSnapshot({ project, data: await response.json() as Dashboard });
      }).catch(() => undefined);
    };
    return () => { cancel.abort(); source.close(); };
  }, [project, limit]);

  useEffect(() => {
    if (!ready) return;
    const cancel = new AbortController();
    const refresh = () => { void fetch(`/api/stats-check?${new URLSearchParams({ project })}`, { signal: cancel.signal })
      .then(async response => { if (response.ok) setComparisons(await response.json() as Comparison[]); }).catch(() => undefined); };
    refresh();
    const interval = setInterval(refresh, 60_000);
    return () => { cancel.abort(); clearInterval(interval); };
  }, [project, ready]);

  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  useEffect(() => { const change = () => setTab(readTab()); window.addEventListener('hashchange', change); return () => window.removeEventListener('hashchange', change); }, []);

  const active = new Map<string, 'running' | 'waiting'>();
  for (const item of data?.live ?? []) if (item.status === 'running' || item.status === 'waiting') active.set(item.id, item.status);
  const names = new Map(data?.projects.map(item => [item.id, item.name]));
  const page = tabs.find(item => item.id === tab)!;
  const usage = data?.usage;
  const cards = (data?.sessions ?? []).filter(session => !sessionQuery.trim() || [session.title, session.id, names.get(session.projectID)].some(value => value?.toLowerCase().includes(sessionQuery.trim().toLowerCase())));
  return <div className="workbench">
    <aside className="rail"><a href="#overview" className="brand"><img src="/opencode.svg" alt="OpenCode" /><span>USAGE DASHBOARD</span></a>
      <nav aria-label="Dashboard views">{tabs.map(item => <a key={item.id} href={`#${item.id}`} aria-current={tab === item.id ? 'page' : undefined}>
        <span aria-hidden="true">{item.icon}</span>{item.label}</a>)}</nav>
      <div className="rail-footer"><form method="post" action="/auth/logout"><button className="logout" type="submit">Log out</button></form>
      <span className="rail-status"><i className="dot online" /> Local · {data?.permissionRepliesEnabled ? 'manual replies enabled' : 'read-only'}</span></div>
    </aside>
    <main className="workspace" id="content">
      <header className="masthead"><div className="heading-copy"><p className="eyebrow">WORKSPACE / {page.label.toUpperCase()}</p><h1>{page.label}</h1><p>{page.description}</p></div>
      <div className="controls"><span className="connection"><i className={`dot ${!disconnected && data?.status === 'connected' ? 'online' : ''}`} />
      {disconnected ? 'Dashboard reconnecting' : data?.status === 'connected' ? 'Live connection' : data?.status === 'reconnecting' ? 'OpenCode reconnecting' : 'Connecting'}</span>
        <select className="projects" aria-label="Project" value={project} onChange={event => { setComparisons([]); setLimit(12); setProject(event.currentTarget.value); }}>
          <option value="">All projects</option>{[...(snapshot?.data.projects ?? [])].sort((left, right) => left.name.localeCompare(right.name)).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></div></header>
    {data?.historyError && <p className="warning banner" role="status">{data.historyError}</p>}
    {tab === 'overview' && <>
      <section className="kpis" aria-label="Key metrics">
        <div className="panel kpi accent-blue"><span>{period} tokens</span><strong>{usage ? quantity(fullTokens(usage.totals[period])) : '—'}</strong><small>{usage?.timezone ?? 'Awaiting history'}</small></div>
        <div className="panel kpi accent-green"><span>Total sessions</span><strong>{usage ? count(usage.sessions) : '—'}</strong><small>{project ? 'Selected project' : 'Across all projects'}</small></div>
        <div className="panel kpi accent-purple"><span>Top agent</span><strong className="agent-kpi">{data?.insights?.agents[0]?.name ?? '—'}</strong><small>{data?.insights?.agents[0] ? `${count(data.insights.agents[0].calls)} assistant calls` : 'No recorded agent calls'}</small></div>
        <div className="panel kpi accent-cyan"><span>Active now</span><strong>{data?.status === 'connected' ? count(active.size) : '—'}</strong><small>{data?.status === 'connected' ? 'Running or waiting' : 'Awaiting live state'}</small></div>
      </section>
      <div className="columns"><UsagePanel usage={usage} comparisons={comparisons} error={data?.historyError} period={period} setPeriod={setPeriod} />
      <div className="session-column"><LivePanel data={data} now={now} /><div className="section-heading"><h2>Active &amp; recent sessions</h2><a href="#sessions">Browse all →</a></div>
        {data?.sessions.slice(0, Math.max(3, active.size)).map(session => <Card key={session.id} session={session} project={names.get(session.projectID)} active={active.get(session.id)} />)}
        {usage && !data?.sessions.length && <Empty>No sessions for this selection.</Empty>}
      </div></div>
    </>}
    {tab === 'activity' && <LivePanel data={data} now={now} />}
    {tab === 'sessions' && <section className="session-column"><div className="panel filter"><label htmlFor="session-search">Filter loaded sessions</label><input id="session-search" type="search" placeholder="Title, ID, or project…" value={sessionQuery} onChange={event => setSessionQuery(event.currentTarget.value)} /></div>
        {cards.map(session => <Card key={session.id} session={session} project={names.get(session.projectID)} active={active.get(session.id)} />)}
        {!cards.length && <Empty>{usage ? 'No matching loaded sessions.' : 'Collecting session history…'}</Empty>}
        {data && limit < data.sessionCount && limit < 500 && <button type="button" className="more" onClick={() => setLimit(value => Math.min(500, value + 12))}>Show more sessions · {count(data.sessionCount - data.sessions.length)} remaining</button>}
        {data && limit === 500 && data.sessionCount > limit && <p className="muted">Showing the latest 500 cards. Select a project to narrow the list; totals include all sessions.</p>}
      </section>}
    {tab === 'tools' && <div className="time-control"><label htmlFor="tool-period">Tool statistics period</label><select id="tool-period" className="projects" value={period} onChange={event => setPeriod(event.currentTarget.value as Period)}>{toolPeriods.map(item => <option key={item}>{item}</option>)}</select></div>}
    {tab !== 'overview' && tab !== 'activity' && tab !== 'sessions' && <InsightsPage key={tab} tab={tab} data={data} project={project} period={period} />}
  </main></div>;
}

createRoot(document.getElementById('root')!).render(<App />);
