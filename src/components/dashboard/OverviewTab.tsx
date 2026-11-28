import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Flame,
  Info,
  Layers,
  Radar,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  CalendarMode,
  ChannelAnalyticsBundle,
  LanguageCode,
  PostRecord,
} from '../../types/analytics';
import { getTranslations } from '../../i18n/translations';
import {
  ATTRIBUTION_BATCH_SIZE,
  attributeDateFromMessageStats,
  computeChannelBenchmarks,
  formatCalendarDate,
  formatCompactNumber,
  formatDateKey,
  formatDateKeyDisplay,
  getPostDisplayTitle,
} from '../../utils/analyticsMath';
import { TelegramTimeChart } from '../charts/TelegramTimeChart';

interface OverviewTabProps {
  lang: LanguageCode;
  calendarMode: CalendarMode;
  bundle: ChannelAnalyticsBundle;
  isSampleMode: boolean;
  selectedDateKey: string | null;
  scanningAttribution: boolean;
  attributionProgress: { completed: number; total: number } | null;
  floodWaitSec?: number | null;
  onScanAttribution: () => void;
  onAbortAttribution?: () => void;
  onSelectDate: (dateKey: string) => void;
  onOpenPost: (post: PostRecord) => void;
}

function calcDeltaPct(curr: number, prev: number): { text: string; positive: boolean } {
  if (!prev) return { text: '—', positive: true };
  const diff = ((curr - prev) / prev) * 100;
  const sign = diff >= 0 ? '+' : '';
  return {
    text: `${sign}${diff.toFixed(1)}%`,
    positive: diff >= 0,
  };
}

const ATTRIBUTION_PAGE_SIZE = 30;

