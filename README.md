# Voxel

网页上的 Minecraft 风格沙盒游戏：单页加载、完整音效、支持本地房间联机（房主设备提供世界，服务器只做信令）。

> **26.4.1version1-hotfix1**：修复 OPPO 浏览器在加载到 80% / 98% 时切到后台或点浏览器工具栏、回来白屏 / 停在加载页的问题（帧循环唤醒 + 加载器同步写入整页）。

> **26.4.1version1-hotfix2**：多人游戏「服务器」标签开放——服务器列表、直接连接、添加服务器（名称 / 地址 / 账号类型 / 资源包策略），并标注 Java 原生服与 VoxelMC 网页服。Java 原生服需填写 Java 网关（ws:// / wss://）；浏览器不能直连 TCP，Hypixel 等正版验证服只接受官方正版账号。

> **26.4.1version1-hotfix3**：修复白杨木门物品 id 错配（两个木板竖着错误合成门、门放置即碎），并为全部音效生成独立 sha1 清单、加载阶段按 hash 缓存；下次更新同 hash 音效不再重复下载。

> **26.4.1version1-hotfix4**：修复房客音效听者位置未更新导致大部分音效静音的问题；补齐 65 个官方音乐/唱片 ogg，全部 4629 个音效引用都有文件与 sha1。

> **26.4.1version1-hotfix5**：修复 26.3 白杨木木板无法合成木工具、武器与盾牌的问题（补齐 `#wooden_tool_materials` 标签）。

- 在线试玩：<https://tubo0617.github.io/VoxelMC/>（首次加载约 13 MB，音效按需从镜像下载）
- B站 Toy 上传包：见仓库 Release 的 `payload_pkg.zip`

这个版本去掉了上游的 B站 账号体系：**没有登录、没有关注/三连解锁**，皮肤、披风、模组、联机都直接用；
股东名单、签到、直播、云存档这些依赖账号服务的界面一并去掉。外观和资源都存在本机。

## 怎么玩

**在线直接玩**：打开上面的网址即可，手机建议横屏。

**本地运行**（改了源码想看效果、或不想走线上）：

```bash
# 一键：取整页外壳 → 重建 payload.bin → 打包 → 起本地服务 → 开浏览器
python3 start.py          # Windows 也可以直接双击 start.bat
```

只想重新构建、自己起服务：

```bash
python3 tools/rebuild_from_release.py   # 重建 payload.bin（约 15 秒）
python3 pack_for_toy.py                 # 打包成 payload_pkg/
cd payload_pkg && python3 -m http.server 8000
```

> 说明：官方 `build_payload.py` 需要上游已删除的 `payload.original.bin`（原始外壳）才能跑，
> 干净 clone 里没有它。`tools/rebuild_from_release.py` 改为把 Release 里构建好的整页当作外壳，
> 只替换 `src/` 对应的 104 个源码段，产出等价。
>
> **音效不再内联**：原包把 4299 个音效以 base64 塞进整页（约 46 MB）。构建器只保留音效事件表，
> 运行时每个音效首次播放才按需下载（`window.SOUND_BASES`）。官方 `resources.download.minecraft.net`
> 不返回 `Access-Control-Allow-Origin`，`fetch` 会被浏览器拦掉，所以默认走 jsDelivr 上的同字节镜像：
> 整页因此从 46.7 MB 降到 13.9 MB，构建也快了。想强制回到内联包体（离线可用）：加 `--sounds inline`。
>
> **下载过的东西会留在本机**：加载器把 `payload.bin` 存进 Cache Storage（按内容哈希分版本，刷新直接读本地，
> 换新版本才重新下载）；音效也走同一个机制（`voxel-sounds`，用到六成配额就停止缓存）。
>
> **股东名单已删除**：`src/js/shareholders.js` 整个移除，构建器会把它那一段从外壳里丢掉
> （`tools/rebuild_from_release.py` 的 `DROPPED`），页面里不再有这段脚本和入口按钮。

## 加载画面

`index.html` 是加载器，画面按 Java 版 1.17+ 的样子做的：纯色深底、居中的细进度条、白色像素字，
左下角版本文案，阶段是真实的（正在下载资源 / 正在解压资源 / 正在构建地形 / 正在进入世界）。

## 名字

标题画面左上角「名字：…」可以改，选项里也有一项。填一次之后，**单人游戏（聊天里的名字）和联机都用它**，
不用每次进房间再输；联机大厅因此不再有名字输入框。中文名字也可以用（1–16 个字）。

## 皮肤

皮肤和装饰界面（标题页 → 皮肤和装饰）里可以直接选一张**本地 png 皮肤图**（64×64，或旧的 64×32，
会自动补齐第二层和手臂），存在本机的 localStorage 里，刷新、重开都还在，不需要登录。
外观（皮肤、披风、帽子、宠物、前缀）也都存在本机。

**上传到 B站 Toy 平台**：把 `pack_for_toy.py` 产出的 `payload_pkg.zip` 直接上传发布即可。
包内是 `index.html`（加载器）、`payload.bin`（整页）和几个占位 JS，不含图片文件。

**房间联机**：世界在房主的设备上跑，信令只是让两边交换 SDP / ICE，之后点对点直连。
房主进入世界 → Esc → 开房间 → 把 8 位房间码发出去；朋友 → 多人游戏 → 输房间码 → 「跨网络加入」。
信令走 ntfy.sh 公共主题（零注册、零部署，线上页面也能用），数据仍然走 WebRTC，不经过任何服务器。
**两个手机各用流量也能连**，不用同一 WiFi、不用电脑开机。（「同一 WiFi 加入」与「中继设置」
已按用户要求删除：房间一律走跨网络信令，需要本地信令时仍可用 `start.bat` 起服务。）

