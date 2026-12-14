import { useState, type CSSProperties } from 'react';
import type { AgentChartRow, ChartBucket, UsageChartPeriod } from '../src/shared/types.ts';
import { count, quantity } from './format.ts';

const palette = ['volume', 'orange', 'teal', 'violet', 'yellow', 'pink', 'lime'].map(color => `var(--chart-${color})`);
const modelColors = [...palette, 'var(--chart-other)'];
const tokenColors = ['var(--chart-volume)', 'var(--chart-average)'];

function modelLegend(days: ChartBucket[]) {
  const totals = new Map<string, number>();
  for (const day of days) for (const [name, tokens] of Object.entries(day.models)) totals.set(name, (totals.get(name) ?? 0) + tokens);
  const names = [...totals].sort((left, right) => right[1] - left[1]).map(([name]) => name);
  return { visible: names.slice(0, 7), other: names.slice(7) };
}

const bucketFormat = (unit: UsageChartPeriod['unit'], timeZone: string) => new Intl.DateTimeFormat(undefined, unit === 'hour'
  ? { hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone }
  : { year: 'numeric', month: 'short', day: 'numeric', timeZone });

export function UsageChart({ chart, timezone, stacked = false }: { chart: UsageChartPeriod; timezone: string; stacked?: boolean }) {
  const { buckets: days, unit } = chart;
  const label = unit === 'hour' ? 'Hourly' : 'Daily';
  const format = bucketFormat(unit, timezone);
  const { visible, other } = stacked ? modelLegend(days) : { visible: [], other: [] };
  const modelLabels = other.length ? [...visible, 'Other models'] : visible;
  const legend = stacked ? modelLabels : [`${label} tokens`, `Trailing ${Math.min(days.length, 5)}-${unit} avg`];
  const colors = stacked ? modelColors : tokenColors;
  const height = 105, width = 600, base = 101;
  const peak = Math.max(1, ...days.map(day => day.tokens));
  const slot = width / Math.max(1, days.length), bar = Math.min(slot * .8, 110);
  const y = (value: number) => base - value / peak * 95;
  if (!days.length) return <p className="muted">No recorded activity for this period.</p>;
  return <>
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img"
      aria-label={stacked ? `${label} tokens by model` : `${label} tokens and trailing average`}>
      {[.25, .5, .75, 1].map(level => <path key={level} className="chart-guide" d={`M0 ${y(peak * level)}H${width}`} />)}
      <path d={`M0 ${base}H${width}`} stroke="var(--outline)" />
      {days.map((day, index) => {
        const values = stacked ? [...visible.map(name => day.models[name] ?? 0), ...(other.length ? [other.reduce((sum, name) => sum + (day.models[name] ?? 0), 0)] : [])] : [day.tokens];
        let bottom = 0;
        return <g key={day.start}>
          <title>{`${format.format(day.start)} · ${count(day.tokens)} tokens${stacked ? Object.entries(day.models).map(([name, value]) => `\n${name}: ${count(value)}`).join('') : ` · ${quantity(day.average)} average`}`}</title>
          <rect x={index * slot} y={0} width={slot} height={height} fill="transparent" />
          {values.map((value, colorIndex) => {
            const top = bottom + value;
            const barHeight = y(bottom) - y(top);
            bottom = top;
            return value > 0 && <rect key={colorIndex} x={index * slot + (slot - bar) / 2} y={y(top)} width={bar} height={barHeight} fill={colors[colorIndex]} opacity={stacked ? 1 : .82} />;
          })}
        </g>;
      })}
      {!stacked && days.length > 1 && <polyline points={days.map((day, index) => `${(index + .5) * slot},${y(day.average)}`).join(' ')} fill="none" stroke={colors[1]} strokeWidth="2" strokeDasharray="5 3" vectorEffect="non-scaling-stroke" pointerEvents="none" />}
      {!stacked && days.length === 1 && <circle cx={width / 2} cy={y(days[0].average)} r="3" fill={colors[1]} />}
    </svg>
    <div className="chart-range"><span>{format.format(days[0].start)}</span>{days.length > 1 && <span>{format.format(days.at(-1)!.start)}</span>}</div>
    {legend.length ? <div className="legend">{legend.map((name, index) => <span key={name}><i className={!stacked && index === 1 ? 'average' : undefined} style={{ '--swatch': colors[index] } as CSSProperties} />{name}</span>)}</div> : <p className="muted centered">No model usage in this period</p>}
  </>;
}

