/*
 * 酷狗歌单源（kugou-playlist-source）— main 入口（宿主主进程）
 *
 * 职责：
 *   1. 登录 = 手机号 + 短信验证码（酷狗 /v7/send_mobile_code 发码、
 *      /v7/login_by_verifycode 验码）。登录成功响应自带 t1+token，天然在酷狗
 *      login_token 续签链上；凭据（token/t1/userid/设备指纹）只存本模组自己的
 *      数据目录（safeStorage 加密），不读取宿主或其他模组的任何数据。
 *      注：扫码登录已移除（裸 token 被歌单网关风控 20017 且进不了续签链 20018）；
 *      亦不提供任何读取宿主会话的路径（Awesome-Folia #303 审查要求，凭据必须
 *      由用户在本模组界面亲自登录获得）。
 *   2. 歌单拉取：登录态下调 cloudlist 的 /v7/get_all_list（歌单列表）与
 *      /v4/get_list_all_file（歌单曲目），内存缓存 30 分钟。
 *   3. 官方推荐：每日推荐 + 推荐页全部 6 张卡片（top_card_youth，同 30 分钟缓存）。
 *   4. RPC 通道（给其他模组消费，如 AI 推荐音乐）：
 *      kugou-auth.status / kugou-auth.sms-send / kugou-auth.sms-login
 *      / kugou-auth.logout / kugou-playlists.get / kugou-playlists.refresh
 *      / kugou-recommendations.get
 *
 * 请求全部用 Node fetch 直连酷狗接口，签名算法与内置酷狗音源的 KuGouMusicApi
 * （lite 平台）一致：android 签名 MD5(盐+参数+盐)、login_token 的 RSA+AES 参数。
 * 零第三方依赖。
 *
 * 凭据安全：cookie 只在内存与 safeStorage 加密后的文件里存在，绝不进日志、
 * 不明文落盘、不发给渲染进程。
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------- 常量

// lite（酷狗概念版）平台的签名盐与标识，与 KuGouMusicApi 一致
const SALT_ANDROID_LITE = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
// 登录续签（login_token）用更高的 clientver：打包参考值 1144 会得到 34102「版本过低」，
// 实测 ≥11083 才被接受（风控版本校验，2026-12 验证）。
const LITE_APPID = 3116;
const LITE_CLIENTVER = 1144;
const RENEW_CLIENTVER = 11083;
const LOGIN_TOKEN_URL = 'http://login.user.kugou.com/v5/login_by_token';
// login_token 的 t1/t2 参数 AES 密钥（与 KuGouMusicApi lite 平台一致）
const LT_KEY = 'c24f74ca2820225badc01946dba4fdf7';
const LT_IV = 'adc01946dba4fdf7';
const LT_T2_KEY = 'fd14b35e3f81af3817a20ae7adae7020';
const LT_T2_IV = '17a20ae7adae7020';
const LT_T1_KEY = '5e4ef500e9597fe004bd09a46d8add98';
const LT_T1_IV = '04bd09a46d8add98';
// RSA 公钥默认是酷狗 lite 平台的官方公钥；单元测试经环境变量注入自己的密钥对，
// 以便 mock 端用私钥解开 p 参数（生产环境不受影响）。
const RSA_LITE_PUBLIC_KEY = process.env.KUGOU_PS_RSA_PUB || [
  '-----BEGIN PUBLIC KEY-----',
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO0',
  '1rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTX',
  'LgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ0',
  '8/q6ifSioBszvb3QiwIDAQAB',
  '-----END PUBLIC KEY-----',
].join('\n');

const USER_AGENT = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const KG_RF = 'B9EDA08A64250DEFFBCADDEE00F8F25F';

const GATEWAY_URL = 'https://gateway.kugou.com';

const SESSION_FILE = 'session.bin'; // safeStorage 密文
const EXPORT_FILE = 'export.json';  // 给其他模组消费的磁盘交接文件（见 writeExport）
const CACHE_TTL_MS = 30 * 60 * 1000; // 歌单缓存 30 分钟
const ENDPOINT_GAP_MS = 800;        // 同一端点最小间隔
const RATE_LIMIT_COOLDOWN_MS = 45000; // 429 冷却
const REQUEST_TIMEOUT_MS = 15000;
const PLAYLIST_PAGESIZE = 30;
// 磁盘交接限额：export.json 只放推荐有用的精简字段，防止文件无限膨胀。
const EXPORT_PLAYLISTS_MAX = 30;    // 最多写这么多张歌单
const EXPORT_RECS_CAP = 60;         // 官方推荐最多写这么多首
const EXPORT_TRACKS_PER_PLAYLIST = 100; // 每张歌单最多写这么多首曲目

// ---------------------------------------------------------------- 工具

const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');

/* android 平台签名：MD5(盐 + key=value按字典序拼接 + data + 盐)，值为对象时 JSON.stringify */
const signatureAndroid = (params, data) =>
  md5(
    SALT_ANDROID_LITE +
    Object.keys(params)
      .sort()
      .map((k) => `${k}=${typeof params[k] === 'object' && params[k] !== null ? JSON.stringify(params[k]) : params[k]}`)
      .join('') +
    (data || '') +
    SALT_ANDROID_LITE,
  );

// ---------------------------------------------------------------- 设备身份

function createDeviceCookies() {
  // 设备身份：本模组自己的随机设备（与任何其他会话无关）
  const guid = crypto.randomUUID();
  const mac = Array.from(crypto.randomBytes(6))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(':')
    .toUpperCase();
  return {
    KUGOU_API_PLATFORM: 'lite',
    KUGOU_API_GUID: guid,
    KUGOU_API_MID: BigInt(`0x${md5(guid)}`).toString(10),
    KUGOU_API_DEV: crypto.randomBytes(5).toString('hex').toUpperCase(),
    KUGOU_API_MAC: mac,
    KUGOU_API_WEBGL: BigInt(`0x${crypto.randomBytes(8).toString('hex').toUpperCase()}`).toString(10),
  };
}

// ---------------------------------------------------------------- 激活

