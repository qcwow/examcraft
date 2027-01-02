import type { GradingBasis, RubricPointResult } from '../../../shared/contracts/index.ts';
import type { SerializedQuestion } from './question.types.ts';

/**
 * Safe, zero-eval Calculation Answer Parser & Deterministic Verifier.
 * Supports:
 *  - Integers, decimals, fractions, percentages, scientific notation (1.2e-3, 1.2×10^-3)
 *  - Restricted safe math expressions (arithmetic, ^, sqrt, log/log2/log10/ln, pi, sin/cos/tan)
 *  - Unit & dimension conversions (bit/B/KB/KiB/MB/GB, bps/kbps/Mbps/Gbps, ns/us/ms/s/min/h, Hz/kHz/MHz/GHz, etc.)
 *  - Radix numbers (binary, octal, decimal, hex) with radix requirement enforcement
 *  - IPv4, subnet mask, CIDR notation
 *  - CRC binary remainders & encoded frames (preserving leading zeros)
 *  - TCP seq / ack / rwnd / cwnd labeled values
 *  - Multi-part / multi-blank ordered answers
 *  - Final-result extraction distinguishing final conclusion vs intermediate numbers
 *  - Process-required detection (separating result score vs step score)
 */

export type UnitDimension =
  | 'none'
  | 'percent'
  | 'data_bits'
  | 'bitrate_bps'
  | 'time_sec'
  | 'freq_hz'
  | 'length_m'
  | 'resistance_ohm'
  | 'voltage_v'
  | 'current_a'
  | 'power_w';

interface UnitDef {
  dimension: UnitDimension;
  factor: number;
  /** Optional IEC (base-2) alternate factor for KB/MB/GB when CS contexts use 1024 */
  iecFactor?: number;
  canonical: string;
}

// Ordered longest-key-first for suffix matching
const UNIT_TABLE: Array<[string, UnitDef]> = [
  // Bitrate (must check before data/time)
  ['gbps', { dimension: 'bitrate_bps', factor: 1e9, iecFactor: 1024 ** 3, canonical: 'Gbps' }],
  ['gb/s', { dimension: 'bitrate_bps', factor: 1e9, iecFactor: 1024 ** 3, canonical: 'Gbps' }],
  ['mbps', { dimension: 'bitrate_bps', factor: 1e6, iecFactor: 1024 ** 2, canonical: 'Mbps' }],
  ['mb/s', { dimension: 'bitrate_bps', factor: 1e6, iecFactor: 1024 ** 2, canonical: 'Mbps' }],
  ['kbps', { dimension: 'bitrate_bps', factor: 1e3, iecFactor: 1024, canonical: 'kbps' }],
  ['kb/s', { dimension: 'bitrate_bps', factor: 1e3, iecFactor: 1024, canonical: 'kbps' }],
  ['bps', { dimension: 'bitrate_bps', factor: 1, canonical: 'bps' }],
  ['b/s', { dimension: 'bitrate_bps', factor: 1, canonical: 'bps' }],
  ['bit/s', { dimension: 'bitrate_bps', factor: 1, canonical: 'bps' }],
  ['MB/s', { dimension: 'bitrate_bps', factor: 8e6, iecFactor: 8 * 1024 ** 2, canonical: 'MB/s' }],
  ['KB/s', { dimension: 'bitrate_bps', factor: 8e3, iecFactor: 8 * 1024, canonical: 'KB/s' }],
  ['B/s', { dimension: 'bitrate_bps', factor: 8, canonical: 'B/s' }],
  // Data sizes (case-sensitive distinction between b=bit and B=Byte!)
  ['GiB', { dimension: 'data_bits', factor: 8 * 1024 ** 3, canonical: 'GiB' }],
  ['MiB', { dimension: 'data_bits', factor: 8 * 1024 ** 2, canonical: 'MiB' }],
  ['KiB', { dimension: 'data_bits', factor: 8 * 1024, canonical: 'KiB' }],
  ['GB', { dimension: 'data_bits', factor: 8 * 1024 ** 3, iecFactor: 8e9, canonical: 'GB' }],
  ['MB', { dimension: 'data_bits', factor: 8 * 1024 ** 2, iecFactor: 8e6, canonical: 'MB' }],
  ['KB', { dimension: 'data_bits', factor: 8 * 1024, iecFactor: 8e3, canonical: 'KB' }],
  ['Kb', { dimension: 'data_bits', factor: 1000, iecFactor: 1024, canonical: 'Kb' }],
  ['Mb', { dimension: 'data_bits', factor: 1e6, iecFactor: 1024 ** 2, canonical: 'Mb' }],
  ['Gb', { dimension: 'data_bits', factor: 1e9, iecFactor: 1024 ** 3, canonical: 'Gb' }],
  ['bytes', { dimension: 'data_bits', factor: 8, canonical: 'B' }],
  ['byte', { dimension: 'data_bits', factor: 8, canonical: 'B' }],
  ['字节', { dimension: 'data_bits', factor: 8, canonical: 'B' }],
  ['bits', { dimension: 'data_bits', factor: 1, canonical: 'bit' }],
  ['bit', { dimension: 'data_bits', factor: 1, canonical: 'bit' }],
  ['比特', { dimension: 'data_bits', factor: 1, canonical: 'bit' }],
  ['位', { dimension: 'data_bits', factor: 1, canonical: 'bit' }],
  ['B', { dimension: 'data_bits', factor: 8, canonical: 'B' }],
  ['b', { dimension: 'data_bits', factor: 1, canonical: 'bit' }],
  // Frequency
  ['GHz', { dimension: 'freq_hz', factor: 1e9, canonical: 'GHz' }],
  ['MHz', { dimension: 'freq_hz', factor: 1e6, canonical: 'MHz' }],
  ['kHz', { dimension: 'freq_hz', factor: 1e3, canonical: 'kHz' }],
  ['Hz', { dimension: 'freq_hz', factor: 1, canonical: 'Hz' }],
  // Time
  ['nsec', { dimension: 'time_sec', factor: 1e-9, canonical: 'ns' }],
  ['ns', { dimension: 'time_sec', factor: 1e-9, canonical: 'ns' }],
  ['μs', { dimension: 'time_sec', factor: 1e-6, canonical: 'μs' }],
  ['µs', { dimension: 'time_sec', factor: 1e-6, canonical: 'μs' }],
  ['us', { dimension: 'time_sec', factor: 1e-6, canonical: 'μs' }],
  ['微秒', { dimension: 'time_sec', factor: 1e-6, canonical: 'μs' }],
  ['msec', { dimension: 'time_sec', factor: 1e-3, canonical: 'ms' }],
  ['ms', { dimension: 'time_sec', factor: 1e-3, canonical: 'ms' }],
  ['毫秒', { dimension: 'time_sec', factor: 1e-3, canonical: 'ms' }],
  ['min', { dimension: 'time_sec', factor: 60, canonical: 'min' }],
  ['分钟', { dimension: 'time_sec', factor: 60, canonical: 'min' }],
  ['sec', { dimension: 'time_sec', factor: 1, canonical: 's' }],
  ['小时', { dimension: 'time_sec', factor: 3600, canonical: 'h' }],
  ['hr', { dimension: 'time_sec', factor: 3600, canonical: 'h' }],
  ['秒', { dimension: 'time_sec', factor: 1, canonical: 's' }],
  ['s', { dimension: 'time_sec', factor: 1, canonical: 's' }],
  ['h', { dimension: 'time_sec', factor: 3600, canonical: 'h' }],
  // Length
  ['km', { dimension: 'length_m', factor: 1e3, canonical: 'km' }],
  ['cm', { dimension: 'length_m', factor: 1e-2, canonical: 'cm' }],
  ['mm', { dimension: 'length_m', factor: 1e-3, canonical: 'mm' }],
  ['m', { dimension: 'length_m', factor: 1, canonical: 'm' }],
  // Electrical
  ['kΩ', { dimension: 'resistance_ohm', factor: 1e3, canonical: 'kΩ' }],
  ['Ω', { dimension: 'resistance_ohm', factor: 1, canonical: 'Ω' }],
  ['kV', { dimension: 'voltage_v', factor: 1e3, canonical: 'kV' }],
  ['mV', { dimension: 'voltage_v', factor: 1e-3, canonical: 'mV' }],
  ['V', { dimension: 'voltage_v', factor: 1, canonical: 'V' }],
  ['mA', { dimension: 'current_a', factor: 1e-3, canonical: 'mA' }],
  ['A', { dimension: 'current_a', factor: 1, canonical: 'A' }],
  ['kW', { dimension: 'power_w', factor: 1e3, canonical: 'kW' }],
  ['mW', { dimension: 'power_w', factor: 1e-3, canonical: 'mW' }],
  ['W', { dimension: 'power_w', factor: 1, canonical: 'W' }],
];

