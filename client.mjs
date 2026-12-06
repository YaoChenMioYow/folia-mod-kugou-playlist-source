/*
 * 酷狗歌单源（kugou-playlist-source）— client 入口（渲染进程）
 *
 * 只做 UI 与 rpc 转发：
 *   - playerPanelTabs 面板：登录状态、短信验证码登录（手机号+验证码）、登出、
 *     歌单概览、手动刷新。
 *   - settingsSections 设置：自动刷新间隔、是否把歌单暴露给其他模组。
 *
 * 酷狗 API 全部在 main（主进程）请求；这里只调 folium.rpc.call。
 * 渲染在宿主的 shadow DOM 里，样式必须内联。
 */

/* 双语文案按当前语言取 */
let currentLang = 'zh-CN';
const tr = (zh, en) => (/en/i.test(currentLang) ? en : zh);

export default function activate(folium) {
  const log = folium.log ?? console;
  let disposed = false;

  // ---------------------------------------------------------------- 通用

  const toast = (message, type = 'info') => {
    try { folium.ui.toast(message, { type }); } catch { /* 忽略 */ }
  };

  const localeOf = () => {
    try { return String(folium.ui?.locale ?? '') || currentLang; } catch { return currentLang; }
  };

  const rpcCall = async (name, payload) => {
    try {
      return await folium.rpc.call(name, payload);
    } catch (error) {
      // rpc 层错误（handler 抛错等）统一包一层
      return { error: 'rpc-failed', message: String(error?.message ?? error) };
    }
  };

  // ---------------------------------------------------------------- 面板状态

  const view = {
    auth: null,        // kugou-auth.status 的结果
    playlists: null,   // kugou-playlists.get 的结果
    recommendations: null, // kugou-recommendations.get 的结果
    busy: null,        // 'login' | 'refresh' | null
    message: null,
  };

  let repaint = () => {};

  const messageTextOf = (payload, fallback) =>
    String(payload?.message ?? payload?.error ?? fallback);

  // ---------------------------------------------------------------- 拉取

  const refreshAuth = async () => {
    const result = await rpcCall('kugou-auth.status');
    if (!result?.error) view.auth = result;
    repaint();
    return result;
  };

  const refreshPlaylists = async (force = false) => {
    const result = await rpcCall('kugou-playlists.get', force ? { force: true } : {});
    if (result?.error === 'not-signed-in') {
      view.playlists = null;
      view.message = tr('未登录酷狗账号', 'Not signed in to KuGou');
    } else if (result?.error) {
      view.message = messageTextOf(result, tr('拉取歌单失败', 'Failed to fetch playlists'));
    } else {
      view.playlists = result;
      view.message = null;
    }
    // 顺带拉官方推荐（独立缓存，失败不影响歌单显示）
    const rec = await rpcCall('kugou-recommendations.get', force ? { force: true } : {});
    view.recommendations = rec && !rec.error ? rec : null;
    repaint();
    return result;
  };

  // 短信登录：输入手机号 → 发码 → 输入验证码 → 登录
  const smsInput = { mobile: '', code: '' }; // 输入框的临时值（面板重建时保留）

  const sendSms = async () => {
    const digits = smsInput.mobile.replace(/[^0-9]/g, '');
    if (!/^1\d{10}$/.test(digits)) {
      toast(tr('请输入 11 位手机号', 'Enter an 11-digit phone number'), 'error');
      return;
    }
    view.busy = 'sms-send';
    view.message = null;
    repaint();
    const result = await rpcCall('kugou-auth.sms-send', { mobile: digits });
    view.busy = null;
    if (result?.error) {
      view.message = messageTextOf(result, tr('验证码发送失败', 'Failed to send code'));
      toast(view.message, 'error');
    } else {
      view.message = tr(`验证码已发送至 ${result.sentTo || digits}`, `Code sent to ${result.sentTo || digits}`);
      toast(tr('验证码已发送', 'Code sent'), 'success');
    }
    repaint();
  };

  const confirmSms = async () => {
    const code = smsInput.code.replace(/[^0-9]/g, '');
    if (!code) {
      toast(tr('请输入验证码', 'Enter the code'), 'error');
      return;
    }
    view.busy = 'login';
    view.message = null;
    repaint();
    const result = await rpcCall('kugou-auth.sms-login', { mobile: smsInput.mobile.replace(/[^0-9]/g, ''), code });
    view.busy = null;
    if (result?.error) {
      view.message = messageTextOf(result, tr('登录失败', 'Sign-in failed'));
      toast(view.message, 'error');
    } else {
      view.message = null;
      smsInput.mobile = '';
      smsInput.code = '';
      toast(tr('登录成功', 'Signed in'), 'success');
      void refreshAuth().then(() => refreshPlaylists());
    }
    repaint();
  };

  const doLogout = async () => {
    await rpcCall('kugou-auth.logout');
    view.auth = null;
    view.playlists = null;
    view.recommendations = null;
    view.message = tr('已登出', 'Signed out');
    toast(tr('已登出酷狗账号', 'Signed out of KuGou'), 'success');
    repaint();
    void refreshAuth();
  };

  const doRefresh = async () => {
    view.busy = 'refresh';
    repaint();
    const result = await refreshPlaylists(true);
    view.busy = null;
    if (result && !result.error) toast(tr('歌单已刷新', 'Playlists refreshed'), 'success');
    repaint();
  };

  // 面板打开期间轮询登录状态
  const startStatusPolling = () => {
    return setInterval(() => {
      if (disposed) return;
      void (async () => {
        const status = await rpcCall('kugou-auth.status');
        if (status?.error) return;
        const before = view.auth?.signedIn;
        view.auth = status;
        if (!before && status.signedIn) {
          // 登录成功：拉歌单
          view.message = null;
          void refreshPlaylists();
        }
        repaint();
      })();
    }, 1500);
  };

  // ---------------------------------------------------------------- 画

  const el = (tag, css, text) => {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const button = (label, css, onClick) => {
    const node = el('button', `all:unset;cursor:pointer;padding:6px 14px;border-radius:999px;font-size:12px;${css}`, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  };

  const mountPanel = (container, ctx) => {
    if (ctx?.locale) currentLang = String(ctx.locale);
    const root = el('div', 'display:flex;flex-direction:column;gap:12px;padding:14px;font-family:var(--folium-font,inherit);color:var(--folium-primary,#fafafa);font-size:13px;line-height:1.55;');
    container.appendChild(root);
    repaint = () => {
      try { paint(); } catch (error) { log.warn?.('酷狗歌单源面板渲染失败', error); }
    };

    const paint = () => {
      root.replaceChildren();

      // ── 标题行 + 登录徽标
      const head = el('div', 'display:flex;align-items:center;justify-content:space-between;gap:10px;');
      head.appendChild(el('div', 'font-weight:600;font-size:14px;', tr('酷狗歌单源', 'KuGou playlists')));
      const badge = el('span', 'font-size:11px;padding:2px 10px;border-radius:999px;border:1px solid var(--folium-secondary,#a1a1aa);opacity:0.9;');
      if (view.auth?.signedIn) {
        badge.style.borderColor = 'var(--folium-success,#22c55e)';
        badge.style.color = 'var(--folium-success,#22c55e)';
        badge.textContent = tr('已登录', 'Signed in');
      } else {
        badge.textContent = tr('未登录', 'Signed out');
      }
      head.appendChild(badge);
      root.appendChild(head);

      if (view.auth?.signedIn) {
        const who = el('div', 'font-size:12px;opacity:0.75;', tr(
          `账号：${view.auth.nickname || view.auth.userid || '酷狗用户'}`,
          `Account: ${view.auth.nickname || view.auth.userid || 'KuGou user'}`,
        ));
        root.appendChild(who);
      }

      if (view.message) {
        root.appendChild(el('div', 'font-size:12px;opacity:0.75;word-break:break-all;', view.message));
      }

      // ── 短信登录表单（未登录时）
      if (!view.auth?.signedIn) {
        const form = el('div', 'display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--folium-secondary,#a1a1aa);border-radius:12px;');
        const inputCss = 'all:unset;background:var(--folium-surface,rgba(255,255,255,0.08));padding:7px 12px;border-radius:8px;font-size:13px;color:var(--folium-primary,#fafafa);';

        const mobileRow = el('div', 'display:flex;gap:8px;');
        const mobileInput = el('input', inputCss + 'flex:1;');
        mobileInput.type = 'text';
        mobileInput.placeholder = tr('手机号（11 位）', 'Phone number (11 digits)');
        mobileInput.value = smsInput.mobile;
        mobileInput.addEventListener('input', () => { smsInput.mobile = mobileInput.value; });
        mobileRow.appendChild(mobileInput);
        const sendBtn = button(
          view.busy === 'sms-send' ? tr('发送中…', 'Sending…') : tr('发送验证码', 'Send code'),
          'border:1px solid var(--folium-accent,#8b5cf6);color:var(--folium-primary,#fafafa);white-space:nowrap;',
          () => { void sendSms(); },
        );
        sendBtn.style.opacity = view.busy === 'sms-send' ? '0.5' : '1';
        mobileRow.appendChild(sendBtn);
        form.appendChild(mobileRow);

        const codeRow = el('div', 'display:flex;gap:8px;');
        const codeInput = el('input', inputCss + 'flex:1;');
        codeInput.type = 'text';
        codeInput.placeholder = tr('短信验证码', 'SMS code');
        codeInput.value = smsInput.code;
        codeInput.addEventListener('input', () => { smsInput.code = codeInput.value; });
        codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void confirmSms(); } });
        codeRow.appendChild(codeInput);
        const loginBtn = button(
          view.busy === 'login' ? tr('登录中…', 'Signing in…') : tr('登录', 'Sign in'),
          'border:1px solid var(--folium-success,#22c55e);color:var(--folium-primary,#fafafa);white-space:nowrap;',
          () => { void confirmSms(); },
        );
        loginBtn.style.opacity = view.busy === 'login' ? '0.5' : '1';
        codeRow.appendChild(loginBtn);
        form.appendChild(codeRow);

        form.appendChild(el('div', 'font-size:11px;opacity:0.6;', tr(
          '凭据只存本模组自己的加密数据目录，不读取宿主或其他模组的任何数据。',
          'Credentials are sealed in this mod’s own storage; nothing of the host or other mods is read.',
        )));
        root.appendChild(form);
      }

      // ── 操作按钮
      const btnRow = el('div', 'display:flex;gap:8px;flex-wrap:wrap;');
      if (view.auth?.signedIn) {
        const refreshBtn = button(
          view.busy === 'refresh' ? tr('刷新中…', 'Refreshing…') : tr('刷新歌单', 'Refresh'),
          'border:1px solid var(--folium-accent,#8b5cf6);color:var(--folium-primary,#fafafa);',
          () => { void doRefresh(); },
        );
        refreshBtn.style.opacity = view.busy === 'refresh' ? '0.5' : '1';
        btnRow.appendChild(refreshBtn);
        btnRow.appendChild(button(
          tr('登出', 'Sign out'),
          'border:1px solid var(--folium-secondary,#a1a1aa);color:var(--folium-primary,#fafafa);',
          () => { void doLogout(); },
        ));
      }
      root.appendChild(btnRow);

      // ── 歌单概览
      if (view.playlists?.playlists?.length) {
        const data = view.playlists;
        const totalTracks = Number(data.tracks?.length ?? 0);
        const summary = el('div', 'font-size:12px;opacity:0.85;', tr(
          `共 ${data.playlists.length} 个歌单、${totalTracks} 首曲目` +
          (data.fetchedAt ? `（${Math.max(1, Math.floor((Date.now() - data.fetchedAt) / 60000))} 分钟前更新）` : ''),
          `${data.playlists.length} playlists, ${totalTracks} tracks` +
          (data.fetchedAt ? ` (updated ${Math.max(1, Math.floor((Date.now() - data.fetchedAt) / 60000))}m ago)` : ''),
        ));
        root.appendChild(summary);

        const listBox = el('div', 'display:flex;flex-direction:column;gap:4px;max-height:220px;overflow-y:auto;font-size:12px;');
        for (const playlist of data.playlists.slice(0, 30)) {
          const row = el('div', 'display:flex;justify-content:space-between;gap:10px;padding:3px 8px;border-radius:6px;background:var(--folium-surface,rgba(255,255,255,0.06));');
          row.appendChild(el('span', 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', playlist.name));
          row.appendChild(el('span', 'opacity:0.7;flex-shrink:0;', String(playlist.trackCount ?? '')));
          listBox.appendChild(row);
        }
        root.appendChild(listBox);
      } else if (view.auth?.signedIn && !view.busy) {
        root.appendChild(el('div', 'font-size:12px;opacity:0.7;', tr(
          '还没有歌单数据，点「刷新歌单」拉取一次。',
          'No playlist data yet — click Refresh to fetch.',
        )));
      }

      // ── 官方推荐概览
      if (view.recommendations) {
        const rec = view.recommendations;
        const themeCount = Array.isArray(rec.lists) ? rec.lists.length : 0;
        const dailyCount = Array.isArray(rec.daily) ? rec.daily.length : 0;
        root.appendChild(el('div', 'font-size:12px;opacity:0.85;', tr(
          `官方推荐：每日推荐 ${dailyCount} 首 + ${themeCount} 个推荐主题` +
          (rec.fetchedAt ? `（${Math.max(1, Math.floor((Date.now() - rec.fetchedAt) / 60000))} 分钟前更新）` : ''),
          `Official recs: ${dailyCount} daily + ${themeCount} themed lists` +
          (rec.fetchedAt ? ` (updated ${Math.max(1, Math.floor((Date.now() - rec.fetchedAt) / 60000))}m ago)` : ''),
        )));
        const recBox = el('div', 'display:flex;flex-direction:column;gap:4px;max-height:120px;overflow-y:auto;font-size:12px;');
        const recRows = [
          ...(Array.isArray(rec.lists) ? rec.lists.map((l) => [l.name, l.trackCount]) : []),
        ];
        for (const [name, count] of recRows.slice(0, 8)) {
          const row = el('div', 'display:flex;justify-content:space-between;gap:10px;padding:3px 8px;border-radius:6px;background:var(--folium-surface,rgba(255,255,255,0.06));');
          row.appendChild(el('span', 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', name));
          row.appendChild(el('span', 'opacity:0.7;flex-shrink:0;', String(count ?? '')));
          recBox.appendChild(row);
        }
        if (recRows.length > 0) root.appendChild(recBox);
      }

      // ── 其他模组接入提示
      root.appendChild(el('div', 'font-size:11px;opacity:0.55;', tr(
        '数据通过磁盘交接共享给其他模组（如 AI 推荐音乐）：歌单与官方推荐会写进本模组数据目录的 export.json（mods-data/kugou-playlist-source/files/），可在设置里关闭。',
        'Data is shared with other mods (e.g. AI music recommendations) via a disk file: playlists & official recommendations are written to export.json in this mod\'s data folder (mods-data/kugou-playlist-source/files/) — toggle in settings.',
      )));
    };

    paint();
    void refreshAuth().then(() => {
      if (view.auth?.signedIn) void refreshPlaylists();
    });
    const pollTimer = startStatusPolling();

    return () => {
      clearInterval(pollTimer);
      repaint = () => {};
    };
  };

  folium.registries.playerPanelTabs.register({
    id: 'kugou-playlists',
    label: { 'zh-CN': '酷狗歌单', en: 'KuGou' },
    mount: mountPanel,
  });

  // ---------------------------------------------------------------- 设置

  let settingsValues = {};
  folium.registries.settingsSections.register({
    id: 'kugou-playlist-source',
    label: { 'zh-CN': '酷狗歌单源', en: 'KuGou playlist source' },
    description: { 'zh-CN': '用手机号验证码登录酷狗，把你的账号歌单与官方推荐通过磁盘交接文件（export.json）共享给其他模组（如 AI 推荐音乐）作为推荐依据。凭据只存本模组自己的加密目录，可随时登出。', en: 'Sign in with an SMS code and share your KuGou playlists & official recommendations with other mods (e.g. AI music recommendations) via a disk handoff file (export.json). Credentials are sealed in this mod’s own storage.' },
    settings: [
      {
        key: 'autoRefreshMinutes',
        type: 'number',
        label: { 'zh-CN': '自动刷新间隔（分钟）', en: 'Auto refresh interval (minutes)' },
        description: { 'zh-CN': '后台自动重新拉取歌单的间隔，5–240 分钟，默认 30。', en: 'How often playlists refresh in the background, 5–240 minutes, default 30.' },
        defaultValue: 30,
        min: 5,
        max: 240,
        step: 5,
      },
      {
        key: 'exposeToMods',
        type: 'boolean',
        label: { 'zh-CN': '暴露给其他模组', en: 'Expose to other mods' },
        description: { 'zh-CN': '开启后歌单与官方推荐会写成 export.json（本模组数据目录 mods-data/kugou-playlist-source/files/ 下）供其他模组读取；关闭时立即删除该文件，只有本模组面板还能看数据。', en: 'When on, playlists & official recommendations are written to export.json (in this mod\'s data folder mods-data/kugou-playlist-source/files/) for other mods to read; when off the file is removed at once and only this mod\'s panel can read data.' },
        defaultValue: true,
      },
    ],
  });

  // ---------------------------------------------------------------- 生命周期

  return () => {
    disposed = true;
  };
}
