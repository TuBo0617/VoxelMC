'use strict';

// ---------------------------------------------------------------------------
// Local rooms (multiplayer/ROOMS_TODO.md 房间政策「本地房间」): the host plays its own single-player world and up to
// 3 friends join it over WebRTC (the room service only does the matchmaking: multiplayer/rooms/p2p.js; the connection
// is direct - STUN hole punching - the user asked for the TURN relay setting to be removed).
// A guest runs the normal game on a world of the same seed - generation is deterministic - and only what is shared
// travels: the chunks the host's world changed (asked for when the guest needs them), every block change both ways,
// chests / furnaces / other block entities (both ways, the newest wins), the host's mobs, dropped items and orbs
// (snapshots, drawn as mirrors), the players (where they are, what they hold, skins and capes), time, weather, chat,
// markers. A guest keeps its own inventory, crafting, health and hunger; what it hits goes to the host's mob, what
// hits it (the host's mobs pick their target among all players) comes back as damage. Its items dropped land in the
// host's world for anyone to pick up. Guests stay in the overworld; the host doesn't leave it while guests are in.
// The host's world is saved as always; a guest's inventory and place are kept in it for the next visit.
// ---------------------------------------------------------------------------
const P2P_MIN_PLAYERS = 2; // 房间人数上限（含房主）可调范围 2~8，默认 4
const P2P_MAX = 8;
const P2P_DEFAULT_MAX = 4;
// 联机信令单独一个地址：NET_CONFIG.p2p（自建服务器），没配就用房间服务的地址
const p2pBase = () => {
  const sp = new URLSearchParams(location.search),
    q = sp.get('p2p');
  // ?p2p=wss://... 会记下来：线上页面（GitHub Pages 之类）没法自己跑信令，配一次以后就都用它
  if (q) {
    try {
      localStorage.setItem('mcjs-p2p', q);
    } catch (e) {}
    return String(q).replace(/\/+$/, '');
  }
  let saved = '';
  try {
    saved = localStorage.getItem('mcjs-p2p') || '';
  } catch (e) {}
  const own = sp.get('rooms') || (window.NET_CONFIG && (NET_CONFIG.p2p || NET_CONFIG.roomsP2P)) || saved || '';
  if (own) return String(own).replace(/\/+$/, '');
  // 同源：页面从哪儿打开就用哪儿（start.py 起的服务在同一端口上带 WebSocket 信令）
  // 注意用 location.host（带端口）：只取 hostname 会丢掉 :8971，WebSocket 就去连 80 端口了
  const b = RoomService.base();
  return b || (location.protocol === 'https:' ? 'https://' : 'http://') + location.host;
};
const p2pUrl = () => p2pBase().replace(/^http/, 'ws') + '/p2p';
// 有没有单独指定信令地址（?p2p=、js/netconfig.js、上次记住的）
const p2pConfigured = () => {
  try {
    const q = new URLSearchParams(location.search).get('p2p');
    if (q) return true;
    if (window.NET_CONFIG && (NET_CONFIG.p2p || NET_CONFIG.roomsP2P)) return true;
    if (localStorage.getItem('mcjs-p2p')) return true;
  } catch (e) {}
  return false;
};
const p2pBlocks = {
  applying: 0
};
// the record of a chunk <-> bytes (the save format: RLE blocks and metas, waterlogged cells)
function p2pPackChunk(rec) {
  const b = new Uint8Array(rec.b.buffer, rec.b.byteOffset, rec.b.byteLength),
    m = new Uint8Array(rec.m.buffer, rec.m.byteOffset, rec.m.byteLength);
  const w = rec.w ? new Uint8Array(rec.w.buffer, rec.w.byteOffset, rec.w.byteLength) : new Uint8Array(0);
  const out = new Uint8Array(12 + b.length + m.length + w.length),
    dv = new DataView(out.buffer);
  dv.setUint32(0, rec.b.length);
  dv.setUint32(4, rec.m.length);
  dv.setUint32(8, rec.w ? rec.w.length : 0);
  out.set(b, 12);
  out.set(m, 12 + b.length);
  out.set(w, 12 + b.length + m.length);
  return out;
}
function p2pUnpackChunk(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength),
    nb = dv.getUint32(0),
    nm = dv.getUint32(4),
    nw = dv.getUint32(8);
  const copy = (o, n, T, sz) => {
    const a = new T(n);
    new Uint8Array(a.buffer).set(u8.subarray(o, o + n * sz));
    return a;
  };
  const rec = {
    b: copy(12, nb, Uint16Array, 2),
    m: copy(12 + nb * 2, nm, Uint16Array, 2)
  };
  if (nw) rec.w = copy(12 + nb * 2 + nm * 2, nw, Uint32Array, 4);
  return rec;
}
// binary frames: [u8 kind][u32 request id][payload] (kind 1: a chunk record)
function p2pFrame(kind, id, payload) {
  const out = new Uint8Array(5 + payload.length);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, id);
  out.set(payload, 5);
  return out;
}
// what a block entity is worth comparing (JSON without the parts that are only the client's)
const beJson = be => {
  try {
    return JSON.stringify(be, (k, v) => k === 'open' || k === 'lid' || k === 'viewers' ? undefined : v);
  } catch (e) {
    return '';
  }
};
const beKey = k => typeof k === 'string' && /^-?\d+,-?\d+,-?\d+$/.test(k);
// an item id from the other side, if this game has it: a phone still on an older (cached) or newer version sends ids
// missing here, and a held item or dropped item drawn with one threw every frame
const p2pItem = id => id != null && ITEMS[id] ? id : null;
// what a held or worn stack looks like beyond its id (enchantment glint, armour trim), and the stack drawn from both
const p2pLooks = s => {
  const g = !!s && typeof stackGlint === 'function' && stackGlint(s);
  return s && (g || s.trim) ? {
    g: g ? 1 : 0,
    trim: s.trim || null
  } : null;
};
const p2pArmx = list => {
  const x = list.map(p2pLooks);
  return x.some(v => v) ? x : undefined;
}; // (left out when plain)
const p2pStack = (id, x) => {
  if (p2pItem(id) == null) return null;
  const s = {
      id,
      count: 1,
      dmg: 0
    },
    t = x && x.trim,
    w = v => typeof v === 'string' && /^[a-z_]{1,32}$/.test(v);
  if (x && x.g) s.g = true;
  if (t && w(t.pattern) && w(t.material)) s.trim = {
    pattern: t.pattern,
    material: t.material
  };
  return s;
};
// a message's size on the wire: bytes as they are, a string as UTF-8 (at most 3 bytes a character: encoded only when
// that could matter)
const p2pBytes = d => typeof d !== 'string' ? d.length : d.length * 3 <= 65536 ? d.length * 3 : new TextEncoder().encode(d).length;
// a look from the other side as skins.js takes a room's (NetClient 'look'): a skin id that isn't one, or a cape this
// version doesn't have, is left out - an older (cached) or newer game sends what this one can't draw, and a player whose
// drawing throws is skipped: not seen at all (hats, pets and prefixes are looked up safely, cosmetics.js hasKey)
const p2pWord = v => typeof v === 'string' && /^[a-z]{3,16}$/.test(v) ? v : null;
// 账号皮肤 / 披风（account-login 的 LittleSkin / 正版）：a:ls:<uuid32> / a:ms:<uuid32>；w:ls:<uuid32>:<hash8> / w:ms:...
const p2pSkinId = v => typeof v === 'string' && /^(p:[a-z_]{3,20}|m:[A-Za-z0-9_]{3,16}|a:(ls|ms):[0-9a-f]{32})$/.test(v);
const p2pCapeId = v => typeof v === 'string' && (!!p2pWord(v) || /^w:(ls|ms):[0-9a-f]{32}:[0-9a-f]{8}$/.test(v));
const p2pLook = l => l && typeof l === 'object' ? {
  skin: p2pSkinId(l.skin) ? l.skin : null,
  slim: !!l.slim,
  cape: p2pCapeId(l.cape) && typeof Capes !== 'undefined' && (Capes.info(l.cape) || Capes.unlocked(l.cape)) ? l.cape : null,
  hat: p2pWord(l.hat),
  pet: p2pWord(l.pet),
  pre: p2pWord(l.pre)
} : null;
// a list (block changes) in as many messages as the connection takes, each one standing alone: a /fill of some 13,000
// blocks is more than 256 KB, and the whole change was lost for the guests (measured with a 4 KB limit: 3,584 blocks,
// 60,946 bytes, 'message too large')
function p2pSendList(link, t, list) {
  const j = JSON.stringify({
    t,
    list
  });
  if (list.length < 2 || p2pBytes(j) <= link.maxSize() - 256) return link.send(j);
  const h = list.length >> 1;
  p2pSendList(link, t, list.slice(0, h));
  return p2pSendList(link, t, list.slice(h));
}
// a chunk reply larger than one message goes in pieces (frame kind 2: [2][u32 request id][u8 last][bytes]); an older
// guest ignores them and reads the chunk as it did when the send threw (its request times out)
function p2pFrames(id, payload, max) {
  if (payload.length + 5 <= max) return [p2pFrame(1, id, payload)];
  const out = [],
    n = max - 6;
  for (let o = 0; o < payload.length; o += n) {
    const part = payload.subarray(o, o + n),
      f = new Uint8Array(6 + part.length);
    f[0] = 2;
    new DataView(f.buffer).setUint32(1, id);
    f[5] = o + n >= payload.length ? 1 : 0;
    f.set(part, 6);
    out.push(f);
  }
  return out;
}

// ---- the matchmaking socket and one peer connection ----
// ---------------------------------------------------------------------------
// 跨网络联机信令：以前用 ntfy.sh 的公共主题当消息总线；2026-12-16 起 ntfy.sh 拒绝「其它网站的网页」
// 发布消息（浏览器 POST 一律 403，订阅还能用），信令发不出去、客人进不来。现在改用公共 MQTT broker 的
// WebSocket 入口（零注册、零后端，浏览器可发布、可订阅），协议还是原来那套：
//   客人 publish {t:'join'} → 房主 publish {t:'joined'} + 内部喂一条 {t:'peer'}
//   双方 publish {t:'signal', d:{sdp|cands}}
// 一个 MQTT 主题（voxel/v2/room/<房间码>）就是一个房间；联机大厅用另一个主题 voxel/v2/lobby。
// 数据仍然走 WebRTC 点对点，不经过 broker。只实现 MQTT 3.1.1 的最小子集
// （CONNECT / SUBSCRIBE / PUBLISH QoS 0 / PINGREQ / DISCONNECT），不引第三方库。
// ---------------------------------------------------------------------------
const P2P_BUS = [
  'wss://broker.emqx.io:8084/mqtt',     // 实测可用：EMQX 公共 broker 的 WebSocket 入口
  'wss://broker.hivemq.com:8884/mqtt',  // 后备：HiveMQ 公共 broker
  'wss://test.mosquitto.org:8081'       // 后备：mosquitto 测试 broker
];
const P2P_TOPIC = 'voxel/v2/';
const P2P_LOBBY_TOPIC = P2P_TOPIC + 'lobby';
const ntCode = s => String(s || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
const p2pRoomTopic = code => P2P_TOPIC + 'room/' + ntCode(code);

// ---- 房间码：0~99999 的随机整数；0~99999 都被占满时开头加 A~z（A12345、b02317…）----
// 不是「随机了就不冲突」：选码前先读大厅登记表（房主公告 + 占位 claim），从空号里随机挑，
// 发一条占位公告，等一会儿看有没有别人抢先（同码按 nonce 字典序小的赢）；冲突就换一个。
// 没有中心服务器，这是「尽力而为」的分布式占位：同时抢同一个码的两个人会在一秒内看到对方；
// 恶意客户端无法被强制遵守，公开总线上也无法阻止别人灌水/伪造公告（见下面安全边界注释）。
const P2P_CODE_MAX = 100000;
const P2P_CODE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const P2P_NAME_MAX = 16;
const P2P_PASS_MAX = 16;
const p2pNonce = () => {
  const a = new Uint8Array(12);
  try {
    crypto.getRandomValues(a);
  } catch (e) {
    for (let i = 0; i < a.length; i++) a[i] = Math.random() * 256 | 0;
  }
  return Array.from(a, b => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
};
const p2pNonceOk = v => typeof v === 'string' && /^[a-z0-9]{8,24}$/.test(v);
const p2pCodeCanon = v => {
  const s = String(v == null ? '' : v);
  if (/^\d{1,5}$/.test(s) && String(+s) === s) return s; // 0~99999（不写前导零）
  if (/^[A-Za-z]\d{5}$/.test(s)) return s; // 0~99999 用完时的前缀码
  return '';
};
// 大厅搜索框里输入的：纯数字（可带前导零）会规范化；带字母前缀的码也认
const p2pCodeInput = s => {
  s = String(s == null ? '' : s).trim();
  if (/^\d{1,5}$/.test(s)) return String(+s);
  return p2pCodeCanon(s);
};
// 本地先给个候选码（真正开房时由 p2pAllocCode 做冲突检查与占位）
const p2pRoomCode = () => String(Math.floor(Math.random() * P2P_CODE_MAX));

// ---- 开房间的设置：房间名 / 标签 / 密码 / 私密 / 允许进入的类型 ----
// 自带标签（只能从这里选，可多选；大厅筛选也用同一张表）
const P2P_TAGS = ['生存', '创造', '冒险', '建筑', '红石', '跑酷', 'PVP', '休闲', '模组', '小游戏'];
// 允许进入的账号类型（需求 10）：离线 / littleskin / 正版（account-login 约定的 Account.kind）
const P2P_KINDS = [{ k: 'offline', label: '离线' }, { k: 'littleskin', label: 'LittleSkin' }, { k: 'premium', label: '正版' }];
const P2P_ALLOW = P2P_KINDS.map(x => x.k);
const p2pKindLabel = k => (P2P_KINDS.find(x => x.k === k) || P2P_KINDS[0]).label;
// 房间名：0~16 个字，只能中文 / 英文 / 数字和一部分常用符号（其余直接丢掉）；留空 = 未命名房间
const P2P_NAME_RE = /[^\u4e00-\u9fffA-Za-z0-9 _\-!?.,:;'"()\[\]{}+=~@#%&*\/\\|<>，。！？：；、“”‘’（）【】《》…—·～]/g;
const p2pRoomName = v => Array.from(String(v == null ? '' : v).replace(P2P_NAME_RE, '')).slice(0, P2P_NAME_MAX).join('');
const p2pRoomTitle = r => r && r.name ? r.name : '未命名房间';
const p2pTags = v => Array.isArray(v) ? [...new Set(v.filter(t => P2P_TAGS.includes(t)))] : [];
const p2pAllow = v => {
  const a = Array.isArray(v) ? [...new Set(v.filter(k => P2P_ALLOW.includes(k)))] : [];
  return a.length ? a : P2P_ALLOW.slice(); // 至少保留一个，默认全部允许
};
const p2pPassOk = v => typeof v === 'string' && Array.from(v).length >= 1 && Array.from(v).length <= P2P_PASS_MAX && !/[\u0000-\u001f\u007f]/.test(v);
const p2pPassFilter = v => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, P2P_PASS_MAX);
// 显示用的普通文本（房主名等）：去掉控制字符、限长（玩家名规则允许中文等）
const p2pNameClean = v => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);

// 当前玩家的联机名字：优先账号角色名（account.js 的 Account.name），没有就用 选项 → 名字
function p2pMe(g) {
  let n = '';
  try {
    n = typeof Account !== 'undefined' && Account.name || '';
  } catch (e) {}
  if (typeof playerName === 'function') n = playerName(n);
  return n || nameOf(g);
}
// 当前玩家的账号类型：'offline' | 'littleskin' | 'premium'（account-login 约定 Account.kind）
function p2pKind() {
  try {
    const k = typeof Account !== 'undefined' && Account.kind;
    if (k === 'littleskin' || k === 'premium') return k;
  } catch (e) {}
  return 'offline';
}

// 默认 ICE：Cloudflare 的 STUN 国内直连可用（实测 3478/443 都通，google 的常常超时）。
// 用户要求去掉中继（TURN）：不再从 localStorage.mcjs-turn 读中继服务器，只用 STUN 打洞直连。
const p2pIce = () => {
  const list = [{
    urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']
  }];
  return {
    iceServers: list,
    // 信令：等 ICE 收集完再把整份 SDP 一次发出去（老的 ntfy 路径留下的做法，换 MQTT 后照旧最稳）。
    // 逐条 trickle 每条要一个消息，实测会丢候选（结果就是「connected 一下又断了」）；
    // 一条 SDP 带全部候选只要 2 条消息。
    noTrickle: true
  };
};

// 中继（TURN）设置已按用户要求删除：不再读写 localStorage.mcjs-turn。

// ---- 房间密码：挑战-应答，不把密码明文发到公开主题 ----
// 房主收到 join 后发一个随机挑战 chal；客人回 proof = 多轮 SHA-256(密码, chal)（纯 JS 实现，http 页面也能用，
// 不依赖 crypto.subtle）；房主用同样的算法算一遍比较。公开主题上只有挑战和哈希，没有密码本身；每次挑战都是新的，
// 旧的 proof 不能重放。
// 安全边界（写在代码里，也说给用户）：没有可信服务器 / PAKE 的纯网页 P2P，能做的只有「不明文广播 + 防重放 +
// 限制试错次数」；密码强度本身仍然重要（1~16 位太弱会被离线猜），房主也无法强制别人用正版客户端。
const P2P_PROOF_ROUNDS = 12000;
const p2pSha256 = (() => {
  const K = [], H0 = [];
  let n = 2, found = 0;
  while (found < 64) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (prime) {
      if (found < 8) H0.push((Math.pow(n, 0.5) * 0x100000000) >>> 0);
      K.push((Math.pow(n, 1 / 3) * 0x100000000) >>> 0);
      found++;
    }
    n++;
  }
  const rotr = (x, c) => (x >>> c) | (x << (32 - c));
  return u8 => {
    const len = u8.length, bl = ((len + 9 + 63) >> 6) << 6, m = new Uint8Array(bl);
    m.set(u8);
    m[len] = 128;
    const dv = new DataView(m.buffer);
    dv.setUint32(bl - 8, Math.floor(len / 0x20000000));
    dv.setUint32(bl - 4, (len << 3) >>> 0);
    const h = H0.slice(), w = new Uint32Array(64);
    for (let o = 0; o < bl; o += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3),
          s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25), ch = (e & f) ^ (~e & g),
          t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0,
          S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22), maj = (a & b) ^ (a & c) ^ (b & c),
          t2 = (S0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
      h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    const out = new Uint8Array(32), od = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) od.setUint32(i * 4, h[i]);
    return out;
  };
})();
const p2pHex = u8 => Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
const p2pChal = () => {
  const a = new Uint8Array(16);
  try { crypto.getRandomValues(a); } catch (e) { for (let i = 0; i < a.length; i++) a[i] = Math.random() * 256 | 0; }
  return p2pHex(a);
};
const p2pProof = async (pass, chal) => {
  const enc = new TextEncoder();
  let cur = p2pSha256(enc.encode('voxel-room-v1:' + String(pass) + ':' + String(chal)));
  for (let i = 1; i < P2P_PROOF_ROUNDS; i++) cur = p2pSha256(cur);
  return p2pHex(cur);
};
const p2pSleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 最小 MQTT 3.1.1 客户端（WebSocket 传输）----
// 只做信令要用的：CONNECT → CONNACK、SUBSCRIBE → SUBACK、PUBLISH QoS 0、PINGREQ、DISCONNECT。
const p2pEnc = new TextEncoder(), p2pDec = new TextDecoder();
const p2pJoin = parts => {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const p2pMqttStr = s => {
  const b = p2pEnc.encode(s);
  return p2pJoin([[b.length >> 8, b.length & 255], b]);
};
const p2pMqttPacket = (type, parts) => {
  const body = p2pJoin(parts);
  let n = body.length;
  const rl = [];
  do { let d = n & 127; n >>>= 7; if (n) d |= 128; rl.push(d); } while (n);
  return p2pJoin([[type], rl, body]);
};
// 一个 MQTT 主题的订阅 + 发布：CONNECT → SUBSCRIBE（QoS 0）→ 来消息回调；断线悄悄重连并重新订阅。
// onmsg(topic, text)；onopen()（连上/重连成功）；onclose()（只在本端 close() 时调用，不代表暂时掉线）。
class MqttTopic {
  constructor(topic) {
    this.topic = topic;
    this.onmsg = null;
    this.onopen = null;
    this.onclose = null;
    this.closed = false;
    this.ready = false;
    this.ws = null;
    this.rx = new Uint8Array(0);
    this.out = [];
    this.bi = 0;
    this.retry = 0;
    this.rt = 0;
    this.ka = 0;
    this.busy = false;
    this.first = null;
  }
  connect() {
    if (this.first) return this.first.p;
    let resolve, reject;
    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    this.first = { p, resolve, reject, tried: 0 };
    this.tryBroker();
    return p;
  }
  tryBroker() {
    if (this.closed || this.busy || this.ws) return;
    this.busy = true;
    const url = P2P_BUS[this.bi++ % P2P_BUS.length];
    let ws;
    try { ws = new WebSocket(url, 'mqtt'); } catch (e) { this.busy = false; this.handshakeFail(); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.rx = new Uint8Array(0);
    let up = false;
    const timer = this.timer = setTimeout(() => { if (!up) { try { ws.close(); } catch (e) {} } }, 6000);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      try { ws.send(p2pMqttPacket(0x10, [p2pMqttStr('MQTT'), [4, 0x02, 0, 45], p2pMqttStr('op' + p2pNonce())])); } catch (e) {}
    };
    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      try {
        this.rxData(new Uint8Array(ev.data), () => {
          if (up) return;
          up = true;
          clearTimeout(timer);
          this.busy = false;
          this.ready = true;
          this.retry = 0;
          clearInterval(this.ka);
          this.ka = setInterval(() => { try { if (ws.readyState === 1) ws.send(p2pMqttPacket(0xC0, [])); } catch (e) {} }, 20000);
          // 断线期间攒下的消息（最多 80 条）
          const q = this.out;
          this.out = [];
          for (const t of q) this.publish(t);
          if (this.first) { const f = this.first; this.first = null; f.resolve(); }
          if (this.onopen) this.onopen();
        });
      } catch (e) {}
    };
    ws.onclose = () => {
      clearTimeout(timer);
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      this.busy = false;
      clearInterval(this.ka);
      this.ka = 0;
      if (this.closed) return;
      if (!up && this.first) {
        // 首次连接：每个 broker 试一次，全不通就拒绝 connect()（界面显示错误）
        this.first.tried++;
        if (this.first.tried >= P2P_BUS.length) {
          const f = this.first;
          this.first = null;
          f.reject(new Error('连不上联机信令通道（公共 MQTT broker）'));
          return;
        }
        this.rt = setTimeout(() => this.tryBroker(), 120);
        return;
      }
      if (!up) this.retry++;
      this.rt = setTimeout(() => this.tryBroker(), Math.min(8000, 600 * Math.pow(2, Math.min(this.retry, 4))));
    };
    ws.onerror = () => {};
  }
  handshakeFail() {
    if (this.first) {
      this.first.tried++;
      if (this.first.tried >= P2P_BUS.length) {
        const f = this.first;
        this.first = null;
        f.reject(new Error('连不上联机信令通道（公共 MQTT broker）'));
        return;
      }
    }
    this.rt = setTimeout(() => this.tryBroker(), 120);
  }
  rxData(u8, onsub) {
    const nb = new Uint8Array(this.rx.length + u8.length);
    nb.set(this.rx);
    nb.set(u8, this.rx.length);
    this.rx = nb;
    for (;;) {
      const r = this.rx;
      if (r.length < 2) return;
      const type = r[0] >> 4, qos = (r[0] >> 1) & 3;
      let mult = 1, rem = 0, i = 1, d;
      do {
        if (i >= r.length) return;
        d = r[i++];
        rem += (d & 127) * mult;
        mult *= 128;
      } while (d & 128);
      if (i + rem > r.length) return;
      const body = r.subarray(i, i + rem);
      this.rx = r.subarray(i + rem);
      if (type === 2) { // CONNACK：成功就 SUBSCRIBE（包号 1，QoS 0）
        if (body[1] !== 0) { try { this.ws.close(); } catch (e) {} return; }
        try { this.ws.send(p2pMqttPacket(0x82, [[0, 1], p2pMqttStr(this.topic), [0]])); } catch (e) {}
      } else if (type === 9) { // SUBACK
        if (onsub) onsub();
      } else if (type === 3) { // PUBLISH
        const tl = (body[0] << 8) | body[1];
        if (body.length < 2 + tl) continue;
        const tp = p2pDec.decode(body.subarray(2, 2 + tl)), pl = p2pDec.decode(body.subarray(2 + tl));
        if (qos === 1 && body.length >= 2 + tl + 2) try { this.ws.send(p2pJoin([[0x40, 2], body.subarray(2 + tl, 4 + tl)])); } catch (e) {}
        if (tp === this.topic && this.onmsg) this.onmsg(tp, pl);
      }
      // PINGRESP (13)、其它：忽略
    }
  }
  publish(text) {
    const ws = this.ws;
    if (ws && ws.readyState === 1 && this.ready) {
      try {
        ws.send(p2pMqttPacket(0x30, [p2pJoin([p2pMqttStr(this.topic), p2pEnc.encode(text)])]));
        return true;
      } catch (e) {}
    }
    if (!this.closed) {
      this.out.push(text);
      if (this.out.length > 80) this.out.shift();
    }
    return false;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.out = [];
    clearTimeout(this.timer);
    clearTimeout(this.rt);
    clearInterval(this.ka);
    this.ka = 0;
    const ws = this.ws;
    this.ws = null;
    try { if (ws && ws.readyState === 1) ws.send(p2pMqttPacket(0xE0, [])); } catch (e) {}
    try { ws && ws.close(); } catch (e) {}
    if (this.first) {
      const f = this.first;
      this.first = null;
      try { f.reject(new Error('已关闭')); } catch (e) {}
    }
    if (this.onclose) this.onclose();
  }
}

