'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  loadDotEnv,
  loadSettings,
  loadIdeas,
  saveIdeasAtomic,
  recordPublished,
  appendErrorLog,
  withFileLock,
  ensureSandbox,
  addIdeaToStore,
  migrateLegacyHistory,
} = require('./store');
const { selectNextIdeaDetailed } = require('./selector');
const { rewriteIdea, VALID_PROVIDERS } = require('./rewriter');
const { applyGuardrails } = require('./guardrails');
const { publish, publishApprovedDraft } = require('./publisher');
const { CodexError, checkCodexEnvironment } = require('./codex');
const { sendCandidateNotification } = require('./notify');
const { verifyXCredentials, isXCircuitOpen, checkBudgetAndLimits } = require('./x_api');
const {
  listDrafts,
  loadDraft,
  getActiveDrafts,
  getActiveDraftIdeaIds,
  createDraft,
  selectCandidate,
  editDraft,
  approveDraft,
  rejectDraft,
  attachGeminiReview,
  promoteDraftToStyleExample,
} = require('./review');
const { reviewDraftWithGemini } = require('./gemini_reviewer');

const ROOT_DIR = path.resolve(__dirname, '..');

function loadActiveInsightsSafe(options) {
  try {
    const insightsModPath = path.join(__dirname, 'insights.js');
    if (!fs.existsSync(insightsModPath)) {
      return [];
    }
    const insights = require('./insights');
    if (typeof insights.getActiveInsights !== 'function') {
      return [];
    }
    return insights.getActiveInsights(options);
  } catch (_) {
    return [];
  }
}

function parseArgs(argv) {
  const args = {
    mode: 'run',
    dryRun: false,
    dryRunExplicit: false,
    mockLlm: false,
    provider: null,
    simulateHours: 0,
    sandbox: false,
    confirm: false,
    draftFlag: false,
    addText: null,
    category: null,
    style: null,
    priority: null,
    facts: [],
    reviewAction: null,
    reviewDraftId: null,
    reviewValue: null,
    publishDraftId: null,
    targetIdeaId: null,
    notify: false,
    ideasPath: path.join(ROOT_DIR, 'data', 'ideas.json'),
    sandboxDir: path.join(ROOT_DIR, 'data', 'sandbox'),
    draftsDir: path.join(ROOT_DIR, 'data', 'drafts'),
    analyticsDir: path.join(ROOT_DIR, 'data', 'analytics'),
    settingsPath: path.join(ROOT_DIR, 'config', 'settings.json'),
    configDir: path.join(ROOT_DIR, 'config'),
    promptsDir: path.join(ROOT_DIR, 'config', 'prompts'),
    previewPath: path.join(ROOT_DIR, 'logs', 'dry_run_preview.md'),
    errorLogPath: path.join(ROOT_DIR, 'logs', 'errors.log'),
  };

  const forbiddenPublishFlags = new Set([
    '--publish',
    '--live',
    '--post',
    '--no-dry-run',
    '--real-post',
    '--force-publish',
    '--dry-run=false',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (forbiddenPublishFlags.has(token)) {
      throw new Error(`参数风控拦截：当前阶段禁止使用发布参数 ${token}`);
    }

    if (token === '--dry-run') {
      args.dryRun = true;
      args.dryRunExplicit = true;
    } else if (token === '--dry-run=true') {
      args.dryRun = true;
      args.dryRunExplicit = true;
    } else if (token === '--mock-llm') {
      args.mockLlm = true;
    } else if (token === '--provider') {
      const p = String(argv[i + 1] || '').trim().toLowerCase();
      if (!VALID_PROVIDERS.has(p)) {
        throw new Error(`--provider 仅支持 codex / openai-compatible / mock，收到：${p || '(空)'}`);
      }
      args.provider = p;
      i += 1;
    } else if (token === '--check-codex') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'check-codex';
    } else if (token === '--check-x') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'check-x';
    } else if (token === '--prepare' || token === '--generate-draft') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'prepare';
      args.notify = true;
    } else if (token === '--publish-approved') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'publish-approved';
      args.publishDraftId = argv[i + 1];
      if (!args.publishDraftId || args.publishDraftId.startsWith('--')) {
        throw new Error('--publish-approved 需要指定已批准的 draft_id');
      }
      i += 1;
    } else if (token === '--idea') {
      args.targetIdeaId = argv[i + 1];
      if (!args.targetIdeaId || args.targetIdeaId.startsWith('--')) {
        throw new Error('--idea 需要指定具体的观点 ID，例如 --idea idea_002');
      }
      i += 1;
    } else if (token === '--notify') {
      args.notify = true;
    } else if (token === '--sandbox') {
      args.sandbox = true;
    } else if (token === '--confirm') {
      args.confirm = true;
    } else if (token === '--simulate-hours') {
      const next = Number(argv[i + 1]);
      if (!Number.isFinite(next)) {
        throw new Error('--simulate-hours 需要传入合法数字，例如 --simulate-hours 50');
      }
      args.simulateHours = next;
      i += 1;
    } else if (token === '--add') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'add';
      args.addText = argv[i + 1];
      if (args.addText === undefined || args.addText.startsWith('--')) {
        throw new Error('--add 需要传入观点内容');
      }
      i += 1;
    } else if (token === '--draft') {
      args.draftFlag = true;
    } else if (token === '--category') {
      args.category = argv[i + 1];
      i += 1;
    } else if (token === '--style') {
      args.style = argv[i + 1];
      i += 1;
    } else if (token === '--priority') {
      const n = Number(argv[i + 1]);
      if (!Number.isFinite(n)) {
        throw new Error('--priority 需要传入数字');
      }
      args.priority = n;
      i += 1;
    } else if (token === '--facts') {
      const raw = argv[i + 1] || '';
      args.facts = raw
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (token === '--review') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'review';
      args.reviewAction = 'list';
    } else if (token === '--select') {
      args.reviewAction = 'select';
      args.reviewDraftId = argv[i + 1];
      args.reviewValue = argv[i + 2];
      i += 2;
    } else if (token === '--edit') {
      args.reviewAction = 'edit';
      args.reviewDraftId = argv[i + 1];
      args.reviewValue = argv[i + 2];
      i += 2;
    } else if (token === '--approve') {
      args.reviewAction = 'approve';
      args.reviewDraftId = argv[i + 1];
      i += 1;
    } else if (token === '--reject') {
      args.reviewAction = 'reject';
      args.reviewDraftId = argv[i + 1];
      args.reviewValue = argv[i + 2] && !argv[i + 2].startsWith('--') ? argv[i + 2] : '需修改';
      if (argv[i + 2] && !argv[i + 2].startsWith('--')) {
        i += 2;
      } else {
        i += 1;
      }
    } else if (token === '--learn-style') {
      args.reviewAction = 'learn-style';
      args.reviewDraftId = argv[i + 1];
      i += 1;
    } else if (token === '--ai-review') {
      args.reviewAction = 'ai-review';
      args.reviewDraftId = argv[i + 1];
      i += 1;
    } else if (token === '--migrate') {
      if (args.mode !== 'run') {
        throw new Error('参数冲突：不能同时指定多个主操作模式');
      }
      args.mode = 'migrate';
    } else if (token === '--ideas') {
      args.ideasPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--sandbox-dir') {
      args.sandboxDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--drafts-dir') {
      args.draftsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--analytics-dir') {
      args.analyticsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--settings') {
      args.settingsPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--preview') {
      args.previewPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--error-log') {
      args.errorLogPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }

  if (args.mode === 'add' && args.simulateHours !== 0) {
    throw new Error('参数冲突：--add 不能与 --simulate-hours 同时使用');
  }
  if (args.mode === 'review' && args.simulateHours !== 0) {
    throw new Error('参数冲突：--review 不能与 --simulate-hours 同时使用');
  }

  return args;
}