const levels = ['var(--border)', 'var(--heat-1)', 'var(--heat-2)', 'var(--heat-3)', 'var(--heat-4)'];

export function TopAgentsChart({ agents }: { agents: AgentChartRow[] }) {
  const [metric, setMetric] = useState<'calls' | 'tokens'>('calls');
  const rows = agents.filter(agent => agent[metric] > 0)
    .sort((left, right) => right[metric] - left[metric] || left.name.localeCompare(right.name)).slice(0, 8);
  const leader = rows[0];
  const total = agents.reduce((sum, agent) => sum + agent[metric], 0);
  const share = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
  return <>
    <div className="agent-chart-header"><p className="muted">Ranked by {metric === 'calls' ? 'assistant calls' : 'total tokens'}</p>
      <div className="agent-rank-toggle" role="group" aria-label="Rank agents by">
        <button type="button" aria-pressed={metric === 'calls'} onClick={() => setMetric('calls')}>Calls</button>
        <button type="button" aria-pressed={metric === 'tokens'} onClick={() => setMetric('tokens')}>Tokens</button>
      </div>
    </div>
    {leader ? <>
      <div className="agent-leader"><span className="agent-rank" aria-hidden="true">#01</span>
        <div className="agent-leader-name"><small>Top agent</small>{leader.name}</div>
        <div className="agent-leader-share">{share.format(leader[metric] / total)}<small>of all {metric}</small></div>
      </div>
      <table className="agent-table" aria-label="Top eight agents for the selected period">
        <thead><tr><th scope="col">Agent</th><th scope="col" aria-sort={metric === 'calls' ? 'descending' : undefined}>Calls</th><th scope="col" aria-sort={metric === 'tokens' ? 'descending' : undefined}>Tokens</th><th scope="col">Share</th></tr></thead>
        <tbody>{rows.map((agent, index) => <tr key={agent.name}>
          <th scope="row"><span className="agent-rank">{String(index + 1).padStart(2, '0')}</span>{agent.name}</th>
          <td data-active={metric === 'calls'}>{count(agent.calls)}</td>
          <td data-active={metric === 'tokens'} title={count(agent.tokens)}>{quantity(agent.tokens)}</td>
          <td>{share.format(agent[metric] / total)}</td>
        </tr>)}</tbody>
      </table>
    </> : <p className="muted">No recorded {metric} for this period.</p>}
    <a className="agent-chart-link" href="#agents">Explore agent and model breakdowns →</a>
  </>;
}

export function Heatmap({ chart, timezone }: { chart: UsageChartPeriod; timezone: string }) {
  const { buckets: days, unit } = chart;
  const format = bucketFormat(unit, timezone);
  const peak = Math.max(1, ...days.map(day => day.calls));
  if (!days.length) return <p className="muted">No recorded activity for this period.</p>;
  return <>
    <div className="heatmap" role="img" aria-label={`Usage heatmap by ${unit}`}>
      {days.map(day => <span key={day.start} style={{ background: levels[day.calls ? Math.min(4, Math.ceil(4 * Math.sqrt(day.calls / peak))) : 0] }} title={`${format.format(day.start)}: ${count(day.calls)} assistant calls`} />)}
    </div>
    <div className="heat-scale">Less {levels.map(color => <i key={color} style={{ background: color }} />)} More</div>
  </>;
}
