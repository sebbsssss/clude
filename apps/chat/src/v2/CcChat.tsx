import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePrivy } from '@privy-io/react-auth';
import { useAuthContext } from '../hooks/AuthContext';
import { useBalance } from '../hooks/useBalance';
import { useChat } from '../hooks/use-chat';
import { useConversations } from '../hooks/useConversations';
import type { useMemory } from '../hooks/useMemory';
import { useIsMobile } from '../hooks/useIsMobile';
import { api } from '../lib/api';
import type { SettledMessage } from '../hooks/use-chat';
import type { AttachmentMeta } from '../lib/types';

// Heavy modal — pulls in @solana/web3.js + @solana/pay + framer-motion.
// Lazy-load so it doesn't bloat the main v2 bundle until the user opts in.
const TopUpModal = lazy(() =>
  import('../components/TopUpModal').then((m) => ({ default: m.TopUpModal })),
);
import { CcSidebar } from './CcSidebar';
import { CcTopbar } from './CcTopbar';
import { CcMessage, type V2Message } from './CcMessage';
import { CcComposer } from './CcComposer';
import { CcMemoryPanel } from './CcMemoryPanel';
import { CcMemoryPill } from './CcMemoryPill';
import { toV2Model } from './data';
import { MEMORY_COLORS, type V2Memory, type V2Model, type V2Theme, type V2Thread } from './types';

function threadGroupFor(updatedAt: string): V2Thread['group'] {
  const t = new Date(updatedAt).getTime();
  const now = Date.now();
  const age = now - t;
  const day = 24 * 60 * 60 * 1000;
  if (age < day) return 'today';
  if (age < 2 * day) return 'yesterday';
  if (age < 7 * day) return 'this_week';
  return 'older';
}

function metaFor(updatedAt: string): string {
  const t = new Date(updatedAt).getTime();
  const diffMin = Math.round((Date.now() - t) / 60000);
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffH = Math.round(diffMin / 60);
  if (diffH < 24) return `${diffH}h`;
  const diffD = Math.round(diffH / 24);
  return `${diffD}d`;
}

