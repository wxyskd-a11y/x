'use strict';

const fs = require('fs');
const path = require('path');
const { stripBom } = require('./store');

function loadPromptTemplate(promptsDir, mode) {
  const filename = mode === 'recycle' ? 'deepen_old.md' : 'polish_new.md';
  const filePath = path.join(promptsDir, filename);
  return stripBom(fs.readFileSync(filePath, 'utf8')).trim();
}

function buildUserPrompt(selection, settings = {}) {
  const { idea, mode, angle, round } = selection;
  const maxWeighted = settings.max_weighted_chars ?? 280;

  if (mode === 'recycle') {
    const historyLines = (Array.isArray(idea.history) ? idea.history : [])
      .map((item, idx) => {
        const label = item.round || idx + 1;
        const itemAngle = item.angle ? `（角度：${item.angle}）` : '';
        return `第 ${label} 轮${itemAngle}：\n${item.text}`;
      })
      .join('\n\n');

    return [
      `【原观点（风格：${idea.style || '实操'}）】`,
      idea.idea.trim(),
      '',
      `【本轮轮次】第 ${round} 轮`,
      `【本轮指定深化角度】${angle}`,
      `【X 加权字数上限】${maxWeighted}（非 ASCII=2，ASCII=1）`,
      '',
      '【历史已发文案（严禁复读相同开头或句式）】',
      historyLines || '（无）',
      '',
      '请基于原观点与本轮深化角度，输出一条全新的纯文本推文：',
    ].join('\n');
  }

  return [
    `【原观点（风格：${idea.style || '实操'}）】`,
    idea.idea.trim(),
    '',
    `【X 加权字数上限】${maxWeighted}（非 ASCII=2，ASCII=1）`,
    '',
    '请直接输出润色后的纯文本推文：',
  ].join('\n');
}

function splitClauses(rawIdea) {
  return String(rawIdea || '')
    .trim()
    .split(/[，。！？；,;!?\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function trimClause(clause, maxLen = 28) {
  const chars = Array.from(clause);
  if (chars.length <= maxLen) {
    return clause;
  }
  return chars.slice(0, maxLen).join('');
}

function stripLeadingFiller(clause) {
  return String(clause || '')
    .trim()
    .replace(/^(但是|但|可是|所以|因此|是|就是|而且|然后)/, '')
    .trim();
}

function generateMockTweet(selection) {
  const { idea, mode, angle } = selection;
  const clauses = splitClauses(idea.idea);
  const c0 = trimClause(clauses[0] || idea.idea.trim(), 32);
  const c1 = trimClause(stripLeadingFiller(clauses[1] || c0), 30);
  const tailClauses = clauses.length >= 4 ? clauses.slice(-2).join('，') : clauses[clauses.length - 1] || c1;
  const action = trimClause(stripLeadingFiller(tailClauses), 40);
  const mid = trimClause(stripLeadingFiller(clauses[2] || c1), 30);

  if (mode === 'new') {
    return [
      `${c0}：${c1}。`,
      `踩过几次坑后，我现在的做法很简单——${action}。`,
      '你们平时遇到这类开发取舍，会怎么划边界？',
    ].join('\n\n');
  }

  switch (angle) {
    case '拆解具体实操步骤':
      return [
        `把「${trimClause(c0, 18)}」拆成可执行的三步：`,
        `1. 先定清楚边界，避免${trimClause(c1, 20)}`,
        '2. 关键改动收口到固定职责，避免互相打架',
        `3. 落地执行：${trimClause(action, 28)}`,
        '哪一步最容易在你项目里走样？',
      ].join('\n');

    case '补充底层原因与避坑细节':
      return [
        `为什么「${trimClause(c1, 20)}」容易越改越乱？`,
        '根因不是工具不够强，而是上下游约束没先定死，导致频繁冲突和返工。',
        `把「${trimClause(mid, 24)}」这条坑堵上后，效率立刻稳了一截。`,
        '你踩过最痛的协作或工具流坑是什么？',
      ].join('\n');

    case '整理成可直接照抄的检查清单':
      return [
        '开工前花 30 秒过一遍这 3 条自检：',
        `- 核心前提：${trimClause(c0, 20)}`,
        `- 红线约束：绝不放任${trimClause(c1, 18)}`,
        `- 落地守则：${trimClause(action, 26)}`,
        '收藏这条，下次写代码前对照勾选，你还会补第 4 条吗？',
      ].join('\n');

    case '换一个反常识痛点开头深挖':
      return [
        '很多时候拖慢进度的不是写得慢，而是来回折腾把专注力打碎了。',
        `回到实际开发体验：${trimClause(mid, 26)}，宁可把流程做轻，也别给自己叠复杂度。`,
        `改成「${trimClause(action, 26)}」后顺手太多。`,
        '你有哪种反直觉但真省时间的开发习惯？',
      ].join('\n');

    case '结合具体开发场景写复盘细节':
    default:
      return [
        `复盘最近一次开发现场：原本想一步到位，结果一上手就撞上「${trimClause(c1, 20)}」。`,
        `后来果断切换成「${trimClause(action, 28)}」，整个调试链路才重新可控。`,
        '你上次推倒重来是因为哪条边界没划清？',
      ].join('\n');
  }
}

async function callOpenAICompatibleLlm(systemPrompt, userPrompt) {
  const baseUrl = (process.env.LLM_BASE_URL || '').trim();
  const apiKey = (process.env.LLM_API_KEY || '').trim();
  const model = (process.env.LLM_MODEL || 'deepseek-chat').trim();

  if (!baseUrl) {
    throw new Error('缺少环境变量 LLM_BASE_URL，请在 .env 中配置或使用 --mock-llm');
  }
  if (!apiKey || apiKey === 'your_llm_api_key_here') {
    throw new Error('缺少有效的 LLM_API_KEY，请在 .env 中配置真实密钥或使用 --mock-llm');
  }

  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.7,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`LLM API 调用失败（HTTP ${response.status}）：${bodyText.slice(0, 300)}`);
  }

  const payload = await response.json();
  const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message
    ? payload.choices[0].message.content
    : null;

  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('LLM API 返回内容为空或结构异常');
  }
  return content.trim();
}

async function rewriteIdea(selection, options = {}) {
  const promptsDir = options.promptsDir || path.resolve(__dirname, '..', 'config', 'prompts');
  const settings = options.settings || {};
  const mockLlm = options.mockLlm === true;

  const systemPrompt = loadPromptTemplate(promptsDir, selection.mode);
  const userPrompt = buildUserPrompt(selection, settings);

  if (mockLlm) {
    return {
      text: generateMockTweet(selection),
      provider: 'mock-llm',
      systemPrompt,
      userPrompt,
    };
  }

  const text = await callOpenAICompatibleLlm(systemPrompt, userPrompt);
  return {
    text,
    provider: process.env.LLM_MODEL || 'openai-compatible',
    systemPrompt,
    userPrompt,
  };
}

module.exports = {
  loadPromptTemplate,
  buildUserPrompt,
  generateMockTweet,
  rewriteIdea,
};