// Case-sensitive exact lookup for short symbols like B vs b, s vs S; case-insensitive for multi-char units except B/b/KB/Kb/MB/Mb/GB/Gb
const CASE_SENSITIVE_UNITS = new Set(['B', 'b', 'KB', 'Kb', 'MB', 'Mb', 'GB', 'Gb', 'B/s', 'KB/s', 'MB/s', 'b/s', 'kb/s', 'mb/s', 'gb/s', 'm', 'M']);

function lookupUnit(rawUnit: string): UnitDef | null {
  const trimmed = rawUnit.trim();
  if (!trimmed) return null;
  for (const [key, def] of UNIT_TABLE) {
    if (CASE_SENSITIVE_UNITS.has(key)) {
      if (trimmed === key) return def;
    } else if (trimmed.toLowerCase() === key.toLowerCase()) {
      return def;
    }
  }
  return null;
}

// ============================================================================
// 1. Safe Recursive-Descent Math Expression Parser (ZERO eval / ZERO Function)
// ============================================================================

type MathToken =
  | { type: 'num'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: '+' | '-' | '*' | '/' | '^' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' };

const SAFE_FUNCTIONS: Record<string, (args: number[]) => number> = {
  sqrt: (a) => (a.length === 1 && a[0] >= 0 ? Math.sqrt(a[0]) : NaN),
  abs: (a) => (a.length === 1 ? Math.abs(a[0]) : NaN),
  log: (a) => (a.length === 1 && a[0] > 0 ? Math.log10(a[0]) : a.length === 2 && a[0] > 0 && a[1] > 0 && a[0] !== 1 ? Math.log(a[1]) / Math.log(a[0]) : NaN),
  log10: (a) => (a.length === 1 && a[0] > 0 ? Math.log10(a[0]) : NaN),
  log2: (a) => (a.length === 1 && a[0] > 0 ? Math.log2(a[0]) : NaN),
  ln: (a) => (a.length === 1 && a[0] > 0 ? Math.log(a[0]) : NaN),
  sin: (a) => (a.length === 1 ? Math.sin(a[0]) : NaN),
  cos: (a) => (a.length === 1 ? Math.cos(a[0]) : NaN),
  tan: (a) => (a.length === 1 ? Math.tan(a[0]) : NaN),
  pow: (a) => (a.length === 2 ? Math.pow(a[0], a[1]) : NaN),
  floor: (a) => (a.length === 1 ? Math.floor(a[0]) : NaN),
  ceil: (a) => (a.length === 1 ? Math.ceil(a[0]) : NaN),
  round: (a) => (a.length === 1 ? Math.round(a[0]) : NaN),
};

const SAFE_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

function preprocessLatexMath(raw: string): string {
  let s = String(raw || '').trim();
  // Remove surrounding $ or \( \)
  s = s.replace(/^\$\$?|\$\$?$/g, '').replace(/^\\\(|\\\)$/g, '').trim();
  // Normalize Unicode math operators & fullwidth chars
  s = s
    .replace(/[−–—－]/g, '-')
    .replace(/[＋]/g, '+')
    .replace(/[×·⋅＊]/g, '*')
    .replace(/[÷／]/g, '/')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[，]/g, ',')
    .replace(/π/g, 'pi')
    .replace(/\\pi\b/g, 'pi')
    .replace(/\\times\b/g, '*')
    .replace(/\\cdot\b/g, '*')
    .replace(/\\div\b/g, '/')
    .replace(/\\left\b|\\right\b/g, '')
    .replace(/\\%/g, '%')
    .replace(/\\text\{[^}]*\}/g, '');

  // Convert nested \frac{a}{b} -> ((a)/(b)) up to 4 levels
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/\\d?frac\{([^{}]+)\}\{([^{}]+)\}/g, '(($1)/($2))');
    if (next === s) break;
    s = next;
  }
  // Convert \sqrt{x} -> sqrt(x)
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/\\sqrt\{([^{}]+)\}/g, 'sqrt($1)');
    if (next === s) break;
    s = next;
  }
  // Convert ^{...} -> ^(...)
  s = s.replace(/\^\{([^{}]+)\}/g, '^($1)');
  // Convert \log_2(x) -> log2(x)
  s = s.replace(/\\log_2\s*\(/g, 'log2(').replace(/\\log_\{2\}\s*\(/g, 'log2(');
  s = s.replace(/\\log_\{10\}\s*\(/g, 'log10(').replace(/\\ln\b/g, 'ln').replace(/\\log\b/g, 'log');
  // Convert percentage suffix on numbers: 25% -> (25/100)
  s = s.replace(/(\d+(?:\.\d+)?)\s*%/g, '($1/100)');
  // Remove thousands separators inside numbers: 1,024 -> 1024 (only when 3 digits follow comma)
  s = s.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  return s.trim();
}

function tokenizeMath(expr: string): MathToken[] | null {
  if (!expr || expr.length > 240) return null;
  const tokens: MathToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && i + 1 < expr.length && /\d/.test(expr[i + 1]))) {
      const start = i;
      let hasDot = false;
      while (i < expr.length && (/\d/.test(expr[i]) || (!hasDot && expr[i] === '.'))) {
        if (expr[i] === '.') hasDot = true;
        i += 1;
      }
      // Scientific notation e.g. 1.5e-3 or 2E+6
      if (i < expr.length && (expr[i] === 'e' || expr[i] === 'E')) {
        const expStart = i;
        i += 1;
        if (i < expr.length && (expr[i] === '+' || expr[i] === '-')) i += 1;
        const digStart = i;
        while (i < expr.length && /\d/.test(expr[i])) i += 1;
        if (i === digStart) {
          i = expStart; // Not scientific notation, backtrack
        }
      }
      const num = Number(expr.slice(start, i));
      if (!Number.isFinite(num)) return null;
      tokens.push({ type: 'num', value: num });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) i += 1;
      tokens.push({ type: 'ident', value: expr.slice(start, i).toLowerCase() });
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i += 1;
      continue;
    }
    // Reject any unexpected characters (prevents accidental partial parsing of prose)
    return null;
  }

  // Insert implicit multiplication: num followed by ident/lparen, rparen followed by num/ident/lparen
  const expanded: MathToken[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const cur = tokens[k];
    const prev = expanded[expanded.length - 1];
    if (
      prev &&
      ((prev.type === 'num' && (cur.type === 'ident' || cur.type === 'lparen')) ||
        (prev.type === 'rparen' && (cur.type === 'num' || cur.type === 'ident' || cur.type === 'lparen')) ||
        (prev.type === 'ident' && prev.value in SAFE_CONSTANTS && (cur.type === 'num' || cur.type === 'lparen')))
    ) {
      expanded.push({ type: 'op', value: '*' });
    }
    expanded.push(cur);
  }
  return expanded;
}

