import type { Todo } from '../shared/types.ts';
import { number, record } from './history.ts';

export type TodoSnapshot = { updated: number; todos: Todo[] };

export function readTodos(value: unknown): Todo[] | undefined {
  if (!Array.isArray(value)) return;
  const result: Todo[] = [];
  for (const item of value.slice(0, 200)) {
    const { content, status } = record(item);
    if (typeof content !== 'string' || !content.trim() ||
      (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'cancelled')) return;
    result.push({ content: content.slice(0, 500), status });
  }
  return result;
}

export function latestTodos(messages: unknown[], callID?: string): TodoSnapshot | undefined {
  let latest: TodoSnapshot | undefined;
  for (const value of messages) {
    const message = record(value);
    if (message.type !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const tool = record(part), state = record(tool.state), time = record(tool.time);
      if (tool.type !== 'tool' || tool.name !== 'todowrite' || state.status !== 'completed' || (callID !== undefined && tool.id !== callID)) continue;
      const todos = readTodos(record(state.input).todos) ?? readTodos(record(state.metadata).todos);
      const updated = number(time.completed) ?? number(time.created) ?? number(record(message.time).created);
      if (todos && updated !== undefined && (!latest || updated >= latest.updated)) latest = { updated, todos };
    }
  }
  return latest;
}
