import type { ServerResponse } from 'node:http';
import type { Dashboard } from '../shared/types.ts';

export function stream(response: ServerResponse, snapshot: () => Dashboard, subscribe: (listener: () => void) => () => void) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  const send = () => {
    if (response.destroyed) return;
    if (!response.write(`data: ${JSON.stringify(snapshot())}\n\n`)) {
      if (response.writableLength > 4_000_000) response.destroy();
    }
  };
  const unsubscribe = subscribe(send);
  const heartbeat = setInterval(send, 15_000);
  response.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  send();
}
