#!/usr/bin/env python3
"""B 站指定 UP 主动态 -> QQ 官方机器人群消息（最小可跑版）

用法：
    python bili_qq_forward.py --get-group-openid   # 第一次：拿群 openid
    python bili_qq_forward.py --test               # 发一条测试消息
    python bili_qq_forward.py                      # 正式轮询
"""
from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import requests

try:
    import websocket  # websocket-client
except ImportError:
    websocket = None

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken"
API_BASE = "https://api.sgroup.qq.com"
INTENTS_GROUP_AND_C2C = 1 << 25
CONFIG_PATH = Path(__file__).with_name("config.json")
EXAMPLE_PATH = Path(__file__).with_name("config.example.json")


def load_config() -> dict:
    # GitHub Actions 等场景：全部用环境变量注入，不依赖仓库里的 config.json
    env_keys = {
        "QQ_APP_ID", "QQ_APP_SECRET", "QQ_GROUP_OPENID", "BILI_UID", "RSSHUB_BASE"
    }
    if not CONFIG_PATH.exists():
        if env_keys & set(os.environ):
            cfg = {}
        else:
            shutil.copyfile(EXAMPLE_PATH, CONFIG_PATH)
            raise SystemExit(
                f"已生成 {CONFIG_PATH.name}，请填写 app_id / app_secret / bili_uid 后重新运行。"
            )
    else:
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    # 环境变量优先，避免把密钥写进文件
    env_map = {
        "QQ_APP_ID": "app_id",
        "QQ_APP_SECRET": "app_secret",
        "QQ_GROUP_OPENID": "group_openid",
        "BILI_UID": "bili_uid",
        "RSSHUB_BASE": "rsshub_base",
    }
    for env_key, cfg_key in env_map.items():
        if env_key in os.environ:
            cfg[cfg_key] = os.environ[env_key]
    return cfg


class QQBot:
    def __init__(self, app_id: str, secret: str):
        self.app_id = app_id
        self.secret = secret
        self._token = ""
        self._token_expire_at = 0.0

    def get_token(self) -> str:
        if self._token and time.time() < self._token_expire_at:
            return self._token
        resp = requests.post(
            TOKEN_URL,
            json={"appId": self.app_id, "clientSecret": self.secret},
            timeout=15,
        )
        data = resp.json()
        token = data.get("access_token")
        if not token:
            raise RuntimeError(f"获取 access_token 失败: {resp.status_code} {data}")
        expires_in = int(data.get("expires_in", 7200))
        self._token = token
        self._token_expire_at = time.time() + max(expires_in - 60, 60)
        return token

    def api(self, method: str, path: str, body: dict | None = None) -> dict:
        token = self.get_token()
        headers = {
            "Authorization": f"QQBot {token}",
            "X-Union-Appid": self.app_id,
            "Content-Type": "application/json",
        }
        resp = requests.request(
            method, API_BASE + path, headers=headers, json=body, timeout=15
        )
        raw = resp.text
        try:
            data = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            data = {}
        if not resp.ok:
            raise RuntimeError(f"API 错误 [{method} {path}] {resp.status_code}: {raw}")
        if data.get("code") not in (None, 0):
            raise RuntimeError(f"API 业务错误 [{method} {path}]: {raw}")
        return data

    def gateway_url(self) -> str:
        return self.api("GET", "/gateway")["url"]

    def send_group_text(self, group_openid: str, text: str) -> dict:
        return self.api(
            "POST",
            f"/v2/groups/{group_openid}/messages",
            {"msg_type": 0, "content": text},
        )