function printHelp() {
  console.log(
    [
      'X-Auto-Echo CLI (M0.1 / M0.2)',
      '',
      '常用命令：',
      '  node src/run.js --add "今天俩 AI 又改了同一个文件" [--draft] [--category 踩坑避雷]',
      '  node src/run.js --dry-run --mock-llm',
      '  node src/run.js --dry-run --mock-llm --simulate-hours 50',
      '  node src/run.js --dry-run --mock-llm --simulate-hours 170',
      '  node src/run.js --dry-run                       # 按 settings.json 的 llm.provider 干跑（默认 codex）',
      '  node src/run.js --dry-run --provider codex      # 使用官方 Codex CLI（只读沙盒、ChatGPT 订阅额度）',
      '  node src/run.js --dry-run --provider openai-compatible # 切换到 OpenAI 兼容 API',
      '  node src/run.js --check-codex                   # 检查本机 Codex CLI 安装与登录状态',
      '  node src/run.js --prepare [--mock-llm]          # 生成正式三版候选并推送给你挑选（绝不自动发帖）',
      '  node src/run.js --publish-approved <id>         # 发布前预检已批准草稿（加 --confirm 才真实发帖）',
      '  node src/run.js --check-x                       # 检查 X API v2 鉴权、熔断与预算状态',
      '  node src/studio.js                              # 启动本地 127.0.0.1 随手记 & 可视化审稿工作台',
      '  node src/run.js --review                        # 列出正式与沙盒候选草稿',
      '  node src/run.js --review --select <draft_id> <original|banter|technical>',
      '  node src/run.js --review --edit <draft_id> "修改后的正文"',
      '  node src/run.js --review --approve <draft_id>',
      '  node src/run.js --review --reject <draft_id> "退回理由"',
      '  node src/run.js --review --learn-style <draft_id>',
      '  node src/run.js --migrate [--confirm]           # 分离旧 history 中的模拟记录并重算',
      '',
      '离线分析与经验命令：',
      '  node src/analytics.js import <csv|json> --sandbox',
      '  node src/analytics.js import <csv|json> --confirm',
      '  node src/analytics.js report [--sandbox] [--as-of <ISO>]',
      '  node src/insights.js list',
      '  node src/insights.js approve <rule_id>',
      '  node src/insights.js revoke <rule_id> [--reason "..."]',
    ].join('\n')
  );
}