// 一个房间的 JSON 信令通道（取代 ntfy 版的 NtfySignal）：分段、攒 ICE 候选都沿用原有逻辑。
class BusSignal {
  constructor(topic, me) {
    this.topic = topic;
    this.me = me;
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.closed = false;
    this.parts = {};
    this.cands = [];
    this.candTimer = 0;
    this.bus = new MqttTopic(topic);
  }
  async connect() {
    this.bus.onmsg = (t, txt) => this.got(txt);
    this.bus.onclose = () => {
      if (this.closed) return;
      this.readyState = 3;
      if (this.onclose) this.onclose();
    };
    await this.bus.connect();
    this.readyState = 1;
    if (this.onopen) this.onopen();
    return this;
  }
  got(txt) {
    let p;
    try {
      p = JSON.parse(txt);
    } catch (e) {
      return;
    }
    if (!p || p.v !== 1 || p.f === this.me) return; // 自己发出去的会被 broker 回送回来
    if (p.seg) {
      const key = p.f + ':' + p.k, i = p.seg[0], n = p.seg[1];
      if (!Number.isInteger(i) || !Number.isInteger(n) || i < 0 || n < 1 || i >= n || n > 32) return;
      const arr = this.parts[key] = this.parts[key] || new Array(n);
      arr[i] = p.b;
      if (arr.filter(x => x != null).length < n) return;
      delete this.parts[key];
      try { p = JSON.parse(arr.join('')); } catch (e) { return; }
      if (!p || p.v !== 1 || p.f === this.me) return;
    }
    if (p.to && p.to !== this.me) return;
    if (this.onmessage) this.onmessage({ data: JSON.stringify(p) });
  }
  send(str) {
    if (this.readyState !== 1) return;
    let o;
    try { o = JSON.parse(str); } catch (e) { return; }
    if (o.cand) {
      this.cands.push(o.cand);
      clearTimeout(this.candTimer);
      this.candTimer = setTimeout(() => this.flushCands(), 600);
      return;
    }
    this.post(o);
  }
  flushCands() {
    if (!this.cands.length) return;
    const list = this.cands;
    this.cands = [];
    this.post({ t: 'signal', d: { cands: list } });
  }
  post(o) {
    if (this.closed) return;
    const body = JSON.stringify(Object.assign({ v: 1, f: this.me }, o));
    if (p2pBytes(body) <= 3600) {
      this.bus.publish(body);
      return;
    }
    // 太长（含完整 SDP）：切成几段，带同一个 k 和序号（broker 的 WebSocket 帧比 ntfy 宽裕，仍按老格式切段，稳）
    const k = Math.random().toString(36).slice(2, 8), size = 3000, n = Math.ceil(body.length / size);
    for (let i = 0; i < n; i++) this.bus.publish(JSON.stringify({ v: 1, f: this.me, seg: [i, n], k, b: body.slice(i * size, (i + 1) * size) }));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.candTimer);
    this.readyState = 3;
    this.bus.close();
  }
}

// 长得像 WebSocket 的信令通道（沿用旧 NtfySocket 的职责）：把「本地信令服务器 / ntfy」那一层
// （分配 peer、回 hosted/joined、广播 gone）在房主端做掉；现在下面换成了 MQTT 的 BusSignal。
// 新增：开房设置（密码 / 准入类型）在信令层就拦下来 —— 没通过的人连 WebRTC 都握不上手。
class BusSocket {
  constructor(code, role, opts = {}) {
    this.code = ntCode(code);
    this.isHost = role === 'host';
    this.me = this.isHost ? 'host' : 'g' + Math.random().toString(36).slice(2, 8);
    this.readyState = 0; // 0 连接中 / 1 已连 / 3 已关
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.name = '';
    this.pass = typeof opts.pass === 'string' ? opts.pass : '';
    this.allow = Array.isArray(opts.allow) && opts.allow.length ? opts.allow.slice() : null;
    // 房主端房间容量：canJoin() 还能不能再进一个人；onAccept() 占一个位（LocalHost 传进来的，人数含房主）
    this.canJoin = typeof opts.canJoin === 'function' ? opts.canJoin : null;
    this.onAccept = typeof opts.onAccept === 'function' ? opts.onAccept : null;
    this.kind = P2P_ALLOW.includes(opts.kind) ? opts.kind : p2pKind();
    this.hostKind = 'offline';
    this.early = [];
    this.joined = false;
    this.joinTimer = 0;
    this.auth = new Map(); // 房主：guest id -> 挑战 / 名字 / 类型 / 试错次数
    this.sig = new BusSignal(p2pRoomTopic(this.code), this.me);
    this.sig.onmessage = e => this.intake(e);
    this.sig.onclose = () => this.shut();
    setTimeout(() => this.begin(), 30); // 给调用方设置 onopen 的机会
  }
  begin() {
    this.sig.connect().then(() => {
      this.readyState = 1;
      if (this.onopen) this.onopen();
    }).catch(err => {
      this.readyState = 3;
      if (this.onerror) this.onerror(err);
      this.shut();
    });
  }
  shut() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    clearTimeout(this.joinTimer);
    if (this.onclose) this.onclose();
  }
  peek() {
    return this.readyState === 1;
  }
  intake(e) {
    let m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    const up = o => this.onmessage && this.onmessage({ data: JSON.stringify(o) });
    if (this.isHost) {
      if (m.t === 'join') {
        // 准入：只认这三种身份（伪造/旧客户端没带的按离线算）；房主可以关掉任意一种
        const kind = P2P_ALLOW.includes(m.k) ? m.k : 'offline';
        const name = p2pNameClean(m.n).slice(0, 16) || '玩家';
        if (this.allow && !this.allow.includes(kind)) {
          this.post({ t: 'deny', to: m.f, reason: '房主不允许「' + p2pKindLabel(kind) + '」玩家进入这个房间' });
          return;
        }
        if (this.canJoin && !this.canJoin()) {
          this.post({ t: 'deny', to: m.f, reason: '这个房间已经满了，进不去了' });
          return;
        }
        this.auth.delete(m.f);
        if (this.pass) {
          // 有密码：先发随机挑战，等客人回哈希；密码本身从不上公开主题
          if (this.auth.size >= 24) this.auth.delete(this.auth.keys().next().value);
          const a = { chal: p2pChal(), at: Date.now(), name, kind, tries: 0 };
          this.auth.set(m.f, a);
          this.post({ t: 'authreq', to: m.f, chal: a.chal });
          return;
        }
        this.accept(m.f, name, kind);
        return;
      }
      if (m.t === 'auth') {
        const a = this.auth.get(m.f);
        if (!a || typeof m.proof !== 'string' || m.proof.length > 128) return;
        if (Date.now() - a.at > 30000) {
          this.auth.delete(m.f);
          return;
        }
        // 每个客人 30 秒最多试 5 次密码（在线的穷举会在这里被挡住）
        a.tries++;
        if (a.tries > 5) {
          this.auth.delete(m.f);
          this.post({ t: 'authfail', to: m.f, reason: '密码试错太多次了，请稍后再试' });
          return;
        }
        p2pProof(this.pass, a.chal).then(proof => {
          if (this.readyState !== 1) return;
          if (this.auth.get(m.f) !== a) return;
          if (proof !== m.proof) {
            this.post({ t: 'authfail', to: m.f, reason: '房间密码不对' });
            return;
          }
          this.auth.delete(m.f);
          this.accept(m.f, a.name, a.kind);
        });
        return;
      }
      if (m.t === 'signal') {
        up({ t: 'signal', from: m.f, data: m.d });
        return;
      }
      if (m.t === 'bye') up({ t: 'gone', id: m.f });
      return;
    }
    // 客人
    if (m.t === 'joined') {
      this.joined = true;
      this.hostKind = P2P_ALLOW.includes(m.k) ? m.k : 'offline';
      clearTimeout(this.joinTimer);
      up(m);
      const q = this.early;
      this.early = [];
      for (const x of q) up(x);
      return;
    }
    if (m.t === 'authreq') {
      if (!this.pass) {
        // 没带密码（比如搜索框里直接输了有密码的房间码）：让界面弹密码框
        this.readyState = 3;
        clearTimeout(this.joinTimer);
        up({ t: 'error', needPass: true, reason: '这个房间需要密码' });
        this.sig.close();
        return;
      }
      p2pProof(this.pass, String(m.chal || '')).then(proof => {
        if (this.readyState === 1) this.post({ t: 'auth', proof });
      });
      return;
    }
    if (m.t === 'authfail') {
      this.readyState = 3;
      clearTimeout(this.joinTimer);
      up({ t: 'error', needPass: true, wrongPass: true, reason: m.reason || '房间密码不对' });
      this.sig.close();
      return;
    }
    if (m.t === 'deny' || m.t === 'error') {
      this.readyState = 3;
      clearTimeout(this.joinTimer);
      up({ t: 'error', reason: m.reason || '进不去这个房间' });
      this.sig.close();
      return;
    }
    if (m.t === 'signal') {
      const ev = { t: 'signal', data: m.d };
      if (!this.joined) {
        this.early.push(ev);
        return;
      }
      up(ev);
      return;
    }
    if (m.t === 'closed') up({ t: 'closed' });
  }
  // 通过校验的客人：回 joined（给客人 ICE 配置）+ 稍后喂一条 peer 给 LocalHost（它会去发 offer）
  accept(id, name, kind) {
    if (this.canJoin && !this.canJoin()) {
      this.post({ t: 'deny', to: id, reason: '这个房间已经满了，进不去了' });
      return;
    }
    if (this.onAccept) this.onAccept();
    this.post({ t: 'joined', to: id, host: this.name || '房主', ice: p2pIce(), k: this.kind });
    setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ t: 'peer', id, name }) }), 120);
  }
  post(o) {
    this.sig.post(o);
  }
  send(str) {
    if (this.readyState !== 1) return;
    let o;
    try { o = JSON.parse(str); } catch (e) { return; }
    if (this.isHost) {
      if (o.t === 'host') {
        this.name = o.name || '';
        setTimeout(() => this.onmessage && this.onmessage({
          data: JSON.stringify({ t: 'hosted', ice: p2pIce(), sponsorText: '跨网络房间：世界跑在房主设备上，两边都保持页面在前台' })
        }), 0);
        return;
      }
      if (o.t === 'signal') {
        if (o.data && o.data.cand) {
          this.sig.send(JSON.stringify(o.data));
          return;
        }
        this.post({ t: 'signal', to: o.to, d: o.data });
        return;
      }
      if (o.t === 'leave' || o.t === 'bye') {
        this.post({ t: 'bye', id: o.id });
        return;
      }
      return;
    }
    // 客人
    if (o.t === 'join') {
      this.name = o.name || '';
      this.post({ t: 'join', n: this.name, k: this.kind });
      this.joinTimer = setTimeout(() => {
        if (this.joined) return;
        this.onmessage && this.onmessage({
          data: JSON.stringify({
            t: 'error',
            reason: '房间 ' + this.code.toUpperCase() + ' 没有响应：房主可能没开跨网络房间、已经关掉了，或者房间码不一样。\n\n房间里的世界跑在房主的设备上，房主必须停在那个世界里（页面保持在前台）。'
          })
        });
      }, 12000);
      return;
    }
    if (o.t === 'signal') {
      if (o.data && o.data.cand) {
        this.sig.send(JSON.stringify(o.data));
        return;
      }
      this.post({ t: 'signal', d: o.data });
      return;
    }
  }
  close() {
    clearTimeout(this.joinTimer);
    if (!this.isHost && this.joined) this.post({ t: 'bye' });
    this.readyState = 3;
    this.sig.close();
  }
}

