'use strict';

function getWeightedLength(text) {
  if (typeof text !== 'string') {
    return 0;
  }
  let total = 0;
  for (const ch of text) {
    total += ch.codePointAt(0) > 255 ? 2 : 1;
  }
  return total;
}

function stripCodeFences(text) {
  let out = text.trim();
  const fullFenceMatch = out.match(/^```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```$/);
  if (fullFenceMatch) {
    out = fullFenceMatch[1].trim();
  }
  out = out.replace(/^```[a-zA-Z0-9_-]*\s*/gm, '').replace(/```$/gm, '');
  return out.trim();
}

function stripOuterQuotes(text) {
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
    ['「', '」'],
    ['『', '』'],
  ];
  let out = text.trim();
  let changed = true;
  while (changed && out.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (out.startsWith(open) && out.endsWith(close)) {
        out = out.slice(open.length, out.length - close.length).trim();
        changed = true;
        break;
      }
    }
  }
  return out;
}

function stripMarkdown(text) {
  return text
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1');
}

function stripHashtags(text) {
  let strippedTags = 0;
  const cleaned = text.replace(
    /(^|[ \t，。！？、；：,.!?;:])#([^\s#，。！？、；：,.!?;:]+)/gm,
    (_, prefix) => {
      strippedTags += 1;
      return prefix;
    }
  );
  return { text: cleaned, strippedTags };
}

function stripUrls(text) {
  let strippedUrls = 0;
  // 匹配 http:// 或 https:// 链接，避免误吞紧随其后的中文标点或正文
  const urlPattern = /https?:\/\/[^\s"'<>()（）\[\]【】，。！？、；：]+/gi;
  const cleaned = text.replace(urlPattern, () => {
    strippedUrls += 1;
    return '';
  });
  return { text: cleaned, strippedUrls };
}

function normalizeSpacing(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\(\s*\)|（\s*）/g, '')
    .trim();
}

function truncateWeighted(text, maxWeightedChars) {
  if (getWeightedLength(text) <= maxWeightedChars) {
    return { text, truncated: false };
  }

  const chars = Array.from(text);
  const ellipsis = '…';
  const ellipsisWeight = getWeightedLength(ellipsis); // 2

  let weight = 0;
  let maxFitIndex = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const chWeight = chars[i].codePointAt(0) > 255 ? 2 : 1;
    if (weight + chWeight > maxWeightedChars) {
      break;
    }
    weight += chWeight;
    maxFitIndex = i + 1;
  }

  const terminalPuncts = new Set(['。', '！', '？', '!', '?', '\n']);
  const softPuncts = new Set(['；', ';', '，', ',']);
  const minBoundaryIndex = Math.floor(maxFitIndex * 0.55);

  // 优先在自然句尾截断（无需追加省略号）
  for (let i = maxFitIndex - 1; i >= minBoundaryIndex; i -= 1) {
    if (terminalPuncts.has(chars[i])) {
      const candidate = chars
        .slice(0, chars[i] === '\n' ? i : i + 1)
        .join('')
        .trim();
      if (candidate.length > 0 && getWeightedLength(candidate) <= maxWeightedChars) {
        return { text: candidate, truncated: true };
      }
    }
  }

  // 其次在软断句符截断并加省略号
  let fitWithEllipsis = 0;
  let w2 = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const chWeight = chars[i].codePointAt(0) > 255 ? 2 : 1;
    if (w2 + chWeight + ellipsisWeight > maxWeightedChars) {
      break;
    }
    w2 += chWeight;
    fitWithEllipsis = i + 1;
  }

  const minSoftIndex = Math.floor(fitWithEllipsis * 0.55);
  for (let i = fitWithEllipsis - 1; i >= minSoftIndex; i -= 1) {
    if (softPuncts.has(chars[i])) {
      const candidate = `${chars.slice(0, i).join('').trim()}${ellipsis}`;
      if (getWeightedLength(candidate) <= maxWeightedChars) {
        return { text: candidate, truncated: true };
      }
    }
  }

  // 兜底硬截断并加省略号
  const fallback = `${chars.slice(0, fitWithEllipsis).join('').trimEnd()}${ellipsis}`;
  return { text: fallback, truncated: true };
}

