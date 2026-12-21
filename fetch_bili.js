// 抓取 B 站指定 UID 的最新动态，写入 dynamics.json（Playwright 浏览器版）
const { chromium } = require('playwright');
const fs = require('fs');
const UID = process.env.BILI_UID || '2137338328';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
function log(m){console.log(m);}
async function main(){
  if(!/^\d+$/.test(UID)) throw new Error('BILI_UID 必须是纯数字');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ userAgent: UA });
    log('[1/3] 打开空间页 ...');
    await page.goto('https://space.bilibili.com/'+UID+'/dynamic', { waitUntil:'domcontentloaded', timeout:30000 });
    await page.waitForTimeout(3000);
    log('[2/3] 抓取动态接口 ...');
    let entries = [];
    for(let attempt=0; attempt<3; attempt++){
      const raw = await page.evaluate(async (uid)=>{
        const url = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid='+uid+'&timezone_offset=-480&features=itemOpusStyle';
        const resp = await fetch(url, { credentials:'include' });
        return await resp.text();
      }, UID);
      let d;
      try{ d = JSON.parse(raw); }catch(e){ d = {}; }
      if(d.code===0 && d.data && d.data.items && d.data.items.length){ entries = parseItems(d.data.items); log('   第 '+(attempt+1)+' 次成功，抓到 '+entries.length+' 条'); break; }
      log('   第 '+(attempt+1)+' 次 code='+d.code+' msg='+(d.message||d.msg||''));
      await page.waitForTimeout(2000);
    }
    if(!entries.length) throw new Error('浏览器抓取也失败（可能 IP 被风控）');
    entries = entries.slice(-20);
    const result = { uid: UID, updated_at: Math.floor(Date.now()/1000), entries };
    fs.writeFileSync('dynamics.json', JSON.stringify(result, null, 2), 'utf-8');
    log('[3/3] 写入成功：'+entries.length+' 条');
  } finally { await browser.close(); }
}
function parseItems(items){
  const out = [];
  for(const it of items){
    const iid = it.id_str || '';
    const mod = it.modules || {};
    const author = mod.module_author || {};
    const dyn = mod.module_dynamic || {};
    const text = ((dyn.desc||{}).text||'').trim();
    const major = dyn.major || {};
    let title = text.split('\n')[0].slice(0,80);
    let summary = text;
    if(major.opus){
      const opus = major.opus;
      const opusText = ((opus.summary||{}).text||'').trim();
      if(opus.title) title = opus.title.slice(0,80);
      else if(opusText) title = opusText.split('\n')[0].slice(0,80);
      if(opusText) summary = opusText;
    } else if(major.article){
      const art = major.article;
      title = (art.title||title).slice(0,80);
      summary = (art.title||'')+'\n'+(art.summary||'');
    } else if(major.archive){
      summary = '投稿视频：'+(major.archive.title||'');
    }
    out.push({ id:iid, title, link: iid ? 'https://www.bilibili.com/opus/'+iid : '', summary: summary.slice(0,500), pub_time: author.pub_time||'' });
  }
  return out.reverse();
}
main().catch((e)=>{ console.error('抓取失败：'+e.message); process.exit(1); });
