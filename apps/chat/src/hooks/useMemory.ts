import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuthContext } from './AuthContext';
import { api } from '../lib/api';
import type { MemoryStats, MemorySummary } from '../lib/types';

export function useMemory() {
  const { authenticated } = useAuthContext();
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [recent, setRecent] = useState<MemorySummary[]>([]);
  const [loading, setLoading] = useState(false);

  // Only the newest load may fill the state. One that started before memories
  // were added can come back last and would hide them again.
  const loadRef = useRef(0);
  const refresh = useCallback(async () => {
    const load = ++loadRef.current;
    setLoading(true);
    const [s, r] = await Promise.all([
      api.getMemoryStats().catch(() => null),
      api.getRecentMemories().catch(() => []),
    ]);
    if (loadRef.current !== load) return;
    setStats(s);
    setRecent(r);
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!authenticated) {
      setStats(null);
      setRecent([]);
      return;
    }
    refresh();
  }, [authenticated, refresh]);

  const importPack = useCallback(async (pack: any): Promise<number> => {
    const result = await api.importMemoryPack(pack);
    await refresh();
    return result.imported;
  }, [refresh]);

  return { stats, recent, loading, refresh, importPack };
}
