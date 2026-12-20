'use strict';

// ---------------------------------------------------------------------------
// 账户 / 角色：角色选择页、LittleSkin（Yggdrasil 外置登录）与正版 Microsoft 登录。
//
// 本文件取代单机化后留下的 Account 空壳，仍保留同名的解锁接口（has() / allUnlocked() 恒 true，
// 所有旧账号界面占位类也保留），另外新增：
//   - 角色列表（可多个；离线角色 + 若干 LittleSkin / 正版角色）；选中哪个就是当前角色
//     Account.kind: 'offline' | 'littleskin' | 'premium'（供 p2p 房间准入读取）
//   - LittleSkin：邮箱（或角色名）+ 密码 → POST /api/yggdrasil/authserver/authenticate
//     → 公开档案 GET /api/yggdrasil/sessionserver/session/minecraft/profile/<uuid>
//   - 正版：Microsoft 设备代码流（login.live.com/oauth20_connect.srf → 用户在
//     https://www.microsoft.com/link 输入代码）→ Xbox Live → XSTS → login_with_xbox → profile
//   - 凭证保险箱：PBKDF2-SHA256（设备码 + 浏览器环境指纹）派生 AES-256-GCM 密钥，
//     加密后存 localStorage（mcjs-acct-vault）。密码从不落盘；只有加密后的令牌。
//   - 登录后自动获取皮肤/披风并应用到 Skins.look / Capes（id: a:ls:<uuid> / a:ms:<uuid>、
//     w:ls:<uuid>:<hash8> / w:ms:<uuid>:<hash8>，详见 skins.js / capes.js 的注释）
//   - 角色页里可以更换皮肤/披风：预览（3D）→ 上传同步（正版走 api.minecraftservices.com；
//     LittleSkin 走 Yggdrasil 标准材质上传，若该站已不提供则给出明确提示与官网入口）。
//
// 关于跨域（重要，写在代码里备查）：
//   实测 2026-12：littleskin.cn 的 Yggdrasil 接口只在响应里带 ACAO，不处理 OPTIONS 预检
//   （OPTIONS → 404），所以浏览器里带 JSON/Authorization 的请求会被 CORS 拦下；
//   login.live.com / user.auth.xboxlive.com / xsts.auth.xboxlive.com / api.minecraftservices.com /
//   sessionserver.mojang.com 也都没有给浏览器用的 CORS 头。
//   本文件因此有一个「中继」层 AuthNet：先用直连，失败（fetch 抛 TypeError）就改走
//   https://crossproxy.me/ 这类把方法/请求头/请求体原样转发的 CORS 中继；可以在
//   「角色 → 网络…」里切换 自动 / 仅直连 / 仅中继，或填自建中继地址。
//   注意：走公共中继时，密码与令牌会经过该中继，界面里有提示；介意请自建中继或切到仅直连。
// ---------------------------------------------------------------------------

const AcctUtil = {
  te: new TextEncoder(),
  td: new TextDecoder(),
  b64enc(u8) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  },
  b64dec(s) {
    const bin = atob(String(s == null ? '' : s).replace(/\s+/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
  b64text(s) {
    try {
      return this.td.decode(this.b64dec(s));
    } catch (e) {
      return '';
    }
  },
  hex(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0');
    return s;
  },
  randHex(n) {
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    return this.hex(a);
  },
  // 8 位小写 hex：给披风 URL 起一个稳定的短 id（不用于安全用途）
  fnv8(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  },
  // Mojang 的贴图地址常是 http://，https 页面里会被当成混合内容拦掉；统一改成 https
  fixUrl(u) {
    return String(u || '').replace(/^http:\/\//i, 'https://');
  },
  maskAccount(s) {
    s = String(s == null ? '' : s).trim();
    if (!s) return '';
    const at = s.indexOf('@');
    if (at > 0) {
      const a = s.slice(0, at);
      return (a.length <= 2 ? a.slice(0, 1) + '***' : a.slice(0, 2) + '***') + s.slice(at);
    }
    return s.length <= 2 ? s.slice(0, 1) + '***' : s.slice(0, 2) + '***' + s.slice(-1);
  }
};

// ---- 极简错误类型（带 code/status，方便界面给出中文提示）----
class AcctError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AcctError';
    this.code = code || '';
  }
}

// ===========================================================================
// 一、凭证保险箱：设备码 + 浏览器环境指纹 → PBKDF2 → AES-256-GCM
// ===========================================================================
// 说明（也显示在「网络…」页面里）：
//   * 设备码 = 本机首次使用时随机生成的 16 字节 ID（localStorage: mcjs-acct-device），
//     不是硬件序列号；换浏览器 / 清站点数据就是一个新设备。
//   * 密钥 = PBKDF2-SHA256(设备码 | UA | platform | language | 时区 | CPU 线程数, 随机盐, 120000 轮)
//     → AES-256-GCM。盐和 IV 一起存 localStorage，密文在 mcjs-acct-vault。
//   * 这只提高「只偷走 localStorage 里那串 token」的门槛：同一台设备上能执行 JS 的人、
//     或改了 UA/时区的人仍可能解开/解不开；不是对抗恶意扩展或 XSS 的绝对安全。
//   * 页面不是 HTTPS（WebCrypto 不可用）时不保存凭证，只在内存里用，并提示。
//   * 密码只用于登录那一次请求，从不写入任何存储。
const AcctVault = (() => {
  const VKEY = 'mcjs-acct-vault';
  const DKEY = 'mcjs-acct-device';
  const SKEY = 'mcjs-acct-salt';
  const ITER = 120000;
  let keyP = null;
  const hasSubtle = () => typeof crypto !== 'undefined' && !!crypto.subtle && typeof crypto.subtle.importKey === 'function';
  const lsGet = k => {
    try {
      return localStorage.getItem(k) || '';
    } catch (e) {
      return '';
    }
  };
  const lsSet = (k, v) => {
    try {
      localStorage.setItem(k, v);
      return true;
    } catch (e) {
      return false;
    }
  };
  const lsDel = k => {
    try {
      localStorage.removeItem(k);
    } catch (e) {}
  };
  function deviceId() {
    let d = lsGet(DKEY);
    if (!/^[0-9a-f]{32}$/.test(d)) {
      d = AcctUtil.randHex(16);
      lsSet(DKEY, d);
    }
    return d;
  }
  // 浏览器环境指纹（只用稳的项：窗口尺寸/屏幕方向变化不算）
  function env() {
    const n = navigator;
    let tz = '';
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch (e) {}
    return [deviceId(), n.userAgent || '', n.platform || '', n.language || '', tz, String(n.hardwareConcurrency || '')].join('|');
  }
  function deviceCode() {
    const d = deviceId();
    return (d.slice(0, 4) + '-' + d.slice(4, 8) + '-' + d.slice(8, 12) + '-' + d.slice(12, 16)).toUpperCase();
  }
  async function key() {
    if (keyP) return keyP;
    keyP = (async () => {
      let salt = AcctUtil.b64dec(lsGet(SKEY));
      if (!salt || salt.length < 16) {
        salt = new Uint8Array(16);
        crypto.getRandomValues(salt);
        lsSet(SKEY, AcctUtil.b64enc(salt));
      }
      const base = await crypto.subtle.importKey('raw', AcctUtil.te.encode(env()), 'PBKDF2', false, ['deriveKey']);
      return crypto.subtle.deriveKey({
        name: 'PBKDF2',
        salt,
        iterations: ITER,
        hash: 'SHA-256'
      }, base, {
        name: 'AES-GCM',
        length: 256
      }, false, ['encrypt', 'decrypt']);
    })();
    try {
      return await keyP;
    } catch (e) {
      keyP = null;
      throw e;
    }
  }
  async function save(obj) {
    if (!hasSubtle()) {
      const e = new AcctError('当前页面不是 HTTPS（或浏览器不支持 WebCrypto），无法加密保存凭证', 'nocrypto');
      throw e;
    }
    const k = await key();
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const ct = new Uint8Array(await crypto.subtle.encrypt({
      name: 'AES-GCM',
      iv
    }, k, AcctUtil.te.encode(JSON.stringify(obj))));
    const blob = {
      v: 1,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      it: ITER,
      iv: AcctUtil.b64enc(iv),
      ct: AcctUtil.b64enc(ct),
      at: Date.now()
    };
    if (!lsSet(VKEY, JSON.stringify(blob))) throw new AcctError('本机存储空间不足，凭证保存失败', 'quota');
    return true;
  }
  async function load() {
    const raw = lsGet(VKEY);
    if (!raw) return null;
    let blob;
    try {
      blob = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    if (!blob || !blob.ct || !blob.iv) return null;
    if (!hasSubtle()) throw new AcctError('当前页面不是 HTTPS，无法解密本机凭证（已保留密文）', 'nocrypto');
    const k = await key();
    try {
      const pt = await crypto.subtle.decrypt({
        name: 'AES-GCM',
        iv: AcctUtil.b64dec(blob.iv)
      }, k, AcctUtil.b64dec(blob.ct));
      return JSON.parse(AcctUtil.td.decode(pt));
    } catch (e) {
      throw new AcctError('凭证解密失败：设备环境（浏览器 / 时区 / 语言等）变了，或本地凭证被改动', 'decrypt');
    }
  }
  function clear() {
    lsDel(VKEY);
    keyP = null;
  }
  function has() {
    return !!lsGet(VKEY);
  }
  // 换一个设备码（清掉密文与盐；下次登录重新生成）
  function resetDevice() {
    lsDel(VKEY);
    lsDel(DKEY);
    lsDel(SKEY);
    keyP = null;
  }
  return {
    deviceCode,
    save,
    load,
    clear,
    has,
    resetDevice,
    hasSubtle,
    iterationCount: ITER
  };
})();

// ===========================================================================
// 二、网络层：直连优先，被 CORS 拦下时改走中继
// ===========================================================================
const AuthNet = {
  DEFAULT_RELAY: 'https://crossproxy.me/',
  lastVia: '',
  get mode() {
    try {
      return localStorage.getItem('mcjs-acct-net') || 'auto';
    } catch (e) {
      return 'auto';
    }
  },
  set mode(v) {
    try {
      localStorage.setItem('mcjs-acct-net', v);
    } catch (e) {}
  },
  get relay() {
    let s = '';
    try {
      s = localStorage.getItem('mcjs-acct-relay-url') || '';
    } catch (e) {}
    return s.trim() || this.DEFAULT_RELAY;
  },
  set relay(v) {
    try {
      if (v && String(v).trim()) localStorage.setItem('mcjs-acct-relay-url', String(v).trim());else localStorage.removeItem('mcjs-acct-relay-url');
    } catch (e) {}
  },
  // 中继地址写法：https://relay.example/  （前缀拼接）| https://relay.example/?url=  | 带 {url} 占位符
  relayTarget(url, relay) {
    relay = String(relay || this.relay).trim();
    if (relay.includes('{url}')) return relay.replace('{url}', encodeURIComponent(url));
    if (/[?&]url=$/.test(relay)) return relay + encodeURIComponent(url);
    return relay.replace(/\/+$/, '') + '/' + url;
  },
  async _fetch(target, o) {
    o = o || {};
    const timeout = o.timeout || 25000;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => {
      try {
        ctl.abort();
      } catch (e) {}
    }, timeout) : null;
    try {
      return await fetch(target, {
        method: o.method || 'GET',
        headers: o.headers || {},
        body: o.body == null ? undefined : o.body,
        signal: ctl ? ctl.signal : undefined,
        cache: 'no-store',
        credentials: 'omit'
      });
    } catch (e) {
      const err = new AcctError(e && e.name === 'AbortError' ? '请求超时（' + Math.round(timeout / 1000) + ' 秒没有响应）' : '网络请求失败', 'network');
      err.network = true;
      err.timeout = !!(e && e.name === 'AbortError');
      err.cause = e;
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
  // 返回 Response；只对「网络/CORS 失败」自动换路，HTTP 4xx/5xx 原样返回交给调用方
  async request(url, opts) {
    opts = opts || {};
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = Object.assign({
      Accept: 'application/json'
    }, opts.headers || {});
    const body = opts.body === undefined ? null : opts.body;
    const timeout = opts.timeout || 25000;
    // 这些请求几乎必然触发预检，直连会被浏览器拦下：中继优先（仅 auto 模式）
    const blocked = method !== 'GET' || !!headers.Authorization || !!headers.authorization;
    const mode = opts.forceMode || this.mode;
    const relay = opts.relay || this.relay;
    const direct = () => this._fetch(url, {
      method,
      headers,
      body,
      timeout
    });
    const viaRelay = () => this._fetch(this.relayTarget(url, relay), {
      method,
      headers,
      body,
      timeout: timeout + 15000
    });
    const attempts = [];
    if (mode === 'direct') attempts.push(['direct', direct]);
    else if (mode === 'relay') attempts.push(['relay', viaRelay]);
    else if (blocked) attempts.push(['relay', viaRelay], ['direct', direct]);else attempts.push(['direct', direct], ['relay', viaRelay]);
    let firstErr = null;
    for (let i = 0; i < attempts.length; i++) {
      const [via, fn] = attempts[i];
      try {
        const res = await fn();
        this.lastVia = via;
        try {
          res._acctVia = via;
        } catch (e) {}
        return res;
      } catch (e) {
        if (!e || !e.network) throw e;
        if (!firstErr) firstErr = e;
      }
    }
    const err = new AcctError(mode === 'direct' ? '网络请求失败：浏览器直连被跨域策略（CORS）拦下了；可以在「角色 → 网络…」里改为自动/中继' : '网络请求失败：直连和中继都不通，请检查网络连接', 'network');
    err.cause = firstErr;
    throw err;
  },
  // JSON 请求；非 2xx 抛 AcctError（带 status/data），消息尽量取服务端原文
  async json(url, opts) {
    const res = await this.request(url, opts);
    let text = '';
    try {
      text = await res.text();
    } catch (e) {}
    let data = null,
      parsed = false;
    if (text) {
      try {
        data = JSON.parse(text);
        parsed = true;
      } catch (e) {}
    }
    if (!res.ok) {
      let msg = '';
      if (data && typeof data === 'object') {
        if (data.errorMessage) msg = data.errorMessage;else if (data.error_description) msg = data.error_description;else if (typeof data.error === 'string') msg = data.error;else if (data.message) msg = data.message;
      }
      if (!msg) msg = 'HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : '');
      const err = new AcctError(String(msg).slice(0, 400), data && data.error || 'http_' + res.status);
      err.status = res.status;
      err.data = data || null;
      err.parsed = parsed;
      err.via = res._acctVia || this.lastVia;
      throw err;
    }
    return {
      data: parsed ? data : text,
      status: res.status,
      via: res._acctVia || this.lastVia,
      headers: res.headers
    };
  }
};

// ===========================================================================
// 三、LittleSkin（Yggdrasil 外置登录）
// ===========================================================================
const LS_BASE = 'https://littleskin.cn/api/yggdrasil';
const LittleSkinAuth = {
  BASE: LS_BASE,
  async authenticate(username, password) {
    const r = await AuthNet.json(LS_BASE + '/authserver/authenticate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        agent: {
          name: 'Minecraft',
          version: 1
        },
        username,
        password,
        requestUser: false
      })
    });
    return r.data || {};
  },
  async refresh(accessToken, clientToken) {
    const r = await AuthNet.json(LS_BASE + '/authserver/refresh', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        accessToken,
        clientToken: clientToken || '',
        requestUser: false
      })
    });
    return r.data || {};
  },
  async validate(accessToken, clientToken) {
    try {
      const res = await AuthNet.request(LS_BASE + '/authserver/validate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          accessToken,
          clientToken: clientToken || ''
        })
      });
      try {
        await res.text();
      } catch (e) {}
      return res.ok;
    } catch (e) {
      return false;
    }
  },
  // 公开档案：GET /sessionserver/session/minecraft/profile/<uuid>（不需要令牌）
  async profile(uuid) {
    const r = await AuthNet.json(LS_BASE + '/sessionserver/session/minecraft/profile/' + encodeURIComponent(String(uuid).replace(/-/g, '')));
    return r.data || {};
  },
  async invalidate(accessToken, clientToken) {
    try {
      await AuthNet.request(LS_BASE + '/authserver/invalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          accessToken,
          clientToken: clientToken || ''
        })
      });
    } catch (e) {}
  }
};

