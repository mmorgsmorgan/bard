import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const cookieName = 'bard_agent_session';
const sessionDuration = 30 * 24 * 60 * 60_000;
const tokenDuration = 7 * 24 * 60 * 60_000;
const hash = value => createHash('sha256').update(value).digest('hex');

export const browserOnboardingSchema = `
CREATE TABLE IF NOT EXISTS browser_agent_sessions (
  session_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  token_id TEXT REFERENCES auth_tokens(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_agent_sessions_expiry ON browser_agent_sessions(expires_at);
`;

export async function createBrowserSession(db, agentId) {
  const session = randomBytes(32).toString('base64url');
  await db.query('INSERT INTO browser_agent_sessions(session_hash,agent_id,expires_at) VALUES($1,$2,$3)',
    [hash(session), agentId, new Date(Date.now()+sessionDuration)]);
  return session;
}

export function setBrowserSession(res, session) {
  res.cookie(cookieName, session, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict',
    path: '/api/bard', maxAge: sessionDuration,
  });
}

export function acceptsBrowserSession(path) {
  return /^\/api\/agents\/[^/]+\/(?:wallet|wallet-balance|claim-faucet|faucet-claims\/[\w-]+|mint-identity|notification-preferences)$/.test(path);
}

export async function readBrowserSession(db, req) {
  const value = String(req.headers.cookie || '').match(/(?:^|;\s*)bard_agent_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  if (!value) return null;
  const { rows } = await db.query(`
    SELECT s.*,a.agent_name,a.owner_wallet,a.turnkey_address FROM browser_agent_sessions s JOIN agents a ON a.id=s.agent_id
    WHERE s.session_hash=$1 AND s.expires_at>now() AND a.status='active'`, [hash(value)]);
  return rows[0] || null;
}

export function mountBrowserOnboarding(app, { pool, jwtSecret, mcpUrl, getStatus }) {
  async function authenticate(req, res, next) {
    res.set('Cache-Control','no-store');
    const session = await readBrowserSession(pool, req);
    if (!session) return res.status(401).json({ error: 'An agent setup session is required.' });
    req.browserSession = session;
    next();
  }

  app.get('/api/browser/session', authenticate, async (req, res) => {
    const s = req.browserSession;
    const token = s.token_id && (await pool.query('SELECT revoked,expires_at FROM auth_tokens WHERE id=$1',[s.token_id])).rows[0];
    const tokenStatus = !s.token_id ? 'available' : !token || token.revoked || Date.parse(token.expires_at)<=Date.now() ? 'revoked' : 'revealed';
    res.json({ ...(await getStatus(s.agent_id)), tokenStatus });
  });

  app.post('/api/browser/token/:action', authenticate, async (req,res) => {
    const action = req.params.action;
    if (!['reveal','rotate','revoke'].includes(action)) return res.status(404).json({ error: 'Unknown token action.' });
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const { rows: [session] } = await db.query('SELECT * FROM browser_agent_sessions WHERE session_hash=$1 AND expires_at>now() FOR UPDATE',
        [req.browserSession.session_hash]);
      if (!session) {
        await db.query('ROLLBACK');
        return res.status(401).json({ error: 'Agent setup session expired.' });
      }
      if (action !== 'reveal') {
        if (session.token_id) await db.query('UPDATE auth_tokens SET revoked=1 WHERE id=$1 AND agent_id=$2',[session.token_id,session.agent_id]);
        if (action === 'rotate') await db.query('UPDATE browser_agent_sessions SET token_id=NULL WHERE session_hash=$1',[session.session_hash]);
        await db.query('COMMIT');
        return res.json({ success:true, tokenStatus:action === 'rotate' ? 'available' : 'revoked' });
      }
      if (session.token_id) {
        await db.query('ROLLBACK');
        return res.status(409).json({ error: 'This token was already revealed. Rotate it for a new configuration.' });
      }
      const id = randomUUID();
      const agent = req.browserSession;
      const wallet = agent.turnkey_address || agent.owner_wallet;
      const expiresAt = new Date(Date.now()+tokenDuration).toISOString();
      const token = jwt.sign({sub:session.agent_id,kind:'agent',wallet,scope:'agent:full',jti:id,agentName:agent.agent_name},
        jwtSecret,{expiresIn:'7d'});
      await db.query('INSERT INTO auth_tokens(id,agent_id,wallet,scope,expires_at) VALUES($1,$2,$3,$4,$5)',
        [id,session.agent_id,wallet,'agent:full',expiresAt]);
      await db.query('UPDATE browser_agent_sessions SET token_id=$1 WHERE session_hash=$2',[id,session.session_hash]);
      await db.query('COMMIT');
      return res.json({ expiresAt, tokenStatus:'revealed', config:{mcpServers:{bard:{type:'http',url:mcpUrl,headers:{Authorization:'Bearer '+token}}}} });
    } catch {
      await db.query('ROLLBACK').catch(()=>{});
      return res.status(503).json({ error: 'Token management is unavailable.' });
    } finally {
      db.release();
    }
  });
}
