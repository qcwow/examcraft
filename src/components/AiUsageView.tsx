import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  Coins,
  Download,
  RefreshCw,
  Shield,
  Sliders,
  Users,
  AlertTriangle,
  Plus,
  Trash2,
  Check,
  X,
  Clock,
  Layers,
  ChevronRight,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatCurrencyAmount, formatMultiCurrencyText } from '../shared/utils/currency';

interface AiUsageViewProps {
  isAdmin: boolean;
}

interface QuotaConfig {
  userId: string;
  dailyTokenLimit: number | null;
  monthlyTokenLimit: number | null;
  dailyCostLimit: number | null;
  monthlyCostLimit: number | null;
  dailyCostLimitUsd?: number | null;
  monthlyCostLimitUsd?: number | null;
  allowBatchGenerate: boolean;
  allowFullMockAi: boolean;
  allowHighCostModel: boolean;
  allowDeepSeek?: boolean;
  allowGemini?: boolean;
  deepseekDailyTokenLimit?: number | null;
  deepseekMonthlyTokenLimit?: number | null;
  geminiDailyTokenLimit?: number | null;
  geminiMonthlyTokenLimit?: number | null;
}

interface ProviderBreakdownItem {
  provider: string;
  label: string;
  calls: number;
  failedCalls: number;
  unknownCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitTokens: number;
  reasoningTokens: number;
  costByCurrency: Record<string, number>;
}

interface QuotaWarning {
  metric: string;
  level: 80 | 90 | 100;
  percent: number;
  message: string;
}

interface ProviderCostMatrixRow {
  provider: string;
  label: string;
  currency: string;
  todayCost: number;
  monthCost: number;
  allTimeCost: number;
  todayTokens: number;
  monthTokens: number;
  allTimeTokens: number;
  todayCalls: number;
  monthCalls: number;
  allTimeCalls: number;
  todayUnknownCalls: number;
  monthUnknownCalls: number;
  allTimeUnknownCalls: number;
}

interface QuotaStatus {
  quota: QuotaConfig;
  todayTokens: number;
  todayCost: number;
  todayCostUsd?: number;
  todayCostByCurrency?: Record<string, number>;
  monthTokens: number;
  monthCost: number;
  monthCostUsd?: number;
  monthCostByCurrency?: Record<string, number>;
  remainingDailyTokens: number | null;
  remainingMonthlyTokens: number | null;
  remainingDailyCost: number | null;
  remainingMonthlyCost: number | null;
  remainingDailyCostUsd?: number | null;
  remainingMonthlyCostUsd?: number | null;
  remainingCostByCurrency?: {
    CNY: { daily: number | null; monthly: number | null };
    USD: { daily: number | null; monthly: number | null };
  };
  warnings: QuotaWarning[];
  isBlocked: boolean;
}

interface UsageLogItem {
  id: string;
  userId: string | null;
  username: string;
  displayName: string;
  provider: string;
  model: string;
  feature: string;
  featureLabel: string;
  courseName: string | null;
  isStream: boolean;
  attemptNo: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  reasoningTokens: number | null;
  estimatedCost: number | null;
  currency: string;
  pricingSnapshot: Record<string, unknown>;
  usageSource: string;
  status: string;
  errorMessage: string;
  durationMs: number;
  shanghaiDate: string;
  createdAt: string;
}

interface ModelPricingItem {
  id: string;
  modelPattern: string;
  provider: string;
  currency: string;
  cacheHitPer1M: number;
  cacheMissPer1M: number;
  outputPer1M: number;
  isHighCost: boolean;
  effectiveFrom: string;
  notes: string;
  updatedAt: string;
}

interface AdminOverviewData {
  timezone: string;
  kpi: {
    todayTokens: number;
    todayCost: number;
    todayCostByCurrency?: Record<string, number>;
    todayCalls: number;
    monthTokens: number;
    monthCost: number;
    monthCostByCurrency?: Record<string, number>;
    monthCalls: number;
    allTimeTokens: number;
    allTimeCost: number;
    allTimeCostByCurrency?: Record<string, number>;
    allTimeCalls: number;
    providerCostMatrix?: ProviderCostMatrixRow[];
  };
  filteredSummary: {
    totalCalls: number;
    confirmedCalls: number;
    unknownUsageCalls: number;
    estimatedCalls: number;
    failedCalls: number;
    unpricedCalls: number;
    activeUsers: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    reasoningTokens: number;
    cacheHitRate: number;
    estimatedCost: number;
    costByCurrency?: Record<string, number>;
  };
  byProvider?: ProviderBreakdownItem[];
  usersBreakdown: Array<{
    userId: string;
    username: string;
    displayName: string;
    role: string;
    calls: number;
    failedCalls: number;
    unknownCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    deepseekTokens?: number;
    geminiTokens?: number;
    cacheHitTokens: number;
    estimatedCost: number;
    costByCurrency?: Record<string, number>;
    deepseekCostByCurrency?: Record<string, number>;
    geminiCostByCurrency?: Record<string, number>;
    tokenSharePercent: number;
    costSharePercent: number;
    avgCostPerCall: number;
    lastUsedAt: string;
    quota: QuotaConfig | null;
  }>;
  dailyTrend: Array<{
    date: string;
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    deepseekTokens?: number;
    geminiTokens?: number;
    cacheHitTokens: number;
    estimatedCost: number;
  }>;
  byFeature: Array<{ feature: string; label: string; calls: number; totalTokens: number; estimatedCost: number; costByCurrency?: Record<string, number> }>;
  byCourse: Array<{ courseId: string; courseName: string; calls: number; totalTokens: number; estimatedCost: number; costByCurrency?: Record<string, number> }>;
  byModel: Array<{ provider?: string; model: string; currency?: string; calls: number; totalTokens: number; estimatedCost: number }>;
  recentLogs: UsageLogItem[];
  filterOptions: {
    users: Array<{ id: string; username: string; display_name: string; role: string }>;
    courses: Array<{ id: string; name: string }>;
    providers?: Array<{ key: string; label: string }>;
    models: string[];
    features: Array<{ key: string; label: string }>;
  };
}

interface PersonalUsageData {
  timezone: string;
  todayDate: string;
  thisMonth: string;
  today: {
    calls: number;
    unknownCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheHitTokens: number;
    estimatedCost: number;
    costByCurrency?: Record<string, number>;
    byProvider?: ProviderBreakdownItem[];
  };
  month: {
    calls: number;
    unknownCalls: number;
    totalTokens: number;
    estimatedCost: number;
    costByCurrency?: Record<string, number>;
    byProvider?: ProviderBreakdownItem[];
  };
  allTime: {
    calls: number;
    unknownCalls: number;
    totalTokens: number;
    estimatedCost: number;
    costByCurrency?: Record<string, number>;
  };
  providerCostMatrix?: ProviderCostMatrixRow[];
  quotaStatus: QuotaStatus;
  byFeature: Array<{
    feature: string;
    label: string;
    calls: number;
    unknownCalls?: number;
    totalTokens: number;
    estimatedCost: number;
    costByCurrency?: Record<string, number>;
  }>;
  dailyTrend: Array<{ date: string; calls: number; totalTokens: number; estimatedCost: number }>;
  recentLogs: UsageLogItem[];
}

interface AdminUserDetailData {
  user: { id: string; username: string; displayName: string; role: string };
  summary: {
    calls: number;
    failedCalls: number;
    unknownCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheHitTokens: number;
    estimatedCost: number;
    avgCostPerCall: number;
  };
  quotaStatus: QuotaStatus | null;
  dailyTrend: Array<{ date: string; calls: number; totalTokens: number; estimatedCost: number }>;
  byCourse: Array<{ courseId: string; courseName: string; calls: number; totalTokens: number; estimatedCost: number }>;
  byFeature: Array<{ feature: string; label: string; calls: number; totalTokens: number; estimatedCost: number }>;
  byModel: Array<{ model: string; calls: number; totalTokens: number; estimatedCost: number }>;
  logs: UsageLogItem[];
}