// ---- 联机大厅的公告板 ----
// 一个 MQTT 主题（voxel/v2/lobby）上的公告：
//   公开房间：房主每 20 秒发 {v:1,t:'room',c:码,n:房名,h:房主,p:人数,m:4,g:[标签],w:有密码,a:[允许身份],k:nonce,ts}
//   私密房间：只发最小占位 {v:1,t:'claim',c:码,k:nonce} —— 不公布房名/房主/人数，大厅里不显示（需求 9）
//   关房 / 页面关闭：{v:1,t:'bye',c:码,k:nonce}
//   大厅刚打开：{v:1,t:'hello'} → 房主听到后立即重发公告（公共 broker 没有 retained，新订阅者靠这个快速拿到名单）
// 公开主题上来的一切都不可信：只认白名单字段，长度 / 取值范围全部收紧；超过 65 秒没再公告的当已关闭。
const P2P_LOBBY_EVERY = 20000;
const P2P_LOBBY_TTL = 65000;
const p2pLobbyRoom = o => {
  if (!o || o.v !== 1 || o.t !== 'room') return null;
  const code = p2pCodeCanon(o.c);
  if (!code || !p2pNonceOk(o.k)) return null;
  const rawName = o.n == null ? '' : String(o.n);
  const name = p2pRoomName(rawName);
  if (name !== rawName) return null; // 房名含非法字符或超长：整条丢掉
  const host = p2pNameClean(o.h).slice(0, 16) || '房主';
  const max = Math.max(P2P_MIN_PLAYERS, Math.min(P2P_MAX, o.m | 0 || P2P_DEFAULT_MAX));
  return {
    code,
    nonce: o.k,
    name,
    host,
    tags: p2pTags(o.g),
    allow: p2pAllow(o.a),
    pass: !!o.w,
    players: Math.max(1, Math.min(max, o.p | 0 || 1)),
    max
  };
};
// 大厅屏幕订阅的公告表：rooms（公开房间）、claims（私密房间的占位）。onchange 节流后通知界面刷新。
class LobbyFeed {
  constructor(onchange) {
    this.onchange = onchange || null;
    this.rooms = new Map();
    this.claims = new Map();
    this.state = 'connecting'; // connecting | live | error | closed
    this.closed = false;
    this.bus = null;
    this.pruneT = 0;
    this.et = 0;
  }
  start() {
    const bus = this.bus = new MqttTopic(P2P_LOBBY_TOPIC);
    bus.onmsg = (t, txt) => this.eatText(txt);
    bus.onopen = () => {
      this.state = 'live';
      this.hello();
      this.emit();
    };
    bus.onclose = () => {
      if (this.closed) return;
      this.state = 'error';
      this.emit();
    };
    bus.connect().catch(() => {
      if (this.closed) return;
      this.state = 'error';
      this.emit();
    });
    this.pruneT = setInterval(() => this.prune(), 4000);
    this.emit();
  }
  hello() {
    if (this.bus && this.bus.ready) this.bus.publish(JSON.stringify({ v: 1, t: 'hello', f: 'lobby' + p2pNonce() }));
  }
  eatText(txt) {
    let o;
    try { o = JSON.parse(txt); } catch (e) { return; }
    if (!o || o.v !== 1) return;
    const now = Date.now() / 1000;
    if (o.t === 'room') {
      const r = p2pLobbyRoom(o);
      if (!r) return;
      r.at = now;
      this.rooms.set(r.code, r);
      this.claims.delete(r.code);
      this.emit();
    } else if (o.t === 'claim') {
      const code = p2pCodeCanon(o.c);
      if (!code || !p2pNonceOk(o.k)) return;
      if (this.rooms.has(code)) return; // 已有正式公告，以正式公告为准
      this.claims.set(code, { nonce: o.k, at: now });
      this.emit();
    } else if (o.t === 'bye') {
      const code = p2pCodeCanon(o.c);
      if (!code) return;
      let ch = false;
      const r = this.rooms.get(code);
      if (r && r.nonce === o.k) { this.rooms.delete(code); ch = true; }
      const c = this.claims.get(code);
      if (c && c.nonce === o.k) { this.claims.delete(code); ch = true; }
      if (ch) this.emit();
    }
  }
  prune() {
    const now = Date.now() / 1000;
    let ch = false;
    for (const [k, r] of this.rooms) if (now - r.at > P2P_LOBBY_TTL / 1000) { this.rooms.delete(k); ch = true; }
    for (const [k, c] of this.claims) if (now - c.at > P2P_LOBBY_TTL / 1000) { this.claims.delete(k); ch = true; }
    if (ch) this.emit();
  }
  emit() {
    if (this.et || !this.onchange) return;
    this.et = setTimeout(() => { this.et = 0; if (!this.closed && this.onchange) this.onchange(); }, 100);
  }
  stop() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pruneT);
    clearTimeout(this.et);
    this.et = 0;
    try { this.bus && this.bus.close(); } catch (e) {}
  }
}

// 选一个没被占用的房间码并占位；返回 { code, nonce }。
// 流程（尽力而为）：订阅大厅 → 发 hello 让在线房主重发公告 → 等 700 ms 收名单 → 从空号里随机挑 →
// 发 claim → 再等 800 ms（自己也订着，会收到自己的 claim 回送和别人抢同码的 claim）→ 同码按 nonce 字典序小的赢。
// 0~99999 全被占用（或都抢不到）时用 A~z 前缀 + 5 位数字；连大厅都连不上时只能随机（可能撞上别人的码）。
async function p2pAllocCode() {
  const bus = new MqttTopic(P2P_LOBBY_TOPIC);
  const heard = [];
  bus.onmsg = (t, txt) => {
    try {
      const o = JSON.parse(txt);
      if (o && o.v === 1) heard.push(o);
    } catch (e) {}
  };
  let live = false;
  try { await bus.connect(); live = true; } catch (e) {}
  if (!live) {
    try { bus.close(); } catch (e) {}
    return { code: p2pRoomCode(), nonce: p2pNonce() };
  }
  try {
    bus.publish(JSON.stringify({ v: 1, t: 'hello', f: 'alloc' + p2pNonce() }));
    await p2pSleep(700);
    const used = new Set();
    for (const o of heard) {
      if (o.t === 'room' || o.t === 'claim') {
        const c = p2pCodeCanon(o.c);
        if (c) used.add(c);
      }
    }
    for (let round = 0; round < 4; round++) {
      let code = '', numericFree = 0;
      for (let c = 0; c < P2P_CODE_MAX; c++) if (!used.has(String(c))) numericFree++;
      if (numericFree > 0) {
        if (numericFree < 3000) {
          const free = [];
          for (let c = 0; c < P2P_CODE_MAX; c++) if (!used.has(String(c))) free.push(String(c));
          code = free[Math.floor(Math.random() * free.length)];
        } else {
          for (let n = 0; n < 60; n++) {
            const c = String(Math.floor(Math.random() * P2P_CODE_MAX));
            if (!used.has(c)) { code = c; break; }
          }
        }
      } else {
        // 0~99999 都有人了：开头加 A~z，再接 5 位数字（A12345）
        for (let n = 0; n < 80; n++) {
          const c = P2P_CODE_LETTERS[Math.floor(Math.random() * P2P_CODE_LETTERS.length)] + String(Math.floor(Math.random() * P2P_CODE_MAX)).padStart(5, '0');
          if (!used.has(c)) { code = c; break; }
        }
      }
      if (!code) break;
      const nonce = p2pNonce();
      heard.length = 0;
      bus.publish(JSON.stringify({ v: 1, t: 'claim', c: code, k: nonce, ts: Date.now() }));
      await p2pSleep(800);
      let lose = false;
      for (const o of heard) {
        if (p2pCodeCanon(o.c) !== code) continue;
        if (o.t === 'room' && o.k !== nonce) { lose = true; break; }
        if (o.t === 'claim' && p2pNonceOk(o.k) && o.k !== nonce && o.k < nonce) { lose = true; break; }
      }
      if (!lose) { bus.close(); return { code, nonce }; }
      used.add(code);
    }
  } finally {
    try { bus.close(); } catch (e) {}
  }
  throw new Error('联机大厅太挤了：没抢到可用的房间码，请稍后再试');
}

class P2PLink {
  constructor(ice, onMsg, onState) {
    this.ice = ice;
    this.onMsg = onMsg;
    this.onState = onState;
    this.pending = [];
  }
  make(sendSignal) {
    this.sendSignal = sendSignal;
    this.sent = false;
    this.pool = [];       // 本端收集到的候选
    this.answerer = false; // 收到别人 offer 的一方
    const pc = this.pc = new RTCPeerConnection({
      iceServers: this.ice.iceServers || [],
      iceTransportPolicy: this.ice.relayOnly ? 'relay' : 'all'
    });
    pc.onicecandidate = e => {
      if (this.ice.noTrickle) {
        if (e.candidate) {
          this.pool.push(e.candidate.toJSON());
          return;
        }
        this.flush();
        return;
      }
      if (e.candidate) sendSignal({
        cand: e.candidate.toJSON()
      });
    };
    pc.onconnectionstatechange = () => this.onState(pc.connectionState);
    return pc;
  }
  wire(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => this.onState('open');
    dc.onclose = () => this.onState('closed');
    dc.onmessage = e => {
      try {
        this.onMsg(typeof e.data === 'string' ? JSON.parse(e.data) : new Uint8Array(e.data));
      } catch (err) {
        console.warn('p2p message', err);
      }
    };
  }
  // 收集结束时发一次，谁发的什么取决于角色：
  //   发起方（房主）：offer 早就发出去了（那时还没有候选，见 addPeer），这里只补一批候选
  //   应答方（客人）：整份 answer —— 这时 SDP 里已经带上了自己的 srflx
  // 为什么非要这样：实测 Chromium 一旦看到 remote offer 里已经有候选，就不再做本地 STUN
  // 收集了（四种配置都只出 2 个 host 候选、0 个 srflx）。双方都拿不到公网映射就没法在
  // 对称 NAT（手机流量）之间打洞。让 offer 空着发，客人就会正常收集。
  flush() {
    if (this.sent) return;
    const pc = this.pc,
      send = this.sendSignal || (() => {});
    if (this.answerer) {
      if (!pc || !pc.localDescription || !pc.localDescription.sdp) return;
      this.sent = true;
      send({
        sdp: pc.localDescription.toJSON()
      });
      return;
    }
    if (!this.pool.length) return;
    this.sent = true;
    send({
      cands: this.pool
    });
    this.pool = [];
  }
  async signal(d, sendSignal) {
    const pc = this.pc;
    if (d.sdp) {
      if (d.sdp.type === 'offer') this.answerer = true;
      await pc.setRemoteDescription(d.sdp);
      for (const c of this.pending) await pc.addIceCandidate(c).catch(() => {});
      this.pending = [];
      if (d.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        if (this.ice.noTrickle) {
          // gathering 结束会走 onicecandidate(null) → flush；这里只是兜底（STUN 卡住时别一直等）
          setTimeout(() => this.flush(), 4000);
        } else sendSignal({
          sdp: pc.localDescription.toJSON()
        });
      }
    } else if (d.cands) {
      // ntfy 信令把候选攒成一批发（省消息数）：逐条加进去
      for (const c of d.cands) {
        if (pc.remoteDescription) await pc.addIceCandidate(c).catch(() => {});else this.pending.push(c);
      }
    } else if (d.cand) {
      if (pc.remoteDescription) await pc.addIceCandidate(d.cand).catch(() => {});else this.pending.push(d.cand);
    }
  }
  // the largest message the connection takes (256 KB between two Chromes; 64 KB assumed where the browser doesn't say).
  // A larger one threw out of dc.send ("larger than max-message-size", measured 11-03): out of welcome() the guest never
  // got in (a world whose chests and signs hold Chinese text: 150,000 characters are up to 450 KB), out of tick() no
  // guest after it got another snapshot
  maxSize() {
    const s = this.pc && this.pc.sctp;
    return Math.min(s && s.maxMessageSize > 0 ? s.maxMessageSize : 65536, 262144);
  }
  backlog() {
    return this.dc ? this.dc.bufferedAmount : 0;
  }
  // o: an object (sent as JSON), its JSON already made, or bytes
  send(o) {
    const dc = this.dc;
    if (!dc || dc.readyState !== 'open') return false;
    if (dc.bufferedAmount > 8 << 20) return false;
    const data = o instanceof Uint8Array || typeof o === 'string' ? o : JSON.stringify(o);
    if (p2pBytes(data) > this.maxSize()) {
      console.warn('p2p: message too large', o && o.t, p2pBytes(data));
      return false;
    }
    try {
      dc.send(data);
      return true;
    } catch (e) {
      console.warn('p2p send', e);
      return false;
    }
  }
  close() {
    try {
      this.dc && this.dc.close();
    } catch (e) {}
    try {
      this.pc && this.pc.close();
    } catch (e) {}
  }
}

// ---- a guest's stand-in on the host: drawn like another player, hit by the host's mobs (the damage goes to the guest) ----
class GuestAvatar extends NetPlayer {
  constructor(game, peer, x, y, z) {
    super(game, x, y, z, peer.name);
    this.peer = peer;
    this.remote = true;
    this.alwaysTick = true;
    this.persistent = false;
    this.creative = false;
    this.spectator = false;
    this.netPos = [x, y, z];
    this.lerpN = 0;
    this.tick = netEntityTick;
    // (netEntityTick turns toward netYaw: without one until the guest's first state - it is still loading - the yaw
    // became NaN for good, and the body with it once the guest walked: the host saw only its name tag)
    this.netYaw = this.netHead = this.yaw;
    // (what mob code reads of "the player")
    const self = this;
    this.inv = {
      get held() {
        return self.heldId != null ? {
          id: self.heldId,
          count: 1,
          dmg: 0
        } : null;
      },
      get slots() {
        return [...new Array(36).fill(null), ...(self.armorItems || [null, null, null, null])];
      },
      armorPoints: () => 0,
      armorToughness: () => 0
    };
  }
  eye() {
    return this.sneaking ? 1.27 : 1.62;
  }
  hurt(a, src) {
    if (this.creative || this.spectator || this.deadGuest) return false;
    const s = src || {},
      from = s.attacker || s.entity || s.source;
    this.peer.link.send({
      t: 'hurt',
      dmg: a,
      kind: s.type || 'mob',
      from: from && from.pos ? from.pos.map(v => +v.toFixed(2)) : null,
      name: from && (from.name || from.type)
    });
    this.hurtTime = 10;
    return true;
  }
  isSavedEntity() {
    return false;
  }
}
(() => {
  // (avatars are never saved with the world, nor counted as mobs)
  const ise = Game.prototype.isSavedEntity;
  Game.prototype.isSavedEntity = function (e) {
    return e instanceof GuestAvatar || e.p2pMirror ? false : ise.call(this, e);
  };
})();

