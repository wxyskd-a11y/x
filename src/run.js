'use strict';

const path = require('path');
const {
  loadDotEnv,
  loadSettings,
  loadIdeas,
  saveIdeasAtomic,
  recordPublished,
  appendErrorLog,
} = require('./store');
const { selectNextIdea } = require('./selector');
const { rewriteIdea } = require('./rewriter');
const { applyGuardrails } = require('./guardrails');
const { publish } = require('./publisher');

const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    dryRun: false,
    mockLlm: false,
    simulateHours: 0,
    ideasPath: path.join(ROOT_DIR, 'data', 'ideas.json'),
    settingsPath: path.join(ROOT_DIR, 'config', 'settings.json'),
    promptsDir: path.join(ROOT_DIR, 'config', 'prompts'),
    previewPath: path.join(ROOT_DIR, 'logs', 'dry_run_preview.md'),
    errorLogPath: path.join(ROOT_DIR, 'logs', 'errors.log'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--mock-llm') {
      args.mockLlm = true;
    } else if (token === '--simulate-hours') {
      const next = Number(argv[i + 1]);
      if (!Number.isFinite(next)) {
        throw new Error('--simulate-hours 需要传入合法数字，例如 --simulate-hours 50');
      }
      args.simulateHours = next;
      i += 1;
    } else if (token === '--ideas') {
      args.ideasPath = path.resolve(argv[i + 1]);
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

  return args;
}

function printHelp() {
  console.log(
    [
      'X-Auto-Echo CLI (M0)',
      '',
      '用法：',
      '  node src/run.js --dry-run --mock-llm',
      '  node src/run.js --dry-run',
      '  node src/run.js --dry-run --mock-llm --simulate-hours 50',
      '',
      '参数：',
      '  --dry-run              强制开启干跑模式，写入 logs/dry_run_preview.md',
      '  --mock-llm             使用内置离线模拟润色（免 API Key）',
      '  --simulate-hours <N>   将当前时间向后偏移 N 小时（验证 48h 冷却捞老帖）',
      '  --ideas <path>         自定义 ideas.json 路径',
      '  --settings <path>      自定义 settings.json 路径',
      '  --preview <path>       自定义干跑预览输出路径',
      '  --error-log <path>     自定义错误日志输出路径',
    ].join('\n')
  );
}

async function runPipeline(options = {}) {
  const envPath = options.envPath || path.join(ROOT_DIR, '.env');
  loadDotEnv(envPath);

  const settingsPath = options.settingsPath || path.join(ROOT_DIR, 'config', 'settings.json');
  const ideasPath = options.ideasPath || path.join(ROOT_DIR, 'data', 'ideas.json');
  const promptsDir = options.promptsDir || path.join(ROOT_DIR, 'config', 'prompts');
  const previewPath = options.previewPath || path.join(ROOT_DIR, 'logs', 'dry_run_preview.md');
  const errorLogPath = options.errorLogPath || path.join(ROOT_DIR, 'logs', 'errors.log');

  const settings = loadSettings(settingsPath);
  if (options.dryRun) {
    settings.dry_run = true;
  }

  const baseNow = options.now instanceof Date ? options.now : new Date();
  const simulateHours = Number.isFinite(options.simulateHours) ? options.simulateHours : 0;
  const effectiveNow = new Date(baseNow.getTime() + simulateHours * 3600 * 1000);

  const ideas = loadIdeas(ideasPath);
  const selection = selectNextIdea(ideas, settings, effectiveNow);

  if (!selection) {
    return {
      status: 'skipped',
      reason: 'no_eligible_idea',
      now: effectiveNow.toISOString(),
    };
  }

  let draftResult;
  if (typeof options.customRewriter === 'function') {
    draftResult = await options.customRewriter(selection, { settings, promptsDir });
  } else {
    draftResult = await rewriteIdea(selection, {
      mockLlm: options.mockLlm === true,
      settings,
      promptsDir,
    });
  }

  const guardResult = applyGuardrails(draftResult.text, {
    history: selection.idea.history,
    settings,
  });

  if (!guardResult.ok) {
    appendErrorLog(errorLogPath, `风控闸门熔断拦截：${guardResult.reason}`, {
      ideaId: selection.idea.id,
      mode: selection.mode,
      round: selection.round,
      angle: selection.angle,
      maxSimilarity: guardResult.maxSimilarity,
      mostSimilarRound: guardResult.mostSimilarRound,
    });
    return {
      status: 'blocked',
      reason: guardResult.reason,
      selection,
      guardResult,
    };
  }

  const pubResult = await publish({
    text: guardResult.text,
    selection,
    settings,
    previewPath,
    now: effectiveNow,
    weightedLength: guardResult.weightedLength,
    provider: draftResult.provider || 'unknown',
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
    text: guardResult.text,
  };

  const updatedIdeas = recordPublished(ideas, selection.idea.id, historyEntry, settings);
  saveIdeasAtomic(ideasPath, updatedIdeas);

  const updatedItem = updatedIdeas.find((item) => item.id === selection.idea.id);
  return {
    status: 'published',
    dryRun: pubResult.dryRun,
    selection,
    guardResult,
    publishResult: pubResult,
    historyEntry,
    updatedIdea: updatedItem,
  };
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
    const result = await runPipeline(args);

    if (result.status === 'skipped') {
      console.log(
        `[X-Auto-Echo] 跳过本次执行：当前无待发布新观点或已满冷却期的老观点（${result.now}）`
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
      console.error(`[X-Auto-Echo] 发布中止：${result.error}`);
      process.exit(1);
    }

    console.log(
      [
        `[X-Auto-Echo] ${result.dryRun ? '干跑预览成功' : '发布成功'}`,
        `  Idea: ${result.selection.idea.id} (${result.selection.mode} / ${result.selection.angle} / 第 ${result.selection.round} 轮)`,
        `  Tweet ID: ${result.publishResult.tweetId}`,
        `  加权字数: ${result.guardResult.weightedLength}`,
        `  最新状态: ${result.updatedIdea.status} (post_count=${result.updatedIdea.post_count})`,
        result.dryRun ? `  预览文件: ${result.publishResult.previewPath}` : '',
      ]
        .filter(Boolean)
        .join('\n')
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
};