// ===========================================================================
// 四、正版 Microsoft 登录（设备代码流）
// ===========================================================================
// 公开客户端 id：Minecraft for Windows 10（Microsoft 官方启动器用的那个，很多启动器也用它走 live.com 设备流）
const MS_CLIENT_ID = '00000000402b5328';
const MS_SCOPE = 'service::user.auth.xboxlive.com::MBI_SSL';
const MS_XSTS_ERR = {
  2148916227: '这个 Xbox 账号已被封禁',
  2148916229: '账号受家长控制限制，无法进行在线游戏',
  2148916233: '这个微软账号还没有 Xbox 档案：请先登录 https://www.xbox.com 创建',
  2148916234: '这个微软账号还没有同意 Xbox 服务条款：请先登录 Xbox 官网同意',
  2148916235: '所在地区不支持 Xbox Live',
  2148916236: '这个微软账号需要完成年龄验证',
  2148916237: '这个账号已达到游玩时间上限',
  2148916238: '这是未成年账号，需要由家长将其加入 Microsoft 家庭组'
};
const MsAuth = {
  DEVICE_URL: 'https://login.live.com/oauth20_connect.srf',
  TOKEN_URL: 'https://login.live.com/oauth20_token.srf',
  // 1) 申请设备代码（用户在 https://www.microsoft.com/link 输入 user_code）
  async deviceCode() {
    const body = new URLSearchParams({
      scope: MS_SCOPE,
      client_id: MS_CLIENT_ID,
      response_type: 'device_code'
    }).toString();
    const r = await AuthNet.json(this.DEVICE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });
    return r.data || {};
  },
  // 2) 轮询令牌：pending / slow 时返回空，成功返回 token
  async pollToken(deviceCode) {
    const body = new URLSearchParams({
      client_id: MS_CLIENT_ID,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
    }).toString();
    try {
      const r = await AuthNet.json(this.TOKEN_URL + '?client_id=' + encodeURIComponent(MS_CLIENT_ID), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
      });
      return {
        token: r.data
      };
    } catch (e) {
      const code = e.data && e.data.error;
      if (code === 'authorization_pending') return {
        pending: true
      };
      if (code === 'slow_down') return {
        slow: true
      };
      if (code === 'expired_token') throw new AcctError('登录代码已过期，请重新获取', 'expired');
      if (code === 'authorization_declined') throw new AcctError('你在微软页面上取消了登录', 'declined');
      if (code === 'bad_verification_code') throw new AcctError('登录代码无效，请重新获取', 'bad_code');
      throw e;
    }
  },
  async refreshMs(refreshToken) {
    const body = new URLSearchParams({
      scope: MS_SCOPE,
      client_id: MS_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: refreshToken
    }).toString();
    const r = await AuthNet.json(this.TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });
    return r.data || {};
  },
  async xboxLive(msAccessToken) {
    const r = await AuthNet.json('https://user.auth.xboxlive.com/user/authenticate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        Properties: {
          AuthMethod: 'RPS',
          SiteName: 'user.auth.xboxlive.com',
          RpsTicket: 'd=' + msAccessToken
        },
        RelyingParty: 'http://auth.xboxlive.com',
        TokenType: 'JWT'
      })
    });
    const d = r.data || {};
    const xui = d.DisplayClaims && d.DisplayClaims.xui && d.DisplayClaims.xui[0] || {};
    if (!d.Token || !xui.uhs) throw new AcctError('Xbox Live 验证失败：返回内容不完整', 'xbox');
    return {
      token: d.Token,
      uhs: xui.uhs
    };
  },
  async xsts(xblToken) {
    try {
      const r = await AuthNet.json('https://xsts.auth.xboxlive.com/xsts/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          Properties: {
            SandboxId: 'RETAIL',
            UserTokens: [xblToken]
          },
          RelyingParty: 'rp://api.minecraftservices.com/',
          TokenType: 'JWT'
        })
      });
      const d = r.data || {};
      const xui = d.DisplayClaims && d.DisplayClaims.xui && d.DisplayClaims.xui[0] || {};
      if (!d.Token || !xui.uhs) throw new AcctError('XSTS 验证失败：返回内容不完整', 'xsts');
      return {
        token: d.Token,
        uhs: xui.uhs
      };
    } catch (e) {
      const xe = e && e.data && e.data.XErr;
      if (xe && MS_XSTS_ERR[xe]) throw new AcctError(MS_XSTS_ERR[xe], 'xsts');
      throw e;
    }
  },
  async loginWithXbox(uhs, xstsToken) {
    const r = await AuthNet.json('https://api.minecraftservices.com/authentication/login_with_xbox', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        identityToken: 'XBL3.0 x=' + uhs + ';' + xstsToken
      })
    });
    const d = r.data || {};
    if (!d.access_token) throw new AcctError('Minecraft 登录失败：没有拿到访问令牌', 'mc');
    return d;
  },
  async profile(mcToken) {
    try {
      const r = await AuthNet.json('https://api.minecraftservices.com/minecraft/profile', {
        headers: {
          Authorization: 'Bearer ' + mcToken
        }
      });
      return r.data || {};
    } catch (e) {
      if (e && e.status === 404) {
        const err = new AcctError('这个微软账号没有 Minecraft Java 版档案（可能还没有购买正版）', 'no_profile');
        err.status = 404;
        throw err;
      }
      throw e;
    }
  },
  // 公开档案（按 uuid）：sessionserver.mojang.com，供别人的账号皮肤/披风显示用
  async publicProfile(uuid) {
    const r = await AuthNet.json('https://sessionserver.mojang.com/session/minecraft/profile/' + encodeURIComponent(String(uuid).replace(/-/g, '')));
    return r.data || {};
  }
};

// ---- 档案 / 贴图的小工具 ----
function acctParseYggProfile(p) {
  if (!p || !p.id) throw new AcctError('档案数据不完整', 'bad_profile');
  let slim = false,
    skinUrl = null,
    capeUrl = null;
  const props = Array.isArray(p.properties) ? p.properties : [];
  const tp = props.find(x => x && x.name === 'textures');
  if (tp && tp.value) {
    let t = null;
    try {
      t = JSON.parse(AcctUtil.b64text(tp.value));
    } catch (e) {}
    const tx = t && t.textures || {};
    if (tx.SKIN && tx.SKIN.url) {
      skinUrl = AcctUtil.fixUrl(tx.SKIN.url);
      slim = !!(tx.SKIN.metadata && tx.SKIN.metadata.model === 'slim');
    }
    if (tx.CAPE && tx.CAPE.url) capeUrl = AcctUtil.fixUrl(tx.CAPE.url);
  }
  return {
    uuid: String(p.id).replace(/-/g, '').toLowerCase(),
    name: String(p.name || ''),
    skinUrl,
    slim,
    capeUrl
  };
}
function acctTexFromYgg(p) {
  const y = acctParseYggProfile(p);
  const capes = y.capeUrl ? [{
    id: 'ls-cape',
    url: y.capeUrl,
    alias: '当前披风',
    active: true
  }] : [];
  return {
    skinUrl: y.skinUrl,
    slim: y.slim,
    capeUrl: y.capeUrl,
    capeId: null,
    capes,
    at: Date.now()
  };
}
function acctTexFromMs(p) {
  const skins = Array.isArray(p.skins) ? p.skins : [];
  const act = skins.find(s => s && s.state === 'ACTIVE') || skins[0] || null;
  const capes = (Array.isArray(p.capes) ? p.capes : []).filter(c => c && c.url).map(c => ({
    id: String(c.id || ''),
    url: AcctUtil.fixUrl(c.url),
    alias: c.alias || '披风',
    active: c.state === 'ACTIVE'
  }));
  const ac = capes.find(c => c.active) || null;
  return {
    skinUrl: act ? AcctUtil.fixUrl(act.url) : null,
    slim: !!act && String(act.variant || '').toLowerCase() === 'slim',
    capeUrl: ac ? ac.url : null,
    capeId: ac ? ac.id : null,
    capes,
    at: Date.now()
  };
}
// 皮肤 / 披风的「外观 id」：skins.js / capes.js / p2p.js 都按这个格式认
const ACCT_PROV = {
  littleskin: 'ls',
  microsoft: 'ms'
};
const acctSkinId = role => 'a:' + ACCT_PROV[role.provider] + ':' + role.uuid;
const acctCapeHash = url => AcctUtil.fnv8(AcctUtil.fixUrl(url));
const acctCapeId = (prov, uuid, url) => 'w:' + prov + ':' + uuid + ':' + acctCapeHash(url);
const acctRoleCapeId = (role, url) => acctCapeId(ACCT_PROV[role.provider], role.uuid, url);
const ACCT_CAPE_RE = /^w:(ls|ms):([0-9a-f]{32}):([0-9a-f]{8})$/;
const ACCT_SKIN_RE = /^a:(ls|ms):([0-9a-f]{32})$/;
function acctParseSkinId(id) {
  const m = ACCT_SKIN_RE.exec(String(id || ''));
  return m ? {
    prov: m[1],
    uuid: m[2]
  } : null;
}
function acctParseCapeId(id) {
  const m = ACCT_CAPE_RE.exec(String(id || ''));
  return m ? {
    prov: m[1],
    uuid: m[2],
    hash: m[3]
  } : null;
}
function acctProvName(prov) {
  if (prov === 'ls') return 'littleskin';
  if (prov === 'ms') return 'microsoft';
  return '';
}

// data URL → Blob（multipart 上传用）
function acctDataUrlBlob(dataUrl) {
  const m = /^data:([^;,]*)(;base64)?,(.*)$/.exec(String(dataUrl || ''));
  if (!m) return new Blob([], {
    type: 'image/png'
  });
  const type = m[1] || 'image/png';
  if (m[2]) return new Blob([AcctUtil.b64dec(m[3])], {
    type
  });
  return new Blob([decodeURIComponent(m[3])], {
    type
  });
}
// 读一张 PNG（data URL）→ 图片元素
function acctLoadImage(dataUrl) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new AcctError('这张图片读不出来（需要 PNG）', 'image'));
    im.src = dataUrl;
  });
}
// 64×32 披风贴图：缩放到 64×32 的 canvas（旧 22×17 的按原尺寸放左上角）
async function acctCapeCanvas(dataUrl) {
  const im = await acctLoadImage(dataUrl);
  const cv = document.createElement('canvas');
  cv.width = 64;
  cv.height = 32;
  const x = cv.getContext('2d');
  x.imageSmoothingEnabled = false;
  x.clearRect(0, 0, 64, 32);
  x.drawImage(im, 0, 0, Math.min(64, im.width), Math.min(32, im.height));
  return cv;
}