// ================================== the host ==================================
class LocalHost {
  // opts（开房设置）：{ name: 房间名, pass: 密码（'' = 不加密码）, tags: [自带标签], priv: 私密, allow: [允许的身份] }
  // nonce：占位 / 公告 / 关房用的本次房间标识（p2pAllocCode 分配时给；直接 new 时自己生成）
  constructor(g, code, net, opts = {}, nonce) {
    this.g = g;
    this.code = code;
    this.net = !!net; // 跨网络房间：信令走公共 MQTT 通道
    const o = opts || {};
    this.opt = {
      name: p2pRoomName(o.name || ''),
      pass: typeof o.pass === 'string' ? p2pPassFilter(o.pass) : '',
      tags: p2pTags(o.tags),
      priv: !!o.priv,
      allow: p2pAllow(o.allow),
      max: Math.max(P2P_MIN_PLAYERS, Math.min(P2P_MAX, o.max | 0 || P2P_DEFAULT_MAX)) // 人数上限（含房主）
    };
    this.nonce = p2pNonceOk(nonce) ? nonce : p2pNonce();
    this.admitted = 0; // 已通过校验、正在握手或已加入的客人（占位用；防两个人同时挤进最后一个位子）
    this.lobbyBus = null;
    this.lobbyTimer = 0;
    this.lobbyT = 0;
    this.peers = new Map();
    this.nextEnt = 1;
    this.blocks = [];
    this.beSent = new Map();
    this.state = 'connecting';
    this.chunkLists = new Map();
  }
  open() {
    return new Promise((res, rej) => {
      const ws = this.ws = this.net ? new BusSocket(this.code, 'host', {
        pass: this.opt.pass,
        allow: this.opt.allow,
        kind: p2pKind(),
        // 房间里的人数（含房主）没到上限才能再进人；满了就在信令层拒掉
        canJoin: () => 1 + Math.max(this.peers.size, this.admitted) < this.opt.max,
        onAccept: () => { this.admitted++; }
      }) : new WebSocket(p2pUrl());
      ws.onopen = () => ws.send(JSON.stringify({
        t: 'host',
        code: this.code,
        token: Account.token || undefined,
        name: p2pMe(this.g)
      }));
      ws.onmessage = e => {
        let m;
        try {
          m = JSON.parse(e.data);
        } catch (err) {
          return;
        }
        if (m.t === 'hosted') {
          this.ice = m.ice;
          this.sponsor = m.sponsorText ? {
            text: m.sponsorText,
            seconds: m.sponsorSeconds
          } : null;
          this.state = 'open';
          this.startLobby();
          res();
        } else if (m.t === 'error') {
          this.state = 'closed';
          rej(new Error(m.reason));
        } else if (m.t === 'peer') this.addPeer(m.id, m.name);else if (m.t === 'signal') {
          const p = this.peers.get(m.from);
          if (p) p.link.signal(m.data, d => this.sig(p.id, d)).catch(err => console.warn('p2p signal', err));
        } else if (m.t === 'gone') this.dropPeer(m.id, '离开了');
      };
      ws.onclose = () => {
        if (this.state === 'connecting') rej(new Error(this.net ? '连不上联机信令通道：检查一下网络，或者换个网络再试' : '连不上信令服务器 ' + p2pUrl() + '（本地房间要用 start.bat 启动的服务）'));
        if (this.state === 'open') {
          this.state = 'closed';
          this.g.ui.message('游戏正在更新中…请稍后：已经在房间里的朋友不受影响，新的人暂时进不来', '#FFAA00');
        }
      };
    });
  }
  // ---- 联机大厅公告：公开房间每 20 秒发一次摘要；私密房间只发最小占位（不公布任何房间信息）----
  startLobby() {
    clearInterval(this.lobbyTimer);
    const bus = this.lobbyBus = new MqttTopic(P2P_LOBBY_TOPIC);
    // 有新的大厅打开（hello）：马上重发公告，让它们不用等 20 秒
    bus.onmsg = (t, txt) => {
      try {
        const o = JSON.parse(txt);
        if (o && o.v === 1 && o.t === 'hello') this.announce();
      } catch (e) {}
    };
    bus.connect().then(() => this.announce()).catch(() => {});
    this.lobbyTimer = setInterval(() => this.announce(), P2P_LOBBY_EVERY);
  }
  lobbyMsg() {
    if (this.opt.priv) return { v: 1, t: 'claim', c: this.code, k: this.nonce, ts: Date.now() };
    const n = 1 + [...this.peers.values()].filter(p => p.joined).length;
    return {
      v: 1,
      t: 'room',
      c: this.code,
      n: this.opt.name,
      h: p2pMe(this.g),
      p: n,
      m: this.opt.max,
      g: this.opt.tags,
      w: this.opt.pass ? 1 : 0,
      a: this.opt.allow,
      k: this.nonce,
      ts: Date.now()
    };
  }
  announce() {
    if (this.state !== 'open' || !this.lobbyBus || !this.lobbyBus.ready) return;
    this.lobbyBus.publish(JSON.stringify(this.lobbyMsg()));
  }
  // 玩家进出 / 改名：尽快公告一次（0.8 秒内的多次合并；也不刷屏）
  touchLobby() {
    if (this.lobbyT) return;
    this.lobbyT = setTimeout(() => {
      this.lobbyT = 0;
      this.announce();
    }, 800);
  }
  // 关房：告诉大厅这个码空出来了（bye 带 nonce，别人不会误删同名的新房间）
  bye() {
    try {
      if (this.lobbyBus && this.lobbyBus.ready) this.lobbyBus.publish(JSON.stringify({ v: 1, t: 'bye', c: this.code, k: this.nonce, ts: Date.now() }));
    } catch (e) {}
  }
  sig(id, data) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify({
      t: 'signal',
      to: id,
      data
    }));
  }
  async addPeer(id, name) {
    const p = {
      id,
      name,
      avatar: null,
      state: null,
      look: null,
      joined: false
    };
    p.link = new P2PLink(this.ice, m => this.onMsg(p, m), st => {
      if (st === 'open') this.welcome(p);
      if ((st === 'failed' || st === 'closed' || st === 'disconnected') && this.peers.get(id) === p) this.dropPeer(id, st === 'failed' ? '没连上（网络不通）' : '离开了');
    });
    const pc = p.link.make(d => this.sig(id, d));
    p.link.wire(pc.createDataChannel('game', {
      ordered: true
    }));
    this.peers.set(id, p);
    await pc.setLocalDescription(await pc.createOffer());
    // 立即发：这时还没收集到候选，客人收到后才会正常跑 STUN（见 P2PLink.flush 的注释）
    this.sig(id, {
      sdp: pc.localDescription.toJSON()
    });
    if (p.link.ice && p.link.ice.noTrickle) setTimeout(() => p.link.flush(), 5000);
    // (no answer within 30 s: let go)
    setTimeout(() => {
      if (this.peers.get(id) === p && !p.joined) this.dropPeer(id, '没连上（网络不通）');
    }, 30000);
  }
  dropPeer(id, why) {
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    this.admitted = Math.max(0, this.admitted - 1); // 这个位子空出来了
    p.link.close();
    if (p.avatar) p.avatar.dead = true;
    if (p.joined) {
      this.g.ui.message(`${p.name} ${why}`, '#FFFF55');
      this.toAll({
        t: 'chat',
        sys: true,
        text: `${p.name} ${why}`
      });
      this.touchLobby(); // 人数变了
    }
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({
      t: 'leave',
      id
    }));
  }
  toAll(o, except) {
    for (const p of this.peers.values()) if (p.joined && p !== except) p.link.send(o);
  }
  // the first message: the world (seed, settings, the host's changed chunks and its block entities), the guest's own
  // last visit, where to appear
  welcome(p) {
    const g = this.g,
      w = g.world,
      m = g.worldMeta;
    // (the host went to the Nether or the End while nobody was in: a guest would have appeared at its place there in the
    // overworld, its stand-in among the other dimension's mobs - not let in until the host is back)
    if (g.dim !== 'overworld') {
      p.link.send({
        t: 'kicked',
        reason: '房主现在不在主世界：等房主回到主世界再进来'
      });
      setTimeout(() => this.dropPeer(p.id, '没能进入'), 300);
      return;
    }
    const keys = new Set(w.savedIndex || []);
    for (const ch of w.chunks.values()) if (ch.modified) keys.add(ckey(ch.cx, ch.cz));
    let saved = (m.guests || {})[p.name.toLowerCase()] || null;
    // (left while dead: back at the spawn point, alive)
    if (saved && !(saved.health > 0)) saved = {
      ...saved,
      health: 20,
      food: 20,
      sat: 5,
      pos: [...(g.player.spawn || m.spawn || g.player.pos)]
    };
    const sp = g.player.pos;
    const bes = [...g.blockEntities].filter(([k]) => beKey(k)).map(([k, be]) => [k, JSON.parse(beJson(be) || 'null')]),
      parts = [];
    // (in parts under the connection's message size, counted in bytes: see P2PLink.maxSize)
    const lim = Math.min(p.link.maxSize(), 65536) - 4096;
    for (let i = 0, cur = [], n = 0; i <= bes.length; i++) {
      const b = i < bes.length ? p2pBytes(JSON.stringify(bes[i])) + 1 : 0;
      if (i === bes.length || cur.length && n + b > lim) {
        if (cur.length) parts.push({
          t: 'wbes',
          list: cur
        });
        cur = [];
        n = 0;
        if (i === bes.length) break;
      }
      cur.push(bes[i]);
      n += b;
    }
    const kl = [...keys];
    for (let i = 0; i < kl.length; i += 4000) parts.push({
      t: 'wkeys',
      list: kl.slice(i, i + 4000)
    });
    for (const q of parts) p.link.send(q);
    // (flat and structures: what the guest's world generates from the seed - without them a superflat host's guests
    // walked on normal terrain, feedback 11-01 20:36 / 20:38)
    p.link.send({
      t: 'welcome',
      name: m.name,
      seed: m.seed,
      gen: m.gen,
      flat: !!m.flat,
      flatClassic: !!m.flatClassic,
      structures: m.structures !== false,
      mode: g.mode === 'spectator' ? 'survival' : g.mode,
      difficulty: g.difficulty,
      hardcore: !!g.hardcore,
      time: g.worldTime,
      weather: g.weather,
      rain: g.rainTarget,
      spawn: g.player.spawn || m.spawn,
      near: [sp[0], sp[1], sp[2]],
      host: p2pMe(g),
      saved,
      sponsor: this.sponsor,
      players: [...this.peers.values()].filter(q => q.joined).map(q => q.name)
    });
    p.joined = true;
    p.avatar = new GuestAvatar(g, p, sp[0], sp[1], sp[2]);
    g.entities.push(p.avatar);
    g.ui.message(`${p.name} 加入了游戏`, '#FFFF55');
    this.toAll({
      t: 'chat',
      sys: true,
      text: `${p.name} 加入了游戏`
    }, p);
    this.touchLobby(); // 人数变了：尽快把新的人数公告到联机大厅
    Telemetry.count && Telemetry.count('p2p_guest');
  }
  // a guest's stand-in, made again when it is no longer in the world: one taken out (its tick threw 5 times running -
  // tickEntity drops those -, /kill ...) was kept, so nobody saw that guest again, mobs no longer chased it, and its
  // snapshots stayed centred where it was taken out (only what was there was sent to it)
  avatarOf(p) {
    const g = this.g,
      a = p.avatar;
    if (a && !a.dead && g.entities.includes(a)) return a;
    const at = a ? a.netPos || a.pos : g.player.pos,
      n = p.avatar = new GuestAvatar(g, p, at[0], at[1], at[2]);
    if (a) n.look = a.look;
    g.entities.push(n);
    return n;
  }
  onMsg(p, m) {
    const g = this.g;
    if (m instanceof Uint8Array || this.peers.get(p.id) !== p) return; // (a message still on its way from a guest that was let go)
    switch (m.t) {
      case 'state':
        {
          p.state = m;
          if (!p.joined || !Array.isArray(m.pos) || !m.pos.slice(0, 3).every(Number.isFinite)) return;
          const a = this.avatarOf(p);
          a.netPos = m.pos.slice(0, 3);
          a.lerpN = 2;
          if (Number.isFinite(m.yaw)) a.netYaw = a.netHead = m.yaw;
          a.netPitch = Number.isFinite(m.pitch) ? m.pitch : 0;
          a.sneaking = !!m.sneak;
          if (m.swing) a.swingT = 6;
          a.heldId = p2pItem(m.held);
          a.hand = p2pStack(m.held, m.heldx);
          a.offhand = p2pStack(m.off, m.offx);
          a.armorItems = (Array.isArray(m.armor) ? m.armor : []).map((id, i) => p2pStack(id, Array.isArray(m.armx) ? m.armx[i] : null));
          a.creative = m.mode === 'creative';
          a.spectator = m.mode === 'spectator';
          a.deadGuest = !!m.dead;
          a.flying = !!m.flying;
          a.netSwim = !!m.swim;
          if (m.look) a.look = p2pLook(m.look);
          break;
        }
      case 'chunk':
        {
          // a chunk the host's world changed: from memory (loaded) or the save
          const w = g.world,
            k = ckey(m.cx, m.cz),
            ch = w.chunks.get(k);
          // (a piece that didn't go: not the rest either - the guest's request times out, as for a reply that didn't go)
          const reply = rec => {
            for (const f of p2pFrames(m.id, rec ? p2pPackChunk(rec) : new Uint8Array(0), p.link.maxSize())) if (!p.link.send(f)) break;
          };
          if (ch && ch.modified) reply(encodeChunk(ch));else if (w.savedChunks && w.savedChunks.has(k)) reply(w.savedChunks.get(k));else DB.getChunk(w.savedStore, m.cx, m.cz).then(r => reply(r || (ch ? encodeChunk(ch) : null)), () => reply(null));
          break;
        }
      case 'b':
        for (const [x, y, z, id, meta, wl] of m.list || []) {
          if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z) || !BLOCKS[id]) continue;
          p2pBlocks.from = p;
          g.world.setBlock(x, y, z, id, meta | 0, 3);
          if (wl !== undefined) g.world.setWaterlogged(x, y, z, !!wl);
          p2pBlocks.from = null;
        }
        break;
      case 'be':
        if (beKey(m.k) && m.data && typeof m.data === 'object') {
          const be = g.blockEntities.get(m.k);
          if (be) Object.assign(be, m.data);else g.blockEntities.set(m.k, m.data);
          this.beSent.set(m.k, beJson(g.blockEntities.get(m.k)));
          this.toAll({
            t: 'be',
            k: m.k,
            data: m.data
          }, p);
        }
        break;
      case 'drop':
        if (m.stack && ITEMS[m.stack.id] && Array.isArray(m.pos)) {
          const e = g.dropItem(m.pos[0], m.pos[1], m.pos[2], fixSavedStack({
            ...m.stack
          }), m.vel);
          if (e) e.pickup = 40;
        }
        break;
      case 'pickup':
        {
          const e = g.entities.find(q => q.p2pId === m.id && !q.dead),
            a = p.avatar;
          // (an item just dropped waits its pickup delay, as for the host)
          if (!e || !a || e.pickup > 0 || Math.hypot(e.pos[0] - a.pos[0], e.pos[1] - a.pos[1], e.pos[2] - a.pos[2]) > 4) break;
          // (taken only once the give went: send no longer throws, and a stack too large for the connection, or behind
          // 8 MB still to go, was taken off the ground and lost - it stays there now)
          if (e instanceof ItemEntity && e.stack) {
            if (p.link.send({
              t: 'give',
              stack: e.stack
            })) {
              e.dead = true;
              Sound.ev && Sound.ev('entity.item.pickup', e.pos, 0.2, 1.5);
            }
          } else if (e instanceof ExperienceOrb) {
            if (p.link.send({
              t: 'xp',
              n: e.value || e.v || 1
            })) e.dead = true;
          }
          break;
        }
      case 'hit':
        {
          const e = g.entities.find(q => q.p2pId === m.id && !q.dead);
          if (e && e.hurt && typeof m.dmg === 'number' && m.dmg > 0 && m.dmg < 100) e.hurt(m.dmg, {
            type: 'player',
            attacker: p.avatar,
            player: true,
            kb: m.kb
          });
          break;
        }
      case 'chat':
        {
          const t = String(m.text || '').slice(0, 256);
          if (!t) break;
          g.ui.message(`<${p.name}> ${t}`);
          this.toAll({
            t: 'chat',
            name: p.name,
            text: t
          }, p);
          break;
        }
      case 'mark':
        if (Array.isArray(m.pos)) {
          Marks.add(p.name, m.pos.map(v => v | 0));
          g.ui.message(`${p.name} 标记了一个位置`, '#FFD24A');
          this.toAll({
            t: 'mark',
            name: p.name,
            pos: m.pos
          }, p);
        }
        break;
      case 'pstate':
        {
          const M = g.worldMeta;
          if (M && m.data) {
            (M.guests || (M.guests = {}))[p.name.toLowerCase()] = m.data;
          }
          break;
        }
    }
  }
  // every tick: block changes out; every other tick: what each guest sees; every half second: block entities that changed
  tick() {
    const g = this.g;
    if (!this.peers.size) {
      this.blocks.length = 0;
      return;
    }
    if (this.blocks.length) {
      const list = this.blocks.splice(0);
      for (const p of this.peers.values()) if (p.joined) p2pSendList(p.link, 'B', list);
    }
    // (a snapshot is the latest state: none while the guest's connection is still sending older data. They went into
    // the queue regardless, up to 8 MB - over a slow or relayed connection minutes of them, so every player and mob was
    // seen where it had been long ago, or not at all. One a second still goes: a browser whose count of what waits never
    // came down would otherwise have shown that guest nobody at all)
    if (g.tickCount % 2 === 0) for (const p of this.peers.values()) if (p.joined && p.avatar && (p.link.backlog() < 128 << 10 || g.tickCount % 20 === 0)) g.guard('p2p snapshot', () => this.sendSnapshot(p));
    if (g.tickCount % 10 === 0) {
      for (const [k, be] of g.blockEntities) {
        if (!beKey(k)) continue;
        const j = beJson(be);
        if (this.beSent.get(k) !== j) {
          this.beSent.set(k, j);
          this.toAll({
            t: 'be',
            k,
            data: JSON.parse(j)
          });
        }
      }
    }
    if (g.tickCount % 40 === 0) this.toAll({
      t: 'env',
      time: g.worldTime,
      weather: g.weather,
      rain: g.rainTarget,
      difficulty: g.difficulty
    });
  }
  // a snapshot in as many messages as the connection's message size needs (all but the last say more: 1; the guest
  // puts them together). One too large for it threw, and that guest got none
  sendSnapshot(p) {
    const s = this.snapshot(p),
      j = JSON.stringify(s),
      lim = p.link.maxSize() - 256;
    if (p2pBytes(j) <= lim) {
      p.link.send(j);
      return;
    }
    const parts = [],
      cut = l => {
        if (l.length < 2 || p2pBytes(JSON.stringify(l)) <= lim) parts.push(l);else {
          const h = l.length >> 1;
          cut(l.slice(0, h));
          cut(l.slice(h));
        }
      };
    cut(s.list);
    parts.forEach((l, i) => p.link.send(i < parts.length - 1 ? {
      t: 'E',
      list: l,
      more: 1
    } : {
      t: 'E',
      list: l
    }));
  }
  // the entities near a guest: mobs, items, orbs (within 64 blocks), and the other players wherever they are (vanilla
  // tracks players out to the view distance; at 64 blocks two guests apart lost sight of each other)
  snapshot(p) {
    const g = this.g,
      a = p.avatar,
      R2 = 64 * 64,
      ents = [];
    for (const e of g.entities) {
      if (e.dead || e === a) continue;
      const dx = e.pos[0] - a.pos[0],
        dz = e.pos[2] - a.pos[2];
      if (dx * dx + dz * dz > R2 && !(e instanceof GuestAvatar)) continue;
      if (!e.p2pId) e.p2pId = this.nextEnt++;
      const r = [e.p2pId, 0, +e.pos[0].toFixed(2), +e.pos[1].toFixed(2), +e.pos[2].toFixed(2), +(e.yaw || 0).toFixed(2)];
      if (e instanceof GuestAvatar) {
        var _e$heldId, _ref;
        r[1] = 'player';
        r.push({
          name: e.name,
          look: e.look || null,
          held: (_e$heldId = e.heldId) !== null && _e$heldId !== void 0 ? _e$heldId : null,
          heldx: p2pLooks(e.hand),
          off: (_ref = e.offhand && e.offhand.id) !== null && _ref !== void 0 ? _ref : null,
          offx: p2pLooks(e.offhand),
          armor: (e.armorItems || []).map(s => s && s.id),
          armx: p2pArmx(e.armorItems || []),
          sneak: !!e.sneaking,
          swing: e.swingT > 0,
          pitch: e.netPitch || 0,
          swim: !!e.netSwim
        });
      } else if (e instanceof ItemEntity) {
        if (!e.stack) continue;
        r[1] = 'item';
        r.push({
          id: e.stack.id,
          n: e.stack.count
        });
      } else if (e instanceof ExperienceOrb) {
        r[1] = 'xp';
        r.push({
          v: e.value || e.v || 1
        });
      } else if (e instanceof Mob && e.type) {
        var _ref2, _e$bodyYaw, _e$heldId2;
        r[1] = e.type;
        r.push({
          b: +((_ref2 = (_e$bodyYaw = e.bodyYaw) !== null && _e$bodyYaw !== void 0 ? _e$bodyYaw : e.yaw) !== null && _ref2 !== void 0 ? _ref2 : 0).toFixed(2),
          h: +(e.headYaw || 0).toFixed(2),
          p: +(e.pitch || 0).toFixed(2),
          ls: +(e.limbSwing || 0).toFixed(2),
          la: +(e.limbAmt || 0).toFixed(2),
          baby: e.baby ? 1 : 0,
          sh: e.sheared ? 1 : 0,
          wc: e.woolColor || 0,
          sz: typeof e.size === 'number' ? e.size : undefined,
          fuse: e.fuse,
          ht: e.hurtTime || 0,
          dt: e.deathTime || 0,
          sw: e.swingT || 0,
          held: (_e$heldId2 = e.heldId) !== null && _e$heldId2 !== void 0 ? _e$heldId2 : e.hand && e.hand.id,
          name: e.customName,
          // (a wither's boss bar: filling while it charges, then its health - the guest's mirror has neither)
          boss: typeof Wither !== 'undefined' && e instanceof Wither ? +(e.invulT > 0 ? 1 - e.invulT / 220 : e.health / e.maxHealth).toFixed(3) : undefined
        });
      } else continue;
      ents.push(r);
    }
    // the host itself, as a player
    const hp = g.player;
    ents.push([-1, 'player', +hp.pos[0].toFixed(2), +hp.pos[1].toFixed(2), +hp.pos[2].toFixed(2), +hp.yaw.toFixed(2), {
      name: p2pMe(g),
      look: Skins.mine(g),
      held: hp.inv.held ? hp.inv.held.id : null,
      heldx: p2pLooks(hp.inv.held),
      off: hp.inv.slots[40] ? hp.inv.slots[40].id : null,
      offx: p2pLooks(hp.inv.slots[40]),
      armor: hp.inv.slots.slice(36, 40).map(s => s && s.id),
      armx: p2pArmx(hp.inv.slots.slice(36, 40)),
      sneak: !!hp.sneaking,
      swing: hp.swingT > 0,
      pitch: hp.pitch,
      swim: !!hp.swimming
    }]);
    return {
      t: 'E',
      list: ents
    };
  }
  // a block changed in the host's world (game play, not generation): to the guests, and the chunk marked changed
  onBlock(x, y, z, id, meta, wl) {
    if (this.peers.size) this.blocks.push([x, y, z, id, meta, wl]);
  }
  kick(id) {
    const p = this.peers.get(id);
    if (!p) return;
    p.link.send({
      t: 'kicked',
      reason: '房主请你离开了房间'
    });
    setTimeout(() => this.dropPeer(id, '被房主请出了房间'), 300);
  }
  close() {
    this.state = 'closed';
    clearInterval(this.lobbyTimer);
    clearTimeout(this.lobbyT);
    this.lobbyTimer = 0;
    this.lobbyT = 0;
    this.bye(); // 大厅里马上把公告撤掉（别人不用等 65 秒过期）
    try { this.lobbyBus && this.lobbyBus.close(); } catch (e) {}
    this.lobbyBus = null;
    for (const p of this.peers.values()) {
      p.link.send({
        t: 'closed'
      });
      p.link.close();
      if (p.avatar) p.avatar.dead = true;
    }
    this.peers.clear();
    try {
      this.ws && this.ws.close();
    } catch (e) {}
    if (this.g.p2pHost === this) this.g.p2pHost = null;
  }
}