export const OverviewTab: React.FC<OverviewTabProps> = React.memo(({
  lang,
  calendarMode,
  bundle,
  isSampleMode,
  selectedDateKey,
  scanningAttribution,
  attributionProgress,
  floodWaitSec = null,
  onScanAttribution,
  onAbortAttribution,
  onSelectDate,
  onOpenPost,
}) => {
  const t = getTranslations(lang);
  const { overview, posts, postStatsByPost, dailyDeltas, publicForwardsByPost } = bundle;
  const [ledgerLimit, setLedgerLimit] = useState(ATTRIBUTION_PAGE_SIZE);

  useEffect(() => {
    setLedgerLimit(ATTRIBUTION_PAGE_SIZE);
  }, [selectedDateKey, bundle.channel.id]);

  const avgShareRate = useMemo(() => {
    if (overview.viewsPerPost.current <= 0) return 0;
    return Number(((overview.sharesPerPost.current / overview.viewsPerPost.current) * 100).toFixed(2));
  }, [overview]);

  const benchmarks = useMemo(() => computeChannelBenchmarks(posts), [posts]);

  const topSpikeDates = useMemo(() => {
    const graph = overview.interactionsGraph;
    if (!graph || graph.timestamps.length === 0) return [];

    const shareSeries =
      graph.series.find((s) => /share|forward/i.test(s.label) || s.key === 'y1') ?? graph.series[1];
    const viewSeries =
      graph.series.find((s) => /view/i.test(s.label) || s.key === 'y0') ?? graph.series[0];

    const points = graph.timestamps.map((ts, idx) => {
      const shares = shareSeries?.values[idx] ?? 0;
      const views = viewSeries?.values[idx] ?? 0;
      const key = formatDateKey(ts);
      const displayDate = formatCalendarDate(ts, lang, calendarMode);
      return { ts, key, displayDate, shares, views, score: shares * 50 + views };
    });

    return points
      .filter((p) => p.shares > 0 || p.views > 0)
      .sort((a, b) => b.shares - a.shares || b.views - a.views)
      .slice(0, 4);
  }, [overview.interactionsGraph, lang, calendarMode]);

  const attribution = useMemo(() => {
    if (!selectedDateKey) return null;
    return attributeDateFromMessageStats({
      dateKey: selectedDateKey,
      interactionsGraph: overview.interactionsGraph,
      posts,
      postStatsByPost,
      dailyDeltas,
      publicForwardsByPost,
    });
  }, [
    selectedDateKey,
    overview.interactionsGraph,
    posts,
    postStatsByPost,
    dailyDeltas,
    publicForwardsByPost,
  ]);

  const scanProgressSummary = useMemo(() => {
    let scannableTotal = 0;
    let remainingToScan = 0;
    for (let i = 0; i < posts.length; i += 1) {
      const p = posts[i];
      if (p.forwards <= 0 && p.views <= 0) continue;
      scannableTotal += 1;
      if (!postStatsByPost[p.key]) {
        remainingToScan += 1;
      }
    }
    const scannedCount = scannableTotal - remainingToScan;
    const nextBatchCount = Math.min(ATTRIBUTION_BATCH_SIZE, remainingToScan);
    return { scannableTotal, remainingToScan, scannedCount, nextBatchCount };
  }, [posts, postStatsByPost]);

  const kpis = [
    {
      label: t.kpiSubscribers,
      value: formatCompactNumber(overview.followers.current),
      delta: calcDeltaPct(overview.followers.current, overview.followers.previous),
    },
    {
      label: t.kpiAvgViews,
      value: formatCompactNumber(Math.round(overview.viewsPerPost.current)),
      delta: calcDeltaPct(overview.viewsPerPost.current, overview.viewsPerPost.previous),
    },
    {
      label: t.kpiAvgShares,
      value: overview.sharesPerPost.current.toFixed(1),
      delta: calcDeltaPct(overview.sharesPerPost.current, overview.sharesPerPost.previous),
    },
    {
      label: t.kpiShareRate,
      value: `${avgShareRate}%`,
      delta: {
        text: `${overview.reactionsPerPost.current.toFixed(1)} ${t.reactPerPostUnit}`,
        positive: true,
      },
    },
    {
      label: t.kpiNotifications,
      value: `${overview.enabledNotificationsPercent}%`,
      delta: {
        text: `${bundle.posts.length} ${t.postsUnit}`,
        positive: true,
      },
    },
  ];

  const totalSharesSplit = Math.max(1, benchmarks.totalPublicShares + benchmarks.totalPrivateShares);
  const publicSharePct = Math.round((benchmarks.totalPublicShares / totalSharesSplit) * 100);

  return (
    <div className="space-y-4">
      {/* Unified TeleScope Overview Panel (Single surface, hairline dividers, zero card-in-card bubbles) */}
      <section className="tg-panel rounded-xl overflow-hidden" aria-label={t.overviewSectionTitle}>
        <div className="px-5 pt-4 pb-2 flex items-center justify-between gap-4">
          <h2 className="text-[13px] font-semibold text-[#5EC2F6]">{t.overviewSectionTitle}</h2>
          <div dir="ltr" className="text-[11px] font-mono-num text-[#8B9BB0]">
            {formatCalendarDate(overview.periodFrom, lang, calendarMode)} —{' '}
            {formatCalendarDate(overview.periodTo, lang, calendarMode)}
          </div>
        </div>

        {/* Primary KPI Row */}
        <div className="border-t border-white/[0.06] overflow-hidden">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 -mb-px -me-px">
            {kpis.map((kpi) => (
              <div key={kpi.label} className="px-5 py-3.5 border-b border-e border-white/[0.06]">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span dir="ltr" className="text-xl font-bold text-[#f5f7fa] font-mono-num">
                    {kpi.value}
                  </span>
                  <span
                    dir={lang === 'fa' && /[^\x00-\x7F]/.test(kpi.delta.text) ? 'rtl' : 'ltr'}
                    className={`inline-block whitespace-nowrap text-[11px] ${
                      /[^\x00-\x7F]/.test(kpi.delta.text) ? 'tabular-nums' : 'font-mono-num'
                    } ${kpi.delta.positive ? 'text-[#4dcd5e]' : 'text-[#e55353]'}`}
                  >
                    {kpi.delta.text}
                  </span>
                </div>
                <div className="mt-1 text-xs text-[#7f91a4] truncate">{kpi.label}</div>
              </div>
            ))}
          </div>
        </div>

        {/* Benchmarks & Public/Private Split Sub-Bar */}
        <div className="border-t border-white/[0.07] bg-[#0B0F14]/65 overflow-hidden">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 -mb-px -me-px">
            <div className="px-5 py-3 flex items-baseline justify-between gap-2 border-b border-e border-white/[0.06]">
              <span className="text-xs text-[#7f91a4]">{t.benchMedianViews}</span>
              <span dir="ltr" className="text-xs font-semibold font-mono-num text-[#f5f7fa]">
                {formatCompactNumber(benchmarks.medianViews)} ({benchmarks.medianShareRate}%)
              </span>
            </div>

            <div className="px-5 py-3 flex items-baseline justify-between gap-2 border-b border-e border-white/[0.06]">
              <span className="text-xs text-[#7f91a4]">{t.benchP90Views}</span>
              <span dir="ltr" className="text-xs font-semibold font-mono-num text-[#4dcd5e]">
                {formatCompactNumber(benchmarks.p90Views)}
              </span>
            </div>

            <div className="px-5 py-3 flex items-baseline justify-between gap-2 border-b border-e border-white/[0.06]">
              <span className="text-xs text-[#7f91a4]">{t.benchEvergreen}</span>
              <span dir="ltr" className="text-xs font-semibold font-mono-num text-[#f5a623]">
                {benchmarks.evergreenSharePercent}%
              </span>
            </div>

            <div className="px-5 py-3 space-y-1.5 border-b border-e border-white/[0.06]">
              <div className="flex items-center justify-between text-xs gap-2">
                <span className="text-[#7f91a4] truncate">{t.benchPublicPrivate}</span>
                <span dir="ltr" className="font-mono-num font-semibold text-[#f5f7fa] shrink-0">
                  {benchmarks.totalPublicShares} / {benchmarks.totalPrivateShares}
                </span>
              </div>
              <div className="h-1 w-full rounded-full bg-white/[0.08] overflow-hidden flex" dir="ltr">
                <div
                  className="h-full bg-[#3390ec]"
                  style={{ width: `${publicSharePct}%` }}
                  title={`Public: ${benchmarks.totalPublicShares}`}
                />
                <div
                  className="h-full bg-[#f5a623]"
                  style={{ width: `${100 - publicSharePct}%` }}
                  title={`Private / DMs / Saved: ${benchmarks.totalPrivateShares}`}
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Interactions Chart with Clickable Date Selection & Spikes Navigation */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-1">
          <div className="flex items-center gap-1.5 text-xs text-[#8B9BB0]">
            <Info className="w-3.5 h-3.5 text-[#2AABEE] shrink-0" aria-hidden="true" />
            <span>{t.clickToAttributeHint}</span>
          </div>

          {topSpikeDates.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] text-[#F59E0B] font-semibold flex items-center gap-1">
                <Flame className="w-3 h-3" aria-hidden="true" /> {t.spikesTitle}:
              </span>
              {topSpikeDates.map((spike) => {
                const isSelected = selectedDateKey === spike.key;
                return (
                  <button
                    key={spike.key}
                    type="button"
                    onClick={() => onSelectDate(spike.key)}
                    className={`inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-md text-[11px] font-mono-num transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[#F59E0B] text-[#090C10] font-semibold shadow-sm shadow-[#F59E0B]/30'
                        : 'bg-[#11161D] text-[#8B9BB0] hover:text-[#F0F4F8] hover:bg-white/[0.06] border border-white/[0.08]'
                    }`}
                  >
                    <span>{spike.displayDate}</span>
                    <span className={isSelected ? 'text-[#090C10] font-bold' : 'text-[#F59E0B] font-semibold'}>
                      +{spike.shares}sh
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {overview.interactionsGraph && (
          <TelegramTimeChart
            graph={overview.interactionsGraph}
            lang={lang}
            calendarMode={calendarMode}
            titleOverride={t.interactionsTitle}
            subtitle={t.interactionsHint}
            dualAxisHint={t.dualAxisViewsSharesHint}
            selectedDateKey={selectedDateKey}
            onSelectDate={onSelectDate}
            height={250}
          />
        )}
      </div>

      {/* Exact Per-Date Views & Shares Attribution Ledger */}
      {attribution && (
        <section
          className="tg-panel rounded-xl overflow-hidden"
          aria-label={t.attributionTitle}
        >
          {/* Animated Attribution Progress Bar */}
          {scanningAttribution && attributionProgress && (
            <div className="px-5 py-3 border-b border-white/[0.08] bg-[#2AABEE]/[0.08] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[#5EC2F6] font-medium flex items-center gap-2">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>{t.attributionProgressLabel}</span>
                </span>
                <div className="flex items-center gap-2.5">
                  <span className="font-mono-num text-[#F0F4F8]">
                    {Math.round((attributionProgress.completed / Math.max(1, attributionProgress.total)) * 100)}% ({attributionProgress.completed}/{attributionProgress.total})
                  </span>
                  {onAbortAttribution && (
                    <button
                      type="button"
                      onClick={onAbortAttribution}
                      className="inline-flex items-center gap-1 rounded-md border border-[#EF4444]/40 bg-[#EF4444]/12 min-h-[36px] sm:min-h-0 px-3 py-1.5 sm:px-2 sm:py-0.5 text-[11px] font-medium text-[#FCA5A5] hover:bg-[#EF4444]/20 cursor-pointer"
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                      <span>{t.cancelScanBtn}</span>
                    </button>
                  )}
                </div>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-[#2AABEE] to-[#5EC2F6] transition-all duration-300 rounded-full"
                  style={{
                    width: `${Math.round((attributionProgress.completed / Math.max(1, attributionProgress.total)) * 100)}%`,
                  }}
                />
              </div>
            </div>
          )}

          {floodWaitSec !== null && floodWaitSec > 0 && (
            <div
              role="status"
              className="px-5 py-2.5 border-b border-[#F59E0B]/30 bg-[#F59E0B]/10 text-xs text-[#FCD34D] flex items-center justify-between gap-2"
            >
              <span>{t.floodWaitBanner}</span>
              <span dir="ltr" className="font-mono-num font-semibold shrink-0">
                ~{floodWaitSec}s
              </span>
            </div>
          )}

          <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <h3 className="text-[13px] font-semibold text-[#5EC2F6]">
                {t.attributionTitle}{' '}
                <span className="inline-block font-mono-num text-[#F59E0B] ms-1">
                  {formatDateKeyDisplay(attribution.dateKey, lang, calendarMode, true)}
                </span>
              </h3>
              <p className="text-xs text-[#8B9BB0] max-w-3xl leading-relaxed">
                {t.attributionHowBody}
              </p>
            </div>

            {!isSampleMode && (
              <div className="flex flex-col items-start sm:items-end gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={scanningAttribution || scanProgressSummary.remainingToScan === 0}
                  onClick={onScanAttribution}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    scanProgressSummary.remainingToScan === 0 && !scanningAttribution
                      ? 'border border-[#22C55E]/35 bg-[#22C55E]/12 text-[#4DCD5E] cursor-default'
                      : 'bg-[#2AABEE] text-[#090C10] hover:bg-[#3CB7F5] disabled:opacity-60 cursor-pointer'
                  }`}
                >
                  {scanningAttribution ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : scanProgressSummary.remainingToScan === 0 ? (
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <Radar className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {scanningAttribution && attributionProgress
                      ? `${t.scanningAttributionText} (${attributionProgress.completed}/${attributionProgress.total})`
                      : scanProgressSummary.remainingToScan === 0
                        ? t.allPostsScannedBtn(scanProgressSummary.scannableTotal)
                        : t.scanBatchBtn(
                            scanProgressSummary.nextBatchCount,
                            scanProgressSummary.remainingToScan,
                          )}
                  </span>
                </button>
                {scanProgressSummary.remainingToScan > 0 && !scanningAttribution && (
                  <span className="text-[11px] text-[#8B9BB0] font-mono-num">
                    {t.scanBatchHint(
                      scanProgressSummary.scannedCount,
                      scanProgressSummary.scannableTotal,
                      ATTRIBUTION_BATCH_SIZE,
                    )}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* 3-Column Date Reconciliation Strip (Hairline-divided, zero nested cards) */}
          <div className="border-y border-white/[0.07] bg-[#0B0F14]/60 grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x rtl:divide-x-reverse divide-white/[0.06]">
            <div className="px-5 py-3">
              <div className="text-[11px] text-[#8B9BB0]">{t.channelGraphLabel}</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-3 font-mono-num">
                <span className="inline-flex items-baseline gap-1 text-base font-bold text-[#4dcd5e]">
                  <span dir="ltr" className="tabular-nums">
                    {attribution.graphTotalViews.toLocaleString('en-US')}
                  </span>
                  <span>{t.viewsWord}</span>
                </span>
                <span className="inline-flex items-baseline gap-1 text-xs font-semibold text-[#f5a623]">
                  <span dir="ltr" className="tabular-nums">
                    +{attribution.graphTotalShares}
                  </span>
                  <span>{t.sharesWord}</span>
                </span>
              </div>
            </div>

            <div className="px-5 py-3">
              <div className="text-[11px] text-[#8B9BB0]">{t.attributedSumLabel}</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-3 font-mono-num">
                <span className="inline-flex items-baseline gap-1 text-base font-bold text-[#f5f7fa]">
                  <span dir="ltr" className="tabular-nums">
                    {attribution.attributedViewsSum.toLocaleString('en-US')}
                  </span>
                  <span>{t.viewsWord}</span>
                </span>
                <span className="inline-flex items-baseline gap-1 text-xs font-semibold text-[#5eb5f7]">
                  <span dir="ltr" className="tabular-nums">
                    +{attribution.attributedSharesSum}
                  </span>
                  <span>{t.sharesWord}</span>
                </span>
              </div>
            </div>

            <div className="px-5 py-3">
              <div className="text-[11px] text-[#8B9BB0]">{t.unattributedGapLabel}</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-3 font-mono-num">
                <span
                  className={`inline-flex items-baseline gap-1 text-base font-bold ${
                    attribution.unattributedShares === 0 ? 'text-[#4dcd5e]' : 'text-[#f5a623]'
                  }`}
                >
                  <span dir="ltr" className="tabular-nums">
                    {attribution.unattributedShares}
                  </span>
                  <span>{t.sharesWord}</span>
                </span>
                <span className="text-[11px] text-[#8B9BB0]">
                  <span dir="ltr" className="tabular-nums">
                    ({bundle.scanStatus.attributedPostsCount}/{posts.length})
                  </span>{' '}
                  {t.scannedLabel}
                </span>
              </div>
            </div>
          </div>

          {/* Attributed Posts Rows */}
          {attribution.contributions.length > 0 ? (
            <div className="divide-y divide-white/[0.06]">
              {attribution.contributions.slice(0, ledgerLimit).map((item) => {
                const sourceLabel =
                  item.source === 'message_stats'
                    ? t.sourceMessageStats
                    : item.source === 'snapshot_delta'
                      ? t.sourceSnapshotDelta
                      : t.sourcePublicForward;
                const displayTitle = getPostDisplayTitle(item.post, lang);
                const contributionPct =
                  item.sharesOnDate > 0 ? item.shareContributionPct : item.viewContributionPct;

                return (
                  <button
                    key={item.post.key}
                    type="button"
                    onClick={() => onOpenPost(item.post)}
                    className="w-full flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-3.5 text-start hover:bg-white/[0.03] transition-colors cursor-pointer"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#7f91a4] font-mono-num">
                        <span dir="ltr">#{item.post.primaryId}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatCalendarDate(item.post.date, lang, calendarMode)}</span>
                        {item.post.isAlbum && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 text-[#5eb5f7]">
                              <Layers className="w-3 h-3" aria-hidden="true" />
                              {t.albumLabel} ({item.post.albumChildren.length})
                            </span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="text-[#5eb5f7]">{sourceLabel}</span>
                      </div>

                      <div className="flex items-center gap-2.5">
                        {item.post.mediaMeta?.thumbUrl && (
                          <img
                            src={item.post.mediaMeta.thumbUrl}
                            alt=""
                            loading="lazy"
                            className="w-7 h-7 rounded-md object-cover border border-white/10 shrink-0"
                          />
                        )}
                        <div className="text-[13px] font-medium text-[#f5f7fa] truncate" title={displayTitle}>
                          {displayTitle}
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5 pt-0.5">
                        <div className="h-1 flex-1 max-w-[160px] rounded-full bg-white/[0.08] overflow-hidden" dir="ltr">
                          <div
                            className="h-full rounded-full bg-[#f5a623]"
                            style={{
                              width: `${Math.max(4, contributionPct)}%`,
                            }}
                          />
                        </div>
                        <span className="text-[11px] text-[#8B9BB0]">
                          <span dir="ltr" className="font-mono-num tabular-nums">
                            {contributionPct}%
                          </span>{' '}
                          {item.sharesOnDate > 0 ? t.ofSharesLabel : t.ofViewsLabel}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-4 shrink-0">
                      <div className="text-end font-mono-num">
                        <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs font-semibold text-[#f5a623]">
                          <span className="inline-flex items-baseline gap-1">
                            <span dir="ltr" className="tabular-nums">
                              +{item.sharesOnDate}
                            </span>
                            <span>{t.sharesWord}</span>
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-baseline gap-1">
                            <span dir="ltr" className="tabular-nums">
                              {item.viewsOnDate.toLocaleString('en-US')}
                            </span>
                            <span>{t.viewsWord}</span>
                          </span>
                        </div>
                        <div className="flex items-center justify-end gap-1.5 text-[11px] text-[#8B9BB0]">
                          <span className="inline-flex items-baseline gap-1">
                            <span>{t.publicShort}</span>
                            <span dir="ltr" className="tabular-nums">
                              {item.post.publicSharesCount}
                            </span>
                          </span>
                          <span aria-hidden="true">/</span>
                          <span className="inline-flex items-baseline gap-1">
                            <span>{t.privateShort}</span>
                            <span dir="ltr" className="tabular-nums">
                              {item.post.privateSharesCount}
                            </span>
                          </span>
                        </div>
                      </div>
                      <ArrowUpRight className="w-4 h-4 text-[#8596AA] rtl:-scale-x-100" aria-hidden="true" />
                    </div>
                  </button>
                );
              })}
              {attribution.contributions.length > ledgerLimit && (
                <div className="p-3 bg-[#0B0F14]/40 flex justify-center">
                  <button
                    type="button"
                    onClick={() => setLedgerLimit((prev) => prev + ATTRIBUTION_PAGE_SIZE)}
                    className="rounded-lg border border-white/10 bg-[#11161D] px-4 py-1.5 text-xs font-medium text-[#5EC2F6] hover:bg-white/[0.06] transition-colors cursor-pointer"
                  >
                    {lang === 'fa'
                      ? `نمایش بیشتر (${attribution.contributions.length - ledgerLimit} مورد دیگر)`
                      : `Show more (${attribution.contributions.length - ledgerLimit} remaining)`}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="px-5 py-5 text-xs text-[#7f91a4]">
              {t.noAttributionForDateMsg}
            </div>
          )}

          {/* Public Reposts on Selected Date */}
          {attribution.publicForwardsOnDate.length > 0 && (
            <div className="border-t border-white/[0.06]">
              <div className="px-5 py-2.5 text-[12px] font-semibold text-[#5eb5f7] bg-[#111923]/30">
                {t.publicRepostsOnDateTitle}
              </div>
              <div className="divide-y divide-white/[0.06]">
                {attribution.publicForwardsOnDate.map(({ post, forward }) => (
                  <button
                    key={`${post.key}-${forward.channelId}-${forward.messageId}`}
                    type="button"
                    onClick={() => onOpenPost(post)}
                    className="w-full flex items-center justify-between gap-3 px-5 py-3 text-start hover:bg-white/[0.03] transition-colors cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div
                        className="text-xs font-semibold text-[#f5f7fa] truncate"
                        title={
                          forward.channelUsername
                            ? `${forward.channelTitle} @${forward.channelUsername}`
                            : forward.channelTitle
                        }
                      >
                        {forward.channelTitle}
                        {forward.channelUsername && (
                          <span dir="ltr" className="inline-block text-[#5eb5f7] font-mono-num ms-1.5">
                            @{forward.channelUsername}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#8B9BB0] truncate mt-0.5 font-mono-num">
                        #{post.primaryId} · {forward.views.toLocaleString('en-US')} {t.viewsWord}
                      </div>
                    </div>
                    <ArrowUpRight className="w-3.5 h-3.5 text-[#8596AA] shrink-0" aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Secondary Growth & Followers Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {overview.growthGraph && (
          <TelegramTimeChart
            graph={overview.growthGraph}
            lang={lang}
            calendarMode={calendarMode}
            titleOverride={t.growthTitle}
            height={210}
            showRangeSlider={false}
          />
        )}
        {overview.followersGraph && (
          <TelegramTimeChart
            graph={overview.followersGraph}
            lang={lang}
            calendarMode={calendarMode}
            titleOverride={t.followersTitle}
            height={210}
            showRangeSlider={false}
          />
        )}
      </div>
    </div>
  );
});

OverviewTab.displayName = 'OverviewTab';
