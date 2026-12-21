// 抓取 B 站指定 UID 的最新动态，写入 dynamics.json（Playwright 浏览器版）
// 策略：
//   1. 真实浏览器先访问 bilibili 首页，拿到完整 cookie（buvid3/4、bili_ticket 等）与指纹；
//   2. 打开空间动态页，**直接拦截页面自己发出的动态接口响应**（不依赖 evaluate，避免页面跳转销毁上下文）；
//   3. 拦截不到时，用页面内 fetch 兜底重试（捕获所有异常）；
//   4. 还不行则用 context.request（共享浏览器 cookie）兜底。
const { chromium } = require('playwright');
const fs = require('fs');

const UID = process.env.BILI_UID || '2137338328';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function log(msg) {
  console.log(msg);
}

async function main() {
  if (!/^\d+$/.test(UID)) throw new Error('BILI_UID 必须是纯数字');

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      userAgent: UA,
      locale: 'zh-CN',
      viewport: { width: 1366, height: 800 },
      timezoneId: 'Asia/Shanghai',
    });
    const page = await context.newPage();

    // 拦截页面自身请求到的动态接口响应
    let capturedItems = null;
    const seenCodes = [];
    page.on('response', async (resp) => {
      try {
        const url = resp.url();
        if (!url.includes('/x/polymer/web-dynamic/v1/feed/space')) return;
        const json = await resp.json().catch(() => null);
        if (!json) return;
        seenCodes.push(json.code);
        if (json.code === 0 && json.data && Array.isArray(json.data.items) && json.data.items.length) {
          if (!capturedItems) capturedItems = json.data.items;
        }
      } catch (e) {
        /* 忽略拦截解析异常 */
      }
    });
    page.on('pageerror', () => {});

    // 1. 首页获取 cookie
    log('[1/4] 访问 bilibili 首页获取 cookie ...');
    await page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
      log('   首页加载异常（忽略）: ' + e.message.split('\n')[0]);
    });
    await page.waitForTimeout(2000);
    const cookies = await context.cookies();
    log('   cookie 数量: ' + cookies.length + '，含 bili_ticket: ' + cookies.some((c) => c.name === 'bili_ticket'));

    // 2. 打开空间动态页（页面会自动请求动态接口，我们从响应里截获）
    log(`[2/4] 打开空间动态页 https://space.bilibili.com/${UID}/dynamic ...`);
    await page.goto(`https://space.bilibili.com/${UID}/dynamic`, {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    }).catch((e) => {
      log('   空间页加载异常（忽略）: ' + e.message.split('\n')[0]);
    });

    for (let i = 0; i < 25 && !capturedItems; i++) {
      await page.waitForTimeout(1000);
    }
    if (capturedItems) {
      log(`   拦截到动态接口响应，共 ${capturedItems.length} 条（接口 code: ${seenCodes.join(',') || 'n/a'}）`);
    } else {
      log('   未拦截到动态响应（接口 code: ' + (seenCodes.join(',') || '无') + '），进入兜底 ...');
    }

    // 3. 兜底：页面内 fetch 重试（每次独立 try/catch，避免上下文销毁导致整个脚本崩溃）
    if (!capturedItems) {
      for (let attempt = 0; attempt < 3 && !capturedItems; attempt++) {
        try {
          await page.waitForLoadState('domcontentloaded').catch(() => {});
          await page.waitForTimeout(1500);
          const raw = await page.evaluate(async (uid) => {
            const url = `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${uid}&timezone_offset=-480&features=itemOpusStyle`;
            const resp = await fetch(url, { credentials: 'include' });
            return await resp.text();
          }, UID);
          let d = {};
          try { d = JSON.parse(raw); } catch (e) { /* ignore */ }
          log(`   兜底 fetch 第 ${attempt + 1} 次: code=${d.code} msg=${d.message || d.msg || ''}`);
          if (d.code === 0 && d.data && d.data.items && d.data.items.length) {
            capturedItems = d.data.items;
            break;
          }
        } catch (e) {
          log(`   兜底 fetch 第 ${attempt + 1} 次异常: ${e.message.split('\n')[0]}`);
        }
        await page.waitForTimeout(2000);
      }
    }

    // 4. 最后兜底：context.request（复用浏览器 cookie）
    if (!capturedItems) {
      for (let attempt = 0; attempt < 2 && !capturedItems; attempt++) {
        try {
          const url = `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${UID}&timezone_offset=-480&features=itemOpusStyle`;
          const resp = await context.request.get(url, {
            headers: { Referer: `https://space.bilibili.com/${UID}/dynamic`, Origin: 'https://space.bilibili.com' },
            timeout: 20000,
          });
          const d = await resp.json().catch(() => ({}));
          log(`   context.request 第 ${attempt + 1} 次: HTTP ${resp.status()} code=${d.code} msg=${d.message || d.msg || ''}`);
          if (d.code === 0 && d.data && d.data.items && d.data.items.length) {
            capturedItems = d.data.items;
            break;
          }
        } catch (e) {
          log(`   context.request 第 ${attempt + 1} 次异常: ${e.message.split('\n')[0]}`);
        }
        await page.waitForTimeout(2000);
      }
    }

    if (!capturedItems) {
      throw new Error('所有抓取方式均失败（可能 IP 被风控或页面改版）');
    }

    let entries = parseItems(capturedItems).slice(-20); // 旧 -> 新，取最近 20 条
    const result = {
      uid: UID,
      updated_at: Math.floor(Date.now() / 1000),
      entries,
    };
    fs.writeFileSync('dynamics.json', JSON.stringify(result, null, 2), 'utf-8');
    log(`[3/4] 写入 dynamics.json 成功：${entries.length} 条，最新 ID=${entries[entries.length - 1].id}，标题=${entries[entries.length - 1].title.slice(0, 30)}`);
    log('[4/4] 完成');
  } finally {
    await browser.close();
  }
}

function parseItems(items) {
  const out = [];
  for (const it of items) {
    const iid = it.id_str || '';
    const mod = it.modules || {};
    const author = mod.module_author || {};
    const dyn = mod.module_dynamic || {};
    const text = ((dyn.desc || {}).text || '').trim();
    const major = dyn.major || {};

    let title = text.split('\n')[0].slice(0, 80);
    let summary = text;

    if (major.opus) {
      const opus = major.opus;
      const opusText = ((opus.summary || {}).text || '').trim();
      if (opus.title) title = opus.title.slice(0, 80);
      else if (opusText) title = opusText.split('\n')[0].slice(0, 80);
      if (opusText) summary = opusText;
    } else if (major.article) {
      const art = major.article;
      title = (art.title || title).slice(0, 80);
      summary = `${art.title || ''}\n${art.summary || ''}`.trim();
    } else if (major.archive) {
      summary = '投稿视频：' + (major.archive.title || '');
    }

    out.push({
      id: iid,
      title,
      link: iid ? `https://www.bilibili.com/opus/${iid}` : '',
      summary: summary.slice(0, 500),
      pub_time: author.pub_time || '',
    });
  }
  return out.reverse(); // 旧 -> 新
}

main().catch((e) => {
  console.error('抓取失败：' + e.message);
  process.exit(1);
});
