import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Dashboard, Period, ToolRank } from '../src/shared/types.ts';
import { count, fullTokens, moment, quantity } from './format.ts';

export function Empty({ children }: { children: ReactNode }) { return <p className="empty-state">{children}</p>; }

export function InsightPanel({ title, copy, children }: { title: string; copy: string; children: ReactNode }) {
  return <section className="panel insight"><header><h2>{title}</h2><p>{copy}</p></header>{children}</section>;
}

type Row = { key: string; text: string; cells: ReactNode[]; weight: number };

function Ranking({ labels, rows, empty, search }: { labels: string[]; rows: Row[]; empty: string; search: string }) {
  const [descending, sort] = useState(true);
  const filtered = useMemo(() => rows.filter(row => row.text.toLowerCase().includes(search.toLowerCase().trim()))
    .sort((left, right) => descending ? right.weight - left.weight : left.weight - right.weight), [rows, search, descending]);
  if (!rows.length) return <Empty>{empty}</Empty>;
  if (!filtered.length) return <Empty>No results match your search.</Empty>;
  return <div className="table-wrap"><table className="ranking"><thead><tr>{labels.map((label, index) => <th key={label} scope="col"
    aria-sort={index === 1 ? descending ? 'descending' : 'ascending' : undefined}>{index === 1 ? <button type="button" onClick={() => sort(value => !value)}>{label} {descending ? '↓' : '↑'}</button> : label}</th>)}</tr></thead>
    <tbody>{filtered.map(row => <tr key={row.key}>{row.cells.map((cell, index) => index === 0 ? <th scope="row" key={index}>{cell}</th> : <td key={index}>{cell}</td>)}</tr>)}</tbody></table></div>;
}

const chip = (text: string) => <span className="metric-chip">{text}</span>;

