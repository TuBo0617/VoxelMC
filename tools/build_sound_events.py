#!/usr/bin/env python3
"""把 soundpack/ 变成网页能按需加载的音效：

  <out>/js/sound_events.js    window.SOUND_EVENTS + window.SOUNDS（files: null，按需 fetch）
  <out>/js/sound_manifest.js  window.SOUND_MANIFEST = {name:{hash,ext,size}}
  <out>/sounds/sfx/<name>.<ext>  每个音效文件（.m4a 或 .ogg）

和 build_payload.py 的 make_sound_pack 的区别：那边把所有文件 base64 内联进整页（72 MB），
这边只发事件表（约 300 KB），文件按需下载 —— Pages / Toy 都以文件形式发布 sounds/sfx。

扩展名：本地音效历史上是 ffmpeg 转出来的 .m4a；没有 ffmpeg 时从官方 26.4 资源索引
取下来的原始音乐 / 唱片是 .ogg（Chrome / Edge / Firefox 都能解）。两种都算"有文件"，
manifest 用 ext 字段记下实际扩展名，index.html 的 prefetch 按 manifest.ext 下载，
audio.js 也有 ext / 同源兜底。修改时不要假设只有 .m4a。

用法：
  python3 tools/build_sound_events.py [输出目录，默认 payload_pkg]
  python3 tools/build_sound_events.py --verify     # 只校验已生成的 manifest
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
MANIFEST = "sound_manifest.js"
EXTS = (".m4a", ".ogg")  # 按优先级：两种都支持，manifest 记录实际 ext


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


def write_manifest(events, used, sfx, out_dir):
    """给每个音效文件算内容 sha1 / 实际 ext / 字节数，写进 manifest。

    加载器据此在下载阶段一次性把所有音效按 hash 存进 Cache Storage；
    下次更新只下 hash 变了的音效（同名但内容没变就直接用本地缓存）。
    prefetch 用 manifest[name].ext 拼 sounds/sfx/<name><ext>，所以 ext 必须真实。
    """
    js_dir = os.path.join(out_dir, "js")
    os.makedirs(js_dir, exist_ok=True)
    files = {}
    total = 0
    for name in sorted(used):
        src, ext = find_file(sfx, name)
        if src is None:
            continue
        entry = {"hash": file_hash(src), "ext": ext, "size": os.path.getsize(src)}
        total += entry["size"]
        files[name] = entry
    body = (
        "/* 音效清单：每个音效按内容 sha1 缓存（构建生成，tools/build_sound_events.py）\n"
        "   加载阶段全量下载，key 带 hash；下次更新只下 hash 变化的音效 */\n"
        "window.SOUND_MANIFEST = %s;\n"
    ) % json.dumps(files, separators=(",", ":"), sort_keys=True)
    path = os.path.join(js_dir, MANIFEST)
    open(path, "w", encoding="utf-8").write(body)
    return path, files, total


def verify_manifest(used, sfx, out_dir):
    """回读生成的 manifest.js，逐项对照磁盘：0 缺失 / 0 不符才算通过。

    返回 (checked, missing, mismatch, cached_missing, cached_mismatch)
    """
    path = os.path.join(out_dir, "js", MANIFEST)
    if not os.path.isfile(path):
        raise SystemExit("manifest 不存在：%s" % path)
    text = open(path, encoding="utf-8").read()
    m = re.search(r"window\.SOUND_MANIFEST\s*=\s*(\{[\s\S]*?\});", text)
    if not m:
        raise SystemExit("manifest 里找不到 window.SOUND_MANIFEST：%s" % path)
    manifest = json.loads(m.group(1))
    missing, mismatch = [], []
    cached_missing, cached_mismatch = [], []
    for name in sorted(used):
        e = manifest.get(name)
        if not e or not e.get("hash") or e.get("ext") not in EXTS:
            missing.append(name)
            continue
        src, ext = find_file(sfx, name)
        if src is None:
            missing.append(name)
            continue
        if ext != e["ext"] or file_hash(src) != e["hash"] or os.path.getsize(src) != e.get("size"):
            mismatch.append(name)
        # 输出目录里按 manifest.ext 必须能取到同一份文件（prefetch 走的就是这个 URL）
        cached = os.path.join(out_dir, "sounds", "sfx", name + e["ext"])
        if not os.path.isfile(cached):
            cached_missing.append(name)
        elif file_hash(cached) != e["hash"]:
            cached_mismatch.append(name)
    return len(manifest), missing, mismatch, cached_missing, cached_mismatch


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out", nargs="?", default=os.path.join(ROOT, "payload_pkg"))
    ap.add_argument("--verify", action="store_true", help="只校验现有输出目录的 manifest")
    a = ap.parse_args()

    events, used, sfx = collect()
    if not events:
        sys.exit("soundpack 不完整（需要 sounds.json 与 sfx/*.m4a 或 *.ogg）")

    out = a.out
    if a.verify:
        n, missing, mismatch, cm, cmm = verify_manifest(used, sfx, out)
        print("校验 manifest：%d 个音效，源缺失 %d / 不符 %d，输出缺失 %d / 不符 %d" % (
            n, len(missing), len(mismatch), len(cm), len(cmm)))
        for label, lst in (("源缺失", missing), ("源不符", mismatch),
                           ("输出缺失", cm), ("输出不符", cmm)):
            for name in lst[:20]:
                print("  %s: %s" % (label, name))
        if missing or mismatch or cm or cmm:
            sys.exit(1)
        return

    path, size = write_js(events, out)
    n = copy_files(used, sfx, out)
    mpath, files, mtotal = write_manifest(events, used, sfx, out)
    total = sum(os.path.getsize(os.path.join(out, "sounds", "sfx", name + e["ext"]))
                for name, e in files.items()
                if os.path.isfile(os.path.join(out, "sounds", "sfx", name + e["ext"])))
    exts = {}
    for e in files.values():
        exts[e["ext"]] = exts.get(e["ext"], 0) + 1
    print("音效：%d 个事件 / %d 个文件（%.1f MB），事件表 %.0f KB → %s" % (
        len(events), n, total / 1048576, size / 1024, os.path.relpath(path, ROOT)))
    print("音效清单：%d 个音效带独立 sha1（%.1f MB，%s）→ %s" % (
        len(files), mtotal / 1048576,
        ", ".join("%s %d" % (k, v) for k, v in sorted(exts.items())),
        os.path.relpath(mpath, ROOT)))

    n2, missing, mismatch, cm, cmm = verify_manifest(used, sfx, out)
    print("校验：%d 个音效，源缺失 %d / 不符 %d，输出缺失 %d / 不符 %d" % (
        n2, len(missing), len(mismatch), len(cm), len(cmm)))
    if missing or mismatch or cm or cmm:
        sys.exit(1)


if __name__ == "__main__":
    main()
