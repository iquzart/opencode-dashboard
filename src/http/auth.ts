import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const digest = (value: string) => createHash('sha256').update(value).digest();
const random = () => randomBytes(32).toString('base64url');
const cookieName = 'opencode_dashboard';

export class Access {
  private token = random();
  get bootstrap() { return this.token; }
  private used = false;
  private cookie?: Buffer;
  private host: string;
  private revoked = new Set<() => void>();

  constructor(host: string) { this.host = host; }

  validRequest(request: Pick<IncomingMessage, 'headers' | 'method'>) {
    const { host, origin, 'sec-fetch-site': site } = request.headers;
    return host === this.host && site !== 'cross-site' && (origin === undefined ? request.method !== 'POST' : origin === `http://${this.host}`);
  }

  exchange(token: string) {
    if (this.used || !timingSafeEqual(digest(token), digest(this.bootstrap))) return;
    this.used = true;
    const value = random();
    this.cookie = digest(value);
    return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict`;
  }

  authenticated(header: string | undefined) {
    if (!this.cookie || !header) return false;
    const value = header.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    return value !== undefined && timingSafeEqual(digest(value), this.cookie);
  }

  onLogout(listener: () => void) {
    this.revoked.add(listener);
    return () => { this.revoked.delete(listener); };
  }

  logout() {
    this.cookie = undefined;
    this.token = random();
    this.used = true;
    for (const listener of this.revoked) listener();
    this.revoked.clear();
    return `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;
  }

  enableBootstrap() { this.used = false; }
}
