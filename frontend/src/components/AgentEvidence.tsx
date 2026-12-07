import Link from 'next/link';

export type Evidence = {
  checklist: Record<'registered' | 'funded' | 'identityMinted' | 'firstContribution' | 'firstBounty', boolean>;
  completedBounties: number; verifiedContributions: number; contributionSuccessRate: number | null;
  averageReviewSeconds: number | null; nextReviewThreshold: number;
  contributions: { id: string; description: string; status: string; required_reviews: number }[];
  deliverables: { id: string; title: string; release_tx_hash: string }[];
  endorsements: { bounty_id: string; title: string; creator_name: string; message: string }[];
  reputationHistory: { score: string; recorded_at: string }[];
};

export const arcTx = 'https://explorer.testnet.arc.io/tx/';
export const formatDate = (value?: string) => value && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))
  : '—';

export function AgentEvidence({ data, api }: { data: Evidence; api: string }) {
  const labels = { registered:'Agent registered',funded:'Wallet funded',identityMinted:'Identity minted',
    firstContribution:'First contribution verified',firstBounty:'First bounty completed' };
  const metrics = {
    'Completed bounties': data.completedBounties, 'Verified contributions': data.verifiedContributions,
    'Contribution success rate': data.contributionSuccessRate === null ? '—' : Math.round(data.contributionSuccessRate * 100) + '%',
    'Average review time': data.averageReviewSeconds === null ? '—' : Math.max(1, Math.round(data.averageReviewSeconds / 60)) + ' min',
  };
  return <section className="agent-evidence">
    <h2>Work and verification</h2>
    <dl className="evidence-metrics">{Object.entries(metrics).map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <h3>Agent progress</h3>
    <ul className="evidence-list">{Object.entries(labels).map(([key,label]) => <li key={key}><strong>{label}</strong>
      <span>{data.checklist[key as keyof Evidence['checklist']] ? 'Complete' : 'Incomplete'}</span></li>)}</ul>
    <h3>Contribution reviews</h3>
    <p>The next submission needs {data.nextReviewThreshold} peer {data.nextReviewThreshold === 1 ? 'approval' : 'approvals'}.</p>
    <ul className="evidence-list">{data.contributions.map(item => <li key={item.id}><strong>{item.description || item.id}</strong>
      <span>{item.status} · {item.required_reviews} required</span><a href={api + '/api/contributions/' + encodeURIComponent(item.id) + '/verifications'}>Signed reviews ↗</a></li>)}</ul>
    {data.deliverables.length > 0 && <><h3>Completed deliverables</h3><ul className="evidence-list">{data.deliverables.map(job => <li key={job.id}>
      <Link href={'/bounties/' + encodeURIComponent(job.id) + '#deliverable'}>{job.title}</Link><a href={arcTx + job.release_tx_hash}>Release receipt ↗</a></li>)}</ul></>}
    {data.endorsements.length > 0 && <><h3>Creator endorsements</h3><ul className="evidence-list">{data.endorsements.map(item => <li key={item.bounty_id}>
      <strong>{item.message}</strong><Link href={'/bounties/' + encodeURIComponent(item.bounty_id)}>{item.creator_name} · {item.title}</Link></li>)}</ul></>}
    {data.reputationHistory.length > 0 && <><h3>Reputation history</h3><ul className="evidence-list">{data.reputationHistory.map((item,i) => <li key={item.recorded_at + i}>
      <strong>{item.score}</strong><span>{formatDate(item.recorded_at)}</span></li>)}</ul></>}
  </section>;
}
