#!/usr/bin/env python3
"""把 soundpack/ 变成网页能按需加载的音效：

  <out>/js/sound_events.js   window.SOUND_EVENTS + window.SOUNDS（files: null，按需 fetch）
  <out>/sounds/sfx/*.m4a     每个音效文件（audio.js 从 sounds/sfx/<name>.m4a 取）

和 build_payload.py 的 make_sound_pack 的区别：那边把所有文件 base64 内联进整页（72 MB），
这边只发事件表（约 300 KB），文件按需下载 —— Pages / Toy 都以文件形式发布 sounds/sfx。

用法：python3 tools/build_sound_events.py [输出目录，默认 payload_pkg]
"""
import json
import hashlib
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK = os.path.join(ROOT, "soundpack")
NAME = "sound_events.js"
MANIFEST = "sound_manifest.js"


def file_hash(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def collect():
    sj_path = os.path.join(PACK, "sounds.json")
    sfx = os.path.join(PACK, "sfx")
    if not (os.path.isfile(sj_path) and os.path.isdir(sfx)):
        return None, None, None
    sj = json.load(open(sj_path, encoding="utf-8"))
    # 音效是 m4a；背景音乐是官方 original 的 ogg（tools/fetch_music.py），两种都算"有文件"
    have = {}
    for root, _, fs in os.walk(sfx):
        for f in fs:
            if f.endswith(".m4a") or f.endswith(".ogg"):
                nm = os.path.relpath(os.path.join(root, f), sfx)[:-4].replace(os.sep, "/")
                have.setdefault(nm, os.path.splitext(f)[1])
    events, used = {}, set()
    for ev, d in sj.items():
        lst = []
        for s in d.get("sounds") or []:
            nm = s["name"] if isinstance(s, dict) else s
            if nm not in have:
                continue
            item = {"name": nm, "weight": (s.get("weight") if isinstance(s, dict) else None) or 1}
            for k in ("volume", "pitch"):
                if isinstance(s, dict) and s.get(k) is not None:
                    item[k] = s[k]
            lst.append(item)
            used.add(nm)
        if lst:
            events[ev] = lst
    return events, used, sfx


def write_js(events, out_dir):
    js_dir = os.path.join(out_dir, "js")
    os.makedirs(js_dir, exist_ok=True)
    body = (
        "/* 音效事件表（%d 个事件，tools/build_sound_events.py 从 soundpack 生成）\n"
        "   文件按需从 sounds/sfx/<name>.m4a 取；取不到时 audio.js 退回程序合成音 */\n"
        "window.SOUND_EVENTS = %s;\n"
        "window.SOUNDS = { events: window.SOUND_EVENTS, files: null };\n"
    ) % (len(events), json.dumps(events, ensure_ascii=False, separators=(",", ":")))
    path = os.path.join(js_dir, NAME)
    open(path, "w", encoding="utf-8").write(body)
    return path, len(body.encode())


def copy_files(used, sfx, out_dir):
    dst = os.path.join(out_dir, "sounds", "sfx")
    if os.path.isdir(dst):
        shutil.rmtree(dst)
    n = 0
    for name in used:
        for ext in (".m4a", ".ogg"):
            src = os.path.join(sfx, name + ext)
            if not os.path.isfile(src):
                continue
            d = os.path.join(dst, os.path.dirname(name))
            os.makedirs(d, exist_ok=True)
            shutil.copyfile(src, os.path.join(dst, name + ext))
            n += 1
    return n


def write_manifest(events, used, sfx, out_dir):
    """给每个音效文件算内容 sha1，写进 manifest。

    加载器据此在下载阶段一次性把所有音效按 hash 存进 Cache Storage；
    下次更新只下 hash 变了的音效（同名但内容没变就直接用本地缓存）。
    """
    js_dir = os.path.join(out_dir, "js")
    os.makedirs(js_dir, exist_ok=True)
    files = {}
    total = 0
    for name in sorted(used):
        entry = None
        for ext in (".m4a", ".ogg"):
            src = os.path.join(sfx, name + ext)
            if os.path.isfile(src):
                entry = {"hash": file_hash(src), "ext": ext, "size": os.path.getsize(src)}
                total += entry["size"]
                break
        if entry:
            files[name] = entry
    body = (
        "/* 音效清单：每个音效按内容 sha1 缓存（构建生成，tools/build_sound_events.py）\n"
        "   加载阶段全量下载，key 带 hash；下次更新只下 hash 变化的音效 */\n"
        "window.SOUND_MANIFEST = %s;\n"
    ) % json.dumps(files, separators=(",", ":"), sort_keys=True)
    path = os.path.join(js_dir, MANIFEST)
    open(path, "w", encoding="utf-8").write(body)
    return path, len(files), total


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "payload_pkg")
    events, used, sfx = collect()
    if not events:
        sys.exit("soundpack 不完整（需要 sounds.json 与 sfx/*.m4a）")
    path, size = write_js(events, out)
    n = copy_files(used, sfx, out)
    mpath, mcount, mtotal = write_manifest(events, used, sfx, out)
    total = sum(os.path.getsize(os.path.join(out, "sounds", "sfx", u + ".m4a")) for u in used
                if os.path.isfile(os.path.join(out, "sounds", "sfx", u + ".m4a")))
    print("音效：%d 个事件 / %d 个文件（%.1f MB），事件表 %.0f KB → %s" % (
        len(events), n, total / 1048576, size / 1024, os.path.relpath(path, ROOT)))
    print("音效清单：%d 个音效带独立 sha1（%.1f MB）→ %s" % (
        mcount, mtotal / 1048576, os.path.relpath(mpath, ROOT)))


if __name__ == "__main__":
    main()
