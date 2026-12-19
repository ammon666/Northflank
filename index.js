'use strict';
/**
 * subdock —— 单容器节点服务
 * 修改点：
 *  1.订阅地址改为 /{UUID}
 *  2.全部配置支持环境变量覆盖
 *  3.若使用固定隧道，cloudflare中的端口应该填写3001，不能是3000，即127.0.0.1:3001
 *
 * 端口分工：
 *   3000  Node   —— 只出订阅，流量极小
 *   3001  sing-box —— VLESS-WS，真正跑数据
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const VERSION = '3.1.0';

// ==================================================================
//  配置区：仅本地调试兜底，Docker使用环境变量覆盖全部参数
// ==================================================================
const CONFIG = {
  UUID: '9122a0ff-74f4-476c-a3ae-7b8ec77b12a3',
  ARGO_TOKEN: '',
  ARGO_DOMAIN: '',
  NODE_NAME: 'subdock',
  WS_PATH: '/ws',
  PUBLIC_PORTS: '443',
  CF_HOSTS: 'saas.sin.fan',
  PUBLIC_HOST: '',
  MULTIPLEX: '1',
  TUNNEL_PROTOCOL: 'http2',
  TUNNEL_IP_VERSION: '4',
};
// ==================================================================
//  以下一般不用动
// ==================================================================
// 平台可能注入 PORT（如 Railway/Northflank），必须跟随，否则监听端口与映射端口不一致
const PORT = Number(process.env.PORT || 3000);   // Node 订阅服务
const SINGBOX_PORT = 3001;                        // sing-box 数据面（cloudflared 直接指向这里）
const EARLY_DATA = 2048;
const EARLY_HEADER = 'Sec-WebSocket-Protocol';

// 环境变量只在调试时覆盖，日常不用设
const pick = (key, fallback = '') => {
  const env = process.env[key];
  return env !== undefined && String(env).trim() !== '' ? String(env).trim() : fallback;
};

const UUID = pick('UUID', CONFIG.UUID);
const ARGO_TOKEN = pick('ARGO_TOKEN', CONFIG.ARGO_TOKEN);
const ARGO_DOMAIN = pick('ARGO_DOMAIN', CONFIG.ARGO_DOMAIN)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const NODE_NAME = pick('NODE_NAME', CONFIG.NODE_NAME);
const WS_PATH = (pick('WS_PATH', CONFIG.WS_PATH).replace(/\/+$/, '') || '/ws').replace(/^(?!\/)/, '/');
const PUBLIC_PORTS = pick('PUBLIC_PORTS', CONFIG.PUBLIC_PORTS)
  .split(',').map((s) => Number(s.trim())).filter((n) => n > 0 && n < 65536);
const PUBLIC_HOST = pick('PUBLIC_HOST', CONFIG.PUBLIC_HOST)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const TUNNEL_PROTOCOL = pick('TUNNEL_PROTOCOL', CONFIG.TUNNEL_PROTOCOL).toLowerCase();
const TUNNEL_IP_VERSION = pick('TUNNEL_IP_VERSION', CONFIG.TUNNEL_IP_VERSION).toLowerCase();
const MULTIPLEX = /^(1|true|yes|on)$/i.test(String(process.env.MULTIPLEX ?? CONFIG.MULTIPLEX ?? '1'));

const SINGBOX_BIN = process.env.SINGBOX_BIN || '/usr/local/bin/sing-box';
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || '/usr/local/bin/cloudflared';
const RUN_DIR = process.env.RUN_DIR || '/tmp';
const DISABLE_SINGBOX = /^(1|true|yes)$/i.test(String(process.env.DISABLE_SINGBOX || ''));
const DISABLE_TUNNEL = /^(1|true|yes)$/i.test(String(process.env.DISABLE_TUNNEL || ''));

// 优选入口：支持 域名 / 域名:端口 / 域名:端口#备注
const CF_HOSTS = (() => {
  const names = new Set(PUBLIC_PORTS.map((p) => `${NODE_NAME}-${p}`));
  return pick('CF_HOSTS', CONFIG.CF_HOSTS)
    .split(',').map((s) => s.trim()).filter(Boolean)
    .filter((s) => !['none', 'off', '0', 'false'].includes(s.toLowerCase()))
    .map((raw, i) => {
      let item = raw;
      let label = '';
      const hash = item.indexOf('#');
      if (hash > 0) { label = item.slice(hash + 1).trim(); item = item.slice(0, hash).trim(); }
      let host = item;
      let port = 443;
      const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(item);
      const v4 = /^([^:]+):(\d+)$/.exec(item);
      if (v6) { host = v6[1]; port = Number(v6[2]); }
      else if (v4) { host = v4[1]; port = Number(v4[2]); }
      if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
      host = host.toLowerCase();
      if (!host || !(port > 0 && port < 65536)) return null;
      let name = label || `${NODE_NAME}-cf${i + 1}-${port}`;
      let n = 2;
      while (names.has(name)) { name = `${label || `${NODE_NAME}-cf${i + 1}`}-${port}-${n}`; n += 1; }
      names.add(name);
      return { host, port, name };
    })
    .filter(Boolean);
})();

const nowIso = () => new Date().toISOString();
const log = (...a) => { try { fs.writeSync(1, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };
const warn = (...a) => { try { fs.writeSync(2, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };

let tunnelDomain = ARGO_DOMAIN;
let cfBuf = '';

// ==================================================================
//  sing-box
// ==================================================================
function buildSingboxConfig() {
  return {
    log: { level: 'warn', timestamp: true },
    inbounds: [{
      type: 'vless',
      tag: 'vless-ws',
      listen: '127.0.0.1',
      listen_port: SINGBOX_PORT,
      users: [{ uuid: UUID }],
      multiplex: MULTIPLEX ? { enabled: true, padding: false } : { enabled: false },
      transport: {
        type: 'ws',
        path: WS_PATH,
        max_early_data: EARLY_DATA,
        early_data_header_name: EARLY_HEADER,
      },
    }],
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
}

// ==================================================================
//  订阅
// ==================================================================
function stripPort(h) {
  const raw = String(h || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  const i = raw.lastIndexOf(':');
  return i > 0 && raw.indexOf(':') === i ? raw.slice(0, i) : raw;
}

function entryHost(reqHost) {
  if (PUBLIC_HOST) return PUBLIC_HOST;
  if (tunnelDomain) return tunnelDomain;
  return DISABLE_TUNNEL ? stripPort(reqHost) : '';
}

function buildNodes(reqHost) {
  const host = entryHost(reqHost);
  if (!host) return [];
  const nodes = CF_HOSTS.map((cf) => ({
    name: cf.name,
    server: cf.host,
    port: cf.port,
    sni: host,
    hostHeader: host,
    wsPath: WS_PATH,
    uuid: UUID,
  }));
  for (const port of PUBLIC_PORTS) {
    nodes.push({
      name: `${NODE_NAME}-${port}`,
      server: host,
      port,
      sni: host,
      hostHeader: host,
      wsPath: WS_PATH,
      uuid: UUID,
    });
  }
  return nodes;
}

function prune(v) {
  if (Array.isArray(v)) {
    const a = v.map(prune).filter((x) => x !== undefined);
    return a.length ? a : undefined;
  }
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = prune(x);
      if (c !== undefined) o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  if (v === null || v === undefined || v === '') return undefined;
  return v;
}

function yamlScalar(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  if (s === '') return '""';
  const needQuote = /[:#[\]{}&*!|>'"%@,`]/.test(s) || /^\s|\s$/.test(s) || /^[-?]/.test(s);
  if (!needQuote) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function toYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object') {
        const inner = toYaml(item, indent + 2).split('\n');
        return `${pad}- ${inner[0].slice(indent + 2)}${inner.length > 1 ? `\n${inner.slice(1).join('\n')}` : ''}`;
      }
      return `${pad}- ${yamlScalar(item)}`;
    }).join('\n');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([k, v]) => {
      const key = yamlScalar(k);
      if (v && typeof v === 'object') {
        if (Array.isArray(v) && v.length === 0) return `${pad}${key}: []`;
        if (!Array.isArray(v) && Object.keys(v).length === 0) return `${pad}${key}: {}`;
        return `${pad}${key}:\n${toYaml(v, indent + 2)}`;
      }
      return `${pad}${key}: ${yamlScalar(v)}`;
    }).join('\n');
  }
  return `${pad}${yamlScalar(value)}`;
}

function buildClash(nodes) {
  const proxies = nodes.map((n) => prune({
    name: n.name,
    type: 'vless',
    server: n.server,
    port: n.port,
    uuid: n.uuid,
    udp: true,
    tls: true,
    network: 'ws',
    servername: n.sni,
    alpn: ['http/1.1'],
    'skip-cert-verify': false,
    'client-fingerprint': 'chrome',
    'ws-opts': {
      path: n.wsPath,
      headers: { Host: n.hostHeader },
      'max-early-data': EARLY_DATA,
      'early-data-header-name': EARLY_HEADER,
    },
  }));
  const names = proxies.map((p) => p.name);
  return toYaml(prune({
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    ipv6: false,
    'unified-delay': true,
    'tcp-concurrent': true,
    dns: {
      enable: true,
      ipv6: false,
      'default-nameserver': ['223.5.5.5', '1.1.1.1'],
      nameserver: ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query'],
    },
    proxies,
    'proxy-groups': [
      { name: '🚀 节点选择', type: 'select', proxies: ['♻️ 自动选择'].concat(names, ['DIRECT']) },
      { name: '♻️ 自动选择', type: 'url-test', url: 'http://www.gstatic.com/generate_204', interval: 300, tolerance: 50, proxies: names },
    ],
    rules: [
      'DOMAIN-SUFFIX,local,DIRECT',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT',
      'MATCH,🚀 节点选择',
    ],
  }));
}

function buildV2ray(nodes) {
  return nodes.map((n) => {
    const q = new URLSearchParams({
      encryption: 'none',
      security: 'tls',
      sni: n.sni,
      alpn: 'http/1.1',
      fp: 'chrome',
      type: 'ws',
      host: n.hostHeader,
      path: `${n.wsPath}?ed=${EARLY_DATA}`,
    });
    const hostPart = n.server.includes(':') ? `[${n.server}]` : n.server;
    return `vless://${n.uuid}@${hostPart}:${n.port}?${q.toString()}#${encodeURIComponent(n.name)}`;
  }).join('\n') + '\n';
}

function buildSingbox(nodes) {
  const outbounds = nodes.map((n) => ({
    type: 'vless',
    tag: n.name,
    server: n.server,
    server_port: n.port,
    uuid: n.uuid,
    tls: {
      enabled: true,
      server_name: n.sni,
      alpn: ['http/1.1'],
      utls: { enabled: true, fingerprint: 'chrome' },
    },
    transport: {
      type: 'ws',
      path: n.wsPath,
      headers: { Host: n.hostHeader },
      max_early_data: EARLY_DATA,
      early_data_header_name: EARLY_HEADER,
    },
  }));
  const tags = outbounds.map((o) => o.tag);
  outbounds.push({ type: 'selector', tag: 'proxy', outbounds: ['auto'].concat(tags), default: 'auto' });
  outbounds.push({ type: 'urltest', tag: 'auto', outbounds: tags, url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 });
  outbounds.push({ type: 'direct', tag: 'direct' });
  return {
    log: { level: 'info', timestamp: true },
    dns: {
      servers: [{ tag: 'dns-local', type: 'local' }],
      final: 'dns-local',
    },
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }],
    outbounds,
    route: {
      rules: [{ action: 'sniff' }],
      final: 'proxy',
      default_domain_resolver: 'dns-local',
      auto_detect_interface: true,
    },
  };
}

function detectTarget(req, url) {
  const forced = String(url.searchParams.get('target') || '').trim().toLowerCase();
  if (['clash', 'mihomo', 'clash-meta'].includes(forced)) return 'clash';
  if (['singbox', 'sing-box', 'sb'].includes(forced)) return 'singbox';
  if (['v2rayn', 'v2ray', 'base64'].includes(forced)) return 'v2rayn';
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/clash|mihomo|stash|verge/.test(ua)) return 'clash';
  if (/sing-?box|sagernet|sfa|sfi|sfm|sft/.test(ua)) return 'singbox';
  return 'v2rayn';
}

// ==================================================================
//  子进程
// ==================================================================
let shuttingDown = false;
let singboxProc = null;
let cloudflaredProc = null;
let singboxTimer = null;
let cloudflaredTimer = null;
let singboxFails = 0;
let cloudflaredFails = 0;

const backoff = (fails) => Math.min(3000 * (2 ** Math.max(0, fails - 1)), 60000);

function startSingbox() {
  if (DISABLE_SINGBOX) {
    log('DISABLE_SINGBOX=1，跳过 sing-box');
    return;
  }
  const cfgPath = path.join(RUN_DIR, 'sing-box.json');
  const cfg = buildSingboxConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const r = spawnSync(SINGBOX_BIN, ['check', '-c', cfgPath], { encoding: 'utf8', timeout: 15000 });
  if (r.error || r.status !== 0) {
    warn('sing-box 配置校验失败，进程退出');
    if (r.error) warn(`  ${r.error.message}`);
    warn(String((r.stderr || '') + (r.stdout || '')).trim() || '(无输出)');
    warn(`配置：${JSON.stringify(cfg).slice(0, 600)}`);
    process.exit(1);
  }
  log('sing-box 配置校验通过');
  const startedAt = Date.now();
  singboxProc = spawn(SINGBOX_BIN, ['run', '-c', cfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GOMEMLIMIT: '96MiB', GOGC: '50' },
  });
  singboxProc.stdout.on('data', (d) => process.stdout.write(`[sing-box] ${d}`));
  singboxProc.stderr.on('data', (d) => process.stderr.write(`[sing-box] ${d}`));
  singboxProc.on('error', (e) => warn(`无法启动 sing-box：${e.message}`));
  singboxProc.on('exit', (code, signal) => {
    singboxProc = null;
    if (shuttingDown) return;
    singboxFails = Date.now() - startedAt > 60000 ? 1 : singboxFails + 1;
    const wait = backoff(singboxFails);
    warn(`sing-box 退出（code=${code} signal=${signal}），${Math.round(wait / 1000)} 秒后重启（连续第 ${singboxFails} 次）`);
    singboxTimer = setTimeout(startSingbox, wait);
  });
  log(`sing-box 已启动：127.0.0.1:${SINGBOX_PORT}${WS_PATH}（数据面，直接对客户端）`);
}

function startCloudflared() {
  if (DISABLE_TUNNEL) {
    log('DISABLE_TUNNEL=1，跳过隧道');
    return;
  }
  const target = `http://127.0.0.1:${SINGBOX_PORT}`;
  const extra = [];
  if (['auto', 'http2', 'quic'].includes(TUNNEL_PROTOCOL)) extra.push('--protocol', TUNNEL_PROTOCOL);
  if (['4', '6', 'auto'].includes(TUNNEL_IP_VERSION)) extra.push('--edge-ip-version', TUNNEL_IP_VERSION);
  const args = ARGO_TOKEN
    ? ['tunnel', '--no-autoupdate', ...extra, 'run', '--token', ARGO_TOKEN]
    : ['tunnel', '--no-autoupdate', ...extra, '--url', target];
  const startedAt = Date.now();
  cloudflaredProc = spawn(CLOUDFLARED_BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GOMEMLIMIT: '64MiB', GOGC: '50' },
  });
  cloudflaredProc.stdout.on('data', (d) => process.stdout.write(`[cloudflared] ${d}`));
  cloudflaredProc.stderr.on('data', (d) => {
    const text = String(d);
    process.stderr.write(`[cloudflared] ${text}`);
    if (!ARGO_TOKEN && !tunnelDomain) {
      cfBuf = (cfBuf + text).slice(-4096);
      const m = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i.exec(cfBuf);
      if (m) {
        tunnelDomain = m[1];
        log(`临时隧道域名：${tunnelDomain}（重启会变，长期用请配固定隧道）`);
      }
    }
  });
  cloudflaredProc.on('error', (e) => warn(`无法启动 cloudflared：${e.message}`));
  cloudflaredProc.on('exit', (code, signal) => {
    cloudflaredProc = null;
    if (shuttingDown) return;
    cloudflaredFails = Date.now() - startedAt > 60000 ? 1 : cloudflaredFails + 1;
    const wait = backoff(cloudflaredFails);
    warn(`cloudflared 退出（code=${code} signal=${signal}），${Math.round(wait / 1000)} 秒后重启（连续第 ${cloudflaredFails} 次）`);
    if (!ARGO_TOKEN) {
      tunnelDomain = '';
      cfBuf = '';
    }
    cloudflaredTimer = setTimeout(startCloudflared, wait);
  });
  if (ARGO_TOKEN) {
    log('cloudflared 已启动（固定隧道）');
    log(`重要：CF 后台的 Public Hostname 必须指向 http://127.0.0.1:${SINGBOX_PORT}`);
  } else {
    log(`cloudflared 已启动（临时隧道）→ 回源 ${target}`);
  }
}

// ==================================================================
//  HTTP（只服务订阅）
// ==================================================================
function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, headers));
  res.end(buf);
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(res, 400, 'bad request'); }
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (p === '/healthz') {
    const kernelDown = !DISABLE_SINGBOX && !singboxProc;
    return send(res, kernelDown ? 503 : 200,
      JSON.stringify({ status: kernelDown ? 'error' : 'ok' }),
      { 'Content-Type': 'application/json; charset=utf-8' });
  }
  if (p === '/') {
    return send(res, 200, 'ok\n');
  }

  // ========== 订阅地址改为 /{UUID} ==========
  if (p === `/${UUID}`) {
    const nodes = buildNodes(req.headers.host);
    if (!nodes.length) {
      return send(res, 503, 'service initializing\n');
    }
    const target = detectTarget(req, url);
    if (target === 'clash') {
      return send(res, 200, buildClash(nodes), { 'Content-Type': 'text/yaml; charset=utf-8' });
    }
    if (target === 'singbox') {
      return send(res, 200, JSON.stringify(buildSingbox(nodes), null, 2), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    return send(res, 200, Buffer.from(buildV2ray(nodes), 'utf8').toString('base64'));
  }

  return send(res, 404, 'not found');
});

let upgradeWarned = false;
server.on('upgrade', (req, socket) => {
  try { socket.destroy(); } catch (_) { /* ignore */ }
  if (upgradeWarned) return;
  upgradeWarned = true;
  warn(`收到发往 ${PORT} 的 WebSocket：数据面应直连 ${SINGBOX_PORT}，`
    + `请把 Cloudflare 的 Public Hostname 改成 http://127.0.0.1:${SINGBOX_PORT}`);
});