function fmtTime(iso: string): string {
  const t = new Date(iso).getTime();
  const diffMin = Math.round((Date.now() - t) / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.round(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  return new Date(iso).toLocaleDateString();
}

function toV2Memory(m: { id: number; memory_type: string; summary: string; importance?: number; created_at: string }): V2Memory {
  const type = (['episodic', 'semantic', 'procedural', 'self_model', 'introspective'].includes(m.memory_type)
    ? m.memory_type
    : 'semantic') as V2Memory['type'];
  return {
    id: m.id,
    type,
    content: m.summary,
    importance: m.importance ?? 0.5,
    decay: 1,
    timestamp: fmtTime(m.created_at),
    accessed: 0,
  };
}

function toV2Message(m: SettledMessage, recalledById: Map<number, V2Memory>): V2Message {
  const recalled = (m.memoryIds || [])
    .map((id) => recalledById.get(id))
    .filter((x): x is V2Memory => !!x);
  const cludeTokens = m.tokens ? m.tokens.prompt + m.tokens.completion : 0;
  return {
    id: m.id,
    role: m.role,
    time: fmtTime(new Date().toISOString()),
    content: m.content,
    model: m.model,
    tokens:
      m.frontier_tokens && m.frontier_tokens > cludeTokens
        ? {
            clude: cludeTokens,
            frontier: m.frontier_tokens,
            model: m.frontier_model || 'claude-opus-4.5',
          }
        : undefined,
    recalled,
    attachments: m.attachments,
  };
}

export function CcChat({
  theme,
  setTheme,
  memHook,
}: {
  theme: V2Theme;
  setTheme: (t: V2Theme) => void;
  memHook: ReturnType<typeof useMemory>;
}) {
  const auth = useAuthContext();
  // Pull the linked email straight from Privy — chat's AuthContext doesn't
  // surface it today and we want it for the sidebar profile row.
  const { user: privyUser } = usePrivy();
  const email = privyUser?.email?.address ?? null;
  const {
    settled,
    streamingMsg,
    isStreaming,
    sendMessage,
    loadMessages,
  } = useChat();
  const {
    conversations,
    activeId,
    createConversation,
    selectConversation,
    deleteConversation,
  } = useConversations();
  const isMobile = useIsMobile();
  const { balance, pollUntilUpdated } = useBalance();
  const balanceUsdc = balance?.balance_usdc ?? null;
  const [topUpOpen, setTopUpOpen] = useState(false);
  // The minimum USDC we treat as "enough to use a Pro model" — matches the
  // smallest practical message cost. Anything lower triggers a top-up prompt.
  const PRO_MIN_BALANCE = 0.05;

  // Real model catalog — fetched once on mount from /api/chat/models so the
  // picker only ever surfaces IDs the server accepts. Pulled via api.getModels()
  // which already caches results.
  const [models, setModels] = useState<V2Model[]>([]);
  const [model, setModel] = useState<string>('');
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [showCitations, setShowCitations] = useState(false);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [pendingConvId, setPendingConvId] = useState<string | null>(null);
  const [savedAllTime, setSavedAllTime] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .getModels()
      .then((list) => {
        if (cancelled) return;
        const mapped = list.map(toV2Model);
        setModels(mapped);
        // Pick the server's default, or first free model, or first entry.
        const preferred =
          mapped.find((m) => m.default) || mapped.find((m) => m.free) || mapped[0];
        if (preferred) setModel(preferred.id);
      })
      .catch(() => {
        // Stay empty; picker renders nothing until server responds.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const walletReady = !!walletAddress;

  // Selecting a Pro model with insufficient balance auto-opens the top-up.
  // We don't reject the selection — the user gets to fund first, then the
  // model stays selected and they can send. Suppress the auto-open while
  // the embedded wallet is still provisioning so the user doesn't bounce
  // into a modal that immediately errors with "No Solana wallet connected."
  const handleModelChange = useCallback(
    (id: string) => {
      const next = models.find((m) => m.id === id);
      setModel(id);
      if (
        next &&
        !next.free &&
        balanceUsdc !== null &&
        balanceUsdc < PRO_MIN_BALANCE &&
        walletReady
      ) {
        setTopUpOpen(true);
      }
    },
    [models, balanceUsdc, walletReady],
  );

  // Load messages for the active conversation, unless whoever activated it has
  // put its id in switchedRef and takes care of the messages itself.
  const switchedRef = useRef<string | null>(null);
  // Counts what was put in the thread, so that a load which comes back late
  // cannot overwrite the conversation that was opened after it.
  const threadRef = useRef(0);
  const openConversation = useCallback((id: string) => {
    switchedRef.current = id;
    const turn = ++threadRef.current;
    selectConversation(id)
      .then((messages) => {
        if (threadRef.current === turn) loadMessages(messages);
      })
      .catch(() => {});
  }, [selectConversation, loadMessages]);
  const clearThread = useCallback(() => {
    threadRef.current++;
    loadMessages([]);
  }, [loadMessages]);
  useEffect(() => {
    if (!activeId || switchedRef.current === activeId) return;
    openConversation(activeId);
  }, [activeId, openConversation]);

  // Pull the active Solana wallet for profile display. Best-effort; silent on fail.
  useEffect(() => {
    if (auth.walletAddress) setWalletAddress(auth.walletAddress);
  }, [auth.walletAddress]);

  // Pre-allocate a conversation id for uploads before the conversation exists.
  useEffect(() => {
    if (!activeId && !pendingConvId) setPendingConvId(crypto.randomUUID());
    if (activeId && pendingConvId) setPendingConvId(null);
  }, [activeId, pendingConvId]);

  // Fetch all-time tokens saved — refreshed every 30s.
  useEffect(() => {
    let alive = true;
    const load = () => api.getTokensSaved().then(r => { if (alive && r) setSavedAllTime(r.totalSaved); }).catch(() => {});
    load();
    const t = setInterval(load, 30000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const composerConvId = activeId ?? pendingConvId ?? '';

  const visionModel = useMemo(
    () => !!models.find((m) => m.id === model)?.supportsVision,
    [models, model],
  );

  // Build the sidebar thread list from real conversations.
  const threads = useMemo<V2Thread[]>(() => {
    return conversations.map((c) => ({
      id: c.id,
      title: c.title || 'New conversation',
      group: threadGroupFor(c.updated_at),
      meta: metaFor(c.updated_at),
      active: c.id === activeId,
    }));
  }, [conversations, activeId]);

  // Map recent memories to the V2 shape so CcMessage/CcMemoryPanel can consume them.
  const recent = memHook.recent || [];
  const recentV2: V2Memory[] = useMemo(() => recent.map(toV2Memory), [recent]);
  const recentById = useMemo(() => {
    const map = new Map<number, V2Memory>();
    for (const m of recent) map.set(m.id, toV2Memory(m));
    return map;
  }, [recent]);

  // Messages: most recent assistant's memory_ids are "recalled this reply"; the rest are background.
  const v2Messages: V2Message[] = useMemo(
    () => settled.map((m) => toV2Message(m, recentById)),
    [settled, recentById],
  );

  const lastAssistantRecalledIds = useMemo(() => {
    for (let i = settled.length - 1; i >= 0; i--) {
      if (settled[i].role === 'assistant' && settled[i].memoryIds?.length) {
        return new Set(settled[i].memoryIds);
      }
    }
    return new Set<number>();
  }, [settled]);

  const recalledMemories = useMemo<V2Memory[]>(() => {
    // Only memories the assistant actually pulled into the most recent reply
    // count as "recalled". Pre-first-reply this is empty by design — the pill
    // surfaces the stored total instead so the user sees memory presence
    // without us pretending something was recalled.
    const hits = recent.filter((m) => lastAssistantRecalledIds.has(m.id));
    return hits.map(toV2Memory);
  }, [recent, lastAssistantRecalledIds]);

  const backgroundMemories = useMemo<V2Memory[]>(() => {
    const recalledSet = new Set(recalledMemories.map((m) => m.id));
    return recentV2.filter((m) => !recalledSet.has(m.id));
  }, [recentV2, recalledMemories]);

  const savedTokToday = useMemo(() => {
    // Sum per-message savings across the visible thread as a proxy for "today".
    let total = 0;
    for (const m of settled) {
      if (m.role === 'assistant' && m.tokens && m.frontier_tokens) {
        const used = m.tokens.prompt + m.tokens.completion;
        total += Math.max(0, m.frontier_tokens - used);
      }
    }
    return total;
  }, [settled]);

  // A new conversation starts with an empty thread and has nothing to load.
  // Loading it anyway would replace the first question while it is answered.
  const startConversation = useCallback(async (id: string) => {
    switchedRef.current = id;
    const createdId = await createConversation(model, id);
    clearThread();
    return createdId;
  }, [createConversation, clearThread, model]);

  const handleSend = useCallback(
    async (text: string, attachments: AttachmentMeta[]) => {
      if (isStreaming || !model) return;
      // Block Pro-model sends with insufficient balance — open top-up instead.
      // Same wallet-readiness guard as the model picker: if the embedded wallet
      // hasn't provisioned yet, opening the modal would just error.
      const current = models.find((m) => m.id === model);
      if (
        current &&
        !current.free &&
        balanceUsdc !== null &&
        balanceUsdc < PRO_MIN_BALANCE &&
        walletReady
      ) {
        setTopUpOpen(true);
        return;
      }
      if (!activeId) {
        const idToUse = pendingConvId ?? crypto.randomUUID();
        const promise = startConversation(idToUse);
        await sendMessage(text, promise, model, attachments);
      } else {
        await sendMessage(text, activeId, model, attachments);
      }
    },
    [activeId, pendingConvId, startConversation, sendMessage, model, models, balanceUsdc, walletReady, isStreaming],
  );

  const handleNewChat = useCallback(async () => {
    if (!model) return;
    await startConversation(crypto.randomUUID());
  }, [startConversation, model]);

  const handleDeleteConversation = useCallback(async (id: string) => {
    const shown = switchedRef.current;
    try {
      await deleteConversation(id);
      // Leave the thread alone if another one was opened while this was deleted.
      if (id === activeId && switchedRef.current === shown) {
        switchedRef.current = null;
        clearThread();
        // No automatic new-chat — user can pick another thread or click + New
      }
    } catch (err) {
      console.error('Failed to delete conversation', err);
    }
  }, [deleteConversation, clearThread, activeId]);

  const layout = isMobile ? 'sidebar-none' : 'sidebar-left';
  const showSidebar = !isMobile;

  const topbarTitle =
    conversations.find((c) => c.id === activeId)?.title || 'New conversation';
  const msgCount = settled.length + (streamingMsg ? 1 : 0);

  return (
    <div
      className={`cc-app cc-layout-${layout} ${isMobile ? 'cc-mobile' : ''}`}
      data-theme={theme}
      data-memory-panel={memoryOpen ? 'true' : 'false'}
      style={{
        gridTemplateColumns: isMobile ? '1fr' : '240px 1fr',
      }}
    >
      {showSidebar && (
        <CcSidebar
          user={{
            name: email ? email.split('@')[0] : 'Guest',
            email: email || undefined,
          }}
          walletAddress={walletAddress}
          threads={threads}
          onNewChat={handleNewChat}
          onSelect={openConversation}
          onLogout={() => auth.logout()}
          onDelete={handleDeleteConversation}
        />
      )}

      <div className="cc-main">
        <CcTopbar
          title={topbarTitle}
          subtitle={`◉ Active · ${msgCount} message${msgCount === 1 ? '' : 's'}`}
          savedToday={savedTokToday}
          savedAllTime={savedAllTime}
          balance={balanceUsdc}
          onTopUp={() => setTopUpOpen(true)}
          walletReady={walletReady}
          models={models}
          model={model}
          onModelChange={handleModelChange}
          onToggleMemory={() => setMemoryOpen((v) => !v)}
          memoryOpen={memoryOpen}
          theme={theme}
          onToggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        />
        <div className="cc-scroll">
          <div className="cc-scroll__inner">
            <CcMemoryPill
              recalledCount={recalledMemories.length}
              storedCount={memHook.stats?.total ?? 0}
              onOpen={() => setMemoryOpen(true)}
            />
            {v2Messages.map((m) => (
              <CcMessage key={m.id} msg={m} showCitations={showCitations} />
            ))}
            {streamingMsg && (
              <CcMessage
                msg={{
                  id: streamingMsg.id,
                  role: 'assistant',
                  time: 'now',
                  content: streamingMsg.content || '…',
                  model,
                }}
                showCitations={false}
              />
            )}
          </div>
        </div>
        <CcComposer
          onSend={handleSend}
          disabled={isStreaming}
          vision={visionModel}
          conversationId={composerConvId}
        />
      </div>

      {memoryOpen && (
        <>
          <div className="cc-memscrim" onClick={() => setMemoryOpen(false)} />
          <CcMemoryPanel
            recalled={recalledMemories}
            other={backgroundMemories}
            totals={{
              stored: memHook.stats?.total ?? recentV2.length,
              savedTokToday,
            }}
            onClose={() => setMemoryOpen(false)}
            showCitations={showCitations}
            onToggleCitations={setShowCitations}
          />
        </>
      )}

      {/*
        Always-mounted so framer-motion's enter/exit animations can play and
        the modal's Privy/Solana hooks have time to initialize before first
        open. Visibility is driven by `open` instead of conditional render —
        same pattern as v1's ChatHeader.
      */}
      <Suspense fallback={null}>
        <TopUpModal
          open={topUpOpen}
          onClose={() => setTopUpOpen(false)}
          currentBalance={balanceUsdc}
          onSuccess={(prev) => pollUntilUpdated(prev)}
        />
      </Suspense>
    </div>
  );
}

// Cosmetic references keep the tree-shaker quiet about presently-unused helpers.
void MEMORY_COLORS;
void api;
