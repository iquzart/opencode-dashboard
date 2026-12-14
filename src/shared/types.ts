export type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
export type Model = { id: string; providerID: string };
export type Mode = 'build' | 'plan';
export type Project = { id: string; name: string };
export type Breakdown = { name: string; model: Model; calls: number; tokens: Tokens };
export type ChartBucket = { start: number; tokens: number; average: number; calls: number; models: Record<string, number> };
export type Period = 'Overall' | 'Today' | 'This Week' | 'This Month' | 'Last Month';
export type AgentChartRow = { name: string; calls: number; tokens: number };
export type UsageChartPeriod = { unit: 'hour' | 'day'; buckets: ChartBucket[]; agents: AgentChartRow[] };
export type Usage = {
  timezone: string; totals: Record<Period, Tokens>; charts: Record<Period, UsageChartPeriod>; agents: Breakdown[]; modes: Breakdown[];
  sessions: number; currentStreak: number; longestStreak: number; mostActiveDay?: string; busiestHour?: number; topAgent?: string;
};
export type SessionCard = {
  id: string; projectID: string; parentID?: string; title?: string; created: number; updated: number;
  tokens: Tokens; agents: Breakdown[]; modes: Breakdown[];
};
export type Todo = { content: string; status: 'pending' | 'in_progress' | 'completed' | 'cancelled' };
export type PermissionDecision = 'once' | 'reject';
export type PermissionReview = { action: string; message?: string; resources: string[]; fingerprint: string };
export type LiveSession = {
  id: string; projectID: string; parentID?: string; label: string; status: 'running' | 'waiting' | 'idle' | 'done';
  started?: number; updated: number; tool?: string; skill?: string; outcome?: string; tokens?: Tokens; activity?: string;
  todos?: Todo[];
  recentEvents?: FeedItem[];
  pendingPermissions?: { id: string; label: string }[];
};
export type FeedItem = { id: string; time: number; sessionID?: string; projectID?: string; kind: string; label: string };
export type Comparison = { period: Period; status: 'match' | 'different' | 'unavailable'; detail: string };
export type PermissionRank = { name: string; scope: 'command' | 'action'; requests: number; rejected: number; approved: number; pending: number };
export type ToolRank = { name: string; calls: number; succeeded: number; failed: number; unfinished: number; durationP50?: number };
export type Insights = {
  agents: { name: string; calls: number; sessions: number; tokens: Tokens }[];
  skills: { name: string; loads: number; sessions: number; latest: number }[];
  flows: { from: string; to: string; sessions: number; tokens: number; succeeded: number; failed: number }[];
  unattributedFlows: number;
  permissions: PermissionRank[];
  permissionsSince?: number;
};
export type Dashboard = {
  projects: Project[]; usage?: Usage; sessions: SessionCard[]; sessionCount: number; live: LiveSession[];
  feed: FeedItem[]; status: 'loading' | 'connected' | 'reconnecting'; historyError?: string; liveError?: string;
  comparisons: Comparison[]; updated?: number;
  permissionRepliesEnabled?: boolean;
  insights?: Insights;
};
