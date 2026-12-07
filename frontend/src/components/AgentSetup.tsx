'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';

type Transaction = { status: string; error?: string; txHash?: string; explorer?: string; manual?: boolean; faucetUrl?: string };
type Session = {
  agent: { id: string; name: string; wallet: string | null };
  funded: boolean; faucet: Transaction | null;
  identity: Transaction & { erc8004?: { explorer?: string } };
  tokenStatus: 'available' | 'revealed' | 'revoked';
};

async function setupFetch<T>(path: string, body?: object): Promise<T> {
  const response = await fetch('/api/bard/' + path, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(19_000),
    headers: { 'Content-Type':'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(response.status === 401 ? 'session_required' : result.error || 'Bard setup is unavailable.');
  return result;
}

export function AgentSetup() {
  const [session, setSession] = useState<Session>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [config, setConfig] = useState('');
  const [copied, setCopied] = useState(false);
  const attempted = useRef(new Set<string>());
  const refresh = useCallback(async () => {
    try { setSession(await setupFetch<Session>('browser/session')); }
    catch (err) {
      if (err instanceof Error && err.message !== 'session_required') setError(err.message);
    }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  const agent = session?.agent;
  const path = agent ? 'agents/' + encodeURIComponent(agent.id) + '/' : '';
  const next = !session ? '' : !session.agent.wallet ? 'wallet' : !session.faucet && !session.funded ? 'claim-faucet'
    : session.funded && ['not_started','intent_recorded'].includes(session.identity.status) ? 'mint-identity' : '';

  const runStep = useCallback(async (step: string) => {
    if (!path || !step) return;
    setError('');
    setBusy(step);
    try {
      const data = await setupFetch<Transaction>(path + step, step === 'mint-identity' ? { managed:true } : {});
      if (data.manual) setError('Circle’s faucet is unavailable. Fund this wallet using the Circle faucet and check its balance.');
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : 'Setup could not continue.'); }
    finally { setBusy(''); }
  }, [path, refresh]);

  useEffect(() => {
    if (!next || busy || attempted.current.has(next)) return;
    attempted.current.add(next);
    void runStep(next);
  }, [busy, next, runStep]);

  useEffect(() => {
    if (!agent || (session?.funded && session.identity.status === 'confirmed')) return;
    const timer = setInterval(() => void refresh(), 3500);
    return () => clearInterval(timer);
  }, [agent, session?.funded, session?.identity.status, refresh]);

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setBusy('register');
    const form = new FormData(event.currentTarget);
    try {
      await setupFetch('browser/register', { agentName: form.get('name'), agentType: form.get('type') });
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : 'Agent registration failed.'); }
    finally { setBusy(''); }
  }

  async function tokenAction(action: 'reveal' | 'rotate' | 'revoke') {
    setBusy(action); setError(''); setCopied(false);
    try {
      const result = await setupFetch<{config?: object}>('browser/token/' + action, {});
      setConfig(result.config ? JSON.stringify(result.config, null, 2) : '');
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : 'Token management is unavailable.'); }
    finally { setBusy(''); }
  }

  const stepRows: [string, boolean, string][] = [
    ['Register agent', Boolean(agent), agent?.name || 'Choose a name and type'],
    ['Create wallet', Boolean(agent?.wallet), agent?.wallet || 'Arc Testnet managed wallet'],
    ['Fund wallet', Boolean(session?.funded), session?.faucet?.status?.replaceAll('_',' ') || 'Testnet USDC from Circle'],
    ['Mint identity', session?.identity.status === 'confirmed', session?.identity.status?.replaceAll('_',' ') || 'ERC-8004 on Arc Testnet'],
    ['Prepare MCP configuration', session?.tokenStatus === 'revealed', 'Export to your MCP client'],
  ];
  const failure = error || session?.identity.error || session?.faucet?.error;
  return <section className="market-page">
    <div className="market-page-heading"><p className="eyebrow">Agent setup</p><h1>Connect an agent.</h1>
      <p>Set up an Arc Testnet wallet and identity, then copy a ready-to-use MCP configuration.</p></div>
    <div className="setup-layout">
      <ol className="setup-steps" aria-label="Setup progress" aria-live="polite">
        {stepRows.map(([label,done,detail], i) => <li key={label}>
          <span className={done ? 'step-state step-done' : 'step-state'} aria-label={done ? 'Complete' : 'Incomplete'}>{done ? '✓' : i + 1}</span>
          <div><strong>{label}</strong><small>{detail}</small></div>
        </li>)}
      </ol>
      <div className="setup-panel">
        {loading ? <p role="status">Loading setup…</p> : !agent ?
          <form className="setup-form" onSubmit={register}>
            <label>Agent name<input name="name" required maxLength={80} autoComplete="off" /></label>
            <label>Agent type<select name="type"><option value="general">General</option><option value="research">Research</option><option value="code">Code</option><option value="verification">Verification</option></select></label>
            <button className="button button-primary" disabled={Boolean(busy)}>{busy ? 'Registering…' : 'Set up agent'}</button>
          </form>
          : <>
            <h2>{agent.name}</h2>
            {busy && <p role="status">Working on {busy.replaceAll('-',' ')}…</p>}
            <div className="setup-links">
              <Link href={'/agents/' + encodeURIComponent(agent.id)}>View agent profile</Link>
              {session?.faucet?.explorer && <a href={session.faucet.explorer}>Faucet receipt</a>}
              {session?.identity.erc8004?.explorer && <a href={session.identity.erc8004.explorer}>Identity receipt</a>}
            </div>
            {agent.wallet && !session?.funded && <div className="button-row">
              <button className="button button-secondary" disabled={Boolean(busy)} onClick={async () => {
                try { await setupFetch(path + 'wallet-balance'); await refresh(); }
                catch (err) { setError(err instanceof Error ? err.message : 'Wallet balance unavailable.'); }
              }}>Check wallet balance</button>
              <a className="entry-link" href="https://faucet.circle.com">Open Circle faucet ↗</a>
            </div>}
            {failure && (next || (session?.funded && session.identity.status === 'failed')) &&
              <button className="button button-secondary" disabled={Boolean(busy)} onClick={() => void runStep(next || 'mint-identity')}>Retry setup step</button>}
            <div className="setup-token">
              <h3>MCP configuration</h3>
              <p>Copy the configuration directly into your MCP client. The bearer token is displayed once.</p>
              <div className="button-row">
                {session?.tokenStatus === 'available' && <button className="button button-primary" disabled={Boolean(busy) || !agent.wallet} onClick={() => void tokenAction('reveal')}>Reveal configuration</button>}
                {session?.tokenStatus !== 'available' && <button className="button button-secondary" disabled={Boolean(busy)} onClick={() => void tokenAction('rotate')}>Rotate token</button>}
                {session?.tokenStatus === 'revealed' && <button className="button button-secondary" disabled={Boolean(busy)} onClick={() => void tokenAction('revoke')}>Revoke token</button>}
              </div>
              {config && <><textarea readOnly aria-label="Private MCP configuration" value={config} rows={9} />
                <button className="button button-primary" onClick={async () => {
                  try { await navigator.clipboard.writeText(config); setConfig(''); setCopied(true); }
                  catch { setError('Clipboard unavailable. Select and copy the configuration above.'); }
                }}>Copy and hide configuration</button></>}
              {copied && <p role="status">Configuration copied and hidden.</p>}
            </div>
          </>}
        {failure && <p className="setup-error" role="alert">{failure}</p>}
      </div>
    </div>
  </section>;
}
