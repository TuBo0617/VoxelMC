#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""补齐 soundpack/sounds.json 里所有缺失的音效引用。

流程：
  1. 扫描 soundpack/sounds.json 的全部 sounds[].name，对照 soundpack/sfx 下已有的
     .m4a / .ogg 文件，找出「引用了但没有物理文件」的名字。
  2. 到官方 26.4 资源索引（assets36.json）里查 minecraft/sounds/<name>.ogg。
  3. 查到的从 https://resources.download.minecraft.net/<hash[:2]>/<hash> 下载，
     按内容 sha1 校验后写成 soundpack/sfx/<name>.ogg。
     本机没有 ffmpeg 时就保留 .ogg —— Chrome / Edge / Firefox 都能直接解，
     audio.js 的 ext 兜底会处理；绝不假装已经转成了 m4a。
  4. 用 --prune 把 sounds.json 里指向「既没有物理文件、索引里也找不到」的引用删掉，
     并逐条报告（这类引用几乎都是 type:event 的跨事件引用，不是真的缺文件）。

索引来源（按优先级）：
  <repo>/.cache/26.4.json + assets36.json
  <repo>/../OpusMC/.cache/26.4.json + assets36.json
  联网从 Mojang 取 26.4 的 version meta，再取其中的 assetIndex

用法：
  python3 tools/fetch_all_sounds.py             # 只下载，不改 sounds.json
  python3 tools/fetch_all_sounds.py --prune     # 下载并清理 sounds.json
  python3 tools/fetch_all_sounds.py --dry-run   # 只列出会做什么
  python3 tools/fetch_all_sounds.py --force     # 连已存在的也重新下载校验
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK = os.path.join(ROOT, "soundpack")
SFX = os.path.join(PACK, "sfx")
SJ = os.path.join(PACK, "sounds.json")
BASE = "https://resources.download.minecraft.net/%s/%s"
META_URL = "https://piston-meta.mojang.com/v1/packages/f28593f100192e4ff35c66734d29aad86fc7afd8/26.4.json"
UA = {"User-Agent": "Voxel-SoundPack/1.0"}
EXTS = (".m4a", ".ogg")


def log(*a):
    print(*a, flush=True)