// ================================== the guest ==================================
class LocalGuest {
  constructor(g, code, name, net, pass, kind) {
    this.g = g;
    this.code = code;
    this.name = name;
    this.net = !!net;
    this.pass = typeof pass === 'string' ? pass : ''; // 房间密码（只有有密码的房间才用）
    this.kind = P2P_ALLOW.includes(kind) ? kind : p2pKind(); // 本机身份类型，房主据此做准入
    this.hostKind = 'offline';
    this.reqs = new Map();
    this.nextReq = 1;
    this.mirrors = new Map();
    this.picks = new Map();
    this.beSnap = new Map();
    this.outBlocks = [];
    this.state = 'connecting';
  }
  join() {
    return new Promise((res, rej) => {
      this.res = res;
      this.rej = rej;
      const ws = this.ws = this.net ? new BusSocket(this.code, 'guest', { pass: this.pass, kind: this.kind }) : new WebSocket(p2pUrl());
      ws.onopen = () => ws.send(JSON.stringify({
        t: 'join',
        code: this.code,
        token: Account.token || undefined,
        name: this.name
      }));
      ws.onmessage = e => {
        let m;
        try {
          m = JSON.parse(e.data);
        } catch (err) {
          return;
        }
        if (m.t === 'joined') {
          this.hostName = m.host;
          this.hostKind = P2P_ALLOW.includes(m.k) ? m.k : 'offline';
          this.link = new P2PLink(m.ice, x => this.onMsg(x), st => {
            if ((st === 'failed' || st === 'closed' || st === 'disconnected') && this.state !== 'left') this.lost(st === 'failed' ? '没连上房主（网络不通：可以换个网络再试，或者让房主开服务器上的公开房间）' : '和房主的连接断开了');
          });
          const pc = this.link.make(d => ws.send(JSON.stringify({
            t: 'signal',
            data: d
          })));
          pc.ondatachannel = ev => this.link.wire(ev.channel);
          setTimeout(() => {
            if (this.state === 'connecting') this.lost('连接超时：房主的网络可能不通');
          }, 30000);
        } else if (m.t === 'signal') this.link && this.link.signal(m.data, d => ws.send(JSON.stringify({
          t: 'signal',
          data: d
        }))).catch(err => console.warn('p2p', err));else if (m.t === 'error') {
          this.state = 'left';
          clearTimeout(ws.joinTimer);
          try { ws.close(); } catch (e) {}
          const err = new Error(m.reason || '进不去这个房间');
          err.needPass = !!m.needPass; // 需要密码：界面弹密码框
          err.wrongPass = !!m.wrongPass; // 密码不对
          rej(err);
        } else if (m.t === 'closed') this.lost('房主关闭了房间');
      };
      ws.onerror = () => {
        if (this.state === 'connecting') {
          this.state = 'left';
          rej(new Error(this.net ? '连不上联机信令通道：检查一下网络再试' : '连不上信令服务器 ' + p2pUrl() + '（本地房间要用 start.bat 启动的服务）'));
        }
      };
    });
  }
  lost(why) {
    if (this.state === 'left') return;
    const was = this.state;
    this.state = 'left';
    try {
      this.link && this.link.close();
    } catch (e) {}
    try {
      this.ws && this.ws.close();
    } catch (e) {}
    const g = this.g;
    if (was === 'connecting') {
      this.rej && this.rej(new Error(why));
      return;
    }
    if (g.p2pGuest === this) {
      g.p2pGuest = null;
      g.worldMeta = null;
      g.startTitle();
      g.ui.open(new ConfirmScreen(g, '离开了本地房间', why, '返回标题画面', () => g.ui.open(new TitleScreen(g))));
    }
  }
  leave() {
    if (this.state === 'left') return;
    this.sendState(true);
    this.state = 'left';
    setTimeout(() => {
      try {
        this.link && this.link.close();
      } catch (e) {}
      try {
        this.ws && this.ws.close();
      } catch (e) {}
    }, 300);
  }
  send(o) {
    return this.link && this.link.send(o);
  }
  // the host's world, as a world of this game: its store id makes the chunk reads go to the host
  async onWelcome(m) {
    const g = this.g,
      id = 'p2p~' + this.code;
    this.meta = {
      id,
      name: m.name + '（本地房间）',
      // 本地房间沿用本机已加载的模组：不写这一项的话 loadWorld 会以为「这个世界的模组和当前不同」，
      // 于是 reloadWith([]) 把页面刷新一次——客人刚连上就掉线（2026-12-06 用户反馈的「没能进入本地房间」）
      mods: typeof Mods !== 'undefined' && Mods.active ? Mods.active.slice() : [],
      seed: String(m.seed),
      gen: m.gen || 2,
      mode: m.mode,
      flat: !!m.flat,
      ...(m.flatClassic ? {
        flatClassic: true
      } : {}),
      structures: m.structures !== false,
      difficulty: m.difficulty,
      hardcore: m.hardcore,
      cheats: false,
      time: m.time,
      weather: m.weather,
      rainTarget: m.rain,
      spawn: m.spawn,
      tutorial: -1,
      dims: {
        overworld: {
          blockEntities: Object.fromEntries(this.wbes || []),
          mobs: []
        }
      },
      player: m.saved || null,
      created: Date.now(),
      lastPlayed: Date.now()
    };
    this.keys = new Set(this.wkeys || []);
    for (const [k, be] of this.wbes || []) this.beSnap.set(k, beJson(be));
    g.p2pGuest = this;
    this.state = 'joined';
    Sound.loadPack(); // 本地房间房客：事件表 / 音频缓存和单人模式用同一份
    await g.loadWorld(id);
    // a first visit: next to the host
    if (!m.saved && m.near) {
      const p = g.player;
      p.pos = [m.near[0] + 1, m.near[1] + 0.5, m.near[2] + 1];
      p.prev = [...p.pos];
      p.spawn = m.spawn;
    }
    if (m.sponsor && m.sponsor.text) g.pendingPin = {
      text: String(m.sponsor.text).slice(0, 80),
      ms: clamp(+m.sponsor.seconds || 30, 0, 300) * 1000
    };
    g.ui.message(`已进入 ${m.host} 的本地房间` + (m.players && m.players.length ? `（还有 ${m.players.join('、')}）` : ''), '#55FF55');
    this.res && this.res();
  }
  onMsg(m) {
    const g = this.g;
    if (m instanceof Uint8Array) {
      const id = m.length >= 5 ? new DataView(m.buffer, m.byteOffset).getUint32(1) : -1,
        r = this.reqs.get(id);
      if (m[0] === 1) {
        if (r) {
          this.reqs.delete(id);
          r(m.length > 5 ? p2pUnpackChunk(m.subarray(5)) : null);
        }
      }
      // a chunk in pieces (p2pFrames): put together at the last one
      else if (m[0] === 2 && r && m.length > 6) {
        const ps = this.pieces || (this.pieces = new Map()),
          l = ps.get(id) || [];
        l.push(m.slice(6));
        if (!m[5]) {
          ps.set(id, l);
          return;
        }
        ps.delete(id);
        this.reqs.delete(id);
        const all = new Uint8Array(l.reduce((s, b) => s + b.length, 0));
        let o = 0;
        for (const b of l) {
          all.set(b, o);
          o += b.length;
        }
        // (its length as its header says, or nothing: a piece lost on the way gave a chunk of shifted blocks)
        const dv = all.length >= 12 ? new DataView(all.buffer) : null;
        r(dv && 12 + dv.getUint32(0) * 2 + dv.getUint32(4) * 2 + dv.getUint32(8) * 4 === all.length ? p2pUnpackChunk(all) : null);
      }
      return;
    }
    switch (m.t) {
      case 'wkeys':
        (this.wkeys || (this.wkeys = [])).push(...m.list);
        break;
      case 'wbes':
        (this.wbes || (this.wbes = [])).push(...m.list);
        break;
      case 'welcome':
        this.onWelcome(m).catch(e => this.lost('进入失败：' + e.message));
        break;
      case 'B':
        {
          const w = g.world;
          if (!w || g.worldMeta !== this.meta) break;
          p2pBlocks.applying++;
          try {
            for (const [x, y, z, id, meta, wl] of m.list) {
              const k = ckey(x >> 4, z >> 4);
              this.keys.add(k);
              if (w.savedIndex) w.savedIndex.add(k);
              if (w.chunks.has(k)) {
                w.setBlock(x, y, z, id, meta, 3);
                if (wl !== undefined) w.setWaterlogged(x, y, z, !!wl);
              } else if (w.savedChunks) w.savedChunks.delete(k); // (read again from the host when it loads)
            }
          } finally {
            p2pBlocks.applying--;
          }
          break;
        }
      case 'be':
        if (beKey(m.k) && m.data) {
          const be = g.blockEntities.get(m.k);
          if (be) {
            for (const k in m.data) be[k] = m.data[k];
          } else g.blockEntities.set(m.k, m.data);
          this.beSnap.set(m.k, beJson(g.blockEntities.get(m.k)));
        }
        break;
      case 'E':
        {
          if (!Array.isArray(m.list)) break;
          if (m.more) {
            (this.eParts || (this.eParts = [])).push(...m.list);
            break;
          }
          const list = this.eParts ? this.eParts.concat(m.list) : m.list;
          this.eParts = null;
          this.onEntities(list);
          break;
        }
      case 'env':
        g.worldTime = m.time;
        g.weather = m.weather;
        g.rainTarget = m.rain;
        g.difficulty = m.difficulty;
        break;
      case 'hurt':
        {
          const p = g.player;
          if (!p || p.deathTime > 0) break;
          const from = m.from ? {
            pos: m.from,
            type: 'mob',
            name: m.name
          } : null;
          try {
            p.hurt(m.dmg, {
              type: m.kind === 'player' ? 'player' : m.kind || 'mob',
              attacker: from,
              entity: from
            });
          } catch (e) {
            p.hurt(m.dmg, {
              type: 'generic'
            });
          }
          break;
        }
      // what didn't fit goes back to the host's world (inv.add returns the count left: the old check, left.count, was
      // never true - the rest was lost); an item this game doesn't have goes back whole
      case 'give':
        {
          if (!m.stack || typeof m.stack !== 'object') break;
          const st = knownStack({
              ...m.stack
            }, g, 'p2p give'),
            left = st ? g.player.inv.add(st) : m.stack.count | 0;
          if (st && left < st.count) Sound.ev && Sound.ev('entity.item.pickup', null, 0.2, 1.5);
          if (left > 0) this.send({
            t: 'drop',
            stack: {
              ...(st || m.stack),
              count: left
            },
            pos: g.player.pos.slice(0, 3)
          });
          break;
        }
      case 'xp':
        g.addXp(m.n | 0);
        Sound.ev && Sound.ev('entity.experience_orb.pickup', null, 0.1, 1);
        break;
      case 'chat':
        g.ui.message(m.sys ? m.text : `<${m.name}> ${m.text}`, m.sys ? '#FFFF55' : '#FFFFFF');
        break;
      case 'mark':
        Marks.add(String(m.name).slice(0, 16), (m.pos || []).map(v => v | 0));
        g.ui.message(`${m.name} 标记了一个位置`, '#FFD24A');
        break;
      case 'kicked':
        this.lost(m.reason || '房主请你离开了房间');
        break;
      case 'closed':
        this.lost('房主关闭了房间');
        break;
    }
  }
  // the host's entities, as mirrors: made, moved, removed
  onEntities(list) {
    const g = this.g,
      seen = new Set(),
      live = new Set(g.entities);
    for (const r of list) {
      if (!Array.isArray(r)) continue;
      const [id, type, x, y, z, yaw, d] = r;
      if (![x, y, z].every(Number.isFinite) || type === 'player' && !(d && typeof d === 'object')) continue;
      // (a dropped item as this game has it, or not at all: the mirror's stack was taken as sent, with no check -
      // an item of a newer version threw wherever it was drawn or read)
      const st = type === 'item' ? d && knownStack({
        id: d.id,
        count: d.n || 1,
        dmg: 0
      }, g, 'p2p item') : null;
      if (type === 'item' && !st) continue;
      seen.add(id);
      let e = this.mirrors.get(id);
      // a mirror no longer in the world (its tick threw 5 times running - tickEntity drops those -, or it finished
      // dying): made again. It was kept and moved, never drawn - a player seen once and then never again
      if (e && (e.dead || !live.has(e) || e.mirrorType !== type)) {
        if (e.mirrorType === type && e.deathTime > 0 && d && d.dt) continue;
        e.dead = true;
        e = null;
      }
      if (!e) {
        if (type === 'player') e = new NetPlayer(g, x, y, z, d.name);else if (type === 'item') {
          e = new ItemEntity(g, x, y, z, st, [0, 0, 0]);
          e.tick = netItemTick;
          e.pickup = 1e9;
        } else if (type === 'xp') {
          e = new ExperienceOrb(g, x, y, z, d.v || 1);
          e.tick = netItemTick;
        } else {
          try {
            e = createMob(g, type, x, y, z);
          } catch (err) {
            e = null;
          }
          if (!e) continue;
        }
        e.p2pMirror = true;
        e.p2pId = id;
        e.mirrorType = type;
        e.remote = true;
        e.alwaysTick = true;
        e.persistent = false;
        if (type !== 'item' && type !== 'xp') e.tick = netEntityTick;
        e.netPos = [x, y, z];
        e.lerpN = 0;
        e.netYaw = e.yaw = e.bodyYaw = e.prevBodyYaw = yaw;
        // hitting a mirror hits the host's mob
        if (type !== 'item' && type !== 'xp') e.hurt = (dmg, src) => {
          if (type === 'player') return false;
          const p = g.player,
            k = [e.pos[0] - p.pos[0], e.pos[2] - p.pos[2]];
          this.send({
            t: 'hit',
            id,
            dmg,
            kb: k
          });
          e.hurtTime = 10;
          return true;
        };
        g.entities.push(e);
        this.mirrors.set(id, e);
      }
      e.netPos = [x, y, z];
      e.lerpN = 3;
      e.netYaw = yaw;
      if (type === 'player') {
        e.name = String(d.name || '?').slice(0, 32);
        e.look = p2pLook(d.look);
        e.heldId = p2pItem(d.held);
        e.hand = p2pStack(d.held, d.heldx);
        e.offhand = p2pStack(d.off, d.offx);
        e.armorItems = (Array.isArray(d.armor) ? d.armor : []).map((i, k) => p2pStack(i, Array.isArray(d.armx) ? d.armx[k] : null));
        e.sneaking = d.sneak;
        if (d.swing && !(e.swingT > 0)) e.swingT = 6;
        e.netPitch = d.pitch;
        e.netHead = yaw;
        e.netSwim = d.swim;
      } else if (d && type !== 'item' && type !== 'xp') {
        e.netHead = yaw + (d.h || 0);
        e.netPitch = d.p;
        e.limbSwing = d.ls;
        e.limbAmt = d.la;
        e.prevLimb = d.ls;
        if (d.baby) e.baby = true;
        e.sheared = !!d.sh;
        e.woolColor = d.wc;
        if (d.sz !== undefined) e.size = d.sz;
        if (d.fuse !== undefined) e.fuse = d.fuse;
        if (d.ht > (e.hurtTime || 0)) e.hurtTime = d.ht;
        if (d.dt && !e.deathTime) e.deathTime = 1;
        if (d.sw) e.swingT = d.sw;
        e.heldId = p2pItem(d.held);
        if (d.name) e.customName = d.name;
        if (Number.isFinite(d.boss)) e.bossProg = d.boss;
      } else if (type === 'item' && (!e.stack || e.stack.id !== st.id || e.stack.count !== st.count)) e.stack = st;
    }
    for (const [id, e] of this.mirrors) if (!seen.has(id)) {
      if (!(e.deathTime > 0)) e.dead = true;
      this.mirrors.delete(id);
      this.picks.delete(id);
    }
  }
  // this player, ten times a second
  sendState(final) {
    const g = this.g,
      p = g.player;
    if (!p) return;
    this.send({
      t: 'state',
      pos: p.pos.map(v => +v.toFixed(2)),
      yaw: +p.yaw.toFixed(3),
      pitch: +p.pitch.toFixed(3),
      sneak: !!p.sneaking,
      swing: p.swingT > 0,
      held: p.inv.held ? p.inv.held.id : null,
      heldx: p2pLooks(p.inv.held),
      off: p.inv.slots[40] ? p.inv.slots[40].id : null,
      offx: p2pLooks(p.inv.slots[40]),
      armor: p.inv.slots.slice(36, 40).map(s => s && s.id),
      armx: p2pArmx(p.inv.slots.slice(36, 40)),
      mode: g.mode,
      dead: p.deathTime > 0,
      flying: !!p.flying,
      swim: !!p.swimming,
      look: Skins.mine(g)
    });
    if (final || g.tickCount % 200 === 0) this.send({
      t: 'pstate',
      data: {
        pos: [...p.pos],
        yaw: p.yaw,
        pitch: p.pitch,
        health: p.health,
        food: p.food,
        sat: p.saturation,
        xp: p.xp,
        inv: p.inv.slots,
        sel: p.inv.sel,
        flying: p.flying,
        effects: []
      }
    });
  }
  // the guest's own tick: the player and the mirrors; the host simulates the world
  tick() {
    const g = this.g,
      p = g.player;
    // (each part on its own: a throw in one skipped the rest of the tick - the dead mirrors stayed in the world, as
    // game.js's tick returns before its own clean-up for a guest)
    if (g.tickCount % 2 === 0) g.guard('p2p state', () => this.sendState());
    for (const e of g.entities) if (!e.dead) g.tickEntity(e);
    g.entities = g.entities.filter(e => !e.dead);
    g.guard('particles', () => g.particles.tick());
    if (g.dim === 'overworld' && g.weather > 0.2 && g.tickCount % 2 === 0) g.guard('rain', () => g.rainParticles());
    // items and orbs within reach: asked for (the host gives them if they are still there); an item only with room for
    // it (vanilla: a full inventory leaves it on the ground - asked for anyway it came, went back, and came again)
    const fits = st => {
      const ms = maxStack(st.id);
      for (let i = 0; i < 36; i++) {
        const s = p.inv.slots[i];
        if (!s || sameKind(s, st) && s.count < ms && !ITEMS[s.id].durability) return true;
      }
      return false;
    };
    for (const [id, e] of this.mirrors) {
      if (!(e instanceof ItemEntity || e instanceof ExperienceOrb) || e.dead || p.deathTime > 0 || g.mode === 'spectator') continue;
      if (Math.hypot(e.pos[0] - p.pos[0], e.pos[1] + 0.25 - (p.pos[1] + 0.9), e.pos[2] - p.pos[2]) > 1.6) continue;
      if (e instanceof ItemEntity && !(e.stack && ITEMS[e.stack.id] && fits(e.stack))) continue;
      const t = this.picks.get(id) || 0;
      if (performance.now() - t < 600) continue;
      this.picks.set(id, performance.now());
      this.send({
        t: 'pickup',
        id
      });
    }
    if (this.outBlocks.length && this.link) p2pSendList(this.link, 'b', this.outBlocks.splice(0));
    // block entities this player changed (a chest it put things in): to the host
    if (g.tickCount % 10 === 0) for (const [k, be] of g.blockEntities) {
      if (!beKey(k)) continue;
      const j = beJson(be);
      if (this.beSnap.get(k) !== j) {
        this.beSnap.set(k, j);
        this.send({
          t: 'be',
          k,
          data: JSON.parse(j)
        });
      }
    }
  }
  // a chunk the host's world changed: read from the host
  requestChunk(cx, cz) {
    return new Promise(res => {
      const id = this.nextReq++;
      this.reqs.set(id, res);
      if (!this.send({
        t: 'chunk',
        id,
        cx,
        cz
      })) {
        this.reqs.delete(id);
        res(null);
      }
      setTimeout(() => {
        if (this.reqs.has(id)) {
          this.reqs.delete(id);
          if (this.pieces) this.pieces.delete(id);
          res(null);
        }
      }, 20000); // (with the pieces that came)
    });
  }
}