// ===========================================================================
// 五、Account：角色列表、加密存取、皮肤/披风缓存与同步
// ===========================================================================
const Account = {
  // ---- 旧的解锁接口：全部开放（capes.js / cosmetics.js / companion.js 会读）----
  token: '',
  offline: true,
  gate: null,
  checking: false,
  lastCheck: 0,
  codeShown: null,
  bili: undefined,
  unlocks: {
    follow: true,
    jing: true,
    video: true,
    online: true
  },
  // ---- 新：角色状态 ----
  roles: [],
  currentId: null,
  loaded: false,
  ready: null,
  vaultError: '',
  vaultNote: '',
  _offlineName: '',
  _data: null,
  _derivedData: null,
  _skinMem: new Map(),
  _capePromises: new Map(),
  _pubProf: new Map(),
  _lastWrite: 0,
  // 旧的占位方法（别的文件还会调用；保持无副作用）
  async api() {
    throw new AcctError('账号服务已停用：现在只保留角色登录（LittleSkin / 正版）', 'removed');
  },
  took() {},
  async loginBili() {},
  async loginCode() {},
  async refresh() {},
  async update() {},
  async logout() {},
  async resetCode() {},
  async remove() {},
  chooseOffline() {},
  async loadGate() {
    return {
      requireAccount: false,
      follow: false,
      triple: false,
      videos: []
    };
  },
  pickVideo() {},
  tripleOk() {
    return true;
  },
  tripleParts() {
    return [];
  },
  has() {
    return true;
  },
  allUnlocked() {
    return true;
  },
  async checkUnlocks() {
    return true;
  },
  async ownBili() {
    return false;
  },
  applySettings() {},
  settingsChanged() {},
  start() {},
  draw() {},
  // ---------------- 状态取值（p2p.js 等读这些） ----------------
  get current() {
    const id = this.currentId;
    return id ? this.roles.find(r => r.id === id) || null : null;
  },
  get loggedIn() {
    return !!this.current;
  },
  // p2p.js 的房间准入按这个判断：'offline' | 'littleskin' | 'premium'
  get kind() {
    const c = this.current;
    if (!c) return 'offline';
    return c.provider === 'littleskin' ? 'littleskin' : 'premium';
  },
  get provider() {
    const c = this.current;
    return c ? c.provider : null;
  },
  get name() {
    const c = this.current;
    return c ? c.name : '';
  },
  // 身份识别：当前角色是正版 Microsoft 账号且名字精确匹配时为真。
  // 离线角色 / LittleSkin 同名角色都不算（装饰前缀等只认这个，不认 settings.netName）。
  isPremiumNamed(n) {
    const c = this.current;
    const want = String(n == null ? '' : n).trim().toLowerCase();
    const have = c && c.name != null ? String(c.name).trim().toLowerCase() : '';
    return !!(c && c.provider === 'microsoft' && this.kind === 'premium' && want && have === want);
  },
  get roleId() {
    const c = this.current;
    return c ? c.id : '';
  },
  get profile() {
    const c = this.current;
    return c ? {
      id: c.uuid,
      name: c.name
    } : null;
  },
  // 兼容 cosmetics.js 的 owned()：有在线角色时仍把全部装饰视为已拥有（单机化后的约定）
  get data() {
    const c = this.current;
    if (!c) return this._data || null;
    if (!this._derivedData || this._derivedData.id !== c.uuid || this._derivedData.name !== c.name) {
      const owned = typeof Cosmetics !== 'undefined' && Cosmetics && Array.isArray(Cosmetics.LIST) ? Cosmetics.LIST.map(d => d.id) : [];
      this._derivedData = {
        id: c.uuid,
        name: c.name,
        owned,
        super: false
      };
    }
    return this._derivedData;
  },
  set data(v) {
    this._data = v;
  },

  offlineName() {
    if (this._offlineName) return this._offlineName;
    const g = window.game;
    try {
      return g && g.settings ? playerName(g.settings.netName) || '' : '';
    } catch (e) {
      return '';
    }
  },
  // 标题左上角 / 选项里的按钮文字
  titleLabel() {
    const n = this.name || this.offlineName() || '玩家';
    return fitText('角色：' + n, 150);
  },

  // ---------------- 初始化：解开保险箱、恢复角色与名字 ----------------
  init() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      try {
        const v = await AcctVault.load();
        if (v && Array.isArray(v.roles)) {
          this.roles = v.roles.filter(r => r && r.id && r.uuid && r.provider);
          this.currentId = this.roles.some(r => r.id === v.current) ? v.current : null;
          this._offlineName = v.offlineName || '';
        }
      } catch (e) {
        this.vaultError = e && e.message || '凭证无法解密';
      }
      this.loaded = true;
      this.applyName();
      return this;
    })();
    return this.ready;
  },
  async save() {
    await this.init();
    const blob = {
      v: 1,
      roles: this.roles,
      current: this.currentId,
      offlineName: this._offlineName,
      at: Date.now()
    };
    try {
      await AcctVault.save(blob);
      this.vaultError = '';
      this.vaultNote = '';
      this._lastWrite = Date.now();
      return true;
    } catch (e) {
      this.vaultError = e && e.message || '凭证保存失败';
      return false;
    }
  },
  // 让 settings.netName 跟着当前角色走（nameOf(g) 在聊天 / 联机里到处都在用）
  applyName() {
    const g = window.game;
    if (!g || !g.settings) return;
    const cur = this.current;
    const next = cur ? cur.name : this._offlineName;
    if (!next) return;
    if (g.settings.netName !== next) {
      g.settings.netName = next;
      try {
        g.saveSettings && g.saveSettings();
      } catch (e) {}
    }
  },

  // ---------------- 角色增删选 ----------------
  async addRoles(roles, preferredId) {
    await this.init();
    const added = [];
    for (const r of roles) {
      if (!r || !r.provider || !r.uuid) continue;
      r.uuid = String(r.uuid).replace(/-/g, '').toLowerCase();
      r.id = r.id || (ACCT_PROV[r.provider] || 'ls') + ':' + r.uuid;
      r.addedAt = r.addedAt || Date.now();
      const i = this.roles.findIndex(x => x.id === r.id);
      if (i >= 0) this.roles[i] = Object.assign({}, this.roles[i], r);else this.roles.push(r);
      added.push(r.id);
    }
    await this.save();
    const pick = preferredId && added.includes(preferredId) ? preferredId : added[0] || null;
    if (pick) await this.selectRole(pick);
    return added;
  },
  // 选中一个角色。id 为空 / null → 离线角色（settings.netName 用离线名字）
  async selectRole(id) {
    await this.init();
    const role = id ? this.roles.find(r => r.id === id) : null;
    if (id && !role) throw new AcctError('没有这个角色', 'no_role');
    if (!this.current) {
      const g = window.game;
      if (g && g.settings) this._offlineName = playerName(g.settings.netName) || this._offlineName;
    }
    this.currentId = role ? role.id : null;
    if (role) role.lastUsedAt = Date.now();
    await this.save();
    this.applyName();
    if (role && role.tex) this.applyRoleLook(role);
    return role;
  },
  async removeRole(id) {
    await this.init();
    const i = this.roles.findIndex(r => r.id === id);
    if (i < 0) return false;
    const wasCurrent = this.currentId === id;
    this.roles.splice(i, 1);
    if (wasCurrent) {
      this.currentId = null;
      this.applyName();
      // 当前角色删除后，外观里指向它的皮肤/披风也去掉（变成默认史蒂夫）
      if (typeof Skins !== 'undefined' && Skins.look) {
        const l = Skins.look() || {};
        const np = Object.assign({}, l);
        if (ACCT_SKIN_RE.test(String(np.skin || ''))) np.skin = null;
        if (ACCT_CAPE_RE.test(String(np.cape || ''))) np.cape = null;
        Skins.setLook(np);
      }
    }
    await this.save();
    return true;
  },

  // ---------------- 皮肤 / 披风：读取、缓存 ----------------
  // 登录后 / 切角色后把当前外观设成这个角色的账号皮肤+披风（帽子、宠物、前缀保留）
  applyRoleLook(role) {
    if (!role || typeof Skins === 'undefined' || !Skins.setLook) return;
    const cur = Skins.look() || {};
    const tex = role.tex || {};
    const skin = tex.skinUrl ? acctSkinId(role) : null;
    const cape = tex.capeUrl ? acctRoleCapeId(role, tex.capeUrl) : null;
    Skins.setLook({
      skin,
      slim: skin ? !!tex.slim : false,
      cape,
      hat: cur.hat || null,
      pet: cur.pet || null,
      pre: cur.pre || null
    });
    try {
      const g = window.game;
      if (g && g.net && g.net.sendLook) g.net.sendLook();
    } catch (e) {}
  },
  // 拉一张贴图 → data URL（贴图 CDN 允许跨域；失败时再走中继）
  async fetchImageDataUrl(url) {
    url = AcctUtil.fixUrl(url);
    if (/^data:/i.test(url)) return url;
    let res = null,
      err = null;
    try {
      res = await fetch(url, {
        cache: 'force-cache',
        credentials: 'omit'
      });
    } catch (e) {
      err = e;
    }
    if (!res || !res.ok) {
      try {
        res = await AuthNet.request(url, {
          timeout: 20000
        });
      } catch (e) {
        throw new AcctError('贴图下载失败：' + (err && err.message || e.message), 'image');
      }
    }
    if (!res.ok) throw new AcctError('贴图下载失败（HTTP ' + res.status + '）', 'image');
    const buf = new Uint8Array(await res.arrayBuffer());
    return 'data:image/png;base64,' + AcctUtil.b64enc(buf);
  },
  // 别人的账号（或自己还没拉过档案时）：按 uuid 取公开档案
  async fetchPublicProfile(prov, uuid) {
    const key = prov + ':' + uuid;
    const hit = this._pubProf.get(key);
    if (hit && Date.now() - hit.at < 120000) return hit.val;
    let p;
    if (prov === 'ls') p = await LittleSkinAuth.profile(uuid);else if (prov === 'ms') p = await MsAuth.publicProfile(uuid);else throw new AcctError('未知的账号类型', 'bad_prov');
    const y = acctParseYggProfile(p);
    const capes = y.capeUrl ? [{
      id: 'public-cape',
      url: y.capeUrl,
      alias: '披风',
      active: true
    }] : [];
    const val = {
      uuid: y.uuid,
      name: y.name,
      tex: {
        skinUrl: y.skinUrl,
        slim: y.slim,
        capeUrl: y.capeUrl,
        capeId: null,
        capes,
        at: Date.now()
      }
    };
    this._pubProf.set(key, {
      at: Date.now(),
      val
    });
    return val;
  },
  // skins.js Skins.load('a:<ls|ms>:<uuid>') 调用：给出 { dataUrl, slim }
  async skinFor(id) {
    const p = acctParseSkinId(id);
    if (!p) throw new AcctError('皮肤编号不对', 'bad_skin');
    if (this._skinMem.has(id)) return this._skinMem.get(id);
    const ck = 'mcjs-acctskin-' + p.prov + '-' + p.uuid;
    let role = this.roles.find(r => r.provider === acctProvName(p.prov) && r.uuid === p.uuid);
    let tex = role && role.tex;
    if (!tex) {
      try {
        const pub = await this.fetchPublicProfile(p.prov, p.uuid);
        tex = pub.tex;
      } catch (e) {
        throw new AcctError('读不到这个账号的皮肤：' + e.message, 'skin');
      }
    }
    if (!tex || !tex.skinUrl) throw new AcctError('这个账号没有设置皮肤', 'no_skin');
    let stored = null;
    try {
      stored = JSON.parse(localStorage.getItem(ck) || 'null');
    } catch (e) {}
    if (stored && stored.dataUrl && stored.url === tex.skinUrl) {
      this._skinMem.set(id, stored);
      return stored;
    }
    const dataUrl = await this.fetchImageDataUrl(tex.skinUrl);
    const obj = {
      dataUrl,
      slim: !!tex.slim,
      url: tex.skinUrl,
      at: Date.now()
    };
    this._skinMem.set(id, obj);
    try {
      localStorage.setItem(ck, JSON.stringify(obj));
    } catch (e) {}
    return obj;
  },
  // 让一张账号披风（w:<ls|ms>:<uuid>:<hash8>）的贴图进入 Capes（capes.js 的 get(drawFlat/texKey) 用）
  async ensureCape(id) {
    if (typeof Capes === 'undefined' || !Capes.get) return null;
    if (Capes.get(id)) return Capes.get(id);
    if (this._capePromises.has(id)) return this._capePromises.get(id);
    const p = (async () => {
      let rec = null,
        prov = '',
        uuid = '';
      if (id === 'w:local:persist') {
        let d = '';
        try {
          d = localStorage.getItem('mcjs-localcape') || '';
        } catch (e) {}
        if (!d) throw new AcctError('还没有本机披风', 'no_cape');
        const cv = await acctCapeCanvas(d);
        return Capes.registerRemoteCape(id, cv, '本机披风（不同步）');
      }
      const m = acctParseCapeId(id);
      if (!m) throw new AcctError('披风编号不对', 'bad_cape');
      prov = m.prov;
      uuid = m.uuid;
      const role = this.roles.find(r => r.provider === acctProvName(prov) && r.uuid === uuid);
      if (role && role.tex) rec = (role.tex.capes || []).find(c => acctCapeId(prov, uuid, c.url) === id) || null;
      if (!rec) {
        const pub = await this.fetchPublicProfile(prov, uuid);
        rec = (pub.tex.capes || []).find(c => acctCapeId(prov, uuid, c.url) === id) || null;
      }
      if (!rec || !rec.url) throw new AcctError('这个账号没有这条披风', 'no_cape');
      const dataUrl = await this.fetchImageDataUrl(rec.url);
      const cv = await acctCapeCanvas(dataUrl);
      return Capes.registerRemoteCape(id, cv, rec.alias || '账号披风');
    })();
    this._capePromises.set(id, p);
    try {
      return await p;
    } catch (e) {
      this._capePromises.delete(id);
      throw e;
    }
  },
  // 把一个角色档案里的披风都登记进 Capes（角色页 / 皮肤披风页的缩略图要用）
  ensureRoleCapes(role) {
    const out = [];
    if (!role || !role.tex) return out;
    const prov = ACCT_PROV[role.provider];
    for (const c of role.tex.capes || []) {
      if (!c || !c.url) continue;
      const lookId = acctCapeId(prov, role.uuid, c.url);
      out.push({
        id: c.id,
        url: c.url,
        alias: c.alias || '披风',
        active: c.url === role.tex.capeUrl,
        lookId
      });
      this.ensureCape(lookId).catch(() => {});
    }
    return out;
  },

  // ---------------- 刷新档案 / 令牌 ----------------
  async ensureLittleSkinToken(role) {
    if (!role.accessToken) {
      role.expired = true;
      return false;
    }
    const ok = await LittleSkinAuth.validate(role.accessToken, role.clientToken);
    if (ok) {
      role.expired = false;
      return true;
    }
    try {
      const d = await LittleSkinAuth.refresh(role.accessToken, role.clientToken);
      if (d && d.accessToken) {
        role.accessToken = d.accessToken;
        role.clientToken = d.clientToken || role.clientToken;
        role.expired = false;
        await this.save();
        return true;
      }
    } catch (e) {}
    role.expired = true;
    return false;
  },
  async msProfile(role, force) {
    const now = Date.now();
    if (!force && role.mcAccessToken && role.mcExpiresAt && role.mcExpiresAt - now > 60000) {
      try {
        return await MsAuth.profile(role.mcAccessToken);
      } catch (e) {
        if (!e || (e.status !== 401 && e.status !== 403)) throw e;
      }
    }
    if (!role.msRefreshToken) {
      role.expired = true;
      throw new AcctError('正版登录凭证已过期，请重新添加正版角色', 'expired');
    }
    let ms;
    try {
      ms = await MsAuth.refreshMs(role.msRefreshToken);
    } catch (e) {
      role.expired = true;
      throw new AcctError('正版登录已过期（微软刷新令牌失效），请重新添加正版角色', 'expired');
    }
    if (ms.refresh_token) role.msRefreshToken = ms.refresh_token;
    const xbl = await MsAuth.xboxLive(ms.access_token);
    const xsts = await MsAuth.xsts(xbl.token);
    const mc = await MsAuth.loginWithXbox(xsts.uhs, xsts.token);
    role.mcAccessToken = mc.access_token;
    role.mcExpiresAt = Date.now() + (Number(mc.expires_in) || 86400) * 1000;
    role.expired = false;
    return await MsAuth.profile(role.mcAccessToken);
  },
  // 重新拉档案并更新 role.tex / role.name；apply=true 时套用到当前外观
  async refreshRole(role, opts) {
    opts = opts || {};
    await this.init();
    if (!role) throw new AcctError('没有角色', 'no_role');
    const old = role.tex || {};
    let tex = null,
      name = role.name;
    if (role.provider === 'littleskin') {
      // 令牌失效不影响公开档案；失败也不挡皮肤刷新
      if (role.accessToken) await this.ensureLittleSkinToken(role);
      const p = await LittleSkinAuth.profile(role.uuid);
      const y = acctParseYggProfile(p);
      tex = acctTexFromYgg(p);
      name = y.name || name;
    } else if (role.provider === 'microsoft') {
      const prof = await this.msProfile(role, !!opts.force);
      tex = acctTexFromMs(prof);
      name = prof.name || name;
    } else throw new AcctError('未知的账号类型', 'bad_prov');
    role.tex = tex;
    role.name = name;
    role.texAt = Date.now();
    if (old.skinUrl !== tex.skinUrl) {
      // 换了皮肤：丢掉旧的贴图缓存
      const sid = acctSkinId(role);
      this._skinMem.delete(sid);
      try {
        localStorage.removeItem('mcjs-acctskin-' + ACCT_PROV[role.provider] + '-' + role.uuid);
      } catch (e) {}
      if (typeof Skins !== 'undefined' && Skins.forget) Skins.forget(sid);
    }
    await this.save();
    if (this.currentId === role.id) {
      this.applyName();
      if (opts.apply !== false) {
        if (opts.apply === true) this.applyRoleLook(role);else {
          // 'keep'（页面加载后的静默刷新）：用户自己挑了预设/本地皮肤就不覆盖
          const l = typeof Skins !== 'undefined' && Skins.look ? Skins.look() || {} : {};
          if (!l.skin || String(l.skin).startsWith('a:')) this.applyRoleLook(role);
        }
      }
    }
    // 预取皮肤贴图 + 披风贴图（失败不抛：界面后面会重试）
    const sid = acctSkinId(role);
    if (tex.skinUrl) this.skinFor(sid).catch(() => {});
    this.ensureRoleCapes(role);
    return role;
  },
  async refreshCurrent(opts) {
    await this.init();
    const r = this.current;
    if (!r) throw new AcctError('当前是离线角色，没有账号可刷新', 'offline');
    return this.refreshRole(r, opts || {
      apply: true
    });
  },
  // 页面加载后悄悄刷新一下当前角色的档案（不覆盖用户自己挑的预设/本地皮肤）
  async autoRefresh() {
    await this.init();
    const r = this.current;
    if (!r) return;
    let look = {};
    try {
      look = typeof Skins !== 'undefined' && Skins.look ? Skins.look() || {} : {};
    } catch (e) {}
    const useAcct = !look.skin || String(look.skin).startsWith('a:');
    try {
      await this.refreshRole(r, {
        apply: useAcct ? 'keep' : false
      });
    } catch (e) {}
  },

  // ---------------- 上传同步：皮肤 / 披风 ----------------
  // 上传皮肤：正版走 api.minecraftservices.com；LittleSkin 走 Yggdrasil 标准材质上传
  async uploadSkin(role, dataUrl, variant) {
    await this.init();
    if (!role) throw new AcctError('没有角色', 'no_role');
    const slim = variant === 'slim';
    if (role.provider === 'microsoft') {
      await this.msProfile(role, false);
      await AuthNet.json('https://api.minecraftservices.com/minecraft/profile/skins', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + role.mcAccessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          variant: slim ? 'slim' : 'classic',
          url: dataUrl
        }),
        timeout: 45000
      });
      await this.refreshRole(role, {
        force: true,
        apply: true
      });
      return true;
    }
    // LittleSkin / Yggdrasil
    if (!role.accessToken) throw new AcctError('没有登录凭证，请重新登录 LittleSkin', 'expired');
    const form = new FormData();
    form.append('model', slim ? 'slim' : 'classic');
    form.append('file', acctDataUrlBlob(dataUrl), 'skin.png');
    try {
      await AuthNet.json(LS_BASE + '/api/user/profile/' + role.uuid + '/skin', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + role.accessToken
        },
        body: form,
        timeout: 60000
      });
    } catch (e) {
      if (e && (e.status === 404 || e.status === 405 || e.status === 501)) {
        const err = new AcctError('LittleSkin 当前的 Yggdrasil 服务没有提供材质上传接口（HTTP ' + e.status + '）', 'not_supported');
        err.status = e.status;
        throw err;
      }
      throw e;
    }
    await this.refreshRole(role, {
      force: true,
      apply: true
    });
    return true;
  },
  // 应用披风：
  //   ms: capeId（null = 不穿）→ PUT/DELETE /minecraft/profile/capes/active
  //   ls: 上传本地披风 { dataUrl } → PUT /api/user/profile/<uuid>/cape；null → DELETE
  async setCape(role, cape) {
    await this.init();
    if (!role) throw new AcctError('没有角色', 'no_role');
    if (role.provider === 'microsoft') {
      await this.msProfile(role, false);
      const base = 'https://api.minecraftservices.com/minecraft/profile/capes/active';
      if (cape && cape.id) {
        await AuthNet.json(base, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + role.mcAccessToken,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            capeId: cape.id
          })
        });
      } else {
        await AuthNet.json(base, {
          method: 'DELETE',
          headers: {
            Authorization: 'Bearer ' + role.mcAccessToken
          }
        });
      }
      await this.refreshRole(role, {
        force: true,
        apply: true
      });
      return true;
    }
    // LittleSkin
    if (!role.accessToken) throw new AcctError('没有登录凭证，请重新登录 LittleSkin', 'expired');
    const url = LS_BASE + '/api/user/profile/' + role.uuid + '/cape';
    try {
      if (cape && cape.dataUrl) {
        const form = new FormData();
        form.append('file', acctDataUrlBlob(cape.dataUrl), 'cape.png');
        await AuthNet.json(url, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + role.accessToken
          },
          body: form,
          timeout: 60000
        });
      } else {
        await AuthNet.json(url, {
          method: 'DELETE',
          headers: {
            Authorization: 'Bearer ' + role.accessToken
          }
        });
      }
    } catch (e) {
      if (e && (e.status === 404 || e.status === 405 || e.status === 501)) {
        const err = new AcctError('LittleSkin 当前的 Yggdrasil 服务没有提供材质上传接口（HTTP ' + e.status + '）', 'not_supported');
        err.status = e.status;
        throw err;
      }
      throw e;
    }
    await this.refreshRole(role, {
      force: true,
      apply: true
    });
    return true;
  },
  // 仅本机使用的披风（同步不可用时的兜底）：存 data URL、登记 w:local:persist、套到当前 look
  async applyLocalCape(dataUrl) {
    try {
      localStorage.setItem('mcjs-localcape', dataUrl);
    } catch (e) {
      throw new AcctError('本机存储放不下这张披风图，换一张小一点的（64×32 才几 KB）', 'quota');
    }
    this._capePromises.delete('w:local:persist');
    const cv = await acctCapeCanvas(dataUrl);
    if (typeof Capes !== 'undefined' && Capes.registerRemoteCape) Capes.registerRemoteCape('w:local:persist', cv, '本机披风（不同步）');
    if (typeof Skins !== 'undefined' && Skins.look) {
      const l = Skins.look() || {};
      Skins.setLook(Object.assign({}, l, {
        cape: 'w:local:persist'
      }));
    }
    return 'w:local:persist';
  },
  localCapeData() {
    try {
      return localStorage.getItem('mcjs-localcape') || '';
    } catch (e) {
      return '';
    }
  },
  // 清除本机所有角色与凭证（设备码也换新）
  async clearAll() {
    this.roles = [];
    this.currentId = null;
    this._skinMem.clear();
    this._capePromises.clear();
    this._pubProf.clear();
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && /^mcjs-acctskin-/.test(k)) keys.push(k);
      }
      for (const k of keys) localStorage.removeItem(k);
    } catch (e) {}
    AcctVault.resetDevice();
    try {
      localStorage.removeItem('mcjs-localcape');
    } catch (e) {}
    this.applyName();
    this.vaultError = '';
    this.vaultNote = '';
    return true;
  }
};

