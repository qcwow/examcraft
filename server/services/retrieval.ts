/**
 * Lightweight local Chinese + English BM25/keyword chunk retriever.
 * Keeps LLM prompts tightly focused on the most relevant textbook excerpts,
 * teacher key points, and past exam style samples without requiring an external vector DB.
 */

export interface TextChunk {
  id: string;
  sourceTitle: string;
  text: string;
}

function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];

  // English / code / math words
  const wordMatches = normalized.match(/[a-z0-9_]+/g);
  if (wordMatches) {
    for (const w of wordMatches) {
      if (w.length >= 2) tokens.push(w);
    }
  }

  // Chinese unigrams + bigrams for strong recall without heavy segmenter deps
  const cnRuns = normalized.match(/[\u4e00-\u9fa5]+/g);
  if (cnRuns) {
    for (const run of cnRuns) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]);
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

export function splitTextIntoChunks(sourceTitle: string, text: string, chunkSize = 1200): TextChunk[] {
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: TextChunk[] = [];
  let buf = '';
  let idx = 0;

  for (const p of paragraphs) {
    if (buf.length + p.length + 2 > chunkSize && buf.length > 200) {
      chunks.push({ id: `${sourceTitle}#${idx++}`, sourceTitle, text: buf });
      buf = p;
    } else {
      buf = buf ? `${buf}\n\n${p}` : p;
    }
  }
  if (buf) {
    chunks.push({ id: `${sourceTitle}#${idx++}`, sourceTitle, text: buf });
  }
  return chunks;
}

export function retrieveTopChunks(
  chunks: TextChunk[],
  query: string,
  topK = 5,
  maxTotalChars = 7500
): TextChunk[] {
  if (chunks.length === 0) return [];
  if (!query.trim()) {
    return takeWithinBudget(chunks, topK, maxTotalChars);
  }

  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) {
    return takeWithinBudget(chunks, topK, maxTotalChars);
  }

  const docTokenLists = chunks.map((c) => tokenize(c.text));
  const avgLen =
    docTokenLists.reduce((acc, t) => acc + t.length, 0) / Math.max(1, docTokenLists.length);

  // Document frequency
  const df = new Map<string, number>();
  for (const tokens of docTokenLists) {
    const seen = new Set(tokens);
    for (const tok of seen) {
      df.set(tok, (df.get(tok) || 0) + 1);
    }
  }

  const N = chunks.length;
  const k1 = 1.5;
  const b = 0.75;

  const scored = chunks.map((chunk, i) => {
    const tokens = docTokenLists[i];
    const tfMap = new Map<string, number>();
    for (const tok of tokens) {
      tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
    }

    let score = 0;
    const dl = tokens.length || 1;
    for (const qTok of queryTokens) {
      const tf = tfMap.get(qTok) || 0;
      if (tf === 0) continue;
      const docFreq = df.get(qTok) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgLen)));
    }
    return { chunk, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return takeWithinBudget(
    scored.map((s) => s.chunk),
    topK,
    maxTotalChars
  );
}

function takeWithinBudget(chunks: TextChunk[], topK: number, maxTotalChars: number): TextChunk[] {
  const picked: TextChunk[] = [];
  let total = 0;
  for (const c of chunks) {
    if (picked.length >= topK) break;
    if (total + c.text.length > maxTotalChars && picked.length > 0) break;
    picked.push(c);
    total += c.text.length;
  }
  return picked;
}

export function truncateText(text: string, maxChars: number): string {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.72);
  const tail = maxChars - head - 30;
  return `${text.slice(0, head)}\n\n...（中间略去 ${text.length - maxChars} 字）...\n\n${text.slice(-tail)}`;
}
