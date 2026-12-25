'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const {
  readJson,
  saveJsonAtomic,
  acquireFileLock,
  loadSettings,
} = require('./store');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CIRCUIT_PATH = path.join(ROOT_DIR, 'logs', 'codex_circuit.json');
const DEFAULT_LOCK_DIR = path.join(ROOT_DIR, 'logs');

class CodexError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CodexError';
    this.code = code;
    this.details = details;
  }
}

function isQuotaErrorText(text) {
  const s = String(text || '');
  return /usage limit|quota exceeded|out of quota|rate limit|limit reached|too many requests|insufficient_quota|plan limit|429\b|try again in \d+|额度.*(耗尽|用完|上限)/i.test(
    s
  );
}

function isAuthErrorText(text) {
  const s = String(text || '');
  return /not logged in|please log in|login required|unauthorized|authentication failed|401\b|codex login/i.test(
    s
  );
}

function readCircuitState(circuitPath = DEFAULT_CIRCUIT_PATH) {
  if (!circuitPath || !fs.existsSync(circuitPath)) {
    return null;
  }
  try {
    return readJson(circuitPath);
  } catch (_) {
    return null;
  }
}

function isCircuitOpen(circuitPath = DEFAULT_CIRCUIT_PATH, now = new Date()) {
  const state = readCircuitState(circuitPath);
  if (!state || !state.cooldown_until) {
    return { open: false, state: null };
  }
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const untilMs = new Date(state.cooldown_until).getTime();
  if (Number.isFinite(untilMs) && nowMs < untilMs) {
    return {
      open: true,
      state,
      remainingMinutes: Math.ceil((untilMs - nowMs) / 60000),
    };
  }
  return { open: false, state };
}

function tripQuotaCircuit(
  circuitPath = DEFAULT_CIRCUIT_PATH,
  reason = 'Codex 订阅额度耗尽或触发速率限制',
  cooldownMinutes = 180,
  now = new Date()
) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const untilDate = new Date(nowDate.getTime() + cooldownMinutes * 60 * 1000);
  const state = {
    tripped: true,
    tripped_at: nowDate.toISOString(),
    cooldown_until: untilDate.toISOString(),
    cooldown_minutes: cooldownMinutes,
    reason: String(reason).slice(0, 300),
  };
  saveJsonAtomic(circuitPath, state);
  return state;
}

function resetQuotaCircuit(circuitPath = DEFAULT_CIRCUIT_PATH) {
  if (circuitPath && fs.existsSync(circuitPath)) {
    fs.unlinkSync(circuitPath);
    return true;
  }
  return false;
}

function resolveCodexBin(configuredBin = 'codex', prefixArgs = []) {
  const bin = String(configuredBin || 'codex').trim();
  const extra = Array.isArray(prefixArgs) ? [...prefixArgs] : [];

  // 如果显式传入存在的文件路径（包括测试中的 process.execPath）
  if (path.isAbsolute(bin) || bin.includes(path.sep) || bin.includes('/')) {
    if (fs.existsSync(bin)) {
      return {
        found: true,
        command: bin,
        prefixArgs: extra,
        needsCmdShim: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
      };
    }
    return { found: false, command: bin, prefixArgs: extra, needsCmdShim: false };
  }

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', [bin], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const matches = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const preferred =
        matches.find((m) => /\.exe$/i.test(m)) ||
        matches.find((m) => /\.cmd$/i.test(m)) ||
        matches[0];
      if (preferred) {
        return {
          found: true,
          command: preferred,
          prefixArgs: extra,
          needsCmdShim: /\.(cmd|bat)$/i.test(preferred),
        };
      }
    } catch (_) {
      // Fallback to common npm global dir
    }

    const npmCandidates = [
      process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', `${bin}.exe`) : null,
      process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', `${bin}.cmd`) : null,
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'pnpm', `${bin}.cmd`) : null,
    ].filter(Boolean);

    for (const candidate of npmCandidates) {
      if (fs.existsSync(candidate)) {
        return {
          found: true,
          command: candidate,
          prefixArgs: extra,
          needsCmdShim: /\.(cmd|bat)$/i.test(candidate),
        };
      }
    }
    return { found: false, command: bin, prefixArgs: extra, needsCmdShim: false };
  }

  try {
    const out = execFileSync('which', [bin], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const resolved = out.trim().split(/\r?\n/)[0];
    if (resolved) {
      return { found: true, command: resolved, prefixArgs: extra, needsCmdShim: false };
    }
  } catch (_) {
    // Not found
  }
  return { found: false, command: bin, prefixArgs: extra, needsCmdShim: false };
}