// ===========================================================================
// 六、界面：角色选择、LittleSkin 登录、正版登录、皮肤与披风、网络与安全
// ===========================================================================

function acctBtn(x, y, w, h, label, onClick, extra) {
  return Object.assign({
    x,
    y,
    w,
    h,
    label,
    onClick
  }, extra || {});
}

// ---- 离线名字编辑：沿用原来的 NameScreen，但只改离线名字，不覆盖在线角色 ----
class OfflineNameScreen extends NameScreen {
  constructor(game, parent) {
    super(game, parent);
    this.title = '离线名字';
    this.name = Account.offlineName() || nameOf(game);
  }
  submit() {
    const g = this.game,
      n = playerName(this.name);
    if (!n) {
      this.say('名字不能是空的', true);
      this.focus('name');
      return;
    }
    Account._offlineName = n;
    if (!Account.loggedIn) {
      g.settings.netName = n;
      try {
        g.saveSettings();
      } catch (e) {}
    }
    Account.save();
    this.back();
  }
  drawExtra(ui) {
    Font.center(ui.ctx, '离线角色用的名字（在线角色用账号里的角色名）', ui.w / 2, this.box().y - 14, '#A0A0A0');
    this.drawFields(ui);
  }
}

// ---- 角色选择页（原来的「改名字」入口现在打开这里）----
class RoleSelectScreen extends MenuScreen {
  constructor(game, parent) {
    super(game, '角色');
    this.parent = parent || null;
    this.titleY = 8;
    this.note = '';
    this.bad = false;
    this.busy = false;
    this.page = 0;
    this.yaw = 0.5;
    this.drag = null;
    this.confirmDel = null;
    Account.ready.then(() => {
      if (this.game.ui.screen === this) this.layout();
    });
  }
  pv() {
    const u = this.game.ui;
    return {
      x: Math.max(8, Math.floor(u.w / 2 - 190)),
      y: 30,
      w: 100,
      h: 150
    };
  }
  roleRows() {
    const rows = [{
      id: '',
      offline: true,
      name: Account.offlineName() || nameOf(this.game),
      provider: 'offline'
    }];
    for (const r of Account.roles) rows.push(r);
    return rows;
  }
  layout() {
    const u = this.game.ui,
      g = this.game,
      P = this.pv(),
      x0 = P.x + P.w + 8,
      W = Math.max(120, Math.min(300, u.w - x0 - 8));
    this.fields = {};
    this.widgets = [];
    const rows = this.roleRows();
    const rowH = 30,
      top = 44,
      bottom = u.h - 88;
    const per = Math.max(1, Math.floor((bottom - top) / rowH));
    const pages = Math.max(1, Math.ceil(rows.length / per));
    this.page = clamp(this.page, 0, pages - 1);
    this.per = per;
    this._rowW = W - 40;
    this._rowNameW = Math.max(40, W - 40 - 48);
    const show = rows.slice(this.page * per, this.page * per + per);
    show.forEach((r, i) => {
      const y = top + i * rowH;
      const cur = r.offline ? !Account.current : Account.currentId === r.id;
      this.widgets.push(acctBtn(x0, y, W - 40, rowH - 2, '', () => this.pick(r.offline ? '' : r.id), {
        tip: r.offline ? ['离线角色：只用本机名字，不进任何账号'] : [r.name + (r.provider === 'littleskin' ? ' · LittleSkin' : ' · 正版 Microsoft'), cur ? '当前角色' : '点一下设为当前角色']
      }));
      this.widgets.push(acctBtn(x0 + W - 37, y, 37, rowH - 2, () => this.confirmDel === r.id ? '确认?' : '删除', () => {
        if (r.offline) {
          this.note = '离线角色不能删除，可以改名字';
          this.bad = false;
          this.layout();
          return;
        }
        if (this.confirmDel === r.id) {
          this.confirmDel = null;
          this.drop(r.id);
        } else {
          this.confirmDel = r.id;
          this.note = '再点一次「确认?」删除角色「' + r.name + '」（只删除本机保存的登录，不会影响账号）';
          this.bad = false;
          this.layout();
        }
      }, {
        enabled: !r.offline,
        color: this.confirmDel === r.id ? '#FF5555' : undefined,
        tip: r.offline ? ['离线名字请用「离线名字」按钮改'] : ['从本机删除这个角色']
      }));
      r._y = y;
    });
    this._rows = show;
    if (pages > 1) {
      this.widgets.push(acctBtn(x0, top + per * rowH + 2, 24, 16, '<', () => {
        this.page = (this.page - 1 + pages) % pages;
        this.layout();
      }, {
        enabled: this.page > 0
      }), acctBtn(x0 + 26, top + per * rowH + 2, 24, 16, '>', () => {
        this.page = (this.page + 1) % pages;
        this.layout();
      }, {
        enabled: this.page < pages - 1
      }));
      this._pages = pages;
    } else this._pages = 0;
    // ---- 底部按钮 ----
    const bx = Math.max(8, Math.floor(u.w / 2 - 150));
    const by1 = u.h - 68,
      by2 = u.h - 42;
    this.widgets.push(acctBtn(bx, by1, 100, 20, '＋ LittleSkin', () => g.ui.open(new LittleSkinLoginScreen(g, this)), {
      gold: !Account.roles.some(r => r.provider === 'littleskin'),
      tip: ['用 LittleSkin 的邮箱（或角色名）+ 密码登录，自动读取角色 / 皮肤 / 披风']
    }), acctBtn(bx + 104, by1, 66, 20, '＋ 正版', () => g.ui.open(new MicrosoftLoginScreen(g, this)), {
      gold: !Account.roles.some(r => r.provider === 'microsoft'),
      tip: ['打开微软官方网页登录（设备代码），自动获取正版角色与皮肤 / 披风']
    }), acctBtn(bx + 174, by1, 62, 20, '离线名字', () => {
      g.ui.hideInput();
      g.ui.open(new OfflineNameScreen(g, this));
    }, {
      tip: ['改离线角色的名字（就是原来的「改名字」）']
    }), acctBtn(bx + 240, by1, 56, 20, '网络…', () => g.ui.open(new AccountNetScreen(g, this)), {
      tip: ['跨域中继、设备码与加密说明']
    }));
    this.widgets.push(acctBtn(bx, by2, 96, 20, '皮肤与披风…', () => {
      if (!Account.current) {
        this.note = '先添加并选中一个 LittleSkin / 正版角色，才能更换它的皮肤与披风';
        this.bad = true;
        this.layout();
        return;
      }
      g.ui.open(new RoleLookScreen(g, this));
    }, {
      enabled: !!Account.current,
      tip: ['预览并更换当前角色的皮肤 / 披风，同步到 LittleSkin / Mojang']
    }), acctBtn(bx + 100, by2, 70, 20, () => this.busy ? '…' : '刷新账号', () => this.refresh(), {
      enabled: !this.busy && !!Account.current,
      tip: ['重新从账号读取角色名、皮肤和披风']
    }), acctBtn(bx + 174, by2, 126, 20, '返回', () => this.back(), {
      tip: ['回到上一页']
    }));
  }
  async pick(id) {
    if (this.busy) return;
    this.busy = true;
    this.note = '';
    this.bad = false;
    this.confirmDel = null;
    this.layout();
    try {
      await Account.selectRole(id || null);
      if (id) {
        this.note = '正在获取皮肤与披风…';
        this.layout();
        try {
          await Account.refreshRole(Account.current, {
            apply: true
          });
          this.note = '已选择 ' + Account.name + '，皮肤与披风已同步';
        } catch (e) {
          this.note = '已选择 ' + Account.name + '，但获取皮肤/披风失败：' + (e && e.message || e);
          this.bad = true;
        }
      } else {
        this.note = '已切换到离线角色：' + nameOf(this.game);
      }
    } catch (e) {
      this.note = e && e.message || String(e);
      this.bad = true;
    }
    this.busy = false;
    if (this.game.ui.screen === this) this.layout();
  }
  async refresh() {
    if (this.busy || !Account.current) return;
    this.busy = true;
    this.note = '正在从账号刷新角色、皮肤与披风…';
    this.bad = false;
    this.layout();
    try {
      await Account.refreshRole(Account.current, {
        apply: true
      });
      this.note = '已刷新：' + Account.name;
    } catch (e) {
      this.note = '刷新失败：' + (e && e.message || e);
      this.bad = true;
    }
    this.busy = false;
    if (this.game.ui.screen === this) this.layout();
  }
  async drop(id) {
    if (this.busy) return;
    this.busy = true;
    this.note = '';
    this.layout();
    try {
      await Account.removeRole(id);
      this.note = '已删除角色（只删除本机保存的登录）';
    } catch (e) {
      this.note = e && e.message || String(e);
      this.bad = true;
    }
    this.busy = false;
    if (this.game.ui.screen === this) this.layout();
  }
  back() {
    this.game.ui.hideInput();
    if (this.parent) this.game.ui.open(this.parent);else this.game.ui.open(new TitleScreen(this.game));
  }
  onEsc() {
    this.back();
  }
  mouseDown(ui, mx, my, b) {
    const P = this.pv();
    if (mx >= P.x && mx < P.x + P.w && my >= P.y && my < P.y + P.h) {
      this.drag = {
        x: mx,
        yaw: this.yaw
      };
      return;
    }
    super.mouseDown(ui, mx, my, b);
  }
  mouseMove(ui, mx) {
    if (this.drag && ui.mouse.down) this.yaw = this.drag.yaw + (mx - this.drag.x) * 0.03;else super.mouseMove(ui, mx);
  }
  mouseUp(ui) {
    this.drag = null;
    super.mouseUp(ui);
  }
  drawExtra(ui) {
    const c = ui.ctx,
      P = this.pv(),
      g = this.game;
    drawCard(c, P.x - 2, P.y - 2, P.w + 4, P.h + 4, false);
    if (!this.drag) this.yaw += 0.01;
    const cv = g.renderer.playerPreview(g, ui, P.x, P.y, P.w, P.h, {
      yaw: this.yaw
    });
    if (cv) {
      c.imageSmoothingEnabled = false;
      c.drawImage(cv, P.x, P.y, P.w, P.h);
    }
    const cur = Account.current;
    Font.center(c, fitText(cur ? cur.name : (Account.offlineName() || nameOf(g)), P.w - 4), P.x + P.w / 2, P.y + P.h + 4, cur ? '#E8B830' : '#FFFFFF');
    Font.center(c, cur ? (cur.provider === 'littleskin' ? 'LittleSkin' : '正版 Microsoft') : '离线角色', P.x + P.w / 2, P.y + P.h + 15, '#A0A0A0');
    Font.center(c, '拖动可以转动', P.x + P.w / 2, P.y + P.h + 27, '#808080');
    if (this.vaultWarned()) Font.center(c, fitText('凭证无法解密：请重新登录', P.w - 2), P.x + P.w / 2, P.y - 10, '#FF6060');
    // 列表上方的提示
    Font.center(c, '点一个角色 → 设为当前角色；登录会自动获取皮肤与披风', ui.w / 2, 21, '#A0A0A0');
    // 底部说明
    if (this.note) Font.center(c, fitText(this.note, ui.w - 12), ui.w / 2, ui.h - 82, this.bad ? '#FF6060' : '#A0A0A0');
    if (Account.vaultError && !this.vaultWarned()) Font.center(c, fitText(Account.vaultError, ui.w - 12), ui.w / 2, ui.h - 82, '#FF6060');
    if (this.busy) Font.center(c, '…', ui.w / 2, ui.h - 82, '#FFFFFF');
  }
  vaultWarned() {
    return !!Account.vaultError && /解密|设备/.test(Account.vaultError);
  }
  draw(ui) {
    super.draw(ui);
    const c = ui.ctx,
      rows = this._rows || [],
      x0 = this.pv().x + this.pv().w + 8;
    for (const r of rows) {
      if (r._y === undefined) continue;
      const cur = r.offline ? !Account.current : Account.currentId === r.id;
      const nm = fitText(String(r.name || '?'), this._rowNameW || 120);
      Font.draw(c, nm, x0 + 6, r._y + 6, cur ? '#FFF2B0' : '#FFFFFF');
      const sub = r.offline ? '离线' : r.provider === 'littleskin' ? 'LittleSkin' + (r.account ? ' · ' + r.account : '') : '正版' + (r.account ? ' · ' + r.account : '');
      Font.draw(c, fitText(sub, 150), x0 + 6, r._y + 17, cur ? '#E8B830' : '#A0A0A0');
      if (cur) Font.draw(c, '当前', x0 + (this._rowW || 150) - 28, r._y + 11, '#E8B830');
      if (r.expired) Font.draw(c, '过期', x0 + (this._rowW || 150) - 56, r._y + 11, '#FF6060');
    }
    if (this._pages) Font.center(c, (this.page + 1) + ' / ' + this._pages, x0 + 60, (this._rows || []).length ? (this._rows[this._rows.length - 1]._y || 0) + 36 : 50, '#A0A0A0');
  }
}