// ---- the game around them ----
(() => {
  // the guest's world lives in the host: its store reads go there, nothing of it is saved here
  const isP2P = id => typeof id === 'string' && id.startsWith('p2p~');
  const gw = DB.getWorld.bind(DB),
    pw = DB.putWorld.bind(DB),
    pc = DB.putChunks.bind(DB),
    gc = DB.getChunk.bind(DB),
    ck = DB.chunkKeys.bind(DB);
  DB.getWorld = id => isP2P(id) ? Promise.resolve(game.p2pGuest && game.p2pGuest.meta) : gw(id);
  DB.putWorld = w => isP2P(w && w.id) ? Promise.resolve() : pw(w);
  DB.putChunks = (id, list) => isP2P(id) ? Promise.resolve() : pc(id, list);
  DB.chunkKeys = id => {
    if (!isP2P(id)) return ck(id);
    const G = game.p2pGuest,
      out = new Set();
    if (G && !id.includes('~nether') && !/~end$/.test(id.replace(/^p2p~/, ''))) for (const k of G.keys) out.add(k);
    return Promise.resolve(out);
  };
  DB.getChunk = (id, cx, cz) => isP2P(id) ? game.p2pGuest ? game.p2pGuest.requestChunk(cx, cz) : Promise.resolve(undefined) : gc(id, cx, cz);
  // block changes: the host's go to the guests; the guest's to the host (unless they came from there)
  const sb = World.prototype.setBlock,
    sm = World.prototype.setMeta,
    swl = World.prototype.setWaterlogged;
  const relay = (w, x, y, z) => {
    const g = typeof game !== 'undefined' && game;
    if (!g || g.world !== w) return;
    const id = w.getBlock(x, y, z),
      meta = w.getMeta(x, y, z),
      wl = w.isWaterlogged(x, y, z) ? 1 : 0;
    if (g.p2pHost) g.p2pHost.onBlock(x, y, z, id, meta, wl);else if (g.p2pGuest && !p2pBlocks.applying && g.p2pGuest.state === 'joined') g.p2pGuest.outBlocks.push([x, y, z, id, meta, wl]);
  };
  World.prototype.setBlock = function (x, y, z, ...a) {
    const r = sb.call(this, x, y, z, ...a);
    if (r !== false) relay(this, x, y, z);
    return r;
  };
  World.prototype.setMeta = function (x, y, z, meta) {
    const before = this.getMeta(x, y, z);
    const r = sm.call(this, x, y, z, meta);
    if (before !== meta) relay(this, x, y, z);
    return r;
  };
  World.prototype.setWaterlogged = function (x, y, z, v) {
    const r = swl.call(this, x, y, z, v);
    relay(this, x, y, z);
    return r;
  };
  // a guest's dropped items land in the host's world (anyone may pick them up)
  const di = Game.prototype.dropItem;
  Game.prototype.dropItem = function (x, y, z, stack, vel) {
    if (this.p2pGuest && this.p2pGuest.state === 'joined' && stack && stack.count > 0) {
      this.p2pGuest.send({
        t: 'drop',
        stack: {
          ...stack
        },
        pos: [x, y, z],
        vel
      });
      return null;
    }
    return di.call(this, x, y, z, stack, vel);
  };
  // the host's hostile mobs: each one's tick sees its nearest player as "the player" (who it chases, hits, and whose
  // distance keeps it from despawning)
  const te = Game.prototype.tickEntity;
  Game.prototype.tickEntity = function (e) {
    const H = this.p2pHost;
    if (!H || !H.peers.size || !(e instanceof Mob) || e instanceof GuestAvatar || !(e.T && e.T.hostile)) return te.call(this, e);
    let best = this.player,
      bd = e.distTo(this.player);
    for (const p of H.peers.values()) {
      const a = p.avatar;
      if (a && !a.dead && !a.deadGuest && !a.creative && !a.spectator) {
        const d = e.distTo(a);
        if (d < bd) {
          bd = d;
          best = a;
        }
      }
    }
    if (best === this.player) return te.call(this, e);
    const hp = this.player;
    this.player = best;
    try {
      return te.call(this, e);
    } finally {
      this.player = hp;
    }
  };
  // while a room is open nothing pauses the world (the others go on playing). For the tick the screen's pauses is an
  // own property false, put back as it was after: a screen whose pauses is a getter only (物品图鉴) can't be assigned -
  // the throw skipped the whole tick, so the host's world stood still for everyone while it was open (telemetry
  // 11-02/03: 94 devices, 21,464 times; iOS 'Attempted to assign to readonly property', 18)
  const tick = Game.prototype.tick;
  Game.prototype.tick = function () {
    const sc = this.ui && this.ui.screen,
      hold = sc && sc.pauses && (this.p2pHost || this.p2pGuest);
    const own = hold ? Object.getOwnPropertyDescriptor(sc, 'pauses') : null;
    if (hold) try {
      Object.defineProperty(sc, 'pauses', {
        value: false,
        writable: true,
        configurable: true
      });
    } catch (e) {}
    try {
      tick.call(this);
    } finally {
      if (hold) try {
        if (own) Object.defineProperty(sc, 'pauses', own);else delete sc.pauses;
      } catch (e) {}
    }
    if (this.p2pHost && this.state === 'play') this.guard('p2p host', () => this.p2pHost.tick());
  };
  // chat: a guest's goes to the host; the host's (not commands) to the guests
  const rc = runCommand;
  runCommand = function (g, text) {
    if (g.p2pGuest) {
      if (text.startsWith('/')) {
        g.ui.message('本地房间里客人不能用命令', '#FF5555');
        return;
      }
      g.ui.message(`<${g.p2pGuest.name}> ${text}`);
      g.p2pGuest.send({
        t: 'chat',
        text
      });
      return;
    }
    if (g.p2pHost && !text.startsWith('/')) {
      const n = p2pMe(g);
      g.ui.message(`<${n}> ${text}`);
      g.p2pHost.toAll({
        t: 'chat',
        name: n,
        text
      });
      return;
    }
    return rc(g, text);
  };
  // markers in a local room go through the host
  const mp = Marks.place;
  Marks.place = function (g) {
    if (g.p2pGuest || g.p2pHost) {
      const t = g.target,
        pos = t ? [...t.pos] : g.player.pos.map(Math.floor),
        me = g.p2pGuest ? g.p2pGuest.name : p2pMe(g);
      if (g.p2pGuest) g.p2pGuest.send({
        t: 'mark',
        pos
      });else g.p2pHost.toAll({
        t: 'mark',
        name: me,
        pos
      });
      Marks.add(me, pos, '#55FF55');
      return;
    }
    return mp.call(this, g);
  };
  // other dimensions: guests stay in the overworld, and the host stays with them
  const cd = Game.prototype.changeDimension;
  Game.prototype.changeDimension = function (...a) {
    if (this.p2pGuest) {
      this.ui.pinMessage('本地房间里客人暂时不能去其他维度', 3000, '#FF8080');
      return;
    }
    if (this.p2pHost && this.p2pHost.peers.size) {
      this.ui.pinMessage('房间里有朋友时不能去其他维度（先关掉本地房间）', 3000, '#FF8080');
      return;
    }
    return cd.apply(this, a);
  };
  // leaving: the host closes the room, a guest leaves it (its inventory stays with the host's world)
  const q = Game.prototype.quitToTitle;
  Game.prototype.quitToTitle = async function () {
    if (this.p2pGuest) {
      const G = this.p2pGuest;
      G.leave();
      this.p2pGuest = null;
      this.worldMeta = null;
      this.startTitle();
      return;
    }
    if (this.p2pHost) this.p2pHost.close();
    return q.call(this);
  };
  // the other players' names over their heads, as on a server (vanilla's name tags: a fixed size, faint through walls,
  // dimmed while sneaking - net.js drawNames). A local room drew none: a friend behind a hill or a wall was nowhere to
  // be found ("玩家进入不会显示模型看不到名字", "房主看不到房间成员名字和实体", feedback 11-01 / 11-02)
  const den = Game.prototype.drawEntities;
  Game.prototype.drawEntities = function (a, env) {
    const r = den.call(this, a, env);
    if ((this.p2pHost || this.p2pGuest) && !this.net && !this.ui.hideHud && this.state === 'play') try {
      NetClient.prototype.drawNames.call({
        g: this
      }, a);
    } catch (err) {
      this.reportError('name tags', err, true);
    }
    return r;
  };
  // a guest's own tick (the world is the host's): in game.js tick, where the server branch is
  // saving a guest's world does nothing here (the host keeps it)
  const sw = Game.prototype.saveWorld;
  Game.prototype.saveWorld = async function (quiet) {
    if (this.p2pGuest) {
      this.p2pGuest.sendState(true);
      return;
    }
    return sw.call(this, quiet);
  };
})();

// ================================== the screens ==================================
// 把一段文字按像素宽度折行画出来（返回下一行的 y）
const p2pDrawWrap = (c, text, x, y, maxW, color, maxY) => {
  let s = String(text);
  while (s.length && y <= maxY) {
    let n = s.length;
    while (n > 1 && Font.width(s.slice(0, n)) > maxW) n--;
    Font.draw(c, s.slice(0, n), x, y, color);
    s = s.slice(n);
    y += 10;
  }
  return y;
};

