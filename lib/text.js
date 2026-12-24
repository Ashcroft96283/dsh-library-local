/**
 * Deterministic, offline text utilities for the library:
 * normalization, Chinese-friendly term extraction, ranking, extractive
 * summaries and cited passage retrieval. No network or model calls.
 */

const HAN_RUN = /^\p{Script=Han}+$/u;
const STOP_PHRASES = [
  '有没有', '有哪些', '有什么', '为什么', '是什么', '是多少', '怎么样', '怎么办',
  '我的', '你的', '他的', '她的', '它的', '咱们', '我们', '你们', '他们',
  '什么', '怎么', '如何', '是否', '可以', '请问', '一下', '告诉',
  '这个', '那个', '这些', '那些', '哪些', '哪个', '哪里', '多少',
  '吗', '呢', '啊', '吧', '呀', '的', '了', '是', '我', '你', '他', '她', '它'
];
const STOP_GRAM = new Set([
  '我的', '你的', '什么', '怎么', '如何', '是否', '可以', '请问',
  '这个', '那个', '哪些', '哪个', '我们', '你们', '他们', '告诉',
  '一下', '是多', '是什', '么是', '多少', '为什', '什么'
]);
const STOP_RE = new RegExp(STOP_PHRASES.slice().sort((a, b) => b.length - a.length)
  .map(escapeRegExp).join('|'), 'gu');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** NFKC + lowercase, used for every comparison and ranking operation. */