// ---- LittleSkin 登录（邮箱 + 密码）----
class LittleSkinLoginScreen extends FormScreen {
  constructor(game, parent) {
    super(game, 'LittleSkin 登录', parent);
    this.titleY = 14;
    this.busy = false;
    this.user = '';
    this.pass = '';
    this.reveal = false;
    this.lastVia = '';
  }
  box() {
    const u = this.game.ui;
    return {
      x: Math.max(8, Math.floor(u.w / 2 - 110)),
      y: Math.max(40, Math.floor(u.h / 2 - 66)),
      w: 220
    };
  }
  layout() {
    const b = this.box();
    this.fields = {};
    this.addField('user', b.x, b.y + 20, b.w, 'LittleSkin 邮箱（或任意角色名）', 64);
    this.addField('pass', b.x, b.y + 58, b.w, '密码（只用于这一次登录，不会保存）', 64);
    this.widgets = [acctBtn(b.x, b.y + 90, 106, 20, () => this.busy ? '登录中…' : '登录', () => this.submit(), {
      gold: true,
      enabled: !this.busy
    }), acctBtn(b.x + 112, b.y + 90, 108, 20, '取消', () => this.back())];
  }
  focus(k) {
    super.focus(k);
    const el = this.game.ui.input;
    if (el) el.type = k === 'pass' && !this.reveal ? 'password' : 'text';
  }
  onInputField(k) {}
  submit() {
    if (this.busy) return;
    const user = String(this.user || '').trim(),
      pass = String(this.pass || '');
    if (!user || !pass) {
      this.say('请填写 LittleSkin 邮箱（或角色名）和密码', true);
      this.focus(!user ? 'user' : 'pass');
      return;
    }
    this.login(user, pass);
  }
  async login(user, pass) {
    this.busy = true;
    this.say('正在登录 LittleSkin…');
    this.layout();
    try {
      const data = await LittleSkinAuth.authenticate(user, pass);
      const profs = (Array.isArray(data.availableProfiles) ? data.availableProfiles : []).filter(p => p && p.id && p.name);
      if (!profs.length && data.selectedProfile && data.selectedProfile.id) profs.push(data.selectedProfile);
      if (!profs.length) {
        this.say('登录成功，但这个 LittleSkin 账号还没有游戏角色：请先到 LittleSkin 网站「角色管理」创建一个角色', true);
        this.busy = false;
        this.layout();
        return;
      }
      if (!data.accessToken) throw new AcctError('LittleSkin 返回的数据里没有访问令牌', 'bad_login');
      const account = AcctUtil.maskAccount(user);
      const roles = profs.map(p => ({
        provider: 'littleskin',
        uuid: String(p.id).replace(/-/g, '').toLowerCase(),
        name: String(p.name),
        account,
        accessToken: data.accessToken,
        clientToken: data.clientToken || '',
        addedAt: Date.now()
      }));
      const pref = data.selectedProfile && data.selectedProfile.id ? 'ls:' + String(data.selectedProfile.id).replace(/-/g, '').toLowerCase() : 'ls:' + roles[0].uuid;
      this.say('登录成功，正在获取皮肤与披风…');
      this.layout();
      await Account.addRoles(roles, pref);
      const chosen = Account.current;
      try {
        await Account.refreshRole(chosen, {
          apply: true
        });
      } catch (e) {}
      this.pass = '';
      this.game.ui.hideInput();
      if (this.parent) {
        this.parent.note = '已添加 ' + roles.length + ' 个 LittleSkin 角色' + (roles.length > 1 ? '，当前：' + (chosen ? chosen.name : '') : '：' + Account.name);
        this.parent.bad = false;
        this.game.ui.open(this.parent);
      } else this.game.ui.open(new RoleSelectScreen(this.game));
    } catch (e) {
      let msg = e && e.message || String(e);
      if (e && e.status === 403) msg = '邮箱（角色名）或密码不对：' + msg;
      else if (e && e.status === 429) msg = '请求太频繁，请稍等一会儿再试';
      this.say(msg, true);
      this.busy = false;
      if (this.game.ui.screen === this) this.layout();
    }
  }
  drawExtra(ui) {
    const c = ui.ctx,
      b = this.box();
    Font.center(c, '用 LittleSkin 账号登录（Yggdrasil 外置登录）', ui.w / 2, b.y - 4, '#E0E0E0');
    Font.center(c, '登录成功后自动添加角色，并读取皮肤与披风', ui.w / 2, b.y + 76, '#A0A0A0');
    this.drawFields(ui);
    Font.center(c, '密码只用于这次登录请求，不会写入本机存储', ui.w / 2, ui.h - 26, '#808080');
    if (this.busy) Font.center(c, '…', ui.w / 2, ui.h - 42, '#E8B830');
  }
  onEsc() {
    this.back();
  }
}

