#!/usr/bin/env python3
"""抓取指定 B 站 UID 的最新动态，写入 dynamics.json（供 GitHub Actions 调用）。
使用官方接口 + WBI 签名，避免依赖 RSSHub。
"""
import json
import os
import re
import sys
import time
from functools import reduce
from hashlib import md5
from pathlib import Path
from urllib.parse import quote

import requests

MIXIN_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52,
]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36"


def get_mixin_key(orig: str) -> str:
    return reduce(lambda s, i: s + orig[i], MIXIN_TAB, "")[:32]


def enc_wbi(params: dict, img_key: str, sub_key: str) -> str:
    mixin = get_mixin_key(img_key + sub_key)
    params = dict(params)
    params["wts"] = round(time.time())
    params = dict(sorted(params.items()))
    params = {k: "".join(ch for ch in str(v) if ch not in "!'()*") for k, v in params.items()}
    query = "&".join(f"{quote(k)}={quote(str(v))}" for k, v in params.items())
    w_rid = md5((query + mixin).encode()).hexdigest()
    return query + "&w_rid=" + w_rid


def get_session_cookie(session: requests.Session, uid: str) -> str:
    session.get("https://www.bilibili.com/", headers={"User-Agent": UA}, timeout=15)
    session.get(f"https://space.bilibili.com/{uid}", headers={"User-Agent": UA}, timeout=15)
    cookies = session.cookies.get_dict()
    return "; ".join(f"{k}={v}" for k, v in cookies.items() if k.startswith(("buvid", "b_nut", "_uuid", "fingerprint")))


def get_wbi_keys(session: requests.Session) -> tuple[str, str]:
    resp = session.get(
        "https://api.bilibili.com/x/web-interface/nav",
        headers={"User-Agent": UA, "Referer": "https://www.bilibili.com/"},
        timeout=15,
    )
    d = resp.json()
    wbi = (d.get("data") or {}).get("wbi_img") or {}
    img = (wbi.get("img_url") or "").rsplit("/", 1)[-1].split(".")[0]
    sub = (wbi.get("sub_url") or "").rsplit("/", 1)[-1].split(".")[0]
    if not img or not sub:
        raise RuntimeError("无法获取 WBI keys: " + json.dumps(d, ensure_ascii=False)[:200])
    return img, sub


def parse_dynamics(data: dict) -> list[dict]:
    items = (data.get("data") or {}).get("items") or []
    out = []
    for it in items:
        iid = it.get("id_str") or ""
        mod = it.get("modules") or {}
        author = mod.get("module_author") or {}
        dyn = mod.get("module_dynamic") or {}
        text = (dyn.get("desc") or {}).get("text", "").strip()
        major = dyn.get("major") or {}
        title = text.split("\n")[0][:80] if text else ""
        summary = text
        if major.get("opus"):
            opus = major["opus"]
            opus_text = ((opus.get("summary") or {}).get("text") or "").strip()
            if opus.get("title"):
                title = opus["title"][:80]
            elif opus_text:
                title = opus_text.split("\n")[0][:80]
            if opus_text:
                summary = opus_text
        elif major.get("article"):
            art = major["article"]
            title = art.get("title", title)[:80]
            summary = (art.get("title", "") + "\n" + art.get("summary", "")).strip()
        elif major.get("archive"):
            summary = "投稿视频：" + major["archive"].get("title", "")
        out.append({
            "id": iid,
            "title": title,
            "link": f"https://www.bilibili.com/opus/{iid}" if iid else "",
            "summary": summary[:500],
            "pub_time": author.get("pub_time", ""),
        })
    return out


def main():
    uid = os.environ.get("BILI_UID", "").strip()
    if not uid.isdigit():
        raise SystemExit("BILI_UID 必须是纯数字")
    session = requests.Session()
    session.headers.update({"User-Agent": UA})
    get_session_cookie(session, uid)
    img, sub = get_wbi_keys(session)
    d = {}
    entries = []
    # B 站风控时好时坏，重试几次
    for attempt in range(5):
        params = enc_wbi(
            {"host_mid": uid, "timezone_offset": -480, "features": "itemOpusStyle", "offset": ""},
            img, sub,
        )
        url = f"https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?{params}"
        resp = session.get(url, headers={"Referer": f"https://space.bilibili.com/{uid}"}, timeout=20)
        try:
            d = resp.json()
        except Exception:
            d = {}
        if d.get("code") == 0:
            entries = parse_dynamics(d)
            if entries:
                break
        time.sleep(1.5)
    if not entries:
        raise SystemExit(f"未抓到动态（code={d.get('code')} msg={d.get('message')}）")
    result = {"uid": uid, "updated_at": int(time.time()), "entries": entries}
    out = Path("dynamics.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"抓取成功：{len(entries)} 条动态，最晚 ID={entries[-1]['id']}")


if __name__ == "__main__":
    main()
