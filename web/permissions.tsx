import { useRef, useState } from 'react';
import type { PermissionDecision, PermissionReview } from '../src/shared/types.ts';

const visible = (resource: string) => JSON.stringify(resource).replace(/[\p{Cf}\u2028\u2029]/gu,
  character => `\\u{${character.codePointAt(0)?.toString(16)}}`);

export function PermissionControls({ sessionID, requestID, label }: { sessionID: string; requestID: string; label: string }) {
  const [review, setReview] = useState<PermissionReview>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);

  async function send(decision?: PermissionDecision) {
    if (inFlight.current || (decision && !review)) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(decision ? '/api/permissions/reply' : '/api/permissions/review', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionID, requestID, ...(decision && { decision, fingerprint: review?.fingerprint }) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) { setError(await response.text()); if (decision) setReview(undefined); return; }
      if (decision) { setSent(true); setReview(undefined); }
      else setReview(await response.json() as PermissionReview);
    } catch { setError('Check the request in OpenCode before trying again.'); if (decision) setReview(undefined); }
    finally { inFlight.current = false; setBusy(false); }
  }

  return <div className="permission-controls">
    {!review && !sent && <button type="button" disabled={busy} onClick={() => void send()}>Review request: {label}</button>}
    {review && <>
      <div className="permission-details" role="region" aria-label="Permission request details" tabIndex={0}>
        <p><strong>Action</strong></p><pre>{visible(review.action)}</pre>
        {review.message && <><p><strong>Message from OpenCode</strong></p><pre>{visible(review.message)}</pre></>}
        <p><strong>Requested resources ({review.resources.length})</strong></p>
        {review.resources.length ? <ul>{review.resources.map((resource, index) => <li key={index}><pre>{visible(resource)}</pre></li>)}</ul>
          : <p className="muted">OpenCode did not list any resources for this request.</p>}
      </div>
      <div className="permission-buttons">
        <button className="approve-once" type="button" disabled={busy} onClick={() => void send('once')}>Approve once</button>
        <button className="reject" type="button" disabled={busy} onClick={() => void send('reject')}>Reject</button>
        <button type="button" disabled={busy} onClick={() => setReview(undefined)}>Close review</button>
      </div>
    </>}
    {error && <p role="alert" className="warning">{error}</p>}
    {sent && <p role="status">Decision sent.</p>}
  </div>;
}
