import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { Camera, Loader2, Menu, RefreshCw, X } from 'lucide-react';
import type {
  ApiCredentials,
  AuthStep,
  CalendarMode,
  ChannelAnalyticsBundle,
  ChannelSnapshot,
  ChannelSummary,
  DailyDeltaRecord,
  LanguageCode,
  NetworkConfig,
  ParsedStatsGraph,
  PostMediaPreview,
  PostRecord,
  PublicForwardRecord,
  RawChannelMessage,
  SessionPersistenceMode,
  StoredChannelMembersState,
  StoredVaultAccount,
  TelegramUserSummary,
  TimezoneMode,
} from './types/analytics';
import { getTranslations } from './i18n/translations';
import {
  ATTRIBUTION_BATCH_SIZE,
  buildSnapshotFromPosts,
  computeEvergreenRatio,
  computeSnapshotDeltas,
  detectDefaultLanguageFromTimezone,
  evaluateMemberSnapshotChange,
  extractDailyActivityFromGraph,
  formatDateKey,
  groupAlbumPosts,
} from './utils/analyticsMath';
import {
  clearSavedSession,
  getSavedSessionMeta,
  loadApiCredentials,
  loadChannelMembersState,
  loadChannelSnapshotHistory,
  loadEncryptedSessionBundle,
  loadNetworkConfig,
  POST_STATS_NORMALIZED_VERSION,
  saveApiCredentials,
  saveChannelMembersState,
  saveChannelMetaHistory,
  saveChannelPostStat,
  saveChannelSnapshotHistory,
  saveEncryptedSessionBundle,
  saveNetworkConfig,
  type StoredPostDetailedStats,
  VaultError,
  wipeAllVaultData,
} from './utils/cryptoVault';
import { telegramBridge } from './services/telegramBridge';
import { AuthScreen } from './components/auth/AuthScreen';
import { Sidebar } from './components/layout/Sidebar';
import { ChannelAvatar } from './components/common/ChannelAvatar';

const OverviewTab = lazy(() =>
  import('./components/dashboard/OverviewTab').then((m) => ({ default: m.OverviewTab })),
);

const NetworkModal = lazy(() =>
  import('./components/auth/NetworkModal').then((m) => ({ default: m.NetworkModal })),
);
const ShareDetectiveTab = lazy(() =>
  import('./components/dashboard/ShareDetectiveTab').then((m) => ({ default: m.ShareDetectiveTab })),
);
const AudienceTab = lazy(() =>
  import('./components/dashboard/AudienceTab').then((m) => ({ default: m.AudienceTab })),
);
const PostDetailDrawer = lazy(() =>
  import('./components/inspector/PostDetailDrawer').then((m) => ({ default: m.PostDetailDrawer })),
);
const SnapshotModal = lazy(() =>
  import('./components/dashboard/SnapshotModal').then((m) => ({ default: m.SnapshotModal })),
);

const DEFAULT_NETWORK: NetworkConfig = {
  mode: 'direct',
  socks5: {
    bridgeUrl: 'ws://127.0.0.1:8787',
    host: '127.0.0.1',
    port: 1080,
    username: '',
    password: '',
    bridgeToken: '',
  },
  cfRelayUrl: '',
  cfRelayToken: '',
};

const ENV_API_ID = Number(import.meta.env?.VITE_TELEGRAM_API_ID) || 0;
const ENV_API_HASH = String(import.meta.env?.VITE_TELEGRAM_API_HASH || '').trim();

const DEFAULT_API_CREDS: ApiCredentials =
  ENV_API_ID > 0 && ENV_API_HASH.length >= 16
    ? { apiId: ENV_API_ID, apiHash: ENV_API_HASH }
    : { apiId: 0, apiHash: '' };

type DashboardTab = 'overview' | 'detective' | 'audience';

const MAX_MEDIA_PREVIEW_CACHE = 80;
const SMART_INITIAL_HISTORY_LIMIT = 1500;
const OLDER_HISTORY_PAGE_LIMIT = 1000;
const EMPTY_FORWARDS: PublicForwardRecord[] = [];

function putMediaPreviewLru(
  prev: Record<string, PostMediaPreview>,
  key: string,
  value: PostMediaPreview,
): Record<string, PostMediaPreview> {
  const next: Record<string, PostMediaPreview> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (k !== key) {
      next[k] = v;
    }
  }
  next[key] = value;
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - MAX_MEDIA_PREVIEW_CACHE; i += 1) {
    delete next[keys[i]];
  }
  return next;
}

function mergeDailyDeltas(
  existing: DailyDeltaRecord[],
  incoming: DailyDeltaRecord[],
): DailyDeltaRecord[] {
  if (incoming.length === 0) return existing.slice(-2000);
  const byKey = new Map<string, DailyDeltaRecord>();
  for (const item of existing) {
    const k = `${item.dateKey}:${item.postKey}`;
    const prev = byKey.get(k);
    if (prev) {
      byKey.set(k, {
        ...prev,
        deltaShares: prev.deltaShares + item.deltaShares,
        deltaViews: prev.deltaViews + item.deltaViews,
      });
    } else {
      byKey.set(k, { ...item });
    }
  }
  for (const item of incoming) {
    const k = `${item.dateKey}:${item.postKey}`;
    const prev = byKey.get(k);
    if (prev) {
      byKey.set(k, {
        ...prev,
        deltaShares: prev.deltaShares + item.deltaShares,
        deltaViews: prev.deltaViews + item.deltaViews,
      });
    } else {
      byKey.set(k, { ...item });
    }
  }
  return Array.from(byKey.values()).slice(-2000);
}

function isValidApiCreds(creds?: ApiCredentials | null): creds is ApiCredentials {
  return Boolean(
    creds &&
      creds.apiId > 0 &&
      creds.apiId !== 2496 &&
      creds.apiHash &&
      creds.apiHash.trim().length >= 16,
  );
}

function pickDefaultDateKey(graph?: ParsedStatsGraph): string | null {
  if (!graph || graph.timestamps.length === 0) return null;
  const shareSeries =
    graph.series.find((s) => /share|forward/i.test(s.label) || s.key === 'y1') ?? graph.series[1];
  if (!shareSeries) {
    return formatDateKey(graph.timestamps[graph.timestamps.length - 1]);
  }
  let bestIdx = graph.timestamps.length - 1;
  let bestVal = -1;
  for (let i = 0; i < graph.timestamps.length; i += 1) {
    const val = shareSeries.values[i] ?? 0;
    if (val >= bestVal) {
      bestVal = val;
      bestIdx = i;
    }
  }
  return formatDateKey(graph.timestamps[bestIdx]);
}

