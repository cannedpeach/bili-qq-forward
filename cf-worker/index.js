// B站动态 -> QQ 官方机器人（Cloudflare Worker 版）
// 功能并存：任意群 @ 机器人 -> 回复该账号最新动态；Cron 定时 -> 推送新动态到所有已知群

import { ed25519 } from '@noble/curves/ed25519.js';
import { md5 } from '@noble/hashes/legacy.js';
import { bytesToHex as md5Hex } from '@noble/hashes/utils.js';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE = 'https://api.sgroup.qq.com';
const RSS_BASE = 'https://rsshub.app';

// 从环境变量读取（Cloudflare Secrets）
let appId, appSecret, biliUid, rssBase, sendUrl;
function loadEnv(env) {
  appId = env.APP_ID;
  appSecret = env.APP_SECRET;
  biliUid = env.BILI_UID;
  rssBase = (env.RSSHUB_BASE || RSS_BASE).replace(/\/$/, '');
  sendUrl = env.SEND_URL !== 'false';
}

// ---------- QQ token ----------
let tokenCache = { token: '', expire: 0 };
async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expire) return tokenCache.token;
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
  });
  const data = await resp.json();
  if (!data.access_token) throw new Error('get token failed: ' + JSON.stringify(data));
  tokenCache.token = data.access_token;
  tokenCache.expire = Date.now() + (Number(data.expires_in || 7200) - 60) * 1000;
  return tokenCache.token;
}

