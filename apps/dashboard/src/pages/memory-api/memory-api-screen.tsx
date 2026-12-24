import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { usePrivy } from '@privy-io/react-auth';
import { useSearchParams } from 'react-router-dom';
import { useMemoryApiOffer } from '../../hooks/use-memory-api-offer';
import { memoryApi, type Offer, type Overview } from '../../lib/memory-api';
import { KeysCard } from './keys-card';
import { PlanCard } from './plan-card';
import { TryCard } from './try-card';
import { UsageCard } from './usage-card';
import './memory-api.css';

/**
 * Everything a customer of the Memory API needs: keys, first steps, use, plan and payment, and a
 * place to try it out and to look up what is stored about a person.
 */
export function MemoryApiScreen() {
  const offer = useMemoryApiOffer();
  const { ready, authenticated, login } = usePrivy();

  if (offer === undefined || !ready) return <Frame><p className="mapi-note">Loading…</p></Frame>;
  if (offer === null) {
    return <Frame><p className="mapi-note">The Memory API cannot be reached right now. Reload the page to try again.</p></Frame>;
  }
  // Somebody who opened the dashboard with an older key has no login yet.
  if (!authenticated) {
    return (
      <Frame>
        <section className="mapi-card">
          <h2>Sign in to go on</h2>
          <p>Your plan and your keys belong to your Clude login. You opened this dashboard with a key instead.</p>
          <button className="mapi-main" onClick={() => login()}>Sign in</button>
        </section>
      </Frame>
    );
  }
  return <Frame><Account offer={offer} /></Frame>;
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="mapi">
      <div className="mapi-page">
        <header>
          <div className="mapi-eyebrow">Memory API</div>
          <h1>Memory for your app</h1>
          <a className="mapi-docs" href="/memory-api/docs" target="_blank" rel="noreferrer">Documentation</a>
        </header>
        {children}
      </div>
    </div>
  );
}

function Account({ offer }: { offer: Offer }) {
  const [params, setParams] = useSearchParams();
  // Read once. The address is cleaned right after, so a reload or "back" does not repeat anything.
  const [payment] = useState(params.get('payment'));
  const [wanted] = useState(params.get('plan'));
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (params.size > 0) setParams({}, { replace: true });
  }, [params, setParams]);

  const reload = useCallback(async () => {
    try {
      setOverview(await memoryApi.overview());
      setError('');
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    let live = true;
    let timer = 0;
    // Back from the payment page the new plan is usually there at once. If not, look again.
    const load = async (attempt: number) => {
      try {
        const now = payment ? await memoryApi.refresh().catch(() => memoryApi.overview()) : await memoryApi.overview();
        if (!live) return;
        setOverview(now);
        setError('');
        if (payment === 'done' && !now.subscription && attempt < 10) timer = window.setTimeout(() => void load(attempt + 1), 3000);
      } catch (err) {
        if (live) setError(messageOf(err));
      }
    };
    void load(1);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [payment]);

  if (!overview) {
    return error ? (
      <section className="mapi-card" role="alert">
        <p>{error}</p>
        <button className="mapi-main" onClick={() => void reload()}>Try again</button>
      </section>
    ) : (
      <p className="mapi-note">Loading…</p>
    );
  }

  const plan = offer.plans.find((p) => p.id === overview.plan);
  return (
    <>
      {payment === 'done' && (
        <p className="mapi-thanks" role="status">
          {overview.subscription
            ? `Thank you. Your ${plan?.name ?? overview.plan} plan is active.`
            : 'Thank you. Your payment is being confirmed. Your plan starts as soon as it is through.'}
        </p>
      )}
      <KeysCard keys={overview.keys} isNew={overview.adds.used + overview.memories.stored === 0} onChange={reload} />
      <TryCard onUse={reload} />
      <UsageCard overview={overview} />
      <PlanCard offer={offer} overview={overview} wanted={wanted} />
      <p className="mapi-note">
        Questions, or a problem with a payment? <a href={offer.support}>Write to us</a>.
      </p>
    </>
  );
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong. Try again in a moment.';
}
