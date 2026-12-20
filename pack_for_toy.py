#!/usr/bin/env python3
"""把当前 payload.bin + index.html 打成 B站 Toy 可上传的多文件包。

Toy 平台要求解压后每个文件都 ≤ 1 MB：payload.bin 是 gzip 过的整页（约 13 MB）——
平台限制针对的是「解压后的 index.html」，payload.bin 只是一个资源文件，不会被当作页面解压，
所以这个方式可以用（最初就是这样部署的）。

包里包含：
  index.html     加载器（带进度接管）
  payload.bin    整页（gzip）
  js/skins_data.js  内置预设皮肤（来自 src/js/skins_data.js）
  js/*.js        其余可选资源的空占位（方块状态表、音效事件表）

用法：python3 pack_for_toy.py [--check]
"""
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile

BASE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(BASE, "payload_pkg")
ZIP = os.path.join(BASE, "payload_pkg.zip")

# 包体在 CDN（jsDelivr 直读 GitHub 仓库）上的位置。GitHub Pages 在国内实测只有几十 KB/s，
# 同一个文件放到 jsDelivr 能到几 MB/s，所以加载器优先走 CDN，失败再退回同源 payload.bin。
# dist 分支由 .github/workflows/pages.yml 每次构建后强制推送（只放一个带哈希的 payload）。
DIST_REPO = os.environ.get("VOXEL_DIST_REPO", "TuBo0617/VoxelMC")
DIST_BRANCH = os.environ.get("VOXEL_DIST_BRANCH", "dist")
# 注意顺序：fastly 节点在国内明显更快，cdn 节点做兜底
DIST_HOSTS = ["https://fastly.jsdelivr.net", "https://cdn.jsdelivr.net"]

# 只保留 JS 占位：平台审核会把 .webp 当图片检查（0 字节的 emoji.webp 被判“图片超过大小限制”），
# 所以不再提供 js/emoji.webp，游戏取不到它时自己改用系统 emoji。
PLACEHOLDERS = {
    "js/vstates_data.js": "/* Toy: no vanilla block states */\nwindow.VSTATES = window.VSTATES || {};\n",
    "js/sound_events.js": "/* Toy: no sound events */\n",
}

# 内置预设皮肤：src/js/skins_data.js 是唯一数据源，原样拷进包的 js/skins_data.js
# （页面加载器会按需 <script src="js/skins_data.js">，所以它必须和 index.html 同目录）
# 源文件缺失时退回空占位：游戏里只剩默认史蒂夫和「用本地皮肤图片」，不会报错
SKINS_SRC = os.path.join(BASE, "src", "js", "skins_data.js")
SKINS_STUB = "/* 没有预设皮肤：Skins 拿不到就把列表当空（skins.js onload/onerror 都按 [] 处理） */\n"


def payload_source(raw):
    """生成 payload.src.js：CDN 上的带哈希地址 + 同源兜底。

    文件按内容哈希命名，所以 CDN 和浏览器都可以长期缓存，构建出新包时地址自然变化。
    引用必须用提交 SHA（.dist-sha，由 tools/publish_dist.py 写入）：jsDelivr 会把分支名
    缓存成旧提交，用 @dist 访问新文件会 404。没有 SHA 时退回分支名（本地调试够用）。
    """
    ver = hashlib.sha256(raw).hexdigest()[:8]
    name = "payload.%s.bin" % ver
    ref = DIST_BRANCH
    sha_file = os.path.join(BASE, ".dist-sha")
    if os.path.isfile(sha_file):
        sha = open(sha_file, encoding="utf-8").read().strip()
        if len(sha) >= 7:
            ref = sha
    urls = ["%s/gh/%s@%s/%s" % (h, DIST_REPO, ref, name) for h in DIST_HOSTS]
    urls.append("payload.bin")
    lines = ",\n".join("    " + json.dumps(u) for u in urls)
    body = (
        "/* 构建生成：包体地址，按快慢排序，第一个失败自动换下一个 */\n"
        "window.PAYLOAD_SRC = {\n"
        "  ver: %s,\n"
        "  file: %s,\n"
        "  urls: [\n%s\n  ]\n};\n" % (json.dumps(ver), json.dumps(name), lines)
    )
    return body, ver