export function normalizeForSearch(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

/** Remove conversational filler from a query; never used to rewrite stored text. */
export function compactQuery(query) {
  return normalizeForSearch(query).replace(STOP_RE, ' ').replace(/[^\p{L}\p{N}_.\-/\s]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

/**
 * Build weighted query terms: whole Han runs, Han n-grams (2–4), and Latin /
 * numeric tokens. The map keeps the strongest weight for each term.
 */
export function extractTerms(query) {
  const raw = String(query ?? '').trim();
  const compact = compactQuery(raw);
  const map = new Map();
  const add = (term, weight) => {
    if (!term) return;
    map.set(term, Math.max(map.get(term) ?? 0, weight));
  };
  const chunks = compact.match(/[a-z0-9][a-z0-9_.\-/]*|\p{Script=Han}+/gu) ?? [];
  const charLength = (token) => Array.from(token).length;
  const hasMultiCharTerm = chunks.some(token => HAN_RUN.test(token)
    ? charLength(token) >= 2
    : token.length >= 2 || /\d/.test(token));
  for (const token of chunks) {
    if (HAN_RUN.test(token)) {
      const length = charLength(token);
      if (length >= 2) add(token, 1.1);
      // A lone common character such as 有/在 only carries signal when the
      // whole query is that character; alongside longer words it is noise.
      else if (!hasMultiCharTerm) add(token, 0.9);
      for (let size = 2; size <= 4 && size <= length; size += 1) {
        for (let index = 0; index + size <= length; index += 1) {
          const gram = token.slice(index, index + size);
          if (STOP_GRAM.has(gram)) continue;
          add(gram, size === 2 ? 0.42 : 0.28);
        }
      }
    } else if (token.length >= 2 || /\d/.test(token)) {
      add(token, 1.2);
    }
  }
  return {
    raw,
    compact,
    compactNoSpace: compact.replace(/\s+/g, ''),
    terms: [...map].map(([term, weight]) => ({ term, weight })).sort((a, b) =>
      b.weight - a.weight || b.term.length - a.term.length || a.term.localeCompare(b.term)),
  };
}

/** Count non-overlapping? No—count every occurrence, capped for long documents. */
export function countOccurrences(haystack, needle, cap = 400) {
  if (!needle || !haystack) return 0;
  let count = 0;
  let index = 0;
  while (count < cap) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + Math.max(1, needle.length);
  }
  return count;
}

function lowerText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

/**
 * Score one document against a prepared query. Fields are normalized by the
 * caller (or here when `fields` has raw strings).
 */
export function scoreFields(fields, info) {
  if (!info.terms.length) return 0;
  const title = lowerText(fields.title ?? '');
  const tags = lowerText(Array.isArray(fields.tags) ? fields.tags.join(' ') : fields.tags ?? '');
  const summary = lowerText(fields.summary ?? '');
  const content = lowerText(fields.content ?? '');
  let score = 0;
  for (const { term, weight } of info.terms) {
    const tHit = countOccurrences(title, term);
    const gHit = countOccurrences(tags, term);
    const sHit = countOccurrences(summary, term);
    const cHit = countOccurrences(content, term);
    score += weight * (
      (tHit ? 6.5 * Math.log1p(tHit) : 0)
      + (gHit ? 4.5 * Math.log1p(gHit) : 0)
      + (sHit ? 2.8 * Math.log1p(sHit) : 0)
      + (cHit ? 0.62 * Math.log1p(cHit) : 0)
    );
  }
  if (info.compact.length >= 2) {
    if (title.includes(info.compact)) score += 11;
    if (summary.includes(info.compact)) score += 5;
    if (content.includes(info.compact)) score += 2.2;
  }
  if (info.compactNoSpace.length >= 2 && info.compactNoSpace !== info.compact) {
    if (title.includes(info.compactNoSpace)) score += 6;
    if (content.includes(info.compactNoSpace)) score += 1.2;
  }
  return score;
}

/** A short context window around the first meaningful hit. */
export function makeSnippet(content, info, maxLength = 240) {
  const raw = String(content ?? '');
  if (!raw) return '';
  const lower = lowerText(raw);
  const probes = [info.compact, info.compactNoSpace, ...info.terms.map(term => term.term)]
    .filter(value => value && value.length >= 2);
  let position = -1;
  for (const probe of probes) {
    position = lower.indexOf(probe);
    if (position >= 0) break;
  }
  if (position < 0) position = 0;
  let start = Math.max(0, position - Math.floor(maxLength * 0.32));
  if (start > 0) {
    const lineBreak = raw.lastIndexOf('\n', start);
    const sentence = Math.max(raw.lastIndexOf('。', start), raw.lastIndexOf('！', start), raw.lastIndexOf('？', start));
    const boundary = Math.max(lineBreak, sentence);
    if (boundary >= 0 && start - boundary < maxLength * 0.45) start = boundary + 1;
  }
  let end = Math.min(raw.length, start + maxLength);
  if (end < raw.length) {
    const nextBreak = Math.max(raw.lastIndexOf('\n', end), raw.lastIndexOf('。', end), raw.lastIndexOf('！', end), raw.lastIndexOf('？', end));
    if (nextBreak > start + maxLength * 0.55) end = nextBreak + 1;
  }
  const body = raw.slice(start, end).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return `${start > 0 ? '…' : ''}${body}${end < raw.length ? '…' : ''}`;
}

/**
 * Rank every matching document for a query, unpaged. `pool` entries are
 * `{ meta, content }`.
 * @returns {{item: {meta: object, content: string}, score: number, snippet: string}[]}
 */
export function rankDocuments(pool, query) {
  const info = extractTerms(query);
  if (!info.terms.length) return [];
  const matches = [];
  for (const item of pool) {
    const meta = item.meta;
    const score = scoreFields({
      title: meta.title,
      tags: meta.tags,
      summary: meta.summary,
      content: item.content,
    }, info);
    if (score <= 0) continue;
    matches.push({ item, score, snippet: makeSnippet(item.content || meta.summary || '', info) });
  }
  matches.sort((a, b) => b.score - a.score
    || String(b.item.meta.updatedAt ?? '').localeCompare(String(a.item.meta.updatedAt ?? ''))
    || String(a.item.meta.id).localeCompare(String(b.item.meta.id)));
  return matches.map(match => ({ ...match, score: Math.round(match.score * 1000) / 1000 }));
}

/** Paged ranked search; see {@link rankDocuments}. */
export function searchDocuments(pool, query, { limit = 20 } = {}) {
  return rankDocuments(pool, query).slice(0, Math.max(0, limit));
}

function cleanMarkdownLine(line) {
  return String(line)
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`]+/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripFencedCode(text) {
  return String(text).replace(/```[\s\S]*?```/g, '\n').replace(/~~~[\s\S]*?~~~/g, '\n');
}

/**
 * Extractive summary. It selects up to a few real source sentences and keeps
 * their original order; it never synthesizes new claims.
 */
export function summarizeText(content, { title = '', maxLength = 240 } = {}) {
  let text = stripFencedCode(String(content ?? '').replace(/^\uFEFF/, ''));
  text = text.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const rawLines = text.split('\n');
  const candidates = [];
  let order = 0;
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^```/.test(trimmed) || /^\|?[\s:|-]+\|?$/.test(trimmed)) continue;
    const cleaned = cleanMarkdownLine(trimmed);
    if (cleaned.length < 10 && !/^#/.test(trimmed)) continue;
    if (/^https?:\/\//i.test(cleaned) || /^!\[/.test(trimmed)) continue;
    const pieces = cleaned.split(/(?<=[。！？!?])/u).map(part => part.trim()).filter(Boolean);
    for (const piece of pieces) {
      if (piece.length < 8) continue;
      candidates.push({ text: piece, order: order++, heading: /^#{1,6}\s/.test(trimmed) });
      if (candidates.length >= 260) break;
    }
    if (candidates.length >= 260) break;
  }
  if (!candidates.length) {
    const fallback = cleanMarkdownLine(stripFencedCode(String(content ?? '')).replace(/\s+/g, ' '));
    return fallback.slice(0, Math.max(20, maxLength));
  }
  const titleTerms = extractTerms(title).terms.filter(term => term.term.length >= 2);
  const ranked = candidates.map(candidate => {
    const lower = candidate.text.toLowerCase();
    let score = 0;
    for (const { term, weight } of titleTerms) {
      if (lower.includes(term.term)) score += weight * 2.5;
    }
    const len = candidate.text.length;
    if (len >= 22 && len <= 120) score += 2.2;
    else if (len > 120 && len <= 220) score += 1.2;
    else if (len > 220) score -= 1.2;
    if (candidate.heading) score -= 0.6;
    if (candidate.order < 12) score += 1.5;
    if (candidate.order < 4) score += 0.7;
    return { ...candidate, score };
  }).sort((a, b) => b.score - a.score || a.order - b.order);
  const picked = [];
  let total = 0;
  for (const candidate of ranked) {
    if (picked.length >= 4) break;
    const addition = candidate.text.length + (picked.length ? 1 : 0);
    if (total + addition > maxLength) {
      if (!picked.length) {
        picked.push({ ...candidate, text: candidate.text.slice(0, maxLength - 1).trimEnd() + '…' });
      }
      continue;
    }
    picked.push(candidate);
    total += addition;
  }
  picked.sort((a, b) => a.order - b.order);
  let summary = picked.map(item => item.text).join(' ').replace(/\s+/g, ' ').trim();
  if (summary.length > maxLength) summary = summary.slice(0, maxLength - 1).trimEnd() + '…';
  return summary;
}

function pushWrapped(chunks, text, start, heading, maxChars) {
  let value = text.trim();
  if (!value) return;
  // start is approximate after trim; keep a consistent offset for the first chunk.
  let localStart = start;
  while (value.length > maxChars) {
    let cut = maxChars;
    const windowText = value.slice(0, maxChars);
    const boundary = Math.max(...['。', '！', '？', '；', '!', '?', '\n'].map(char => windowText.lastIndexOf(char)));
    if (boundary >= Math.floor(maxChars * 0.45)) cut = boundary + 1;
    chunks.push({ text: value.slice(0, cut).trim(), start: localStart, heading });
    localStart += cut;
    value = value.slice(cut).trimStart();
  }
  if (value) chunks.push({ text: value, start: localStart, heading });
}

/**
 * Split a document into cited chunks. Headings and blank lines are natural
 * boundaries; very long single lines are split on punctuation/character limits.
 */
export function buildPassages(content, { maxChars = 520 } = {}) {
  const source = String(content ?? '').replace(/\r\n?/g, '\n');
  const chunks = [];
  let heading = '';
  let buffer = [];
  let bufferStart = 0;
  let bufferLength = 0;
  let cursor = 0;
  const flush = () => {
    if (!buffer.length) return;
    pushWrapped(chunks, buffer.join('\n'), bufferStart, heading, maxChars);
    buffer = [];
    bufferLength = 0;
  };
  for (const line of source.split('\n')) {
    const lineStart = cursor;
    cursor += line.length + 1;
    const trimmed = line.trim();
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flush();
      heading = cleanMarkdownLine(headingMatch[2]).slice(0, 80);
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    if (trimmed.length > maxChars || (bufferLength && bufferLength + trimmed.length + 1 > maxChars)) {
      flush();
    }
    if (!buffer.length) bufferStart = lineStart;
    buffer.push(trimmed);
    bufferLength += trimmed.length + (buffer.length > 1 ? 1 : 0);
  }
  flush();
  return chunks;
}

/**
 * Retrieve cited original passages relevant to a question. This is extractive
 * retrieval, not generated prose and not a semantic embedding model.
 */
export function answerFromDocuments(pool, query, { limit = 5 } = {}) {
  const info = extractTerms(query);
  if (!info.terms.length) {
    return { query: String(query ?? ''), matched: false, passages: [], note: '仅返回资料库内匹配的原文片段，不生成答案。' };
  }
  // Coverage is measured on atomic terms (2-char Han bigrams and ASCII words),
  // not on whole conversational runs that rarely occur verbatim.
  const atomicTerms = info.terms.filter(({ term }) => {
    const chars = Array.from(term);
    if (chars.length < 2) return false;
    return HAN_RUN.test(term) ? chars.length === 2 : true;
  });
  const coverageTerms = atomicTerms.length ? atomicTerms : info.terms;
  const coverageNames = new Set(coverageTerms.map(term => term.term));
  const totalWeight = coverageTerms.reduce((sum, term) => sum + term.weight, 0) || 1;
  const scored = [];
  for (const item of pool) {
    const meta = item.meta;
    const titleLower = lowerText(meta.title);
    const summaryLower = lowerText(meta.summary ?? '');
    const passages = buildPassages(item.content);
    for (const passage of passages) {
      const headingLower = lowerText(passage.heading);
      const excerptLower = lowerText(passage.text);
      let score = 0;
      let matchedWeight = 0;
      for (const { term, weight } of info.terms) {
        const hHit = countOccurrences(headingLower, term);
        const eHit = countOccurrences(excerptLower, term);
        const tHit = countOccurrences(titleLower, term);
        const sHit = countOccurrences(summaryLower, term);
        if (hHit || eHit) {
          if (coverageNames.has(term)) matchedWeight += weight;
          score += weight * ((hHit ? 2.2 * Math.log1p(hHit) : 0) + (eHit ? 1.1 * Math.log1p(eHit) : 0));
        }
        if (tHit) score += weight * 2.0 * Math.log1p(tHit);
        if (sHit) score += weight * 1.2 * Math.log1p(sHit);
      }
      if (info.compact.length >= 2) {
        if (excerptLower.includes(info.compact)) score += 5.5;
        else if (info.compactNoSpace.length >= 2 && excerptLower.includes(info.compactNoSpace)) score += 2.5;
        if (headingLower.includes(info.compact)) score += 3;
      }
      if (titleLower.includes(info.compact) && info.compact.length >= 2) score += 2.2;
      // Curated recommended snapshots outrank raw historical copies when both
      // match; history is still returned when no current document covers it.
      if (meta.recommended) score += 0.9;
      const coverage = matchedWeight / totalWeight;
      // Require one genuine atomic term match inside the passage; title and
      // summary hits only boost a passage, they never create a match alone.
      if (score < 0.3 || matchedWeight < 0.4) continue;
      scored.push({
        id: meta.id,
        title: meta.title,
        tags: meta.tags,
        heading: passage.heading,
        start: passage.start,
        excerpt: passage.text.slice(0, 700),
        score: Math.round(score * 100) / 100,
        coverage: Math.round(coverage * 100) / 100,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || b.coverage - a.coverage || a.title.localeCompare(b.title) || a.start - b.start);
  const seen = new Set();
  const picked = [];
  const perDocument = new Map();
  for (const row of scored) {
    const fingerprint = `${row.id}:${row.heading}:${row.start}:${row.excerpt.slice(0, 70)}`;
    if (seen.has(fingerprint)) continue;
    const count = perDocument.get(row.id) ?? 0;
    if (count >= 2) continue;
    seen.add(fingerprint);
    perDocument.set(row.id, count + 1);
    picked.push(row);
    if (picked.length >= limit) break;
  }
  return {
    query: String(query ?? ''),
    matched: picked.length > 0,
    passages: picked,
    note: '仅返回资料库内匹配的原文片段，不生成答案。',
  };
}