def get(url, timeout=90, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last = e
            if i + 1 < retries:
                time.sleep(1.5 * (i + 1))
    raise last


def sha1(data):
    h = hashlib.sha1()
    h.update(data)
    return h.hexdigest()


def file_sha1(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------- index / refs
def find_index():
    """返回 (meta_path, index_path)，找不到就联网取到 .cache。"""
    candidates = [
        (os.path.join(ROOT, ".cache"), False),
        (os.path.join(os.path.dirname(ROOT), "OpusMC", ".cache"), False),
    ]
    for d, _ in candidates:
        m = os.path.join(d, "26.4.json")
        a = os.path.join(d, "assets36.json")
        if os.path.isfile(m) and os.path.isfile(a):
            return m, a
    d = os.path.join(ROOT, ".cache")
    os.makedirs(d, exist_ok=True)
    m = os.path.join(d, "26.4.json")
    a = os.path.join(d, "assets36.json")
    log("取 26.4 版本清单…")
    with open(m, "wb") as f:
        f.write(get(META_URL))
    meta = json.load(open(m, encoding="utf-8"))
    ai = meta["assetIndex"]
    log("取资源索引 %s（%.1f MB）…" % (ai["id"], ai.get("size", 0) / 1048576))
    with open(a, "wb") as f:
        f.write(get(ai["url"]))
    return m, a


def load_objects():
    _, a = find_index()
    return json.load(open(a, encoding="utf-8"))["objects"]


def sound_names(v):
    """一个事件里的所有音效名（兼容字符串和 dict 两种写法）。"""
    out = []
    for s in v.get("sounds") or []:
        n = s if isinstance(s, str) else s.get("name")
        if n:
            out.append(n)
    return out


def physical_names():
    have = {}
    for root, _, fs in os.walk(SFX):
        for f in fs:
            if f.endswith(EXTS):
                nm = os.path.relpath(os.path.join(root, f), SFX)[:-4].replace(os.sep, "/")
                have.setdefault(nm, []).append(os.path.splitext(f)[1])
    return have


def analyze(sj, have, objs):
    refs = {}
    for ev, d in sj.items():
        for n in sound_names(d):
            refs.setdefault(n, []).append(ev)
    missing = sorted(n for n in refs if n not in have)
    found = [n for n in missing if "minecraft/sounds/%s.ogg" % n in objs]
    notfound = [n for n in missing if n not in set(found)]
    return refs, missing, found, notfound


# ------------------------------------------------------------------- download
def fetch_one(name, obj, force=False):
    """下载一个 ogg，返回 (name, ok, msg, size)。"""
    dst = os.path.join(SFX, name + ".ogg")
    want = obj["hash"]
    if not force and os.path.isfile(dst) and file_sha1(dst) == want:
        return name, True, "cached", os.path.getsize(dst)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".part"
    try:
        data = get(BASE % (want[:2], want))
        if sha1(data) != want:
            return name, False, "sha1 mismatch", 0
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, dst)
        return name, True, "downloaded", len(data)
    except Exception as e:  # noqa: BLE001
        if os.path.isfile(tmp):
            os.remove(tmp)
        return name, False, str(e)[:120], 0


# --------------------------------------------------------------------- prune
def prune(sj, refs, notfound_set, dry=False):
    """删掉指向「没有物理文件」的引用；整条事件空了就删掉事件。

    注意：type:event 的跨事件引用也在这里被删掉（它们没有同名物理文件）。
    这些引用本身不是坏数据 —— 被引用事件有自己的文件 —— 但网页加载器
    （build_sound_events.py）把 sounds[].name 一律当文件名，所以留着也放不出声。
    逐条报告，方便人工决定要不要改成展开引用。
    """
    dropped = []
    removed_events = []
    for ev, d in list(sj.items()):
        keep = []
        for s in d.get("sounds") or []:
            n = s if isinstance(s, str) else s.get("name")
            if n and n in notfound_set:
                dropped.append((ev, n, (s.get("type") if isinstance(s, dict) else None)))
                continue
            keep.append(s)
        if keep:
            d["sounds"] = keep
        else:
            removed_events.append(ev)
            del sj[ev]
    if not dry:
        tmp = SJ + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(sj, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, SJ)
    return dropped, removed_events


# ---------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="已存在的也重新下载校验")
    ap.add_argument("--dry-run", action="store_true", help="只列出计划，不下载")
    ap.add_argument("--prune", action="store_true", help="下载后清理 sounds.json 并报告无法获取的引用")
    ap.add_argument("--workers", type=int, default=6, help="并发下载数（默认 6）")
    a = ap.parse_args()

    sj = json.load(open(SJ, encoding="utf-8"))
    have = physical_names()
    objs = load_objects()
    refs, missing, found, notfound = analyze(sj, have, objs)

    log("sounds.json 事件 %d 个，引用音效 %d 个，已有物理文件 %d 个" % (
        len(sj), len(refs), len(have)))
    log("缺失引用 %d 个：索引里有 %d 个，索引里没有 %d 个" % (
        len(missing), len(found), len(notfound)))
    need_size = sum(objs["minecraft/sounds/%s.ogg" % n]["size"] for n in found)
    log("待下载 %.1f MB（%d 个 .ogg）" % (need_size / 1048576, len(found)))

    if notfound:
        log("\n=== 索引里找不到、无法下载的引用（%d 个）===" % len(notfound))
        for n in notfound:
            log("  %-42s <- %s" % (n, ", ".join(refs[n][:4])))

    if a.dry_run:
        log("\n--dry-run：未下载、未改动 sounds.json")
        return

    ok = fail = 0
    downloaded = 0
    total = 0
    if found:
        with concurrent.futures.ThreadPoolExecutor(max_workers=a.workers) as ex:
            futs = {ex.submit(fetch_one, n, objs["minecraft/sounds/%s.ogg" % n], a.force): n
                    for n in found}
            for fut in concurrent.futures.as_completed(futs):
                name, good, msg, size = fut.result()
                if good:
                    ok += 1
                    total += size
                    if msg == "downloaded":
                        downloaded += 1
                        log("  + %-42s %6.1f MB" % (name, size / 1048576))
                else:
                    fail += 1
                    log("  !! %-42s %s" % (name, msg))
    log("\n下载完成：%d 成功（其中本次新下 %d）/ %d 失败，%.1f MB" % (
        ok, downloaded, fail, total / 1048576))

    if a.prune:
        have = physical_names()
        _, _, stillfound, stillnot = analyze(sj, have, objs)
        # 下载失败的也算「拿不到」，一并清掉并报告
        gone = set(stillnot) | set(stillfound)
        dropped, removed_events = prune(sj, refs, gone, dry=False)
        log("sounds.json 清理：删除 %d 条无文件引用，%d 个事件变空被移除" % (
            len(dropped), len(removed_events)))
        for ev, n, t in dropped:
            log("  - %-40s <- %s (type=%s)" % (n, ev, t or "file"))

    log("\n提示：本机没有 ffmpeg，新增文件全部保留为 .ogg；不要声称已转成 m4a。")


if __name__ == "__main__":
    main()
