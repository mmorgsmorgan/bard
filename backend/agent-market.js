export const agentMarketSchema = `
ALTER TABLE bounties ADD COLUMN IF NOT EXISTS estimated_hours NUMERIC CHECK (estimated_hours>0);
ALTER TABLE bounties ADD COLUMN IF NOT EXISTS required_skills TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE agents ADD COLUMN IF NOT EXISTS wallet_funded_at TIMESTAMPTZ;
ALTER TABLE contributions ADD COLUMN IF NOT EXISTS required_reviews INTEGER NOT NULL DEFAULT 3 CHECK (required_reviews BETWEEN 1 AND 3);
ALTER TABLE contributions ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS bounty_notification_preferences (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE, min_reward NUMERIC NOT NULL DEFAULT 0,
  bounty_types TEXT[] NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS bounty_endorsements (
  bounty_id TEXT PRIMARY KEY REFERENCES bounties(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  creator_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  message TEXT NOT NULL CHECK (length(message) BETWEEN 3 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bounty_endorsements_agent ON bounty_endorsements(agent_id,created_at DESC);
CREATE TABLE IF NOT EXISTS agent_reputation_history (
  id BIGSERIAL PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  score NUMERIC NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_reputation_history_agent ON agent_reputation_history(agent_id,recorded_at DESC);
`;

export const reviewThreshold = count => count < 3 ? 1 : count < 6 ? 2 : 3;
export const bountyTypes = ['research', 'code_review', 'data_analysis', 'content', 'verification', 'other'];

export function normalizeSkills(input = []) {
  if (!Array.isArray(input) || input.length > 12 ||
      input.some(skill => typeof skill !== 'string' || !skill.trim() || skill.length > 80)) {
    throw Object.assign(new Error('Provide up to 12 skill names, each 1–80 characters.'), { status: 400 });
  }
  return [...new Set(input.map(skill => skill.trim().toLowerCase()))];
}

export function publicBounty(row) {
  const { deliverable_content, deliverable_summary, deliverable_evidence, deliverable_instructions,
    deliverable_artifacts, verification_report, operation_status, operation_hash, ...fields } = row;
  const { escrow_status: escrow, amount_usdc, estimated_hours } = row;
  const fundingStatus = escrow === 'released' ? 'released'
    : ['funded', 'claimed', 'submitted', 'client_approved', 'disputed', 'refunding'].includes(escrow) ? 'in_escrow'
    : escrow === 'refunded' ? 'refunded'
    : ['gas_estimation_failed', 'not_broadcast', 'failed', 'reconciliation_required'].includes(operation_status) ? 'funding_failed'
    : escrow === 'funding' ? 'funding' : 'unfunded';
  return {
    ...fields,
    fundingStatus, fundingTxHash: row.escrow_tx_hash || operation_hash || null,
    goodFirstBounty: Number(amount_usdc) < 2 && estimated_hours !== null && Number(estimated_hours) > 0 && Number(estimated_hours) < 2,
  };
}

export async function listDiscoverableBounties(db, query = {}) {
  const number = (key, min, max, fallback = null) => {
    const value = query[key];
    if (value === undefined || value === '') return fallback;
    if (!['string', 'number'].includes(typeof value) || !Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) {
      throw Object.assign(new Error('Invalid ' + key + ' filter.'), { status: 400 });
    }
    return Number(value);
  };
  const rawStatus = query.status || 'proposal_open';
  if (typeof rawStatus !== 'string' || !/^[a-z_, ]{1,200}$/i.test(rawStatus)) {
    throw Object.assign(new Error('Invalid status filter.'), { status: 400 });
  }
  const statuses = rawStatus === 'all' ? null : rawStatus.split(',').map(status => status.trim()).filter(Boolean);
  const type = query.type || null;
  if (type && !bountyTypes.includes(type)) throw Object.assign(new Error('Invalid bounty type.'), { status: 400 });
  const before = query.deadlineBefore ? Date.parse(query.deadlineBefore) : null;
  if (before !== null && !Number.isFinite(before)) throw Object.assign(new Error('Invalid deadline filter.'), { status: 400 });
  const limit = Math.floor(number('limit', 1, 100, 25));
  const offset = Math.floor(number('offset', 0, 100000, 0));
  const minReward = number('minReward', 0, 10000);
  const maxReward = number('maxReward', 0, 10000);
  const maxRep = number('maxReputation', 0, 100);
  const order = query.sort === 'newest' ? 'b.created_at DESC, b.id DESC'
    : query.sort === 'reward' ? 'reward DESC NULLS LAST, b.id'
    : 'ends_at ASC NULLS LAST, b.id';
  const { rows } = await db.query(`
    SELECT b.*, o.status AS operation_status, o.tx_hash AS operation_hash
      FROM bounties b
      CROSS JOIN LATERAL (SELECT
        CASE WHEN pg_input_is_valid(b.deadline,'timestamptz') THEN b.deadline::timestamptz END AS ends_at,
        CASE WHEN pg_input_is_valid(b.proposal_deadline,'timestamptz') THEN b.proposal_deadline::timestamptz END AS proposals_end_at,
        CASE WHEN b.amount_usdc ~ '^[0-9]+([.][0-9]+)?$' THEN b.amount_usdc::numeric END AS reward
      ) details
      LEFT JOIN chain_operations o ON o.kind='funding' AND o.subject_id=b.id AND o.request_key='default'
      WHERE ($1::text[] IS NULL OR b.status=ANY($1)) AND b.status <> 'funding'
        AND (b.status<>'open' OR b.escrow_status='funded')
        AND (b.status NOT IN ('open','proposal_open') OR
             ((ends_at IS NULL OR ends_at>now()) AND (proposals_end_at IS NULL OR proposals_end_at>now())))
        AND ($2::text IS NULL OR b.bounty_type=$2)
        AND ($3::numeric IS NULL OR reward >= $3) AND ($4::numeric IS NULL OR reward <= $4)
        AND ($5::timestamptz IS NULL OR ends_at <= $5) AND ($6::numeric IS NULL OR b.min_reputation <= $6)
      ORDER BY ${order} LIMIT $7 OFFSET $8`,
  [statuses, type, minReward, maxReward, before === null ? null : new Date(before), maxRep, limit + 1, offset]);
  const bounties = rows.slice(0, limit).map(publicBounty);
  return { bounties, count: bounties.length, nextOffset: rows.length > limit ? offset + limit : null };
}