function activate(api) {
  const log = {
    info: (...a) => { try { api.log.info(...a); } catch { /* 忽略 */ } },
    warn: (...a) => { try { api.log.warn(...a); } catch { /* 忽略 */ } },
    error: (...a) => { try { api.log.error(...a); } catch { /* 忽略 */ } },
  };

  // ---------- 凭据持久化（safeStorage 加密） ----------
  const sessionPath = path.join(api.storage.paths.data, SESSION_FILE);
  const electronOf = () => {
    try { return require('electron'); } catch { return null; }
  };
  const sealAvailable = () => {
    const electron = electronOf();
    return Boolean(electron?.safeStorage?.isEncryptionAvailable?.() && electron.safeStorage.isEncryptionAvailable());
  };

  const state = {
    device: createDeviceCookies(), // 设备 cookie（不敏感，无需加密）
    session: null,                 // 登录 cookie { token, userid, nickname?, dfid, ... }
    sessionLoaded: false,
    qr: null,                      // { key, startedAt, timer, regenerateOnce }
    cache: { playlists: null, tracksByPlaylist: null, fetchedAt: 0, promise: null, recommendations: null, recPromise: null },
    smsSentTo: null,               // 已发验证码的手机号（脱敏）
    endpointLastCall: new Map(),   // 端点 → 上次调用时刻（限频）
    cooldownUntil: 0,              // 429 全局冷却
  };

  const loadSession = () => {
    if (state.sessionLoaded) return state.session;
    state.sessionLoaded = true;
    try {
      if (!fs.existsSync(sessionPath)) return null;
      const electron = electronOf();
      if (!electron?.safeStorage) return null;
      const sealed = fs.readFileSync(sessionPath);
      if (!sealAvailable()) {
        log.warn('[酷狗歌单源] 本机 safeStorage 不可用，跳过读取已存凭据');
        return null;
      }
      const plain = electron.safeStorage.decryptString(sealed);
      const parsed = JSON.parse(plain);
      if (parsed && typeof parsed.token === 'string' && parsed.token) {
        // 酷狗 token 与签发时的设备指纹（dfid/mid/guid/dev/mac）绑定：请求时设备不一致
        // 会得到 error_code=20017。所以会话里存了完整设备身份，恢复登录时一并还原。
        if (parsed.device && typeof parsed.device === 'object') {
          state.device = { ...state.device, ...parsed.device };
        } else if (parsed.dfid) {
          // 旧版会话（v1.0.0 初版）只存了 dfid：mid 无法还原，凭据已不可用，要求重登
          log.warn('[酷狗歌单源] 旧版登录凭据缺少设备指纹，请在本模组面板重新登录');
          try { fs.rmSync(sessionPath, { force: true }); } catch { /* 忽略 */ }
          state.session = null;
          return null;
        }
        state.session = parsed;
        log.info('[酷狗歌单源] 已从本机加密存储恢复登录态');
      }
    } catch (error) {
      log.warn('[酷狗歌单源] 读取登录凭据失败（忽略，按未登录处理）', String(error && error.message || error));
      state.session = null;
    }
    return state.session;
  };

  const saveSession = (session) => {
    try {
      // 完整设备身份随会话一起加密落盘：token 与签发时的设备指纹绑定（见 loadSession 注释）
      const fullSession = { ...session, device: { ...state.device } };
      const electron = electronOf();
      if (!electron?.safeStorage || !sealAvailable()) {
        log.warn('[酷狗歌单源] safeStorage 不可用，登录凭据本次不落盘（重启后需重新登录）');
        state.session = fullSession;
        return false;
      }
      const sealed = electron.safeStorage.encryptString(JSON.stringify(fullSession));
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(sessionPath, sealed);
      state.session = fullSession;
      return true;
    } catch (error) {
      log.error('[酷狗歌单源] 保存登录凭据失败', String(error && error.message || error));
      state.session = { ...session, device: { ...state.device } };
      return false;
    }
  };

  const clearSession = () => {
    try { fs.rmSync(sessionPath, { force: true }); } catch { /* 忽略 */ }
    state.session = null;
    state.cache.playlists = null;
    state.cache.tracksByPlaylist = null;
    state.cache.fetchedAt = 0;
  };

  // ---------- 限频 ----------
  const paced = async (endpoint, run) => {
    const now = Date.now();
    if (now < state.cooldownUntil) {
      const waitSec = Math.ceil((state.cooldownUntil - now) / 1000);
      throw new Error(`酷狗接口限频冷却中（${waitSec} 秒后重试）`);
    }
    const last = state.endpointLastCall.get(endpoint) || 0;
    const wait = last + ENDPOINT_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    state.endpointLastCall.set(endpoint, Date.now());
    try {
      return await run();
    } catch (error) {
      const message = String((error && error.message) || error);
      if (/\b429\b|rate.?limit|频繁/i.test(message)) {
        state.cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
        log.warn(`[酷狗歌单源] ${endpoint} 触发限频，冷却 ${RATE_LIMIT_COOLDOWN_MS / 1000} 秒`);
      }
      throw error;
    }
  };

  // ---------- HTTP 底层 ----------
  const baseHeaders = (device) => ({
    'User-Agent': USER_AGENT,
    dfid: device.dfid || '-',
    clienttime: String(Math.floor(Date.now() / 1000)),
    mid: String(device.KUGOU_API_MID || '-'),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': KG_RF,
  });

  const fetchWithTimeout = async (url, init = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  const describeHttpError = (error) => {
    if (error && error.name === 'AbortError') return '请求酷狗接口超时';
    if (error && /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|fetch failed/i.test(String(error.message || error))) {
      return '网络不可用或酷狗服务无法连接';
    }
    return String((error && error.message) || error);
  };

  // 网关请求（android 签名；x-router 指定真实服务）
  const gatewayRequest = async (endpoint, { url, method = 'GET', params = {}, data, headers = {}, cookie }) => {
    const device = state.device;
    const clienttime = Math.floor(Date.now() / 1000);
    const defaultParams = {
      dfid: device.dfid || '-',
      mid: String(device.KUGOU_API_MID || '-'),
      uuid: '-',
      appid: LITE_APPID,
      clientver: LITE_CLIENTVER,
      clienttime,
    };
    if (cookie?.token) defaultParams.token = cookie.token;
    if (cookie?.userid && cookie.userid !== 0) defaultParams.userid = cookie.userid;
    const merged = Object.assign({}, defaultParams, params);
    const bodyStr = data === undefined ? '' : (typeof data === 'object' && data !== null ? JSON.stringify(data) : String(data));
    merged.signature = signatureAndroid(merged, bodyStr);
    const qs = Object.entries(merged)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const full = `${GATEWAY_URL}${url}?${qs}`;
    const response = await fetchWithTimeout(full, {
      method,
      headers: {
        ...baseHeaders(device),
        clienttime: String(clienttime),
        ...headers,
      },
      body: method === 'POST' && bodyStr ? bodyStr : undefined,
    });
    if (response.status === 429) {
      const err = new Error(`酷狗接口限频（HTTP 429）：${endpoint}`);
      err.isRateLimit = true;
      throw err;
    }
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    if (typeof body === 'object' && body !== null) {
      const errorCode = Number(body.error_code ?? body.errcode ?? 0);
      if (Number(body.status) === 0 && errorCode !== 0) {
        const err = new Error(`酷狗接口错误（${endpoint}）：${body.msg || body.error || ('error_code=' + errorCode)}`);
        err.upErrorCode = errorCode;
        throw err;
      }
    }
    return body;
  };

  // ---------- 登录续签（login_token） ----------
  /* 酷狗的稳定会话是「续签链」：login_token 用现有 token+t1 签发新 token+t1，t1 链永续。
   * 扫码（qr）直发的裸 token 不在链上：歌单网关（v7）风控拒绝（20017），也不能续签（20018）——扫码登录已移除。
   * 登录路径 = 手机号+验证码（见 loginWithSmsCode），成功响应自带 t1，直接进入续签链；
   * 有 t1 的会话再定期 login_token 续签保持链活跃（clientver 用 RENEW_CLIENTVER）。
   */
  const aesHex = (data, key, iv) => {
    const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key, 'utf8'), Buffer.from(iv, 'utf8'));
    const plain = typeof data === 'string' ? data : JSON.stringify(data);
    return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('hex');
  };

  const loginTokenRenew = async (cookie) => {
    const device = cookie.device || state.device;
    const dateNow = Date.now();
    const clienttime = Math.floor(dateNow / 1000);
    const tempKey = crypto.randomBytes(8).toString('hex');
    const epKeyFull = md5(tempKey).substring(0, 32);
    const epIv = epKeyFull.substring(epKeyFull.length - 16);
    const dataMap = {
      dfid: cookie.dfid || device.dfid || '-',
      p3: aesHex(JSON.stringify({ clienttime, token: cookie.token }), LT_KEY, LT_IV),
      plat: 1,
      t1: cookie.t1 ? aesHex(`${cookie.t1}|${dateNow}`, LT_T1_KEY, LT_T1_IV) : aesHex(`|${dateNow}`, LT_T1_KEY, LT_T1_IV),
      t2: aesHex(`${device.KUGOU_API_GUID || ''}|0f607264fc6318a92b9e13c65db7cd3c|${device.KUGOU_API_MAC || ''}|${device.KUGOU_API_DEV || ''}|${dateNow}`, LT_T2_KEY, LT_T2_IV),
      t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
      pk: crypto
        .publicEncrypt(
          { key: RSA_LITE_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
          Buffer.from(JSON.stringify({ clienttime_ms: dateNow, key: tempKey }), 'utf8'),
        )
        .toString('hex')
        .toUpperCase(),
      params: aesHex('{}', epKeyFull, epIv),
      userid: cookie.userid,
      clienttime_ms: dateNow,
      dev: device.KUGOU_API_DEV,
    };
    const body = JSON.stringify(dataMap);
    const params = {
      dfid: cookie.dfid || device.dfid || '-',
      mid: String(device.KUGOU_API_MID || '-'),
      uuid: '-',
      appid: LITE_APPID,
      clientver: RENEW_CLIENTVER,
      clienttime,
      userid: cookie.userid,
      token: cookie.token,
    };
    params.signature = signatureAndroid(params, body);
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const response = await fetchWithTimeout(`${LOGIN_TOKEN_URL}?${qs}`, {
      method: 'POST',
      headers: { ...baseHeaders(device), clienttime: String(clienttime) },
      body,
    });
    const result = await response.json().catch(() => null);
    if (!result) throw new Error('login_token 响应无法解析');
    if (Number(result.status) === 1 && result.data) {
      let renewed = {
        token: result.data.token,
        t1: result.data.t1 || null,
        nickname: result.data.nickname || result.data.username || null,
      };
      // secu_params（AES, key=tempKey 的 md5）里带真正的 token（顶层 token 通常缺省）
      if (!renewed.token && result.data.secu_params) {
        try {
          const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(epKeyFull, 'utf8'), Buffer.from(epIv, 'utf8'));
          const plain = Buffer.concat([decipher.update(Buffer.from(result.data.secu_params, 'hex')), decipher.final()]).toString('utf8');
          const parsed = JSON.parse(plain);
          renewed = {
            token: parsed.token || renewed.token,
            t1: parsed.t1 || renewed.t1,
            nickname: renewed.nickname || parsed.nickname || parsed.username || null,
          };
        } catch { /* secu_params 解析失败忽略 */ }
      }
      if (!renewed.token) throw new Error('login_token 成功但未返回新 token');
      return renewed;
    }
    const err = new Error(`login_token 失败：${result.data || result.msg || result.error || ('error_code=' + result.error_code)}`);
    err.upErrorCode = result.error_code;
    throw err;
  };

  // ---------- 短信验证码登录 ----------
  /* 与 KuGouMusicApi 的 /captcha/sent（发码）和 /login/cellphone（验码登录）一致。
   * 登录成功响应自带 t1+token（secu_params），天然在续签链上——这是凭据来源的唯一途径，
   * 不读取宿主或其他模组的任何数据（Awesome-Folia #303 审查要求）。 */
  const SMS_SEND_URL = 'http://login.user.kugou.com/v7/send_mobile_code';
  const SMS_LOGIN_URL = 'https://loginserviceretry.kugou.com/v7/login_by_verifycode';
  const SMS_LOGIN_UA = 'Android16-1070-11440-130-0-LOGIN-wifi';

  const normalizeMobile = (mobile) => {
    const digits = String(mobile || '').replace(/\D/g, '');
    if (!/^1\d{10}$/.test(digits)) throw new Error('手机号格式不正确（应为 11 位大陆手机号）');
    return digits;
  };

  // 发送验证码（businessid=5 为登录用途）
  const sendSmsCode = async (mobileRaw) => {
    const mobile = normalizeMobile(mobileRaw);
    const device = state.device;
    const body = JSON.stringify({ businessid: 5, mobile, plat: 3 });
    const params = {
      dfid: device.dfid || '-',
      mid: String(device.KUGOU_API_MID || '-'),
      uuid: '-',
      appid: LITE_APPID,
      clientver: LITE_CLIENTVER,
      clienttime: Math.floor(Date.now() / 1000),
    };
    params.signature = signatureAndroid(params, body);
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const response = await fetchWithTimeout(`${SMS_SEND_URL}?${qs}`, {
      method: 'POST',
      headers: { ...baseHeaders(device), 'User-Agent': SMS_LOGIN_UA },
      body,
    });
    const result = await response.json().catch(() => null);
    if (result && Number(result.status) === 1) return { ok: true };
    const err = new Error(`验证码发送失败：${(result && (result.error || result.msg)) || ('error_code=' + (result && result.error_code))}`);
    err.upErrorCode = result && result.error_code;
    throw err;
  };

  // 验证码登录：成功响应自带 t1+token（secu_params），存入自己的会话
  const loginWithSmsCode = async (mobileRaw, codeRaw) => {
    const mobile = normalizeMobile(mobileRaw);
    const code = String(codeRaw || '').replace(/\D/g, '');
    if (!/^\d{4,8}$/.test(code)) throw new Error('验证码格式不正确');
    const device = state.device;
    const dateNow = Date.now();
    const clienttime = Math.floor(dateNow / 1000);
    // params 加密：tempKey 随机 16 位小写，key=md5(tempKey)[0:32]，iv=后16（与 KuGouMusicApi 一致）
    const tempKey = crypto.randomBytes(8).toString('hex');
    const encKeyFull = md5(tempKey).substring(0, 32);
    const encIv = encKeyFull.substring(encKeyFull.length - 16);
    const encryptedParams = aesHex(JSON.stringify({ mobile, code }), encKeyFull, encIv);
    const dataMap = {
      plat: 1,
      support_multi: 1,
      t1: aesHex(`|${dateNow}`, LT_T1_KEY, LT_T1_IV),
      t2: aesHex(`${device.KUGOU_API_GUID || ''}|0f607264fc6318a92b9e13c65db7cd3c|${device.KUGOU_API_MAC || ''}|${device.KUGOU_API_DEV || ''}|${dateNow}`, LT_T2_KEY, LT_T2_IV),
      clienttime_ms: dateNow,
      mobile: `${mobile.substring(0, 2)}*****${mobile.substring(10, 11)}`,
      key: md5(`${LITE_APPID}${SALT_ANDROID_LITE}${LITE_CLIENTVER}${dateNow}`),
      pk: crypto
        .publicEncrypt(
          { key: RSA_LITE_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
          Buffer.from(JSON.stringify({ clienttime_ms: dateNow, key: tempKey }), 'utf8'),
        )
        .toString('hex')
        .toUpperCase(),
      params: encryptedParams,
      dfid: device.dfid || crypto.randomUUID().replace(/-/g, '').substring(0, 24).toUpperCase(),
      dev: device.KUGOU_API_DEV,
      gitversion: '5f0b7c4',
    };
    const body = JSON.stringify(dataMap);
    const params = {
      dfid: dataMap.dfid,
      mid: String(device.KUGOU_API_MID || '-'),
      uuid: '-',
      appid: LITE_APPID,
      clientver: RENEW_CLIENTVER,
      clienttime,
    };
    params.signature = signatureAndroid(params, body);
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const response = await fetchWithTimeout(`${SMS_LOGIN_URL}?${qs}`, {
      method: 'POST',
      headers: { ...baseHeaders(device), 'User-Agent': SMS_LOGIN_UA, 'support-calm': '1' },
      body,
    });
    const result = await response.json().catch(() => null);
    if (!result) throw new Error('登录响应无法解析');
    if (Number(result.status) !== 1 || !result.data) {
      const err = new Error(`登录失败：${result.error || result.msg || ('error_code=' + result.error_code)}`);
      err.upErrorCode = result.error_code;
      throw err;
    }
    // secu_params（AES，key=tempKey 的 md5）里带 token；t1 在 data 顶层
    let token = result.data.token || null;
    if (!token && result.data.secu_params) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(encKeyFull, 'utf8'), Buffer.from(encIv, 'utf8'));
        const plain = Buffer.concat([decipher.update(Buffer.from(result.data.secu_params, 'hex')), decipher.final()]).toString('utf8');
        const parsed = JSON.parse(plain);
        token = parsed.token || token;
      } catch { /* secu_params 解析失败忽略 */ }
    }
    if (!token) throw new Error('登录成功但未返回 token，请重试');
    const session = {
      token: String(token),
      userid: String(result.data.userid || ''),
      nickname: result.data.nickname || result.data.username || null,
      t1: result.data.t1 || null,
      vipType: result.data.vip_type != null ? String(result.data.vip_type) : null,
      dfid: dataMap.dfid,
      signedInAt: Date.now(),
    };
    if (!session.userid) throw new Error('登录成功但未返回 userid，请重试');
    saveSession(session);
    invalidateCache();
    refreshCache().catch((error) => log.warn('[酷狗歌单源] 登录后预热歌单失败', String(error && error.message || error)));
    writeExport();
    log.info(`[酷狗歌单源] 验证码登录成功（用户 ${session.nickname || session.userid}）`);
    return session;
  };

  // 歌单接口 20017（会话被风控）时的提示
  const withSessionRetry = async (run) => {
    try {
      return await run();
    } catch (error) {
      const message = String((error && error.message) || error);
      if (!/20017/.test(message)) throw error;
      throw new Error('酷狗歌单网关拒绝了当前会话（20017），请在本模组面板重新登录');
    }
  };

  // 登出：清除本机凭据、缓存与磁盘交接文件
  const logout = async () => {
    clearSession();
    removeExport();
    log.info('[酷狗歌单源] 已登出并清除本机凭据');
  };

  // ---------- 歌单拉取 ----------

  // 把酷狗曲目条目规整为统一的 {id,title,artist,album}
  const textOf = (value) => (value === undefined || value === null ? '' : String(value));
  const pickField = (raw, names) => {
    for (const name of names) {
      if (raw && raw[name] !== undefined && raw[name] !== null && raw[name] !== '') return raw[name];
    }
    return undefined;
  };

  const normalizeSong = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const base = typeof raw.base === 'object' && raw.base !== null ? raw.base : {};
    const audioInfo = typeof raw.audio_info === 'object' && raw.audio_info !== null
      ? raw.audio_info
      : (typeof raw.audioInfo === 'object' && raw.audioInfo !== null ? raw.audioInfo : {});
    const id = textOf(pickField(raw, ['MixSongID', 'mixsongid', 'mixSongId', 'ID', 'id'])
      ?? pickField(base, ['MixSongID', 'mixsongid', 'songid', 'ID', 'id']));
    const title = textOf(pickField(raw, ['SongName', 'songname', 'songName', 'ori_audio_name', 'name', 'FileName', 'filename'])
      ?? pickField(base, ['songname', 'SongName', 'name'])
      ?? pickField(audioInfo, ['ori_audio_name', 'audio_name']));
    // 歌手：singers 数组或 SingerName 字符串
    let artist = '';
    let singers = pickField(raw, ['Singers', 'singers', 'singerinfo', 'authors']);
    if (!Array.isArray(singers)) singers = pickField(base, ['singers', 'Singers']);
    if (Array.isArray(singers) && singers.length > 0) {
      artist = singers
        .map((s) => textOf((s && (s.name || s.author_name || (s.base && (s.base.name || s.base.author_name)))) || ''))
        .filter(Boolean)
        .join('/');
    }
    if (!artist) {
      artist = textOf(pickField(raw, ['SingerName', 'singername', 'author_name']));
      if (!artist) artist = textOf(pickField(base, ['singername', 'author_name']));
    }
    // 专辑：顶层字段 → album_info 嵌套对象 → base。注意 ?? 链不能混入 ''（会截断后续分支）
    let albumInfoObj = null;
    for (const key of ['album_info', 'albumInfo', 'album']) {
      if (raw[key] && typeof raw[key] === 'object') { albumInfoObj = raw[key]; break; }
    }
    let album = textOf(pickField(raw, ['AlbumName', 'album_name', 'albumname']));
    if (!album && albumInfoObj) album = textOf(pickField(albumInfoObj, ['name', 'album_name', 'albumname']));
    if (!album) album = textOf(pickField(base, ['album_name', 'albumname', 'AlbumName']));
    const hash = textOf(pickField(raw, ['FileHash', 'fileHash', 'hash', 'Hash'])
      ?? pickField(audioInfo, ['hash', 'hash_128']));
    if (!id && !title) return null;
    return {
      id: id || hash || title,
      title,
      artist: artist || '未知歌手',
      album: album || '',
      source: 'kugou',
      ...(hash ? { hash } : {}),
    };
  };

  const listOf = (response) => {
    const data = response && typeof response === 'object' ? response.data : null;
    if (!data) return [];
    const candidates = [data.lists, data.list, data.songs, data.info, data.datas, data.tracks, data];
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) return candidate;
      if (candidate && typeof candidate === 'object' && Array.isArray(candidate.list)) return candidate.list;
    }
    return [];
  };

  const totalOf = (response) => {
    const data = response && typeof response === 'object' ? response.data : null;
    if (!data) return 0;
    for (const key of ['total', 'list_count', 'total_count', 'count']) {
      const value = Number(data[key]);
      if (Number.isFinite(value) && value >= 0) return value;
    }
    return 0;
  };

  const fetchPlaylistsPage = async (page) => {
    const session = state.session;
    const userid = session.userid;
    const token = session.token;
    const dataMap = { userid, token, total_ver: 979, type: 2, page, pagesize: PLAYLIST_PAGESIZE };
    return withSessionRetry(() => paced('user_playlist', () => gatewayRequest('user_playlist', {
      url: '/v7/get_all_list',
      method: 'POST',
      data: dataMap,
      params: { plat: 1, userid: Number(userid), token },
      cookie: session,
      headers: { 'x-router': 'cloudlist.service.kugou.com' },
    })));
  };

  const fetchPlaylistTracksPage = async (listid, page) => {
    const session = state.session;
    const dataMap = {
      listid,
      userid: session.userid,
      area_code: 1,
      show_relate_goods: 0,
      pagesize: PLAYLIST_PAGESIZE,
      allplatform: 1,
      show_cover: 1,
      type: 0,
      token: session.token,
      page,
    };
    return withSessionRetry(() => paced('playlist_track_all', () => gatewayRequest('playlist_track_all', {
      url: '/v4/get_list_all_file',
      method: 'POST',
      data: dataMap,
      cookie: session,
      headers: { 'x-router': 'cloudlist.service.kugou.com' },
    })));
  };

  const normalizePlaylistItem = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    // 相册（购买的专辑）不算歌单：source=2 或带 musiclib_id 的收藏专辑
    const isAlbum = Number(raw.source) === 2 || raw.musiclib_id !== undefined || raw.musicLibId !== undefined;
    if (isAlbum) return null;
    const id = textOf(pickField(raw, ['global_collection_id', 'globalCollectionId', 'specialid', 'specialId', 'id', 'listid']));
    const name = textOf(pickField(raw, ['name', 'listname', 'specialname']));
    if (!id || !name) return null;
    const countValue = pickField(raw, ['song_count', 'count', 'm_count', 'total', 'music_num']);
    const trackCount = Number(countValue);
    return {
      id,
      name,
      trackCount: Number.isFinite(trackCount) && trackCount >= 0 ? trackCount : null,
      // listid：/v4/get_list_all_file 用它取曲目（创建/收藏的歌单才有）
      listid: textOf(pickField(raw, ['listid', 'list_id', 'ListId'])) || null,
    };
  };

  const invalidateCache = () => {
    state.cache.playlists = null;
    state.cache.tracksByPlaylist = null;
    state.cache.fetchedAt = 0;
    state.cache.promise = null;
    state.cache.recommendations = null;
    state.cache.recPromise = null;
  };

  // ---------- 磁盘交接（给其他模组消费，如 AI 推荐音乐） ----------

  /* Folium 的 rpc 是模组隔离的：模组 A 只能 rpc 调模组 A 自己 main 里注册的
   * handler，跨模组 rpc.call 会得到 rpc-not-found。所以「暴露给其他模组」
   * 走的是听歌档案同款的磁盘交接：这里把缓存里的歌单与官方推荐写成精简
   * JSON 落在自己声明的 filesystem.data 目录（mods-data/<id>/files/），
   * 消费方模组用自己的 Node 能力只读这个文件——不碰凭据（session.bin
   * 永不出现在导出里），exposeToMods 关闭时立即删掉导出文件。 */

  const exportSong = (song) => ({
    id: song.id,
    title: song.title,
    artist: song.artist,
    ...(song.album ? { album: song.album } : {}),
    ...(song.hash ? { hash: song.hash } : {}),
    source: 'kugou',
  });

  const writeExport = async () => {
    try {
      const settings = await readSettings();
      if (!settings.exposeToMods) {
        removeExport();
        return;
      }
      const exportPath = path.join(api.storage.paths.data, EXPORT_FILE);
      const playlists = state.cache.playlists;
      const rec = state.cache.recommendations;
      if (!playlists && !rec) {
        // 缓存全空（未登录/刚清空）：保持现状不动，避免消费方读到"半空"状态。
        return;
      }
      const payload = {
        v: 1,
        fetchedAt: state.cache.fetchedAt || 0,
        recFetchedAt: rec?.fetchedAt || 0,
        account: { userid: state.session?.userid ?? null, nickname: state.session?.nickname ?? null },
        playlists: Array.isArray(playlists)
          ? playlists.slice(0, EXPORT_PLAYLISTS_MAX).map((p) => {
              const tracks = (state.cache.tracksByPlaylist?.[p.id] || []).slice(0, EXPORT_TRACKS_PER_PLAYLIST);
              return {
                id: p.id,
                name: p.name,
                trackCount: p.trackCount !== null ? p.trackCount : tracks.length,
                tracks: tracks.map(exportSong),
              };
            })
          : [],
        recommendations: rec
          ? {
              daily: rec.daily.slice(0, EXPORT_RECS_CAP).map(exportSong),
              lists: rec.lists.map((l) => ({
                id: l.id,
                name: l.name,
                tracks: l.tracks.slice(0, EXPORT_RECS_CAP).map(exportSong),
              })),
            }
          : null,
      };
      fs.mkdirSync(path.dirname(exportPath), { recursive: true });
      fs.writeFileSync(exportPath, JSON.stringify(payload));
      log.info('[酷狗歌单源] 已更新磁盘交接文件（export.json）');
    } catch (error) {
      log.warn('[酷狗歌单源] 写磁盘交接文件失败', String(error && error.message || error));
    }
  };

  const removeExport = () => {
    try { fs.rmSync(path.join(api.storage.paths.data, EXPORT_FILE), { force: true }); } catch { /* 忽略 */ }
  };

  // ---------- 官方推荐（每日推荐 + 推荐页卡片） ----------

  /* 与 Folia 内置酷狗音源「推荐」页同源的卡片清单（KuGouMusicApi top_card_youth）。
   * card_id 与卡名来自内置音源 client 的 KUGOU_RECOMMENDATION_CARDS。 */
  const RECOMMENDATION_CARDS = [
    { id: 3006, name: 'VIP 专属推荐' },
    { id: 3001, name: '私人专属好歌' },
    { id: 3004, name: '小众宝藏佳作' },
    { id: 3014, name: '喜欢这首歌的TA也喜欢' },
    { id: 3101, name: '概念er新推' },
    { id: 3005, name: '潮流尝鲜' },
  ];
  const CARD_PAGESIZE = 30;

  const fetchEverydayRecommend = async () => {
    const session = state.session;
    const data = { platform: 'android', userid: session.userid };
    return withSessionRetry(() => paced('everyday_recommend', () => gatewayRequest('everyday_recommend', {
      url: '/everyday_song_recommend',
      method: 'POST',
      data,
      params: { platform: 'ios' },
      cookie: session,
      headers: { 'x-router': 'everydayrec.service.kugou.com' },
    })));
  };

  const fetchRecommendationCard = async (cardId) => {
    const session = state.session;
    const data = { tagid: '', u_info: '', source_mixsong: '' };
    return withSessionRetry(() => paced('top_card_youth', () => gatewayRequest('top_card_youth', {
      url: '/youth/v1/song/single_card_recommend',
      method: 'POST',
      data,
      params: { card_id: cardId, area_code: 1, platform: 'ios', module_id: 1, ver: 'v2', pagesize: CARD_PAGESIZE, clientver: 11490 },
      cookie: session,
    })));
  };

  // 卡片 song_list 的字段（ori_audio_name/authors[].author_name/album_info.name/mixsongid）
  // 已全部由 normalizeSong 兼容。
  const refreshRecommendations = async () => {
    if (!state.session) throw new Error('未登录酷狗账号');
    if (state.cache.recPromise) return state.cache.recPromise;
    state.cache.recPromise = (async () => {
      // ① 每日推荐（30 首）
      let daily = [];
      try {
        const response = await fetchEverydayRecommend();
        const data = response && response.data ? response.data : {};
        daily = (Array.isArray(data.song_list) ? data.song_list : [])
          .map(normalizeSong)
          .filter(Boolean);
      } catch (error) {
        log.warn('[酷狗歌单源] 每日推荐拉取失败', String(error && error.message || error));
      }
      // ② 推荐页卡片（6 张，每张 ≤30 首；单卡失败不影响其余）
      const recommendationLists = [];
      for (const card of RECOMMENDATION_CARDS) {
        try {
          const response = await fetchRecommendationCard(card.id);
          const data = response && response.data ? response.data : {};
          const songs = (Array.isArray(data.song_list) ? data.song_list : [])
            .map(normalizeSong)
            .filter(Boolean);
          if (songs.length > 0) {
            recommendationLists.push({ id: `card-${card.id}`, name: `官方推荐：${card.name}`, tracks: songs });
          }
        } catch (error) {
          log.warn(`[酷狗歌单源] 推荐卡片「${card.name}」拉取失败`, String(error && error.message || error));
        }
      }
      state.cache.recommendations = { daily, lists: recommendationLists, fetchedAt: Date.now() };
      void writeExport();
      return state.cache.recommendations;
    })()
      .catch((error) => {
        state.cache.recPromise = null;
        throw error;
      });
    return state.cache.recPromise;
  };

  const refreshCache = async () => {
    if (!state.session) throw new Error('未登录酷狗账号');
    if (state.cache.promise) return state.cache.promise;
    state.cache.promise = (async () => {
      // 1. 拉歌单列表（分页直到拉完，上限 20 页兜底）
      const playlists = [];
      const seen = new Set();
      for (let page = 1; page <= 20; page += 1) {
        const response = await fetchPlaylistsPage(page);
        const items = listOf(response).map(normalizePlaylistItem).filter(Boolean);
        for (const item of items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          playlists.push(item);
        }
        const total = totalOf(response);
        if (playlists.length >= (total || 0) || items.length === 0) break;
      }
      // 2. 拉每个歌单的曲目（分页直到拉完，每单上限 40 页兜底）
      const tracksByPlaylist = {};
      for (const playlist of playlists) {
        if (!playlist.listid) {
          tracksByPlaylist[playlist.id] = [];
          continue;
        }
        const tracks = [];
        const trackSeen = new Set();
        for (let page = 1; page <= 40; page += 1) {
          let response;
          try {
            response = await fetchPlaylistTracksPage(playlist.listid, page);
          } catch (error) {
            // 单个歌单失败不影响整体：记录并跳过
            log.warn(`[酷狗歌单源] 歌单「${playlist.name}」第 ${page} 页拉取失败`, String(error && error.message || error));
            break;
          }
          const items = listOf(response).map(normalizeSong).filter(Boolean);
          for (const song of items) {
            const dedupeKey = song.id;
            if (trackSeen.has(dedupeKey)) continue;
            trackSeen.add(dedupeKey);
            tracks.push(song);
          }
          const total = totalOf(response);
          if (tracks.length >= (total || 0) || items.length === 0) break;
        }
        tracksByPlaylist[playlist.id] = tracks;
      }
      state.cache.playlists = playlists;
      state.cache.tracksByPlaylist = tracksByPlaylist;
      state.cache.fetchedAt = Date.now();
      void writeExport();
      return { playlists, tracksByPlaylist };
    })()
      .catch((error) => {
        state.cache.promise = null;
        throw error;
      });
    return state.cache.promise;
  };

  const cacheAgeMinutes = () => Math.floor((Date.now() - state.cache.fetchedAt) / 60000);

  // 检查登录态是否仍然有效（user_detail 轻量请求；失败视为过期）。
  // 有 t1 的会话顺带 login_token 续签，保持续签链活跃（t1 链永续，避免裸 token 过期被拒）。
  let verifyingPromise = null;
  const verifySession = async () => {
    if (!state.session) return false;
    if (verifyingPromise) return verifyingPromise;
    verifyingPromise = (async () => {
      try {
        const session = state.session;
        // 先续签（若有 t1）：续签成功的 token 参与后续请求
        if (session.t1) {
          try {
            const renewed = await loginTokenRenew(session);
            const next = { ...session, token: renewed.token, t1: renewed.t1 || session.t1 };
            saveSession(next);
          } catch (error) {
            log.warn('[酷狗歌单源] 续签失败（保留现有凭据）', String(error && error.message || error));
          }
        }
        const active = state.session;
        const clienttime = Math.floor(Date.now() / 1000);
        const pk = crypto
          .publicEncrypt(
            { key: RSA_LITE_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
            Buffer.from(JSON.stringify({ token: active.token, clienttime }), 'utf8'),
          )
          .toString('hex')
          .toUpperCase();
        const response = await paced('user_detail', () => gatewayRequest('user_detail', {
          url: '/v3/get_my_info',
          method: 'POST',
          data: { visit_time: clienttime, usertype: 1, p: pk, userid: active.userid },
          params: { plat: 1 },
          cookie: active,
          headers: { 'x-router': 'usercenter.kugou.com' },
        }));
        const ok = response && Number(response.status) === 1;
        if (!ok) {
          log.warn('[酷狗歌单源] 登录态校验失败，清除本地凭据');
          await logout();
        }
        return ok;
      } catch (error) {
        // 网络/接口错误不等于登录过期：不清凭据，只记日志
        log.warn('[酷狗歌单源] 登录态校验请求失败（保留凭据）', String(error && error.message || error));
        return Boolean(state.session);
      } finally {
        verifyingPromise = null;
      }
    })();
    return verifyingPromise;
  };

  // ---------- RPC ----------
  const errorPayload = (message, code) => ({ error: code || 'kugou-error', message: String(message) });

  const requireSession = () => {
    loadSession();
    if (!state.session) {
      const err = new Error('未登录酷狗账号：请在本模组面板用手机号+验证码登录');
      err.code = 'not-signed-in';
      throw err;
    }
    return state.session;
  };

  api.rpc.handle('kugou-auth.status', async () => {
    const session = loadSession();
    return {
      signedIn: Boolean(session),
      nickname: session?.nickname || null,
      userid: session?.userid || null,
      signedInAt: session?.signedInAt || null,
      smsSentTo: state.smsSentTo || null, // 已发验证码的手机号（脱敏），供 UI 展示
      cacheAgeMinutes: state.cache.fetchedAt ? cacheAgeMinutes() : null,
    };
  });

  // 发送短信验证码
  api.rpc.handle('kugou-auth.sms-send', async (payload) => {
    try {
      const options = payload && typeof payload === 'object' ? payload : {};
      const digits = String(options.mobile || '').replace(/[^0-9]/g, '');
      await sendSmsCode(options.mobile);
      state.smsSentTo = digits ? `${digits.substring(0, 2)}*****${digits.substring(10, 11)}` : '';
      return { ok: true, sentTo: state.smsSentTo };
    } catch (error) {
      return errorPayload(describeHttpError(error), 'sms-send-failed');
    }
  });

  // 验证码登录（成功即写入会话并预热数据）
  api.rpc.handle('kugou-auth.sms-login', async (payload) => {
    try {
      const options = payload && typeof payload === 'object' ? payload : {};
      const session = await loginWithSmsCode(options.mobile, options.code);
      state.smsSentTo = null;
      return { ok: true, nickname: session.nickname, userid: session.userid };
    } catch (error) {
      return errorPayload(describeHttpError(error), 'sms-login-failed');
    }
  });

  api.rpc.handle('kugou-auth.logout', async () => {
    await logout();
    return { ok: true };
  });

  api.rpc.handle('kugou-playlists.get', async (payload) => {
    try {
      const session = requireSession();
      const options = payload && typeof payload === 'object' ? payload : {};
      // expired 检查：可选 force 刷新
      if (options.force) {
        invalidateCache();
        await refreshCache();
      } else if (!state.cache.playlists) {
        await refreshCache();
      }
      const playlists = state.cache.playlists || [];
      const tracksByPlaylist = state.cache.tracksByPlaylist || {};
      const includeTracks = options.includeTracks !== false;
      const playlistFilter = typeof options.playlistId === 'string' && options.playlistId
        ? playlists.filter((p) => p.id === options.playlistId)
        : playlists;
      const allTracks = [];
      const seenTrack = new Set();
      const resultPlaylists = playlistFilter.map((p) => {
        const tracks = tracksByPlaylist[p.id] || [];
        if (includeTracks) {
          for (const song of tracks) {
            const key = `${song.id}`;
            if (seenTrack.has(key)) continue;
            seenTrack.add(key);
            allTracks.push(song);
          }
        }
        return {
          id: p.id,
          name: p.name,
          trackCount: p.trackCount !== null ? p.trackCount : tracks.length,
        };
      });
      return {
        playlists: resultPlaylists,
        tracks: includeTracks ? allTracks : undefined,
        fetchedAt: state.cache.fetchedAt,
        account: { userid: session.userid, nickname: session.nickname },
      };
    } catch (error) {
      const code = error && error.code ? error.code : 'kugou-error';
      if (code === 'not-signed-in') return { error: 'not-signed-in', message: error.message };
      return errorPayload(describeHttpError(error), code);
    }
  });

  // 面板手动刷新
  api.rpc.handle('kugou-playlists.refresh', async () => {
    try {
      requireSession();
      invalidateCache();
      await refreshCache();
      return { ok: true, fetchedAt: state.cache.fetchedAt };
    } catch (error) {
      const code = error && error.code ? error.code : 'kugou-error';
      if (code === 'not-signed-in') return { error: 'not-signed-in', message: error.message };
      return errorPayload(describeHttpError(error), code);
    }
  });

  // 官方推荐：每日推荐 + 推荐歌单主题曲目（30 分钟内存缓存，与歌单缓存同生命周期）
  api.rpc.handle('kugou-recommendations.get', async (payload) => {
    try {
      const session = requireSession();
      const options = payload && typeof payload === 'object' ? payload : {};
      if (options.force) {
        state.cache.recommendations = null;
        state.cache.recPromise = null;
      }
      if (!state.cache.recommendations) {
        await refreshRecommendations();
      }
      const rec = state.cache.recommendations || { daily: [], lists: [], fetchedAt: 0 };
      const includeTracks = options.includeTracks !== false;
      return {
        daily: includeTracks ? rec.daily : rec.daily.map((s) => ({ id: s.id, title: s.title, artist: s.artist })),
        lists: rec.lists.map((l) => ({
          id: l.id,
          name: l.name,
          trackCount: l.tracks.length,
          tracks: includeTracks ? l.tracks : undefined,
        })),
        fetchedAt: rec.fetchedAt,
        account: { userid: session.userid, nickname: session.nickname },
      };
    } catch (error) {
      const code = error && error.code ? error.code : 'kugou-error';
      if (code === 'not-signed-in') return { error: 'not-signed-in', message: error.message };
      return errorPayload(describeHttpError(error), code);
    }
  });


  // ---------- 设置 ----------
  const readSettings = async () => {
    try {
      const stored = await api.storage.get('settings');
      return {
        autoRefreshMinutes: Math.max(5, Math.min(240, Number(stored?.autoRefreshMinutes) || 30)),
        exposeToMods: stored?.exposeToMods !== false,
      };
    } catch {
      return { autoRefreshMinutes: 30, exposeToMods: true };
    }
  };

  // ---------- 自动刷新定时器 ----------
  let refreshTimer = null;
  const setupRefreshTimer = async () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const settings = await readSettings();
    if (!settings.exposeToMods) return;
    const intervalMs = settings.autoRefreshMinutes * 60 * 1000;
    refreshTimer = setInterval(() => {
      void (async () => {
        loadSession();
        if (!state.session) return;
        try {
          if (state.cache.fetchedAt && Date.now() - state.cache.fetchedAt < CACHE_TTL_MS) return;
          await verifySession();
          if (!state.session) return;
          await refreshCache();
          await refreshRecommendations().catch(() => {});
          log.info('[酷狗歌单源] 自动刷新歌单完成');
        } catch (error) {
          log.warn('[酷狗歌单源] 自动刷新失败', String(error && error.message || error));
        }
      })();
    }, Math.min(intervalMs, 60000)); // 每分钟醒来检查一次，到 TTL 才真正拉
  };
  void setupRefreshTimer();

  // 启动时恢复登录态（凭据只来自用户在本模组的验证码登录）
  loadSession();
  if (state.session) {
    // 已有登录态（从加密存储恢复）：预热官方推荐（歌单由 TTL 定时器负责）
    void refreshRecommendations().catch(() => { /* 推荐失败不打扰 */ });
  }

  api.onDispose(() => {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
  });
}

module.exports = activate;
