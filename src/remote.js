'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { loadDotEnv, readJson, saveJsonAtomic } = require('./store');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_AUTH_PATH = path.join(ROOT_DIR, 'data', 'studio_auth.json');
const DEFAULT_REMOTE_STATE_PATH = path.join(ROOT_DIR, 'logs', 'remote_tunnel.json');

function commandExists(cmdName) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('where.exe', [cmdName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first) return first;
    } else {
      const out = execFileSync('which', [cmdName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const first = out.trim().split(/\r?\n/)[0];
      if (first) return first;
    }
  } catch (_) {
    // Fallback to well-known Windows install directories below
  }

  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const fallbacks = {
      cloudflared: [
        path.join(pf86, 'cloudflared', 'cloudflared.exe'),
        path.join(pf, 'cloudflared', 'cloudflared.exe'),
      ],
      tailscale: [
        path.join(pf, 'Tailscale', 'tailscale.exe'),
        path.join(pf86, 'Tailscale', 'tailscale.exe'),
      ],
    };
    for (const candidate of fallbacks[cmdName] || []) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function hasConfiguredStudioAccount(authPath = DEFAULT_AUTH_PATH) {
  const envU = (process.env.STUDIO_USERNAME || '').trim();
  const envP = (process.env.STUDIO_PASSWORD || '').trim();
  if (envU && envP) {
    return true;
  }
  if (authPath && fs.existsSync(authPath)) {
    try {
      const data = readJson(authPath);
      return Boolean(data && data.username && data.salt && data.password_hash);
    } catch (_) {
      return false;
    }
  }
  return false;
}

function checkRemoteTools(options = {}) {
  const authPath = options.authPath || DEFAULT_AUTH_PATH;
  const cloudflaredPath = commandExists('cloudflared');
  const tailscalePath = commandExists('tailscale');
  const accountReady = hasConfiguredStudioAccount(authPath);
  const hasNamedToken = Boolean((process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim());

  return {
    accountReady,
    cloudflared: {
      installed: Boolean(cloudflaredPath),
      path: cloudflaredPath,
      hasNamedToken,
      installCmd: 'winget install Cloudflare.cloudflared',
    },
    tailscale: {
      installed: Boolean(tailscalePath),
      path: tailscalePath,
      installCmd: 'winget install Tailscale.Tailscale',
    },
  };
}

function getTailscaleIpv4(tailscaleBin = 'tailscale') {
  try {
    const out = execFileSync(tailscaleBin, ['ip', '-4'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const ip = out.split(/\r?\n/).map((s) => s.trim()).find((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s));
    return ip || null;
  } catch (_) {
    return null;
  }
}

function extractTryCloudflareUrl(chunkText) {
  const match = String(chunkText || '').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  return match ? match[0] : null;
}

function isLocalStudioAlive(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/auth/status`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.setTimeout(800, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

async function waitForLocalStudio(port, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isLocalStudioAlive(port)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function saveRemoteState(statePath, payload) {
  saveJsonAtomic(statePath, {
    ...payload,
    updated_at: new Date().toISOString(),
  });
}

function clearRemoteState(statePath = DEFAULT_REMOTE_STATE_PATH) {
  if (statePath && fs.existsSync(statePath)) {
    try {
      fs.unlinkSync(statePath);
    } catch (_) {
      // ignore
    }
  }
}

async function startRemoteCli() {
  loadDotEnv(path.join(ROOT_DIR, '.env'));
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'check';

  let provider = 'auto';
  let port = 3847;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--provider') {
      provider = String(argv[i + 1] || 'auto').toLowerCase();
      i += 1;
    } else if (argv[i] === '--port') {
      port = Number(argv[i + 1]) || 3847;
      i += 1;
    }
  }

  const status = checkRemoteTools();

  if (cmd === 'check') {
    console.log('[Remote] 手机外网安全访问环境检查：');
    console.log(`  登录账号已就绪: ${status.accountReady ? '是' : '否（开启外网前必须先在本机设置账号密码）'}`);
    console.log(`  Cloudflare Tunnel (cloudflared): ${status.cloudflared.installed ? `已安装 (${status.cloudflared.path})` : `未安装 -> ${status.cloudflared.installCmd}`}`);
    console.log(`  Tailscale 私有组网 (tailscale): ${status.tailscale.installed ? `已安装 (${status.tailscale.path})` : `未安装 -> ${status.tailscale.installCmd}`}`);
    return;
  }

  if (cmd !== 'start') {
    console.log('用法：\n  node src/remote.js check\n  node src/remote.js start [--provider auto|cloudflare|tailscale] [--port 3847]');
    return;
  }

  // 安全硬前提：未配置账号密码前禁止开启外网隧道
  if (!status.accountReady) {
    console.error('[Remote] 安全拦截：检测到尚未设置登录账号和密码！');
    console.error('  请先在本机设置账号，方式二选一：');
    console.error('  1) 在 .env 中填写 STUDIO_USERNAME 和 STUDIO_PASSWORD');
    console.error('  2) 先双击桌面的“X-Auto-Echo”在本机 http://127.0.0.1:3847 完成首次账号设置');
    process.exit(1);
  }

  const chosen =
    provider === 'auto'
      ? status.tailscale.installed
        ? 'tailscale'
        : status.cloudflared.installed
          ? 'cloudflare'
          : null
      : provider;

  if (!chosen || (chosen === 'cloudflare' && !status.cloudflared.installed) || (chosen === 'tailscale' && !status.tailscale.installed)) {
    console.error('[Remote] 本机尚未安装外网穿透工具，请在 PowerShell 任选其一安装：');
    console.error('  方案 A（免费 HTTPS 外网链接，手机无需装 App）：winget install Cloudflare.cloudflared');
    console.error('  方案 B（零公网暴露私有加密网，推荐长期用）：winget install Tailscale.Tailscale');
    process.exit(1);
  }

  // 确保本地 Studio 以 --lan（强制账号密码鉴权）模式运行
  let studioChild = null;
  if (!(await isLocalStudioAlive(port))) {
    studioChild = spawn(process.execPath, [path.join(ROOT_DIR, 'src', 'studio.js'), '--lan', '--port', String(port)], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      windowsHide: false,
    });
    const ok = await waitForLocalStudio(port, 8000);
    if (!ok) {
      console.error('[Remote] 本地 Studio 启动超时，中止开启隧道。');
      if (studioChild) studioChild.kill();
      process.exit(1);
    }
  }

  const cleanup = () => {
    clearRemoteState(DEFAULT_REMOTE_STATE_PATH);
    if (studioChild) {
      try { studioChild.kill(); } catch (_) {}
    }
  };
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });

  if (chosen === 'tailscale') {
    const tsIp = getTailscaleIpv4(status.tailscale.path);
    if (!tsIp) {
      console.error('[Remote] 已安装 Tailscale 但未获取到 100.x.x.x 私有 IP，请先登录 Tailscale 客户端。');
      cleanup();
      process.exit(1);
    }
    const url = `http://${tsIp}:${port}`;
    saveRemoteState(DEFAULT_REMOTE_STATE_PATH, { enabled: true, provider: 'tailscale', url });
    console.log('\n=======================================================');
    console.log('  🔐 Tailscale 私有外网访问已就绪（零公网暴露）');
    console.log(`  手机开启 Tailscale 后打开：${url}`);
    console.log('  使用你设置的账号密码登录一次即可 30 天免重登！');
    console.log('=======================================================\n');
    return;
  }

  // Cloudflare Tunnel
  const namedToken = (process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();
  const cfArgs = namedToken
    ? ['tunnel', '--no-autoupdate', 'run', '--token', namedToken]
    : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];

  console.log(
    namedToken
      ? '[Remote] 正在启动 Cloudflare 固定域名隧道...'
      : '[Remote] 正在启动 Cloudflare 临时 HTTPS 隧道（免费加密，手机 5G 直连）...'
  );

  const cfChild = spawn(status.cloudflared.path, cfArgs, {
    cwd: ROOT_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let printedUrl = false;
  const handleOutput = (buf) => {
    const text = buf.toString('utf8');
    const url = extractTryCloudflareUrl(text);
    if (url && !printedUrl) {
      printedUrl = true;
      saveRemoteState(DEFAULT_REMOTE_STATE_PATH, { enabled: true, provider: 'cloudflare', url });
      console.log('\n=======================================================');
      console.log('  🌐 手机 5G / 外网安全访问链接已生成（HTTPS 加密）：');
      console.log(`  ${url}`);
      console.log('  安全保护：账号密码登录 + 5次失败自动限流 + 禁止外网初始化');
      console.log('=======================================================\n');
    }
  };

  cfChild.stdout.on('data', handleOutput);
  cfChild.stderr.on('data', handleOutput);
  cfChild.on('close', (code) => {
    cleanup();
    console.log(`[Remote] Cloudflare 隧道已关闭（exitCode=${code}）`);
    process.exit(code || 0);
  });
}

if (require.main === module) {
  startRemoteCli();
}

module.exports = {
  DEFAULT_REMOTE_STATE_PATH,
  hasConfiguredStudioAccount,
  checkRemoteTools,
  extractTryCloudflareUrl,
  saveRemoteState,
  clearRemoteState,
};
