// 스텔라이브 구독자 전용 기능(MR 모드·마이크 점수) 잠금 해제 확인
// 유튜브에 로그인한 상태에서 아래 채널을 모두 구독하고 있으면 열린다.
(() => {
  const CHANNELS = [
    { handle: 'stellive_official', id: 'UC2b4WRE5BZ6SIUWBeJU8rwg', name: '스텔라이브 공식' },
    { handle: 'gangzi1', id: 'UCIVFv8AiQLqM9oLHTixrNYw', name: '강지' },
    { handle: 'ayatsunoyuni', id: 'UClbYIn9LDbbFZ9w2shX3K0g', name: '아야츠노 유니' },
    { handle: 'Sakihanechannel', id: 'UC0YQnenKBCu5sGb7H61n6HA', name: '사키하네 후야' },
    { handle: 'shirayukihina', id: 'UC1afpiIuBDcjYlmruAa0HiA', name: '시라유키 히나' },
    { handle: 'neneko_mashiro', id: 'UC_eeSpMBz8PG4ssdBPnP07g', name: '네네코 마시로' },
    { handle: 'akanelize', id: 'UC7-m6jQLinZQWIbwm9W-1iw', name: '아카네 리제' },
    { handle: 'arahashitabi', id: 'UCAHVQ44O81aehLWfy9O6Elw', name: '아라하시 타비' },
    { handle: 'tenkoshibuki', id: 'UCYxLMfeX1CbMBll9MsGlzmw', name: '텐코 시부키' },
    { handle: 'aokumorin', id: 'UCQmcltnre6aG9SkDRYZqFIg', name: '아오쿠모 린' },
    { handle: 'hanako_nana', id: 'UCcA21_PzN1EhNe7xS4MJGsQ', name: '하나코 나나' },
    { handle: 'yuzuhariko', id: 'UCj0c1jUr91dTetIQP2pFeLA', name: '유즈하 리코' },
    { handle: 'ShizukiToa', id: 'UClcSEuDF_g_6g4snw_nAavw', name: '시즈키 토아' },
    { handle: 'coganerang', id: 'UCQ6LlsI7Bbj2yhSqLMI1gGA', name: '코가네 랑' },
    { handle: 'HanayoHiyori', id: 'UCHAr9pWGS30akL4MQCQT4uQ', name: '하나요 히요리' },
    { handle: 'TokinoMaryChannel', id: 'UCGSt1yNG5l-jpYRLpJ5oNtA', name: '토키노 메리' },
  ];
  const KEY = 'stelpass:v1';
  const TTL_OK = 3 * 3600e3;    // 통과하면 3시간마다 다시 확인 (구독 취소 반영)
  const TTL_FAIL = 5 * 60e3;    // 통과 못 하면 5분 뒤 자동 재확인 (버튼으로 즉시 가능)

  let state = null;     // {at, loggedIn, missing:[handle], unknown:[handle], ok}
  let running = null;

  function load() {
    return new Promise((res) => {
      try { chrome.storage.local.get(KEY, (o) => res((o && o[KEY]) || null)); } catch (e) { res(null); }
    });
  }
  function save(s) { try { chrome.storage.local.set({ [KEY]: s }); } catch (e) { /* 무시 */ } }

  /** subscriptionStateEntity의 key(base64 protobuf) 안에 채널 ID가 들어 있다 */
  function keyHasChannel(key, id) {
    try {
      const b = atob(key.replace(/-/g, '+').replace(/_/g, '/').replace(/%3D/g, '='));
      return b.includes(id);
    } catch (e) { return false; }
  }

  /** 채널 페이지 HTML에서 구독 여부: true / false / null(판단 불가) */
  function parseSubscribed(html, id) {
    let found = null;
    const re = /"subscriptionStateEntity":\{"key":"([^"]+)","subscribed":(true|false)/g;
    let m;
    while ((m = re.exec(html))) {
      if (keyHasChannel(m[1], id)) { found = m[2] === 'true'; if (found) return true; }
    }
    if (found !== null) return found;
    // 예전 형식: 채널 헤더의 subscribeButtonRenderer (채널 ID가 바로 뒤에 나옴)
    const re2 = /"subscribeButtonRenderer":\{[^]{0,600}?"subscribed":(true|false)[^]{0,400}?"channelId":"(UC[\w-]{22})"/g;
    while ((m = re2.exec(html))) if (m[2] === id) return m[1] === 'true';
    return null;
  }

  async function checkOne(ch) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 12000);
        const r = await fetch('https://www.youtube.com/channel/' + ch.id, { credentials: 'include', signal: ctrl.signal });
        const html = await r.text();
        clearTimeout(t);
        const loggedIn = /"LOGGED_IN":true/.test(html);
        return { loggedIn, sub: parseSubscribed(html, ch.id) };
      } catch (e) { /* 재시도 */ }
    }
    return { loggedIn: null, sub: null };
  }

  async function run() {
    const results = new Array(CHANNELS.length);
    let i = 0;
    const worker = async () => { while (i < CHANNELS.length) { const k = i++; results[k] = await checkOne(CHANNELS[k]); } };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const loggedIn = results.some((r) => r.loggedIn === true);
    const missing = [], unknown = [];
    CHANNELS.forEach((ch, k) => {
      const s = results[k].sub;
      if (s === false) missing.push(ch.handle);
      else if (s === null) unknown.push(ch.handle);
    });
    const s = { at: Date.now(), loggedIn, missing, unknown, ok: loggedIn && !missing.length && !unknown.length };
    state = s;
    save(s);
    return s;
  }

  /** 구독 상태. force면 캐시를 무시하고 지금 다시 확인 */
  async function check(force) {
    if (!state) state = await load();
    const fresh = state && Date.now() - state.at < (state.ok ? TTL_OK : TTL_FAIL);
    if (!force && fresh) return state;
    if (!running) running = run().finally(() => { running = null; });
    return running;
  }

  globalThis.YKPass = {
    CHANNELS,
    check,
    cached: () => state,
    isUnlocked: () => !!(state && state.ok),
    _parseSubscribed: parseSubscribed,
  };
})();
