export function getCurrencySymbol(currency?: string | null): string {
  const cur = String(currency || 'CNY').trim().toUpperCase();
  if (cur === 'USD') return '$';
  if (cur === 'CNY' || cur === 'RMB') return '¥';
  if (cur === 'EUR') return '€';
  return `${cur} `;
}

export function formatCurrencyAmount(
  amount: number | null | undefined,
  currency = 'CNY',
  options?: { precision?: number; unknownLabel?: string }
): string {
  const precision = options?.precision ?? 4;
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return options?.unknownLabel ?? '费用未知';
  }
  return `${getCurrencySymbol(currency)}${amount.toFixed(precision)}`;
}

export interface MultiCurrencyEntry {
  currency: string;
  amount: number;
  formatted: string;
}

/**
 * Convert a costByCurrency map into ordered, strictly separated currency entries.
 * NEVER adds CNY and USD together.
 */
export function getMultiCurrencyEntries(
  costByCurrency?: Record<string, number> | null,
  precision = 4
): MultiCurrencyEntry[] {
  if (!costByCurrency) return [];
  const entries = Object.entries(costByCurrency)
    .map(([cur, val]) => ({ currency: cur.toUpperCase(), amount: Number(val || 0) }))
    .filter((e) => Number.isFinite(e.amount) && e.amount > 0);

  const order = (c: string) => (c === 'CNY' ? 0 : c === 'USD' ? 1 : 2);
  return entries
    .sort((a, b) => order(a.currency) - order(b.currency) || a.currency.localeCompare(b.currency))
    .map((e) => ({
      ...e,
      formatted: formatCurrencyAmount(e.amount, e.currency, { precision }),
    }));
}

/**
 * Format multi-currency totals for inline badges/tables (e.g. "¥0.3200 + $1.1872").
 * Clearly distinguishes zero cost vs unknown cost vs confirmed multi-currency cost.
 */
export function formatMultiCurrencyText(
  costByCurrency?: Record<string, number> | null,
  options?: {
    precision?: number;
    separator?: string;
    unknownCalls?: number;
    defaultCurrency?: string;
  }
): string {
  const precision = options?.precision ?? 4;
  const separator = options?.separator ?? ' + ';
  const entries = getMultiCurrencyEntries(costByCurrency, precision);
  if (entries.length > 0) {
    return entries.map((e) => e.formatted).join(separator);
  }
  if ((options?.unknownCalls || 0) > 0) {
    return '费用未知';
  }
  if (costByCurrency) {
    const keys = Object.keys(costByCurrency);
    if (keys.length === 1) {
      return formatCurrencyAmount(0, keys[0], { precision });
    }
  }
  return formatCurrencyAmount(0, options?.defaultCurrency || 'CNY', { precision });
}
