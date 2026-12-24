import type { Overview } from '../../lib/memory-api';

const number = new Intl.NumberFormat('en-US');
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });

export function UsageCard({ overview }: { overview: Overview }) {
  const { adds, searches, memories } = overview;
  return (
    <section className="mapi-card">
      <h2>Usage</h2>
      <div className="mapi-meters">
        <Meter name="Adds this month" used={adds.used} limit={adds.limit} />
        <Meter name="Searches this month" used={searches.used} limit={searches.limit} />
        <Meter name="Memories stored" used={memories.stored} limit={memories.limit} />
      </div>
      <p className="mapi-small">Adds and searches start again on {day.format(new Date(overview.resets_at))}. Memories stay until you delete them.</p>
    </section>
  );
}

function Meter({ name, used, limit }: { name: string; used: number; limit: number }) {
  const share = limit > 0 ? used / limit : 1;
  const state = share >= 1 ? 'full' : share >= 0.8 ? 'high' : 'fine';
  const percent = Math.floor(share * 100);
  return (
    <div className={`mapi-meter mapi-${state}`} title={`${percent}% of ${number.format(limit)} used`}>
      <span>{name}</span>
      <span
        className="mapi-track"
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
        aria-valuetext={`${number.format(used)} of ${number.format(limit)}`}
      >
        <span style={{ width: `${used > 0 ? Math.max(1, Math.min(100, share * 100)) : 0}%` }} />
      </span>
      <span className="mapi-figure">
        {number.format(used)} <span>of {number.format(limit)}</span>
      </span>
      {state !== 'fine' && (
        <span className="mapi-warning">
          <span aria-hidden="true">▲</span> {state === 'full' ? 'Used up. Choose a bigger plan to go on.' : `${percent}% used`}
        </span>
      )}
    </div>
  );
}
