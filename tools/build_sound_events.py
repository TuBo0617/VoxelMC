#!/usr/bin/env python3
"""把 soundpack/ 变成网页能按需加载的音效：

  <out>/js/sound_events.js    window.SOUND_EVENTS + window.SOUNDS（files: null，按需 fetch）
  <out>/sounds/sfx/<name>.<ext>  每个音效文件（.m4a 或 .ogg）

和 build_payload.py 的 make_sound_pack 的区别：那边把所有文件 base64 内联进整页（72 MB），
这边只发事件表（约 300 KB），文件按需下载 —— Pages / Toy 都以文件形式发布 sounds/sfx。

扩展名：本地音效历史上是 ffmpeg 转出来的 .m4a；没有 ffmpeg 时从官方 26.4 资源索引
取下来的原始音乐 / 唱片是 .ogg（Chrome / Edge / Firefox 都能解）。两种都算"有文件"，
audio.js 按 events 里的 name 首次播放时再 fetch sounds/sfx/<name><ext>，
所以两种扩展名都算“有文件”。修改时不要假设只有 .m4a。

用法：
  python3 tools/build_sound_events.py [输出目录，默认 payload_pkg]
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK = os.path.join(ROOT, "soundpack")
NAME = "sound_events.js"
EXTS = (".m4a", ".ogg")  # 按优先级：两种都支持


def file_hash(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def find_file(sfx, name):
    """返回 (绝对路径, 扩展名)；找不到返回 (None, None)。"""
    for ext in EXTS:
        p = os.path.join(sfx, name + ext)
        if os.path.isfile(p):
            return p, ext
    return None, None


def collect():
    sj_path = os.path.join(PACK, "sounds.json")
    sfx = os.path.join(PACK, "sfx")
    if not (os.path.isfile(sj_path) and os.path.isdir(sfx)):
        return None, None, None
    sj = json.load(open(sj_path, encoding="utf-8"))
    # .m4a（旧转码）和 .ogg（官方原始）都算"有文件"
    have = {}
    for root, _, fs in os.walk(sfx):
        for f in fs:
            if f.endswith(EXTS):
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
        "   文件按需从 sounds/sfx/<name>.m4a 或 .ogg 取；取不到时 audio.js 退回程序合成音 */\n"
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
        for ext in EXTS:
            src = os.path.join(sfx, name + ext)
            if not os.path.isfile(src):
                continue
            d = os.path.join(dst, os.path.dirname(name))
            os.makedirs(d, exist_ok=True)
            shutil.copyfile(src, os.path.join(dst, name + ext))
            n += 1
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out", nargs="?", default=os.path.join(ROOT, "payload_pkg"))
    a = ap.parse_args()

    events, used, sfx = collect()
    if not events:
        sys.exit("soundpack 不完整（需要 sounds.json 与 sfx/*.m4a 或 *.ogg）")

    out = a.out

    path, size = write_js(events, out)
    n = copy_files(used, sfx, out)
    total = 0
    for root, _, fs in os.walk(os.path.join(out, "sounds", "sfx")):
        for f in fs:
            total += os.path.getsize(os.path.join(root, f))
    print("音效：%d 个事件 / %d 个文件（%.1f MB），事件表 %.0f KB → %s" % (
        len(events), n, total / 1048576, size / 1024, os.path.relpath(path, ROOT)))

if __name__ == "__main__":
    main()
