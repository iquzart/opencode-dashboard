import { readFile, unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Collector } from '../core/collector.ts';
import type { Access } from './auth.ts';
import { stream } from './sse.ts';
import { periods } from '../core/aggregate.ts';
import type { Dashboard, Period } from '../shared/types.ts';
import { saveToken } from './token-file.ts';
import { HttpError } from '../core/api.ts';
import { record } from '../core/history.ts';

const login = (error = false) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unlock · OpenCode Dashboard</title><link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/login.css"></head><body><main>
<img src="/opencode.svg" alt="OpenCode"><span class="eyebrow">Local observability</span><h1>Unlock your dashboard</h1>
<p>Use the one-time dashboard token from your Mac. This is not your OpenCode service password.</p>
${error ? '<p class="error" role="alert">Invalid or already used token. Check the token, or restart the dashboard to get a new one.</p>' : ''}
<form method="post" action="/auth/exchange"><label for="token">Dashboard token</label><input id="token" type="password" name="token" autocomplete="off" spellcheck="false" required>
<button type="submit">Unlock dashboard</button></form><details><summary>Where do I find my token?</summary>
<code>cat "$HOME/.local/state/opencode-dashboard/access-token"</code></details><footer>Local to this Mac</footer></main></body></html>`;

type Source = Pick<Collector, 'snapshot' | 'subscribe' | 'stats' | 'tools'>;

type PermissionActions = Pick<Collector, 'reviewPermission' | 'replyPermission'>;

export function routes(source: Source, access: Access, web: string, tokenFile: string, permissions?: PermissionActions) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    const finish = (status: number, content: string | Buffer = '', type = 'text/plain; charset=utf-8') => {
      response.writeHead(status, { 'Content-Type': type }); response.end(content);
    };
    if (!access.validRequest(request)) return finish(403, 'Forbidden');
    if (!request.url?.startsWith('/') || request.url.startsWith('//')) return finish(400, 'Invalid request');
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'POST' && (url.pathname === '/api/permissions/review' || url.pathname === '/api/permissions/reply')) {
      const cookie = request.headers.cookie;
      if (!access.authenticated(cookie)) return finish(401, 'Unauthorized');
      if (!permissions) return finish(403, 'Permission replies are disabled. Respond in OpenCode.');
      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return finish(415);
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 2048) return finish(413);
      }
      let data: Record<string, unknown>;
      try { data = record(JSON.parse(body)); } catch { return finish(400, 'Invalid request'); }
      const { sessionID, requestID, decision, fingerprint } = data;
      if (typeof sessionID !== 'string' || !/^ses[\w-]{1,200}$/.test(sessionID) ||
        typeof requestID !== 'string' || !/^per[\w-]{1,200}$/.test(requestID)) return finish(400, 'Invalid request ID');
      if (!access.authenticated(cookie)) return finish(401, 'Unauthorized');
      try {
        if (url.pathname === '/api/permissions/review') {
          return finish(200, JSON.stringify(await permissions.reviewPermission(sessionID, requestID)), 'application/json');
        }
        if ((decision !== 'once' && decision !== 'reject') || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) return finish(400, 'Review the request and choose Approve once or Reject.');
        await permissions.replyPermission(sessionID, requestID, decision, fingerprint);
        return finish(204);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 502;
        if (status === 404 || status === 409) return finish(409, 'The request changed or is no longer pending. Review it again in OpenCode.');
        if (status === 413) return finish(413, 'This permission request is too large to review in the dashboard. Review it in OpenCode.');
        if (status === 422) return finish(422, 'OpenCode returned an unexpected permission format. Review it in OpenCode.');
        return finish(502, 'OpenCode did not confirm the request. Check OpenCode before trying again.');
      }
    }
    if (request.method === 'POST' && url.pathname === '/auth/logout') {
      if (!access.authenticated(request.headers.cookie)) return finish(401, 'Unauthorized');
      const cookie = access.logout();
      try { await saveToken(tokenFile, access.bootstrap); access.enableBootstrap(); }
      catch {
        response.setHeader('Set-Cookie', cookie);
        return finish(500, 'Signed out, but could not write a fresh token. Restart the dashboard.');
      }
      response.writeHead(303, { Location: '/login', 'Set-Cookie': cookie }); response.end(); return;
    }
    if (request.method === 'POST' && url.pathname === '/auth/exchange') {
      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') return finish(415);
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 512) return finish(413);
      }
      const cookie = access.exchange(new URLSearchParams(body).get('token') ?? '');
      if (!cookie) return finish(401, login(true), 'text/html; charset=utf-8');
      await unlink(tokenFile).catch(() => undefined);
      response.writeHead(303, { Location: '/', 'Set-Cookie': cookie }); response.end(); return;
    }
    if (request.method !== 'GET') return finish(405, 'Method not allowed');
    if (url.pathname === '/login') {
      if (access.authenticated(request.headers.cookie)) { response.writeHead(303, { Location: '/' }); response.end(); return; }
      return finish(200, login(), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/login.css' || url.pathname === '/theme.css' || url.pathname === '/opencode.svg') {
      try { return finish(200, await readFile(join(web, url.pathname.slice(1))), url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'image/svg+xml'); }
      catch { return finish(404, 'Run npm run build to install dashboard assets.'); }
    }
    if (!access.authenticated(request.headers.cookie)) return finish(401, 'Unauthorized. Open /login and enter the dashboard token.');
    const project = url.searchParams.get('project') ?? '';
    if (project.length > 200) return finish(400);
    const requestedLimit = Number(url.searchParams.get('limit') ?? 12);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.max(1, Math.min(500, requestedLimit)) : 12;
    const snapshot = (): Dashboard => {
      const dashboard = source.snapshot(project, limit);
      if (permissions) return { ...dashboard, permissionRepliesEnabled: true };
      return { ...dashboard, live: dashboard.live.map(({ pendingPermissions, ...item }) => {
        void pendingPermissions;
        return item;
      }) };
    };
    if (url.pathname === '/api/live') {
      const revoke = access.onLogout(() => response.end());
      response.once('close', revoke);
      return stream(response, snapshot, listener => source.subscribe(listener));
    }
    if (url.pathname === '/api/dashboard') return finish(200, JSON.stringify(snapshot()), 'application/json');
    if (url.pathname === '/api/stats-check') return finish(200, JSON.stringify(await source.stats(project)), 'application/json');
    if (url.pathname === '/api/tools') {
      const period = (url.searchParams.get('period') ?? 'Overall') as Period;
      if (!periods.includes(period)) return finish(400, 'Invalid period');
      try { return finish(200, JSON.stringify(await source.tools(project, period)), 'application/json'); }
      catch { return finish(502, 'OpenCode tool statistics are unavailable or their experimental format changed.'); }
    }
    const asset = url.pathname === '/' ? ['index.html', 'text/html; charset=utf-8'] :
      /^\/assets\/[\w.-]+\.(?:js|css)$/.test(url.pathname) ? [url.pathname.slice(1), url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css'] : undefined;
    if (!asset) return finish(404, 'Not found');
    try { return finish(200, await readFile(join(web, asset[0])), asset[1]); }
    catch { return finish(404, 'Dashboard assets not found. Run npm run build.'); }
  };
}