async function runPipeline(options = {}) {
  const envPath = options.envPath || path.join(ROOT_DIR, '.env');
  loadDotEnv(envPath);

  const settingsPath = options.settingsPath || path.join(ROOT_DIR, 'config', 'settings.json');
  const formalIdeasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const configDir = options.configDir || path.join(ROOT_DIR, 'config');
  const promptsDir = options.promptsDir || path.join(configDir, 'prompts');
  const previewPath = options.previewPath || path.join(ROOT_DIR, 'logs', 'dry_run_preview.md');
  const errorLogPath = options.errorLogPath || path.join(ROOT_DIR, 'logs', 'errors.log');
  const sandboxDir = options.sandboxDir || path.join(path.dirname(formalIdeasPath), 'sandbox');
  const analyticsDir = options.analyticsDir || path.join(path.dirname(formalIdeasPath), 'analytics');

  const settings = loadSettings(settingsPath);

  // 第 1.3 节硬约束：配置为 false 时直接报错退出
  if (settings.dry_run !== true) {
    const errMsg =
      'M0.1/M0.2 安全熔断：config/settings.json 中 dry_run 必须为 true，禁止真实发帖或外部发布调用。';
    appendErrorLog(errorLogPath, errMsg, { settingsPath });
    return {
      status: 'error',
      reason: 'm0_real_publish_disabled',
      error: errMsg,
    };
  }

  const baseNow = options.now instanceof Date ? options.now : new Date();
  const simulateHours = Number.isFinite(options.simulateHours) ? options.simulateHours : 0;
  const effectiveNow = new Date(baseNow.getTime() + simulateHours * 3600 * 1000);

  // 干跑与模拟全程在沙盒内执行，绝不修改正式 data/ideas.json
  const sandbox = ensureSandbox(formalIdeasPath, sandboxDir);
  const workingIdeasPath = sandbox.sandboxIdeasPath;
  const workingDraftsDir = options.draftsDir && options.useFormalDrafts
    ? options.draftsDir
    : sandbox.sandboxDraftsDir;
  const lockPath = options.lockPath || sandbox.sandboxLockPath;

  return withFileLock(
    lockPath,
    async () => {
      const ideas = loadIdeas(workingIdeasPath);
      const activeDraftIds = getActiveDraftIdeaIds(workingDraftsDir, ideas);

      const { selection, skipReason, message } = selectNextIdeaDetailed(
        ideas,
        settings,
        effectiveNow,
        {
          activeDraftIdeaIds: activeDraftIds,
          dailyPostCount: options.dailyPostCount,
          lastPublishedAt: options.lastPublishedAt,
        }
      );

      if (!selection) {
        return {
          status: 'skipped',
          reason: skipReason || 'no_eligible_idea',
          message: message || '当前无符合条件的待发布或冷却期满观点',
          now: effectiveNow.toISOString(),
          sandboxIdeasPath: workingIdeasPath,
        };
      }

      // 仅加载已批准、未过期、有真实证据的经验（正式经验绝不混入合成测试，测试可显式注入）
      const activeInsights = Array.isArray(options.activeInsights)
        ? options.activeInsights
        : loadActiveInsightsSafe({
            insightsPath: options.insightsPath || path.join(analyticsDir, 'insights.json'),
            scope: selection.idea.category || '未分类',
            now: effectiveNow,
          });

      let draftResult;
      if (typeof options.customRewriter === 'function') {
        const custom = await options.customRewriter(selection, {
          settings,
          promptsDir,
          configDir,
          activeInsights,
        });
        const candidates = Array.isArray(custom.candidates)
          ? custom.candidates
          : [
              {
                variant: 'original',
                label: '原味',
                hook: '痛点直给',
                format: '纯文字',
                text: custom.text || '',
              },
            ];
        draftResult = {
          text: custom.text || (candidates[0] ? candidates[0].text : ''),
          candidates,
          needsMaterial: custom.needsMaterial === true,
          incrementalSummary: custom.incrementalSummary || '',
          reviewNotes: Array.isArray(custom.reviewNotes) ? custom.reviewNotes : [],
          appliedInsightIds: Array.isArray(custom.appliedInsightIds)
            ? custom.appliedInsightIds
            : activeInsights.map((i) => i.id),
          provider: custom.provider || 'custom',
        };
      } else {
        try {
          draftResult = await rewriteIdea(selection, {
            mockLlm: options.mockLlm === true,
            provider: options.provider || null,
            settings,
            promptsDir,
            configDir,
            schemasDir: options.schemasDir || path.join(configDir, 'schemas'),
            examplesPath: options.examplesPath || path.join(configDir, 'writing_examples.json'),
            activeInsights,
            codexExec: options.codexExec,
            codexConfig: options.codexConfig,
            circuitPath: options.circuitPath,
            lockDir: options.lockDir,
            now: effectiveNow,
          });
        } catch (err) {
          if (err instanceof CodexError || (err && String(err.code || '').startsWith('CODEX_'))) {
            appendErrorLog(errorLogPath, `Codex 执行熔断（${err.code}）：${err.message}`, {
              ideaId: selection.idea.id,
              mode: selection.mode,
              round: selection.round,
              code: err.code,
            });
            return {
              status: 'error',
              reason: err.code,
              error: err.message,
              selection,
            };
          }
          throw err;
        }
      }

      if (draftResult.needsMaterial) {
        return {
          status: 'needs_material',
          reason: 'needs_material',
          message:
            (draftResult.reviewNotes && draftResult.reviewNotes[0]) ||
            '当前素材不足以在不编造事实的前提下深化，已标记待补素材并跳过',
          selection,
          sandboxIdeasPath: workingIdeasPath,
        };
      }

      const activeDrafts = getActiveDrafts(workingDraftsDir);
      const rawCandidates =
        Array.isArray(draftResult.candidates) && draftResult.candidates.length > 0
          ? draftResult.candidates
          : [
              {
                variant: 'original',
                label: '原味',
                hook: '痛点直给',
                format: '纯文字',
                text: draftResult.text || '',
              },
            ];

      const evaluatedCandidates = rawCandidates.map((cand) => ({
        ...cand,
        guardResult: applyGuardrails(cand.text, {
          history: selection.idea.history,
          activeDrafts,
          settings,
          bannedPhrases: options.bannedPhrases,
        }),
      }));

      const passedCandidates = evaluatedCandidates.filter((c) => c.guardResult.ok);
      if (passedCandidates.length === 0) {
        const primaryFailure = evaluatedCandidates[0].guardResult;
        appendErrorLog(errorLogPath, `风控闸门熔断拦截：${primaryFailure.reason}`, {
          ideaId: selection.idea.id,
          mode: selection.mode,
          round: selection.round,
          angle: selection.angle,
          maxSimilarity: primaryFailure.maxSimilarity,
          mostSimilarRound: primaryFailure.mostSimilarRound,
        });
        return {
          status: 'blocked',
          reason: primaryFailure.reason,
          selection,
          guardResult: primaryFailure,
          candidates: evaluatedCandidates,
        };
      }

      const primaryCandidate = passedCandidates[0];
      const guardResult = primaryCandidate.guardResult;

      const { draft, deduplicated } = createDraft(workingDraftsDir, {
        selection,
        candidates: evaluatedCandidates,
        selectedCandidate: primaryCandidate,
        reviewNotes: draftResult.reviewNotes || [],
        incrementalSummary: draftResult.incrementalSummary || '',
        appliedInsightIds: draftResult.appliedInsightIds || [],
        isSandbox: true,
        provider: draftResult.provider || 'unknown',
        now: effectiveNow,
      });

      const pubResult = await publish({
        text: guardResult.text,
        selection,
        settings,
        previewPath,
        now: effectiveNow,
        weightedLength: guardResult.weightedLength,
        provider: draftResult.provider || 'unknown',
        draftId: draft.draft_id,
        isSandbox: true,
        candidates: evaluatedCandidates,
        reviewNotes: draftResult.reviewNotes || [],
        incrementalSummary: draftResult.incrementalSummary || '',
        appliedInsightIds: draftResult.appliedInsightIds || [],
      });

      if (!pubResult.ok) {
        appendErrorLog(errorLogPath, `发布执行熔断：${pubResult.reason}`, {
          ideaId: selection.idea.id,
          error: pubResult.error,
        });
        return {
          status: 'error',
          reason: pubResult.reason,
          error: pubResult.error,
          selection,
        };
      }

      const historyEntry = {
        round: selection.round,
        mode: selection.mode,
        angle: selection.angle,
        posted_at: pubResult.postedAt,
        tweet_id: pubResult.tweetId,
        draft_id: draft.draft_id,
        category: selection.idea.category || '未分类',
        text: guardResult.text,
      };

      // 仅推进沙盒副本历史，正式 data/ideas.json 纹丝不动
      const updatedSandboxIdeas = recordPublished(
        ideas,
        selection.idea.id,
        historyEntry,
        settings
      );
      saveIdeasAtomic(workingIdeasPath, updatedSandboxIdeas);

      const updatedItem = updatedSandboxIdeas.find((item) => item.id === selection.idea.id);
      return {
        status: 'published',
        dryRun: pubResult.dryRun,
        isSandbox: true,
        deduplicated,
        selection,
        draft,
        candidates: evaluatedCandidates,
        guardResult,
        publishResult: pubResult,
        historyEntry,
        updatedIdea: updatedItem,
        sandboxIdeasPath: workingIdeasPath,
      };
    },
    { taskKey: 'run_pipeline' }
  );
}