> **打洞**：手机流量基本都在运营商级 NAT（对称 NAT）后面，能不能直连要看两边网络的脾气。
> 页面用 Cloudflare / Google 的 STUN 拿公网映射（实测国内可用，还能拿到 IPv6），
> 双方都有映射时打洞成功率不错。

```js
window.NET_CONFIG = {
  rooms: '',              // 留空：没有 B站 房间服务，也就是没有登录门槛
  p2p:   '',              // 留空：用页面自己的地址（start.py 自带信令）
  share: ''
};
```

联机用的是 WebRTC 直连（房主设备负责世界与区块，朋友之间点对点同步），信令服务器只需要很轻的转发：

```bash
# 在任意一台能公网访问的机器上
npm i ws
node server.js          # 默认监听 127.0.0.1:8780
```

`server.js` 提供：

- `ws(s)://<域名>/p2p` — 房主与客人的信令通道
- `GET https://<域名>/api/p2p/has?code=XXXX` — 邀请码是否存在
- `GET https://<域名>/api/health` — 运行状态

生产部署建议用 systemd 托管、前面挂 Nginx/Caddy 做 HTTPS（页面是 HTTPS 时联机地址也必须是 `wss://`）。
跨网络联机若打洞失败，需要在 `server.js` 顶部的 `iceServers` 里配置自己的 TURN 服务。

## 构建说明

| 命令 | 产物 | 用途 |
| --- | --- | --- |
| `python3 tools/rebuild_from_release.py` | `payload.bin` | 用 Release 整页当外壳重建整页，`src/` 改动后跑这个 |
| `python3 build_payload.py` | `payload.bin`、`toy_pkg/`、`toy_pkg.zip` | 上游原始构建入口，需要 `payload.original.bin` 外壳 |
| `python3 pack_for_toy.py` | `payload_pkg.zip`、`payload.src.js` | 上传 B站 Toy、部署 GitHub Pages |
| `python3 tools/publish_dist.py` | `dist` 分支 | 把包体推到 jsDelivr 能读的分支（CI 自动做） |
| `python3 pages/prepare.py` | `pages-dist/` | 组装 Pages 站点（自动先构建） |

构建流程：

1. `tools/rebuild_from_release.py` 以 Release 的整页为外壳，把 `src/js/*.js`、`src/misc/*.js`
   按页面里的分段标记塞回去，统一品牌名为 Voxel，再生成 `payload.bin`；
2. 同时把音效内联块换成「事件表 + 镜像地址」，运行时按需下载（见上文），整页约 48 MB、`payload.bin` 约 13 MB；
3. `pack_for_toy.py` 把 `index.html` 加载器与 `payload.bin` 打成一个 zip，并生成 `payload.src.js`
   （包体在 CDN 上的带哈希地址 + 同源兜底）；
4. `tools/publish_dist.py` 把 `payload.bin` 以 `payload.<哈希>.bin` 推到 `dist` 分支；
5. `pages/prepare.py` 把同一份 zip 解到 `pages-dist/`，供 GitHub Actions 发布。

**为什么加载器要读 `dist` 分支**：GitHub Pages 在国内实测只有 30–60 KB/s，而且单连接常被限速；
jsDelivr 上的同一个文件快的时候能到 3–7 MB/s（慢的时候也会掉到几十 KB/s），多一个源总比少一个好。
加载器按 `payload.src.js` 里的地址依次尝试，全部失败才退回同源 `payload.bin`。
文件按内容哈希命名、地址里带提交 SHA（分支名会被 jsDelivr 缓存成旧提交，新文件一律 404），
所以 CDN 和浏览器都能长期缓存，构建出新包地址自动变化，不会读到旧包。

另外加载器会先探 1 字节拿总长度，服务端支持 `Range` 就 **8 段并行下载**
（实测 github.io 单连接 46 KB/s、8 段并行合计 309 KB/s，约 6.7 倍），不支持才退回单流。

GitHub Actions（`.github/workflows/pages.yml`）在每次推送到 `main` 时自动构建、推 `dist`、发布 Pages。

## 目录

```
src/js/            游戏主体脚本（97 个）：世界、渲染、方块物品数据、UI、联机、账号、AI 同伴等
src/misc/          内联模组与辅助脚本（7 个）
soundpack/sfx/     音效文件（m4a）
soundpack/sounds.json  音效事件表
index.html         加载器：取 payload.bin → 解压 → 写入整页
build_payload.py   主构建脚本
pack_for_toy.py    打上传包
set_p2p.py         设置联机服务器地址
pages/prepare.py   Pages 站点组装
server.js          联机信令服务器（Node，依赖 ws）
payload.original.bin  构建用的页面外壳模板
```

## 环境要求

- Python 3.9+（构建脚本只用标准库）
- Node.js 18+（仅联机服务器需要，`npm i ws`）
- 现代浏览器：需要 WebGL2 与 `DecompressionStream`（Chrome/Edge 80+、Firefox 113+、Safari 16.4+）

## 说明

- 游戏内的登录、关注、三连走 B站 Toy 官方 SDK；未在 Toy 容器里打开时会走本地模拟，用于测试。
- 旧版存档与模组包兼容：模组包扩展名为 `.voxel`，存储键为 `voxel-usermods`，旧键里的模组会自动并入。
- 音效、贴图等美术资源版权归各自权利方所有，本项目仅作学习与交流使用。