export function evaluateSafeMathExpression(raw: string): number | null {
  const cleaned = preprocessLatexMath(raw);
  if (!cleaned) return null;
  const tokens = tokenizeMath(cleaned);
  if (!tokens || tokens.length === 0 || tokens.length > 120) return null;

  let pos = 0;
  let depth = 0;
  const MAX_DEPTH = 32;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpression(): number {
    if (++depth > MAX_DEPTH) return NaN;
    let left = parseTerm();
    while (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value.match(/^[+-]$/)) {
      const op = (consume() as { type: 'op'; value: '+' | '-' }).value;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    depth--;
    return left;
  }

  function parseTerm(): number {
    let left = parsePower();
    while (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value.match(/^[*/]$/)) {
      const op = (consume() as { type: 'op'; value: '*' | '/' }).value;
      const right = parsePower();
      if (op === '/') {
        if (right === 0) return NaN;
        left = left / right;
      } else {
        left = left * right;
      }
    }
    return left;
  }

  function parsePower(): number {
    let base = parseUnary();
    if (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value === '^') {
      consume();
      const exp = parsePower(); // right-associative
      if (Math.abs(exp) > 1000) return NaN;
      base = Math.pow(base, exp);
    }
    return base;
  }

  function parseUnary(): number {
    if (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value === '+') {
      consume();
      return parseUnary();
    }
    if (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value === '-') {
      consume();
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const tok = peek();
    if (!tok) return NaN;
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'ident') {
      consume();
      if (peek()?.type === 'lparen' && tok.value in SAFE_FUNCTIONS) {
        consume(); // '('
        const args: number[] = [];
        if (peek()?.type !== 'rparen') {
          args.push(parseExpression());
          while (peek()?.type === 'comma') {
            consume();
            args.push(parseExpression());
          }
        }
        if (peek()?.type !== 'rparen') return NaN;
        consume(); // ')'
        return SAFE_FUNCTIONS[tok.value](args);
      }
      if (tok.value in SAFE_CONSTANTS) {
        return SAFE_CONSTANTS[tok.value];
      }
      return NaN;
    }
    if (tok.type === 'lparen') {
      consume();
      const val = parseExpression();
      if (peek()?.type !== 'rparen') return NaN;
      consume();
      return val;
    }
    return NaN;
  }

  const result = parseExpression();
  if (pos !== tokens.length || !Number.isFinite(result)) return null;
  return result;
}

// ============================================================================
// 2. Domain-Specific Value Parsers (Quantity, Radix, IP/CIDR, CRC, TCP)
// ============================================================================

export type ParsedCalcValue =
  | {
      kind: 'quantity';
      numericValue: number;
      baseValue: number;
      iecBaseValue?: number;
      dimension: UnitDimension;
      unitCanonical: string;
      isPercent: boolean;
      raw: string;
    }
  | {
      kind: 'radix';
      radix: 2 | 8 | 10 | 16;
      intValue: number;
      bitString?: string;
      raw: string;
    }
  | {
      kind: 'ip_cidr';
      ip: string;
      prefixLen: number | null;
      raw: string;
    }
  | {
      kind: 'bitstring';
      bits: string;
      raw: string;
    }
  | {
      kind: 'labeled_map';
      entries: Record<string, string>;
      raw: string;
    };

export function parseIpOrCidr(raw: string): { ip: string; prefixLen: number | null } | null {
  const s = raw.trim().replace(/^ip[:：=\s]*/i, '').trim();
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => o < 0 || o > 255)) return null;
  const prefixLen = m[5] !== undefined ? Number(m[5]) : null;
  if (prefixLen !== null && (prefixLen < 0 || prefixLen > 32)) return null;
  return { ip: octets.join('.'), prefixLen };
}

