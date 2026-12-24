import { useEffect, useRef } from 'react';
import { memoryApi, type Offer, type Overview, type Plan } from '../../lib/memory-api';
import { useAction } from './use-action';

const number = new Intl.NumberFormat('en-US');
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

export function PlanCard({ offer, overview, wanted }: { offer: Offer; overview: Overview; wanted: string | null }) {
  const { busy, error, run } = useAction();
  const { plan: current, subscription } = overview;
  const known = offer.plans.find((p) => p.id === current);

  // Somebody chose a plan on the website and signed in after that: go on with their choice.
  const chosen = offer.payments && !subscription && known ? offer.plans.find((p) => p.id === wanted && p.monthly_usd > known.monthly_usd) : undefined;
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (chosen) card.current?.scrollIntoView({ block: 'center' });
  }, [chosen]);

  // Both lead to a page of the payment service. The button stays busy until the browser is there.
  const goTo = (page: () => Promise<{ url: string }>) =>
    void run(async () => {
      window.location.assign((await page()).url);
      await new Promise((resolve) => window.setTimeout(resolve, 5000));
    });

  return (
    <section className="mapi-card" ref={card}>
      <h2>Plan</h2>
      {subscription?.status === 'past_due' && (
        <p className="mapi-error" role="alert">Your last payment did not go through. Check your card below, or your plan will end.</p>
      )}
      {subscription?.ends_at && (
        <p>
          Your {known?.name ?? current} plan ends on {day.format(new Date(subscription.ends_at))}. After that you are on the Free plan. Nothing is
          deleted then, but adding pauses while you store more than the Free plan holds.
        </p>
      )}
      {!known && <p>You are on a plan made for you. Write to us to change it.</p>}

      {known && (
        <div className="mapi-plans">
          {offer.plans.map((plan) => (
            <div key={plan.id} className={plan.id === current || plan === chosen ? 'mapi-plan mapi-current' : 'mapi-plan'}>
              <h3>{plan.name}</h3>
              <div className="mapi-price">${plan.monthly_usd} <small>a month</small></div>
              <ul>
                <li>{number.format(plan.adds)} adds a month</li>
                <li>{number.format(plan.searches)} searches a month</li>
                <li>{number.format(plan.memories)} memories stored</li>
              </ul>
              {plan.id === current ? (
                <span className="mapi-yours">Your plan</span>
              ) : (
                offer.payments && plan.monthly_usd > 0 && (
                  <button
                    className={plan === chosen ? 'mapi-main' : 'mapi-plain'}
                    disabled={busy}
                    onClick={() => goTo(() => memoryApi.checkout(plan.id))}
                  >
                    {plan === chosen ? 'Go to payment' : labelFor(plan, known)}
                  </button>
                )
              )}
            </div>
          ))}
        </div>
      )}

      {error && <p className="mapi-error" role="alert">{error}</p>}
      {subscription && (
        <p>
          <button className="mapi-plain" disabled={busy} onClick={() => goTo(memoryApi.portal)}>Card, invoices and cancelling</button>
        </p>
      )}
      <p className="mapi-small">
        {offer.payments
          ? 'Billed monthly. Tax is added where it applies. Cancel whenever you like, your plan then runs to the end of the month you paid for.'
          : 'Paid plans cannot be bought yet. Write to us if you need more than the Free plan.'}
      </p>
    </section>
  );
}

function labelFor(plan: Plan, current: Plan): string {
  return `${plan.monthly_usd > current.monthly_usd ? 'Choose' : 'Change to'} ${plan.name}`;
}