// ---- 开房间：房间名 / 密码 / 标签 / 私密 / 允许进入的身份 / 人数上限 ----
class LocalRoomScreen extends FormScreen {
  constructor(game, parent) {
    super(game, '开房间', parent);
    this.pauses = false;
    this.titleY = 4;
    this.busy = false;
    this.name = '';
    this.pass = '';
    this.usePass = false;
    this.tags = [];
    this.priv = false;
    this.allow = P2P_ALLOW.slice();
    this.max = P2P_DEFAULT_MAX;
    this.msg = '';
    this.msgBad = false;
    this.field = null;
    // 上次开房的设置（密码不记）
    try {
      const s = JSON.parse(localStorage.getItem('mcjs-room-opts') || 'null');
      if (s) {
        this.name = p2pRoomName(s.name || '');
        this.tags = p2pTags(s.tags);
        this.priv = !!s.priv;
        this.allow = p2pAllow(s.allow);
        this.max = Math.max(P2P_MIN_PLAYERS, Math.min(P2P_MAX, s.max | 0 || P2P_DEFAULT_MAX));
        this.usePass = !!s.usePass;
      }
    } catch (e) {}
    const fps = game.fps || 0,
      mem = navigator.deviceMemory || 8;
    this.weak = fps && fps < 30 || mem <= 2 || TouchDevice.kind === 'phone';
  }
  tell(text, bad) {
    this.msg = text || '';
    this.msgBad = !!bad;
  }
  layout() {
    const u = this.game.ui,
      cx = u.w / 2;
    const w0 = Math.min(340, u.w - 16),
      x0 = Math.floor(cx - w0 / 2);
    this.x0 = x0;
    this.w0 = w0;
    this.fields = {};
    this.widgets = [];
    let y = 23;
    // 房间名字 + 密码开关 + 私密开关
    this.nameY = y;
    const toggW = 74,
      privW = 84;
    const nameW = Math.max(96, w0 - toggW - privW - 8);
    this.addField('name', x0, y, nameW, '房间名字（0~16 字，留空 = 未命名房间）', 32, p2pRoomName);
    this.widgets.push({
      x: x0 + nameW + 4,
      y,
      w: toggW,
      h: 20,
      gold: this.usePass,
      label: () => this.usePass ? '密码：开' : '密码：关',
      tip: ['开房间时可以给房间加一个 1~16 位的密码；不加密码谁都能进'],
      onClick: () => {
        this.usePass = !this.usePass;
        if (!this.usePass) this.pass = '';
        this.tell('');
        this.layout();
      }
    }, {
      x: x0 + w0 - privW,
      y,
      w: privW,
      h: 20,
      gold: this.priv,
      label: () => this.priv ? '私密：是' : '私密：否',
      tip: ['私密房间不会出现在联机大厅里，只能凭房间码加入（建议同时设密码）'],
      onClick: () => {
        this.priv = !this.priv;
        this.tell('');
        this.layout();
      }
    });
    y += 24;
    if (this.usePass) {
      this.addField('pass', x0, y, Math.min(190, w0 - 110), '房间密码（1~16 位，别人加入时要输入）', 16, p2pPassFilter);
      y += 23;
    }
    // 标签（自带，多选）
    this.tagsLabelY = y;
    y += 11;
    const gap = 4,
      cols = 5,
      tw = Math.floor((w0 - gap * (cols - 1)) / cols);
    P2P_TAGS.forEach((t, i) => {
      const on = this.tags.includes(t);
      this.widgets.push({
        x: x0 + (i % cols) * (tw + gap),
        y: y + Math.floor(i / cols) * 21,
        w: tw,
        h: 20,
        gold: on,
        label: (on ? '✓ ' : '') + t,
        onClick: () => {
          this.tags = this.tags.includes(t) ? this.tags.filter(v => v !== t) : [...this.tags, t];
          this.tell('');
          this.layout();
        }
      });
    });
    y += Math.ceil(P2P_TAGS.length / cols) * 21 + 2;
    // 允许进入的身份（默认全允许，至少留一个）
    this.allowLabelY = y;
    y += 11;
    const aw = Math.floor((w0 - 8) / 3);
    P2P_KINDS.forEach((kd, i) => {
      const on = this.allow.includes(kd.k);
      this.widgets.push({
        x: x0 + i * (aw + 4),
        y,
        w: aw,
        h: 20,
        gold: on,
        label: () => (this.allow.includes(kd.k) ? '✓ ' : '') + kd.label,
        tip: ['允许「' + kd.label + '」玩家进入；至少保留一种'],
        onClick: () => this.toggleAllow(kd.k)
      });
    });
    y += 24;
    // 人数上限（含房主）
    this.widgets.push({
      slider: true,
      x: x0,
      y,
      w: w0,
      h: 20,
      value: (this.max - P2P_MIN_PLAYERS) / (P2P_MAX - P2P_MIN_PLAYERS),
      label: () => '人数上限：' + this.max + ' 人（含房主）',
      onChange: v => {
        this.max = Math.round(P2P_MIN_PLAYERS + v * (P2P_MAX - P2P_MIN_PLAYERS));
        this.tell('');
      }
    });
    y += 23;
    this.infoY = y;
    // 底部按钮
    this.widgets.push({
      x: cx - 100,
      y: u.h - 27,
      w: 98,
      h: 20,
      gold: true,
      label: () => this.busy ? '正在开房间…' : '开房间',
      enabled: !this.busy,
      onClick: () => this.submit()
    }, {
      x: cx + 2,
      y: u.h - 27,
      w: 98,
      h: 20,
      label: '返回',
      enabled: !this.busy,
      onClick: () => this.back()
    });
    if (!this.busy) {
      if (this.fields[this.field]) this.focus(this.field);else this.focus('name');
    }
  }
  toggleAllow(k) {
    if (this.allow.includes(k)) {
      if (this.allow.length <= 1) {
        this.tell('至少要允许一种玩家进入', true);
        return;
      }
      this.allow = this.allow.filter(x => x !== k);
    } else this.allow = [...this.allow, k];
    this.tell('');
    this.layout();
  }
  async submit() {
    const g = this.game;
    if (this.busy) return;
    if (this.usePass && !p2pPassOk(this.pass)) {
      this.tell('密码要 1~16 位（不能是控制字符）；不想设密码就把「密码」关掉', true);
      return;
    }
    const allow = p2pAllow(this.allow);
    if (!allow.length) {
      this.tell('至少要允许一种玩家进入', true);
      return;
    }
    this.busy = true;
    this.field = null;
    g.ui.hideInput();
    this.tell('正在联机大厅登记，分配不冲突的房间码…');
    this.layout();
    try {
      const own = await p2pAllocCode(); // 读登记表 → 选空号 → 占位；0~99999 满了就 A~z 前缀
      this.tell('房间码 ' + own.code + '，正在开房间…');
      const h = new LocalHost(g, own.code, true, {
        name: this.name,
        pass: this.usePass ? this.pass : '',
        tags: this.tags,
        priv: this.priv,
        allow,
        max: this.max
      }, own.nonce);
      await h.open();
      g.p2pHost = h;
      try {
        localStorage.setItem('mcjs-room-opts', JSON.stringify({
          name: this.name,
          tags: this.tags,
          priv: this.priv,
          allow,
          max: this.max,
          usePass: this.usePass
        }));
      } catch (e) {}
      g.ui.hideInput();
      g.ui.close();
      g.ui.message((this.priv ? '私密房间' : '房间') + '已经开好：房间码 ' + own.code + '（' + (this.priv ? '不在联机大厅显示，把房间码发给朋友' : '联机大厅里能看到，也可以把房间码发给朋友') + '）。Esc →「房间…」看在场的人、复制邀请。', '#55FF55');
      Telemetry.count && Telemetry.count('p2p_host');
    } catch (e) {
      this.busy = false;
      this.tell(e && e.message || '开房间失败', true);
      this.layout();
    }
  }
  drawExtra(ui) {
    const c = ui.ctx,
      cx = ui.w / 2;
    Font.draw(c, '标签（自带，可多选）：', this.x0, this.tagsLabelY, '#A0A0A0');
    Font.draw(c, '允许进入的玩家（默认全允许，至少留一种）：', this.x0, this.allowLabelY, '#A0A0A0');
    this.drawFields(ui);
    // 说明文字（放得下多少画多少）
    let y = this.infoY;
    const maxY = ui.h - 44;
    y = p2pDrawWrap(c, '房间码由大厅随机分配（0~99999，避让已有房间；全被占用时开头加 A~z），开好后显示。', this.x0, y, this.w0, '#A0A0A0', maxY);
    y += 1;
    y = p2pDrawWrap(c, '世界跑在你的设备上：最多 ' + P2P_MAX + ' 人（含你），可调 2~' + P2P_MAX + '。切后台 / 断网 / 关页面会把所有人断开；手机发热、卡顿常见，建议电脑 + 稳定 Wi-Fi。', this.x0, y, this.w0, '#808080', maxY);
    if (this.weak && y + 9 <= maxY) {
      y = p2pDrawWrap(c, TouchDevice.kind === 'phone' ? '在手机上开房间不太推荐：发热和后台断开都很常见（两边都要把页面放在前台）' : '你的设备现在帧率偏低，不太推荐开房间', this.x0, y + 1, this.w0, '#FF8080', maxY);
    }
    if (this.msg) Font.center(c, fitText(this.msg, ui.w - 8), cx, ui.h - 42, this.msgBad ? '#FF6060' : '#A0A0A0');
  }
  onEsc() {
    if (!this.busy) this.back();
  }
}

// ---- 本地房间（暂停菜单 → 房间…）：房间码、设置摘要、在场的人、请离开、关房 ----
class LocalRoomStatusScreen extends MenuScreen {
  constructor(game, parent) {
    super(game, '房间');
    this.parent = parent;
    this.pauses = false;
    this.titleY = 6;
    this.note = '';
  }
  get H() {
    return this.game.p2pHost;
  }
  layout() {
    const u = this.game.ui,
      cx = u.w / 2,
      w0 = Math.min(340, u.w - 16),
      x0 = Math.floor(cx - w0 / 2),
      H = this.H;
    this.x0 = x0;
    this.w0 = w0;
    this.widgets = [];
    if (H) {
      this.widgets.push({
        x: x0,
        y: 24,
        w: 104,
        h: 20,
        gold: true,
        label: '复制邀请',
        onClick: async () => {
          const txt = `来我的 Voxel 联机房间玩：房间码 ${H.code}${H.opt.name ? '（' + H.opt.name + '）' : ''}。打开「多人游戏 → 联机大厅」，在搜索框输入房间码${H.opt.pass ? '（房间有密码，记得问我）' : ''}。`;
          this.note = await copyText(txt) ? '邀请文案已复制，发给朋友吧' : '复制失败：房间码 ' + H.code;
        }
      }, {
        x: x0 + 108,
        y: 24,
        w: 104,
        h: 20,
        label: '复制房间码',
        onClick: async () => {
          this.note = await copyText(H.code) ? '房间码已复制：' + H.code : '复制失败';
        }
      }, {
        x: x0 + 216,
        y: 24,
        w: w0 - 216,
        h: 20,
        label: '关闭房间',
        onClick: () => {
          H.close();
          this.game.ui.message('房间已关闭', '#AAAAAA');
          this.game.ui.open(this.parent);
        }
      });
      // 在场的人：两列（最多 8 人时也不会挤出屏幕）
      const ps = [...H.peers.values()].filter(p => p.joined);
      const rows = [{ name: p2pMe(this.game) + '（房主）', host: true }, ...ps];
      this.rowRects = [];
      const cw = Math.floor((w0 - 8) / 2),
        rh = 20;
      rows.forEach((p, i) => {
        const col = i < 4 ? 0 : 1,
          row = i < 4 ? i : i - 4;
        const rx = x0 + col * (cw + 8),
          ry = 78 + row * rh;
        this.rowRects.push({ x: rx, y: ry, w: cw, h: 18, p });
        if (!p.host) this.widgets.push({
          x: rx + cw - 44,
          y: ry,
          w: 44,
          h: 18,
          label: '请离开',
          onClick: () => {
            H.kick(p.id);
            setTimeout(() => this.layout(), 400);
          }
        });
      });
      this.hasPeers = ps.length;
      this.peerCount = ps.length;
    } else {
      this.hasPeers = 0;
      this.peerCount = 0;
      this.rowRects = [];
    }
    this.widgets.push({
      x: cx - 100,
      y: u.h - 27,
      w: 200,
      h: 20,
      label: '完成',
      onClick: () => this.game.ui.open(this.parent)
    });
  }
  drawExtra(ui) {
    const c = ui.ctx,
      cx = ui.w / 2,
      H = this.H;
    if (!H) {
      Font.center(c, '没有开房间', cx, 50, '#A0A0A0');
      return;
    }
    const ps = this.peerCount || 0;
    Font.draw(c, fitText(`房间码 ${H.code} · ${p2pRoomTitle(H.opt)} · ${ps + 1}/${H.opt.max} 人`, this.w0), this.x0, 50, '#FFFF55');
    const flags = [];
    if (H.opt.priv) flags.push('私密（不在大厅显示）');else flags.push('公开（联机大厅可见）');
    flags.push(H.opt.pass ? '有密码' : '无密码');
    if (H.opt.tags.length) flags.push('标签：' + H.opt.tags.join(' '));
    flags.push('允许：' + H.opt.allow.map(p2pKindLabel).join('/'));
    Font.draw(c, fitText(flags.join(' · '), this.w0), this.x0, 62, '#A0A0A0');
    for (const r of this.rowRects || []) {
      c.fillStyle = 'rgba(0,0,0,0.35)';
      c.fillRect(r.x, r.y, r.w, r.h);
      Font.draw(c, fitText(r.p.name, r.w - (r.p.host ? 8 : 50)), r.x + 4, r.y + 5, r.p.host ? '#FFFF55' : '#FFFFFF');
    }
    if (!ps) Font.draw(c, '还没有人进来：把房间码发给朋友，让他们在「多人游戏 → 联机大厅」的搜索框里输入', this.x0, 88, '#A0A0A0');
    if (this.note) Font.center(c, fitText(this.note, ui.w - 8), cx, ui.h - 42, '#80FF80');
  }
  onEsc() {
    this.game.ui.open(this.parent);
  }
}

// ---- 房间密码输入（从联机大厅进有密码的房间 / 直接输房间码发现要密码时）----
class RoomPassScreen extends FormScreen {
  constructor(game, parent, code) {
    super(game, '房间密码', parent);
    this.titleY = 14;
    this.code = code;
    this.pass = '';
    this.busy = false;
  }
  layout() {
    const u = this.game.ui,
      cx = u.w / 2;
    this.fields = {};
    this.addField('pass', cx - 100, Math.floor(u.h / 2) - 6, 200, '房间密码（1~16 位）', 16, p2pPassFilter);
    this.widgets = [{
      x: cx - 100,
      y: Math.floor(u.h / 2) + 26,
      w: 98,
      h: 20,
      gold: true,
      label: () => this.busy ? '正在验证…' : '加入',
      enabled: !this.busy,
      onClick: () => this.submit()
    }, {
      x: cx + 2,
      y: Math.floor(u.h / 2) + 26,
      w: 98,
      h: 20,
      label: '取消',
      enabled: !this.busy,
      onClick: () => this.back()
    }];
    this.focus('pass');
  }
  submit() {
    if (this.busy) return;
    if (!p2pPassOk(this.pass)) {
      this.say('密码是 1~16 位', true);
      this.focus('pass');
      return;
    }
    this.busy = true;
    this.game.ui.hideInput();
    joinLocalRoom(this.game, this.code, this.parent, true, this.pass);
  }
  drawExtra(ui) {
    const c = ui.ctx,
      cx = ui.w / 2;
    Font.center(c, fitText('房间 ' + this.code + ' 需要密码', ui.w - 8), cx, Math.floor(ui.h / 2) - 40, '#FFFFFF');
    Font.center(c, fitText('输入房主设置的房间密码（1~16 位）', ui.w - 8), cx, Math.floor(ui.h / 2) - 28, '#A0A0A0');
    this.drawFields(ui);
  }
  onEsc() {
    if (!this.busy) this.back();
  }
}

(() => {
  // the pause menu: open a room (single player), or see it (hosting)
  const lay = PauseScreen.prototype.layout;
  PauseScreen.prototype.layout = function () {
    lay.call(this);
    const g = this.game;
    if (g.net || g.p2pGuest) return;
    const b = this.widgets.find(w => typeof w.label === 'function' && String(w.label()).startsWith('模式：'));
    if (!b) return;
    // (the game-mode button gives up half of its width)
    b.w = 48;
    this.widgets.push({
      x: b.x + 50,
      y: b.y,
      w: 48,
      h: 20,
      gold: !g.p2pHost,
      label: g.p2pHost ? '房间…' : '开房间',
      tip: g.p2pHost ? ['房间：房间码、设置、在场的人、关闭房间'] : ['开一个联机房间：可设密码、房间名、标签、私密、准入类型、人数上限（最多 ' + P2P_MAX + ' 人）'],
      onClick: () => onlineGate(g, () => g.ui.open(g.p2pHost ? new LocalRoomStatusScreen(g, this) : new LocalRoomScreen(g, this)), this)
    });
  };
  // 旧「房间服务」的多人游戏页（有 RoomService 时才会出现）：输入房间码也走本地房间
  const sub = MultiplayerScreen.prototype.submit;
  MultiplayerScreen.prototype.submit = async function () {
    const code = p2pCodeInput(this.code || '');
    if (code && !RoomService.base()) return joinLocalRoom(this.game, code, this, true);
    if (code && RoomService.base()) {
      try {
        const r = await fetch(p2pBase() + '/api/p2p/has?code=' + encodeURIComponent(code)).then(x => x.json());
        if (r.has) return joinLocalRoom(this.game, code, this, true);
      } catch (e) {}
    }
    return sub.call(this);
  };
  const lay2 = MultiplayerScreen.prototype.layout;
  MultiplayerScreen.prototype.layout = function () {
    lay2.call(this);
    if (this.fields.code) this.fields.code.max = 8;
    if (this.fields.code) this.fields.code.filter = v => v.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  };
})();

// 进入房间：name 来自账号角色名 / 选项里的名字；失败时按原因弹密码框或确认框。
// parent 是「返回」要回到的界面（联机大厅 / 旧的多人游戏页）
async function joinLocalRoom(g, code, parent, net, pass) {
  code = p2pCodeInput(code) || String(code || '');
  const name = p2pMe(g);
  g.ui.hideInput();
  g.ui.open(new LoadingScreen(g, '正在连接房间 ' + code + '…'));
  const G = new LocalGuest(g, code, name, net !== false, pass || '', p2pKind());
  try {
    await G.join();
  } catch (e) {
    if (e.needPass) {
      if (pass) g.ui.open(new ConfirmScreen(g, '密码不对', '这个房间的密码不正确，请重新输入。', '重新输入', () => g.ui.open(new RoomPassScreen(g, parent, code))));else g.ui.open(new RoomPassScreen(g, parent, code));
      return;
    }
    g.ui.open(new ConfirmScreen(g, '没能进入房间', e.message || '连接失败', '返回', () => g.ui.open(parent || new TitleScreen(g))));
  }
}