// ==================================================================
//  启停
// ==================================================================
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭`);
  if (singboxTimer) clearTimeout(singboxTimer);
  if (cloudflaredTimer) clearTimeout(cloudflaredTimer);
  for (const c of [singboxProc, cloudflaredProc]) {
    if (c) { try { c.kill('SIGTERM'); } catch (_) { /* ignore */ } }
  }
  server.close(() => { log('已停止'); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (e) => { warn('未捕获异常（继续运行）：', e && e.stack ? e.stack : e); });
process.on('unhandledRejection', (e) => { warn('未处理的 Promise 拒绝：', e && e.stack ? e.stack : e); });

function main() {
  if (process.argv.includes('--print-config')) {
    process.stdout.write(JSON.stringify(buildSingboxConfig(), null, 2));
    return;
  }
  log(`参数：uuid=${UUID.slice(0, 8)}… path=${WS_PATH} sub=/${UUID}`);
  log(`入口：${ARGO_TOKEN ? `固定隧道 ${ARGO_DOMAIN || '(缺 ARGO_DOMAIN)'}` : '临时隧道'}`);
  log(`隧道参数：ARGO_TOKEN=${ARGO_TOKEN ? `${ARGO_TOKEN.slice(0, 6)}…（共 ${ARGO_TOKEN.length} 字符）` : '未读取到'}`
    + ` ARGO_DOMAIN=${ARGO_DOMAIN || '未读取到'}`);
  if (PUBLIC_HOST) log(`节点域名：${PUBLIC_HOST}（PUBLIC_HOST 指定）`);
  if (CF_HOSTS.length) log(`优选入口：${CF_HOSTS.map((c) => `${c.host}:${c.port}`).join(', ')}`);
  else log('优选入口：关闭（CF_HOSTS 为空）');
  if (ARGO_TOKEN && !ARGO_DOMAIN) {
    warn('已填 ARGO_TOKEN 但没填 ARGO_DOMAIN：节点地址无法生成，订阅会返回 503');
  }
  startSingbox();
  startCloudflared();
  server.listen(PORT, '0.0.0.0', () => {
    log(`subdock ${VERSION} 已启动：http://0.0.0.0:${PORT}（仅订阅）`);
  });
}
main();
