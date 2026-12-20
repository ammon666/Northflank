'use strict';

/*
 * 可配置环境变量（默认值 / 作用）
 * UUID=（必填，无硬编码默认值）：VLESS 身份，同时作为订阅地址的访问凭据。
 * ARGO_TOKEN=（空）：固定隧道凭据；留空时启动临时隧道。
 * ARGO_DOMAIN=（空）：固定隧道使用的域名；设置 ARGO_TOKEN 时必须设置。
 * SUB_PATH=（空）：可选订阅路径前缀；默认订阅地址为 /<UUID>，设置为 /custom 后为 /custom/<UUID>。
 * NODE_NAME=SandboxNode：生成节点名称时使用的前缀。
 * WS_PATH=/ws：WebSocket 路径；服务端与生成的节点配置共用。
 * PUBLIC_PORTS=443：生成备用直连入口所用的端口，逗号分隔。
 * CF_HOSTS=www.visa.com,demo.axisnow.dev,saas.sin.fan：可选入口列表，格式为 host[:port][#名称]，逗号分隔；空值关闭。
 * PUBLIC_HOST=（空）：强制指定节点域名；空值时使用隧道域名。
 * MULTIPLEX=1：是否启用服务端多路复用（1/true/yes/on 开启）。
 * TUNNEL_PROTOCOL=auto：隧道协议，可选 auto、http2 或 quic；通过 cloudflared 的 --protocol 参数传入。
 * TUNNEL_IP_VERSION=4：隧道边缘 IP 版本，可选 4、6 或 auto。
 * PORT=3000：订阅 HTTP 服务监听端口。
 * DISABLE_SINGBOX=（空）：设为 1/true/yes/on 时跳过 sing-box（主要用于测试）。
 * DISABLE_TUNNEL=（空）：设为 1/true/yes/on 时跳过隧道客户端（主要用于测试）。
 * SINGBOX_BIN=/usr/local/bin/sing-box：sing-box 可执行文件路径。
 * CLOUDFLARED_BIN=/usr/local/bin/cloudflared：cloudflared 可执行文件路径。
 * RUN_DIR=/tmp：运行时生成 sing-box 配置文件的目录。
 * NODE_ENV=production、TZ=Asia/Shanghai、NODE_OPTIONS=--max-old-space-size=64：Dockerfile 提供的 Node.js 运行环境默认值，可由容器环境覆盖。
 * 内部固定值：数据服务端口 3001、WebSocket early data 2048 字节；这些值不单独开放为变量。
 * 安全提示：UUID 不设公开默认值；启动时必须设置自己的 UUID，访问订阅地址的人可读取节点信息。
 */

/**
 * SandboxNode —— 单容器节点服务
 *
 * 设计原则：用户参数优先从容器环境变量读取，默认值集中维护在文件开头；
 * Node 负责订阅与网页说明，连接处理由 sing-box 与 cloudflared 完成。
 *
 * 端口分工：
 *   3000  Node   —— 只出订阅，流量极小
 *   3001  sing-box —— VLESS-WS，真正跑数据
 */

const http = require('node:http');
const { timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const VERSION = '3.1.0';

// 默认值集中定义；运行时同名环境变量优先生效。
const DEFAULTS = {
  ARGO_TOKEN: '',
  ARGO_DOMAIN: '',
  SUB_PATH: '',
  NODE_NAME: 'SandboxNode',
  WS_PATH: '/ws',
  PUBLIC_PORTS: '443',
  CF_HOSTS: 'www.visa.com,demo.axisnow.dev,saas.sin.fan',
  PUBLIC_HOST: '',
  MULTIPLEX: '1',
  TUNNEL_PROTOCOL: 'auto',
  TUNNEL_IP_VERSION: '4',
};

const pick = (key, fallback = '') => {
  const value = process.env[key];
  return value === undefined ? fallback : String(value).trim();
};

const UUID = pick('UUID', '').toLowerCase();
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(UUID)) {
  throw new Error('必须通过 UUID 环境变量设置 8-4-4-4-12 格式的 UUID');
}

const ARGO_TOKEN = pick('ARGO_TOKEN', DEFAULTS.ARGO_TOKEN);
const ARGO_DOMAIN = pick('ARGO_DOMAIN', DEFAULTS.ARGO_DOMAIN)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');