def get_group_openid(cfg: dict, timeout: int = 180) -> None:
    """连网关监听事件，打印 group_openid。群主把机器人拉进群或 @ 它一次即可。"""
    if websocket is None:
        raise RuntimeError("请先安装依赖: pip install websocket-client")

    bot = QQBot(cfg["app_id"], cfg["app_secret"])
    url = bot.gateway_url()
    print(f"[i] 连接网关: {url}")
    print(f"[i] 监听 {timeout} 秒，请在群里 @ 机器人一次或重新添加机器人进群 ...")

    ws = websocket.create_connection(url, timeout=10)
    hello = json.loads(ws.recv())
    if hello.get("op") == 10:
        interval = hello["d"]["heartbeat_interval"] / 1000
    else:
        interval = 45.0
    ws.send(
        json.dumps(
            {
                "op": 2,
                "d": {
                    "token": f"QQBot {bot.get_token()}",
                    "intents": INTENTS_GROUP_AND_C2C,
                    "shard": [0, 1],
                    "properties": {
                        "$os": "windows",
                        "$browser": "bili_qq_forward",
                        "$device": "bili_qq_forward",
                    },
                },
            }
        )
    )

    seen: set[str] = set()
    last_seq = None
    start = time.time()
    last_heartbeat = time.time()
    try:
        while time.time() - start < timeout:
            if time.time() - last_heartbeat >= interval:
                ws.send(json.dumps({"op": 1, "d": last_seq}))
                last_heartbeat = time.time()
            ws.settimeout(1.0)
            try:
                raw = ws.recv()
            except websocket.WebSocketTimeoutException:
                continue
            except Exception as exc:
                print(f"[!] 连接中断: {exc}")
                break
            payload = json.loads(raw)
            if payload.get("s") is not None:
                last_seq = payload["s"]
            op = payload.get("op")
            if op == 0 and payload.get("t") in (
                "GROUP_ADD_ROBOT",
                "GROUP_AT_MESSAGE_CREATE",
            ):
                d = payload.get("d") or {}
                gid = d.get("group_openid")
                if gid and gid not in seen:
                    seen.add(gid)
                    print(f"\n[OK] 群 group_openid = {gid}")
                    print("     把它填入 config.json 的 group_openid 字段\n")
    finally:
        ws.close()
    if not seen:
        print("[!] 没有收到群事件。确认：机器人已进群、回调方式选 WebSocket、")
        print("    群设置里已开启「机器人可获取群内全部消息」并在群里 @ 了它。")


