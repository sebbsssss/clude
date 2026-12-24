import { useEffect, useState } from 'react';
import { loadOffer, type Offer } from '../lib/memory-api';

/** The plans of the Memory API: undefined while loading, null when this server does not offer it. */
export function useMemoryApiOffer(): Offer | null | undefined {
  const [offer, setOffer] = useState<Offer | null>();
  useEffect(() => {
    let live = true;
    loadOffer().then((answer) => { if (live) setOffer(answer); });
    return () => { live = false; };
  }, []);
  return offer;
}