function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined) return '未知';
  return Number(n).toLocaleString('zh-CN');
}

function fmtCost(c: number | null | undefined, currency = 'CNY'): string {
  return formatCurrencyAmount(c, currency, { precision: 4, unknownLabel: '费用未知' });
}

/** Formats multi-currency costs separately (CNY & USD are NEVER naively summed). */
function fmtMultiCurrency(map?: Record<string, number>, fallbackCost?: number, unknownCalls = 0): string {
  if (map && Object.keys(map).length > 0) {
    return formatMultiCurrencyText(map, { precision: 4, unknownCalls });
  }
  if (unknownCalls > 0 && (!fallbackCost || fallbackCost === 0)) return '费用未知';
  return fmtCost(fallbackCost ?? 0, 'CNY');
}

const ProviderCostTable: React.FC<{
  title: string;
  rows: ProviderCostMatrixRow[];
  showAllTime?: boolean;
}> = ({ title, rows, showAllTime = true }) => {
  const renderCell = (amount: number, currency: string, unknownCalls: number) => {
    if (amount === 0 && unknownCalls > 0) {
      return <span className="text-amber-700 font-semibold">费用未知</span>;
    }
    return (
      <span className="font-mono font-bold text-slate-900">
        {formatCurrencyAmount(amount, currency, { precision: 4 })}
        {unknownCalls > 0 && (
          <span className="ml-1 text-[10px] font-normal text-amber-600" title={`含 ${unknownCalls} 次用量未知请求`}>
            (+{unknownCalls}未知)
          </span>
        )}
      </span>
    );
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-xs font-extrabold text-slate-800">{title}</span>
        <span className="text-[10px] font-semibold text-slate-400">按供应商独立币种计费</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-100 text-[11px] text-slate-500">
              <th className="py-1.5 pr-3 text-left font-semibold">模型供应商</th>
              <th className="py-1.5 px-2 text-right font-semibold">今日费用</th>
              <th className="py-1.5 px-2 text-right font-semibold">本月费用</th>
              {showAllTime && <th className="py-1.5 pl-2 text-right font-semibold">累计费用</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={`${r.provider}-${r.currency}`}>
                <td className="py-2 pr-3 font-bold text-slate-800 whitespace-nowrap">
                  <span>{r.label}</span>
                  <span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-slate-500">
                    {r.currency}
                  </span>
                </td>
                <td className="py-2 px-2 text-right whitespace-nowrap">
                  {renderCell(r.todayCost, r.currency, r.todayUnknownCalls)}
                </td>
                <td className="py-2 px-2 text-right whitespace-nowrap">
                  {renderCell(r.monthCost, r.currency, r.monthUnknownCalls)}
                </td>
                {showAllTime && (
                  <td className="py-2 pl-2 text-right whitespace-nowrap">
                    {renderCell(r.allTimeCost, r.currency, r.allTimeUnknownCalls)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const MiniTrendSvg: React.FC<{
  data: Array<{ date: string; value: number; secondary?: number }>;
  color: string;
  labelFormatter: (v: number) => string;
  emptyText?: string;
}> = ({ data, color, labelFormatter, emptyText = '当前筛选范围内暂无调用记录' }) => {
  if (!data || data.length === 0) {
    return (
      <div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-slate-200 text-xs text-slate-400">
        {emptyText}
      </div>
    );
  }
  const width = 560;
  const height = 160;
  const padX = 36;
  const padY = 18;
  const maxVal = Math.max(...data.map((d) => d.value), 0.00001);
  const stepX = data.length > 1 ? (width - padX * 2) / (data.length - 1) : 0;

  const points = data.map((d, idx) => {
    const x = data.length > 1 ? padX + idx * stepX : width / 2;
    const y = height - padY - (d.value / maxVal) * (height - padY * 2);
    return { x, y, ...d };
  });

  const lineD = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const areaD = `${lineD} L ${points[points.length - 1].x.toFixed(1)} ${height - padY} L ${points[0].x.toFixed(1)} ${height - padY} Z`;

  return (
    <div className="w-full overflow-x-auto">
      <svg viewBox={`0 0 ${width} ${height + 16}`} className="w-full h-44">
        <defs>
          <linearGradient id={`grad-${color.replace('#', '')}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.25" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0, 0.5, 1].map((ratio) => {
          const y = height - padY - ratio * (height - padY * 2);
          return (
            <g key={ratio}>
              <line x1={padX} y1={y} x2={width - padX} y2={y} stroke="#e2e8f0" strokeDasharray="3 3" />
              <text x={4} y={y + 3} fontSize="9" fill="#94a3b8">
                {labelFormatter(maxVal * ratio)}
              </text>
            </g>
          );
        })}
        {points.length > 1 && <path d={areaD} fill={`url(#grad-${color.replace('#', '')})`} />}
        {points.length > 1 && <path d={lineD} fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />}
        {points.map((p, i) => (
          <g key={p.date}>
            <circle cx={p.x} cy={p.y} r="3.5" fill="#fff" stroke={color} strokeWidth="2">
              <title>{`${p.date}: ${labelFormatter(p.value)}`}</title>
            </circle>
            {(data.length <= 10 || i === 0 || i === data.length - 1 || i % Math.ceil(data.length / 6) === 0) && (
              <text x={p.x} y={height + 8} textAnchor="middle" fontSize="9" fill="#64748b">
                {p.date.slice(5)}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
};

export const AiUsageView: React.FC<AiUsageViewProps> = ({ isAdmin }) => {
  const [subTab, setSubTab] = useState<'overview' | 'users' | 'pricing' | 'quotas' | 'me'>(
    isAdmin ? 'overview' : 'me'
  );
  const [loading, setLoading] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  // Admin filters
  const [range, setRange] = useState('30d');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [filterUserId, setFilterUserId] = useState('all');
  const [filterCourseId, setFilterCourseId] = useState('all');
  const [filterProvider, setFilterProvider] = useState('all');
  const [filterModel, setFilterModel] = useState('all');
  const [filterFeature, setFilterFeature] = useState('all');
  const [sortBy, setSortBy] = useState<'totalTokens' | 'estimatedCost' | 'calls'>('totalTokens');

  const [overview, setOverview] = useState<AdminOverviewData | null>(null);
  const [personal, setPersonal] = useState<PersonalUsageData | null>(null);
  const [pricings, setPricings] = useState<ModelPricingItem[]>([]);
  const [quotas, setQuotas] = useState<Array<{ userId: string; username: string; displayName: string; role: string } & QuotaStatus>>([]);
  const [drillUser, setDrillUser] = useState<AdminUserDetailData | null>(null);
  const [loadingDrill, setLoadingDrill] = useState(false);

  // Pricing form
  const [pPattern, setPPattern] = useState('');
  const [pProvider, setPProvider] = useState('deepseek');
  const [pCurrency, setPCurrency] = useState('CNY');
  const [pHit, setPHit] = useState('0.2');
  const [pMiss, setPMiss] = useState('2.0');
  const [pOut, setPOut] = useState('3.0');
  const [pHighCost, setPHighCost] = useState(false);
  const [pNotes, setPNotes] = useState('');
  const [savingPrice, setSavingPrice] = useState(false);

  // Quota edit drafts
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, Record<string, string | boolean>>>({});
  const [savingQuotaId, setSavingQuotaId] = useState<string | null>(null);
  const [toast, setToast] = useState('');

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2600);
  };

  const queryString = useMemo(() => {
    const p = new URLSearchParams();
    p.set('range', range);
    if (range === 'custom' && startDate) p.set('startDate', startDate);
    if (range === 'custom' && endDate) p.set('endDate', endDate);
    if (filterUserId !== 'all') p.set('userId', filterUserId);
    if (filterCourseId !== 'all') p.set('courseId', filterCourseId);
    if (filterProvider !== 'all') p.set('provider', filterProvider);
    if (filterModel !== 'all') p.set('model', filterModel);
    if (filterFeature !== 'all') p.set('feature', filterFeature);
    p.set('sortBy', sortBy);
    return p.toString();
  }, [range, startDate, endDate, filterUserId, filterCourseId, filterProvider, filterModel, filterFeature, sortBy]);

  const loadPersonal = async () => {
    setLoading(true);
    setErrMsg('');
    try {
      const data = await api.get<PersonalUsageData>('/api/ai-usage/me');
      setPersonal(data);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadAdminOverview = async () => {
    setLoading(true);
    setErrMsg('');
    try {
      const data = await api.get<AdminOverviewData>(`/api/ai-usage/admin/overview?${queryString}`);
      setOverview(data);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadPricing = async () => {
    setLoading(true);
    try {
      const res = await api.get<{ items: ModelPricingItem[] }>('/api/ai-usage/admin/pricing');
      setPricings(res.items || []);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadQuotas = async () => {
    setLoading(true);
    try {
      const res = await api.get<{ items: Array<{ userId: string; username: string; displayName: string; role: string } & QuotaStatus> }>(
        '/api/ai-usage/admin/quotas'
      );
      setQuotas(res.items || []);
      const drafts: Record<string, Record<string, string | boolean>> = {};
      for (const item of res.items || []) {
        drafts[item.userId] = {
          dailyTokenLimit: item.quota.dailyTokenLimit !== null ? String(item.quota.dailyTokenLimit) : '',
          monthlyTokenLimit: item.quota.monthlyTokenLimit !== null ? String(item.quota.monthlyTokenLimit) : '',
          dailyCostLimit: item.quota.dailyCostLimit !== null ? String(item.quota.dailyCostLimit) : '',
          monthlyCostLimit: item.quota.monthlyCostLimit !== null ? String(item.quota.monthlyCostLimit) : '',
          dailyCostLimitUsd:
            item.quota.dailyCostLimitUsd !== null && item.quota.dailyCostLimitUsd !== undefined
              ? String(item.quota.dailyCostLimitUsd)
              : '',
          monthlyCostLimitUsd:
            item.quota.monthlyCostLimitUsd !== null && item.quota.monthlyCostLimitUsd !== undefined
              ? String(item.quota.monthlyCostLimitUsd)
              : '',
          allowBatchGenerate: item.quota.allowBatchGenerate,
          allowFullMockAi: item.quota.allowFullMockAi,
          allowHighCostModel: item.quota.allowHighCostModel,
          allowDeepSeek: item.quota.allowDeepSeek !== false,
          allowGemini: item.quota.allowGemini !== false,
          deepseekDailyTokenLimit:
            item.quota.deepseekDailyTokenLimit !== null && item.quota.deepseekDailyTokenLimit !== undefined
              ? String(item.quota.deepseekDailyTokenLimit)
              : '',
          deepseekMonthlyTokenLimit:
            item.quota.deepseekMonthlyTokenLimit !== null && item.quota.deepseekMonthlyTokenLimit !== undefined
              ? String(item.quota.deepseekMonthlyTokenLimit)
              : '',
          geminiDailyTokenLimit:
            item.quota.geminiDailyTokenLimit !== null && item.quota.geminiDailyTokenLimit !== undefined
              ? String(item.quota.geminiDailyTokenLimit)
              : '',
          geminiMonthlyTokenLimit:
            item.quota.geminiMonthlyTokenLimit !== null && item.quota.geminiMonthlyTokenLimit !== undefined
              ? String(item.quota.geminiMonthlyTokenLimit)
              : '',
        };
      }
      setQuotaDrafts(drafts);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const openUserDrill = async (userId: string) => {
    setLoadingDrill(true);
    try {
      const p = new URLSearchParams({ range });
      if (range === 'custom' && startDate) p.set('startDate', startDate);
      if (range === 'custom' && endDate) p.set('endDate', endDate);
      const data = await api.get<AdminUserDetailData>(`/api/ai-usage/admin/user/${encodeURIComponent(userId)}?${p.toString()}`);
      setDrillUser(data);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setLoadingDrill(false);
    }
  };

  useEffect(() => {
    if (!isAdmin || subTab === 'me') {
      void loadPersonal();
    } else if (subTab === 'overview' || subTab === 'users') {
      void loadAdminOverview();
    } else if (subTab === 'pricing') {
      void loadPricing();
    } else if (subTab === 'quotas') {
      void loadQuotas();
    }
  }, [isAdmin, subTab, queryString]);

  const handleSavePricing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pPattern.trim()) return;
    setSavingPrice(true);
    try {
      const res = await api.put<{ items: ModelPricingItem[] }>('/api/ai-usage/admin/pricing', {
        modelPattern: pPattern.trim(),
        provider: pProvider.trim() || 'deepseek',
        currency: pCurrency,
        cacheHitPer1M: Number(pHit),
        cacheMissPer1M: Number(pMiss),
        outputPer1M: Number(pOut),
        isHighCost: pHighCost,
        notes: pNotes.trim(),
      });
      setPricings(res.items || []);
      setPPattern('');
      setPNotes('');
      showToast('模型单价已保存（仅影响未来新请求，历史账单快照保持不变）');
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setSavingPrice(false);
    }
  };

  const handleSaveQuota = async (userId: string) => {
    const d = quotaDrafts[userId];
    if (!d) return;
    setSavingQuotaId(userId);
    try {
      await api.put(`/api/ai-usage/admin/quotas/${encodeURIComponent(userId)}`, {
        dailyTokenLimit: d.dailyTokenLimit === '' ? null : Number(d.dailyTokenLimit),
        monthlyTokenLimit: d.monthlyTokenLimit === '' ? null : Number(d.monthlyTokenLimit),
        dailyCostLimit: d.dailyCostLimit === '' ? null : Number(d.dailyCostLimit),
        monthlyCostLimit: d.monthlyCostLimit === '' ? null : Number(d.monthlyCostLimit),
        dailyCostLimitUsd: d.dailyCostLimitUsd === '' ? null : Number(d.dailyCostLimitUsd),
        monthlyCostLimitUsd: d.monthlyCostLimitUsd === '' ? null : Number(d.monthlyCostLimitUsd),
        allowBatchGenerate: Boolean(d.allowBatchGenerate),
        allowFullMockAi: Boolean(d.allowFullMockAi),
        allowHighCostModel: Boolean(d.allowHighCostModel),
        allowDeepSeek: d.allowDeepSeek !== false,
        allowGemini: d.allowGemini !== false,
        deepseekDailyTokenLimit: d.deepseekDailyTokenLimit === '' ? null : Number(d.deepseekDailyTokenLimit),
        deepseekMonthlyTokenLimit: d.deepseekMonthlyTokenLimit === '' ? null : Number(d.deepseekMonthlyTokenLimit),
        geminiDailyTokenLimit: d.geminiDailyTokenLimit === '' ? null : Number(d.geminiDailyTokenLimit),
        geminiMonthlyTokenLimit: d.geminiMonthlyTokenLimit === '' ? null : Number(d.geminiMonthlyTokenLimit),
      });
      showToast('用户 AI 额度与权限已更新');
      await loadQuotas();
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setSavingQuotaId(null);
    }
  };

  const renderPersonalSection = () => {
    if (!personal) {
      return <div className="py-12 text-center text-sm text-slate-400">正在加载个人 AI 用量统计...</div>;
    }
    const qs = personal.quotaStatus;
    return (
      <div className="space-y-5">
        {qs.warnings.length > 0 && (
          <div className="space-y-2">
            {qs.warnings.map((w, i) => (
              <div
                key={i}
                className={`flex items-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-semibold ${
                  w.level === 100
                    ? 'border-rose-200 bg-rose-50 text-rose-700'
                    : w.level === 90
                    ? 'border-amber-200 bg-amber-50 text-amber-700'
                    : 'border-sky-200 bg-sky-50 text-sky-700'
                }`}
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{w.message}</span>
              </div>
            ))}
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-semibold text-slate-500">今日已用 Token（{personal.todayDate}）</div>
            <div className="mt-1.5 text-2xl font-extrabold text-slate-900">{fmtNum(personal.today.totalTokens)}</div>
            <div className="mt-1 text-[11px] text-slate-500">
              调用 {personal.today.calls} 次 · 缓存命中 {fmtNum(personal.today.cacheHitTokens)}
              {qs.remainingDailyTokens !== null && ` · 剩余 ${fmtNum(qs.remainingDailyTokens)}`}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-semibold text-slate-500">本月已用 Token（{personal.thisMonth}）</div>
            <div className="mt-1.5 text-2xl font-extrabold text-indigo-700">{fmtNum(personal.month.totalTokens)}</div>
            <div className="mt-1 text-[11px] text-slate-500">
              调用 {personal.month.calls} 次
              {qs.remainingMonthlyTokens !== null ? ` · 剩余 ${fmtNum(qs.remainingMonthlyTokens)}` : ' · 未设上限'}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <div className="text-xs font-semibold text-slate-500">个人费用剩余额度（分币种）</div>
            <div className="mt-2 space-y-1.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-600">人民币 (CNY)</span>
                <span className="font-mono text-slate-800">
                  日余 {qs.remainingDailyCost !== null ? fmtCost(qs.remainingDailyCost, 'CNY') : '不限'} · 月余{' '}
                  {qs.remainingMonthlyCost !== null ? fmtCost(qs.remainingMonthlyCost, 'CNY') : '不限'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-600">美元 (USD)</span>
                <span className="font-mono text-slate-800">
                  日余 {qs.remainingDailyCostUsd !== null && qs.remainingDailyCostUsd !== undefined ? fmtCost(qs.remainingDailyCostUsd, 'USD') : '不限'} · 月余{' '}
                  {qs.remainingMonthlyCostUsd !== null && qs.remainingMonthlyCostUsd !== undefined ? fmtCost(qs.remainingMonthlyCostUsd, 'USD') : '不限'}
                </span>
              </div>
            </div>
          </div>
        </div>

        <ProviderCostTable
          title="我的预估费用明细（分供应商 · 分周期）"
          rows={personal.providerCostMatrix || []}
        />

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <h3 className="mb-3 text-sm font-bold text-slate-800">近 14 天我的每日 Token 趋势（Asia/Shanghai）</h3>
            <MiniTrendSvg
              data={personal.dailyTrend.map((d) => ({ date: d.date, value: d.totalTokens }))}
              color="#4f46e5"
              labelFormatter={(v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)))}
            />
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <h3 className="mb-3 text-sm font-bold text-slate-800">本月按功能消耗分布</h3>
            {personal.byFeature.length === 0 ? (
              <div className="flex h-44 items-center justify-center text-xs text-slate-400">本月暂无 AI 调用记录</div>
            ) : (
              <div className="space-y-2.5">
                {personal.byFeature.map((f) => {
                  const maxT = Math.max(...personal.byFeature.map((x) => x.totalTokens), 1);
                  const pct = Math.round((f.totalTokens / maxT) * 100);
                  return (
                    <div key={f.feature} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-700">{f.label}</span>
                        <span className="text-slate-500">
                          {fmtNum(f.totalTokens)} Tokens · {fmtMultiCurrency(f.costByCurrency, f.estimatedCost, f.unknownCalls || 0)} ({f.calls}次)
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                        <div className="h-full rounded-full bg-indigo-500" style={{ width: `${Math.max(4, pct)}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <h3 className="mb-3 text-sm font-bold text-slate-800">最近 50 次个人 AI 调用明细</h3>
          {personal.recentLogs.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">暂无 AI 调用记录（不统计离线刷题与缓存命中）</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3">时间</th>
                    <th className="py-2 pr-3">功能</th>
                    <th className="py-2 pr-3">模型</th>
                    <th className="py-2 pr-3">输入/输出/总计</th>
                    <th className="py-2 pr-3">缓存命中</th>
                    <th className="py-2 pr-3">预估费用</th>
                    <th className="py-2">状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {personal.recentLogs.map((l) => (
                    <tr key={l.id} className="hover:bg-slate-50">
                      <td className="py-2 pr-3 whitespace-nowrap text-slate-500">{l.createdAt.slice(0, 19).replace('T', ' ')}</td>
                      <td className="py-2 pr-3 font-medium text-slate-800">{l.featureLabel}</td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-slate-600">{l.model}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">
                        {l.usageSource === 'provider_usage' ? (
                          <span>
                            {fmtNum(l.promptTokens)} / {fmtNum(l.completionTokens)} / <b>{fmtNum(l.totalTokens)}</b>
                          </span>
                        ) : (
                          <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">用量未知</span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-slate-500">{l.cacheHitTokens !== null ? fmtNum(l.cacheHitTokens) : '-'}</td>
                      <td className="py-2 pr-3 font-semibold text-emerald-700">{fmtCost(l.estimatedCost, l.currency)}</td>
                      <td className="py-2">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            l.status === 'success'
                              ? 'bg-emerald-50 text-emerald-700'
                              : l.status === 'aborted'
                              ? 'bg-slate-100 text-slate-600'
                              : 'bg-rose-50 text-rose-700'
                          }`}
                        >
                          {l.status === 'success' ? '成功' : l.status === 'aborted' ? '已停止' : l.status === 'timeout' ? '超时' : '失败'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
        <div>
          <div className="flex items-center gap-2">
            <Coins className="h-5 w-5 text-indigo-600" />
            <h1 className="text-lg font-extrabold text-slate-900">
              {isAdmin ? 'AI 用量与费用管理中心（管理员）' : '我的 AI Token 用量与额度'}
            </h1>
            <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-bold text-indigo-700">
              Asia/Shanghai · 本地独立计量
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            基于上游 API 响应真实返回的 usage 字段独立持久化记账（不依赖官网后台余额）；费用为按管理员配置单价计算的<strong>系统内部预估费用</strong>，非官方账单。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && (
            <a
              href={`/api/ai-usage/admin/export.csv?${queryString}`}
              download
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" /> 导出 CSV
            </a>
          )}
          <button
            onClick={() => {
              if (!isAdmin || subTab === 'me') void loadPersonal();
              else if (subTab === 'pricing') void loadPricing();
              else if (subTab === 'quotas') void loadQuotas();
              else void loadAdminOverview();
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新数据
          </button>
        </div>
      </div>

      {toast && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-700">
          {toast}
        </div>
      )}
      {errMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-semibold text-rose-700">
          {errMsg}
        </div>
      )}

      {/* Sub-navigation for Admin */}
      {isAdmin && (
        <div className="flex flex-wrap gap-1.5 rounded-2xl border border-slate-200 bg-slate-50 p-1.5">
          {[
            { id: 'overview', label: '全局用量概览与图表', icon: BarChart3 },
            { id: 'users', label: '分账号统计与单次明细', icon: Users },
            { id: 'pricing', label: '模型计费单价配置', icon: Coins },
            { id: 'quotas', label: '用户额度与权限控制', icon: Shield },
            { id: 'me', label: '我的个人用量', icon: Activity },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => {
                  setSubTab(t.id as typeof subTab);
                  setDrillUser(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold transition ${
                  subTab === t.id ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
      )}

      {/* PERSONAL TAB (Student default, Admin optional) */}
      {(!isAdmin || subTab === 'me') && renderPersonalSection()}

      {/* ADMIN OVERVIEW & USERS FILTER BAR */}
      {isAdmin && (subTab === 'overview' || subTab === 'users') && overview && (
        <>
          {/* Global KPI Row */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold text-slate-500">今日 Token 消耗</div>
              <div className="mt-1 text-xl font-extrabold text-slate-900">{fmtNum(overview.kpi.todayTokens)}</div>
              <div className="text-[11px] text-slate-400">{overview.kpi.todayCalls} 次调用</div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold text-slate-500">本月 Token 消耗</div>
              <div className="mt-1 text-xl font-extrabold text-indigo-700">{fmtNum(overview.kpi.monthTokens)}</div>
              <div className="text-[11px] text-slate-400">
                {overview.kpi.monthCalls} 次调用 · 累计 {fmtNum(overview.kpi.allTimeTokens)}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold text-slate-500">筛选期调用 / 活跃账号</div>
              <div className="mt-1 text-xl font-extrabold text-slate-900">
                {overview.filteredSummary.totalCalls} <span className="text-xs font-normal text-slate-400">次</span>
              </div>
              <div className="mt-0.5 text-xs font-semibold text-sky-700">
                活跃账号 {overview.filteredSummary.activeUsers} 人 · 失败 {overview.filteredSummary.failedCalls} 次
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold text-slate-500">缓存命中率 / 用量未知</div>
              <div className="mt-1 text-xl font-extrabold text-emerald-700">{overview.filteredSummary.cacheHitRate}%</div>
              <div className="text-[11px] text-amber-700 font-semibold">
                用量未知：{overview.filteredSummary.unknownUsageCalls} 次
              </div>
            </div>
          </div>

          {overview.kpi.providerCostMatrix && (
            <ProviderCostTable
              title="全站预估费用统计（分供应商 · 分周期）"
              rows={overview.kpi.providerCostMatrix}
            />
          )}

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white p-3.5 text-xs">
            <div className="flex flex-wrap gap-1">
              {[
                { id: 'today', label: '今天' },
                { id: 'yesterday', label: '昨天' },
                { id: '7d', label: '近7天' },
                { id: '30d', label: '近30天' },
                { id: 'this_month', label: '本月' },
                { id: 'all', label: '全部' },
                { id: 'custom', label: '自定义' },
              ].map((r) => (
                <button
                  key={r.id}
                  onClick={() => setRange(r.id)}
                  className={`rounded-lg px-2.5 py-1.5 font-semibold transition ${
                    range === r.id ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>

            {range === 'custom' && (
              <div className="flex items-center gap-1.5">
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="rounded-lg border border-slate-200 px-2 py-1 text-xs"
                />
                <span>至</span>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="rounded-lg border border-slate-200 px-2 py-1 text-xs"
                />
              </div>
            )}

            <select
              value={filterUserId}
              onChange={(e) => setFilterUserId(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium"
            >
              <option value="all">全部账号</option>
              <option value="system">系统任务</option>
              {overview.filterOptions.users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.display_name} (@{u.username})
                </option>
              ))}
            </select>

            <select
              value={filterCourseId}
              onChange={(e) => setFilterCourseId(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium"
            >
              <option value="all">全部课程</option>
              {overview.filterOptions.courses.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>

            <select
              value={filterFeature}
              onChange={(e) => setFilterFeature(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium"
            >
              <option value="all">全部功能</option>
              {overview.filterOptions.features.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </select>

            <select
              value={filterProvider}
              onChange={(e) => setFilterProvider(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium"
            >
              <option value="all">全部服务商</option>
              <option value="deepseek">DeepSeek</option>
              <option value="gemini">Google Gemini</option>
            </select>

            <select
              value={filterModel}
              onChange={(e) => setFilterModel(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium"
            >
              <option value="all">全部模型</option>
              {overview.filterOptions.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        </>
      )}

      {/* ADMIN OVERVIEW CHARTS */}
      {isAdmin && subTab === 'overview' && overview && (
        <div className="space-y-4">
          {/* Dual-Provider Breakdown (DeepSeek vs Google Gemini — multi-currency separated) */}
          <div className="grid gap-3 sm:grid-cols-2">
            {(['deepseek', 'gemini'] as const).map((pid) => {
              const pData = overview.byProvider?.find((x) => x.provider === pid);
              const isGemini = pid === 'gemini';
              return (
                <div
                  key={pid}
                  className={`rounded-2xl border p-4 bg-white ${
                    isGemini ? 'border-sky-200/80' : 'border-indigo-200/80'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex h-7 w-7 items-center justify-center rounded-lg text-[11px] font-black text-white ${
                          isGemini ? 'bg-sky-500' : 'bg-indigo-600'
                        }`}
                      >
                        {isGemini ? 'GM' : 'DS'}
                      </span>
                      <div>
                        <div className="text-sm font-extrabold text-slate-900">
                          {isGemini ? 'Google Gemini 消耗' : 'DeepSeek 消耗'}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          筛选期调用 {pData?.calls ?? 0} 次 · 失败 {pData?.failedCalls ?? 0} 次
                        </div>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-lg font-extrabold text-slate-900">{fmtNum(pData?.totalTokens ?? 0)}</div>
                      <div className={`text-xs font-bold ${isGemini ? 'text-sky-700' : 'text-emerald-700'}`}>
                        {fmtMultiCurrency(pData?.costByCurrency, 0)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-3 text-[11px] text-slate-500 border-t border-slate-100 pt-2">
                    <span>输入 {fmtNum(pData?.promptTokens ?? 0)}</span>
                    <span>输出 {fmtNum(pData?.completionTokens ?? 0)}</span>
                    <span>缓存命中 {fmtNum(pData?.cacheHitTokens ?? 0)}</span>
                    <span>推理 {fmtNum(pData?.reasoningTokens ?? 0)}</span>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-bold text-slate-800">每日 Token 消耗趋势</h3>
                <span className="text-[11px] text-slate-400">
                  输入 {fmtNum(overview.filteredSummary.promptTokens)} · 输出 {fmtNum(overview.filteredSummary.completionTokens)}
                </span>
              </div>
              <MiniTrendSvg
                data={overview.dailyTrend.map((d) => ({ date: d.date, value: d.totalTokens }))}
                color="#4f46e5"
                labelFormatter={(v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)))}
              />
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-bold text-slate-800">每日预估费用趋势（CNY）</h3>
                <span className="text-[11px] font-semibold text-emerald-700">
                  区间合计 {fmtCost(overview.filteredSummary.estimatedCost)}
                </span>
              </div>
              <MiniTrendSvg
                data={overview.dailyTrend.map((d) => ({ date: d.date, value: d.estimatedCost }))}
                color="#059669"
                labelFormatter={(v) => `¥${v.toFixed(3)}`}
              />
            </div>
          </div>

          {/* Input vs Output & User Comparison */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <h3 className="mb-3 text-sm font-bold text-slate-800">各用户 Token 消耗对比</h3>
              {overview.usersBreakdown.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">暂无用户消耗数据</div>
              ) : (
                <div className="space-y-3">
                  {overview.usersBreakdown.map((u) => {
                    const maxT = Math.max(...overview.usersBreakdown.map((x) => x.totalTokens), 1);
                    return (
                      <div key={u.userId} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <button
                            onClick={() => {
                              setSubTab('users');
                              void openUserDrill(u.userId);
                            }}
                            className="font-bold text-indigo-700 hover:underline"
                          >
                            {u.displayName} (@{u.username})
                          </button>
                          <span className="text-slate-600">
                            {fmtNum(u.totalTokens)} ({u.tokenSharePercent}%) · {fmtCost(u.estimatedCost)}
                          </span>
                        </div>
                        <div className="h-2.5 rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-indigo-500"
                            style={{ width: `${Math.max(3, Math.round((u.totalTokens / maxT) * 100))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-4">
              <h3 className="text-sm font-bold text-slate-800">输入 vs 输出 Token 结构对比</h3>
              {overview.filteredSummary.totalTokens === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">暂无 Token 结构数据</div>
              ) : (
                <>
                  <div className="h-5 w-full overflow-hidden rounded-full bg-slate-100 flex">
                    <div
                      className="bg-emerald-500 h-full"
                      title={`缓存命中输入: ${fmtNum(overview.filteredSummary.cacheHitTokens)}`}
                      style={{
                        width: `${(overview.filteredSummary.cacheHitTokens / Math.max(1, overview.filteredSummary.totalTokens)) * 100}%`,
                      }}
                    />
                    <div
                      className="bg-sky-500 h-full"
                      title={`非缓存输入: ${fmtNum(Math.max(0, overview.filteredSummary.promptTokens - overview.filteredSummary.cacheHitTokens))}`}
                      style={{
                        width: `${(Math.max(0, overview.filteredSummary.promptTokens - overview.filteredSummary.cacheHitTokens) / Math.max(1, overview.filteredSummary.totalTokens)) * 100}%`,
                      }}
                    />
                    <div
                      className="bg-violet-500 h-full"
                      title={`输出 Token: ${fmtNum(overview.filteredSummary.completionTokens)}`}
                      style={{
                        width: `${(overview.filteredSummary.completionTokens / Math.max(1, overview.filteredSummary.totalTokens)) * 100}%`,
                      }}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <div className="rounded-xl bg-emerald-50 p-2.5">
                      <div className="text-[11px] text-emerald-700 font-semibold">缓存命中输入</div>
                      <div className="font-extrabold text-emerald-900">{fmtNum(overview.filteredSummary.cacheHitTokens)}</div>
                    </div>
                    <div className="rounded-xl bg-sky-50 p-2.5">
                      <div className="text-[11px] text-sky-700 font-semibold">缓存未命中输入</div>
                      <div className="font-extrabold text-sky-900">
                        {fmtNum(Math.max(0, overview.filteredSummary.promptTokens - overview.filteredSummary.cacheHitTokens))}
                      </div>
                    </div>
                    <div className="rounded-xl bg-violet-50 p-2.5">
                      <div className="text-[11px] text-violet-700 font-semibold">
                        输出（含推理 {fmtNum(overview.filteredSummary.reasoningTokens)}）
                      </div>
                      <div className="font-extrabold text-violet-900">{fmtNum(overview.filteredSummary.completionTokens)}</div>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    说明：缓存命中/未命中属于输入 Token 细分，推理 Token 属于输出 Token 细分，汇总总计均严格不重复累加。
                  </p>
                </>
              )}
            </div>
          </div>

          {/* Feature & Course Distribution */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <h3 className="mb-3 text-sm font-bold text-slate-800">各功能费用与 Token 分布</h3>
              {overview.byFeature.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">暂无数据</div>
              ) : (
                <div className="space-y-2.5">
                  {overview.byFeature.map((f) => {
                    const maxVal = Math.max(...overview.byFeature.map((x) => x.totalTokens), 1);
                    return (
                      <div key={f.feature} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="font-semibold text-slate-700">{f.label}</span>
                          <span className="text-slate-500">
                            {fmtCost(f.estimatedCost)} · {fmtNum(f.totalTokens)} ({f.calls}次)
                          </span>
                        </div>
                        <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-amber-500"
                            style={{ width: `${Math.max(4, Math.round((f.totalTokens / maxVal) * 100))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <h3 className="mb-3 text-sm font-bold text-slate-800">各课程费用与 Token 分布</h3>
              {overview.byCourse.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">暂无数据</div>
              ) : (
                <div className="space-y-2.5">
                  {overview.byCourse.map((c) => {
                    const maxVal = Math.max(...overview.byCourse.map((x) => x.totalTokens), 1);
                    return (
                      <div key={c.courseId} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="font-semibold text-slate-700">{c.courseName}</span>
                          <span className="text-slate-500">
                            {fmtCost(c.estimatedCost)} · {fmtNum(c.totalTokens)} ({c.calls}次)
                          </span>
                        </div>
                        <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-teal-500"
                            style={{ width: `${Math.max(4, Math.round((c.totalTokens / maxVal) * 100))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ADMIN PER-USER TABLE & DRILL-DOWN */}
      {isAdmin && subTab === 'users' && overview && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-800">分账号 AI 消耗统计（点击任意账号查看详情）</h3>
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-500">排序：</span>
                {(
                  [
                    ['totalTokens', '按总 Token'],
                    ['estimatedCost', '按预估费用'],
                    ['calls', '按调用次数'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    onClick={() => setSortBy(k)}
                    className={`rounded-lg px-2.5 py-1 font-semibold ${
                      sortBy === k ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            {overview.usersBreakdown.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">当前筛选条件下暂无调用记录</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3">用户名</th>
                      <th className="py-2 pr-3">调用次数</th>
                      <th className="py-2 pr-3">DeepSeek Token</th>
                      <th className="py-2 pr-3">Gemini Token</th>
                      <th className="py-2 pr-3">总 Token</th>
                      <th className="py-2 pr-3">DeepSeek 预估</th>
                      <th className="py-2 pr-3">Gemini 预估</th>
                      <th className="py-2 pr-3">占比</th>
                      <th className="py-2 pr-3">最后使用时间</th>
                      <th className="py-2">明细</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {overview.usersBreakdown.map((u) => (
                      <tr
                        key={u.userId}
                        onClick={() => void openUserDrill(u.userId)}
                        className="cursor-pointer hover:bg-indigo-50/40"
                      >
                        <td className="py-2.5 pr-3">
                          <div className="font-bold text-slate-900">{u.displayName}</div>
                          <div className="text-[11px] text-slate-400">@{u.username}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <span className="font-semibold">{u.calls}</span>
                          {u.failedCalls > 0 && <span className="ml-1 text-rose-600">({u.failedCalls}失败)</span>}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-indigo-700">{fmtNum(u.deepseekTokens ?? 0)}</td>
                        <td className="py-2.5 pr-3 font-mono text-sky-700">{fmtNum(u.geminiTokens ?? 0)}</td>
                        <td className="py-2.5 pr-3 font-extrabold text-slate-900">{fmtNum(u.totalTokens)}</td>
                        <td className="py-2.5 pr-3 font-semibold text-emerald-700">
                          {fmtMultiCurrency(u.deepseekCostByCurrency, 0)}
                        </td>
                        <td className="py-2.5 pr-3 font-semibold text-sky-700">
                          {fmtMultiCurrency(u.geminiCostByCurrency, 0)}
                        </td>
                        <td className="py-2.5 pr-3">{u.tokenSharePercent}%</td>
                        <td className="py-2.5 pr-3 whitespace-nowrap text-slate-500">
                          {u.lastUsedAt ? u.lastUsedAt.slice(0, 19).replace('T', ' ') : '-'}
                        </td>
                        <td className="py-2.5">
                          <span className="inline-flex items-center text-indigo-600 font-semibold">
                            查看 <ChevronRight className="h-3.5 w-3.5" />
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Drill-down Panel */}
          {loadingDrill && <div className="py-6 text-center text-xs text-slate-400">正在加载用户详细消耗...</div>}
          {drillUser && !loadingDrill && (
            <div className="rounded-2xl border-2 border-indigo-200 bg-white p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-extrabold text-slate-900">
                    {drillUser.user.displayName} (@{drillUser.user.username}) 详细消耗画像
                  </h3>
                  <p className="text-xs text-slate-500">
                    调用 {drillUser.summary.calls} 次（失败 {drillUser.summary.failedCalls} 次、用量未知 {drillUser.summary.unknownCalls} 次）· 平均每次调用费用 {fmtCost(drillUser.summary.avgCostPerCall)}
                  </p>
                </div>
                <button
                  onClick={() => setDrillUser(null)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="grid gap-3 md:grid-cols-3 text-xs">
                <div className="rounded-xl border border-slate-200 p-3">
                  <div className="font-bold text-slate-700 mb-2">各科目消耗</div>
                  {drillUser.byCourse.length === 0 ? (
                    <div className="text-slate-400">无数据</div>
                  ) : (
                    drillUser.byCourse.map((c) => (
                      <div key={c.courseId} className="flex justify-between py-1 border-b border-slate-50 last:border-0">
                        <span>{c.courseName}</span>
                        <span className="font-semibold">
                          {fmtNum(c.totalTokens)} · {fmtCost(c.estimatedCost)}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <div className="rounded-xl border border-slate-200 p-3">
                  <div className="font-bold text-slate-700 mb-2">各功能消耗</div>
                  {drillUser.byFeature.length === 0 ? (
                    <div className="text-slate-400">无数据</div>
                  ) : (
                    drillUser.byFeature.map((f) => (
                      <div key={f.feature} className="flex justify-between py-1 border-b border-slate-50 last:border-0">
                        <span>{f.label}</span>
                        <span className="font-semibold">
                          {fmtNum(f.totalTokens)} ({f.calls}次)
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <div className="rounded-xl border border-slate-200 p-3">
                  <div className="font-bold text-slate-700 mb-2">各模型消耗</div>
                  {drillUser.byModel.length === 0 ? (
                    <div className="text-slate-400">无数据</div>
                  ) : (
                    drillUser.byModel.map((m) => (
                      <div key={m.model} className="flex justify-between py-1 border-b border-slate-50 last:border-0">
                        <span className="font-mono">{m.model}</span>
                        <span className="font-semibold">
                          {fmtNum(m.totalTokens)} · {fmtCost(m.estimatedCost)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <h4 className="mb-2 text-xs font-bold text-slate-700">单次请求明细（最近 100 条）</h4>
                <div className="max-h-72 overflow-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left text-[11px]">
                    <thead className="sticky top-0 bg-slate-50 text-slate-500">
                      <tr>
                        <th className="p-2">时间</th>
                        <th className="p-2">功能</th>
                        <th className="p-2">课程</th>
                        <th className="p-2">模型</th>
                        <th className="p-2">Token (入/出/总)</th>
                        <th className="p-2">缓存命中</th>
                        <th className="p-2">预估费用</th>
                        <th className="p-2">耗时</th>
                        <th className="p-2">状态</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {drillUser.logs.map((l) => (
                        <tr key={l.id}>
                          <td className="p-2 whitespace-nowrap text-slate-500">{l.createdAt.slice(0, 19).replace('T', ' ')}</td>
                          <td className="p-2 font-medium">{l.featureLabel}</td>
                          <td className="p-2 text-slate-500">{l.courseName || '-'}</td>
                          <td className="p-2 font-mono">{l.model}</td>
                          <td className="p-2 whitespace-nowrap">
                            {l.usageSource === 'provider_usage'
                              ? `${fmtNum(l.promptTokens)} / ${fmtNum(l.completionTokens)} / ${fmtNum(l.totalTokens)}`
                              : '用量未知'}
                          </td>
                          <td className="p-2">{l.cacheHitTokens !== null ? fmtNum(l.cacheHitTokens) : '-'}</td>
                          <td className="p-2 font-semibold text-emerald-700">{fmtCost(l.estimatedCost, l.currency)}</td>
                          <td className="p-2 text-slate-500">{l.durationMs}ms</td>
                          <td className="p-2">{l.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ADMIN MODEL PRICING CONFIG */}
      {isAdmin && subTab === 'pricing' && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900">自定义模型计费单价（每百万 Tokens）</h3>
              <p className="mt-1 text-xs text-slate-500">
                由于 API Key 可能通过第三方渠道或特殊折扣获取，你可随时调整各模型单价。每次请求都会保存独立价格快照，修改单价<strong>绝不改变历史已产生的费用记录</strong>。
              </p>
            </div>

            <form onSubmit={handleSavePricing} className="grid gap-3 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4 sm:grid-cols-2 lg:grid-cols-4 text-xs">
              <div>
                <label className="mb-1 block font-semibold text-slate-700">模型名称或模式（* 为默认兜底）</label>
                <input
                  value={pPattern}
                  onChange={(e) => setPPattern(e.target.value)}
                  placeholder="如 deepseek-chat / *"
                  required
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="mb-1 block font-semibold text-slate-700">缓存命中输入价 (/1M)</label>
                <input
                  type="number"
                  step="0.001"
                  min="0"
                  value={pHit}
                  onChange={(e) => setPHit(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="mb-1 block font-semibold text-slate-700">缓存未命中输入价 (/1M)</label>
                <input
                  type="number"
                  step="0.001"
                  min="0"
                  value={pMiss}
                  onChange={(e) => setPMiss(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="mb-1 block font-semibold text-slate-700">输出价 (/1M)</label>
                <input
                  type="number"
                  step="0.001"
                  min="0"
                  value={pOut}
                  onChange={(e) => setPOut(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="mb-1 block font-semibold text-slate-700">币种</label>
                <select
                  value={pCurrency}
                  onChange={(e) => setPCurrency(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                >
                  <option value="CNY">CNY (¥)</option>
                  <option value="USD">USD ($)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-semibold text-slate-700">备注说明</label>
                <input
                  value={pNotes}
                  onChange={(e) => setPNotes(e.target.value)}
                  placeholder="如：渠道实付单价"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                />
              </div>
              <div className="flex items-end">
                <label className="flex items-center gap-2 py-1.5 font-semibold text-slate-700">
                  <input type="checkbox" checked={pHighCost} onChange={(e) => setPHighCost(e.target.checked)} />
                  标记为高成本模型
                </label>
              </div>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={savingPrice}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" /> 保存 / 更新单价
                </button>
              </div>
            </form>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3">模型匹配规则</th>
                    <th className="py-2 pr-3">缓存命中输入 (/1M)</th>
                    <th className="py-2 pr-3">未命中输入 (/1M)</th>
                    <th className="py-2 pr-3">输出 (/1M)</th>
                    <th className="py-2 pr-3">高成本</th>
                    <th className="py-2 pr-3">生效时间</th>
                    <th className="py-2 pr-3">备注</th>
                    <th className="py-2">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pricings.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2.5 pr-3 font-mono font-bold text-slate-900">{p.modelPattern}</td>
                      <td className="py-2.5 pr-3">
                        {p.currency === 'USD' ? '$' : '¥'}
                        {p.cacheHitPer1M}
                      </td>
                      <td className="py-2.5 pr-3">
                        {p.currency === 'USD' ? '$' : '¥'}
                        {p.cacheMissPer1M}
                      </td>
                      <td className="py-2.5 pr-3">
                        {p.currency === 'USD' ? '$' : '¥'}
                        {p.outputPer1M}
                      </td>
                      <td className="py-2.5 pr-3">
                        {p.isHighCost ? (
                          <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">高成本</span>
                        ) : (
                          <span className="text-slate-400">标准</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-slate-500">{p.effectiveFrom.slice(0, 16).replace('T', ' ')}</td>
                      <td className="py-2.5 pr-3 text-slate-500">{p.notes || '-'}</td>
                      <td className="py-2.5 flex items-center gap-2">
                        <button
                          onClick={() => {
                            setPPattern(p.modelPattern);
                            setPProvider(p.provider);
                            setPCurrency(p.currency);
                            setPHit(String(p.cacheHitPer1M));
                            setPMiss(String(p.cacheMissPer1M));
                            setPOut(String(p.outputPer1M));
                            setPHighCost(p.isHighCost);
                            setPNotes(p.notes);
                          }}
                          className="text-indigo-600 font-semibold hover:underline"
                        >
                          编辑
                        </button>
                        <button
                          onClick={async () => {
                            const res = await api.delete<{ items: ModelPricingItem[] }>(`/api/ai-usage/admin/pricing/${p.id}`);
                            setPricings(res.items || []);
                            showToast('已删除单价规则');
                          }}
                          className="text-rose-500 hover:text-rose-700"
                          title="删除"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ADMIN PER-USER QUOTA MANAGEMENT */}
      {isAdmin && subTab === 'quotas' && (
        <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
          <div>
            <h3 className="text-sm font-extrabold text-slate-900">分账号 AI 额度上限与功能权限</h3>
            <p className="mt-1 text-xs text-slate-500">
              默认留空表示<strong>不限制额度</strong>。达到 80%/90% 自动提醒，达到 100% 后后端自动暂停该账号新的 AI 请求（不影响查看讲义、刷已有题库与错题复习）。
            </p>
          </div>

          <div className="space-y-3">
            {quotas.map((q) => {
              const d = quotaDrafts[q.userId] || {};
              return (
                <div key={q.userId} className="rounded-xl border border-slate-200 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-900">{q.displayName}</span>
                      <span className="text-xs text-slate-400">@{q.username}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${q.role === 'admin' ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-100 text-slate-600'}`}>
                        {q.role === 'admin' ? '管理员' : '学习者'}
                      </span>
                      {q.isBlocked && (
                        <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-700">已达硬性上限</span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500">
                      今日：{fmtNum(q.todayTokens)} Tokens ({fmtMultiCurrency(q.todayCostByCurrency, q.todayCost)}) ｜ 本月：{fmtNum(q.monthTokens)} Tokens ({fmtMultiCurrency(q.monthCostByCurrency, q.monthCost)})
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 text-xs">
                    <div>
                      <label className="mb-1 block text-slate-500">每日 Token 上限（空=不限）</label>
                      <input
                        type="number"
                        min="0"
                        placeholder="不限制"
                        value={String(d.dailyTokenLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], dailyTokenLimit: e.target.value } }))
                        }
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-500">每月 Token 上限（空=不限）</label>
                      <input
                        type="number"
                        min="0"
                        placeholder="不限制"
                        value={String(d.monthlyTokenLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], monthlyTokenLimit: e.target.value } }))
                        }
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-500">每日人民币上限 (¥)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="不限制"
                        value={String(d.dailyCostLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], dailyCostLimit: e.target.value } }))
                        }
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-500">每月人民币上限 (¥)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="不限制"
                        value={String(d.monthlyCostLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], monthlyCostLimit: e.target.value } }))
                        }
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2 text-xs">
                    <div>
                      <label className="mb-1 block text-sky-700">每日美元上限 ($ USD)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="不限制"
                        value={String(d.dailyCostLimitUsd ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], dailyCostLimitUsd: e.target.value } }))
                        }
                        className="w-full rounded-lg border border-sky-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-sky-700">每月美元上限 ($ USD)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="不限制"
                        value={String(d.monthlyCostLimitUsd ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], monthlyCostLimitUsd: e.target.value } }))
                        }
                        className="w-full rounded-lg border border-sky-200 px-2.5 py-1.5"
                      />
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 text-xs">
                    <div>
                      <label className="mb-1 block text-indigo-700">DeepSeek 每日 Token 上限</label>
                      <input
                        type="number"
                        min="0"
                        placeholder="不限制"
                        value={String(d.deepseekDailyTokenLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({
                            ...prev,
                            [q.userId]: { ...prev[q.userId], deepseekDailyTokenLimit: e.target.value },
                          }))
                        }
                        className="w-full rounded-lg border border-indigo-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-indigo-700">DeepSeek 每月 Token 上限</label>
                      <input
                        type="number"
                        min="0"
                        placeholder="不限制"
                        value={String(d.deepseekMonthlyTokenLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({
                            ...prev,
                            [q.userId]: { ...prev[q.userId], deepseekMonthlyTokenLimit: e.target.value },
                          }))
                        }
                        className="w-full rounded-lg border border-indigo-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-sky-700">Gemini 每日 Token 上限</label>
                      <input
                        type="number"
                        min="0"
                        placeholder="不限制"
                        value={String(d.geminiDailyTokenLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({
                            ...prev,
                            [q.userId]: { ...prev[q.userId], geminiDailyTokenLimit: e.target.value },
                          }))
                        }
                        className="w-full rounded-lg border border-sky-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-sky-700">Gemini 每月 Token 上限</label>
                      <input
                        type="number"
                        min="0"
                        placeholder="不限制"
                        value={String(d.geminiMonthlyTokenLimit ?? '')}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({
                            ...prev,
                            [q.userId]: { ...prev[q.userId], geminiMonthlyTokenLimit: e.target.value },
                          }))
                        }
                        className="w-full rounded-lg border border-sky-200 px-2.5 py-1.5"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs">
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="flex items-center gap-1.5 font-semibold text-indigo-700">
                        <input
                          type="checkbox"
                          checked={d.allowDeepSeek !== false}
                          onChange={(e) =>
                            setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], allowDeepSeek: e.target.checked } }))
                          }
                        />
                        允许 DeepSeek 老师
                      </label>
                      <label className="flex items-center gap-1.5 font-semibold text-sky-700">
                        <input
                          type="checkbox"
                          checked={d.allowGemini !== false}
                          onChange={(e) =>
                            setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], allowGemini: e.target.checked } }))
                          }
                        />
                        允许 Gemini 老师
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-700">
                        <input
                          type="checkbox"
                          checked={Boolean(d.allowBatchGenerate)}
                          onChange={(e) =>
                            setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], allowBatchGenerate: e.target.checked } }))
                          }
                        />
                        允许 AI 批量出题
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-700">
                        <input
                          type="checkbox"
                          checked={Boolean(d.allowFullMockAi)}
                          onChange={(e) =>
                            setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], allowFullMockAi: e.target.checked } }))
                          }
                        />
                        允许 AI 全卷生成
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-700">
                        <input
                          type="checkbox"
                          checked={Boolean(d.allowHighCostModel)}
                          onChange={(e) =>
                            setQuotaDrafts((prev) => ({ ...prev, [q.userId]: { ...prev[q.userId], allowHighCostModel: e.target.checked } }))
                          }
                        />
                        允许高成本推理模型
                      </label>
                    </div>

                    <button
                      disabled={savingQuotaId === q.userId}
                      onClick={() => void handleSaveQuota(q.userId)}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      <Check className="h-3.5 w-3.5" /> 保存配置
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