function buildSpawnSpec(binSpec, codexArgs) {
  const fullArgs = [...(binSpec.prefixArgs || []), ...codexArgs];
  if (binSpec.needsCmdShim && process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/c', binSpec.command, ...fullArgs],
    };
  }
  return {
    command: binSpec.command,
    args: fullArgs,
  };
}

function buildCodexEnv(codexConfig = {}) {
  const env = { ...process.env };
  // 使用 ChatGPT 订阅额度时，移除付费 API Key 防止意外按量扣费
  if ((codexConfig.auth_mode || 'chatgpt') === 'chatgpt') {
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
  }
  return env;
}

function acquireConcurrencySlot(lockDir, maxConcurrency = 1, taskKey = 'codex_exec') {
  const limit = Math.max(1, Number.isFinite(maxConcurrency) ? Math.floor(maxConcurrency) : 1);
  fs.mkdirSync(lockDir, { recursive: true });

  for (let slot = 0; slot < limit; slot += 1) {
    const lockPath = path.join(lockDir, `codex_slot_${slot}.lock`);
    try {
      return acquireFileLock(lockPath, { taskKey });
    } catch (err) {
      if (err && err.code === 'ELOCKED') {
        continue;
      }
      throw err;
    }
  }

  throw new CodexError(
    'CODEX_CONCURRENCY_LIMIT',
    `Codex 并发数已达上限（max_concurrency=${limit}），拒绝重叠触发，禁止回退到付费 API`,
    { maxConcurrency: limit }
  );
}

function killChildProcessTree(child) {
  if (!child || !child.pid) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch (_) {
    // Ignore
  }
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (_) {
      // Process may have already exited
    }
  }
}

