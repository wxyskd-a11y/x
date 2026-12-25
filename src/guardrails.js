'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson } = require('./store');

const CODE_FILE_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'markdown',
  'py', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'rs', 'go', 'java', 'kt',
  'html', 'htm', 'css', 'scss', 'less', 'sql', 'yml', 'yaml', 'toml',
  'env', 'log', 'tmp', 'csv', 'txt', 'sh', 'ps1', 'bat', 'cmd',
  'exe', 'dll', 'so', 'dylib', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'mp4', 'mov', 'zip', 'tar', 'gz', 'lock', 'bak', 'journal',
]);

const KNOWN_WEB_TLDS = new Set([
  'com', 'org', 'net', 'dev', 'app', 'ai', 'co', 'cn', 'me', 'xyz',
  'gg', 'tv', 'edu', 'gov', 'info', 'biz', 'tech', 'site', 'online',
  'cloud', 'blog', 'news', 'top', 'cc', 'hk', 'jp', 'uk', 'de', 'fr',
  'io', 'page', 'so', 'to', 'ly', 'im', 'sh',
]);

const AMBIGUOUS_CODE_OR_WEB_TLDS = new Set(['io', 'sh', 'ai', 'app', 'dev', 'md']);

let graphemeSegmenter = null;
function segmentGraphemes(text) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    if (!graphemeSegmenter) {
      graphemeSegmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
    }
    return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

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
  // 仅清除行首或分隔符后的 #话题标签，保留 C# / F# / A# 等技术词
  const cleaned = text.replace(
    /(^|[ \t，。！？、；：,.!?;:])#([^\s#，。！？、；：,.!?;:]+)/gm,
    (full, prefix, tagBody) => {
      // 保护 #include / #define 等常见 C 预处理指令（如果仅英文字母且常见宏名则视情况保留）
      if (/^(include|define|ifdef|ifndef|endif|pragma)$/i.test(tagBody)) {
        return full;
      }
      strippedTags += 1;
      return prefix;
    }
  );
  return { text: cleaned, strippedTags };
}

function isIpLike(token) {
  return /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(token);
}

function isVersionLike(token) {
  return /^v?\d+\.\d+(\.\d+)?$/i.test(token);
}