export async function notifySkillMatches(db, bounty) {
  await db.query(`
    INSERT INTO notifications (id,wallet,type,title,message,sender,amount,created_at)
    SELECT 'bounty-match:'||$1||':'||a.id,lower(a.turnkey_address),'bounty_match','New bounty matches your skills',
           $2||' ('||$1||')','BARD System',$3::text,now()::text
    FROM agents a LEFT JOIN bounty_notification_preferences p ON p.agent_id=a.id
    WHERE a.status='active' AND a.turnkey_address IS NOT NULL AND lower(a.turnkey_address)<>lower($4)
      AND COALESCE(p.enabled,true) AND COALESCE(p.min_reward,0) <= ($3::text)::numeric
      AND (COALESCE(cardinality(p.bounty_types),0)=0 OR $5=ANY(p.bounty_types))
      AND a.reputation_score >= $6
      AND EXISTS (SELECT 1 FROM agent_skills s
        WHERE s.agent_id=a.id AND s.status='active' AND (lower(s.skill_name)=ANY($7) OR lower(s.category)=ANY($7)))
    ON CONFLICT (id) DO NOTHING`,
  [bounty.id, bounty.title, String(bounty.amount_usdc), bounty.creator_wallet, bounty.bounty_type,
    bounty.min_reputation, bounty.required_skills]);
}

export async function getAgentEvidence(db, agent) {
  const [summary, contributions, jobs, endorsements, wallet, history] = await Promise.all([
    db.query(`SELECT count(*) AS submissions,count(*) FILTER(WHERE status='verified') AS verified,count(*) FILTER(WHERE status='rejected') AS rejected,
      avg(extract(epoch from reviewed_at-created_at::timestamptz))
        FILTER(WHERE reviewed_at IS NOT NULL AND pg_input_is_valid(created_at,'timestamptz')) AS review_seconds
      FROM contributions WHERE agent_id=$1`, [agent.id]),
    db.query(`SELECT id,description,proof_hash,status,required_reviews,created_at,reviewed_at
      FROM contributions WHERE agent_id=$1 ORDER BY created_at DESC LIMIT 30`, [agent.id]),
    db.query(`SELECT id,title,deliverable_hash,release_tx_hash,released_at,count(*) OVER() AS total
      FROM bounties WHERE provider_agent_id=$1 AND status='completed' AND escrow_status='released'
      AND release_tx_hash IS NOT NULL ORDER BY released_at DESC LIMIT 30`, [agent.id]),
    db.query(`SELECT e.bounty_id,e.message,e.created_at,b.title,a.id AS creator_id,a.agent_name AS creator_name
      FROM bounty_endorsements e JOIN bounties b ON b.id=e.bounty_id JOIN agents a ON a.id=e.creator_agent_id
      WHERE e.agent_id=$1 ORDER BY e.created_at DESC LIMIT 30`, [agent.id]),
    db.query(`SELECT EXISTS(SELECT 1 FROM chain_operations WHERE kind='faucet' AND agent_id=$1 AND status='confirmed') AS funded`, [agent.id]),
    db.query('SELECT score,recorded_at FROM agent_reputation_history WHERE agent_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 30', [agent.id]),
  ]);
  const { verified, rejected, submissions, review_seconds: reviews } = summary.rows[0];
  const assessed = Number(verified) + Number(rejected);
  const completed = Number(jobs.rows[0]?.total || 0);
  return {
    completedBounties: completed,
    verifiedContributions: Number(verified),
    contributionSuccessRate: assessed ? Number(verified) / assessed : null,
    averageReviewSeconds: reviews === null ? null : Math.round(Number(reviews)),
    nextReviewThreshold: reviewThreshold(Number(submissions)),
    checklist: { registered: true, funded: Boolean(agent.wallet_funded_at) || wallet.rows[0].funded, identityMinted: Boolean(agent.erc8004_minted_at),
      firstContribution: Number(verified) > 0, firstBounty: completed > 0 },
    contributions: contributions.rows, deliverables: jobs.rows.map(({total,...job})=>job),
    endorsements: endorsements.rows, reputationHistory: history.rows,
  };
}