function handleAddCommand(args) {
  const settings = loadSettings(args.settingsPath);
  const res = addIdeaToStore(
    args.ideasPath,
    {
      idea: args.addText,
      draft: args.draftFlag,
      category: args.category || '踩坑避雷',
      style: args.style || '吐槽',
      priority: args.priority,
      facts: args.facts,
    },
    settings
  );
  console.log(
    [
      `[X-Auto-Echo] 已录入新观点：${res.idea.id}（状态=${res.idea.status}，分类=${res.idea.category}，总次数上限=${res.idea.max_recycles}，冷却=${res.idea.cooldown_hours}h）`,
      res.backupPath ? `  写入前备份：${res.backupPath}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  );
}

async function handleReviewCommand(args) {
  loadDotEnv(path.join(ROOT_DIR, '.env'));
  const settings = loadSettings(args.settingsPath);
  const formalDraftsDir = args.draftsDir;
  const sandboxDraftsDir = path.join(args.sandboxDir, 'drafts');
  const targetDir = args.sandbox ? sandboxDraftsDir : formalDraftsDir;

  if (args.reviewAction === 'list') {
    const formalDrafts = listDrafts(formalDraftsDir);
    const sandboxDrafts = listDrafts(sandboxDraftsDir);
    const all = [...formalDrafts, ...sandboxDrafts];

    if (all.length === 0) {
      console.log('[X-Auto-Echo] 当前暂无待审或已审草稿。');
      return;
    }

    console.log(`[X-Auto-Echo] 草稿清单（正式 ${formalDrafts.length} 条｜沙盒模拟 ${sandboxDrafts.length} 条）：`);
    for (const d of all) {
      const tag = d.is_sandbox ? '[SANDBOX 模拟稿]' : '[FORMAL 正式稿]';
      const preview = String(d.final_text || '').replace(/\s+/g, ' ').slice(0, 48);
      console.log(
        `  - ${tag} ${d.draft_id} | idea=${d.idea_id} | status=${d.status} | variant=${d.selected_variant} | ${preview}`
      );
    }
    return;
  }

  if (args.reviewAction === 'select') {
    const updated = selectCandidate(targetDir, args.reviewDraftId, args.reviewValue);
    console.log(`[X-Auto-Echo] 已切换草稿 ${updated.draft_id} 候选为 ${updated.selected_variant}（状态=${updated.status}）`);
    return;
  }

  if (args.reviewAction === 'edit') {
    const updated = editDraft(targetDir, args.reviewDraftId, args.reviewValue);
    console.log(`[X-Auto-Echo] 已更新草稿 ${updated.draft_id} 正文（状态=${updated.status}，若原已批准则已自动失效）`);
    return;
  }

  if (args.reviewAction === 'approve') {
    const updated = approveDraft(targetDir, args.reviewDraftId, {
      settings,
      allowSandbox: args.sandbox,
    });
    console.log(
      `[X-Auto-Echo] 已批准草稿 ${updated.draft_id}（内容哈希=${updated.approved_text_hash.slice(0, 12)}...；M0 阶段不自动发帖）`
    );
    return;
  }

  if (args.reviewAction === 'reject') {
    const updated = rejectDraft(targetDir, args.reviewDraftId, args.reviewValue);
    console.log(`[X-Auto-Echo] 已退回草稿 ${updated.draft_id}（状态=${updated.status}，原因=${updated.rejection_reason}）`);
    return;
  }

  if (args.reviewAction === 'ai-review') {
    const draft = loadDraft(targetDir, args.reviewDraftId);
    const ideas = fs.existsSync(args.ideasPath) ? loadIdeas(args.ideasPath) : [];
    const matchedIdea = ideas.find((i) => i.id === draft.idea_id) || null;
    const rev = await reviewDraftWithGemini(draft, matchedIdea, {
      configDir: args.configDir,
      mock: args.mockLlm === true,
    });
    if (!rev.ok) {
      console.error(`[Gemini 审稿] 未完成：${rev.error}`);
      process.exit(1);
    }
    attachGeminiReview(targetDir, draft.draft_id, rev);
    console.log(
      [
        `[Gemini 审稿] 已完成交叉审核（模型=${rev.reviewer}，推荐版本=${rev.recommended_variant || '无'}）`,
        `  总评：${rev.verdict}`,
        rev.risks.length > 0 ? `  风险点：${rev.risks.map((r) => r.detail).join('；')}` : '  风险点：无明显风险',
      ].join('\n')
    );
    return;
  }

  if (args.reviewAction === 'learn-style') {
    const res = promoteDraftToStyleExample(
      targetDir,
      args.reviewDraftId,
      path.join(args.configDir, 'writing_examples.json'),
      { allowSandbox: false }
    );
    console.log(
      res.added
        ? `[X-Auto-Echo] 已将该稿加入本人认可文风样例库（${res.entry.id}，共 ${res.total} 条）`
        : '[X-Auto-Echo] 文风样例库中已存在相同正文，跳过重复添加'
    );
  }
}

function handleMigrateCommand(args) {
  const settings = loadSettings(args.settingsPath);
  const res = migrateLegacyHistory(args.ideasPath, {
    settings,
    confirm: args.confirm,
    sandboxDir: args.sandboxDir,
  });

  if (!res.hasChanges) {
    console.log(
      `[X-Auto-Echo] 检查完成：正式库中无模拟历史记录（来源不明待确认条目：${res.unknownRecords.length} 条）。`
    );
    return;
  }

  console.log(
    `[X-Auto-Echo] 迁移${res.applied ? '已执行' : '预览（加 --confirm 生效）'}：涉及 ${res.changes.length} 条观点，待分离模拟记录 ${res.simulatedRecords.length} 条，来源不明保留待确认 ${res.unknownRecords.length} 条`
  );
  for (const ch of res.changes) {
    console.log(
      `  - ${ch.idea_id}: 移除模拟 ${ch.removed_simulated} 条 | status ${ch.before.status} -> ${ch.after.status} | post_count ${ch.before.post_count} -> ${ch.after.post_count}`
    );
  }
  if (res.backupPath) {
    console.log(`  备份文件：${res.backupPath}`);
  }
  if (res.sandboxArchivePath) {
    console.log(`  模拟记录归档：${res.sandboxArchivePath}`);
  }
}

async function prepareFormalDraft(options = {}) {
  const envPath = options.envPath || path.join(ROOT_DIR, '.env');
  loadDotEnv(envPath);

  const settingsPath = options.settingsPath || path.join(ROOT_DIR, 'config', 'settings.json');
  const formalIdeasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const configDir = options.configDir || path.join(ROOT_DIR, 'config');
  const promptsDir = options.promptsDir || path.join(configDir, 'prompts');
  const draftsDir = options.draftsDir || path.join(path.dirname(formalIdeasPath), 'drafts');
  const analyticsDir = options.analyticsDir || path.join(path.dirname(formalIdeasPath), 'analytics');
  const previewPath = options.previewPath || path.join(ROOT_DIR, 'logs', 'dry_run_preview.md');
  const errorLogPath = options.errorLogPath || path.join(ROOT_DIR, 'logs', 'errors.log');
  const lockPath = options.lockPath || path.join(ROOT_DIR, 'logs', 'prepare_formal.lock');

  const settings = loadSettings(settingsPath);
  const effectiveNow = options.now instanceof Date ? options.now : new Date();

  return withFileLock(
    lockPath,
    async () => {
      // 仅只读 formalIdeasPath，绝不修改正式历史，绝不自动发帖！
      const ideas = loadIdeas(formalIdeasPath);
      const activeDraftIds = getActiveDraftIdeaIds(draftsDir, ideas);

      let selection = null;
      let skipReason = null;
      let message = null;

      if (options.ideaId) {
        const picked = ideas.find((i) => i && i.id === options.ideaId);
        if (!picked) {
          return {
            status: 'error',
            reason: 'idea_not_found',
            error: `未找到指定的素材：${options.ideaId}`,
          };
        }
        if (!picked.idea || !String(picked.idea).trim()) {
          return {
            status: 'error',
            reason: 'empty_idea',
            error: `指定素材 ${options.ideaId} 正文为空`,
          };
        }
        const postCount = Number.isFinite(picked.post_count) ? picked.post_count : 0;
        const historyLen = Array.isArray(picked.history) ? picked.history.length : 0;
        const { RECYCLE_ANGLES } = require('./selector');
        const mode = postCount > 0 ? 'recycle' : 'new';
        selection = {
          idea: picked,
          mode,
          angle:
            mode === 'recycle'
              ? RECYCLE_ANGLES[historyLen % RECYCLE_ANGLES.length]
              : picked.style || picked.category || '吐槽',
          round: postCount + 1,
        };
      } else {
        const selRes = selectNextIdeaDetailed(ideas, settings, effectiveNow, {
          activeDraftIdeaIds: activeDraftIds,
        });
        selection = selRes.selection;
        skipReason = selRes.skipReason;
        message = selRes.message;
      }

      if (!selection) {
        return { status: 'skipped', reason: skipReason, message };
      }

      const activeInsights = Array.isArray(options.activeInsights)
        ? options.activeInsights
        : loadActiveInsightsSafe({
            insightsPath: options.insightsPath || path.join(analyticsDir, 'insights.json'),
            scope: selection.idea.category || '未分类',
            now: effectiveNow,
          });

      let draftResult;
      try {
        draftResult = await rewriteIdea(selection, {
          mockLlm: options.mockLlm === true,
          provider: options.provider || null,
          settings,
          promptsDir,
          configDir,
          schemasDir: options.schemasDir || path.join(configDir, 'schemas'),
          examplesPath: options.examplesPath || path.join(configDir, 'writing_examples.json'),
          activeInsights,
          codexExec: options.codexExec,
          codexConfig: options.codexConfig,
          circuitPath: options.circuitPath,
          lockDir: options.lockDir,
          now: effectiveNow,
        });
      } catch (err) {
        if (err instanceof CodexError || (err && String(err.code || '').startsWith('CODEX_'))) {
          appendErrorLog(errorLogPath, `Prepare Codex 熔断（${err.code}）：${err.message}`, {
            ideaId: selection.idea.id,
          });
          return { status: 'error', reason: err.code, error: err.message };
        }
        throw err;
      }

      if (draftResult.needsMaterial) {
        return {
          status: 'needs_material',
          reason: 'needs_material',
          message: (draftResult.reviewNotes && draftResult.reviewNotes[0]) || '素材不足，跳过',
          selection,
        };
      }

      const activeDrafts = getActiveDrafts(draftsDir);
      const evaluatedCandidates = (draftResult.candidates || []).map((cand) => ({
        ...cand,
        guardResult: applyGuardrails(cand.text, {
          history: selection.idea.history,
          activeDrafts,
          settings,
          bannedPhrases: options.bannedPhrases,
        }),
      }));
      const passed = evaluatedCandidates.filter((c) => c.guardResult.ok);
      if (passed.length === 0) {
        const reason = evaluatedCandidates[0] ? evaluatedCandidates[0].guardResult.reason : 'empty_text';
        appendErrorLog(errorLogPath, `正式候选风控拦截：${reason}`, { ideaId: selection.idea.id });
        return { status: 'blocked', reason, selection, candidates: evaluatedCandidates };
      }

      const primary = passed[0];
      let { draft, deduplicated } = createDraft(draftsDir, {
        selection,
        candidates: evaluatedCandidates,
        selectedCandidate: primary,
        reviewNotes: draftResult.reviewNotes || [],
        incrementalSummary: draftResult.incrementalSummary || '',
        appliedInsightIds: draftResult.appliedInsightIds || [],
        isSandbox: false,
        provider: draftResult.provider || 'codex-cli',
        now: effectiveNow,
      });

      // 若已配置 GEMINI_API_KEY（或测试开启 mockGemini），自动让 Gemini 交叉审稿 GPT 产出的三版候选
      let geminiReview = null;
      if (options.skipGeminiReview !== true && (options.mockGemini === true || (process.env.GEMINI_API_KEY || '').trim())) {
        geminiReview = await reviewDraftWithGemini(draft, selection.idea, {
          mock: options.mockGemini === true,
          configDir,
          fetchFn: options.geminiFetchFn,
          now: effectiveNow,
        });
        if (geminiReview && geminiReview.ok) {
          draft = attachGeminiReview(draftsDir, draft.draft_id, geminiReview);
        }
      }

      // 同步写入预览与候选推送（推给作者选稿，不发帖！）
      await publish({
        text: primary.guardResult.text,
        selection,
        settings: { ...settings, dry_run: true },
        previewPath,
        now: effectiveNow,
        weightedLength: primary.guardResult.weightedLength,
        provider: draftResult.provider || 'codex-cli',
        draftId: draft.draft_id,
        isSandbox: false,
        candidates: evaluatedCandidates,
        reviewNotes: draftResult.reviewNotes || [],
        incrementalSummary: draftResult.incrementalSummary || '',
        appliedInsightIds: draftResult.appliedInsightIds || [],
      });

      const notifyResult = await sendCandidateNotification(draft, {
        inboxPath: options.inboxPath,
        disableNetwork: options.disableNotifyNetwork === true,
        fetchFn: options.notifyFetchFn,
      });

      return {
        status: 'prepared',
        deduplicated,
        selection,
        draft,
        candidates: evaluatedCandidates,
        geminiReview,
        notifyResult,
      };
    },
    { taskKey: 'prepare_formal_draft' }
  );
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[参数错误] ${err.message}`);
    process.exit(1);
  }

  if (args.help) {
    printHelp();
    process.exit(0);
  }

  try {
    if (args.mode === 'add') {
      handleAddCommand(args);
      return;
    }
    if (args.mode === 'review') {
      await handleReviewCommand(args);
      return;
    }
    if (args.mode === 'migrate') {
      handleMigrateCommand(args);
      return;
    }
    if (args.mode === 'check-codex') {
      const status = await checkCodexEnvironment({
        settings: loadSettings(args.settingsPath),
      });
      console.log('[X-Auto-Echo] Codex CLI 环境与登录检查：');
      console.log(`  CLI 已安装: ${status.installed ? `是 (${status.binPath})` : '否'}`);
      if (status.version) console.log(`  版本: ${status.version}`);
      console.log(`  登录状态: ${status.loggedIn ? `已登录 (${status.authType})` : '未登录'}`);
      console.log(`  额度熔断: ${status.circuitOpen ? '生效中' : '正常'}`);
      if (status.nextSteps && status.nextSteps.length > 0) {
        console.log('  建议在 PowerShell 执行：');
        for (const step of status.nextSteps) {
          console.log(`    ${step}`);
        }
      }
      process.exit(status.installed && status.loggedIn ? 0 : 1);
    }

    if (args.mode === 'check-x') {
      loadDotEnv(path.join(ROOT_DIR, '.env'));
      const settings = loadSettings(args.settingsPath);
      const circuit = isXCircuitOpen();
      const budget = checkBudgetAndLimits(undefined, settings);
      console.log('[X-Auto-Echo] X API v2 状态与预算检查：');
      console.log(`  熔断状态: ${circuit.open ? `生效中（剩余约 ${circuit.remainingMinutes} 分钟）` : '正常'}`);
      console.log(`  今日发帖 / 预算: ${budget.stats.dayPosts}/${settings.daily_post_limit} 条 | 今日估耗 $${budget.stats.daySpend.toFixed(3)} / $${settings.daily_api_budget_usd}`);
      try {
        const res = await verifyXCredentials();
        console.log(`  OAuth 2.0 鉴权: 正常（@${res.user && res.user.username ? res.user.username : 'unknown'}）`);
      } catch (err) {
        console.log(`  OAuth 2.0 鉴权: 未就绪（${err.message}）`);
        process.exit(1);
      }
      return;
    }

    if (args.mode === 'prepare') {
      const res = await prepareFormalDraft({
        ...args,
        ideaId: args.targetIdeaId || null,
      });
      if (res.status === 'skipped' || res.status === 'needs_material') {
        console.log(`[X-Auto-Echo] 本次未生成新候选：${res.message}`);
        return;
      }
      if (res.status !== 'prepared') {
        console.error(`[X-Auto-Echo] 生成候选失败：${res.error || res.reason}`);
        process.exit(1);
      }
      console.log(
        [
          '[X-Auto-Echo] 已生成正式三版候选并推送给你挑选（绝不自动发帖）',
          `  正式草稿 ID: ${res.draft.draft_id}（观点 ${res.selection.idea.id} / ${res.selection.mode}）`,
          `  待选摘要文件: logs/latest_candidates.md`,
          '  👉 打开本地工作台选稿：node src/studio.js（或双击桌面的“X-Auto-Echo 随手记”）',
          `  👉 批准后手动发布：node src/run.js --publish-approved ${res.draft.draft_id} --confirm`,
        ].join('\n')
      );
      return;
    }

    if (args.mode === 'publish-approved') {
      loadDotEnv(path.join(ROOT_DIR, '.env'));
      const settings = loadSettings(args.settingsPath);
      const res = await publishApprovedDraft({
        draftId: args.publishDraftId,
        draftsDir: args.draftsDir,
        ideasPath: args.ideasPath,
        analyticsDir: args.analyticsDir,
        settings,
        confirm: args.confirm,
      });
      if (!res.ok) {
        console.error(`[X-Auto-Echo] 发布拦截（${res.reason}）：${res.error}`);
        process.exit(1);
      }
      if (res.preflightOnly) {
        console.log(
          [
            '[X-Auto-Echo] 发布前安全预检通过（尚未发帖；确认真实发布请追加 --confirm）',
            `  草稿 ID: ${res.draftId}（观点 ${res.ideaId}）`,
            `  批准哈希: ${res.approvedTextHash.slice(0, 16)}...（校验一致）`,
            `  加权字数: ${res.weightedLength} / ${settings.max_weighted_chars}`,
            `  预估单帖费用: $${res.estimatedCostUsd.toFixed(3)}`,
            '  --- 正文 ---',
            res.text,
          ].join('\n')
        );
        return;
      }
      console.log(
        [
          '[X-Auto-Echo] 已批准稿件发布成功！',
          `  Tweet ID: ${res.tweetId}`,
          `  草稿 ID: ${res.draftId} -> status=recorded`,
          `  观点历史已原子写回并登记分析库`,
        ].join('\n')
      );
      return;
    }

    const result = await runPipeline(args);

    if (result.status === 'skipped') {
      console.log(
        `[X-Auto-Echo] 跳过本次执行：${result.message}（${result.now}）`
      );
      process.exit(0);
    }

    if (result.status === 'needs_material') {
      console.log(
        `[X-Auto-Echo] 标记待补素材并跳过（${result.selection.idea.id}）：${result.message}`
      );
      process.exit(0);
    }

    if (result.status === 'blocked') {
      console.error(
        `[X-Auto-Echo] 风控拦截熔断（${result.reason}），未发布且未修改观点库，详情已写入 ${args.errorLogPath}`
      );
      process.exit(2);
    }

    if (result.status === 'error') {
      console.error(`[X-Auto-Echo] 执行中止：${result.error}`);
      process.exit(1);
    }

    console.log(
      [
        `[X-Auto-Echo] 沙盒干跑预览成功（正式库 data/ideas.json 未改动）`,
        `  Idea: ${result.selection.idea.id} (${result.selection.mode} / ${result.selection.angle} / 第 ${result.selection.round} 轮)`,
        `  草稿 ID: ${result.draft.draft_id}（候选数：${result.candidates.length}）`,
        `  模拟 ID: ${result.publishResult.tweetId}`,
        `  主选加权字数: ${result.guardResult.weightedLength}`,
        `  沙盒状态: ${result.updatedIdea.status} (post_count=${result.updatedIdea.post_count})`,
        `  预览文件: ${result.publishResult.previewPath}`,
      ].join('\n')
    );
  } catch (err) {
    appendErrorLog(args.errorLogPath, `未捕获异常：${err.message}`, {
      stack: err.stack,
    });
    console.error(`[X-Auto-Echo] 执行异常：${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  runPipeline,
  prepareFormalDraft,
};