// ---- 正版 Microsoft 登录（设备代码流）----
class MicrosoftLoginScreen extends MenuScreen {
  constructor(game, parent) {
    super(game, '正版登录（Microsoft）');
    this.parent = parent || null;
    this.titleY = 14;
    this.dead = false;
    this.gen = 0;
    this.state = 'starting'; // starting | waiting | authing | error | success
    this.dev = null; // { user_code, device_code, verification_uri, interval, expires_in }
    this.expiresAt = 0;
    this.interval = 5;
    this.note = '';
    this.bad = false;
    this.timer = null;
    this.polling = false;
    this.note2 = '';
    this.start();
  }
  close() {
    this.dead = true;
    this.gen++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  layout() {
    const u = this.game.ui,
      cx = u.w / 2;
    this.fields = {};
    const w = this.dev ? 160 : 200;
    this.widgets = [];
    if (this.state === 'waiting' || this.state === 'starting') {
      this.widgets.push(acctBtn(cx - 102, u.h - 86, 100, 20, '打开微软登录页', () => this.openPage(), {
        gold: true,
        enabled: !!this.dev
      }), acctBtn(cx + 2, u.h - 86, 100, 20, '复制代码', () => this.copyCode(), {
        enabled: !!this.dev
      }), acctBtn(cx - 102, u.h - 60, 100, 20, '重新获取代码', () => this.start(), {
        enabled: !!this.dev
      }), acctBtn(cx + 2, u.h - 60, 100, 20, '取消', () => this.back()));
    } else {
      this.widgets.push(acctBtn(cx - 150, u.h - 60, 140, 20, this.state === 'error' ? '重试' : '返回角色', () => {
        if (this.state === 'error') this.start();else this.back();
      }, {
        gold: this.state !== 'error'
      }), acctBtn(cx + 10, u.h - 60, 140, 20, '取消', () => this.back()));
    }
  }
  back() {
    this.close();
    if (this.parent) this.game.ui.open(this.parent);else this.game.ui.open(new TitleScreen(this.game));
  }
  onEsc() {
    this.back();
  }
  openPage() {
    try {
      const u = this.dev && this.dev.verification_uri || 'https://www.microsoft.com/link';
      const link = this.dev && this.dev.user_code && /microsoft\.com\/link/i.test(u) ? 'https://www.microsoft.com/link?otc=' + encodeURIComponent(this.dev.user_code) : u;
      window.open(link, '_blank', 'noopener,noreferrer');
    } catch (e) {}
  }
  async copyCode() {
    try {
      await navigator.clipboard.writeText(this.dev && this.dev.user_code || '');
      this.note2 = '已复制登录代码';
      if (this.game.ui.screen === this) this.layout();
    } catch (e) {
      this.note2 = '复制失败，请手动选中代码复制';
      if (this.game.ui.screen === this) this.layout();
    }
  }
  async start() {
    if (this.dead) return;
    const g = ++this.gen;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.state = 'starting';
    this.bad = false;
    this.note = '正在向微软申请登录代码…';
    this.note2 = '';
    this.dev = null;
    if (this.game.ui.screen === this) this.layout();
    try {
      const d = await MsAuth.deviceCode();
      if (this.dead || g !== this.gen) return;
      if (!d.user_code || !d.device_code) throw new AcctError('微软返回的设备代码不完整', 'devicecode');
      this.dev = d;
      this.state = 'waiting';
      this.interval = Math.max(5, Number(d.interval) || 5);
      this.expiresAt = Date.now() + (Number(d.expires_in) || 900) * 1000;
      this.note = '等待你在微软官方网页上登录…';
      this.polling = false;
      this.layout();
      this.schedule(g);
    } catch (e) {
      if (this.dead || g !== this.gen) return;
      this.state = 'error';
      this.bad = true;
      this.note = '获取登录代码失败：' + (e && e.message || e);
      this.layout();
    }
  }
  schedule(g) {
    if (this.dead || g !== this.gen || this.polling) return;
    if (Date.now() > this.expiresAt) {
      this.state = 'error';
      this.note = '登录代码已过期（15 分钟），请点「重试」重新获取';
      this.bad = true;
      this.layout();
      return;
    }
    this.polling = true;
    this.timer = setTimeout(() => this.poll(g), this.interval * 1000);
  }
  async poll(g) {
    this.polling = false;
    if (this.dead || g !== this.gen || !this.dev) return;
    let r;
    try {
      r = await MsAuth.pollToken(this.dev.device_code);
    } catch (e) {
      if (this.dead || g !== this.gen) return;
      this.state = 'error';
      this.bad = true;
      this.note = '登录失败：' + (e && e.message || e);
      this.layout();
      return;
    }
    if (this.dead || g !== this.gen) return;
    if (r.pending) {
      this.note = '等待你在微软官方网页上登录…（' + Math.max(0, Math.ceil((this.expiresAt - Date.now()) / 1000)) + ' 秒内有效）';
      this.schedule(g);
      return;
    }
    if (r.slow) {
      this.interval = Math.min(30, this.interval + 2);
      this.schedule(g);
      return;
    }
    // 拿到 Microsoft 令牌 → 继续 Xbox / XSTS / Minecraft
    this.state = 'authing';
    this.note = '已登录微软账号，正在获取 Xbox / Minecraft 凭证…';
    this.layout();
    try {
      const tok = r.token;
      const xbl = await MsAuth.xboxLive(tok.access_token);
      if (this.dead || g !== this.gen) return;
      this.note = '正在通过 Xbox / XSTS 验证…';
      this.layout();
      const xsts = await MsAuth.xsts(xbl.token);
      const mc = await MsAuth.loginWithXbox(xsts.uhs, xsts.token);
      if (this.dead || g !== this.gen) return;
      this.note = '正在读取 Minecraft 档案…';
      this.layout();
      const prof = await MsAuth.profile(mc.access_token);
      const role = {
        provider: 'microsoft',
        uuid: String(prof.id || '').replace(/-/g, '').toLowerCase(),
        name: String(prof.name || ''),
        account: 'Microsoft 账号',
        mcAccessToken: mc.access_token,
        mcExpiresAt: Date.now() + (Number(mc.expires_in) || 86400) * 1000,
        msRefreshToken: tok.refresh_token || '',
        tex: acctTexFromMs(prof),
        addedAt: Date.now()
      };
      if (!role.uuid || !role.name) throw new AcctError('Minecraft 档案里没有角色信息', 'no_profile');
      await Account.addRoles([role], role.id);
      try {
        await Account.refreshRole(Account.current, {
          apply: true
        });
      } catch (e) {}
      this.state = 'success';
      this.note = '登录成功：' + role.name + '（已获取皮肤与披风）';
      this.layout();
      setTimeout(() => {
        if (this.dead || this.game.ui.screen !== this) return;
        if (this.parent) {
          this.parent.note = '已添加正版角色：' + role.name;
          this.parent.bad = false;
          this.game.ui.open(this.parent);
        } else this.game.ui.open(new RoleSelectScreen(this.game));
      }, 700);
    } catch (e) {
      if (this.dead || g !== this.gen) return;
      this.state = 'error';
      this.bad = true;
      this.note = '正版登录失败：' + (e && e.message || e);
      this.layout();
    }
  }
  drawExtra(ui) {
    const c = ui.ctx,
      cx = ui.w / 2;
    if (this.state === 'starting') {
      Font.center(c, '正在向微软申请设备代码…', cx, ui.h / 2 - 20, '#FFFFFF');
      return;
    }
    if (this.dev && (this.state === 'waiting' || this.state === 'authing')) {
      Font.center(c, '1. 在浏览器打开微软官方登录页（www.microsoft.com/link）', cx, 54, '#E0E0E0');
      Font.center(c, '2. 输入下面这个代码，并登录你的微软账号', cx, 70, '#E0E0E0');
      drawCard(c, cx - 110, 86, 220, 44, true);
      Font.center(c, String(this.dev.user_code || ''), cx, 100, '#FFFFFF');
      Font.center(c, '（也可以点「打开微软登录页」，代码会自动带上）', cx, 116, '#A0A0A0');
      Font.center(c, '3. 授权后这里会自动继续，不用手动操作', cx, 144, '#E0E0E0');
      Font.center(c, '我们不会看到你的微软密码；只拿到 Minecraft 的访问令牌（加密保存）', cx, 164, '#808080');
      const dots = '.'.repeat(1 + Math.floor(performance.now() / 500) % 3);
      Font.center(c, fitText(this.note + (this.state === 'waiting' ? dots : ''), ui.w - 12), cx, ui.h - 110, this.bad ? '#FF6060' : '#E8B830');
    } else {
      Font.center(c, fitText(this.note, ui.w - 16), cx, ui.h / 2 - 30, this.bad ? '#FF6060' : this.state === 'success' ? '#55FF55' : '#E0E0E0');
      if (this.state === 'error') Font.center(c, '可以点「重试」重新获取登录代码；也可以回到角色页用 LittleSkin 或离线名字', cx, ui.h / 2 - 8, '#A0A0A0');
      if (this.state === 'success') Font.center(c, '正在返回角色页…', cx, ui.h / 2, '#A0A0A0');
    }
    if (this.note2) Font.center(c, this.note2, cx, ui.h - 108, '#A0A0A0');
  }
}

// ---- 当前角色的皮肤 / 披风：预览 + 更换 + 同步 ----
class RoleLookScreen extends MenuScreen {
  constructor(game, parent) {
    super(game, '皮肤与披风');
    this.parent = parent || null;
    this.titleY = 8;
    this.role = Account.current;
    this.tab = 'skin';
    this.yaw = 0.5;
    this.drag = null;
    this.busy = false;
    this.note = '';
    this.bad = false;
    this.confirm = null;
    this.capeList = [];
    this.pendingSkin = null; // { dataUrl }
    this.pendingCape = null; // { dataUrl }
    this.skin = null;
    this.slim = false;
    this.cape = null;
    this.faceCache = new Map();
    this.prepare();
  }
  pv() {
    const u = this.game.ui;
    return {
      x: Math.max(8, Math.floor(u.w / 2 - 190)),
      y: 28,
      w: 104,
      h: 152
    };
  }
  draftLook() {
    const cur = typeof Skins !== 'undefined' && Skins.look ? Skins.look() || {} : {};
    return {
      skin: this.skin,
      slim: !!this.slim,
      cape: this.cape,
      hat: cur.hat || null,
      pet: cur.pet || null,
      pre: cur.pre || null
    };
  }
  async prepare() {
    const role = this.role;
    if (!role) {
      this.note = '当前是离线角色：没有账号皮肤与披风可换';
      this.bad = true;
      return;
    }
    try {
      if (!role.tex) {
        this.note = '正在读取账号的皮肤与披风…';
        this.busy = true;
        if (this.game.ui.screen === this) this.layout();
        await Account.refreshRole(role, {
          apply: false
        });
        this.busy = false;
      }
    } catch (e) {
      this.note = '读取失败：' + (e && e.message || e);
      this.bad = true;
    }
    const tex = role.tex || {};
    const look = typeof Skins !== 'undefined' && Skins.look ? Skins.look() || {} : {};
    const aid = acctSkinId(role);
    this.skin = look.skin === aid ? aid : tex.skinUrl ? aid : (look.skin && String(look.skin).startsWith('a:') ? null : look.skin || null);
    this.slim = this.skin === aid ? !!tex.slim : !!look.slim;
    this.capeList = Account.ensureRoleCapes(role);
    const curLookCape = look.cape;
    if (curLookCape && (curLookCape === 'w:local:persist' || this.capeList.some(c => c.lookId === curLookCape))) this.cape = curLookCape;else if (tex.capeUrl) this.cape = acctRoleCapeId(role, tex.capeUrl);else this.cape = null;
    if (this.skin === aid) Skins.load(aid).catch(() => {});
    if (this.game.ui.screen === this) this.layout();
  }
  layout() {
    const u = this.game.ui,
      g = this.game,
      P = this.pv(),
      x0 = P.x + P.w + 8,
      W = Math.max(120, Math.min(300, u.w - x0 - 8));
    this.fields = {};
    this.widgets = [];
    this._texts = [];
    const role = this.role;
    if (!role) {
      this.widgets.push(acctBtn(Math.max(8, Math.floor(u.w / 2 - 60)), u.h - 50, 120, 20, '返回', () => this.back()));
      return;
    }
    const tex = role.tex || {};
    // 页签
    this.widgets.push(acctBtn(x0, 26, Math.floor(W / 2) - 1, 18, '皮肤', () => {
      this.tab = 'skin';
      this.cape = this.cape;
      this.layout();
    }, {
      color: this.tab === 'skin' ? '#FFFF55' : undefined
    }), acctBtn(x0 + Math.floor(W / 2) + 1, 26, W - Math.floor(W / 2) - 1, 18, '披风', () => {
      this.tab = 'cape';
      this.layout();
    }, {
      color: this.tab === 'cape' ? '#FFFF55' : undefined
    }));
    const y0 = 50;
    if (this.tab === 'skin') {
      const aid = acctSkinId(role);
      // 账号当前皮肤（缩略图按钮）
      this.widgets.push(acctBtn(x0, y0, 56, 40, '', () => {
        this.pendingSkin = null;
        this.skin = tex.skinUrl ? aid : null;
        this.slim = !!tex.slim;
        this.layout();
      }, {
        skinIcon: aid,
        sel: this.skin === aid && !this.pendingSkin,
        tip: ['账号当前皮肤' + (tex.skinUrl ? '' : '（未设置）') + '：点一下预览']
      }));
      this._texts.push({
        x: x0 + 62,
        y: y0 + 8,
        text: '账号皮肤',
        color: '#A0A0A0'
      }, {
        x: x0 + 62,
        y: y0 + 20,
        text: tex.skinUrl ? (tex.slim ? '纤细' : '经典') : '未设置',
        color: '#E0E0E0'
      });
      let yy = y0 + 50;
      // 本地 PNG
      this.widgets.push(acctBtn(x0, yy, W - 2, 20, () => this.pendingSkin ? '重新选择 PNG…' : '选择本地 PNG 皮肤…', () => this.pickSkin(), {
        enabled: !this.busy,
        gold: !this.pendingSkin,
        tip: ['64×64（或旧 64×32）的 PNG 皮肤；选好后先在左边预览']
      }));
      yy += 24;
      if (this.pendingSkin) {
        this.widgets.push(acctBtn(x0, yy, W - 2, 20, '手臂：' + (this.slim ? '纤细（3 像素，Alex）' : '经典（4 像素，Steve）'), () => {
          this.slim = !this.slim;
          this.applyTempSkin();
          this.layout();
        }, {
          tip: ['点一下切换手臂模型']
        }));
        yy += 24;
        this.widgets.push(acctBtn(x0, yy, W - 2, 20, () => this.busy ? '正在上传…' : '上传并同步到账号', () => this.syncSkin(), {
          gold: true,
          enabled: !this.busy,
          tip: ['上传到 ' + (role.provider === 'littleskin' ? 'LittleSkin' : 'Mojang') + ' 并应用到账号']
        }));
        yy += 24;
        this.widgets.push(acctBtn(x0, yy, (W - 4) >> 1, 20, '仅本机使用', () => this.useLocalSkin(), {
          enabled: !this.busy,
          tip: ['不同步到账号，只把这张图当成本机皮肤（原来的「本地皮肤」）']
        }), acctBtn(x0 + ((W - 4) >> 1) + 4, yy, W - 4 - ((W - 4) >> 1), 20, '取消预览', () => {
          this.pendingSkin = null;
          this.skin = tex.skinUrl ? aid : null;
          this.slim = !!tex.slim;
          this.layout();
        }));
        yy += 26;
      } else {
        this.widgets.push(acctBtn(x0, yy, W - 2, 20, '恢复账号皮肤', () => {
          this.skin = tex.skinUrl ? aid : null;
          this.slim = !!tex.slim;
          this.cape = tex.capeUrl ? acctRoleCapeId(role, tex.capeUrl) : null;
          this.pendingSkin = null;
          Account.applyRoleLook(role);
          this.note = '已恢复为账号的皮肤与披风';
          this.bad = false;
          this.layout();
        }, {
          enabled: !this.busy && this.skin !== (tex.skinUrl ? aid : null)
        }));
        yy += 26;
      }
      if (role.provider === 'littleskin') {
        this._texts.push({
          x: x0,
          y: yy,
          text: fitText('LittleSkin 走 Yggdrasil 材质上传；当前官方服务', W - 2),
          color: '#808080'
        }, {
          x: x0,
          y: yy + 11,
          text: fitText('可能已不支持第三方上传（会先尝试）。失败时请到', W - 2),
          color: '#808080'
        }, {
          x: x0,
          y: yy + 22,
          text: fitText('官网衣柜更换，再回来点「刷新账号」。', W - 2),
          color: '#808080'
        });
        yy += 38;
        this.widgets.push(acctBtn(x0, yy, W - 2, 20, '打开 LittleSkin 我的衣柜', () => this.openSite('https://littleskin.cn/user/closet'), {
          tip: ['在官网衣柜可直接更换皮肤 / 披风；换完回来点刷新']
        }));
      } else {
        this._texts.push({
          x: x0,
          y: yy,
          text: fitText('正版：上传会直接改 Mojang 账号的当前皮肤。', W - 2),
          color: '#808080'
        });
        yy += 15;
      }
    } else {
      // 披风 tab
      const cell = 34;
      const cols = Math.max(3, Math.floor(W / cell));
      const items = [{
        id: null,
        label: '不穿披风',
        lookId: null
      }, ...this.capeList.map(c => ({
        id: c.id,
        label: c.alias || '披风',
        lookId: c.lookId,
        active: c.active
      }))];
      const localCape = Account.localCapeData();
      if (localCape) items.push({
        id: 'local',
        label: '本机披风（不同步）',
        lookId: 'w:local:persist'
      });
      if (this.pendingCape) items.push({
        id: 'pending',
        label: '刚选的本地披风',
        lookId: 'w:local:cape'
      });
      items.forEach((c, i) => {
        const cx = x0 + i % cols * cell,
          cy = y0 + Math.floor(i / cols) * (cell + 12);
        this.widgets.push(acctBtn(cx, cy, cell - 2, cell + 8, '', () => {
          this.cape = c.lookId;
          if (c.id !== 'pending') this.pendingCape = null;
          this.layout();
        }, {
          capeIcon: c.lookId,
          capeEmpty: !c.lookId,
          sel: this.cape === c.lookId,
          tip: [c.label, ...(c.active ? ['账号当前披风'] : [])]
        }));
      });
      let yy = y0 + Math.ceil(items.length / cols) * (cell + 12) + 4;
      this.widgets.push(acctBtn(x0, yy, W - 2, 20, () => this.pendingCape ? '重新选择披风 PNG…' : '上传本地披风图片…', () => this.pickCape(), {
        gold: !this.pendingCape,
        enabled: !this.busy,
        tip: ['64×32 的 PNG 披风（旧 22×17 不支持）；选好后先在左边预览']
      }));
      yy += 26;
      const canSync = this.pendingCape || this.cape !== null || role.tex && role.tex.capeUrl;
      this.widgets.push(acctBtn(x0, yy, W - 2, 20, () => this.busy ? '正在同步…' : '应用并同步到账号', () => this.syncCape(), {
        gold: true,
        enabled: !this.busy,
        tip: ['把选中的披风应用到账号（' + (role.provider === 'littleskin' ? 'LittleSkin' : 'Mojang') + '）']
      }));
      yy += 24;
      if (this.pendingCape) this.widgets.push(acctBtn(x0, yy, W - 2, 20, '仅本机使用这件披风', () => this.useLocalCape(), {
        enabled: !this.busy,
        tip: ['不同步到账号，只在本机显示（存 localStorage）']
      }));
      if (role.provider === 'littleskin') {
        yy += 26;
        this.widgets.push(acctBtn(x0, yy, W - 2, 20, '打开 LittleSkin 我的衣柜', () => this.openSite('https://littleskin.cn/user/closet'), {
          tip: ['LittleSkin 官网衣柜：可以在那里换披风，再回来点刷新']
        }));
      } else if (role.provider === 'microsoft') {
        yy += 26;
        this.widgets.push(acctBtn(x0, yy, W - 2, 20, '打开正版皮肤设置网页', () => this.openSite('https://www.minecraft.net/zh-hans/msaprofile/mygames/editskin'), {
          tip: ['也可以到官网换皮肤 / 披风']
        }));
      }
    }
    const bx = Math.max(8, Math.floor(u.w / 2 - 150));
    this.widgets.push(acctBtn(bx, u.h - 36, 96, 20, () => this.busy ? '…' : '刷新账号', () => this.refresh(), {
      enabled: !this.busy,
      tip: ['重新读取账号的皮肤与披风（在官网换完后点这个）']
    }), acctBtn(bx + 100, u.h - 36, 100, 20, '返回角色', () => this.back(), {
      gold: false
    }));
    // 列表区文字（在 draw 里补）
    this._geo = {
      x0,
      W,
      y0
    };
  }
  openSite(url) {
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {}
    this.note = '已在新标签页打开官网；换完后回来点「刷新账号」';
    this.bad = false;
    this.layout();
  }
  applyTempSkin() {
    if (!this.pendingSkin) return;
    if (typeof Skins !== 'undefined' && Skins.setTempSkin) Skins.setTempSkin('tmp:acct', this.pendingSkin.dataUrl, this.slim);
  }
  pickSkin() {
    this.game.ui.hideInput();
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/png,image/*';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      if (f.size > 1024 * 1024) {
        this.sayBad('图片太大了（不要超过 1 MB）');
        return;
      }
      const fr = new FileReader();
      fr.onload = () => this.loadPickedSkin(String(fr.result));
      fr.onerror = () => this.sayBad('这张图读不出来');
      fr.readAsDataURL(f);
    };
    inp.click();
  }
  async loadPickedSkin(dataUrl) {
    try {
      const im = await acctLoadImage(dataUrl);
      if (im.width < 32 || im.height < 16) throw new AcctError('皮肤图至少要 32×16（推荐 64×64）', 'image');
      if (im.width !== 64 && im.height !== 64 && im.height !== 32) {
        // 允许 64×64 / 64×32 的整数倍高清皮肤
        if (im.width % 64 !== 0 || im.height % 32 !== 0) throw new AcctError('皮肤图应为 64×64 或 64×32（也可以是它们的整数倍）', 'image');
      }
      this.pendingSkin = {
        dataUrl
      };
      this.skin = 'tmp:acct';
      this.applyTempSkin();
      if (typeof Skins !== 'undefined') Skins.load('tmp:acct').catch(() => {});
      this.note = '已选好皮肤，左边可预览；点「上传并同步到账号」或「仅本机使用」';
      this.bad = false;
    } catch (e) {
      this.note = e && e.message || String(e);
      this.bad = true;
    }
    if (this.game.ui.screen === this) this.layout();
  }
  pickCape() {
    this.game.ui.hideInput();
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/png,image/*';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      if (f.size > 1024 * 1024) {
        this.sayBad('图片太大了（不要超过 1 MB）');
        return;
      }
      const fr = new FileReader();
      fr.onload = () => this.loadPickedCape(String(fr.result));
      fr.onerror = () => this.sayBad('这张图读不出来');
      fr.readAsDataURL(f);
    };
    inp.click();
  }
  async loadPickedCape(dataUrl) {
    try {
      const im = await acctLoadImage(dataUrl);
      if (!im.width || !im.height || Math.abs(im.width / im.height - 2) > 0.02) throw new AcctError('披风图应为 64×32（宽是高的 2 倍；不支持 22×17）', 'image');
      const cv = await acctCapeCanvas(dataUrl);
      if (typeof Capes !== 'undefined' && Capes.registerRemoteCape) Capes.registerRemoteCape('w:local:cape', cv, '本地披风');
      this.pendingCape = {
        dataUrl
      };
      this.cape = 'w:local:cape';
      this.tab = 'cape';
      this.note = '已选好披风，左边可预览；点「应用并同步到账号」或「仅本机使用」';
      this.bad = false;
    } catch (e) {
      this.note = e && e.message || String(e);
      this.bad = true;
    }
    if (this.game.ui.screen === this) this.layout();
  }
  sayBad(t) {
    this.note = t;
    this.bad = true;
    if (this.game.ui.screen === this) this.layout();
  }
  async useLocalSkin() {
    if (!this.pendingSkin) return;
    try {
      Skins.setLocalSkin(this.pendingSkin.dataUrl);
      await Skins.load('f:local');
      const l = Skins.look() || {};
      Skins.setLook(Object.assign({}, l, {
        skin: 'f:local',
        slim: !!this.slim
      }));
      this.pendingSkin = null;
      this.skin = 'f:local';
      this.note = '已作为本机皮肤使用（没有同步到账号；可在「皮肤和装饰」里再换）';
      this.bad = false;
      this.layout();
    } catch (e) {
      this.sayBad(e && e.message || String(e));
    }
  }
  async useLocalCape() {
    if (!this.pendingCape) return;
    try {
      await Account.applyLocalCape(this.pendingCape.dataUrl);
      this.cape = 'w:local:persist';
      this.pendingCape = null;
      this.note = '已作为本机披风使用（没有同步到账号）';
      this.bad = false;
      this.layout();
    } catch (e) {
      this.sayBad(e && e.message || String(e));
    }
  }
  async syncSkin() {
    if (this.busy || !this.pendingSkin || !this.role) return;
    this.busy = true;
    this.note = '正在上传皮肤到 ' + (this.role.provider === 'littleskin' ? 'LittleSkin' : 'Mojang') + '…';
    this.bad = false;
    this.layout();
    try {
      await Account.uploadSkin(this.role, this.pendingSkin.dataUrl, this.slim ? 'slim' : 'classic');
      this.pendingSkin = null;
      this.skin = acctSkinId(this.role);
      this.slim = !!(this.role.tex && this.role.tex.slim);
      this.cape = this.role.tex && this.role.tex.capeUrl ? acctRoleCapeId(this.role, this.role.tex.capeUrl) : this.cape;
      this.note = '皮肤已上传并同步到账号！';
      this.bad = false;
    } catch (e) {
      if (e && e.code === 'not_supported') {
        this.note = '同步失败：LittleSkin 当前的 Yggdrasil 服务没有材质上传接口。请在官网衣柜更换后回来点「刷新账号」，或点「仅本机使用」。';
      } else this.note = '同步失败：' + (e && e.message || e);
      this.bad = true;
    }
    this.busy = false;
    if (this.game.ui.screen === this) this.layout();
  }
  async syncCape() {
    if (this.busy || !this.role) return;
    const role = this.role,
      tex = role.tex || {};
    const activeId = tex.capeUrl ? acctRoleCapeId(role, tex.capeUrl) : null;
    this.busy = true;
    this.bad = false;
    this.layout();
    try {
      if (this.pendingCape) {
        this.note = '正在上传披风到 ' + (role.provider === 'littleskin' ? 'LittleSkin' : 'Mojang') + '…';
        this.layout();
        if (role.provider === 'microsoft') {
          // 正版的「上传新披风」不支持：披风只能从已拥有的里选
          throw new AcctError('正版披风只能从账号已有的披风里选，不能上传新图', 'not_supported');
        }
        await Account.setCape(role, {
          dataUrl: this.pendingCape.dataUrl
        });
        this.pendingCape = null;
        this.note = '披风已上传并同步到账号！';
      } else if (this.cape === activeId) {
        // 没变：直接应用
        Account.applyRoleLook(role);
        this.note = '已应用（和账号当前披风一致）';
      } else if (this.cape === 'w:local:persist') {
        const d = Account.localCapeData();
        if (!d) throw new AcctError('还没有本机披风', 'no_cape');
        await Account.applyLocalCape(d);
        this.note = '已应用本机披风（没有同步到账号）';
      } else if (this.cape === null) {
        this.note = '正在清除账号披风…';
        this.layout();
        await Account.setCape(role, null);
        this.note = '已清除账号披风';
      } else {
        // 已有的账号披风：正版要设为 active；LittleSkin 只有当前这一件，直接应用
        if (role.provider === 'microsoft') {
          const rec = (tex.capes || []).find(c => acctRoleCapeId(role, c.url) === this.cape);
          if (!rec) throw new AcctError('这件披风已经不在账号里了，点刷新账号再试', 'no_cape');
          this.note = '正在把「' + (rec.alias || '披风') + '」设为账号当前披风…';
          this.layout();
          await Account.setCape(role, {
            id: rec.id
          });
          this.note = '已切换账号披风并同步！';
        } else {
          Account.applyRoleLook(role);
          this.note = '已应用（和账号当前披风一致）';
        }
      }
      this.cape = role.tex && role.tex.capeUrl ? acctRoleCapeId(role, role.tex.capeUrl) : (this.cape === 'w:local:persist' ? 'w:local:persist' : null);
      this.bad = false;
    } catch (e) {
      if (e && e.code === 'not_supported') {
        this.note = e.message + '。可以在官网衣柜更换后点「刷新账号」，或点「仅本机使用」。';
      } else this.note = '同步失败：' + (e && e.message || e);
      this.bad = true;
    }
    this.busy = false;
    if (this.game.ui.screen === this) this.layout();
  }
  async refresh() {
    if (this.busy || !this.role) return;
    this.busy = true;
    this.note = '正在刷新账号的皮肤与披风…';
    this.bad = false;
    this.layout();
    try {
      await Account.refreshRole(this.role, {
        apply: true,
        force: true
      });
      this.pendingSkin = null;
      this.pendingCape = null;
      await this.prepare();
      this.note = '已刷新：' + this.role.name;
      this.bad = false;
    } catch (e) {
      this.note = '刷新失败：' + (e && e.message || e);
      this.bad = true;
    }
    this.busy = false;
    if (this.game.ui.screen === this) this.layout();
  }
  back() {
    Skins.setPreview(null);
    this.game.ui.hideInput();
    if (this.parent) this.game.ui.open(this.parent);else this.game.ui.open(new RoleSelectScreen(this.game));
  }
  onEsc() {
    this.back();
  }
  mouseDown(ui, mx, my, b) {
    const P = this.pv();
    if (mx >= P.x && mx < P.x + P.w && my >= P.y && my < P.y + P.h) {
      this.drag = {
        x: mx,
        yaw: this.yaw
      };
      return;
    }
    super.mouseDown(ui, mx, my, b);
  }
  mouseMove(ui, mx) {
    if (this.drag && ui.mouse.down) this.yaw = this.drag.yaw + (mx - this.drag.x) * 0.03;else super.mouseMove(ui, mx);
  }
  mouseUp(ui) {
    this.drag = null;
    super.mouseUp(ui);
  }
  drawExtra(ui) {
    const c = ui.ctx,
      P = this.pv(),
      g = this.game;
    drawCard(c, P.x - 2, P.y - 2, P.w + 4, P.h + 4, false);
    if (!this.role) {
      Font.center(c, this.note, ui.w / 2, ui.h / 2 - 10, '#FF6060');
      return;
    }
    if (!this.drag) this.yaw += 0.01;
    Skins.setPreview(this.draftLook());
    const cv = g.renderer.playerPreview(g, ui, P.x, P.y, P.w, P.h, {
      yaw: this.yaw
    });
    Skins.setPreview(null);
    if (cv) {
      c.imageSmoothingEnabled = false;
      c.drawImage(cv, P.x, P.y, P.w, P.h);
    }
    Font.center(c, fitText(this.role.name, P.w - 4), P.x + P.w / 2, P.y + P.h + 4, '#E8B830');
    Font.center(c, this.role.provider === 'littleskin' ? 'LittleSkin' : '正版 Microsoft', P.x + P.w / 2, P.y + P.h + 15, '#A0A0A0');
    Font.center(c, '拖动可以转动 · 左边是预览', P.x + P.w / 2, P.y + P.h + 26, '#808080');
    Font.center(c, '换皮肤 / 披风：先在左边预览，再点「应用 / 上传并同步」', ui.w / 2, 20, '#A0A0A0');
    if (this.note) Font.center(c, fitText(this.note, ui.w - 12), ui.w / 2, ui.h - 52, this.bad ? '#FF6060' : '#A0A0A0');
    if (this.busy) Font.center(c, '…', ui.w / 2, ui.h - 68, '#E8B830');
  }
  faceOf(id) {
    if (this.faceCache.has(id)) return this.faceCache.get(id);
    Skins.load(id).then(cv => this.faceCache.set(id, cv)).catch(() => {});
    return null;
  }
  draw(ui) {
    // 先在 drawExtra 之后画按钮，再补图标 / tooltip（和 WardrobeScreen 一样）
    const pics = this.widgets.filter(w => w.skinIcon !== undefined || w.capeIcon !== undefined);
    const tips = this.widgets.filter(w => w.tip);
    for (const w of tips) {
      w.tip0 = w.tip;
      w.tip = null;
    }
    try {
      super.draw(ui);
    } finally {
      for (const w of tips) {
        w.tip = w.tip0;
        delete w.tip0;
      }
    }
    const c = ui.ctx;
    for (const w of pics) {
      c.strokeStyle = w.sel ? '#FFFFFF' : '#555555';
      c.lineWidth = 1;
      c.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
      if (w.skinIcon !== undefined) {
        const img = this.faceOf(w.skinIcon);
        if (img) {
          c.drawImage(img, 8, 8, 8, 8, w.x + 5, w.y + 5, w.w - 10, w.h - 10);
          c.drawImage(img, 40, 8, 8, 8, w.x + 4, w.y + 4, w.w - 8, w.h - 8);
        } else Font.center(c, '…', w.x + w.w / 2, w.y + w.h / 2 - 4, '#A0A0A0');
      } else if (w.capeIcon && !w.capeEmpty) {
        const had = Capes.get && Capes.get(w.capeIcon);
        if (had && Capes.drawFlat) Capes.drawFlat(c, w.capeIcon, w.x + 4, w.y + 3, 2, false);else {
          if (w.capeIcon && Account.ensureCape) Account.ensureCape(w.capeIcon).catch(() => {});
          Font.center(c, '…', w.x + w.w / 2, w.y + w.h / 2 - 4, '#A0A0A0');
        }
      } else if (w.capeEmpty) Font.center(c, '无', w.x + w.w / 2, w.y + w.h / 2 - 4, '#A0A0A0');
    }
    for (const w of tips) if (ui.hit(w)) ui.tooltip(w.tip.map(t => ({
      text: t
    })), ui.mouse.x, ui.mouse.y);
  }
}

// ---- 网络与安全：中继设置、设备码、加密说明 ----
class AccountNetScreen extends FormScreen {
  constructor(game, parent) {
    super(game, '账号网络与安全', parent);
    this.titleY = 14;
    this.busy = false;
    this.confirmClear = false;
    this.relay = AuthNet.relay;
  }
  layout() {
    const u = this.game.ui,
      cx = u.w / 2;
    this.fields = {};
    this.addField('relay', cx - 150, 94, 300, '中继地址（默认 https://crossproxy.me/；支持 {url} 占位或 ?url= 结尾）', 160);
    const mode = AuthNet.mode;
    this.widgets = [acctBtn(cx - 150, 122, 96, 20, '自动（推荐）', () => {
      AuthNet.mode = 'auto';
      this.say('已设为自动：直连被拦时自动改走中继');
      this.layout();
    }, {
      gold: mode === 'auto'
    }), acctBtn(cx - 50, 122, 96, 20, '仅直连', () => {
      AuthNet.mode = 'direct';
      this.say('已设为仅直连：不经过任何中继（被 CORS 拦下的接口会失败）');
      this.layout();
    }, {
      gold: mode === 'direct'
    }), acctBtn(cx + 50, 122, 100, 20, '仅中继', () => {
      AuthNet.mode = 'relay';
      this.say('已设为仅中继：所有账号请求都经中继转发');
      this.layout();
    }, {
      gold: mode === 'relay'
    }), acctBtn(cx - 150, 168, 96, 20, '保存中继地址', () => {
      AuthNet.relay = this.relay;
      this.say('中继地址已保存：' + AuthNet.relay);
      this.layout();
    }), acctBtn(cx - 50, 168, 96, 20, '恢复默认', () => {
      AuthNet.relay = '';
      this.relay = AuthNet.relay;
      this.say('已恢复默认中继');
      this.layout();
    }), acctBtn(cx + 50, 168, 100, 20, '复制设备码', () => {
      try {
        navigator.clipboard.writeText(AcctVault.deviceCode());
        this.say('设备码已复制：' + AcctVault.deviceCode());
      } catch (e) {}
      this.layout();
    })];
    this.widgets.push(acctBtn(cx - 150, u.h - 66, 160, 20, () => this.confirmClear ? '再点一次：确认清除全部凭证' : '清除全部角色与凭证…', () => {
      if (!this.confirmClear) {
        this.confirmClear = true;
        this.say('再点一次：会删除本机所有角色、加密凭证、皮肤缓存与设备码（各账号本身不受影响）', true);
        this.layout();
        return;
      }
      this.confirmClear = false;
      Account.clearAll().then(() => {
        this.say('已清除本机全部角色与凭证');
        this.layout();
      });
    }, {
      gold: this.confirmClear
    }), acctBtn(cx + 14, u.h - 66, 136, 20, '返回', () => this.back()));
  }
  submit() {
    AuthNet.relay = this.relay;
    this.say('中继地址已保存：' + AuthNet.relay);
    this.layout();
  }
  drawExtra(ui) {
    const c = ui.ctx,
      cx = ui.w / 2;
    const lines = [
      ['为什么需要中继？', '#FFFF55'],
      ['LittleSkin 与微软 / Mojang 的接口不允许浏览器跨域直连（实测），', '#A0A0A0'],
      ['所以「自动」会在直连被拦时改用中继转发；密码和令牌会经过该中继。', '#A0A0A0'],
      ['介意的话可在上面填自建中继，或切「仅直连」（大多数登录会失败）。', '#A0A0A0'],
      ['凭证加密：' + (AcctVault.hasSubtle() ? 'AES-256-GCM · PBKDF2-SHA256 × ' + AcctVault.iterationCount : '当前页面不是 HTTPS，WebCrypto 不可用（不会保存凭证）'), AcctVault.hasSubtle() ? '#55FF55' : '#FF6060'],
      ['设备码：' + AcctVault.deviceCode() + '（本机随机 ID + 浏览器环境指纹参与密钥派生）', '#E0E0E0'],
      ['密钥只在本机派生，密文在 localStorage（mcjs-acct-vault）；密码从不保存。', '#A0A0A0'],
      ['提示：设备/浏览器环境变化后需要重新登录（旧密文解不开了）。', '#808080']
    ];
    let y = 30;
    for (const [t, col] of lines) {
      Font.draw(c, fitText(t, ui.w - 12), Math.max(6, cx - 150), y, col);
      y += 11;
    }
    this.drawFields(ui);
  }
  onEsc() {
    AuthNet.relay = this.relay;
    this.back();
  }
}

// ===========================================================================
// 七、把「名字」入口换成角色选择（screens.js 里真正打开 NameScreen 的地方）
// ===========================================================================
(() => {
  const isNameLabel = l => {
    try {
      return /^名字：/.test(String(typeof l === 'function' ? l() : l || ''));
    } catch (e) {
      return false;
    }
  };
  const applyRoleWidget = w => {
    w.label = () => Account.titleLabel();
    w.w = Math.min(170, Font.width(Account.titleLabel()) + 14);
    w.tip = ['角色：添加 / 切换 LittleSkin 或正版角色（离线名字也在这里改）'];
    w.onClick = () => w._acctGame.ui.open(new RoleSelectScreen(w._acctGame, w._acctParent));
  };
  const bind = (w, g, parent) => {
    w._acctGame = g;
    w._acctParent = parent;
  };
  if (typeof TitleScreen !== 'undefined') {
    const lay = TitleScreen.prototype.layout;
    TitleScreen.prototype.layout = function () {
      lay.call(this);
      for (const w of this.widgets) {
        if (w && w.x === 4 && w.y === 4 && isNameLabel(w.label)) {
          bind(w, this.game, this);
          applyRoleWidget(w);
        }
      }
    };
  }
  if (typeof OptionsScreen !== 'undefined') {
    const lay = OptionsScreen.prototype.layout;
    OptionsScreen.prototype.layout = function () {
      lay.call(this);
      for (const w of this.widgets) {
        if (w && isNameLabel(w.label)) {
          bind(w, this.game, this);
          applyRoleWidget(w);
        }
      }
    };
  }
})();

// ===========================================================================
// 八、启动：解保险箱 → 应用名字 → 静默刷新当前角色的皮肤/披风
// ===========================================================================
Account.ready = Account.init();
(() => {
  const apply = () => {
    Account.applyName();
    // 等 Game 建好再刷一次名字（main.js 的 load 回调是 async 的）
    let tries = 0;
    const t = setInterval(() => {
      Account.applyName();
      if (++tries > 40) clearInterval(t);
    }, 250);
  };
  const refresh = () => {
    setTimeout(() => {
      Account.autoRefresh().catch(() => {});
    }, 1500);
  };
  if (typeof window === 'undefined') return;
  if (document.readyState === 'complete') {
    setTimeout(apply, 0);
    refresh();
  } else window.addEventListener('load', () => {
    setTimeout(apply, 0);
    refresh();
  });
})();

// ---------------------------------------------------------------------------
// 旧的账号相关界面：保留同名空壳（万一还有入口指向它们，只显示说明，不会报错）。
// LoginScreen 现在打开真正的角色选择页（原来的登录入口）。
// ---------------------------------------------------------------------------
function drawCard(c, x, y, w, h, gold) {
  c.fillStyle = 'rgba(0,0,0,0.55)';
  c.fillRect(x, y, w, h);
  c.strokeStyle = gold ? '#E8B830' : '#555555';
  c.lineWidth = 1;
  c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  if (gold) {
    c.fillStyle = 'rgba(232,184,48,0.10)';
    c.fillRect(x + 1, y + 1, w - 2, h - 2);
  }
}

// ---- 进世界的门槛：不再有登录，直接放行 ----
function singleGate(g, then) {
  then();
}

// ---- 联机门槛：不再有登录，直接放行 ----
async function onlineGate(g, then) {
  then();
}

class RemovedAccountScreen extends MenuScreen {
  constructor(game, title, next) {
    super(game, title || '账号');
    this.next = next || null;
    this.note = '这个版本已经去掉账号、关注和三连解锁，所有内容都可以直接用。';
  }
  layout() {
    const u = this.game.ui;
    this.widgets = [{
      x: u.w / 2 - 60,
      y: u.h / 2 + 30,
      w: 120,
      h: 20,
      label: '返回',
      onClick: () => {
        const n = this.next;
        this.next = null;
        if (n) n();else this.game.ui.open(new TitleScreen(this.game));
      }
    }];
  }
  drawExtra(ui) {
    Font.center(ui.ctx, this.note, ui.w / 2, ui.h / 2, '#E0E0E0');
  }
}
class LoginScreen extends RoleSelectScreen {
  constructor(game, next, back) {
    super(game, back || null);
    this.next = next || null;
  }
}
class CodeLoginScreen extends RemovedAccountScreen {
  constructor(game, parent) {
    super(game, '识别码登录', () => parent && game.ui.open(parent));
  }
}
class CodeShowScreen extends RemovedAccountScreen {
  constructor(game, code, next) {
    super(game, '识别码', next);
  }
}
class AccountScreen extends RemovedAccountScreen {
  constructor(game, parent) {
    super(game, '角色', () => parent && game.ui.open(parent));
  }
}
class FrozenScreen extends RemovedAccountScreen {
  constructor(game, parent) {
    super(game, '封禁', () => parent && game.ui.open(parent));
  }
}
class BanNameScreen extends RemovedAccountScreen {
  constructor(game, parent) {
    super(game, '改名', () => parent && game.ui.open(parent));
  }
}
class AdminScreen extends RemovedAccountScreen {
  constructor(game, parent) {
    super(game, '管理', () => parent && game.ui.open(parent));
  }
}
class UnlockScreen extends RemovedAccountScreen {
  constructor(game, parent, msg, next) {
    super(game, '解锁', next);
    this.note = '不需要解锁了：皮肤、披风、模组和联机都已经直接开放。';
  }
}
class FollowGateScreen extends RemovedAccountScreen {
  constructor(game, parent, next) {
    super(game, '关注', next);
  }
}
class ToyDiagScreen extends RemovedAccountScreen {
  constructor(game, parent) {
    super(game, '诊断', () => parent && game.ui.open(parent));
  }
}