// ================================== 联机大厅 ==================================
// 多人游戏：最上面「联机大厅」「服务器」两个标签。联机大厅自动发现 0~99999 的房间：
// 房主把房间摘要发到大厅主题（见 LobbyFeed），这里订阅着它；「检测 xxx/100000」是把 0~99999
// 逐个对照大厅登记表 —— 公共 MQTT 没有 retained，也没法真去订阅 10 万个主题，靠的是房主公告 + 收到 hello 重发。
// 搜索：纯数字 0~99999（或 A12345 这样的前缀码）直接按码进房；其它文字按房间名 / 房主 / 码模糊搜。
// 搜索框旁边的「筛选」按标签 + 允许的账号类型（离线 / littleskin / 正版）多选筛选。
class LocalLobbyScreen extends FormScreen {
  constructor(game, parent) {
    super(game, '多人游戏', parent);
    this.titleY = 6;
    this.tab = 'lobby'; // lobby | server
    this.showFilter = false;
    this.q = '';
    this.filter = { tags: [], allow: [] };
    this.page = 0;
    this.msg = '';
    this.closed = true;
    this.feed = null;
    this.scan = { done: 0, total: P2P_CODE_MAX, active: false };
    this.scanTimer = 0;
    this.rows = [];
    this.field = null;
    this.serverRows = [];
    this.serverPage = 0;
    this.serverPages = 1;
    try {
      const s = JSON.parse(localStorage.getItem('mcjs-room-filter') || 'null');
      if (s) this.filter = { tags: p2pTags(s.tags), allow: Array.isArray(s.allow) ? s.allow.filter(k => P2P_ALLOW.includes(k)) : [] };
    } catch (e) {}
  }
  name() {
    return p2pMe(this.game);
  }
  startFeed() {
    this.closed = false;
    if (this.feed) {
      try { this.feed.stop(); } catch (e) {}
    }
    this.feed = new LobbyFeed(() => {
      if (!this.closed && this.game.ui.screen === this) this.layout();
    });
    this.feed.start();
    // 「检测」进度：每 30 ms 把 2500 个房间码对照一遍大厅登记表，约 1.2 秒走完 0~99999
    this.scan = { done: 0, total: P2P_CODE_MAX, active: true };
    clearInterval(this.scanTimer);
    this.scanTimer = setInterval(() => {
      if (this.closed) return;
      const end = Math.min(P2P_CODE_MAX, this.scan.done + 2500);
      this.scan.done = end;
      if (end >= P2P_CODE_MAX) {
        this.scan.active = false;
        clearInterval(this.scanTimer);
        this.scanTimer = 0;
      }
    }, 30);
    this.layout();
    if (this.tab === 'lobby' && !this.showFilter) this.focus('q');
  }
  close() {
    this.closed = true;
    clearInterval(this.scanTimer);
    this.scanTimer = 0;
    if (this.feed) this.feed.stop();
  }
  filterCount() {
    return this.filter.tags.length + this.filter.allow.length;
  }
  // 当前搜索词 / 筛选条件下该显示的房间（按人数多的在前，再按房间码）
  filteredRooms() {
    const f = this.filter,
      q = String(this.q || '').trim().toLowerCase(),
      codeQ = p2pCodeInput(q),
      out = [];
    if (!this.feed) return out;
    for (const r of this.feed.rooms.values()) {
      if (f.tags.length && !f.tags.some(t => r.tags.includes(t))) continue;
      if (f.allow.length && !f.allow.some(k => r.allow.includes(k))) continue;
      if (q) {
        if (codeQ) {
          if (r.code !== codeQ) continue;
        } else {
          const hay = (p2pRoomTitle(r) + ' ' + r.host + ' ' + r.code).toLowerCase();
          if (!hay.includes(q)) continue;
        }
      }
      out.push(r);
    }
    out.sort((a, b) => b.players - a.players || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    return out;
  }
  // ---- 输入框：打字时实时按名字筛选（不重新 focus，不然光标会跳）----
  focus(k) {
    if (k !== 'q') return super.focus(k);
    const u = this.game.ui,
      b = this.fields.q;
    if (!b) return;
    this.field = 'q';
    u.showInput(b.x + 4, b.y + 6, b.w - 8, 10, this.q, () => this.submit(), {
      onInput: v => {
        const nv = String(v == null ? '' : v).slice(0, 24);
        if (nv === this.q) return;
        this.q = nv;
        this.page = 0;
        this.layout();
      },
      onEsc: () => this.onEsc(),
      max: 24
    });
  }
  submit() {
    const q = String(this.q || '').trim();
    if (!q) {
      this.say('输入房间码直接进入，或输入房间名搜索', false);
      this.layout();
      return;
    }
    const code = p2pCodeInput(q);
    if (code) {
      this.enterCode(code);
      return;
    }
    const list = this.filteredRooms();
    if (list.length === 1) {
      this.enterRoom(list[0]);
      return;
    }
    this.say(list.length ? '找到 ' + list.length + ' 个房间，点一个进入' : '没有找到名字含「' + q.slice(0, 16) + '」的房间', !list.length);
    this.layout();
  }
  enterCode(code) {
    const r = this.feed && this.feed.rooms.get(code);
    if (r) {
      this.enterRoom(r);
      return;
    }
    this.say('正在按房间码 ' + code + ' 进入…', false);
    this.joinCode(code);
  }
  joinCode(code, pass) {
    const g = this.game;
    try {
      g.settings.netName = this.name();
      g.saveSettings();
    } catch (e) {}
    joinLocalRoom(g, code, this, true, pass);
  }
  enterRoom(r) {
    if (r.players >= r.max) {
      this.say('这个房间已经满了（' + r.players + '/' + r.max + '）', true);
      this.layout();
      return;
    }
    if (r.pass) {
      this.game.ui.open(new RoomPassScreen(this.game, this, r.code));
      return;
    }
    this.say('');
    this.joinCode(r.code);
  }
  // ---- 筛选 ----
  toggleFilter(list, v) {
    return list.includes(v) ? list.filter(x => x !== v) : [...list, v];
  }
  filterChanged() {
    this.page = 0;
    try { localStorage.setItem('mcjs-room-filter', JSON.stringify(this.filter)); } catch (e) {}
    this.layout();
  }
  layout() {
    if (this.closed || !this.feed) {
      this.startFeed();
      return;
    }
    const u = this.game.ui,
      cx = u.w / 2,
      g = this.game;
    const w0 = Math.min(340, u.w - 16),
      x0 = Math.floor(cx - w0 / 2);
    this.x0 = x0;
    this.w0 = w0;
    this.fields = {};
    this.widgets = [];
    this.rows = [];
    // 顶部两个标签
    this.widgets.push({
      x: cx - 102,
      y: 22,
      w: 100,
      h: 20,
      gold: this.tab === 'lobby',
      label: '联机大厅',
      tip: ['自动发现 0~99999 的联机房间；也可以按房间码 / 房间名搜索'],
      onClick: () => {
        if (this.tab === 'lobby' && !this.showFilter) return;
        this.tab = 'lobby';
        this.showFilter = false;
        this.layout();
        this.focus('q');
      }
    }, {
      x: cx + 2,
      y: 22,
      w: 100,
      h: 20,
      gold: this.tab === 'server',
      label: '服务器',
      tip: ['服务器列表：Java 原生服 / VoxelMC 网页服；可直连或添加服务器'],
      onClick: () => {
        this.tab = 'server';
        this.serverPage = 0;
        this.showFilter = false;
        this.field = null;
        g.ui.hideInput();
        this.layout();
      }
    });
    // ---- 服务器标签：服务器列表 + 直接连接 + 添加服务器 ----
    if (this.tab === 'server') {
      this.field = null;
      g.ui.hideInput();
      this.serverRows = [];
      const list = serverLoad();
      const top = 52,
        rowH = 46,
        pagerH = 20,
        bottom = u.h - 32 - pagerH;
      const n = Math.max(1, Math.floor((bottom - top) / rowH));
      this.serverPages = Math.max(1, Math.ceil(list.length / n));
      this.serverPage = clamp(this.serverPage | 0, 0, this.serverPages - 1);
      const shown = list.slice(this.serverPage * n, this.serverPage * n + n);
      shown.forEach((s, i) => {
        const ry = top + i * rowH;
        this.serverRows.push({ s, x: x0, y: ry, w: w0, h: rowH - 2 });
        this.widgets.push({
          x: x0,
          y: ry,
          w: w0 - 48,
          h: rowH - 2,
          label: '',
          tip: ['点击连接「' + s.name + '」'],
          onClick: () => serverConnect(g, s, this)
        });
        this.widgets.push({
          x: x0 + w0 - 44,
          y: ry + 11,
          w: 44,
          h: 20,
          label: '编辑',
          tip: ['修改名称、地址、网关、账号类型与资源包策略'],
          onClick: () => g.ui.open(new ServerEditScreen(g, this, s))
        });
      });
      if (this.serverPages > 1) {
        const py = u.h - 48;
        this.widgets.push({
          x: cx - 66,
          y: py,
          w: 24,
          h: 18,
          label: '<',
          enabled: this.serverPage > 0,
          onClick: () => {
            this.serverPage--;
            this.layout();
          }
        }, {
          x: cx + 42,
          y: py,
          w: 24,
          h: 18,
          label: '>',
          enabled: this.serverPage < this.serverPages - 1,
          onClick: () => {
            this.serverPage++;
            this.layout();
          }
        });
      }
      const sw = Math.floor((w0 - 8) / 3);
      this.widgets.push({
        x: x0,
        y: u.h - 27,
        w: sw,
        h: 20,
        label: '直接连接',
        tip: ['直接连接一个服务器（不经过联机大厅）'],
        onClick: () => g.ui.open(new ServerEditScreen(g, this, null, true))
      }, {
        x: x0 + sw + 4,
        y: u.h - 27,
        w: sw,
        h: 20,
        label: '添加服务器',
        gold: true,
        tip: ['自定义名称、地址、账号类型与资源包策略'],
        onClick: () => g.ui.open(new ServerEditScreen(g, this, null))
      }, {
        x: x0 + 2 * (sw + 4),
        y: u.h - 27,
        w: sw,
        h: 20,
        label: '返回',
        onClick: () => {
          g.ui.hideInput();
          this.back();
        }
      });
      return;
    }
    // 底部三个按钮
    const bw = Math.floor((w0 - 8) / 3);
    this.widgets.push({
      x: x0,
      y: u.h - 27,
      w: bw,
      h: 20,
      label: '刷新',
      tip: ['重新连接联机大厅、重新检测房间'],
      onClick: () => this.startFeed()
    }, {
      x: x0 + bw + 4,
      y: u.h - 27,
      w: bw,
      h: 20,
      label: '开房间',
      tip: ['开房间要先进入一个世界：单人游戏进入世界后按 Esc，点「开房间」'],
      onClick: () => {
        this.say('开房间要先进入一个世界：单人游戏进入世界后按 Esc，点「开房间」（可设密码、房间名、标签、私密、准入、人数）', false);
        this.layout();
      }
    }, {
      x: x0 + 2 * (bw + 4),
      y: u.h - 27,
      w: bw,
      h: 20,
      label: '返回',
      onClick: () => {
        g.ui.hideInput();
        this.back();
      }
    });
    if (this.tab !== 'lobby') {
      this.field = null;
      g.ui.hideInput();
      return;
    }
    if (this.showFilter) {
      this.field = null;
      g.ui.hideInput();
      let y = 48;
      this.filterTagsLabelY = y;
      y += 12;
      const gap = 4,
        cols = 5,
        tw = Math.floor((w0 - gap * (cols - 1)) / cols);
      P2P_TAGS.forEach((t, i) => {
        const on = this.filter.tags.includes(t);
        this.widgets.push({
          x: x0 + (i % cols) * (tw + gap),
          y: y + Math.floor(i / cols) * 22,
          w: tw,
          h: 20,
          gold: on,
          label: (on ? '✓ ' : '') + t,
          onClick: () => {
            this.filter.tags = this.toggleFilter(this.filter.tags, t);
            this.filterChanged();
          }
        });
      });
      y += Math.ceil(P2P_TAGS.length / cols) * 22 + 6;
      this.filterAllowLabelY = y;
      y += 12;
      const aw = Math.floor((w0 - 8) / 3);
      P2P_KINDS.forEach((kd, i) => {
        const on = this.filter.allow.includes(kd.k);
        this.widgets.push({
          x: x0 + i * (aw + 4),
          y,
          w: aw,
          h: 20,
          gold: on,
          label: (on ? '✓ ' : '') + kd.label,
          tip: ['只看允许「' + kd.label + '」进入的房间（可多选）'],
          onClick: () => {
            this.filter.allow = this.toggleFilter(this.filter.allow, kd.k);
            this.filterChanged();
          }
        });
      });
      y += 30;
      this.filterDoneY = y;
      // 筛选页的按钮覆盖底部的「刷新 / 开房间」：放在上一行
      this.widgets = this.widgets.filter(w => w.y !== u.h - 27);
      this.widgets.push({
        x: x0,
        y: u.h - 27,
        w: bw,
        h: 20,
        label: '清除筛选',
        onClick: () => {
          this.filter = { tags: [], allow: [] };
          this.filterChanged();
        }
      }, {
        x: x0 + bw + 4,
        y: u.h - 27,
        w: bw,
        h: 20,
        gold: true,
        label: '完成',
        onClick: () => {
          this.showFilter = false;
          this.filterChanged();
          this.focus('q');
        }
      }, {
        x: x0 + 2 * (bw + 4),
        y: u.h - 27,
        w: bw,
        h: 20,
        label: '返回',
        onClick: () => {
          this.showFilter = false;
          this.layout();
          this.focus('q');
        }
      });
      return;
    }
    // ---- 联机大厅：搜索框 + 搜索 + 筛选 ----
    const fieldW = Math.max(110, Math.min(190, w0 - 122));
    this.addField('q', x0, 54, fieldW, '搜索：房间码（纯数字直接进入）或房间名', 24, v => String(v == null ? '' : v).slice(0, 24));
    this.widgets.push({
      x: x0 + fieldW + 4,
      y: 54,
      w: 52,
      h: 20,
      gold: true,
      label: '搜索',
      tip: ['纯数字（0~99999）= 直接按房间码进房；其它文字按房间名搜索'],
      onClick: () => this.submit()
    }, {
      x: x0 + fieldW + 60,
      y: 54,
      w: Math.max(52, w0 - fieldW - 60),
      h: 20,
      gold: this.filterCount() > 0,
      label: () => this.filterCount() > 0 ? '筛选 ' + this.filterCount() : '筛选',
      tip: ['按标签、允许进入的账号类型（离线 / LittleSkin / 正版）多选筛选'],
      onClick: () => {
        this.showFilter = true;
        this.field = null;
        g.ui.hideInput();
        this.layout();
      }
    });
    // 列表（每页 n 行，每行 28 高；行底下留翻页条）
    const top = 94,
      rowH = 28,
      bottom = u.h - 32,
      list = this.filteredRooms(),
      pagerH = 22;
    let n = Math.max(1, Math.floor((bottom - top - pagerH) / rowH));
    const pages = Math.max(1, Math.ceil(list.length / n));
    this.page = clamp(this.page | 0, 0, pages - 1);
    this.pageCount = pages;
    this.listCount = list.length;
    this.rowsPerPage = n;
    list.slice(this.page * n, this.page * n + n).forEach((r, i) => {
      const ry = top + i * rowH;
      this.rows.push({ r, x: x0, y: ry, w: w0, h: rowH - 2 });
      this.widgets.push({
        x: x0,
        y: ry,
        w: w0,
        h: rowH - 2,
        label: '',
        onClick: () => this.enterRoom(r)
      });
    });
    if (pages > 1) {
      const py = top + n * rowH + 2;
      this.pager = { y: py, pages };
      this.widgets.push({
        x: cx - 60,
        y: py,
        w: 24,
        h: 18,
        label: '<',
        enabled: this.page > 0,
        onClick: () => {
          this.page--;
          this.layout();
        }
      }, {
        x: cx + 36,
        y: py,
        w: 24,
        h: 18,
        label: '>',
        enabled: this.page < pages - 1,
        onClick: () => {
          this.page++;
          this.layout();
        }
      });
    } else this.pager = null;
    if (!this.closed && this.fields.q && this.field !== 'q') this.focus('q');
  }
  drawExtra(ui) {
    const c = ui.ctx,
      cx = ui.w / 2;
    if (this.tab !== 'lobby') {
      if (!this.serverRows.length) {
        Font.center(c, '还没有服务器', cx, Math.floor(ui.h / 2) - 14, '#FFFFFF');
        Font.center(c, fitText('点下方「添加服务器」或「直接连接」', ui.w - 12), cx, Math.floor(ui.h / 2) + 8, '#A0A0A0');
      }
      if (this.serverPages > 1) Font.center(c, '第 ' + (this.serverPage + 1) + ' / ' + this.serverPages + ' 页', cx, ui.h - 43, '#A0A0A0');
      return;
    }
    if (this.showFilter) {
      Font.draw(c, '按标签筛选（可多选：显示带任一选中标签的房间）', this.x0, this.filterTagsLabelY, '#A0A0A0');
      Font.draw(c, '按允许进入的账号类型筛选（可多选）：', this.x0, this.filterAllowLabelY, '#A0A0A0');
      p2pDrawWrap(c, '提示：标签和账号类型两组是「都要满足」；同一组里选多个是「满足任意一个」。都留空 = 不筛选。', this.x0, this.filterDoneY, this.w0, '#808080', ui.h - 44);
      return;
    }
    this.drawFields(ui);
    // ---- 状态行：检测进度 xxx/100000 + 已发现房间数 ----
    const prog = this.scan.done + '/' + this.scan.total;
    const found = this.feed ? this.feed.rooms.size : 0;
    let st = '',
      col = '#FFFF55';
    if (this.feed && this.feed.state === 'error') {
      st = '状态：联机大厅连接失败（' + prog + '）· 点「刷新」重试';
      col = '#FF8080';
    } else if (this.scan.active) {
      st = '状态：检测中 ' + prog + ' · 已发现 ' + found + ' 个房间';
      col = '#FFFF55';
    } else if (this.feed && this.feed.state === 'live') {
      st = '状态：检测完成 ' + prog + ' · 发现 ' + found + ' 个房间' + (this.filterCount() ? '（筛选后 ' + this.listCount + ' 个）' : '');
      col = '#80FF80';
    } else {
      st = '状态：正在连接联机大厅 ' + prog + ' · 已发现 ' + found + ' 个房间';
      col = '#FFFF55';
    }
    Font.draw(c, fitText(st, this.w0), this.x0, 80, col);
    // ---- 列表 ----
    if (!this.rows.length) {
      const empty = this.listCount > 0 ? '' : (found && (this.q || this.filterCount()) ? '没有符合搜索 / 筛选条件的房间' : this.feed && this.feed.state === 'live' ? '还没有发现房间：进一个世界后按 Esc →「开房间」，或稍等一下' : '正在发现房间…');
      if (empty) Font.center(c, fitText(empty, ui.w - 16), cx, 118, '#A0A0A0');
    }
    // ---- 翻页 ----
    if (this.pager) {
      Font.center(c, '第 ' + (this.page + 1) + ' / ' + this.pager.pages + ' 页（共 ' + this.listCount + ' 个）', cx, this.pager.y + 5, '#A0A0A0');
    }
  }
  draw(ui) {
    super.draw(ui);
    if (this.tab === 'server') {
      const c = ui.ctx;
      for (const { s, x, y, w } of this.serverRows) {
        const label = serverTypeLabel(s),
          col = serverTypeOf(s) === 'java' ? '#55FFFF' : '#80FF80';
        Font.draw(c, label, x + w - 52 - Font.width(label), y + 5, col);
        Font.draw(c, fitText(s.name, w - 72 - Font.width(label)), x + 7, y + 5, '#FFE27A');
        const line2 = s.address + ' · ' + serverOptLabel(SERVER_ACCOUNT_OPTS, s.account) + ' · 资源包 ' + serverOptLabel(SERVER_PACK_OPTS, s.pack);
        Font.draw(c, fitText(line2, w - 12), x + 7, y + 18, '#B0B0B0');
        if (serverTypeOf(s) === 'java') Font.draw(c, s.gateway ? '经 Java 网关连接' : '未填 Java 网关（浏览器不能直连 TCP）', x + 7, y + 31, s.gateway ? '#A0A0A0' : '#FFAA55');
        else Font.draw(c, 'WebSocket 直连', x + 7, y + 31, '#A0A0A0');
      }
      return;
    }
    // 列表行的文字（按钮画完 / 悬停高亮之后再画，盖在按钮底图上）
    if (this.tab !== 'lobby' || this.showFilter) return;
    const c = ui.ctx;
    for (const { r, x, y, w } of this.rows) {
      const right = r.players + '/' + r.max + ' 人' + (r.pass ? ' · 有密码' : '');
      const name = fitText(p2pRoomTitle(r), w - Font.width(right) - 24);
      Font.draw(c, name, x + 7, y + 5, '#FFE27A');
      Font.draw(c, right, x + w - 7 - Font.width(right), y + 5, r.pass ? '#FFAA55' : '#A0A0A0');
      const line2 = '房主 ' + r.host + ' · ' + (r.tags.length ? r.tags.join(' ') : '无标签') + ' · 允许 ' + r.allow.map(p2pKindLabel).join('/');
      Font.draw(c, fitText(line2, w - 12), x + 7, y + 16, '#B0B0B0');
    }
  }
  onEsc() {
    if (this.showFilter) {
      this.showFilter = false;
      this.layout();
      this.focus('q');
      return;
    }
    this.game.ui.hideInput();
    this.back();
  }
}

// 页面关掉 / 切走时尽量把大厅里的房间公告撤掉（bye）；来不及也会在 65 秒后自然过期
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    try {
      const h = window.game && window.game.p2pHost;
      if (h && h.bye) h.bye();
    } catch (e) {}
  });
}
