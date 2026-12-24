import { useCallback, useState } from 'react';

/** Runs one thing at a time and keeps what went wrong, so each card can show it next to its button. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
}