def strip_html(text: str) -> str:
    text = html.unescape(text or "")
    text = re.sub(r"<br\s*/?>|</p>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def parse_feed(xml_bytes: bytes) -> list[dict]:
    """兼容 RSSHub 返回的 Atom / RSS2.0，按时间从旧到新返回。"""
    root = ET.fromstring(xml_bytes)
    entries: list[dict] = []

    atom_ns = {"a": "http://www.w3.org/2005/Atom"}
    for node in root.findall("a:entry", atom_ns):
        entry_id = (node.findtext("a:id", "", atom_ns) or "").strip()
        title = (node.findtext("a:title", "", atom_ns) or "").strip()
        link_node = node.find("a:link", atom_ns)
        link = (link_node.get("href") if link_node is not None else "") or ""
        summary = node.findtext("a:summary", "", atom_ns) or ""
        content = node.findtext("a:content", "", atom_ns) or ""
        entries.append(
            {
                "id": entry_id or link,
                "title": html.unescape(title),
                "link": link,
                "summary": strip_html(summary or content),
            }
        )

    if not entries:
        for node in root.findall("./channel/item"):
            link = (node.findtext("link") or "").strip()
            entry_id = (node.findtext("guid") or link).strip()
            entries.append(
                {
                    "id": entry_id,
                    "title": html.unescape((node.findtext("title") or "").strip()),
                    "link": link,
                    "summary": strip_html(
                        node.findtext("description") or node.findtext("content:encoded") or ""
                    ),
                }
            )

    entries.reverse()  # feed 通常最新在前，反转后先发旧的
    return entries


def load_state(path: Path) -> dict:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pass
    return {"seen_ids": [], "initialized": False}


def save_state(path: Path, state: dict) -> None:
    path.write_text(
        json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def format_message(entry: dict, send_url: bool) -> str:
    parts = [f"【B站动态】{entry['title']}"]
    if entry["summary"]:
        parts.append(entry["summary"][:200])
    if send_url and entry["link"]:
        parts.append(f"链接：{entry['link']}")
    return "\n".join(parts)


def fetch_entries(cfg: dict) -> list[dict]:
    """抓取指定 UP 主的全部动态（旧->新）。"""
    uid = str(cfg["bili_uid"]).strip()
    if not uid.isdigit():
        raise RuntimeError("bili_uid 必须是纯数字（space.bilibili.com/数字）")
    base = cfg.get("rsshub_base", "https://rsshub.app").rstrip("/")
    rss_url = f"{base}/bilibili/user/dynamic/{uid}"
    resp = requests.get(
        rss_url, timeout=20, headers={"User-Agent": "Mozilla/5.0 bili-qq-forward"}
    )
    resp.raise_for_status()
    return parse_feed(resp.content)


def fetch_latest(cfg: dict) -> dict | None:
    """抓取指定 UP 主的最新一条动态。"""
    entries = fetch_entries(cfg)
    return entries[-1] if entries else None


def send_entry(bot: QQBot, group_openid: str, entry: dict, send_url: bool) -> None:
    """发送一条动态，URL 被拒时自动降级为不带链接重发。"""
    text = format_message(entry, send_url)
    try:
        bot.send_group_text(group_openid, text)
    except Exception as exc:
        if "40054010" in str(exc) and send_url:
            bot.send_group_text(group_openid, format_message(entry, False))
        else:
            raise


def load_groups(path: Path) -> set[str]:
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return set(data.get("groups", []))
        except (json.JSONDecodeError, OSError):
            pass
    return set()


def save_groups(path: Path, groups: set[str]) -> None:
    path.write_text(
        json.dumps({"groups": sorted(groups)}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def serve(cfg: dict) -> None:
    """常驻模式（两功能并存）：
    1) 任意群 @ 机器人 -> 在该群回复此账号的最新动态；
    2) 定时把新动态推送到机器人所在的所有群（群列表从事件自动收集）。
    """
    if websocket is None:
        raise RuntimeError("请先安装依赖: pip install websocket-client")
    uid = str(cfg["bili_uid"]).strip()
    if not uid.isdigit():
        raise RuntimeError("bili_uid 必须是纯数字（space.bilibili.com/数字）")

    send_url = cfg.get("send_url", True)
    poll_interval = int(cfg.get("poll_interval", 300))
    bot = QQBot(cfg["app_id"], cfg["app_secret"])

    groups_path = CONFIG_PATH.parent / "groups.json"
    state_path = Path(cfg.get("state_file", "state.json"))
    if not state_path.is_absolute():
        state_path = CONFIG_PATH.parent / state_path
    groups = load_groups(groups_path)
    # 把配置里已有的群作为初始群，避免重新 @ 才能收到定时推送
    if cfg.get("group_openid"):
        groups.add(str(cfg["group_openid"]).strip())
        save_groups(groups_path, groups)
    state = load_state(state_path)

    # 首次：只记录历史动态，不推送（防刷屏）
    if not state.get("initialized"):
        try:
            entries = fetch_entries(cfg)
            state["seen_ids"] = [e["id"] for e in entries][:200]
            state["initialized"] = True
            save_state(state_path, state)
            print(f"[i] 首次启动：记录 {len(entries)} 条历史动态，不推送")
        except Exception as exc:
            print(f"[!] 初始化拉取失败: {exc}")

    print(f"[i] 常驻模式已启动：@ 回复最新动态 + 每 {poll_interval}s 推送新动态")
    print(f"[i] 已记录群数: {len(groups)}；按 Ctrl+C 退出\n")

    def push_new() -> None:
        """拉取新动态并推送到所有已知群。"""
        if not groups:
            return
        try:
            entries = fetch_entries(cfg)
        except Exception as exc:
            print(f"[!] 定时拉取失败: {exc}")
            return
        seen = set(state["seen_ids"])
        fresh = [e for e in entries if e["id"] and e["id"] not in seen]
        for entry in fresh:
            for gid in list(groups):
                try:
                    send_entry(bot, gid, entry, send_url)
                    print(f"[+] 推送 {entry['title'][:30]} -> 群 {gid[:8]}...")
                except Exception as exc:
                    print(f"[!] 推送到群 {gid[:8]}... 失败: {exc}")
            state["seen_ids"] = [entry["id"]] + state["seen_ids"]
            state["seen_ids"] = state["seen_ids"][:200]
            save_state(state_path, state)

    while True:
        ws = None
        try:
            url = bot.gateway_url()
            ws = websocket.create_connection(url, timeout=10)
            hello = json.loads(ws.recv())
            interval = (
                hello["d"]["heartbeat_interval"] / 1000
                if hello.get("op") == 10
                else 45.0
            )
            ws.send(
                json.dumps(
                    {
                        "op": 2,
                        "d": {
                            "token": f"QQBot {bot.get_token()}",
                            "intents": INTENTS_GROUP_AND_C2C,
                            "shard": [0, 1],
                            "properties": {
                                "$os": "windows",
                                "$browser": "bili_qq_forward",
                                "$device": "bili_qq_forward",
                            },
                        },
                    }
                )
            )
            last_seq = None
            last_heartbeat = time.time()
            last_push = time.time()
            print("[i] 已连接网关，等待群内 @ ...")
            while True:
                now = time.time()
                if now - last_heartbeat >= interval:
                    ws.send(json.dumps({"op": 1, "d": last_seq}))
                    last_heartbeat = now
                if now - last_push >= poll_interval:
                    push_new()
                    last_push = time.time()

                ws.settimeout(1.0)
                try:
                    raw = ws.recv()
                except websocket.WebSocketTimeoutException:
                    continue
                payload = json.loads(raw)
                if payload.get("s") is not None:
                    last_seq = payload["s"]
                op = payload.get("op")
                if op == 0 and payload.get("t") in (
                    "GROUP_AT_MESSAGE_CREATE", "GROUP_ADD_ROBOT"
                ):
                    d = payload.get("d") or {}
                    gid = d.get("group_openid")
                    if not gid:
                        continue
                    if gid not in groups:  # 记录新群，供定时推送使用
                        groups.add(gid)
                        save_groups(groups_path, groups)
                        print(f"[i] 记录新群 {gid[:8]}...（共 {len(groups)} 个）")
                    if payload.get("t") != "GROUP_AT_MESSAGE_CREATE":
                        continue
                    print(f"[i] 收到 @（群 {gid[:8]}...），正在抓取最新动态")
                    try:
                        entry = fetch_latest(cfg)
                        if entry is None:
                            bot.send_group_text(gid, "暂时没抓到动态，请稍后再试")
                        else:
                            send_entry(bot, gid, entry, send_url)
                        print(f"[+] 已回复群 {gid[:8]}...")
                    except Exception as exc:
                        print(f"[!] 回复失败: {exc}")
                        try:
                            bot.send_group_text(gid, "抓取动态失败，请稍后再试")
                        except Exception:
                            pass
                elif op == 7:  # 服务端要求重连
                    print("[i] 服务端要求重连")
                    break
        except KeyboardInterrupt:
            print("\n[i] 已退出")
            return
        except Exception as exc:
            print(f"[!] 连接异常: {exc}；5 秒后重连")
        finally:
            if ws is not None:
                try:
                    ws.close()
                except Exception:
                    pass
        time.sleep(5)


def run(cfg: dict, once: bool = False) -> None:
    uid = str(cfg["bili_uid"]).strip()
    if not uid.isdigit():
        raise RuntimeError("bili_uid 必须是纯数字（ space.bilibili.com/数字 ）")
    rss_url = f"{cfg.get('rsshub_base', 'https://rsshub.app').rstrip('/')}/bilibili/user/dynamic/{uid}"
    state_path = Path(cfg.get("state_file", "state.json"))
    if not state_path.is_absolute():
        state_path = CONFIG_PATH.parent / state_path
    state = load_state(state_path)
    bot = QQBot(cfg["app_id"], cfg["app_secret"])
    interval = int(cfg.get("poll_interval", 60))
    send_url = cfg.get("send_url", True)

    print(f"[i] RSS: {rss_url}")
    print(f"[i] 轮询间隔: {interval}s，状态文件: {state_path}")

    if not state.get("initialized"):
        entries = parse_feed(requests.get(rss_url, timeout=20).content)
        state["seen_ids"] = [e["id"] for e in entries][:200]
        state["initialized"] = True
        save_state(state_path, state)
        print(f"[i] 首次运行：记录 {len(entries)} 条历史动态，不推送（防刷屏）")

    while True:
        try:
            entries = parse_feed(requests.get(rss_url, timeout=20).content)
            seen = set(state["seen_ids"])
            fresh = [e for e in entries if e["id"] and e["id"] not in seen]
            for entry in fresh:
                text = format_message(entry, send_url)
                try:
                    bot.send_group_text(cfg["group_openid"], text)
                    print(f"[+] 已推送: {entry['title'][:40]}")
                except Exception as exc:
                    print(f"[!] 推送失败（{entry['title'][:20]}）: {exc}")
                    if "40054010" in str(exc):
                        print("    提示：平台拒绝纯文本 URL，可把 config.json 的 send_url 改为 false")
                    if "40034105" in str(exc):
                        print("    提示：群设置里需要开启「机器人主动在群聊内发言」")
                    break  # 发送失败则本轮不推进游标，下轮重试
                state["seen_ids"] = [entry["id"]] + state["seen_ids"]
                state["seen_ids"] = state["seen_ids"][:200]
                save_state(state_path, state)
                time.sleep(2)  # 避免短时连发触发风控
        except Exception as exc:
            print(f"[!] 本轮失败: {exc}")
            print("    若是 RSS 拉取失败：公共 rsshub.app 常不稳定，建议自建 RSSHub")
            print("    并把 rsshub_base 改成自己的地址")
        if once:
            break
        time.sleep(interval)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--get-group-openid", action="store_true", help="监听事件获取群 openid")
    parser.add_argument("--test", action="store_true", help="发一条测试消息")
    parser.add_argument("--once", action="store_true", help="只跑一轮就退出（供 GitHub Actions 定时调用）")
    parser.add_argument("--serve", action="store_true", help="常驻模式：任意群 @ 机器人回复该账号最新动态")
    parser.add_argument("--timeout", type=int, default=180, help="监听群事件的秒数")
    args = parser.parse_args()

    cfg = load_config()
    if not cfg.get("app_id") or not cfg.get("app_secret"):
        raise SystemExit("请先在 config.json 填写 app_id / app_secret（或设置环境变量）")

    if args.get_group_openid:
        get_group_openid(cfg, args.timeout)
        return
    if args.test:
        if not cfg.get("group_openid"):
            raise SystemExit("请先运行 --get-group-openid 获取 group_openid")
        bot = QQBot(cfg["app_id"], cfg["app_secret"])
        print(bot.send_group_text(cfg["group_openid"], "B站动态转发机器人测试消息"))
        return
    if args.serve:
        if not cfg.get("bili_uid"):
            raise SystemExit("请先配置 bili_uid")
        serve(cfg)
        return
    if not cfg.get("group_openid") or not cfg.get("bili_uid"):
        raise SystemExit("请先配置 group_openid 和 bili_uid")
    run(cfg, once=args.once)


if __name__ == "__main__":
    main()