function runSpawnCapture(binSpec, codexArgs, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 90000;
  const stdinText = typeof options.stdinText === 'string' ? options.stdinText : null;
  const cwd = options.cwd || ROOT_DIR;
  const env = options.env || process.env;
  const spec = buildSpawnSpec(binSpec, codexArgs);

  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildProcessTree(child);
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new CodexError('CODEX_SPAWN_ERROR', `无法启动 Codex CLI：${err.message}`, {
          command: spec.command,
        })
      );
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startMs;
      if (timedOut) {
        reject(
          new CodexError(
            'CODEX_TIMEOUT',
            `Codex CLI 执行超时（>${timeoutMs}ms），已强制终止子进程，禁止回退到付费 API`,
            { timeoutMs, durationMs, signal }
          )
        );
        return;
      }
      resolve({
        exitCode: code,
        signal,
        stdout,
        stderr,
        durationMs,
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits early
    });

    if (stdinText !== null) {
      child.stdin.write(stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

function extractJsonText(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/, '')
    .trim();
  return cleaned;
}

async function execCodex(options = {}) {
  const settings = options.settings || loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));
  const codexConfig = {
    ...((settings.llm && settings.llm.codex) || {}),
    ...(options.codexConfig || {}),
  };

  // 硬约束：始终强制使用 read-only 沙盒，禁止模型修改项目文件或执行发布操作
  if (codexConfig.sandbox && codexConfig.sandbox !== 'read-only') {
    throw new CodexError(
      'CODEX_SANDBOX_VIOLATION',
      `安全拦截：codex.sandbox 必须固定为 "read-only"，拒绝不安全配置 "${codexConfig.sandbox}"`
    );
  }

  const now = options.now instanceof Date ? options.now : new Date();
  const circuitPath = options.circuitPath || DEFAULT_CIRCUIT_PATH;
  const lockDir = options.lockDir || DEFAULT_LOCK_DIR;

  const circuitStatus = isCircuitOpen(circuitPath, now);
  if (circuitStatus.open) {
    throw new CodexError(
      'CODEX_QUOTA_CIRCUIT_OPEN',
      `Codex 额度熔断生效中（剩余约 ${circuitStatus.remainingMinutes} 分钟，冷却至 ${circuitStatus.state.cooldown_until}），已跳过本次调用且禁止自动切换到付费 API`,
      circuitStatus.state
    );
  }

  const binSpec = resolveCodexBin(codexConfig.bin || 'codex', codexConfig.prefixArgs || []);
  if (!binSpec.found) {
    throw new CodexError(
      'CODEX_NOT_INSTALLED',
      `未检测到官方 Codex CLI（${codexConfig.bin || 'codex'}）。请先在 PowerShell 安装并登录：npm install -g @openai/codex && codex login`,
      { bin: codexConfig.bin || 'codex' }
    );
  }

  const slotHandle = acquireConcurrencySlot(
    lockDir,
    codexConfig.max_concurrency ?? 1,
    options.taskKey || 'codex_exec'
  );

  const tmpOutPath = path.join(
    os.tmpdir(),
    `x-auto-echo-codex-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`
  );

  try {
    const codexArgs = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check'];
    if (options.schemaPath) {
      codexArgs.push('--output-schema', path.resolve(options.schemaPath));
    }
    codexArgs.push('--output-last-message', tmpOutPath);
    if (codexConfig.model && String(codexConfig.model).trim()) {
      codexArgs.push('--model', String(codexConfig.model).trim());
    }
    // 使用 '-' 从标准输入读取完整观点与提示词
    codexArgs.push('-');

    const env = buildCodexEnv(codexConfig);
    const result = await runSpawnCapture(binSpec, codexArgs, {
      timeoutMs: codexConfig.timeout_ms ?? 90000,
      stdinText: String(options.prompt || ''),
      cwd: options.cwd || ROOT_DIR,
      env,
    });

    const combinedDiagnostics = `${result.stderr}\n${result.stdout}`;

    if (result.exitCode !== 0) {
      if (isQuotaErrorText(combinedDiagnostics)) {
        const tripped = tripQuotaCircuit(
          circuitPath,
          result.stderr.trim() || result.stdout.trim() || 'Codex 额度耗尽',
          codexConfig.quota_cooldown_minutes ?? 180,
          now
        );
        throw new CodexError(
          'CODEX_QUOTA_EXHAUSTED',
          `Codex 订阅额度耗尽或限流，已触发熔断（冷却至 ${tripped.cooldown_until}），禁止自动切换到付费 API`,
          { exitCode: result.exitCode, circuit: tripped }
        );
      }
      if (isAuthErrorText(combinedDiagnostics)) {
        throw new CodexError(
          'CODEX_NOT_LOGGED_IN',
          'Codex CLI 尚未登录 ChatGPT 账号，请先在 PowerShell 运行 `codex login` 完成订阅登录',
          { exitCode: result.exitCode }
        );
      }
      throw new CodexError(
        'CODEX_EXEC_FAILED',
        `Codex CLI 执行失败（exitCode=${result.exitCode}）：${(result.stderr || result.stdout).trim().slice(0, 300)}`,
        { exitCode: result.exitCode }
      );
    }

    let rawOutput = '';
    if (fs.existsSync(tmpOutPath)) {
      rawOutput = fs.readFileSync(tmpOutPath, 'utf8');
    } else {
      rawOutput = result.stdout;
    }

    const jsonText = extractJsonText(rawOutput);
    if (!jsonText) {
      throw new CodexError('CODEX_EMPTY_OUTPUT', 'Codex CLI 未返回任何结构化内容');
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (parseErr) {
      throw new CodexError(
        'CODEX_INVALID_JSON',
        `Codex CLI 输出不是合法 JSON：${parseErr.message}`,
        { sample: jsonText.slice(0, 200) }
      );
    }

    return {
      rawText: jsonText,
      parsed,
      durationMs: result.durationMs,
      sandbox: 'read-only',
      authMode: codexConfig.auth_mode || 'chatgpt',
    };
  } finally {
    slotHandle.release();
    if (fs.existsSync(tmpOutPath)) {
      try {
        fs.unlinkSync(tmpOutPath);
      } catch (_) {
        // Ignore cleanup failure
      }
    }
  }
}