function normalizePath(value, fallback, label) {
  let result = String(value || fallback).trim();
  if (!result.startsWith('/')) result = `/${result}`;
  result = result.replace(/\/+$/, '') || fallback;
  const segments = result.split('/').slice(1);
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(result)
    || segments.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${label} 必须是安全的 URL 路径`);
  }
  return result;
}

const normalizeSubPrefix = (value) => {
  let result = String(value ?? '').trim();
  if (!result || result === '/') return '';
  if (!result.startsWith('/')) result = `/${result}`;
  result = result.replace(/\/+$/, '');
  const segments = result.split('/').slice(1);
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(result)
    || segments.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('SUB_PATH 必须是安全的 URL 路径前缀');
  }
  if (result === '/healthz') throw new Error('SUB_PATH 不能占用 /healthz');
  return result;
};
const SUB_PATH = normalizeSubPrefix(pick('SUB_PATH', DEFAULTS.SUB_PATH));
const NODE_NAME = pick('NODE_NAME', DEFAULTS.NODE_NAME) || DEFAULTS.NODE_NAME;
const WS_PATH = normalizePath(pick('WS_PATH', DEFAULTS.WS_PATH), DEFAULTS.WS_PATH, 'WS_PATH');
const PUBLIC_PORTS = pick('PUBLIC_PORTS', DEFAULTS.PUBLIC_PORTS)
  .split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
const PUBLIC_HOST = pick('PUBLIC_HOST', DEFAULTS.PUBLIC_HOST)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const TUNNEL_PROTOCOL = (pick('TUNNEL_PROTOCOL', DEFAULTS.TUNNEL_PROTOCOL) || DEFAULTS.TUNNEL_PROTOCOL).toLowerCase();
const TUNNEL_IP_VERSION = (pick('TUNNEL_IP_VERSION', DEFAULTS.TUNNEL_IP_VERSION) || DEFAULTS.TUNNEL_IP_VERSION).toLowerCase();
const MULTIPLEX = /^(1|true|yes|on)$/i.test(pick('MULTIPLEX', DEFAULTS.MULTIPLEX));

const parsedPort = Number(pick('PORT', '3000') || '3000');
if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
  throw new Error('PORT 必须是 1 到 65535 之间的整数');
}
const PORT = parsedPort;
const SINGBOX_PORT = 3001;
const EARLY_DATA = 2048;
const EARLY_HEADER = 'Sec-WebSocket-Protocol';
const SINGBOX_BIN = pick('SINGBOX_BIN', '/usr/local/bin/sing-box') || '/usr/local/bin/sing-box';
const CLOUDFLARED_BIN = pick('CLOUDFLARED_BIN', '/usr/local/bin/cloudflared') || '/usr/local/bin/cloudflared';
const RUN_DIR = pick('RUN_DIR', '/tmp') || '/tmp';
const DISABLE_SINGBOX = /^(1|true|yes|on)$/i.test(pick('DISABLE_SINGBOX', ''));
const DISABLE_TUNNEL = /^(1|true|yes|on)$/i.test(pick('DISABLE_TUNNEL', ''));

// 优选入口：支持 域名 / 域名:端口 / 域名:端口#备注
const CF_HOSTS = (() => {
  // 预置主节点名，避免自定义 #备注 与主节点撞名
  const names = new Set(PUBLIC_PORTS.map((p) => `${NODE_NAME}-${p}`));
  return pick('CF_HOSTS', DEFAULTS.CF_HOSTS)
    .split(',').map((s) => s.trim()).filter(Boolean)
    .filter((s) => !['none', 'off', '0', 'false'].includes(s.toLowerCase()))
    .map((raw, i) => {
      let item = raw;
      let label = '';
      const hash = item.indexOf('#');
      if (hash > 0) { label = item.slice(hash + 1).trim(); item = item.slice(0, hash).trim(); }
      let host = item;
      let port = 443;
      // 支持 [IPv6]:端口 与 域名:端口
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
// 同步写 fd：崩溃时日志不会被缓冲吞掉
const log = (...a) => { try { fs.writeSync(1, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };
const warn = (...a) => { try { fs.writeSync(2, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };
const redactSecrets = (value) => {
  let text = String(value);
  for (const secret of [UUID, ARGO_TOKEN]) {
    if (secret) text = text.replaceAll(secret, '[redacted]');
  }
  return text;
};

// 临时隧道启动后解析出来的域名
let tunnelDomain = ARGO_DOMAIN;
// cloudflared 日志尾部缓冲，用于跨 chunk 匹配临时隧道域名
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
      // 服务端开启多路复用：客户端（Xray/sing-box）开 mux 时才能真正协商成功。
      // 不开的话，客户端发出的 mux 帧会被当成普通数据，表现为速度忽快忽慢。
      // 未开 mux 的客户端不受影响，照常可用。
      multiplex: MULTIPLEX ? { enabled: true, padding: false } : { enabled: false },
      transport: {
        type: 'ws',
        path: WS_PATH,
        max_early_data: EARLY_DATA,
        early_data_header_name: EARLY_HEADER,
      },
    }],
    // 不要加 domain_strategy：1.12 弃用、1.14 已移除，写了会导致 check 失败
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

/**
 * 入口域名：必须是隧道域名。
 * 隧道还没就绪时不能退回请求 Host —— 那是平台域名，Node 已不转发 WebSocket，
 * 客户端拿到这种节点只会静默失败，所以宁可直接 503。
 */
function entryHost(reqHost) {
  if (PUBLIC_HOST) return PUBLIC_HOST;
  if (tunnelDomain) return tunnelDomain;
  return DISABLE_TUNNEL ? stripPort(reqHost) : '';
}

function buildNodes(reqHost) {
  const host = entryHost(reqHost);
  if (!host) return [];

  // 优选节点排在前面：国内以它为主，客户端列表里一眼能选到
  const nodes = CF_HOSTS.map((cf) => ({
    name: cf.name,
    server: cf.host,
    port: cf.port,
    sni: host,
    hostHeader: host,
    wsPath: WS_PATH,
    uuid: UUID,
  }));

  // 兜底：直连隧道域名的节点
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

// 极简 YAML 输出：Clash 配置结构固定，不需要通用 YAML 库（省掉整个 npm 依赖）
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
    // WS 只能走 HTTP/1.1，显式声明可省一次 ALPN 协商回退
    alpn: ['http/1.1'],
    'skip-cert-verify': false,
    'client-fingerprint': 'chrome',
    'ws-opts': {
      // 早数据由下面两个字段表达，path 保持纯路径即可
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
    // URI 里的 IPv6 必须带方括号，Clash/sing-box 的 server 字段则要裸地址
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
    // sing-box 1.13+ 要求：出站 server 是域名时必须有 default_domain_resolver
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
  if (['v2rayn', 'v2ray'].includes(forced)) return 'v2rayn';
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/clash|mihomo|stash|verge/.test(ua)) return 'clash';
  if (/sing-?box|sagernet|sfa|sfi|sfm|sft/.test(ua)) return 'singbox';
  return 'v2rayn';
}

function subscriptionPath() {
  return `${SUB_PATH}/${UUID}`;
}

function isSubscriptionPath(pathname) {
  const actual = Buffer.from(pathname, 'utf8');
  const expected = Buffer.from(subscriptionPath(), 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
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

/** 指数退避：3s → 6s → 12s → … 上限 60s，避免崩溃时每 3 秒狂拉起吃满 CPU */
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
    warn(redactSecrets(String((r.stderr || '') + (r.stdout || '')).trim()) || '(无输出)');
    process.exit(1);
  }
  log('sing-box 配置校验通过');

  const startedAt = Date.now();
  singboxProc = spawn(SINGBOX_BIN, ['run', '-c', cfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // 256MB 小内存：限制 Go 运行时堆，避免和 Node 抢内存被 OOM Killer 杀掉
    // 上限总和压在 220MiB 以内，容器只有 256MB
    env: { ...process.env, GOMEMLIMIT: '96MiB', GOGC: '50' },
  });
  singboxProc.stdout.on('data', (d) => process.stdout.write(`[sing-box] ${redactSecrets(d)}`));
  singboxProc.stderr.on('data', (d) => process.stderr.write(`[sing-box] ${redactSecrets(d)}`));
  singboxProc.on('error', (e) => warn(`无法启动 sing-box：${e.message}`));
  singboxProc.on('exit', (code, signal) => {
    singboxProc = null;
    if (shuttingDown) return;
    // 稳定运行超过 60 秒才算一次正常退出，重新计数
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
  // 数据面直连 sing-box：不再经过 Node
  const target = `http://127.0.0.1:${SINGBOX_PORT}`;
  // 容器网络常对 UDP 限速、IPv6 残缺，这两个参数可按需覆盖
  const extra = [];
  if (['auto', 'http2', 'quic'].includes(TUNNEL_PROTOCOL)) extra.push('--protocol', TUNNEL_PROTOCOL);
  if (['4', '6', 'auto'].includes(TUNNEL_IP_VERSION)) extra.push('--edge-ip-version', TUNNEL_IP_VERSION);

  const args = ARGO_TOKEN
    ? ['tunnel', '--no-autoupdate', ...extra, 'run', '--token', ARGO_TOKEN]
    : ['tunnel', '--no-autoupdate', ...extra, '--url', target];

  const startedAt = Date.now();
  cloudflaredProc = spawn(CLOUDFLARED_BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    // cloudflared 空载就占 25-35MB，压到 40MiB 会让它在 0.1 vCPU 上频繁 GC
    env: { ...process.env, GOMEMLIMIT: '64MiB', GOGC: '50' },
  });
  cloudflaredProc.stdout.on('data', (d) => process.stdout.write(`[cloudflared] ${redactSecrets(d)}`));
  cloudflaredProc.stderr.on('data', (d) => {
    const text = redactSecrets(d);
    process.stderr.write(`[cloudflared] ${text}`);
    if (!ARGO_TOKEN && !tunnelDomain) {
      // URL 可能被拆到两个 chunk 里，保留尾部再匹配，避免永久匹配不到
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
    // 临时隧道换了进程就会换域名，先清空，避免订阅继续发旧域名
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

const ROOT_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SandboxNode</title>
<style>body{font:16px/1.65 system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#202124}code{background:#f2f3f5;padding:2px 5px;border-radius:4px}</style>
</head>
<body>
<h1>SandboxNode</h1>
<p>服务已启动。订阅地址格式：<code>${SUB_PATH}/&lt;UUID&gt;</code>（默认即 <code>/&lt;UUID&gt;</code>）。默认返回所有节点的明文 VLESS URI，每行一个节点；使用 <code>?target=clash</code> 或 <code>?target=singbox</code> 可请求对应配置。</p>
<p>若使用固定隧道，cloudflare中的端口应该填写3001，即127.0.0.1:3001</p>
</body>
</html>`;

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(res, 400, 'bad request'); }
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (p === '/healthz') {
    // 公网可访问：只回状态码，不带任何服务特征（内核挂了必须 503，否则平台不会自愈）
    const kernelDown = !DISABLE_SINGBOX && !singboxProc;
    return send(res, kernelDown ? 503 : 200,
      JSON.stringify({ status: kernelDown ? 'error' : 'ok' }),
      { 'Content-Type': 'application/json; charset=utf-8' });
  }

  if (p === '/') {
    return send(res, 200, ROOT_PAGE, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
    });
  }

  if (isSubscriptionPath(p)) {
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
    const body = buildV2ray(nodes);
    return send(res, 200, body, { 'Content-Type': 'text/plain; charset=utf-8' });
  }

  return send(res, 404, 'not found');
});

// 数据面应该直连 3001；若有 WebSocket 打到 3000，多半是 CF 的 hostname 还指着 3000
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
// 订阅服务不该因为单个请求出错就整容器重启（会连带内核一起挂）
process.on('uncaughtException', (e) => { warn('未捕获异常（继续运行）：', e && e.stack ? e.stack : e); });
process.on('unhandledRejection', (e) => { warn('未处理的 Promise 拒绝：', e && e.stack ? e.stack : e); });

function main() {
  if (process.argv.includes('--print-config')) {
    process.stdout.write(JSON.stringify(buildSingboxConfig(), null, 2));
    return;
  }

  log(`参数：ws=${WS_PATH} subscription=${SUB_PATH}/[UUID]`);
  log(`入口：${ARGO_TOKEN ? `固定隧道 ${ARGO_DOMAIN || '(缺 ARGO_DOMAIN)'}` : '临时隧道'}`);
  // 只记录令牌是否配置，不输出其内容。
  log(`隧道参数：ARGO_TOKEN=${ARGO_TOKEN ? '已配置' : '未配置'}`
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
    log(`SandboxNode ${VERSION} 已启动：http://0.0.0.0:${PORT}（仅订阅）`);
  });
}

main();