async function sendGroupText(groupOpenid, text) {
  const token = await getToken();
  const resp = await fetch(`${API_BASE}/v2/groups/${groupOpenid}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `QQBot ${token}`,
      'X-Union-Appid': appId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ msg_type: 0, content: text }),
  });
  const raw = await resp.text();
  if (!resp.ok) throw new Error(`send msg HTTP ${resp.status}: ${raw}`);
  let data = {};
  try { data = JSON.parse(raw); } catch (_) {}
  if (data.code && data.code !== 0) throw new Error('send msg code: ' + raw);
  return data;
}

// ---------- Ed25519 验签（用 @noble/curves，Cloudflare 兼容）----------
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function bytesToHex(bytes) {
  return Array.from(new Uint8Array(bytes)).map(b => b.toString(16).padStart(2, '0')).join('');
}
// 按官方文档：secret 反复拼接到 >=32 字节后取前 32 字节作为 seed
function seedFromSecret(secret) {
  let seed = secret;
  while (seed.length < 32) seed = seed + seed;
  return new TextEncoder().encode(seed.slice(0, 32));
}
// 配置回调验证 op:13：对 event_ts + plain_token 签名
function handleValidation(plainToken, eventTs) {
  const priv = seedFromSecret(appSecret);
  const msg = new TextEncoder().encode(eventTs + plainToken);
  const sig = ed25519.sign(msg, priv);
  return { plain_token: plainToken, signature: bytesToHex(sig) };
}
// 事件验签：seed 派生公钥，验证 timestamp + 原始body
function verifyEvent(signatureHex, timestamp, rawBody) {
  if (!signatureHex || !timestamp) return false;
  const priv = seedFromSecret(appSecret);
  const pub = ed25519.getPublicKey(priv);
  const msg = new TextEncoder().encode(timestamp + rawBody);
  const sig = hexToBytes(signatureHex);
  try {
    return ed25519.verify(sig, msg, pub);
  } catch (_) {
    return false;
  }
}

// ---------- RSS 解析（轻量，兼容 Atom/RSS2）----------
function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}
function stripHtml(s) {
  return decodeEntities(s || '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();
}
function parseFeed(xml) {
  const entries = [];
  // Atom <entry>
  const atomEntries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  for (const node of atomEntries) {
    const id = (node.match(/<id>([\s\S]*?)<\/id>/) || [])[1] || '';
    const title = (node.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || '';
    const link = (node.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '';
    const summary = (node.match(/<summary[^>]*>([\s\S]*?)<\/summary>/) || [])[1] || '';
    const content = (node.match(/<content[^>]*>([\s\S]*?)<\/content>/) || [])[1] || '';
    entries.push({ id: id.trim() || link, title: decodeEntities(title.trim()), link, summary: stripHtml(summary || content) });
  }
  // RSS2 <item>
  if (!entries.length) {
    const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    for (const node of items) {
      const link = (node.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
      const guid = (node.match(/<guid[^>]*>([\s\S]*?)<\/guid>/) || [])[1] || link;
      const title = (node.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
      const desc = (node.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '';
      entries.push({ id: guid.trim(), title: decodeEntities(title.trim()), link: link.trim(), summary: stripHtml(desc) });
    }
  }
  return entries.reverse(); // 旧->新
}

// ---------- B站官方接口 + WBI 签名 ----------
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const MIXIN_TAB = [
  46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,
  37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52
];
let wbiCache = { img: '', sub: '', expire: 0 };
let cookieCache = { value: '', expire: 0 };
async function getBiliCookie() {
  if (cookieCache.value && Date.now() < cookieCache.expire) return cookieCache.value;
  const resp = await fetch('https://www.bilibili.com/', { headers: { 'User-Agent': BILI_UA } });
  const setCookies = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
  const parts = setCookies.map(c => c.split(';')[0]).filter(c => /^(buvid|b_nut|_uuid|fingerprint)/.test(c));
  const value = parts.join('; ');
  cookieCache = { value, expire: Date.now() + 12 * 3600 * 1000 };
  return value;
}
function getMixinKey(img, sub) {
  const raw = img + sub;
  return MIXIN_TAB.map(n => raw[n] || '').join('').slice(0, 32);
}
async function getWbiKeys() {
  if (wbiCache.img && Date.now() < wbiCache.expire) return wbiCache;
  const cookie = await getBiliCookie();
  const resp = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'User-Agent': BILI_UA, 'Referer': 'https://www.bilibili.com/', 'Cookie': cookie }
  });
  const d = await resp.json();
  const wbi = (d.data || {}).wbi_img || {};
  const img = (wbi.img_url || '').split('/').pop().split('.')[0];
  const sub = (wbi.sub_url || '').split('/').pop().split('.')[0];
  if (!img || !sub) throw new Error('get wbi keys failed: ' + JSON.stringify(d).slice(0, 200));
  wbiCache = { img, sub, expire: Date.now() + 6 * 3600 * 1000 };
  return wbiCache;
}
function encWbi(params, img, sub) {
  const mixin = getMixinKey(img, sub);
  const wts = Math.round(Date.now() / 1000);
  const p = { ...params, wts };
  const query = Object.keys(p).sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  const w_rid = md5Hex(md5(new TextEncoder().encode(query + mixin)));
  return `${query}&w_rid=${w_rid}`;
}
// 把 B 站动态 JSON 转成 entry 列表（旧->新）
function parseBiliDynamic(data) {
  const items = (data && data.data && data.data.items) || [];
  const out = [];
  for (const it of items) {
    const id = it.id_str || '';
    const mod = it.modules || {};
    const author = mod.module_author || {};
    const dyn = mod.module_dynamic || {};
    const text = ((dyn.desc || {}).text || '').trim();
    const major = dyn.major || {};
    let title = text.split('\n')[0].slice(0, 60) || (author.name ? `${author.name} 的动态` : '新动态');
    if (major.opus && major.opus.title) title = major.opus.title.slice(0, 60);
    let summary = text;
    if (major.opus && major.opus.summary && major.opus.summary.text) {
      summary = major.opus.summary.text.trim();
    } else if (major.article && major.article.title) {
      summary = `${major.article.title}\n${major.article.summary || ''}`.trim();
    } else if (major.archive && major.archive.title) {
      summary = `投稿视频：${major.archive.title}`;
    }
    out.push({
      id,
      title,
      link: id ? `https://www.bilibili.com/opus/${id}` : '',
      summary: summary.slice(0, 300),
    });
  }
  return out.reverse();
}
// 数据源：GitHub Actions 每 5 分钟抓取并写入 dynamics.json，Worker 从 raw 读取
const GITHUB_RAW = 'https://raw.githubusercontent.com/cannedpeach/bili-qq-forward/main/dynamics.json';
async function fetchEntries() {
  const resp = await fetch(GITHUB_RAW, {
    headers: { 'User-Agent': BILI_UA, 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`dynamics.json HTTP ${resp.status}`);
  const d = await resp.json();
  const entries = d.entries || [];
  if (!entries.length) throw new Error('dynamics.json has no entries');
  return entries; // 已是 旧->新 顺序，含 {id, title, link, summary, pub_time}
}
function formatMessage(entry) {
  const parts = [`【B站动态】${entry.title}`];
  if (entry.summary) parts.push(entry.summary.slice(0, 200));
  if (sendUrl && entry.link) parts.push(`链接：${entry.link}`);
  return parts.join('\n');
}
async function replyEntry(groupOpenid, entry) {
  try {
    await sendGroupText(groupOpenid, formatMessage(entry));
  } catch (e) {
    if (String(e).includes('40054010') && sendUrl) {
      await sendGroupText(groupOpenid, formatMessage({ ...entry, link: '' }));
    } else throw e;
  }
}

// ---------- KV ----------
async function getJson(kv, key, fallback) {
  const v = await kv.get(key);
  return v ? JSON.parse(v) : fallback;
}
async function setJson(kv, key, value) {
  await kv.put(key, JSON.stringify(value));
}

// ---------- @ 回复 ----------
async function handleAtMessage(env, groupOpenid) {
  const kv = env.BILI_KV;
  const groups = await getJson(kv, 'groups', []);
  if (!groups.includes(groupOpenid)) {
    groups.push(groupOpenid);
    await setJson(kv, 'groups', groups);
  }
  try {
    const entries = await fetchEntries();
    const latest = entries[entries.length - 1];
    if (!latest) {
      await sendGroupText(groupOpenid, '暂时没抓到动态，请稍后再试');
    } else {
      await replyEntry(groupOpenid, latest);
    }
  } catch (e) {
    await sendGroupText(groupOpenid, '抓取动态失败，请稍后再试').catch(() => {});
  }
}

// ---------- 定时推送 ----------
async function cronPush(env) {
  const kv = env.BILI_KV;
  const groups = await getJson(kv, 'groups', []);
  if (!groups.length) return 'no groups';
  let state = await getJson(kv, 'state', { seen_ids: [], initialized: false });
  if (!state.initialized) {
    const entries = await fetchEntries();
    state.seen_ids = entries.map(e => e.id).slice(0, 200);
    state.initialized = true;
    await setJson(kv, 'state', state);
    return 'initialized ' + entries.length + ' entries';
  }
  const entries = await fetchEntries();
  const seen = new Set(state.seen_ids);
  const fresh = entries.filter(e => e.id && !seen.has(e.id));
  for (const entry of fresh) {
    for (const gid of groups) {
      try { await replyEntry(gid, entry); } catch (e) { /* 单群失败不影响其他 */ }
    }
    state.seen_ids = [entry.id, ...state.seen_ids].slice(0, 200);
    await setJson(kv, 'state', state);
  }
  return `pushed ${fresh.length} entries to ${groups.length} groups`;
}

// ---------- 入口 ----------
export default {
  async fetch(request, env, ctx) {
    loadEnv(env);
    const url = new URL(request.url);
    // 诊断：GET /?diag3=1 测试 GitHub raw 可达性
    if (url.searchParams.get('diag3') === '1') {
      const out = {};
      for (const [name, u] of [
        ['raw', 'https://raw.githubusercontent.com/cannedpeach/bili-qq-forward/main/README.md'],
        ['api', 'https://api.github.com/repos/cannedpeach/bili-qq-forward'],
      ]) {
        try {
          const r = await fetch(u, { headers: { 'User-Agent': BILI_UA }, signal: AbortSignal.timeout(12000) });
          out[name] = { status: r.status, head: (await r.text()).slice(0, 60) };
        } catch (e) { out[name] = { error: String(e).slice(0, 60) }; }
      }
      return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } });
    }
    // 诊断：GET /?diag2=1 批量测试 RSSHub 镜像在云端的可用性
    if (url.searchParams.get('diag2') === '1') {
      const hosts = [
        'rsshub.rssforever.com','rsshub.kit','rsshub.zeusgabe.top','rsshub.ducks.party',
        'rsshub.privacyredirect.com','rsshub.owenli.xyz','rsshub.dd-dd.top','rsshub.seven.fun',
        'hub.slarker.me','rsshub.inews.me','rsshub.ksenp.com','rsshub.app',
        'rsshub.airplanes.li','rsshub.toyo.cafe','rss.shabor.me','rsshub.bestcn.top',
      ];
      const out = {};
      await Promise.all(hosts.map(async h => {
        try {
          const r = await fetch(`https://${h}/bilibili/user/dynamic/${biliUid}`, {
            headers: { 'User-Agent': BILI_UA }, signal: AbortSignal.timeout(12000)
          });
          const t = await r.text();
          out[h] = { status: r.status, feed: t.includes('<feed') || t.includes('<rss'), head: t.slice(0, 40) };
        } catch (e) { out[h] = { error: String(e).slice(0, 60) }; }
      }));
      return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } });
    }
    // 诊断：GET /?diag=1 返回各 B 站接口在云端的状态
    if (url.searchParams.get('diag') === '1') {
      const out = {};
      for (const [name, u] of [
        ['nav', 'https://api.bilibili.com/x/web-interface/nav'],
        ['home', 'https://www.bilibili.com/'],
        ['dynamic', 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=2137338328'],
        ['rss', 'https://rsshub.app/bilibili/user/dynamic/2137338328'],
      ]) {
        try {
          const r = await fetch(u, { headers: { 'User-Agent': BILI_UA, 'Referer': 'https://www.bilibili.com/' } });
          const t = await r.text();
          out[name] = { status: r.status, ct: r.headers.get('content-type'), head: t.slice(0, 80) };
        } catch (e) { out[name] = { error: String(e) }; }
      }
      return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } });
    }
    // 手动触发定时推送（便于测试）：GET /?cron=1
    if (url.searchParams.get('cron') === '1') {
      try { return new Response(await cronPush(env), { status: 200 }); }
      catch (e) { return new Response('cron error: ' + e.message, { status: 500 }); }
    }
    if (request.method !== 'POST') return new Response('QQ Bot webhook', { status: 200 });

    const rawBody = await request.text();
    let payload;
    try { payload = JSON.parse(rawBody); } catch (_) { return new Response('bad json', { status: 400 }); }

    // 回调地址验证 op:13
    if (payload.op === 13) {
      const d = payload.d || {};
      const result = await handleValidation(d.plain_token, d.event_ts);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    }

    // 事件验签
    const sig = request.headers.get('X-Signature-Ed25519');
    const ts = request.headers.get('X-Signature-Timestamp');
    if (!(await verifyEvent(sig, ts, rawBody))) {
      return new Response('invalid signature', { status: 403 });
    }

    const op = payload.op;
    const eventType = payload.t;
    if (op === 0) {
      if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
        const gid = (payload.d || {}).group_openid;
        if (gid) ctx.waitUntil(handleAtMessage(env, gid));
      } else if (eventType === 'GROUP_ADD_ROBOT') {
        const gid = (payload.d || {}).group_openid;
        if (gid) {
          const kv = env.BILI_KV;
          const groups = await getJson(kv, 'groups', []);
          if (!groups.includes(gid)) { groups.push(gid); await setJson(kv, 'groups', groups); }
        }
      }
    }
    // HTTP 回调 ACK
    return new Response(JSON.stringify({ op: 12, d: 0 }), { headers: { 'Content-Type': 'application/json' } });
  },

  async scheduled(event, env, ctx) {
    loadEnv(env);
    ctx.waitUntil(cronPush(env).catch(e => console.error('cron error', e)));
  },
};