export function App() {
  const [lang, setLang] = useState<LanguageCode>(() => {
    try {
      const saved = localStorage.getItem('telescope_lang_v1');
      if (saved === 'en' || saved === 'fa') return saved;
    } catch {
      // ignore
    }
    return detectDefaultLanguageFromTimezone();
  });
  const [timezoneMode, setTimezoneMode] = useState<TimezoneMode>(() => {
    try {
      const saved = localStorage.getItem('telescope_tz_v1');
      if (saved === 'local' || saved === 'utc') return saved;
    } catch {
      // ignore
    }
    return 'local';
  });
  const [calendarMode, setCalendarMode] = useState<CalendarMode>(() => {
    try {
      const savedCal = localStorage.getItem('telescope_cal_v1');
      if (savedCal === 'jalali' || savedCal === 'gregorian') return savedCal;
      const savedLang = localStorage.getItem('telescope_lang_v1');
      if (savedLang === 'en') return 'gregorian';
      if (savedLang === 'fa') return 'jalali';
    } catch {
      // ignore
    }
    return detectDefaultLanguageFromTimezone() === 'fa' ? 'jalali' : 'gregorian';
  });
  const t = getTranslations(lang);

  // Network & API config
  const [network, setNetwork] = useState<NetworkConfig>(DEFAULT_NETWORK);
  const [networkModalOpen, setNetworkModalOpen] = useState(false);
  const [apiCreds, setApiCreds] = useState<ApiCredentials>(DEFAULT_API_CREDS);
  const [forceShowApiBox, setForceShowApiBox] = useState(false);

  // Persistence consent (Default OFF = Ephemeral MemoryStorage!)
  const [persistenceMode, setPersistenceMode] = useState<SessionPersistenceMode>('ephemeral');
  const [vaultPin, setVaultPin] = useState('');
  const [savedSessionMeta, setSavedSessionMeta] = useState<{ exists: boolean; hasPin: boolean }>({
    exists: false,
    hasPin: false,
  });

  // Live refs prevent stale closures during async MTProto QR/2FA authorization callbacks
  const persistenceRef = useRef<{ mode: SessionPersistenceMode; pin: string }>({
    mode: persistenceMode,
    pin: vaultPin,
  });
  const apiCredsRef = useRef<ApiCredentials>(apiCreds);
  const networkRef = useRef<NetworkConfig>(network);
  const rawMessagesByChannelRef = useRef<Record<number, RawChannelMessage[]>>({});

  const channelSyncReqIdRef = useRef(0);
  const apiCredsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qrSessionRef = useRef<{
    id: number;
    resolveReady: (() => void) | null;
    rejectReady: ((err: unknown) => void) | null;
  }>({ id: 0, resolveReady: null, rejectReady: null });

  useEffect(() => {
    persistenceRef.current = { mode: persistenceMode, pin: vaultPin };
  }, [persistenceMode, vaultPin]);

  useEffect(() => {
    apiCredsRef.current = apiCreds;
  }, [apiCreds]);

  useEffect(() => {
    networkRef.current = network;
  }, [network]);

  useEffect(() => {
    return () => {
      if (apiCredsSaveTimerRef.current) {
        clearTimeout(apiCredsSaveTimerRef.current);
        apiCredsSaveTimerRef.current = null;
      }
    };
  }, []);

  // Auth flow state
  const [authStep, setAuthStep] = useState<AuthStep>('idle');
  const [authError, setAuthError] = useState<string | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrExpiresAt, setQrExpiresAt] = useState<number | null>(null);
  const [phoneState, setPhoneState] = useState<{ phone: string; phoneCodeHash: string }>({
    phone: '',
    phoneCodeHash: '',
  });

  // App workspace state
  const [isSampleMode, setIsSampleMode] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<TelegramUserSummary | null>(null);
  const currentUserRef = useRef<TelegramUserSummary | null>(null);
  currentUserRef.current = currentUser;
  const [accounts, setAccounts] = useState<StoredVaultAccount[]>([]);
  const accountsRef = useRef<StoredVaultAccount[]>([]);
  accountsRef.current = accounts;
  const [addingAccount, setAddingAccount] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [channels, setChannels] = useState<ChannelSummary[]>([]);
  const [bundlesByChannel, setBundlesByChannel] = useState<Record<number, ChannelAnalyticsBundle>>({});
  const bundlesByChannelRef = useRef(bundlesByChannel);
  bundlesByChannelRef.current = bundlesByChannel;
  const [activeChannelId, setActiveChannelId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [selectedDateKey, setSelectedDateKey] = useState<string | null>(null);
  const [selectedPostKey, setSelectedPostKey] = useState<string | null>(null);
  const [snapshotModalOpen, setSnapshotModalOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [syncingChannel, setSyncingChannel] = useState(false);
  const [scanProgressCount, setScanProgressCount] = useState(0);
  const [scanningAttribution, setScanningAttribution] = useState(false);
  const [attributionProgress, setAttributionProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [loadingPostDetails, setLoadingPostDetails] = useState(false);
  const [postDetailsError, setPostDetailsError] = useState<string | null>(null);
  const [mediaPreviewsByPost, setMediaPreviewsByPost] = useState<Record<string, PostMediaPreview>>({});
  const mediaPreviewsRef = useRef<Record<string, PostMediaPreview>>({});
  mediaPreviewsRef.current = mediaPreviewsByPost;
  const [loadingMediaPreview, setLoadingMediaPreview] = useState(false);
  const [loadingOlderPosts, setLoadingOlderPosts] = useState(false);
  const [membersStateByChannel, setMembersStateByChannel] = useState<
    Record<number, StoredChannelMembersState>
  >({});
  const [capturingMembers, setCapturingMembers] = useState(false);
  const [memberSnapshotError, setMemberSnapshotError] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [floodWaitSec, setFloodWaitSec] = useState<number | null>(null);
  const [, startTransition] = useTransition();

  // Sync HTML dir/lang attributes
  useEffect(() => {
    document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
    document.documentElement.lang = lang;
    try {
      localStorage.setItem('telescope_lang_v1', lang);
    } catch {
      // ignore
    }
  }, [lang]);

  useEffect(() => {
    try {
      localStorage.setItem('telescope_tz_v1', timezoneMode);
    } catch {
      // ignore
    }
  }, [timezoneMode]);

  useEffect(() => {
    try {
      localStorage.setItem('telescope_cal_v1', calendarMode);
    } catch {
      // ignore
    }
  }, [calendarMode]);

  // Escape key closes modals/drawers cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedPostKey(null);
        setSnapshotModalOpen(false);
        setNetworkModalOpen(false);
        setMobileSidebarOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Load saved non-sensitive settings & check if encrypted session exists
  useEffect(() => {
    loadNetworkConfig().then((cfg) => {
      if (cfg) {
        setNetwork(cfg);
        networkRef.current = cfg;
      }
    });
    loadApiCredentials().then((creds) => {
      if (creds && isValidApiCreds(creds)) {
        setApiCreds(creds);
        apiCredsRef.current = creds;
      }
    });
    getSavedSessionMeta().then((meta) => {
      setSavedSessionMeta({ exists: meta.exists, hasPin: meta.hasPin });
    });
  }, []);

  const enterSampleMode = useCallback(async () => {
    const { getSampleDataset } = await import('./data/sampleChannelData');
    const sample = getSampleDataset();
    const firstChannelId = sample.channels[0].id;
    const firstBundle = sample.bundles[firstChannelId];
    setIsSampleMode(true);
    setChannels(sample.channels);
    setBundlesByChannel(sample.bundles);
    setActiveChannelId(firstChannelId);
    setSelectedDateKey(pickDefaultDateKey(firstBundle?.overview.interactionsGraph));
    setActiveTab('overview');
    setAuthStep('authorized');
    setAuthError(null);
  }, []);

  // Support ?autostart=1 for automated UI testing
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1') {
      enterSampleMode();
    }
  }, [enterSampleMode]);

  const upsertAccountInMemory = useCallback(
    (
      user: TelegramUserSummary,
      sessionString: string,
      creds: ApiCredentials,
      net: NetworkConfig,
    ): StoredVaultAccount[] => {
      const nextEntry: StoredVaultAccount = {
        id: user.id,
        user,
        sessionString,
        apiCreds: creds,
        network: net,
        addedAt: Date.now(),
      };
      const existing = accountsRef.current;
      const idx = existing.findIndex((a) => a.id === user.id);
      const nextList =
        idx >= 0
          ? existing.map((a, i) => (i === idx ? nextEntry : a))
          : [...existing, nextEntry];
      accountsRef.current = nextList;
      setAccounts(nextList);
      return nextList;
    },
    [],
  );

  const persistSessionIfConsented = useCallback(
    async (userOverride?: TelegramUserSummary) => {
      const current = persistenceRef.current;
      try {
        const { sessionString } = await telegramBridge.exportSession();
        const activeUser = userOverride ?? currentUserRef.current;
        const nextAccounts = activeUser
          ? upsertAccountInMemory(activeUser, sessionString, apiCredsRef.current, networkRef.current)
          : accountsRef.current;

        if (current.mode !== 'vault') return;

        const meta = await saveEncryptedSessionBundle(
          {
            sessionString,
            apiCreds: apiCredsRef.current,
            network: networkRef.current,
            accounts: nextAccounts,
            activeAccountId: activeUser?.id,
          },
          current.pin,
        );
        setSavedSessionMeta({ exists: true, hasPin: meta.hasPin });
      } catch (err) {
        if (current.mode !== 'vault') return;
        if (err instanceof VaultError) {
          if (err.code === 'PIN_TOO_SHORT') {
            setLiveError(t.errPinTooShort);
            return;
          }
          if (err.code === 'PIN_TOO_WEAK') {
            setLiveError(t.errPinTooWeak);
            return;
          }
        }
        setLiveError(err instanceof Error ? err.message : t.errVaultSaveFailed);
      } finally {
        persistenceRef.current = { ...persistenceRef.current, pin: '' };
        setVaultPin('');
      }
    },
    [upsertAccountInMemory, t.errPinTooShort, t.errPinTooWeak, t.errVaultSaveFailed],
  );

  const membersSyncInFlightRef = useRef<Set<number>>(new Set());

  const syncChannelMemberSnapshot = useCallback(async (channelId: number) => {
    if (membersSyncInFlightRef.current.has(channelId)) return;
    membersSyncInFlightRef.current.add(channelId);
    setCapturingMembers(true);
    setMemberSnapshotError(null);
    try {
      const existing = await loadChannelMembersState(channelId);
      const prevSnap = existing?.latestSnapshot ?? null;
      const previousIds = prevSnap?.members.map((m) => m.id);
      const { snapshot, confirmedPresentIds } = await telegramBridge.fetchChannelMembers(
        channelId,
        previousIds,
      );
      const diff = evaluateMemberSnapshotChange(
        prevSnap,
        snapshot,
        existing?.leftMembers ?? [],
        confirmedPresentIds,
      );

      let nextState: StoredChannelMembersState;
      if (!prevSnap || diff.hasChanges) {
        nextState = {
          latestSnapshot: snapshot,
          previousSnapshot: prevSnap,
          leftMembers: diff.leftMembers,
          lastCheckedAt: snapshot.capturedAt,
          lastDeltaSummary: prevSnap
            ? {
                leftCount: diff.newlyLeft.length,
                joinedCount: diff.newlyJoined.length,
                checkedAt: snapshot.capturedAt,
              }
            : undefined,
        };
      } else {
        // No changes since previous snapshot: keep existing snapshot without creating a duplicate
        nextState = {
          latestSnapshot: prevSnap,
          previousSnapshot: existing?.previousSnapshot ?? null,
          leftMembers: diff.leftMembers,
          lastCheckedAt: snapshot.capturedAt,
          lastDeltaSummary: undefined,
        };
      }

      await saveChannelMembersState(channelId, nextState);
      setMembersStateByChannel((prev) => ({
        ...prev,
        [channelId]: nextState,
      }));
    } catch (err) {
      setMemberSnapshotError(err instanceof Error ? err.message : t.errLoadChannel);
    } finally {
      membersSyncInFlightRef.current.delete(channelId);
      setCapturingMembers(false);
    }
  }, [t.errLoadChannel]);

  const loadLiveChannelBundle = useCallback(
    async (channelId: number, maxMessages = SMART_INITIAL_HISTORY_LIMIT) => {
      const reqId = ++channelSyncReqIdRef.current;
    setSyncingChannel(true);
    setScanProgressCount(0);
    setLiveError(null);
    try {
      await telegramBridge.abortChannelSync().catch(() => {});
      if (channelSyncReqIdRef.current !== reqId) return;

      const res = await telegramBridge.fetchChannelAnalytics(channelId, maxMessages);
      if (channelSyncReqIdRef.current !== reqId) return;

      const recentSet = new Set(res.overview.recentPostIds);
      const grouped = groupAlbumPosts(res.rawMessages, recentSet);
      const groupedByKey = new Map(grouped.map((p) => [p.key, p]));

      const history = await loadChannelSnapshotHistory(channelId);
      if (channelSyncReqIdRef.current !== reqId) return;

      const prevSnapshot = history?.latestSnapshot ?? null;
      const rawCachedPostStats = history?.postStatsByPost ?? {};
      const cachedPostStats: Record<string, StoredPostDetailedStats> = {};
      for (const [key, detailed] of Object.entries(rawCachedPostStats)) {
        const post = groupedByKey.get(key);
        const alreadyNormalized =
          detailed.normalizedVersion === POST_STATS_NORMALIZED_VERSION &&
          Array.isArray(detailed.dailyBreakdown) &&
          detailed.dailyBreakdown.length > 0;
        if (post && detailed.viewsGraph && !alreadyNormalized) {
          cachedPostStats[key] = {
            ...detailed,
            dailyBreakdown: extractDailyActivityFromGraph(detailed.viewsGraph, post.date),
            normalizedVersion: POST_STATS_NORMALIZED_VERSION,
          };
        } else {
          cachedPostStats[key] = detailed;
        }
      }
      const postsWithDeltas = computeSnapshotDeltas(grouped, prevSnapshot).map((p) => {
        const cached = cachedPostStats[p.key];
        if (!cached) return p;
        const pub = Math.min(p.forwards, cached.publicSharesTotal ?? cached.publicForwards.length);
        return {
          ...p,
          publicSharesCount: pub,
          privateSharesCount: Math.max(0, p.forwards - pub),
          evergreenShareRatio: computeEvergreenRatio(p.date, cached.dailyBreakdown),
        };
      });

      const todayKey = formatDateKey(Date.now());
      const incomingDeltas: DailyDeltaRecord[] = [];
      if (prevSnapshot) {
        for (const post of postsWithDeltas) {
          if (post.deltaShares > 0) {
            incomingDeltas.push({
              dateKey: todayKey,
              postKey: post.key,
              primaryId: post.primaryId,
              deltaShares: post.deltaShares,
              deltaViews: post.deltaViews,
            });
          }
        }
      }
      const newDailyDeltas = mergeDailyDeltas(history?.dailyDeltas ?? [], incomingDeltas);

      const nextSnapshot = buildSnapshotFromPosts(
        res.channel.id,
        res.channel.membersCount,
        postsWithDeltas,
      );
      await saveChannelSnapshotHistory(channelId, {
        latestSnapshot: nextSnapshot,
        dailyDeltas: newDailyDeltas,
        postStatsByPost: cachedPostStats,
      });
      if (channelSyncReqIdRef.current !== reqId) return;

      const publicForwardsByPost: ChannelAnalyticsBundle['publicForwardsByPost'] = {};
      for (const [k, v] of Object.entries(cachedPostStats)) {
        if (v.publicForwards.length > 0) {
          publicForwardsByPost[k] = v.publicForwards;
        }
      }

      rawMessagesByChannelRef.current[channelId] = res.rawMessages;
      const oldestRaw = res.rawMessages.reduce<RawChannelMessage | undefined>(
        (acc, m) => (!acc || m.id < acc.id ? m : acc),
        undefined,
      );

      const bundle: ChannelAnalyticsBundle = {
        channel: res.channel,
        overview: res.overview,
        posts: postsWithDeltas,
        dailyDeltas: newDailyDeltas,
        publicForwardsByPost,
        postStatsByPost: cachedPostStats,
        lastSnapshotAt: prevSnapshot?.capturedAt ?? nextSnapshot.capturedAt,
        hasMoreHistory: res.hasMoreHistory,
        oldestMessageId: oldestRaw?.id,
        oldestMessageDate: oldestRaw?.date,
        scanStatus: {
          scannedCount: res.rawMessages.length,
          attributedPostsCount: Object.keys(cachedPostStats).length,
          isComplete: Object.keys(cachedPostStats).length >= postsWithDeltas.length,
        },
      };

      setBundlesByChannel((prev) => ({ ...prev, [channelId]: bundle }));
      setSelectedDateKey(pickDefaultDateKey(res.overview.interactionsGraph));
      void syncChannelMemberSnapshot(channelId);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message.includes('CHANNEL_SYNC_ABORTED') || channelSyncReqIdRef.current !== reqId) {
        return;
      }
      setLiveError(err instanceof Error ? err.message : t.errLoadChannel);
    } finally {
      if (channelSyncReqIdRef.current === reqId) {
        setSyncingChannel(false);
      }
    }
  }, [t.errLoadChannel, syncChannelMemberSnapshot]);

  const handleAuthorized = useCallback(
    async (options?: { skipPersist?: boolean; user?: TelegramUserSummary }) => {
      setAddingAccount(false);
      setAuthStep('authorized');
      setAuthError(null);
      setLiveError(null);
      if (options?.user) {
        setCurrentUser(options.user);
        currentUserRef.current = options.user;
      }
      if (!options?.skipPersist) {
        await persistSessionIfConsented(options?.user);
      }
      try {
        const chList = await telegramBridge.getChannels();
        setChannels(chList);
        if (chList.length > 0) {
          setActiveChannelId(chList[0].id);
          await loadLiveChannelBundle(chList[0].id, SMART_INITIAL_HISTORY_LIMIT);
        } else {
          setActiveChannelId(null);
        }
      } catch (err) {
        setLiveError(err instanceof Error ? err.message : t.errLoadChannel);
      }
    },
    [persistSessionIfConsented, loadLiveChannelBundle, t.errLoadChannel],
  );

  // Wire worker event listeners
  useEffect(() => {
    telegramBridge.setListeners({
      onQrUpdated: (url, expiresAt) => {
        setQrUrl(url);
        setQrExpiresAt(expiresAt);
        setAuthStep('qr_ready');
        const resolveReady = qrSessionRef.current.resolveReady;
        qrSessionRef.current.resolveReady = null;
        qrSessionRef.current.rejectReady = null;
        resolveReady?.();
      },
      onQrScanned: () => {
        setAuthStep('qr_scanned');
      },
      onQrPasswordNeeded: () => {
        setAuthStep('password_needed');
        const resolveReady = qrSessionRef.current.resolveReady;
        qrSessionRef.current.resolveReady = null;
        qrSessionRef.current.rejectReady = null;
        resolveReady?.();
      },
      onAuthorized: (user) => {
        const resolveReady = qrSessionRef.current.resolveReady;
        qrSessionRef.current.resolveReady = null;
        qrSessionRef.current.rejectReady = null;
        resolveReady?.();
        handleAuthorized({ user });
      },
      onScanProgress: (_chId, count) => {
        setScanProgressCount(count);
      },
      onAttributionProgress: (_chId, completed, total) => {
        setAttributionProgress({ completed, total });
      },
      onAttributionFloodWait: (_chId, waitSec) => {
        setFloodWaitSec(waitSec);
      },
      onChannelAvatarsUpdated: (avatars) => {
        setChannels((prev) =>
          prev.map((ch) => (avatars[ch.id] ? { ...ch, avatarUrl: avatars[ch.id] } : ch)),
        );
        setBundlesByChannel((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [idStr, url] of Object.entries(avatars)) {
            const id = Number(idStr);
            const cur = next[id];
            if (cur && cur.channel.avatarUrl !== url) {
              changed = true;
              next[id] = {
                ...cur,
                channel: { ...cur.channel, avatarUrl: url },
              };
            }
          }
          return changed ? next : prev;
        });
      },
      onLiveForwardsUpdate: (channelId, msgId, forwards) => {
        setBundlesByChannel((prev) => {
          const current = prev[channelId];
          if (!current) return prev;
          const target = current.posts.find((p) => p.messageIds.includes(msgId));
          if (!target || forwards <= target.forwards) return prev;

          const todayKey = formatDateKey(Date.now());
          const diff = forwards - target.forwards;
          const updatedPosts = current.posts.map((p) => {
            if (p.key !== target.key) return p;
            return {
              ...p,
              forwards,
              privateSharesCount: Math.max(0, forwards - p.publicSharesCount),
              deltaShares: p.deltaShares + diff,
            };
          });
          const updatedDeltas = mergeDailyDeltas(current.dailyDeltas, [
            {
              dateKey: todayKey,
              postKey: target.key,
              primaryId: target.primaryId,
              deltaShares: diff,
              deltaViews: 0,
            },
          ]);

          return {
            ...prev,
            [channelId]: {
              ...current,
              posts: updatedPosts,
              dailyDeltas: updatedDeltas,
            },
          };
        });
      },
    });
  }, [handleAuthorized]);

  const validateApiCreds = useCallback(
    (credsToCheck: ApiCredentials = apiCredsRef.current): ApiCredentials | null => {
      const cleanId = Number(credsToCheck?.apiId) || 0;
      const cleanHash = String(credsToCheck?.apiHash || '').trim();
      const effective: ApiCredentials = { apiId: cleanId, apiHash: cleanHash };
      if (!isValidApiCreds(effective)) {
        setForceShowApiBox(true);
        setAuthError(t.apiCredsRequiredError);
        return null;
      }
      setForceShowApiBox(false);
      return effective;
    },
    [t.apiCredsRequiredError],
  );

  const handleStartQr = useCallback(async () => {
    const creds = validateApiCreds(apiCredsRef.current);
    if (!creds) return;
    const sessionId = ++qrSessionRef.current.id;
    qrSessionRef.current.resolveReady?.();
    qrSessionRef.current.resolveReady = null;
    qrSessionRef.current.rejectReady = null;
    setAuthError(null);
    setAuthStep('connecting');
    try {
      await telegramBridge.init(creds, networkRef.current);
      if (qrSessionRef.current.id !== sessionId) return;

      await new Promise<void>((resolve, reject) => {
        qrSessionRef.current.resolveReady = resolve;
        qrSessionRef.current.rejectReady = reject;

        telegramBridge.startQr().then(
          () => {
            if (qrSessionRef.current.id !== sessionId) return;
            const resolveReady = qrSessionRef.current.resolveReady;
            qrSessionRef.current.resolveReady = null;
            qrSessionRef.current.rejectReady = null;
            resolveReady?.();
          },
          (err) => {
            if (qrSessionRef.current.id !== sessionId) return;
            const rejectReady = qrSessionRef.current.rejectReady;
            qrSessionRef.current.resolveReady = null;
            qrSessionRef.current.rejectReady = null;
            if (rejectReady) {
              rejectReady(err);
              return;
            }
            const rawMsg = err instanceof Error ? err.message : t.errQrLoginFailed;
            if (/QR_ABORTED|AbortError/i.test(rawMsg)) return;
            setAuthStep('idle');
            setAuthError(rawMsg.includes('API_ID_INVALID') ? t.apiIdInvalidError : rawMsg);
          },
        );
      });
    } catch (err) {
      if (qrSessionRef.current.id !== sessionId) return;
      setAuthStep('idle');
      const rawMsg = err instanceof Error ? err.message : t.errQrLoginFailed;
      if (!/QR_ABORTED|AbortError/i.test(rawMsg)) {
        setAuthError(rawMsg.includes('API_ID_INVALID') ? t.apiIdInvalidError : rawMsg);
      }
    }
  }, [validateApiCreds, t.errQrLoginFailed, t.apiIdInvalidError]);

  const handleSendCode = useCallback(async (phone: string) => {
    const creds = validateApiCreds(apiCredsRef.current);
    if (!creds) return;
    setAuthError(null);
    setAuthStep('connecting');
    try {
      await telegramBridge.init(creds, networkRef.current);
      const res = await telegramBridge.sendCode(phone.trim());
      if (res.alreadyAuthorized) {
        await handleAuthorized({ user: res.user });
      } else {
        setPhoneState({ phone: phone.trim(), phoneCodeHash: res.phoneCodeHash });
        setAuthStep('code_sent');
      }
    } catch (err) {
      setAuthStep('idle');
      const rawMsg = err instanceof Error ? err.message : t.errSendCodeFailed;
      setAuthError(rawMsg.includes('API_ID_INVALID') ? t.apiIdInvalidError : rawMsg);
    }
  }, [validateApiCreds, handleAuthorized, t.errSendCodeFailed, t.apiIdInvalidError]);

  const handleVerifyCode = useCallback(async (code: string) => {
    setAuthError(null);
    try {
      const res = await telegramBridge.signIn(
        phoneState.phone,
        phoneState.phoneCodeHash,
        code.trim(),
      );
      if (res.status === 'password_needed') {
        setAuthStep('password_needed');
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : t.errInvalidCode);
    }
  }, [phoneState.phone, phoneState.phoneCodeHash, t.errInvalidCode]);

  const handleCheckPassword = useCallback(async (password: string) => {
    setAuthError(null);
    try {
      await telegramBridge.checkPassword(password);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.errInvalid2Fa;
      setAuthError(msg.includes('PASSWORD_HASH_INVALID') ? t.errInvalid2Fa : msg);
    }
  }, [t.errInvalid2Fa]);

  const handleUnlockSavedSession = useCallback(async (pin?: string) => {
    setAuthError(null);
    setAuthStep('connecting');
    try {
      const meta = await getSavedSessionMeta();
      const bundle = await loadEncryptedSessionBundle(pin);

      const vaultAccounts = bundle.accounts && bundle.accounts.length > 0 ? bundle.accounts : [];
      const activeSaved =
        vaultAccounts.find((a) => a.id === bundle.activeAccountId) ?? vaultAccounts[0];

      // Automatically restore API credentials & network from the encrypted vault if needed
      let effectiveCreds: ApiCredentials = apiCredsRef.current;
      const sourceCreds = activeSaved?.apiCreds ?? bundle.apiCreds;
      if (!isValidApiCreds(effectiveCreds) && isValidApiCreds(sourceCreds)) {
        effectiveCreds = sourceCreds;
        setApiCreds(effectiveCreds);
        apiCredsRef.current = effectiveCreds;
        if (!meta.hasPin) {
          saveApiCredentials(effectiveCreds).catch(() => {});
        }
      }

      if (!validateApiCreds(effectiveCreds)) {
        setAuthStep('idle');
        return;
      }

      let effectiveNetwork = networkRef.current;
      const sourceNetwork = activeSaved?.network ?? bundle.network;
      if (sourceNetwork && effectiveNetwork.mode === 'direct' && sourceNetwork.mode !== 'direct') {
        effectiveNetwork = sourceNetwork;
        setNetwork(effectiveNetwork);
        networkRef.current = effectiveNetwork;
        saveNetworkConfig(effectiveNetwork).catch(() => {});
      }

      const targetSession = activeSaved?.sessionString ?? bundle.sessionString;
      const res = await telegramBridge.init(effectiveCreds, effectiveNetwork, targetSession);
      if (res.authorized) {
        if (vaultAccounts.length > 0) {
          const refreshed = res.user
            ? vaultAccounts.map((a) => (a.id === res.user!.id ? { ...a, user: res.user! } : a))
            : vaultAccounts;
          accountsRef.current = refreshed;
          setAccounts(refreshed);
        } else if (res.user) {
          upsertAccountInMemory(res.user, targetSession, effectiveCreds, effectiveNetwork);
        }
        persistenceRef.current = { mode: 'vault', pin: '' };
        setPersistenceMode('vault');
        setVaultPin('');
        await handleAuthorized({ skipPersist: true, user: res.user ?? activeSaved?.user });
      } else {
        setAuthStep('idle');
        setAuthError(
          res.reason ? `${t.vaultRevokedError} (${res.reason})` : t.vaultRevokedError,
        );
      }
    } catch (err) {
      setAuthStep('idle');
      if (err instanceof VaultError) {
        if (err.code === 'PIN_REQUIRED') {
          setAuthError(t.vaultPinRequiredError);
          return;
        }
        if (err.code === 'WRONG_PIN') {
          setAuthError(t.vaultWrongPinError);
          return;
        }
        if (err.code === 'PIN_LOCKED') {
          setAuthError(t.vaultPinLockedError);
          return;
        }
        if (err.code === 'PIN_TOO_SHORT') {
          setAuthError(t.errPinTooShort);
          return;
        }
        if (err.code === 'PIN_TOO_WEAK') {
          setAuthError(t.errPinTooWeak);
          return;
        }
        if (err.code === 'SESSION_NOT_FOUND') {
          setSavedSessionMeta({ exists: false, hasPin: false });
          setAuthError(err.message);
          return;
        }
        setAuthError(err.message);
        return;
      }
      setAuthError(err instanceof Error ? err.message : t.errReconnectFailed);
    } finally {
      persistenceRef.current = { ...persistenceRef.current, pin: '' };
      setVaultPin('');
    }
  }, [
    validateApiCreds,
    handleAuthorized,
    t.vaultRevokedError,
    t.vaultPinRequiredError,
    t.vaultWrongPinError,
    t.vaultPinLockedError,
    t.errPinTooShort,
    t.errPinTooWeak,
    t.errReconnectFailed,
  ]);

  const handleSaveSessionToVault = useCallback(async (pin: string) => {
    try {
      const { sessionString } = await telegramBridge.exportSession();
      const activeUser = currentUserRef.current;
      const nextAccounts = activeUser
        ? upsertAccountInMemory(activeUser, sessionString, apiCredsRef.current, networkRef.current)
        : accountsRef.current;
      const meta = await saveEncryptedSessionBundle(
        {
          sessionString,
          apiCreds: apiCredsRef.current,
          network: networkRef.current,
          accounts: nextAccounts,
          activeAccountId: activeUser?.id,
        },
        pin,
      );
      persistenceRef.current = { mode: 'vault', pin: '' };
      setPersistenceMode('vault');
      setVaultPin('');
      setSavedSessionMeta({ exists: true, hasPin: meta.hasPin });
    } catch (err) {
      if (err instanceof VaultError) {
        if (err.code === 'PIN_TOO_SHORT') {
          throw new Error(t.errPinTooShort);
        }
        if (err.code === 'PIN_TOO_WEAK') {
          throw new Error(t.errPinTooWeak);
        }
      }
      throw err instanceof Error ? err : new Error(t.errVaultSaveFailed);
    } finally {
      persistenceRef.current = { ...persistenceRef.current, pin: '' };
      setVaultPin('');
    }
  }, [t.errPinTooShort, t.errPinTooWeak, t.errVaultSaveFailed]);

  const handleDiscardSavedSession = useCallback(async () => {
    await clearSavedSession();
    setSavedSessionMeta({ exists: false, hasPin: false });
  }, []);

  const handleLockSession = useCallback(async () => {
    if (apiCredsSaveTimerRef.current) {
      clearTimeout(apiCredsSaveTimerRef.current);
      apiCredsSaveTimerRef.current = null;
    }
    channelSyncReqIdRef.current += 1;
    if (!isSampleMode) {
      await telegramBridge.abortChannelSync().catch(() => {});
      // Terminate worker/RAM session without calling Telegram logOut or wiping the encrypted vault
      telegramBridge.terminateOnly();
    }
    setPersistenceMode('ephemeral');
    setVaultPin('');
    persistenceRef.current = { mode: 'ephemeral', pin: '' };
    setApiCreds(DEFAULT_API_CREDS);
    apiCredsRef.current = DEFAULT_API_CREDS;
    setAccounts([]);
    accountsRef.current = [];
    setCurrentUser(null);
    currentUserRef.current = null;
    setAddingAccount(false);
    setSwitchingAccount(false);
    setChannels([]);
    setBundlesByChannel({});
    rawMessagesByChannelRef.current = {};
    setMediaPreviewsByPost({});
    setLoadingMediaPreview(false);
    setPostDetailsError(null);
    setActiveChannelId(null);
    setSelectedPostKey(null);
    setSelectedDateKey(null);
    setQrUrl(null);
    setQrExpiresAt(null);
    setFloodWaitSec(null);
    setSyncingChannel(false);
    setScanningAttribution(false);
    setAttributionProgress(null);
    setLiveError(null);
    setAuthStep('idle');
    setAuthError(null);
  }, [isSampleMode]);

  const handleLogout = useCallback(async () => {
    if (apiCredsSaveTimerRef.current) {
      clearTimeout(apiCredsSaveTimerRef.current);
      apiCredsSaveTimerRef.current = null;
    }
    channelSyncReqIdRef.current += 1;
    if (!isSampleMode) {
      await telegramBridge.logoutAndTerminate();
      await wipeAllVaultData();
      setSavedSessionMeta({ exists: false, hasPin: false });
      setApiCreds(DEFAULT_API_CREDS);
      apiCredsRef.current = DEFAULT_API_CREDS;
      setNetwork(DEFAULT_NETWORK);
      networkRef.current = DEFAULT_NETWORK;
    }
    setVaultPin('');
    setPersistenceMode('ephemeral');
    persistenceRef.current = { mode: 'ephemeral', pin: '' };
    setIsSampleMode(false);
    setAccounts([]);
    accountsRef.current = [];
    setCurrentUser(null);
    currentUserRef.current = null;
    setAddingAccount(false);
    setSwitchingAccount(false);
    setChannels([]);
    setBundlesByChannel({});
    rawMessagesByChannelRef.current = {};
    setMediaPreviewsByPost({});
    setLoadingMediaPreview(false);
    setPostDetailsError(null);
    setActiveChannelId(null);
    setSelectedPostKey(null);
    setSelectedDateKey(null);
    setQrUrl(null);
    setQrExpiresAt(null);
    setFloodWaitSec(null);
    setSyncingChannel(false);
    setScanningAttribution(false);
    setAttributionProgress(null);
    setLiveError(null);
    setAuthStep('idle');
    setAuthError(null);
  }, [isSampleMode]);

  const activeBundle = activeChannelId ? bundlesByChannel[activeChannelId] ?? null : null;

  const selectedPost: PostRecord | null = useMemo(() => {
    if (!activeBundle || !selectedPostKey) return null;
    return activeBundle.posts.find((p) => p.key === selectedPostKey) ?? null;
  }, [activeBundle, selectedPostKey]);

  const selectedPreviewCacheKey =
    activeBundle && selectedPost ? `${activeBundle.channel.id}:${selectedPost.key}` : null;

  useEffect(() => {
    if (!selectedPost || !activeBundle || isSampleMode || !selectedPreviewCacheKey) {
      setLoadingMediaPreview(false);
      return;
    }
    const cachedPreview = mediaPreviewsRef.current[selectedPreviewCacheKey];
    if (cachedPreview) {
      setLoadingMediaPreview(false);
      setMediaPreviewsByPost((prev) => {
        const keys = Object.keys(prev);
        if (keys[keys.length - 1] === selectedPreviewCacheKey) return prev;
        return putMediaPreviewLru(prev, selectedPreviewCacheKey, cachedPreview);
      });
      return;
    }
    const needsMediaFetch =
      (selectedPost.mediaKind !== 'text' && selectedPost.mediaKind !== 'poll') ||
      Boolean(selectedPost.mediaMeta?.webPageUrl);
    if (!needsMediaFetch) {
      setLoadingMediaPreview(false);
      return;
    }

    let cancelled = false;
    setLoadingMediaPreview(true);
    telegramBridge
      .fetchPostMediaPreview(activeBundle.channel.id, selectedPost.key, selectedPost.messageIds)
      .then((preview) => {
        if (cancelled) return;
        setMediaPreviewsByPost((prev) => putMediaPreviewLru(prev, selectedPreviewCacheKey, preview));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingMediaPreview(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeBundle, isSampleMode, selectedPost, selectedPreviewCacheKey]);

  const handleOpenPost = useCallback((p: PostRecord) => {
    setPostDetailsError(null);
    setSelectedPostKey(p.key);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setPostDetailsError(null);
    setSelectedPostKey(null);
  }, []);

  const handleSelectDate = useCallback((dk: string) => {
    startTransition(() => setSelectedDateKey(dk));
  }, []);

  const handleSelectChannel = useCallback(
    async (channelId: number) => {
      const existing = bundlesByChannelRef.current[channelId];
      startTransition(() => {
        setActiveChannelId(channelId);
        setSelectedPostKey(null);
        if (existing) {
          setSelectedDateKey(pickDefaultDateKey(existing.overview.interactionsGraph));
        }
      });
      if (!existing && !isSampleMode) {
        await loadLiveChannelBundle(channelId, SMART_INITIAL_HISTORY_LIMIT);
      }
    },
    [isSampleMode, loadLiveChannelBundle],
  );

  const handleLoadOlderPosts = useCallback(async () => {
    if (!activeBundle || isSampleMode || loadingOlderPosts || !activeBundle.hasMoreHistory) return;
    const channelId = activeBundle.channel.id;
    const offsetId = activeBundle.oldestMessageId;
    const offsetDate = activeBundle.oldestMessageDate;
    if (!offsetId || !offsetDate) return;

    setLoadingOlderPosts(true);
    setLiveError(null);
    try {
      const res = await telegramBridge.fetchOlderMessages(
        channelId,
        offsetId,
        offsetDate,
        OLDER_HISTORY_PAGE_LIMIT,
      );

      const existingRaw = rawMessagesByChannelRef.current[channelId] ?? [];
      const seenIds = new Set(existingRaw.map((m) => m.id));
      const mergedRaw = [...existingRaw];
      for (const m of res.rawMessages) {
        if (!seenIds.has(m.id)) {
          seenIds.add(m.id);
          mergedRaw.push(m);
        }
      }
      rawMessagesByChannelRef.current[channelId] = mergedRaw;

      const oldestRaw = mergedRaw.reduce<RawChannelMessage | undefined>(
        (acc, m) => (!acc || m.id < acc.id ? m : acc),
        undefined,
      );

      const recentSet = new Set(activeBundle.overview.recentPostIds);
      const grouped = groupAlbumPosts(mergedRaw, recentSet);
      const history = await loadChannelSnapshotHistory(channelId);
      const prevSnapshot = history?.latestSnapshot ?? null;

      setBundlesByChannel((prev) => {
        const cur = prev[channelId];
        if (!cur) return prev;
        const postsWithDeltas = computeSnapshotDeltas(grouped, prevSnapshot).map((p) => {
          const cached = cur.postStatsByPost[p.key];
          if (!cached) return p;
          const pub = Math.min(p.forwards, cached.publicSharesTotal ?? cached.publicForwards.length);
          return {
            ...p,
            publicSharesCount: pub,
            privateSharesCount: Math.max(0, p.forwards - pub),
            evergreenShareRatio: computeEvergreenRatio(p.date, cached.dailyBreakdown),
          };
        });
        return {
          ...prev,
          [channelId]: {
            ...cur,
            posts: postsWithDeltas,
            hasMoreHistory: res.hasMoreHistory,
            oldestMessageId: oldestRaw?.id,
            oldestMessageDate: oldestRaw?.date,
            scanStatus: {
              ...cur.scanStatus,
              scannedCount: mergedRaw.length,
              isComplete: Object.keys(cur.postStatsByPost).length >= postsWithDeltas.length,
            },
          },
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('CHANNEL_SYNC_ABORTED')) {
        setLiveError(msg || t.errLoadChannel);
      }
    } finally {
      setLoadingOlderPosts(false);
    }
  }, [activeBundle, isSampleMode, loadingOlderPosts, t.errLoadChannel]);

  const handleLoadLivePostDetails = useCallback(async (post: PostRecord) => {
    if (!activeBundle || isSampleMode) return;
    setLoadingPostDetails(true);
    setPostDetailsError(null);
    try {
      const details = await telegramBridge.fetchPostDetails(
        activeBundle.channel.id,
        post.primaryId,
        activeBundle.channel.statsDc,
        post.key,
        post.date,
      );
      const enriched: StoredPostDetailedStats = {
        ...details,
        normalizedVersion: POST_STATS_NORMALIZED_VERSION,
      };
      const evergreen = computeEvergreenRatio(post.date, enriched.dailyBreakdown);
      const pubCount = Math.min(
        post.forwards,
        enriched.publicSharesTotal ?? enriched.publicForwards.length,
      );

      saveChannelPostStat(activeBundle.channel.id, post.key, enriched).catch(() => {});

      setBundlesByChannel((prev) => {
        const cur = prev[activeBundle.channel.id];
        if (!cur) return prev;
        const nextPostStats = { ...cur.postStatsByPost, [post.key]: enriched };
        const nextPosts = cur.posts.map((p) =>
          p.key === post.key
            ? {
                ...p,
                publicSharesCount: pubCount,
                privateSharesCount: Math.max(0, p.forwards - pubCount),
                evergreenShareRatio: evergreen,
              }
            : p,
        );
        return {
          ...prev,
          [activeBundle.channel.id]: {
            ...cur,
            posts: nextPosts,
            postStatsByPost: nextPostStats,
            publicForwardsByPost: {
              ...cur.publicForwardsByPost,
              [post.key]: enriched.publicForwards,
            },
            scanStatus: {
              ...cur.scanStatus,
              attributedPostsCount: Object.keys(nextPostStats).length,
            },
          },
        };
      });
    } catch (err) {
      setPostDetailsError(err instanceof Error ? err.message : t.errLoadDetails);
    } finally {
      setLoadingPostDetails(false);
    }
  }, [activeBundle, isSampleMode, t.errLoadDetails]);

  const handleAbortAttribution = useCallback(() => {
    telegramBridge.abortAttribution().catch(() => {});
  }, []);

  const handleScanDateAttribution = useCallback(async () => {
    if (!activeBundle || isSampleMode || scanningAttribution) return;
    setScanningAttribution(true);
    setAttributionProgress(null);
    setFloodWaitSec(null);
    setLiveError(null);
    try {
      const selectedTs = selectedDateKey
        ? new Date(`${selectedDateKey}T23:59:59Z`).getTime()
        : 0;

      const candidates = activeBundle.posts
        .filter((p) => !activeBundle.postStatsByPost[p.key] && (p.forwards > 0 || p.views > 0))
        .map((p) => ({
          key: p.key,
          primaryId: p.primaryId,
          date: p.date,
          forwards: p.forwards,
          views: p.views,
        }));

      if (selectedTs > 0) {
        // Prioritize posts published on or near the selected date
        candidates.sort((a, b) => {
          // If post is published after selectedDateKey (+ 1 day tolerance for timezone), deprioritize
          const aFuture = a.date > selectedTs + 86400_000;
          const bFuture = b.date > selectedTs + 86400_000;
          if (aFuture && !bFuture) return 1;
          if (!aFuture && bFuture) return -1;

          // Distance in time from the selected date (closer is higher priority)
          const aDist = Math.abs(selectedTs - a.date);
          const bDist = Math.abs(selectedTs - b.date);

          // Posts within 14 days get first priority, sorted by proximity then views/shares
          const aRecent = aDist <= 14 * 86400_000;
          const bRecent = bDist <= 14 * 86400_000;
          if (aRecent && !bRecent) return -1;
          if (!aRecent && bRecent) return 1;

          return aDist - bDist || b.forwards - a.forwards || b.views - a.views;
        });
      } else {
        // No date selected: prioritize recent active posts
        candidates.sort((a, b) => b.date - a.date || b.forwards - a.forwards);
      }

      const results = await telegramBridge.scanDateAttribution(
        activeBundle.channel.id,
        candidates,
        activeBundle.channel.statsDc,
        ATTRIBUTION_BATCH_SIZE,
      );

      setBundlesByChannel((prev) => {
        const cur = prev[activeBundle.channel.id];
        if (!cur) return prev;

        const nextStats: Record<string, StoredPostDetailedStats> = { ...cur.postStatsByPost };
        const nextPubForwards = { ...cur.publicForwardsByPost };
        const resultByKey = new Map(results.map((r) => [r.postKey, r]));

        for (const r of results) {
          nextStats[r.postKey] = {
            ...r.details,
            normalizedVersion: POST_STATS_NORMALIZED_VERSION,
          };
          if (r.details.publicForwards.length > 0) {
            nextPubForwards[r.postKey] = r.details.publicForwards;
          }
        }

        const nextPosts = cur.posts.map((p) => {
          const item = resultByKey.get(p.key);
          if (!item) return p;
          const pub = Math.min(
            p.forwards,
            item.details.publicSharesTotal ?? item.details.publicForwards.length,
          );
          return {
            ...p,
            publicSharesCount: pub,
            privateSharesCount: Math.max(0, p.forwards - pub),
            evergreenShareRatio: item.evergreenRatio,
          };
        });

        saveChannelSnapshotHistory(cur.channel.id, {
          latestSnapshot: buildSnapshotFromPosts(
            cur.channel.id,
            cur.channel.membersCount,
            nextPosts,
          ),
          dailyDeltas: cur.dailyDeltas,
          postStatsByPost: nextStats,
        }).catch(() => {});

        return {
          ...prev,
          [cur.channel.id]: {
            ...cur,
            posts: nextPosts,
            postStatsByPost: nextStats,
            publicForwardsByPost: nextPubForwards,
            scanStatus: {
              ...cur.scanStatus,
              attributedPostsCount: Object.keys(nextStats).length,
              isComplete: Object.keys(nextStats).length >= nextPosts.length,
            },
          },
        };
      });
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : t.errScanAttribution);
    } finally {
      setScanningAttribution(false);
      setAttributionProgress(null);
    }
  }, [activeBundle, isSampleMode, scanningAttribution, selectedDateKey, t.errScanAttribution]);

  // Load saved member snapshot state whenever activeChannelId changes
  useEffect(() => {
    if (!activeChannelId || isSampleMode) return;
    setMemberSnapshotError(null);
    let cancelled = false;
    loadChannelMembersState(activeChannelId).then((saved) => {
      if (cancelled || !saved) return;
      setMembersStateByChannel((prev) => ({
        ...prev,
        [activeChannelId]: saved,
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [activeChannelId, isSampleMode]);

  const handleCaptureMemberSnapshot = useCallback(async () => {
    if (!activeBundle || isSampleMode || capturingMembers) return;
    await syncChannelMemberSnapshot(activeBundle.channel.id);
  }, [activeBundle, isSampleMode, capturingMembers, syncChannelMemberSnapshot]);

  const handleClearLeftMembers = useCallback(async () => {
    if (!activeBundle || isSampleMode) return;
    const channelId = activeBundle.channel.id;
    const existing = membersStateByChannel[channelId];
    if (!existing) return;
    const nextState: StoredChannelMembersState = {
      ...existing,
      leftMembers: [],
    };
    await saveChannelMembersState(channelId, nextState);
    setMembersStateByChannel((prev) => ({
      ...prev,
      [channelId]: nextState,
    }));
  }, [activeBundle, isSampleMode, membersStateByChannel]);

  const handleCaptureSnapshot = useCallback(async () => {
    if (!activeBundle) return;
    const snap = buildSnapshotFromPosts(
      activeBundle.channel.id,
      activeBundle.channel.membersCount,
      activeBundle.posts,
    );
    await saveChannelMetaHistory(activeBundle.channel.id, snap, activeBundle.dailyDeltas);
    setBundlesByChannel((prev) => ({
      ...prev,
      [activeBundle.channel.id]: {
        ...activeBundle,
        lastSnapshotAt: snap.capturedAt,
      },
    }));
  }, [activeBundle]);

  const handleImportSnapshot = useCallback(
    async (snapshot: ChannelSnapshot) => {
      if (!activeBundle) return;
      const recalculated = computeSnapshotDeltas(activeBundle.posts, snapshot);
      const todayKey = formatDateKey(Date.now());
      const extraDeltas: DailyDeltaRecord[] = recalculated
        .filter((p) => p.deltaShares > 0)
        .map((p) => ({
          dateKey: todayKey,
          postKey: p.key,
          primaryId: p.primaryId,
          deltaShares: p.deltaShares,
          deltaViews: p.deltaViews,
        }));

      const mergedDeltas = mergeDailyDeltas(activeBundle.dailyDeltas, extraDeltas);
      await saveChannelMetaHistory(activeBundle.channel.id, snapshot, mergedDeltas);
      setBundlesByChannel((prev) => ({
        ...prev,
        [activeBundle.channel.id]: {
          ...activeBundle,
          posts: recalculated,
          dailyDeltas: mergedDeltas,
          lastSnapshotAt: snapshot.capturedAt,
        },
      }));
    },
    [activeBundle],
  );

  const handleWipeVault = useCallback(async () => {
    await wipeAllVaultData();
    setSavedSessionMeta({ exists: false, hasPin: false });
    setPersistenceMode('ephemeral');
    setVaultPin('');
    persistenceRef.current = { mode: 'ephemeral', pin: '' };
  }, []);

  const handleSwitchAccount = useCallback(
    async (accountId: number) => {
      const target = accountsRef.current.find((a) => a.id === accountId);
      if (!target || target.id === currentUserRef.current?.id || switchingAccount) return;
      setSwitchingAccount(true);
      setLiveError(null);
      channelSyncReqIdRef.current += 1;
      try {
        await telegramBridge.abortChannelSync().catch(() => {});
        const creds = target.apiCreds && isValidApiCreds(target.apiCreds) ? target.apiCreds : apiCredsRef.current;
        const net = target.network ?? networkRef.current;
        const res = await telegramBridge.init(creds, net, target.sessionString);
        if (!res.authorized) {
          setLiveError(res.reason ? `${t.vaultRevokedError} (${res.reason})` : t.vaultRevokedError);
          return;
        }
        setApiCreds(creds);
        apiCredsRef.current = creds;
        setNetwork(net);
        networkRef.current = net;
        setChannels([]);
        setBundlesByChannel({});
        rawMessagesByChannelRef.current = {};
        setMediaPreviewsByPost({});
        setSelectedPostKey(null);
        setSelectedDateKey(null);
        const activeUser = res.user ?? target.user;
        upsertAccountInMemory(activeUser, target.sessionString, creds, net);
        await handleAuthorized({ skipPersist: true, user: activeUser });
      } catch (err) {
        setLiveError(err instanceof Error ? err.message : t.errReconnectFailed);
      } finally {
        setSwitchingAccount(false);
      }
    },
    [switchingAccount, handleAuthorized, upsertAccountInMemory, t.vaultRevokedError, t.errReconnectFailed],
  );

  const handleStartAddAccount = useCallback(async () => {
    if (isSampleMode) return;
    channelSyncReqIdRef.current += 1;
    await telegramBridge.abortChannelSync().catch(() => {});
    telegramBridge.terminateOnly();
    setAddingAccount(true);
    setAuthStep('idle');
    setAuthError(null);
    setQrUrl(null);
    setQrExpiresAt(null);
  }, [isSampleMode]);

  const handleCancelAddAccount = useCallback(async () => {
    setAddingAccount(false);
    const active = currentUserRef.current;
    const saved = active ? accountsRef.current.find((a) => a.id === active.id) : accountsRef.current[0];
    if (!saved) {
      setAuthStep('idle');
      return;
    }
    setSwitchingAccount(true);
    try {
      const creds = saved.apiCreds && isValidApiCreds(saved.apiCreds) ? saved.apiCreds : apiCredsRef.current;
      const net = saved.network ?? networkRef.current;
      const res = await telegramBridge.init(creds, net, saved.sessionString);
      if (res.authorized) {
        await handleAuthorized({ skipPersist: true, user: res.user ?? saved.user });
      } else {
        setAuthStep('idle');
      }
    } catch {
      setAuthStep('idle');
    } finally {
      setSwitchingAccount(false);
    }
  }, [handleAuthorized]);

  const handleRemoveAccount = useCallback(
    async (accountId: number) => {
      const remaining = accountsRef.current.filter((a) => a.id !== accountId);
      accountsRef.current = remaining;
      setAccounts(remaining);

      if (persistenceRef.current.mode === 'vault' && !savedSessionMeta.hasPin) {
        if (remaining.length === 0) {
          await clearSavedSession();
          setSavedSessionMeta({ exists: false, hasPin: false });
        } else {
          const head = remaining[0];
          await saveEncryptedSessionBundle({
            sessionString: head.sessionString,
            apiCreds: head.apiCreds,
            network: head.network,
            accounts: remaining,
            activeAccountId:
              currentUserRef.current?.id === accountId ? head.id : currentUserRef.current?.id,
          }).catch(() => {});
        }
      }

      if (currentUserRef.current?.id === accountId) {
        if (remaining.length > 0) {
          await handleSwitchAccount(remaining[0].id);
        } else {
          await handleLogout();
        }
      }
    },
    [savedSessionMeta.hasPin, handleSwitchAccount, handleLogout],
  );

  const handleToggleLang = useCallback(() => {
    setLang((l) => (l === 'fa' ? 'en' : 'fa'));
  }, []);

  const handleToggleCalendar = useCallback(() => {
    setCalendarMode((c) => (c === 'jalali' ? 'gregorian' : 'jalali'));
  }, []);

  const handleOpenVaultModal = useCallback(() => {
    setSnapshotModalOpen(true);
  }, []);

  const handleCloseMobileSidebar = useCallback(() => {
    setMobileSidebarOpen(false);
  }, []);

  const handleChangeApiCreds = useCallback((next: ApiCredentials) => {
    setApiCreds(next);
    apiCredsRef.current = next;
    if (apiCredsSaveTimerRef.current) {
      clearTimeout(apiCredsSaveTimerRef.current);
      apiCredsSaveTimerRef.current = null;
    }
    if (
      persistenceRef.current.mode === 'vault' &&
      persistenceRef.current.pin.trim().length === 0 &&
      isValidApiCreds(next)
    ) {
      apiCredsSaveTimerRef.current = setTimeout(() => {
        apiCredsSaveTimerRef.current = null;
        saveApiCredentials(next).catch(() => {});
      }, 500);
    }
  }, []);

  const handleChangePersistence = useCallback((mode: SessionPersistenceMode, pin: string) => {
    persistenceRef.current = { mode, pin };
    setPersistenceMode(mode);
    setVaultPin(pin);
    if (apiCredsSaveTimerRef.current) {
      clearTimeout(apiCredsSaveTimerRef.current);
      apiCredsSaveTimerRef.current = null;
    }
  }, []);

  const modalSuspenseFallback = (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs"
    >
      <div className="tg-panel rounded-xl px-4 py-3 flex items-center gap-2.5 text-xs text-[#F0F4F8]">
        <Loader2 className="w-4 h-4 animate-spin text-[#2AABEE]" aria-hidden="true" />
        <span>{t.connectingLabel}</span>
      </div>
    </div>
  );

  const tabSuspenseFallback = (
    <div
      role="status"
      aria-live="polite"
      className="tg-panel rounded-xl p-8 flex items-center justify-center gap-2.5 text-xs text-[#8B9BB0]"
    >
      <Loader2 className="w-4 h-4 animate-spin text-[#2AABEE]" aria-hidden="true" />
      <span>{t.renderingGraphsLabel}</span>
    </div>
  );

  if (authStep !== 'authorized') {
    return (
      <>
        <AuthScreen
          lang={lang}
          onToggleLang={handleToggleLang}
          calendarMode={calendarMode}
          onToggleCalendar={handleToggleCalendar}
          network={network}
          onOpenNetworkModal={() => setNetworkModalOpen(true)}
          apiCreds={apiCreds}
          onChangeApiCreds={handleChangeApiCreds}
          persistenceMode={persistenceMode}
          vaultPin={vaultPin}
          onChangePersistence={handleChangePersistence}
          savedSessionMeta={savedSessionMeta}
          onUnlockSavedSession={handleUnlockSavedSession}
          onDiscardSavedSession={handleDiscardSavedSession}
          authStep={authStep}
          authError={authError}
          forceShowApiBox={forceShowApiBox}
          qrUrl={qrUrl}
          qrExpiresAt={qrExpiresAt}
          onStartQr={handleStartQr}
          onSendCode={handleSendCode}
          onVerifyCode={handleVerifyCode}
          onCheckPassword={handleCheckPassword}
          onResetAuth={() => {
            qrSessionRef.current.id += 1;
            const resolveReady = qrSessionRef.current.resolveReady;
            qrSessionRef.current.resolveReady = null;
            qrSessionRef.current.rejectReady = null;
            resolveReady?.();
            setAuthStep('idle');
            setAuthError(null);
            setQrUrl(null);
            setQrExpiresAt(null);
            telegramBridge.abortQr().catch(() => {});
          }}
          onEnterSampleMode={enterSampleMode}
          onCancelAddAccount={addingAccount && accounts.length > 0 ? handleCancelAddAccount : undefined}
        />

        {networkModalOpen && (
          <Suspense fallback={modalSuspenseFallback}>
            <NetworkModal
              open={networkModalOpen}
              config={network}
              lang={lang}
              onClose={() => setNetworkModalOpen(false)}
              onSave={(next) => {
                setNetwork(next);
                networkRef.current = next;
                saveNetworkConfig(next).catch(() => {});
              }}
            />
          </Suspense>
        )}
      </>
    );
  }

  return (
    <div className="min-h-screen telescope-canvas text-[#F0F4F8] flex">
      <Sidebar
        lang={lang}
        calendarMode={calendarMode}
        onChangeCalendarMode={setCalendarMode}
        channels={channels}
        activeChannelId={activeChannelId}
        onSelectChannel={handleSelectChannel}
        currentUser={currentUser}
        accounts={accounts}
        switchingAccount={switchingAccount}
        onSwitchAccount={handleSwitchAccount}
        onAddAccount={handleStartAddAccount}
        onRemoveAccount={handleRemoveAccount}
        isSampleMode={isSampleMode}
        persistenceMode={persistenceMode}
        onToggleLang={handleToggleLang}
        onOpenVaultModal={handleOpenVaultModal}
        onLockSession={handleLockSession}
        onLogout={handleLogout}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={handleCloseMobileSidebar}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Sticky Frosted Obsidian Header Bar */}
        <header className="sticky top-0 z-30 tg-chrome-glass border-b">
          <div className="px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
            {/* Zone 1: Channel Avatar & Title */}
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileSidebarOpen(true)}
                aria-label={t.openChannelsMenu}
                className="lg:hidden inline-flex items-center justify-center min-w-[40px] min-h-[40px] rounded-lg p-1.5 text-[#8B9BB0] hover:bg-white/10 hover:text-[#F0F4F8] cursor-pointer"
              >
                <Menu className="w-5 h-5" aria-hidden="true" />
              </button>
              {activeBundle && <ChannelAvatar channel={activeBundle.channel} size={30} />}
              <div className="min-w-0">
                <h1
                  title={activeBundle?.channel.title ?? t.appName}
                  className="text-sm sm:text-[15px] font-semibold text-[#F0F4F8] truncate"
                >
                  {activeBundle?.channel.title ?? t.appName}
                </h1>
              </div>
            </div>

            {/* Zone 2: Clean Segmented Tabs (Desktop) */}
            <nav
              role="tablist"
              aria-label={t.tabOverview}
              className="hidden md:flex items-center gap-1 rounded-lg bg-[#090C10]/85 p-1 border border-white/[0.08]"
            >
              {(
                [
                  { id: 'overview', label: t.tabOverview },
                  { id: 'detective', label: t.tabDetective },
                  { id: 'audience', label: t.tabAudience },
                ] as const
              ).map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => startTransition(() => setActiveTab(tab.id))}
                    className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#2AABEE] text-[#090C10] font-semibold'
                        : 'text-[#8B9BB0] hover:text-[#F0F4F8]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </nav>

            {/* Zone 3: Primary Actions */}
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setSnapshotModalOpen(true)}
                aria-label={t.snapshotsBtn}
                title={t.snapshotsBtn}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-[#11161D]/90 px-3 py-1.5 text-xs font-medium text-[#F0F4F8] hover:bg-[#1A222D] whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Camera className="w-3.5 h-3.5 text-[#5EC2F6]" aria-hidden="true" />
                <span className="hidden sm:inline">{t.snapshotsBtn}</span>
              </button>

              {!isSampleMode && activeBundle && (
                <button
                  type="button"
                  disabled={syncingChannel}
                  onClick={() => loadLiveChannelBundle(activeBundle.channel.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#2AABEE] px-3 py-1.5 text-xs font-semibold text-[#090C10] hover:bg-[#3CB7F5] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${syncingChannel ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{syncingChannel ? `${t.syncingText} (${scanProgressCount})` : t.syncNowBtn}</span>
                </button>
              )}
            </div>
          </div>

          {/* Mobile Tab Strip */}
          <div
            role="tablist"
            aria-label={t.tabOverview}
            className="flex md:hidden border-t border-white/[0.08] px-3 py-1.5 gap-1 justify-between"
          >
            {(
              [
                { id: 'overview', label: t.tabOverviewShort },
                { id: 'detective', label: t.tabDetectiveShort },
                { id: 'audience', label: t.tabAudienceShort },
              ] as const
            ).map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => startTransition(() => setActiveTab(tab.id))}
                  className={`flex-1 min-h-[38px] rounded-md px-2 py-2 text-[11px] font-medium whitespace-nowrap cursor-pointer ${
                    active ? 'bg-[#2AABEE] text-[#090C10] font-semibold' : 'text-[#8B9BB0]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </header>

        {/* Main Workspace Content */}
        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto space-y-4">
          {liveError && (
            <div
              role="alert"
              className="rounded-xl border border-[#e55353]/40 bg-[#e55353]/10 px-4 py-3 text-xs text-[#fca5a5] flex flex-wrap items-center justify-between gap-3"
            >
              <span className="min-w-0 flex-1">{liveError}</span>
              <div className="flex items-center gap-2 shrink-0">
                {!isSampleMode && (
                  <button
                    type="button"
                    disabled={syncingChannel}
                    onClick={() => {
                      if (activeChannelId) {
                        loadLiveChannelBundle(activeChannelId);
                      } else {
                        handleAuthorized({ skipPersist: true });
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-[#fca5a5]/30 bg-[#e55353]/15 px-2.5 py-1 text-[11px] font-medium text-[#fecaca] hover:bg-[#e55353]/25 disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" aria-hidden="true" />
                    <span>{t.retryBtn}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLiveError(null)}
                  className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#F0F4F8] hover:bg-white/10 cursor-pointer"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                  <span>{t.dismissBtn}</span>
                </button>
              </div>
            </div>
          )}

          {!activeBundle ? (
            syncingChannel ? (
              <div className="space-y-4">
                <div className="tg-panel rounded-xl p-5 border border-[#2AABEE]/25 bg-[#0B0F14]/90 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <RefreshCw className="w-4 h-4 text-[#2AABEE] animate-spin" aria-hidden="true" />
                      <div>
                        <div className="text-sm font-semibold text-[#F0F4F8]">
                          {t.syncingText}
                        </div>
                        <div className="text-xs text-[#8B9BB0] mt-0.5">
                          {t.syncingChannelSub}
                        </div>
                      </div>
                    </div>
                    <div className="text-xs font-mono-num font-semibold px-2.5 py-1 rounded-md bg-[#2AABEE]/15 text-[#5EC2F6] border border-[#2AABEE]/30">
                      {scanProgressCount} {t.messagesScannedLabel}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div className="p-3 rounded-lg bg-white/[0.03] border border-white/[0.06] flex items-center gap-2.5 text-xs text-[#22C55E]">
                      <div className="w-2 h-2 rounded-full bg-[#22C55E] shrink-0" />
                      <span className="truncate">{t.syncStep1}</span>
                    </div>
                    <div
                      className={`p-3 rounded-lg bg-white/[0.03] border border-white/[0.06] flex items-center gap-2.5 text-xs ${
                        scanProgressCount > 0 ? 'text-[#22C55E]' : 'text-[#F59E0B]'
                      }`}
                    >
                      <div
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          scanProgressCount > 0 ? 'bg-[#22C55E]' : 'bg-[#F59E0B] animate-ping'
                        }`}
                      />
                      <span className="truncate">{t.syncStep2}</span>
                    </div>
                    <div
                      className={`p-3 rounded-lg bg-white/[0.03] border border-white/[0.06] flex items-center gap-2.5 text-xs ${
                        scanProgressCount > 0 ? 'text-[#5EC2F6]' : 'text-[#8B9BB0]'
                      }`}
                    >
                      <div
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          scanProgressCount > 0 ? 'bg-[#2AABEE] animate-ping' : 'bg-[#8B9BB0]'
                        }`}
                      />
                      <span className="truncate">{t.syncStep3}</span>
                    </div>
                  </div>
                </div>

                <div className="tg-panel rounded-xl overflow-hidden p-5 space-y-6">
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
                    {[1, 2, 3, 4, 5].map((i) => (
                      <div key={i} className="space-y-2 animate-pulse">
                        <div className="h-6 w-20 bg-white/[0.08] rounded-md" />
                        <div className="h-3 w-14 bg-white/[0.04] rounded" />
                      </div>
                    ))}
                  </div>
                  <div className="h-56 rounded-lg bg-white/[0.02] border border-white/[0.04] flex items-center justify-center animate-pulse">
                    <span className="text-xs text-[#8596AA] font-mono-num">
                      {t.renderingGraphsLabel}
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="tg-panel rounded-2xl p-8 text-center text-sm text-[#7f91a4]">
                {t.noChannels}
              </div>
            )
          ) : (
            <Suspense fallback={tabSuspenseFallback}>
              {activeTab === 'overview' && (
                <OverviewTab
                  lang={lang}
                  calendarMode={calendarMode}
                  bundle={activeBundle}
                  isSampleMode={isSampleMode}
                  selectedDateKey={selectedDateKey}
                  scanningAttribution={scanningAttribution}
                  attributionProgress={attributionProgress}
                  floodWaitSec={floodWaitSec}
                  onScanAttribution={handleScanDateAttribution}
                  onAbortAttribution={handleAbortAttribution}
                  onSelectDate={handleSelectDate}
                  onOpenPost={handleOpenPost}
                />
              )}

              {activeTab === 'detective' && (
                <ShareDetectiveTab
                  lang={lang}
                  calendarMode={calendarMode}
                  posts={activeBundle.posts}
                  hasMoreHistory={Boolean(!isSampleMode && activeBundle.hasMoreHistory)}
                  loadingOlderPosts={loadingOlderPosts}
                  onLoadOlderPosts={handleLoadOlderPosts}
                  onOpenPost={handleOpenPost}
                />
              )}

              {activeTab === 'audience' && (
                <AudienceTab
                  lang={lang}
                  calendarMode={calendarMode}
                  bundle={activeBundle}
                  timezoneMode={timezoneMode}
                  onChangeTimezoneMode={setTimezoneMode}
                  isSampleMode={isSampleMode}
                  membersState={membersStateByChannel[activeBundle.channel.id] ?? null}
                  capturingMembers={capturingMembers}
                  memberSnapshotError={memberSnapshotError}
                  onCaptureMemberSnapshot={handleCaptureMemberSnapshot}
                  onClearLeftMembers={handleClearLeftMembers}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>

      {/* Post Deep Inspector Drawer */}
      {selectedPost && (
        <Suspense fallback={modalSuspenseFallback}>
          <PostDetailDrawer
            lang={lang}
            calendarMode={calendarMode}
            post={selectedPost}
            details={activeBundle ? activeBundle.postStatsByPost[selectedPost.key] : undefined}
            mediaPreview={
              selectedPreviewCacheKey ? mediaPreviewsByPost[selectedPreviewCacheKey] : undefined
            }
            loadingMediaPreview={loadingMediaPreview}
            publicForwards={
              activeBundle
                ? activeBundle.publicForwardsByPost[selectedPost.key] ?? EMPTY_FORWARDS
                : EMPTY_FORWARDS
            }
            isSampleMode={isSampleMode}
            loadingDetails={loadingPostDetails}
            detailsError={postDetailsError}
            onLoadLiveDetails={handleLoadLivePostDetails}
            onClose={handleCloseDrawer}
          />
        </Suspense>
      )}

      {/* Snapshots & Vault Modal */}
      {snapshotModalOpen && (
        <Suspense fallback={modalSuspenseFallback}>
          <SnapshotModal
            open={snapshotModalOpen}
            lang={lang}
            calendarMode={calendarMode}
            bundle={activeBundle}
            isSampleMode={isSampleMode}
            onClose={() => setSnapshotModalOpen(false)}
            onCaptureSnapshot={handleCaptureSnapshot}
            onImportSnapshot={handleImportSnapshot}
            onSaveSessionToVault={handleSaveSessionToVault}
            onWipeVault={handleWipeVault}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
