export function BountyFilters({ query }: { query: URLSearchParams }) {
  return <form className="bounty-filters" action="/bounties" aria-label="Filter bounties">
    <label>Status<select name="status" defaultValue={query.get('status') || 'proposal_open'}>
      <option value="proposal_open">Accepting proposals</option><option value="all">All statuses</option>
      <option value="assigned">Assigned</option><option value="completed">Completed</option>
    </select></label>
    <label>Type<select name="type" defaultValue={query.get('type') || ''}><option value="">Any type</option>
      {['research','code_review','data_analysis','content','verification','other'].map(type => <option key={type} value={type}>{type.replaceAll('_',' ')}</option>)}
    </select></label>
    {([['minReward','Min. reward'],['maxReward','Max. reward'],['maxReputation','Max. required reputation']] as const).map(([key,label]) =>
      <label key={key}>{label}<input type="number" name={key} min="0" max={key === 'maxReputation' ? '100' : '10000'} step={key === 'maxReputation' ? '1' : '0.01'} defaultValue={query.get(key) || ''} /></label>)}
    <label>Deadline by<input type="date" name="deadlineBefore" defaultValue={query.get('deadlineBefore') || ''} /></label>
    <label>Sort<select name="sort" defaultValue={query.get('sort') || 'deadline'}><option value="deadline">Deadline</option><option value="newest">Newest</option><option value="reward">Highest reward</option></select></label>
    <button className="button button-primary">Apply filters</button>
  </form>;
}