export function parseRadixNumber(raw: string): { radix: 2 | 8 | 16; intValue: number; bitString?: string } | null {
  const s = raw.trim().replace(/\s+/g, '');
  // 0x1A, 1AH, (1A)16, (1A)_16, 1A_16 (NEVER bare decimal digits ending in 16!)
  let m =
    s.match(/^([+-])?0x([0-9a-fA-F]+)$/) ||
    s.match(/^([+-])?([0-9a-fA-F]+)[Hh]$/) ||
    s.match(/^([+-])?\(([0-9a-fA-F]+)\)_?16$/) ||
    s.match(/^([+-])?([0-9a-fA-F]+)_16$/);
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    const val = parseInt(m[2], 16);
    if (Number.isFinite(val)) return { radix: 16, intValue: sign * val };
  }
  // 0b10110, 10110B, (10110)2, (10110)_2, 10110_2 (NEVER bare decimal like "12"!)
  m =
    s.match(/^([+-])?0b([01]+)$/) ||
    s.match(/^([+-])?([01]{2,})B$/) ||
    s.match(/^([+-])?\(([01]+)\)_?2$/) ||
    s.match(/^([+-])?([01]+)_2$/);
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    const val = parseInt(m[2], 2);
    if (Number.isFinite(val)) return { radix: 2, intValue: sign * val, bitString: m[2] };
  }
  // 0o77, (77)8, (77)_8, 77_8 (NEVER bare decimal like "18"!)
  m =
    s.match(/^([+-])?0o([0-7]+)$/) ||
    s.match(/^([+-])?\(([0-7]+)\)_?8$/) ||
    s.match(/^([+-])?([0-7]+)_8$/);
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    const val = parseInt(m[2], 8);
    if (Number.isFinite(val)) return { radix: 8, intValue: sign * val };
  }
  return null;
}

