import { add, total, zero } from './aggregate.ts';
import { record, text, type Entry } from './history.ts';
import type { Insights, PermissionRank, ToolRank } from '../shared/types.ts';

const nameOf = (entry: Entry) => [...entry.steps].sort((left, right) => left.created - right.created)[0]?.agent ?? entry.session.agent ?? 'Unknown agent';

export function insights(entries: Map<string, Entry>, project: string): Pick<Insights, 'agents' | 'flows' | 'skills' | 'unattributedFlows'> {
  const agents = new Map<string, Insights['agents'][number]>(), flows = new Map<string, Insights['flows'][number]>();
  const skills = new Map<string, Insights['skills'][number]>();
  let unattributedFlows = 0;
  for (const entry of entries.values()) {
    if (project && project !== entry.session.projectID) continue;
    const sessionAgents = new Set<string>();
    for (const step of entry.steps) {
      if (entry.session.forked && step.created < entry.session.created) continue;
      const row = agents.get(step.agent) ?? { name: step.agent, calls: 0, sessions: 0, tokens: zero() };
      row.calls++;
      if (!sessionAgents.has(step.agent)) row.sessions++;
      sessionAgents.add(step.agent);
      if (step.tokens) add(row.tokens, step.tokens);
      agents.set(step.agent, row);
    }
    const seenSkills = new Set<string>();
    const loads = new Map([...(entry.skills ?? []), ...(entry.attachments ?? []), ...entry.steps.flatMap(step => step.skillLoads ?? [])].map(item => [item.id, item]));
    for (const skill of loads.values()) {
      if (entry.session.forked && skill.created < entry.session.created) continue;
      const row = skills.get(skill.name) ?? { name: skill.name, loads: 0, sessions: 0, latest: 0 };
      row.loads++; row.latest = Math.max(row.latest, skill.created);
      if (!seenSkills.has(skill.name)) row.sessions++;
      seenSkills.add(skill.name); skills.set(skill.name, row);
    }
    if (!entry.session.parentID) continue;
    const parent = entries.get(entry.session.parentID);
    if (!parent) { unattributedFlows++; continue; }
    let closest: typeof parent.steps[number] | undefined;
    for (const step of parent.steps) if (step.created <= entry.session.created && (!closest || step.created > closest.created)) closest = step;
    const from = closest?.agent ?? parent.session.agent ?? 'Unknown agent', to = nameOf(entry);
    const key = JSON.stringify([from, to]);
    const row = flows.get(key) ?? { from, to, sessions: 0, tokens: 0, succeeded: 0, failed: 0 };
    row.sessions++; row.tokens += total(entry.session.tokens);
    if (entry.session.outcome === 'succeeded') row.succeeded++;
    if (entry.session.outcome === 'failed') row.failed++;
    flows.set(key, row);
  }
  return { agents: [...agents.values()].sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name)),
    skills: [...skills.values()].sort((left, right) => right.loads - left.loads || left.name.localeCompare(right.name)),
    flows: [...flows.values()].sort((left, right) => right.sessions - left.sessions || left.from.localeCompare(right.from)), unattributedFlows };
}

const safeExecutables = new Set('awk bash bun cargo cat chmod cp curl docker echo find git go grep helm jq kubectl ls make mkdir mv node npm npx opencode pip pip3 pnpm printf python python3 rg rm ruby sed sh ssh sudo swift terraform touch uv wget yarn zsh'.split(' '));
const safeActions = new Set('bash shell read write edit patch apply_patch glob grep list webfetch websearch task skill external_directory doom_loop'.split(' '));

export function safePermission(value: unknown): Pick<PermissionRank, 'name' | 'scope'> {
  const data = record(value), action = text(data.action)?.toLowerCase() ?? '';
  if (action === 'bash' || action === 'shell') {
    const resources: unknown[] = Array.isArray(data.resources) ? data.resources : [];
    const executables = new Set(resources.map(resource => text(resource)?.trimStart().match(/^(?:\/(?:usr\/(?:local\/)?)?bin\/)?([a-z][a-z0-9_-]*)(?:\s|$)/)?.[1]));
    const executable = executables.values().next().value;
    if (executables.size === 1 && executable && safeExecutables.has(executable)) return { name: executable, scope: 'command' };
    return { name: 'Other shell commands', scope: 'command' };
  }
  return { name: safeActions.has(action) ? action : 'Other actions', scope: 'action' };
}

export const sortTools = (tools: ToolRank[]) => tools.sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name));