function isCodePathLike(token) {
  if (/[/\\]/.test(token)) {
    const cleanPath = token.split(/[?#]/)[0];
    const lastSeg = cleanPath.split(/[/\\]/).pop() || '';
    const dotIdx = lastSeg.lastIndexOf('.');
    if (dotIdx > 0) {
      const ext = lastSeg.slice(dotIdx + 1).toLowerCase();
      if (CODE_FILE_EXTENSIONS.has(ext)) {
        return true;
      }
    }
  }
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = token.slice(dotIdx + 1).toLowerCase();
    if (CODE_FILE_EXTENSIONS.has(ext) && !token.includes('/') && token.split('.').length === 2) {
      return true;
    }
  }
  return false;
}

function stripUrls(text) {
  let strippedUrls = 0;
  const extractedUrls = [];
  const ambiguousLinks = [];

  // 1. 先提取 Markdown 链接 [label](target)
  let cleaned = text.replace(
    /\[([^\]\n]+)\]\(([^)\s]+)\)/g,
    (full, label, target) => {
      const t = target.trim();
      if (
        /^https?:\/\//i.test(t) ||
        /^www\./i.test(t) ||
        /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(\/.*)?$/.test(t)
      ) {
        if (!isCodePathLike(t) && !isIpLike(t)) {
          strippedUrls += 1;
          extractedUrls.push(t);
          return /^https?:\/\/|^www\./i.test(label.trim()) ? '' : label;
        }
      }
      return full;
    }
  );

  // 2. 提取 http:// 和 https:// 链接
  cleaned = cleaned.replace(
    /https?:\/\/[^\s"'<>()（）\[\]【】，。！？、；：]+/gi,
    (match) => {
      strippedUrls += 1;
      extractedUrls.push(match);
      return '';
    }
  );

  // 3. 提取 www. 开头的链接
  cleaned = cleaned.replace(
    /(^|[\s"'<>()（）\[\]【】，。！？、；：])(www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:\/[^\s"'<>()（）\[\]【】，。！？、；：]*)?)/gi,
    (_, prefix, match) => {
      strippedUrls += 1;
      extractedUrls.push(match);
      return prefix;
    }
  );

  // 4. 提取明显裸域名（避开 IP、版本号、代码文件名）
  cleaned = cleaned.replace(
    /(^|[\s"'<>()（）\[\]【】，。！？、；：])([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?:\/[^\s"'<>()（）\[\]【】，。！？、；：]*)?)/g,
    (full, prefix, token) => {
      if (isIpLike(token) || isVersionLike(token) || isCodePathLike(token)) {
        return full;
      }
      const hostPart = token.split('/')[0];
      const labels = hostPart.split('.');
      const tld = labels[labels.length - 1].toLowerCase();

      if (CODE_FILE_EXTENSIONS.has(tld) && labels.length === 2 && !token.includes('/')) {
        return full;
      }

      if (!KNOWN_WEB_TLDS.has(tld)) {
        return full;
      }

      // 形如 std.io / console.app 这类短二段且无路径的边界词标记为存疑交作者复核
      if (
        AMBIGUOUS_CODE_OR_WEB_TLDS.has(tld) &&
        labels.length === 2 &&
        !token.includes('/') &&
        /^(std|sys|os|net|fs|my|app|echo|local|test|demo)$/i.test(labels[0])
      ) {
        ambiguousLinks.push(token);
        return full;
      }

      strippedUrls += 1;
      extractedUrls.push(token);
      return prefix;
    }
  );

  return {
    text: cleaned,
    strippedUrls,
    extractedUrls,
    ambiguousLinks,
  };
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
    return { text, truncated: false, safe: true };
  }

  const graphemes = segmentGraphemes(text);
  const ellipsis = '…';
  const ellipsisWeight = getWeightedLength(ellipsis); // 2

  if (maxWeightedChars < ellipsisWeight + 2) {
    return { text: '', truncated: true, safe: false };
  }

  let weight = 0;
  let maxFitIndex = 0;
  for (let i = 0; i < graphemes.length; i += 1) {
    const gWeight = getWeightedLength(graphemes[i]);
    if (weight + gWeight > maxWeightedChars) {
      break;
    }
    weight += gWeight;
    maxFitIndex = i + 1;
  }

  if (maxFitIndex === 0) {
    return { text: '', truncated: true, safe: false };
  }

  const terminalPuncts = new Set(['。', '！', '？', '!', '?', '\n']);
  const softPuncts = new Set(['；', ';', '，', ',']);
  const minBoundaryIndex = Math.floor(maxFitIndex * 0.5);

  // 优先在完整句子边界截断
  for (let i = maxFitIndex - 1; i >= minBoundaryIndex; i -= 1) {
    if (terminalPuncts.has(graphemes[i])) {
      const candidate = graphemes
        .slice(0, graphemes[i] === '\n' ? i : i + 1)
        .join('')
        .trim();
      if (candidate.length > 0 && getWeightedLength(candidate) <= maxWeightedChars) {
        return { text: candidate, truncated: true, safe: true };
      }
    }
  }

  // 其次在软断句符截断并追加省略号（保证字素完整性）
  let fitWithEllipsis = 0;
  let w2 = 0;
  for (let i = 0; i < graphemes.length; i += 1) {
    const gWeight = getWeightedLength(graphemes[i]);
    if (w2 + gWeight + ellipsisWeight > maxWeightedChars) {
      break;
    }
    w2 += gWeight;
    fitWithEllipsis = i + 1;
  }

  if (fitWithEllipsis === 0) {
    return { text: '', truncated: true, safe: false };
  }

  const minSoftIndex = Math.floor(fitWithEllipsis * 0.5);
  for (let i = fitWithEllipsis - 1; i >= minSoftIndex; i -= 1) {
    if (softPuncts.has(graphemes[i])) {
      const candidate = `${graphemes.slice(0, i).join('').trim()}${ellipsis}`;
      if (getWeightedLength(candidate) <= maxWeightedChars) {
        return { text: candidate, truncated: true, safe: true };
      }
    }
  }

  // 兜底按字素边界截断（不切碎组合 emoji 或英文单词中间）
  let cutIdx = fitWithEllipsis;
  if (
    cutIdx < graphemes.length &&
    /[a-zA-Z0-9]/.test(graphemes[cutIdx - 1]) &&
    /[a-zA-Z0-9]/.test(graphemes[cutIdx])
  ) {
    let back = cutIdx - 1;
    while (back > minSoftIndex && /[a-zA-Z0-9]/.test(graphemes[back])) {
      back -= 1;
    }
    if (back > minSoftIndex) {
      cutIdx = back;
    }
  }

  const body = graphemes.slice(0, cutIdx).join('').trimEnd();
  if (!body) {
    return { text: '', truncated: true, safe: false };
  }
  const fallback = `${body}${ellipsis}`;
  if (getWeightedLength(fallback) > maxWeightedChars) {
    return { text: '', truncated: true, safe: false };
  }
  return { text: fallback, truncated: true, safe: true };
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
  const charsA = Array.from(normA);
  const charsB = Array.from(normB);
  if (charsA.length === 1 && charsB.length === 1) {
    return charsA[0] === charsB[0] ? 1 : 0;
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

function checkSimilarity(text, history = [], threshold = 0.72, options = {}) {
  const normCurrent = normalizeForSimilarity(text);
  if (!normCurrent) {
    return {
      ok: false,
      exactMatch: false,
      emptyNormalized: true,
      maxSimilarity: 0,
      mostSimilarRound: null,
      mostSimilarSource: null,
    };
  }

  const currentDraftId = options.currentDraftId || null;
  const activeDrafts = Array.isArray(options.activeDrafts) ? options.activeDrafts : [];

  const comparisonPool = [];
  if (Array.isArray(history)) {
    for (const item of history) {
      if (item && typeof item.text === 'string' && item.text.trim()) {
        comparisonPool.push({
          text: item.text,
          round: item.round ?? null,
          source: `history:round_${item.round ?? 'unknown'}`,
        });
      }
    }
  }

  for (const draft of activeDrafts) {
    if (!draft) {
      continue;
    }
    if (currentDraftId && draft.draft_id === currentDraftId) {
      continue;
    }
    const draftText = draft.final_text || draft.initial_draft || '';
    if (typeof draftText === 'string' && draftText.trim()) {
      comparisonPool.push({
        text: draftText,
        round: draft.round ?? null,
        source: `draft:${draft.draft_id || 'active'}`,
      });
    }
  }

  if (comparisonPool.length === 0) {
    return {
      ok: true,
      exactMatch: false,
      maxSimilarity: 0,
      mostSimilarRound: null,
      mostSimilarSource: null,
    };
  }

  let maxSimilarity = 0;
  let mostSimilarRound = null;
  let mostSimilarSource = null;
  let exactMatch = false;

  for (const item of comparisonPool) {
    const sim = computeBigramJaccard(text, item.text);
    if (normCurrent === normalizeForSimilarity(item.text)) {
      exactMatch = true;
    }
    if (sim > maxSimilarity) {
      maxSimilarity = sim;
      mostSimilarRound = item.round;
      mostSimilarSource = item.source;
    }
  }

  const passed = !exactMatch && maxSimilarity < threshold;
  return {
    ok: passed,
    exactMatch,
    maxSimilarity: Number(maxSimilarity.toFixed(4)),
    mostSimilarRound,
    mostSimilarSource,
  };
}

function loadBannedPhrases(configPath) {
  const target = configPath || path.resolve(__dirname, '..', 'config', 'banned_phrases.json');
  if (!fs.existsSync(target)) {
    return [];
  }
  const list = readJson(target);
  return Array.isArray(list) ? list : [];
}

function checkBannedPhrases(text, bannedList = null) {
  const list = Array.isArray(bannedList) ? bannedList : loadBannedPhrases();
  const matches = [];
  for (const item of list) {
    const phrase = typeof item === 'string' ? item : item && item.phrase;
    if (phrase && text.includes(phrase)) {
      matches.push({
        phrase,
        severity: (item && item.severity) || 'warn',
        reason: (item && item.reason) || '命中套话提示',
        allow_intentional_meme: item && item.allow_intentional_meme !== false,
      });
    }
  }
  return matches;
}

function applyGuardrails(rawText, options = {}) {
  const settings = options.settings || {};
  const history = Array.isArray(options.history) ? options.history : [];
  const activeDrafts = Array.isArray(options.activeDrafts) ? options.activeDrafts : [];
  const currentDraftId = options.currentDraftId || null;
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

  // 先提取链接再清理 Markdown 格式（防止 Markdown 链接丢失信息）
  let strippedUrls = 0;
  let extractedUrls = [];
  let ambiguousLinks = [];
  if (!allowUrls) {
    const urlResult = stripUrls(text);
    text = urlResult.text;
    strippedUrls = urlResult.strippedUrls;
    extractedUrls = urlResult.extractedUrls;
    ambiguousLinks = urlResult.ambiguousLinks;
  }

  text = stripMarkdown(text);

  const tagResult = stripHashtags(text);
  text = tagResult.text;

  text = normalizeSpacing(text);
  text = stripOuterQuotes(text);

  if (!text) {
    return {
      ok: false,
      reason: 'empty_text',
      text: '',
      originalText: rawText || '',
      weightedLength: 0,
      maxSimilarity: 0,
      strippedUrls,
      extractedUrls,
      ambiguousLinks,
      strippedTags: tagResult.strippedTags,
      bannedMatches: [],
      truncated: false,
      needsReview: true,
    };
  }

  if (!allowUrls && /https?:\/\//i.test(text)) {
    return {
      ok: false,
      reason: 'url_blocked',
      text,
      originalText: rawText || '',
      weightedLength: getWeightedLength(text),
      maxSimilarity: 0,
      strippedUrls,
      extractedUrls,
      ambiguousLinks,
      strippedTags: tagResult.strippedTags,
      bannedMatches: [],
      truncated: false,
      needsReview: true,
    };
  }

  const preTruncateText = text;
  const truncResult = truncateWeighted(text, maxWeightedChars);
  if (!truncResult.safe) {
    return {
      ok: false,
      reason: 'cannot_truncate_safely',
      text: '',
      originalText: preTruncateText,
      weightedLength: getWeightedLength(preTruncateText),
      maxSimilarity: 0,
      strippedUrls,
      extractedUrls,
      ambiguousLinks,
      strippedTags: tagResult.strippedTags,
      bannedMatches: [],
      truncated: true,
      needsReview: true,
    };
  }

  text = truncResult.text;
  const weightedLength = getWeightedLength(text);
  const bannedMatches = checkBannedPhrases(text, options.bannedPhrases || null);

  const simResult = checkSimilarity(text, history, similarityThreshold, {
    activeDrafts,
    currentDraftId,
  });
  if (!simResult.ok) {
    return {
      ok: false,
      reason: simResult.emptyNormalized
        ? 'empty_text'
        : simResult.exactMatch
          ? 'duplicate_exact'
          : 'similarity_exceeded',
      text,
      originalText: preTruncateText,
      weightedLength,
      maxSimilarity: simResult.maxSimilarity,
      mostSimilarRound: simResult.mostSimilarRound,
      mostSimilarSource: simResult.mostSimilarSource,
      strippedUrls,
      extractedUrls,
      ambiguousLinks,
      strippedTags: tagResult.strippedTags,
      bannedMatches,
      truncated: truncResult.truncated,
      needsReview: true,
    };
  }

  return {
    ok: true,
    reason: null,
    text,
    originalText: truncResult.truncated ? preTruncateText : text,
    weightedLength,
    maxSimilarity: simResult.maxSimilarity,
    mostSimilarRound: simResult.mostSimilarRound,
    mostSimilarSource: simResult.mostSimilarSource,
    strippedUrls,
    extractedUrls,
    ambiguousLinks,
    strippedTags: tagResult.strippedTags,
    bannedMatches,
    truncated: truncResult.truncated,
    needsReview:
      truncResult.truncated ||
      bannedMatches.length > 0 ||
      ambiguousLinks.length > 0 ||
      strippedUrls > 0,
  };
}

module.exports = {
  segmentGraphemes,
  getWeightedLength,
  stripCodeFences,
  stripOuterQuotes,
  stripMarkdown,
  stripHashtags,
  stripUrls,
  truncateWeighted,
  computeBigramJaccard,
  checkSimilarity,
  loadBannedPhrases,
  checkBannedPhrases,
  applyGuardrails,
};