export function parseQuantity(raw: string): Extract<ParsedCalcValue, { kind: 'quantity' }> | null {
  let s = raw.trim().replace(/^\$\$?|\$\$?$/g, '').trim();
  if (!s) return null;

  // Check if ends with percentage
  const isPercent = /%\s*$/.test(s);
  if (isPercent) {
    const val = evaluateSafeMathExpression(s);
    if (val !== null) {
      return {
        kind: 'quantity',
        numericValue: val,
        baseValue: val,
        dimension: 'percent',
        unitCanonical: '%',
        isPercent: true,
        raw,
      };
    }
  }

  // Try stripping a trailing unit from UNIT_TABLE (longest first)
  let matchedUnit: UnitDef | null = null;
  let exprPart = s;

  // Handle LaTeX \text{ms} or \mathrm{Mbps}
  const latexUnitMatch = s.match(/^(.*?)\\(?:text|mathrm|operatorname)\{([^}]+)\}\s*$/);
  if (latexUnitMatch) {
    const candidateUnit = lookupUnit(latexUnitMatch[2]);
    if (candidateUnit) {
      matchedUnit = candidateUnit;
      exprPart = latexUnitMatch[1].trim();
    }
  }

  if (!matchedUnit) {
    // Sort keys by descending length so 'Mbps' matches before 's', 'KiB' before 'B', etc.
    for (const [unitKey, def] of UNIT_TABLE) {
      const escaped = unitKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^(.*?)\\s*(${escaped})$`, CASE_SENSITIVE_UNITS.has(unitKey) ? '' : 'i');
      const m = s.match(re);
      if (m && m[1].trim().length > 0) {
        // Ensure we didn't split an identifier like 'sin' or 'abs'
        const prevChar = m[1].trim().slice(-1);
        if (/[0-9)\]}%]/.test(prevChar)) {
          matchedUnit = def;
          exprPart = m[1].trim();
          break;
        }
      }
    }
  }

  const numVal = evaluateSafeMathExpression(exprPart);
  if (numVal === null) return null;

  if (matchedUnit) {
    return {
      kind: 'quantity',
      numericValue: numVal,
      baseValue: numVal * matchedUnit.factor,
      iecBaseValue: matchedUnit.iecFactor !== undefined ? numVal * matchedUnit.iecFactor : undefined,
      dimension: matchedUnit.dimension,
      unitCanonical: matchedUnit.canonical,
      isPercent: false,
      raw,
    };
  }

  return {
    kind: 'quantity',
    numericValue: numVal,
    baseValue: numVal,
    dimension: 'none',
    unitCanonical: '',
    isPercent: false,
    raw,
  };
}

const TCP_LABEL_ALIASES: Array<[RegExp, string]> = [
  [/^(?:seq|序列号|序号|发送序号)$/i, 'seq'],
  [/^(?:ack|确认号|应答号)$/i, 'ack'],
  [/^(?:rwnd|接收窗口|通告窗口)$/i, 'rwnd'],
  [/^(?:cwnd|拥塞窗口)$/i, 'cwnd'],
  [/^(?:ssthresh|慢开始门限|阈值)$/i, 'ssthresh'],
  [/^(?:网络号|网络地址|network(?:\s*id|\s*address)?)$/i, 'network'],
  [/^(?:广播地址|broadcast(?:\s*address)?)$/i, 'broadcast'],
  [/^(?:子网掩码|掩码|subnet\s*mask|mask)$/i, 'mask'],
  [/^(?:可用主机数|主机数|hosts?)$/i, 'hosts'],
  [/^(?:余数|校验码|校验位|fcs|crc(?:\s*余数)?)$/i, 'crc_remainder'],
  [/^(?:发送帧|编码结果|发送数据|最终帧|发送比特串|传输帧)$/i, 'crc_frame'],
];

function canonicalizeLabel(rawLabel: string): string | null {
  const cleaned = rawLabel.trim().replace(/[()（）【】\[\]]/g, '').trim();
  for (const [re, key] of TCP_LABEL_ALIASES) {
    if (re.test(cleaned)) return key;
  }
  return null;
}

export function extractLabeledMap(raw: string): Record<string, string> | null {
  const entries: Record<string, string> = {};
  const re =
    /(?:^|[\s,，;；。\n])([A-Za-z\u4e00-\u9fa5]{1,12})\s*[:：=为是]\s*([0-9a-zA-Z./%+\-×*^()\sμµΩ]+?)(?=(?:[,，;；。\n]|$|\s+(?:seq|ack|rwnd|cwnd|ssthresh|序号|确认号|网络号|广播地址|子网掩码|余数|发送帧)))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const key = canonicalizeLabel(m[1]);
    if (key) {
      entries[key] = m[2].trim();
    }
  }
  return Object.keys(entries).length > 0 ? entries : null;
}

export function parseCalcValue(raw: string, contextHint?: { isCrc?: boolean }): ParsedCalcValue | null {
  const s = raw.trim().replace(/^[答答案结果最终为是：:=\s]+/, '').trim();
  if (!s) return null;

  // 1. Labeled multi-field (TCP seq/ack, IP network/broadcast/mask, CRC remainder/frame)
  const labeled = extractLabeledMap(s);
  if (labeled && Object.keys(labeled).length >= 2) {
    return { kind: 'labeled_map', entries: labeled, raw: s };
  }

  // 2. IPv4 / CIDR
  const ip = parseIpOrCidr(s);
  if (ip) {
    return { kind: 'ip_cidr', ip: ip.ip, prefixLen: ip.prefixLen, raw: s };
  }

  // 3. Explicit binary/hex/octal radix notation
  const radix = parseRadixNumber(s);
  if (radix) {
    return { kind: 'radix', ...radix, raw: s };
  }

  // 4. CRC bitstring (pure 0/1 string of length >= 3 when CRC context OR leading zero like 0101)
  const compactBits = s.replace(/\s+/g, '');
  if (/^[01]{3,}$/.test(compactBits) && (contextHint?.isCrc || compactBits.startsWith('0'))) {
    return { kind: 'bitstring', bits: compactBits, raw: s };
  }

  // 5. Quantity / numeric / math expression
  const qty = parseQuantity(s);
  if (qty) return qty;

  return null;
}

// ============================================================================
// 3. Final Answer Extraction vs Intermediate Steps + Multi-Part Splitting
// ============================================================================

const CONCLUSION_LINE_RE =
  /(?:答|答案|最终答案|最终结果|计算结果|结果为|结果|所以|因此|故|综上|∴|⇒|=>)\s*[:：=]?\s*(.+)$/;

/**
 * Extracts ONLY the final answer segment from student or reference text so intermediate
 * scratch numbers are NEVER mistakenly credited as the final answer.
 */
export function extractFinalAnswerSegment(text: string): {
  segment: string;
  hasSteps: boolean;
  explicitConclusion: boolean;
} {
  const normalized = String(text || '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) {
    return { segment: '', hasSteps: false, explicitConclusion: false };
  }

  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // Check if text contains multi-step derivation cues
  const eqMatches = normalized.match(/=/g) || [];
  const hasSteps =
    lines.length >= 2 ||
    eqMatches.length >= 2 ||
    /(?:解[:：]|第一步|步骤|代入|推导|因为|∵|公式|由题|计算过程|除以|异或|模2)/.test(normalized);

  // 1. Search from the LAST line upward for an explicit conclusion marker
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(CONCLUSION_LINE_RE);
    if (m && m[1].trim()) {
      const candidate = stripTrailingSentencePunctuation(m[1].trim());
      // If conclusion line itself has an equals chain like "因此 T = 100/10 = 10 ms", take RHS of final '='
      const finalRhs = extractLastEquationRhs(candidate);
      return {
        segment: finalRhs || candidate,
        hasSteps,
        explicitConclusion: true,
      };
    }
  }

  // 2. If single-line or multi-line without explicit marker, inspect the LAST non-empty line only!
  const lastLine = stripTrailingSentencePunctuation(lines[lines.length - 1]);
  // If labeled multi-field (e.g. "seq=101, ack=201") keep full last line!
  if (extractLabeledMap(lastLine)) {
    return { segment: lastLine, hasSteps, explicitConclusion: false };
  }
  const rhs = extractLastEquationRhs(lastLine);
  return {
    segment: rhs || lastLine,
    hasSteps,
    explicitConclusion: false,
  };
}

function stripTrailingSentencePunctuation(s: string): string {
  return s.replace(/[。.;；!！\s]+$/g, '').trim();
}

function extractLastEquationRhs(line: string): string | null {
  // Don't split labeled assignments like "seq=101, ack=201"
  if (extractLabeledMap(line) && Object.keys(extractLabeledMap(line)!).length >= 2) {
    return null;
  }
  const idx = line.lastIndexOf('=');
  if (idx < 0) return null;
  const rhs = stripTrailingSentencePunctuation(line.slice(idx + 1).trim());
  return rhs || null;
}

/**
 * Splits ordered multi-part answers like "(1) 10ms (2) 20Mbps" or "① 192.168.1.0 ② 255.255.255.0".
 */
export function splitOrderedMultiPart(text: string): string[] | null {
  const s = String(text || '').trim();
  if (!s) return null;
  // Pattern 1: numbered markers (1) / （1） / ① / 1) / 1.
  const numberedParts = s
    .split(/(?:^|\s|[,，;；\n])(?:\(\d+\)|（\d+）|[①②③④⑤⑥⑦⑧⑨⑩]|\d+\))\s*/)
    .map((p) => stripTrailingSentencePunctuation(p.trim()))
    .filter(Boolean);
  if (numberedParts.length >= 2) {
    return numberedParts;
  }
  // Pattern 2: semicolon separated short answers (no prose paragraphs)
  if (/[;；]/.test(s) && s.length < 180) {
    const semi = s
      .split(/[;；]/)
      .map((p) => stripTrailingSentencePunctuation(p.trim()))
      .filter(Boolean);
    if (semi.length >= 2 && semi.every((p) => p.length < 60)) {
      return semi;
    }
  }
  return null;
}

// ============================================================================
// 4. Value Comparison Engine (Tolerance, Unit Conversion, Signs, Radix)
// ============================================================================

export function compareParsedValues(
  studentVal: ParsedCalcValue,
  expectedVal: ParsedCalcValue,
  options?: {
    relativeTolerance?: number;
    absoluteTolerance?: number;
    requiredRadix?: 2 | 8 | 16 | null;
  }
): { matched: boolean; reason: string } {
  const relTol = options?.relativeTolerance ?? 1e-3; // 0.1% default tolerance for rounding (e.g. 1/3 ≈ 0.333)
  const absTol = options?.absoluteTolerance ?? 1e-6;

  // 1. Labeled map (e.g., TCP seq & ack, IP network & broadcast & mask)
  if (expectedVal.kind === 'labeled_map') {
    if (studentVal.kind !== 'labeled_map') {
      return { matched: false, reason: '缺少对应字段标签或格式不匹配' };
    }
    for (const [k, expRaw] of Object.entries(expectedVal.entries)) {
      const stuRaw = studentVal.entries[k];
      if (!stuRaw) {
        return { matched: false, reason: `缺少必要项 ${k}` };
      }
      const pExp = parseCalcValue(expRaw);
      const pStu = parseCalcValue(stuRaw);
      if (!pExp || !pStu) {
        if (stuRaw.replace(/\s+/g, '').toLowerCase() !== expRaw.replace(/\s+/g, '').toLowerCase()) {
          return { matched: false, reason: `字段 ${k} 不一致（学生：${stuRaw}，标准：${expRaw}）` };
        }
        continue;
      }
      const cmp = compareParsedValues(pStu, pExp, options);
      if (!cmp.matched) {
        return { matched: false, reason: `字段 ${k}：${cmp.reason}` };
      }
    }
    return { matched: true, reason: '全部关键字段数值精确匹配' };
  }

  // 2. IPv4 / CIDR
  if (expectedVal.kind === 'ip_cidr') {
    if (studentVal.kind !== 'ip_cidr') {
      return { matched: false, reason: '非有效 IP/CIDR 格式' };
    }
    if (studentVal.ip !== expectedVal.ip) {
      return { matched: false, reason: `IP 地址不一致（${studentVal.ip} ≠ ${expectedVal.ip}）` };
    }
    if (expectedVal.prefixLen !== null && studentVal.prefixLen !== expectedVal.prefixLen) {
      return { matched: false, reason: `CIDR 前缀长度不一致（/${studentVal.prefixLen ?? '无'} ≠ /${expectedVal.prefixLen}）` };
    }
    return { matched: true, reason: 'IP/CIDR 精确匹配' };
  }

  // 3. CRC bitstring (exact bit sequence including leading zeros)
  if (expectedVal.kind === 'bitstring') {
    const stuBits =
      studentVal.kind === 'bitstring'
        ? studentVal.bits
        : studentVal.kind === 'radix' && studentVal.radix === 2 && studentVal.bitString
          ? studentVal.bitString
          : null;
    if (!stuBits) {
      return { matched: false, reason: '需要二进制比特串' };
    }
    if (stuBits === expectedVal.bits) {
      return { matched: true, reason: '二进制比特串精确匹配' };
    }
    return { matched: false, reason: `比特串不一致（${stuBits} ≠ ${expectedVal.bits}）` };
  }

  // 4. Radix numbers (binary / octal / hex)
  if (expectedVal.kind === 'radix') {
    if (options?.requiredRadix && (studentVal.kind !== 'radix' || studentVal.radix !== options.requiredRadix)) {
      return { matched: false, reason: `题目要求使用 ${options.requiredRadix} 进制表示` };
    }
    const stuInt =
      studentVal.kind === 'radix'
        ? studentVal.intValue
        : studentVal.kind === 'quantity' && studentVal.dimension === 'none' && Number.isInteger(studentVal.numericValue)
          ? studentVal.numericValue
          : null;
    if (stuInt === null) {
      return { matched: false, reason: '无法解析为等价进制整数' };
    }
    if (stuInt === expectedVal.intValue) {
      return { matched: true, reason: '进制数值等价匹配' };
    }
    return { matched: false, reason: `数值不等（${stuInt} ≠ ${expectedVal.intValue}）` };
  }

  // 5. Quantity / Numeric / Percent / Unit conversion
  if (expectedVal.kind === 'quantity') {
    if (studentVal.kind === 'radix') {
      if (expectedVal.dimension !== 'none') {
        return { matched: false, reason: `缺少单位（标准单位：${expectedVal.unitCanonical}）` };
      }
      return Math.abs(studentVal.intValue - expectedVal.numericValue) <= absTol
        ? { matched: true, reason: '数值等价' }
        : { matched: false, reason: '数值不相等' };
    }
    if (studentVal.kind !== 'quantity') {
      return { matched: false, reason: '答案类型不匹配' };
    }

    // Strict sign check: +5 vs -5 must NEVER match
    if ((studentVal.baseValue < 0 && expectedVal.baseValue > 0) || (studentVal.baseValue > 0 && expectedVal.baseValue < 0)) {
      return { matched: false, reason: '正负号相反' };
    }

    // Percent vs decimal equivalence (e.g. 25% === 0.25)
    if (
      (expectedVal.dimension === 'percent' && studentVal.dimension === 'none') ||
      (expectedVal.dimension === 'none' && studentVal.dimension === 'percent')
    ) {
      if (numbersClose(studentVal.baseValue, expectedVal.baseValue, relTol, absTol)) {
        return { matched: true, reason: '百分比与小数数值等价' };
      }
      return { matched: false, reason: '百分比数值不匹配' };
    }

    // Unit dimension check
    if (expectedVal.dimension !== 'none') {
      if (studentVal.dimension === 'none') {
        return { matched: false, reason: `缺少单位（期望量纲：${expectedVal.unitCanonical}）` };
      }
      if (studentVal.dimension !== expectedVal.dimension) {
        return {
          matched: false,
          reason: `单位量纲不匹配（学生：${studentVal.unitCanonical}，标准：${expectedVal.unitCanonical}）`,
        };
      }
      // Compare SI/primary base value AND optional IEC (1024 vs 1000) base value for KB/MB/GB
      const expCandidates = [expectedVal.baseValue];
      if (expectedVal.iecBaseValue !== undefined) expCandidates.push(expectedVal.iecBaseValue);
      const stuCandidates = [studentVal.baseValue];
      if (studentVal.iecBaseValue !== undefined) stuCandidates.push(studentVal.iecBaseValue);

      for (const sVal of stuCandidates) {
        for (const eVal of expCandidates) {
          if (numbersClose(sVal, eVal, relTol, absTol)) {
            return {
              matched: true,
              reason:
                studentVal.unitCanonical === expectedVal.unitCanonical
                  ? `数值与单位精确匹配（${expectedVal.unitCanonical}）`
                  : `单位换算等价匹配（${studentVal.unitCanonical} ↔ ${expectedVal.unitCanonical}）`,
            };
          }
        }
      }
      return {
        matched: false,
        reason: `换算后数值不相等（学生：${studentVal.raw}，标准：${expectedVal.raw}）`,
      };
    }

    // Dimensionless numeric comparison
    if (studentVal.dimension !== 'none') {
      return { matched: false, reason: `标准答案无单位，学生带有额外单位 ${studentVal.unitCanonical}` };
    }
    if (numbersClose(studentVal.numericValue, expectedVal.numericValue, relTol, absTol)) {
      return { matched: true, reason: '数学表达式/数值精确等价' };
    }
    return {
      matched: false,
      reason: `数值不相等（学生：${studentVal.numericValue}，标准：${expectedVal.numericValue}）`,
    };
  }

  return { matched: false, reason: '无法比对' };
}

function numbersClose(a: number, b: number, relTol: number, absTol: number): boolean {
  const diff = Math.abs(a - b);
  if (diff <= absTol) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return diff <= scale * relTol;
}

// ============================================================================
// 5. Calculation Question Requirement & Verification Entrypoint
// ============================================================================

const PROCESS_REQUIRED_RE =
  /写出(?:主要)?(?:计算)?(?:过程|步骤)|给出(?:计算|推导|求解)?(?:过程|步骤)|分步计算|详细步骤|推导过程|证明过程|写出(?:详细)?推导|需要(?:写出)?过程/;

const CRC_CONTEXT_RE = /CRC|循环冗余|生成多项式|模\s*2\s*除|余数|FCS/i;

export function detectRequiresCalculationProcess(question: Pick<SerializedQuestion, 'stem' | 'rubric' | 'type'>): boolean {
  if (question.type === 'proof') return true;
  const stem = String(question.stem || '');
  if (PROCESS_REQUIRED_RE.test(stem)) return true;
  // If rubric explicitly defines >= 2 process/formula scoring steps
  const rubric = Array.isArray(question.rubric) ? question.rubric : [];
  if (rubric.length >= 2) {
    const processKeywords = rubric.filter((r) => /公式|步骤|过程|推导|列出|代入|计算/.test(String(r)));
    if (processKeywords.length >= 1) return true;
  }
  return false;
}

function detectRequiredRadix(stem: string): 2 | 8 | 16 | null {
  if (/用二进制表示|转为二进制|转换为二进制|二进制形式/.test(stem)) return 2;
  if (/用十六进制表示|转为十六进制|转换为十六进制|十六进制形式/.test(stem)) return 16;
  if (/用八进制表示|转为八进制|转换为八进制|八进制形式/.test(stem)) return 8;
  return null;
}

export interface CalculationFastGradeDecision {
  /** 'resolved' means deterministic local grading produced a final GradeOutcome (0 AI calls!). */
  decision: 'resolved' | 'needs_step_ai' | 'fallback_ai';
  resultMatched: boolean;
  requiresProcess: boolean;
  hasStepsInText: boolean;
  parsedStudentSummary: string;
  parsedExpectedSummary: string;
  reason: string;
  earnedScore?: number;
  isCorrect?: boolean;
  rubricBreakdown?: RubricPointResult[];
  feedbackMarkdown?: string;
  basis?: GradingBasis;
}

/**
 * Evaluates a calculation question locally BEFORE invoking any AI model.
 * Guarantees:
 *  - Final-answer-only questions with verified exact/equivalent result -> instant full score (0 AI calls).
 *  - Process-required questions where student wrote ONLY a bare final number (no steps, no handwriting) ->
 *    awards ONLY the result portion (e.g. 30% of score) with explicit feedback, NEVER blind full marks!
 *  - Process-required questions with steps + matched final result -> routes to lightweight step verification
 *    (or fast partial check) so valid process earns full credit while fabricated/wrong steps are caught.
 *  - Wrong final answer WITH steps (or handwriting) -> routes to process-credit AI so valid intermediate steps
 *    still earn fair partial credit!
 *  - Wrong final answer with NO steps and NO handwriting -> instant 0 score locally (0 AI calls!).
 */
export function evaluateCalculationLocally(params: {
  question: SerializedQuestion;
  userAnswer: string;
  hasFormalHandwriting: boolean;
  maxScore: number;
}): CalculationFastGradeDecision {
  const { question, userAnswer, hasFormalHandwriting, maxScore } = params;
  const safeMax = Number(maxScore) > 0 ? Number(maxScore) : 10;
  const requiresProcess = detectRequiresCalculationProcess(question);
  const isCrc = CRC_CONTEXT_RE.test(`${question.stem || ''} ${question.answer || ''}`);
  const requiredRadix = detectRequiredRadix(question.stem || '');

  const expectedRaw = String(question.answer || '').trim();
  const studentRaw = String(userAnswer || '').trim();

  if (!expectedRaw || !studentRaw) {
    return {
      decision: 'fallback_ai',
      resultMatched: false,
      requiresProcess,
      hasStepsInText: false,
      parsedStudentSummary: '',
      parsedExpectedSummary: '',
      reason: '缺少可本地解析的标准答案或文本作答',
    };
  }

  // Case A: Multi-part ordered calculation answers (e.g. "(1) 10ms (2) 20Mbps")
  const expParts = splitOrderedMultiPart(expectedRaw);
  const stuParts = splitOrderedMultiPart(studentRaw);
  if (expParts && expParts.length >= 2) {
    if (stuParts && stuParts.length === expParts.length) {
      let matchedCount = 0;
      const partRubric: RubricPointResult[] = [];
      const perPartMax = Math.round((safeMax / expParts.length) * 2) / 2;
      let allParseable = true;

      for (let i = 0; i < expParts.length; i++) {
        const expSeg = extractFinalAnswerSegment(expParts[i]).segment;
        const stuSeg = extractFinalAnswerSegment(stuParts[i]).segment;
        const pExp = parseCalcValue(expSeg, { isCrc });
        const pStu = parseCalcValue(stuSeg, { isCrc });
        if (!pExp || !pStu) {
          allParseable = false;
          break;
        }
        const cmp = compareParsedValues(pStu, pExp, { requiredRadix });
        const isLast = i === expParts.length - 1;
        const itemMax = isLast ? Math.max(0.5, Math.round((safeMax - perPartMax * (expParts.length - 1)) * 2) / 2) : perPartMax;
        if (cmp.matched) {
          matchedCount += 1;
          partRubric.push({
            point: `第 (${i + 1}) 问结果`,
            earned: itemMax,
            max: itemMax,
            comment: cmp.reason,
          });
        } else {
          partRubric.push({
            point: `第 (${i + 1}) 问结果`,
            earned: 0,
            max: itemMax,
            comment: cmp.reason,
          });
        }
      }

      if (allParseable) {
        const hasSteps = extractFinalAnswerSegment(studentRaw).hasSteps;
        if (!requiresProcess && !hasFormalHandwriting) {
          const earned = Math.min(
            safeMax,
            Math.round(partRubric.reduce((s, r) => s + r.earned, 0) * 2) / 2
          );
          const isCorrect = earned >= Math.round(safeMax * 0.6 * 2) / 2;
          return {
            decision: 'resolved',
            resultMatched: matchedCount === expParts.length,
            requiresProcess: false,
            hasStepsInText: hasSteps,
            parsedStudentSummary: stuParts.join(' ; '),
            parsedExpectedSummary: expParts.join(' ; '),
            reason: `多问计算题本地核验完成（命中 ${matchedCount}/${expParts.length} 问）`,
            earnedScore: earned,
            isCorrect,
            rubricBreakdown: partRubric,
            feedbackMarkdown:
              matchedCount === expParts.length
                ? `**本地快速验算通过**：全部 ${expParts.length} 问计算结果与标准答案一致，得满分 ${earned}/${safeMax} 分。`
                : `**本地快速验算完成**：${matchedCount}/${expParts.length} 问结果正确，得 ${earned}/${safeMax} 分。请核对失分小问的数值与单位。`,
            basis: {
              tier: 'local_calculation',
              methodLabel: '计算题本地速判',
              rationale: `多问结果按顺序解析比对，命中 ${matchedCount}/${expParts.length}`,
              usedAi: false,
              usedVision: false,
              parsedStudentAnswer: stuParts.join(' ; '),
              parsedExpectedAnswer: expParts.join(' ; '),
              canGenerateDetail: true,
            },
          };
        }
      }
    }
    return {
      decision: 'fallback_ai',
      resultMatched: false,
      requiresProcess,
      hasStepsInText: extractFinalAnswerSegment(studentRaw).hasSteps,
      parsedStudentSummary: stuParts ? stuParts.join(' ; ') : studentRaw.slice(0, 80),
      parsedExpectedSummary: expParts.join(' ; '),
      reason: '多问计算题需结合步骤或完整结构进一步评审',
    };
  }

  // Case B: Single-result (or labeled multi-field like TCP seq/ack) calculation
  const expFinal = extractFinalAnswerSegment(expectedRaw);
  const stuFinal = extractFinalAnswerSegment(studentRaw);
  const parsedExpected = parseCalcValue(expFinal.segment, { isCrc });
  const parsedStudent = parseCalcValue(stuFinal.segment, { isCrc });

  if (!parsedExpected || !parsedStudent) {
    return {
      decision: 'fallback_ai',
      resultMatched: false,
      requiresProcess,
      hasStepsInText: stuFinal.hasSteps,
      parsedStudentSummary: stuFinal.segment,
      parsedExpectedSummary: expFinal.segment,
      reason: !parsedExpected ? '标准答案含复杂文本/公式，转语义与推导评分' : '学生作答未解析出独立终值，转AI评估步骤',
    };
  }

  const cmp = compareParsedValues(parsedStudent, parsedExpected, { requiredRadix });

  if (cmp.matched) {
    // 1. Final-answer-only question -> immediate full marks locally!
    if (!requiresProcess) {
      return {
        decision: 'resolved',
        resultMatched: true,
        requiresProcess: false,
        hasStepsInText: stuFinal.hasSteps,
        parsedStudentSummary: stuFinal.segment,
        parsedExpectedSummary: expFinal.segment,
        reason: cmp.reason,
        earnedScore: safeMax,
        isCorrect: true,
        rubricBreakdown: [
          {
            point: '最终计算结果',
            earned: safeMax,
            max: safeMax,
            comment: cmp.reason,
          },
        ],
        feedbackMarkdown: `**计算结果正确（本地速判）**：${cmp.reason}。`,
        basis: {
          tier: 'local_calculation',
          methodLabel: '计算题本地速判',
          rationale: cmp.reason,
          usedAi: false,
          usedVision: false,
          parsedStudentAnswer: stuFinal.segment,
          parsedExpectedAnswer: expFinal.segment,
          canGenerateDetail: true,
        },
      };
    }

    // 2. Process-required question, student wrote ONLY a bare final result (NO steps & NO handwriting)!
    if (!stuFinal.hasSteps && !hasFormalHandwriting) {
      const resultMax = Math.max(0.5, Math.round(safeMax * 0.3 * 2) / 2);
      const stepMax = Math.max(0.5, Math.round((safeMax - resultMax) * 2) / 2);
      return {
        decision: 'resolved',
        resultMatched: true,
        requiresProcess: true,
        hasStepsInText: false,
        parsedStudentSummary: stuFinal.segment,
        parsedExpectedSummary: expFinal.segment,
        reason: '最终结果正确，但本题要求写出计算过程，未提供推导步骤，仅给结果分',
        earnedScore: resultMax,
        isCorrect: false,
        rubricBreakdown: [
          {
            point: '计算过程与公式推导',
            earned: 0,
            max: stepMax,
            comment: '本题要求写出计算过程，未提供有效推导步骤',
          },
          {
            point: '最终计算结果',
            earned: resultMax,
            max: resultMax,
            comment: `${cmp.reason}（仅计结果分）`,
          },
        ],
        feedbackMarkdown: `**最终结果正确，但缺少必要计算步骤**：本题明确要求写出计算过程，当前仅提交了最终数值 \`${stuFinal.segment}\`，按规则仅给予结果分 **${resultMax}/${safeMax}** 分。请补充完整公式与推导过程。`,
        basis: {
          tier: 'local_calculation',
          methodLabel: '计算题本地速判（缺步骤扣分）',
          rationale: '结果校验一致，但缺少必需解题步骤，按结果分比例给分',
          usedAi: false,
          usedVision: false,
          parsedStudentAnswer: stuFinal.segment,
          parsedExpectedAnswer: expFinal.segment,
          canGenerateDetail: true,
        },
      };
    }

    // 3. Process-required question AND student wrote steps (or attached handwriting) -> targeted fast step verification
    return {
      decision: 'needs_step_ai',
      resultMatched: true,
      requiresProcess: true,
      hasStepsInText: stuFinal.hasSteps,
      parsedStudentSummary: stuFinal.segment,
      parsedExpectedSummary: expFinal.segment,
      reason: `最终结果已本地核验一致（${cmp.reason}），进入快速步骤核查`,
    };
  }

  // Final result did NOT match:
  // If student provided NO steps AND NO handwriting -> instant local 0 (no wasted AI call!)
  if (!stuFinal.hasSteps && !hasFormalHandwriting) {
    return {
      decision: 'resolved',
      resultMatched: false,
      requiresProcess,
      hasStepsInText: false,
      parsedStudentSummary: stuFinal.segment,
      parsedExpectedSummary: expFinal.segment,
      reason: cmp.reason,
      earnedScore: 0,
      isCorrect: false,
      rubricBreakdown: [
        {
          point: '计算结果核验',
          earned: 0,
          max: safeMax,
          comment: cmp.reason,
        },
      ],
      feedbackMarkdown: `**计算结果有误（本地速判）**：${cmp.reason}。未发现可给过程分的计算步骤，本题得 0 分。`,
      basis: {
        tier: 'local_calculation',
        methodLabel: '计算题本地速判',
        rationale: cmp.reason,
        usedAi: false,
        usedVision: false,
        parsedStudentAnswer: stuFinal.segment,
        parsedExpectedAnswer: expFinal.segment,
        canGenerateDetail: true,
      },
    };
  }

  // Final result wrong, BUT student wrote steps or uploaded handwriting -> evaluate partial process credit!
  return {
    decision: 'needs_step_ai',
    resultMatched: false,
    requiresProcess,
    hasStepsInText: stuFinal.hasSteps,
    parsedStudentSummary: stuFinal.segment,
    parsedExpectedSummary: expFinal.segment,
    reason: `最终结果不匹配（${cmp.reason}），但包含解题步骤，转过程分评估`,
  };
}