function normalizeForSimilarity(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function extractBigrams(normalized) {
  const chars = Array.from(normalized);
  const set = new Set();
  if (chars.length === 0) {
    return set;
  }
  if (chars.length === 1) {
    set.add(chars[0]);
    return set;
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    set.add(chars[i] + chars[i + 1]);
  }
  return set;
}

function computeBigramJaccard(textA, textB) {
  const normA = normalizeForSimilarity(textA);
  const normB = normalizeForSimilarity(textB);
  if (!normA && !normB) {
    return 1;
  }
  if (!normA || !normB) {
    return 0;
  }
  if (normA === normB) {
    return 1;
  }

  const setA = extractBigrams(normA);
  const setB = extractBigrams(normB);
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function checkSimilarity(text, history = [], threshold = 0.72) {
  if (!Array.isArray(history) || history.length === 0) {
    return { ok: true, maxSimilarity: 0, mostSimilarRound: null };
  }

  let maxSimilarity = 0;
  let mostSimilarRound = null;
  let exactMatch = false;

  const normCurrent = normalizeForSimilarity(text);
  for (const item of history) {
    if (!item || typeof item.text !== 'string') {
      continue;
    }
    const sim = computeBigramJaccard(text, item.text);
    if (normCurrent === normalizeForSimilarity(item.text)) {
      exactMatch = true;
    }
    if (sim > maxSimilarity) {
      maxSimilarity = sim;
      mostSimilarRound = item.round ?? null;
    }
  }

  const passed = !exactMatch && maxSimilarity < threshold;
  return {
    ok: passed,
    exactMatch,
    maxSimilarity: Number(maxSimilarity.toFixed(4)),
    mostSimilarRound,
  };
}

function applyGuardrails(rawText, options = {}) {
  const settings = options.settings || {};
  const history = Array.isArray(options.history) ? options.history : [];
  const allowUrls = settings.allow_urls === true;
  const maxWeightedChars = Number.isFinite(settings.max_weighted_chars)
    ? settings.max_weighted_chars
    : 280;
  const similarityThreshold = Number.isFinite(settings.similarity_threshold)
    ? settings.similarity_threshold
    : 0.72;

  let text = typeof rawText === 'string' ? rawText : '';
  text = stripCodeFences(text);
  text = stripOuterQuotes(text);
  text = stripMarkdown(text);

  const tagResult = stripHashtags(text);
  text = tagResult.text;

  let strippedUrls = 0;
  if (!allowUrls) {
    const urlResult = stripUrls(text);
    text = urlResult.text;
    strippedUrls = urlResult.strippedUrls;
  }

  text = normalizeSpacing(text);
  text = stripOuterQuotes(text);

  if (!text) {
    return {
      ok: false,
      reason: 'empty_text',
      text: '',
      weightedLength: 0,
      maxSimilarity: 0,
      strippedUrls,
      strippedTags: tagResult.strippedTags,
      truncated: false,
    };
  }

  if (!allowUrls && /https?:\/\//i.test(text)) {
    return {
      ok: false,
      reason: 'url_blocked',
      text,
      weightedLength: getWeightedLength(text),
      maxSimilarity: 0,
      strippedUrls,
      strippedTags: tagResult.strippedTags,
      truncated: false,
    };
  }

  const truncResult = truncateWeighted(text, maxWeightedChars);
  text = truncResult.text;
  const weightedLength = getWeightedLength(text);

  const simResult = checkSimilarity(text, history, similarityThreshold);
  if (!simResult.ok) {
    return {
      ok: false,
      reason: simResult.exactMatch ? 'duplicate_exact' : 'similarity_exceeded',
      text,
      weightedLength,
      maxSimilarity: simResult.maxSimilarity,
      mostSimilarRound: simResult.mostSimilarRound,
      strippedUrls,
      strippedTags: tagResult.strippedTags,
      truncated: truncResult.truncated,
    };
  }

  return {
    ok: true,
    reason: null,
    text,
    weightedLength,
    maxSimilarity: simResult.maxSimilarity,
    mostSimilarRound: simResult.mostSimilarRound,
    strippedUrls,
    strippedTags: tagResult.strippedTags,
    truncated: truncResult.truncated,
  };
}

module.exports = {
  getWeightedLength,
  stripCodeFences,
  stripOuterQuotes,
  stripMarkdown,
  stripHashtags,
  stripUrls,
  truncateWeighted,
  computeBigramJaccard,
  checkSimilarity,
  applyGuardrails,
};