def check_loader(html):
    scripts = re.findall(r"<script>([\s\S]*?)</script>", html)
    problems = []
    for i, code in enumerate(scripts):
        tmp = os.path.join(BASE, ".loader_check.js")
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(code)
        r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
        os.unlink(tmp)
        if r.returncode != 0:
            problems.append(f"第 {i + 1} 段脚本语法错误: {r.stderr.strip().splitlines()[:2]}")
    return problems


def main():
    idx = open(os.path.join(BASE, "index.html"), encoding="utf-8").read()
    raw = open(os.path.join(BASE, "payload.bin"), "rb").read()
    if raw[:2] != b"\x1f\x8b":
        sys.exit("payload.bin 不是 gzip")
    page = gzip.decompress(raw).decode("utf-8")
    problems = check_loader(idx)
    if problems:
        sys.exit("\n".join(problems))
    print(f"index.html {len(idx.encode())/1024:.1f} KB，payload.bin {len(raw)/1048576:.2f} MB，解压后整页 {len(page)/1048576:.1f} MB")
    if "<title>Voxel</title>" not in page:
        sys.exit("payload 里的页面标题不对")
    if "voxel-build" not in page:
        print("提示: payload 里没有构建号（旧包），仍然打包")

    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    os.makedirs(os.path.join(OUT, "js"))
    with open(os.path.join(OUT, "index.html"), "w", encoding="utf-8") as f:
        f.write(idx)
    shutil.copyfile(os.path.join(BASE, "payload.bin"), os.path.join(OUT, "payload.bin"))
    src_js, ver = payload_source(raw)
    with open(os.path.join(OUT, "payload.src.js"), "w", encoding="utf-8") as f:
        f.write(src_js)
    print(f"包体地址: payload.{ver}.bin（{' + '.join(h for h in DIST_HOSTS)}），兜底 payload.bin")
    # 预设皮肤：真实文件优先，缺失时才用空占位
    if os.path.isfile(SKINS_SRC):
        skins = open(SKINS_SRC, encoding="utf-8").read()
        n_skins = len(re.findall(r"^\s*\{ id: '", skins, re.M))
        print(f"预设皮肤: {n_skins} 个（{os.path.getsize(SKINS_SRC)/1024:.1f} KB）")
    else:
        skins = SKINS_STUB
        print("预设皮肤: 没有 src/js/skins_data.js，写成空占位")
    with open(os.path.join(OUT, "js", "skins_data.js"), "w", encoding="utf-8") as f:
        f.write(skins)
    for name, data in PLACEHOLDERS.items():
        with open(os.path.join(OUT, name), "w", encoding="utf-8") as f:
            f.write(data)

    # 音效清单：即使 Toy 包不复制音效文件，也要给加载器一份 manifest，
    # 让它知道每个音效的 hash；线上 Pages 包则带着真实 sfx 文件。
    # 只写 js/sound_manifest.js，不复制 sounds/sfx/*，避免 Toy 包超出限制。
    try:
        sys.path.insert(0, os.path.join(BASE, "tools"))
        from build_sound_events import collect, write_manifest  # type: ignore
        events, used, sfx = collect()
        if os.path.isdir(sfx):
            _, mcount, mtotal = write_manifest(events, used, sfx, OUT)
            print(f"音效清单: {mcount} 个音效带 sha1 ({mtotal/1048576:.1f} MB)")
    except Exception as e:
        print("音效清单生成失败（不影响打包）：", e)

    files = []
    for root, _, fs in os.walk(OUT):
        for f in sorted(fs):
            files.append(os.path.relpath(os.path.join(root, f), OUT))
    files.sort(key=lambda p: (p != "index.html", p != "payload.bin", p))

    tmp = ZIP + ".tmp"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for rel in files:
            z.write(os.path.join(OUT, rel), rel)
    os.replace(tmp, ZIP)
    print(f"Toy 上传包: {os.path.basename(ZIP)} {os.path.getsize(ZIP)/1048576:.2f} MB，{len(files)} 个文件：")
    for rel in files:
        print(f"  {os.path.getsize(os.path.join(OUT, rel))/1024:9.1f} KB  {rel}")


if __name__ == "__main__":
    main()