export function InsightsPage({ tab, data, project, period }: { tab: 'agents' | 'flows' | 'skills' | 'tools' | 'permissions'; data?: Dashboard; project: string; period: Period }) {
  const [search, setSearch] = useState('');
  const [permissionScope, setPermissionScope] = useState<'all' | 'command' | 'action'>('all');
  const [toolState, setToolState] = useState<{ key: string; rows?: ToolRank[]; error?: boolean }>();
  const requestKey = JSON.stringify([project, period]);
  useEffect(() => {
    if (tab !== 'tools') return;
    const controller = new AbortController();
    const refresh = () => {
      void fetch(`/api/tools?${new URLSearchParams({ project, period })}`, { signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error('Unavailable');
        setToolState({ key: requestKey, rows: await response.json() as ToolRank[] });
      }).catch(() => { if (!controller.signal.aborted) setToolState({ key: requestKey, error: true }); });
    };
    refresh();
    const timer = setInterval(refresh, 45_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [tab, project, period, requestKey]);

  const insight = data?.insights;
  const loading = !insight && tab !== 'tools';
  let title = '', copy = '', empty = '', labels: string[] = [], rows: Row[] = [];
  if (tab === 'agents') {
    title = 'Top agents'; copy = 'Assistant calls across the selected project’s history, ranked by volume. Modes and models are shown separately below.';
    empty = 'No assistant calls recorded.'; labels = ['Agent', 'Calls', 'Sessions', 'Total tokens'];
    rows = (insight?.agents ?? []).map(row => ({ key: row.name, text: row.name, weight: row.calls, cells: [row.name, count(row.calls), count(row.sessions), quantity(fullTokens(row.tokens))] }));
  } else if (tab === 'flows') {
    title = 'Agent flows'; copy = 'Observed parent → child session handoffs, grouped by agent. Parent attribution uses the latest recorded call before delegation.';
    empty = 'No linked child sessions recorded.'; labels = ['Handoff', 'Child sessions', 'Tokens', 'Succeeded', 'Failed'];
    rows = (insight?.flows ?? []).map(row => ({ key: JSON.stringify([row.from, row.to]), text: `${row.from} ${row.to}`, weight: row.sessions,
      cells: [<span className="handoff">{chip(row.from)} <span aria-hidden="true">→</span> {chip(row.to)}</span>, count(row.sessions), quantity(row.tokens), count(row.succeeded), count(row.failed)] }));
  } else if (tab === 'skills') {
    title = 'Skill usage'; copy = 'Recorded activations, user-attached skills, and successful skill tool loads. Only names and usage metadata are shown.';
    empty = 'No recorded skill loads in the selected history.'; labels = ['Skill', 'Loads', 'Sessions', 'Last loaded'];
    rows = (insight?.skills ?? []).map(row => ({ key: row.name, text: row.name, weight: row.loads, cells: [row.name, count(row.loads), count(row.sessions), moment(row.latest)] }));
  } else if (tab === 'tools') {
    title = 'Top tools'; copy = `Tool invocations from OpenCode statistics · ${period}. Includes success, failure, unfinished calls, and median runtime when supplied.`;
    empty = 'No tool activity recorded for this period.'; labels = ['Tool', 'Calls', 'Succeeded', 'Failed', 'Unfinished', 'Median'];
    rows = (toolState?.key === requestKey ? toolState.rows ?? [] : []).map(row => ({ key: row.name, text: row.name, weight: row.calls,
      cells: [row.name, count(row.calls), count(row.succeeded), count(row.failed), count(row.unfinished), row.durationP50 === undefined ? '—' : `${count(row.durationP50)} ms`] }));
  } else {
    title = 'Permission requests'; copy = `Observed requests${insight?.permissionsSince ? ` since ${moment(insight.permissionsSince)}` : ''}. Shell requests show recognized executable names only, never arguments, paths, or raw commands.`;
    empty = permissionScope === 'command' ? 'No shell permission requests observed yet.' : permissionScope === 'action' ? 'No non-shell permission requests observed yet.' : 'No permission requests observed yet.';
    labels = ['Command or action', 'Requests', 'Approved', 'Rejected', 'Pending'];
    rows = (insight?.permissions ?? []).filter(row => permissionScope === 'all' || row.scope === permissionScope).map(row => ({ key: `${row.scope}:${row.name}`, text: `${row.name} ${row.scope}`, weight: row.requests,
      cells: [<>{row.name} <small className="scope">{row.scope}</small></>, count(row.requests), count(row.approved), count(row.rejected), count(row.pending)] }));
  }
  return <div className="insight-stack"><InsightPanel title={title} copy={copy}>
    {tab === 'permissions' && <div className="time-control"><label htmlFor="permission-scope">Request type</label>
      <select id="permission-scope" className="projects compact-select" value={permissionScope} onChange={event => {
        const value = event.currentTarget.value;
        setPermissionScope(value === 'command' || value === 'action' ? value : 'all');
      }}><option value="all">All requests</option><option value="command">Shell commands (Bash)</option><option value="action">Other actions</option></select></div>}
    <div className="filter"><label htmlFor={`filter-${tab}`}>Filter {tab}</label><input id={`filter-${tab}`} type="search" value={search} onChange={event => setSearch(event.currentTarget.value)} placeholder="Search names…" /></div>
    {loading ? <Empty>{data?.historyError ?? 'Collecting OpenCode history…'}</Empty> : tab === 'tools' && (toolState?.key !== requestKey || toolState.error) ?
      <Empty>{toolState?.key === requestKey && toolState.error ? 'OpenCode tool statistics are unavailable or their experimental format changed. Retrying periodically.' : 'Reading OpenCode tool statistics…'}</Empty> :
      <Ranking labels={labels} rows={rows} empty={empty} search={search} />}
    {tab === 'flows' && !!insight?.unattributedFlows && <p className="insight-note">{count(insight.unattributedFlows)} child sessions have no readable parent and are excluded.</p>}
    {tab === 'permissions' && <p className="insight-note">Check the original permission prompt in OpenCode for the full command. Requests missed before collection or during a disconnect cannot be backfilled. Requests with no observed reply may not add up to the outcome columns.</p>}
  </InsightPanel>
  {tab === 'agents' && !!data?.usage && <InsightPanel title="Agent and mode models" copy="Model-level assistant calls by agent, plus a separate Build and Plan attribution.">
    <Ranking labels={['Agent or mode / model', 'Calls', 'Total tokens']} empty="No model usage recorded." search={search}
      rows={[...data.usage.agents.map(row => ({ row, group: 'Agent' })), ...data.usage.modes.map(row => ({ row, group: 'Mode' }))].map(({ row, group }) => ({
      key: JSON.stringify([group, row.name, row.model]), text: `${row.name} ${row.model.providerID} ${row.model.id}`, weight: row.calls,
      cells: [<>{chip(row.name)} <small className="scope">{group}</small> {row.model.providerID} / {row.model.id}</>, count(row.calls), quantity(fullTokens(row.tokens))] }))} />
  </InsightPanel>}</div>;
}