async function checkCodexEnvironment(options = {}) {
  const settings = options.settings || loadSettings(path.join(ROOT_DIR, 'config', 'settings.json'));
  const codexConfig = {
    ...((settings.llm && settings.llm.codex) || {}),
    ...(options.codexConfig || {}),
  };
  const circuitPath = options.circuitPath || DEFAULT_CIRCUIT_PATH;
  const circuit = isCircuitOpen(circuitPath, options.now || new Date());
  const binSpec = resolveCodexBin(codexConfig.bin || 'codex', codexConfig.prefixArgs || []);

  if (!binSpec.found) {
    return {
      ok: false,
      installed: false,
      loggedIn: false,
      authType: 'none',
      binPath: null,
      version: null,
      circuitOpen: circuit.open,
      message: '未检测到官方 Codex CLI',
      nextSteps: [
        'npm install -g @openai/codex',
        'codex login',
        'node src/codex.js check',
      ],
    };
  }

  const env = buildCodexEnv(codexConfig);
  let version = null;
  try {
    const verRes = await runSpawnCapture(binSpec, ['--version'], {
      timeoutMs: 10000,
      env,
    });
    if (verRes.exitCode === 0) {
      version = (verRes.stdout || verRes.stderr).trim().split(/\r?\n/)[0];
    }
  } catch (_) {
    version = null;
  }

  let loggedIn = false;
  let authType = 'unknown';
  let statusSummary = '';
  try {
    const loginRes = await runSpawnCapture(binSpec, ['login', 'status'], {
      timeoutMs: 10000,
      env,
    });
    const combined = `${loginRes.stdout}\n${loginRes.stderr}`.trim();
    statusSummary = combined.split(/\r?\n/)[0] || '';
    if (loginRes.exitCode === 0 && !/not logged in/i.test(combined)) {
      loggedIn = true;
      if (/chatgpt/i.test(combined)) {
        authType = 'chatgpt';
      } else if (/api[_\s-]?key/i.test(combined)) {
        authType = 'api_key';
      } else {
        authType = 'authenticated';
      }
    } else {
      loggedIn = false;
      authType = 'not_logged_in';
    }
  } catch (err) {
    loggedIn = false;
    authType = 'error';
    statusSummary = err.message;
  }

  return {
    ok: loggedIn && !circuit.open && authType !== 'api_key',
    installed: true,
    loggedIn,
    authType,
    binPath: binSpec.command,
    version,
    statusSummary,
    circuitOpen: circuit.open,
    circuitState: circuit.state,
    nextSteps: loggedIn
      ? []
      : ['codex login', 'node src/codex.js check'],
  };
}

async function main() {
  const cmd = process.argv[2] || 'check';
  if (cmd === 'reset-circuit') {
    const removed = resetQuotaCircuit(DEFAULT_CIRCUIT_PATH);
    console.log(
      removed
        ? '[Codex] 已手动重置额度熔断状态。'
        : '[Codex] 当前无生效中的额度熔断记录。'
    );
    return;
  }

  if (cmd === 'check') {
    const status = await checkCodexEnvironment();
    console.log('[Codex] 本地环境与登录状态检查：');
    console.log(`  CLI 已安装: ${status.installed ? `是 (${status.binPath})` : '否'}`);
    if (status.version) {
      console.log(`  版本: ${status.version}`);
    }
    console.log(`  登录状态: ${status.loggedIn ? `已登录 (${status.authType})` : '未登录'}`);
    if (status.statusSummary) {
      console.log(`  CLI 反馈: ${status.statusSummary}`);
    }
    console.log(`  额度熔断: ${status.circuitOpen ? '生效中' : '正常'}`);
    if (status.nextSteps && status.nextSteps.length > 0) {
      console.log('  建议在 PowerShell 执行：');
      for (const step of status.nextSteps) {
        console.log(`    ${step}`);
      }
    }
    process.exit(status.installed && status.loggedIn ? 0 : 1);
    return;
  }

  console.log('用法：\n  node src/codex.js check\n  node src/codex.js reset-circuit');
}

if (require.main === module) {
  main();
}

module.exports = {
  CodexError,
  DEFAULT_CIRCUIT_PATH,
  DEFAULT_LOCK_DIR,
  isQuotaErrorText,
  isAuthErrorText,
  readCircuitState,
  isCircuitOpen,
  tripQuotaCircuit,
  resetQuotaCircuit,
  resolveCodexBin,
  buildSpawnSpec,
  buildCodexEnv,
  acquireConcurrencySlot,
  execCodex,
  checkCodexEnvironment,
};
