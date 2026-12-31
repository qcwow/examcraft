/**
 * Pure, DOM-free utilities for Mermaid diagram detection, streaming-safe Markdown
 * preprocessing, double-fence prevention, safe truncation, and backward-compatible
 * syntax fallback normalization.
 *
 * Original diagram source is NEVER mutated in storage or in the "View Source" panel;
 * compatibility normalization is only attempted as a fallback candidate if raw
 * `mermaid.parse()` fails.
 */

const MERMAID_HEADER_RE =
  /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram-v2|stateDiagram|erDiagram|gantt|pie|mindmap|timeline|gitGraph|journey|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta)\b/i;

const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})([^\r\n]*)$/;

export function stripOuterMermaidFences(raw: string): string {
  const normalized = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const fenceMatch = normalized.match(/^`{3,}(?:mermaid)?[ \t]*\n([\s\S]*?)\n`{3,}[ \t]*$/i);
  if (fenceMatch) {
    const inner = fenceMatch[1].trim();
    // Only unwrap if there isn't another closing/opening fence pair inside (multi-diagram payload)
    if (!/^`{3,}/m.test(inner)) {
      return inner;
    }
  }
  return normalized;
}

/**
 * Format raw or already-fenced Mermaid code for `<RichContent />` without ever
 * double-wrapping ```` ```mermaid ```` fences (fixes 56+ historical questions whose
 * `reference_diagram_code` already includes Markdown fences or multiple diagrams).
 */
export function formatMermaidMarkdown(raw: string | null | undefined): string {
  const trimmed = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return '';

  // Already contains one or more ```mermaid fenced blocks (possibly multiple diagrams)
  if (/^`{3,}mermaid\b/im.test(trimmed)) {
    return trimmed;
  }

  // Wrapped in generic ``` ... ``` fence without language tag
  const bareFence = trimmed.match(/^`{3,}[ \t]*\n([\s\S]*?)\n`{3,}[ \t]*$/);
  if (bareFence && !/^`{3,}/m.test(bareFence[1])) {
    return `\`\`\`mermaid\n${bareFence[1].trim()}\n\`\`\``;
  }

  return `\`\`\`mermaid\n${trimmed}\n\`\`\``;
}

/**
 * Normalize LaTeX delimiters `\(...\)` and `\[...\]` into `$...$` and `$$...$$`,
 * strictly skipping fenced code blocks and inline backtick code spans so Mermaid,
 * C++, Python, and shell blocks are never corrupted.
 */
export function normalizeMathDelimitersSafe(text: string): string {
  if (!text) return '';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  let proseBuffer: string[] = [];
  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    const chunk = proseBuffer.join('\n');
    proseBuffer = [];
    out.push(normalizeMathInProse(chunk));
  };

  for (const line of lines) {
    if (!inFence) {
      const m = line.match(FENCE_OPEN_RE);
      if (m) {
        flushProse();
        inFence = true;
        fenceChar = m[2][0];
        fenceLen = m[2].length;
        out.push(line);
        continue;
      }
      proseBuffer.push(line);
    } else {
      out.push(line);
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed.split('').every((ch) => ch === fenceChar)
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  flushProse();
  return out.join('\n');
}

function normalizeMathInProse(prose: string): string {
  // Split around inline code spans (`...`, ``...``, etc.) so inline code is untouched
  const parts = prose.split(/(`+[^`]*?`+)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // inline code span
      return part
        .replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => `$$\n${String(inner).trim()}\n$$`)
        .replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => `$${String(inner).trim()}$`);
    })
    .join('');
}

export interface PreprocessRichContentOptions {
  /**
   * When true (AI streaming or live typing), any unclosed ```mermaid fenced block
   * at the end of the text is converted into a closed ```mermaid-streaming sentinel
   * block so the UI displays a calm "图表生成中" placeholder without triggering Mermaid.
   */
  streaming?: boolean;
}

export interface PreprocessRichContentResult {
  markdown: string;
  hasUnclosedMermaid: boolean;
}

/**
 * Preprocess Markdown for `<RichContent />`:
 * 1. Converts unclosed ```mermaid fences into ```mermaid-streaming during streaming.
 * 2. Normalizes LaTeX delimiters outside code blocks and inline code.
 */
export function preprocessMarkdownForRichContent(
  content: string,
  options: PreprocessRichContentOptions = {}
): PreprocessRichContentResult {
  if (!content) return { markdown: '', hasUnclosedMermaid: false };
  const normalizedLines = content.replace(/\r\n?/g, '\n').split('\n');

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let fenceStartIdx = -1;

  for (let i = 0; i < normalizedLines.length; i++) {
    const line = normalizedLines[i];
    if (!inFence) {
      const m = line.match(FENCE_OPEN_RE);
      if (m) {
        inFence = true;
        fenceChar = m[2][0];
        fenceLen = m[2].length;
        fenceLang = (m[3] || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
        fenceStartIdx = i;
      }
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed.split('').every((ch) => ch === fenceChar)
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceLang = '';
        fenceStartIdx = -1;
      }
    }
  }

  let hasUnclosedMermaid = false;
  if (inFence && fenceLang === 'mermaid' && fenceStartIdx >= 0) {
    hasUnclosedMermaid = true;
    if (options.streaming) {
      const openMatch = normalizedLines[fenceStartIdx].match(FENCE_OPEN_RE);
      const indent = openMatch?.[1] || '';
      const ticks = fenceChar.repeat(fenceLen);
      normalizedLines[fenceStartIdx] = `${indent}${ticks}mermaid-streaming`;
      normalizedLines.push(`${indent}${ticks}`);
    }
  }

  const joined = normalizedLines.join('\n');
  return {
    markdown: normalizeMathDelimitersSafe(joined),
    hasUnclosedMermaid,
  };
}

/**
 * Safely truncate Markdown previews (e.g., question bank card stems) so we never
 * slice a ```mermaid / code fence or $$ math block in half.
 */
export function truncateMarkdownSafely(text: string, maxChars = 260): string {
  const raw = String(text || '');
  if (raw.length <= maxChars) return raw;

  let slice = raw.slice(0, maxChars);

  // Check if slice leaves a fenced code block unclosed
  const lines = slice.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let lastFenceStartLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const m = line.match(FENCE_OPEN_RE);
      if (m) {
        inFence = true;
        fenceChar = m[2][0];
        fenceLen = m[2].length;
        lastFenceStartLine = i;
      }
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed.split('').every((ch) => ch === fenceChar)
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        lastFenceStartLine = -1;
      }
    }
  }

  if (inFence && lastFenceStartLine >= 0) {
    const beforeFence = lines.slice(0, lastFenceStartLine).join('\n').trimEnd();
    return beforeFence ? `${beforeFence}\n\n…（含图表/代码，点击展开查看完整内容）` : '（含图表/代码，点击展开查看完整内容）';
  }

  // Check if slice leaves a $$ display math block unclosed
  const mathBlockCount = (slice.match(/\$\$/g) || []).length;
  if (mathBlockCount % 2 === 1) {
    const lastIdx = slice.lastIndexOf('$$');
    if (lastIdx > 0) {
      slice = slice.slice(0, lastIdx).trimEnd();
    }
  }

  return `${slice}…`;
}

/**
 * Quote unquoted square-bracket node labels in flowchart/graph lines when the label
 * contains special characters like (), :, ::, /, ", <, >, or Chinese punctuation that
 * commonly confuse Mermaid v11's Jison parser.
 *
 * Preserves special Mermaid shapes: [[subroutine]], [(cylinder)], [/parallelogram/],
 * [\trapezoid\], ["already quoted"].
 */
function quoteUnsafeFlowchartLabels(line: string): string {
  // Mermaid v11 flowchart lexer does NOT support backslash-escaped `\"` inside quoted labels;
  // replace `\"` with `#quot;` (Mermaid's native double-quote entity) so C++ string literals render cleanly.
  const unescapedLine = line.replace(/\\"/g, '#quot;');

  // Handle subgraph ID[Label] where Label is unquoted and has special chars
  const subgraphMatch = unescapedLine.match(/^(\s*subgraph\s+[A-Za-z0-9_-]+\s*)\[([^"\]]+)\](\s*)$/);
  if (subgraphMatch) {
    const label = subgraphMatch[2].trim();
    if (/[()（）:：,，;；/<>{}]/.test(label)) {
      const safe = label.replace(/"/g, '#quot;');
      return `${subgraphMatch[1]}["${safe}"]${subgraphMatch[3]}`;
    }
    return unescapedLine;
  }

  // Handle node definitions like A[fs.seekg(0, ios::beg)] -> A["fs.seekg(0, ios::beg)"]
  let out = unescapedLine.replace(
    /(\b[A-Za-z0-9_\u4e00-\u9fff]+)\[([^[\]"\r\n]+)\]/g,
    (full, id: string, inner: string) => {
      const trimmed = inner.trim();
      // Skip special Mermaid node shapes: [(db)], [/trap/], [\trap\], [[sub]]
      if (
        !trimmed ||
        trimmed.startsWith('"') ||
        trimmed.startsWith('(') ||
        trimmed.startsWith('/') ||
        trimmed.startsWith('\\') ||
        trimmed.startsWith('[')
      ) {
        return full;
      }
      if (/[()（）:：;；<>{}=]/.test(trimmed)) {
        const safe = trimmed.replace(/"/g, '#quot;');
        return `${id}["${safe}"]`;
      }
      return full;
    }
  );

  // Handle unquoted edge labels -->|text with (parens) or :| -> -->|"text..."|
  out = out.replace(/\|([^|"\r\n]+)\|/g, (full, label: string) => {
    const trimmed = label.trim();
    if (!trimmed || trimmed.startsWith('"')) return full;
    if (/[()（）:：;；<>{}\[\]]/.test(trimmed)) {
      const safe = trimmed.replace(/"/g, '#quot;');
      return `|"${safe}"|`;
    }
    return full;
  });

  return out;
}

/**
 * Fix stateDiagram / stateDiagram-v2 transition labels containing `::` (e.g. `ios::ate`)
 * which Mermaid v11 lexes as a class-shorthand token and throws a Parse Error on.
 */
function sanitizeStateDiagramLine(line: string): string {
  const m = line.match(/^(\s*[^\r\n]+?-->\s*[^\r\n:]+?)(\s*:\s*)(.+)$/);
  if (!m) return line;
  const [, left, , label] = m;
  // Replace `::` inside transition labels with Unicode ratio `∶∶` (visually identical, parser-safe)
  const safeLabel = label.replace(/::/g, '∶∶');
  return `${left} : ${safeLabel}`;
}

/**
 * Fix sequenceDiagram message lines containing `;` (treated as statement terminator by Mermaid).
 */
function sanitizeSequenceDiagramLine(line: string): string {
  const m = line.match(/^(\s*[^:\r\n]+?(?:->>|-->>|->|-->|-x|--x|-\)|--\))[^:\r\n]*:\s*)(.+)$/);
  if (!m) return line;
  const [, prefix, msg] = m;
  return `${prefix}${msg.replace(/;/g, '；')}`;
}

/**
 * Produce a conservative compatibility-normalized version of a Mermaid diagram.
 * Only used as a fallback if `mermaid.parse(original)` fails.
 */
export function sanitizeMermaidForCompatibility(raw: string): string {
  let text = stripOuterMermaidFences(raw);
  if (!text) return '';

  // Remove BOM & zero-width chars, normalize NBSP & fullwidth indentation spaces
  text = text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/^[ \t\u3000]+/gm, (ws) => ws.replace(/\u3000/g, '  '));

  // If entire diagram collapsed into a single line with literal `\n` escapes, restore newlines
  if (!text.includes('\n') && /\\n/.test(text)) {
    text = text.replace(/\\n/g, '\n');
  }

  let lines = text.split('\n');

  // Drop leading prose lines if a valid Mermaid header appears within the first few lines
  const headerIdx = lines.findIndex((l) => {
    const t = l.trim();
    return t && !t.startsWith('%%') && MERMAID_HEADER_RE.test(t);
  });
  if (headerIdx > 0 && headerIdx <= 4) {
    lines = lines.slice(headerIdx);
  }

  // Drop trailing closing fence if an unclosed/mismatched fence remained
  while (lines.length > 0 && /^`{3,}\s*$/.test(lines[lines.length - 1].trim())) {
    lines.pop();
  }

  const firstDirective = (
    lines.find((l) => l.trim() && !l.trim().startsWith('%%')) || ''
  )
    .trim()
    .split(/\s+/)[0]
    ?.toLowerCase();

  const isFlowchart = firstDirective === 'flowchart' || firstDirective === 'graph';
  const isState = firstDirective === 'statediagram-v2' || firstDirective === 'statediagram';
  const isSequence = firstDirective === 'sequencediagram';

  lines = lines
    // Remove malformed init directives that could break strict mode
    .filter((l) => !/^\s*%%\{.*\}%%\s*$/.test(l))
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('%%')) return line;

      // Normalize Unicode arrow typos used as connectors outside quoted text
      let updated = line.replace(/(?<=\s)(?:——>|—>|–>)(?=\s)/g, '-->');

      if (isFlowchart) {
        updated = quoteUnsafeFlowchartLabels(updated);
      } else if (isState) {
        updated = sanitizeStateDiagramLine(updated);
      } else if (isSequence) {
        updated = sanitizeSequenceDiagramLine(updated);
      }
      return updated;
    });

  return lines.join('\n').trim();
}

/**
 * Return ordered candidate Mermaid sources to try parsing:
 * 1. Original source (with only outer accidental ```mermaid fences stripped)
 * 2. Compatibility-sanitized source (only if different from #1)
 */
export function buildMermaidParseCandidates(rawCode: string): string[] {
  const primary = stripOuterMermaidFences(rawCode);
  if (!primary) return [];
  const candidates = [primary];
  const fallback = sanitizeMermaidForCompatibility(primary);
  if (fallback && fallback !== primary) {
    candidates.push(fallback);
  }
  return candidates;
}
