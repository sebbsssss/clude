import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuthContext } from './AuthContext';
import { api } from '../lib/api';

export interface Balance {
  balance_usdc: number;
  wallet_address: string;
  promo?: boolean;
  promo_credit_usdc?: number;
}

export function useBalance() {
  const { authenticated } = useAuthContext();
  const [balance, setBalance] = useState<Balance | null>(null);
  const [loading, setLoading] = useState(false);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fastPollCountRef = useRef(0);

  const fetchBalance = useCallback(async () => {
    if (!authenticated) return;
    try {
      const data = await api.getBalance();
      setBalance(data);
    } catch {
      // Balance API may not be live yet — silently ignore
    }
  }, [authenticated]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      await fetchBalance();
    } finally {
      setLoading(false);
    }
  }, [fetchBalance]);

  // Start fast polling (every 5s, up to 12 times = 60s) after a top-up
  const pollUntilUpdated = useCallback((previousBalance: number) => {
    fastPollCountRef.current = 0;

    const fastPoll = async () => {
      if (fastPollCountRef.current >= 12) return;
      fastPollCountRef.current += 1;

      try {
        const data = await api.getBalance();
        setBalance(data);
        if (data.balance_usdc !== previousBalance) return; // balance changed, stop
      } catch {
        // ignore
      }

      pollTimerRef.current = setTimeout(fastPoll, 5_000);
    };

    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = setTimeout(fastPoll, 5_000);
  }, []);

  // Normal polling every 30s when authenticated. A hidden tab skips its checks
  // and makes up for them with a single one as soon as it is visible again.
  useEffect(() => {
    if (!authenticated) {
      setBalance(null);
      return;
    }

    fetchBalance();

    let skipped = false;
    const interval = setInterval(() => {
      skipped = document.hidden;
      if (!skipped) fetchBalance();
    }, 30_000);

    const onVisibilityChange = () => {
      if (document.hidden || !skipped) return;
      skipped = false;
      fetchBalance();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [authenticated, fetchBalance]);

  // Instant update when useChat receives remaining_balance from SSE
  useEffect(() => {
    const handler = (e: Event) => {
      const amount = (e as CustomEvent).detail;
      if (typeof amount === 'number') {
        setBalance(prev => prev ? { ...prev, balance_usdc: amount } : null);
      }
    };
    window.addEventListener('balance-updated', handler);
    return () => window.removeEventListener('balance-updated', handler);
  }, []);

  // Cleanup fast poll on unmount
  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  return { balance, loading, refresh, pollUntilUpdated };
}
