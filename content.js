// 유튜브 자막을 읽어 한글 발음 표시 + 자막 없는 영상 모드
(() => {
  if (window.__ykpronLoaded) return;
  window.__ykpronLoaded = true;

  const DEFAULTS = {
    enabled: true, showPron: true, showTrans: false, lyricsMode: true, showOrig: true,
    origFallback: true, noCapMode: true, noCapAsr: true, scale: 0.85, color: '#ffe066',
    subsOn: true, // 플레이어의 '노래 발음·가사 자막' 버튼 상태 (유튜브 자막 버튼과 별개)
    mrLevel: 'normal', // MR 강도: soft / normal / strong
    mrMethod: 'auto', // MR 방식: auto(AI 우선) / ai / dsp(주파수) / file(MR 파일)
    aiConsent: false, // AI 모델(약 180MB) 내려받기에 동의했는지
    micId: '', micLabel: '', // 노래방 모드에서 쓸 마이크 ('' = 기본 마이크)
    shortcuts: {}, // 사용자가 바꾼 단축키 (동작 → 'Alt+KeyS' 형식, ''=끔). 비어 있으면 기본값
    lyricFont: 'default', // 가사 글꼴
    lyricOutline: false, // 배경 상자 대신 테두리 글씨
    karaOn: false, // 박자 따라 색칠
    karaMember: 'auto', // 칠하는 색 (auto = 커버한 멤버 색 · 또는 멤버 id)
    karaCustom: '#ff9ff3',
    keyTourDone: false, // 키·속도·구간 반복 살펴보기 배너를 닫았는지
    keyHz: 440, // 키 조절: 기준음(A4) 주파수
    keyKeep: false, // 키 조절: 다음 곡에도 같은 키 유지
    keySemi: 0, // 키 조절: 같은 키 유지일 때의 반음 값
    showOnoff: true, // 자막 버튼 옆 켜기/끄기 버튼을 보일지
    masterKeep: null, // 켜기/끄기 버튼으로 끄기 전에 켜져 있던 기능
    scorePause: 5, // 노래방 모드: 곡이 끝나면 다음 곡 전에 점수를 보여 주며 멈추는 시간(초). 0=멈추지 않음, -1=직접 넘길 때까지
  };
  const settings = { ...DEFAULTS };
  const RE_HANGUL = /[가-힣]/;
  const RE_SRC = /[぀-ヿ㐀-鿿]/;
  const T = globalThis.YKTrack;

  const cache = new Map();      // 자막 줄 → {pron, translation}
  const inflight = new Set();
  const failedAt = new Map();
  const baseUrls = new Map();   // videoId → 플레이어가 쓴 자막 URL
  let overlay = null, toast = null, toastTimer = 0;
  let player = null, container = null, observer = null;
  let rafId = 0, rafAt = 0, lastRender = '', shownText = '', debounceTimer = 0, lastCaptionAt = 0;
  let alive = true;
  let lastReq = { vid: '', title: '' };
  let vs = newVideoState('');

  function newVideoState(vid) {
    return {
      vid, since: Date.now(), info: null, infoAt: 0,
      lyr: { status: 'idle', pkg: null, matcher: null, lastText: '', lastMatch: null, retryAt: 0 },
      orig: { status: 'idle', cues: null, retryAt: 0 },
      align: { status: 'idle', offset: 0, confident: false },
      manualOffset: 0, manualLoaded: false,
    };
  }

  // ── 설정 ──
  try {
    chrome.storage.sync.get(DEFAULTS, (s) => {
      if (chrome.runtime.lastError) return;
      Object.assign(settings, s);
      if (globalThis.YKSing) globalThis.YKSing.setMRLevel(settings.mrLevel);
      if (globalThis.YKAiMR) globalThis.YKAiMR.setMode(settings.mrMethod);
      lastRender = '';
      schedule();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      for (const k of Object.keys(changes)) if (k in settings) settings[k] = changes[k].newValue;
      lastRender = '';
      schedule();
    });
  } catch (e) { alive = false; }

  // ── 페이지(page.js)와 통신 ──
  let askSeq = 0;
  const pending = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== 'ykp-main') return;
    const d = e.data;
    if (d.type === 'timedtext' && typeof d.videoId === 'string' && typeof d.url === 'string') {
      baseUrls.set(d.videoId, d.url);
    } else if (d.type === 'reply' && pending.has(d.id)) {
      pending.get(d.id)(d.data);
      pending.delete(d.id);
    }
  });
  function ask(type, timeout = 1500) {
    return new Promise((resolve) => {
      const id = 'k' + (++askSeq);
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeout);
      pending.set(id, (data) => { clearTimeout(timer); resolve(data); });
      window.postMessage({ source: 'ykp-iso', id, type }, location.origin);
    });
  }
  function refreshInfo() {
    const now = Date.now();
    if (vs.info && vs.info.videoId === vs.vid && now - vs.infoAt < 3000) return;
    if (now - vs.infoAt < (vs.info && vs.info.videoId === vs.vid ? 1000 : 300)) return;
    vs.infoAt = now;
    const mine = vs;
    ask('info').then((i) => {
      if (mine !== vs || !i || i.videoId !== mine.vid) return;
      const prevCc = mine.info && mine.info.ccTrack ? JSON.stringify(mine.info.ccTrack) : '';
      mine.info = i;
      if (prevCc && prevCc !== JSON.stringify(i.ccTrack || null) && mine.orig.status !== 'loading') mine.orig = { status: 'idle', cues: null, retryAt: 0 };
      if (i.url) baseUrls.set(i.videoId, i.url);
      schedule();
    });
  }
  async function getBaseUrl(mine) {
    if (baseUrls.get(mine.vid)) return baseUrls.get(mine.vid);
    const u = await ask('prime', 7000);
    if (u) baseUrls.set(mine.vid, u);
    return baseUrls.get(mine.vid) || null;
  }
  async function fetchCues(mine, track) {
    const base = await getBaseUrl(mine);
    if (!base) return null;
    const res = await fetch(T.buildTrackUrl(base, track.lang, track.kind), { credentials: 'include' });
    if (!res.ok) throw new Error('timedtext ' + res.status);
    const txt = await res.text();
    if (!txt) return null;
    return T.parseJson3(JSON.parse(txt));
  }

  // ── 플레이어·자막 읽기 ──
  function visible(p) {
    const r = p.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function findPlayer() {
    const players = [...document.querySelectorAll('.html5-video-player')]
      .filter((p) => p.id !== 'inline-preview-player' && !p.closest('ytd-video-preview') && visible(p));
    return players.find((p) => p.querySelector('.ytp-caption-segment'))
      || players.find((p) => p.id === 'shorts-player' || p.id === 'movie_player')
      || players[0] || null;
  }

  // 유튜브가 자막 자리에 띄우는 안내 문구(자동 번역 설정 안내 등)는 자막이 아니다
  const RE_NOTICE = /자동 생성됨|설정을 확인하려면|auto-generated|click .*settings|>>\s*한국어/i;
  const clean = (t) => t.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/(^|\s)>>\s*/g, ' ').replace(/\s+/g, ' ').trim();

  function readCaption(p) {
    const pr = p.getBoundingClientRect();
    const windows = [...p.querySelectorAll('.caption-window')]
      .filter((w) => w.offsetParent !== null && w.querySelector('.ytp-caption-segment') && !RE_NOTICE.test(w.textContent));
    const parts = [];
    const seenText = new Set();
    let rect = null, bottomRect = null;
    const grow = (a, r) => (a
      ? { left: Math.min(a.left, r.left), right: Math.max(a.right, r.right), top: Math.min(a.top, r.top), bottom: Math.max(a.bottom, r.bottom) }
      : { left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    for (const win of windows) {
      const lines = win.querySelectorAll('.caption-visual-line');
      const src = lines.length ? lines : [win];
      const winText = [];
      for (const line of src) {
        const t = clean([...line.querySelectorAll('.ytp-caption-segment')].map((s) => s.textContent).join(''));
        if (t) winText.push(t);
      }
      // 효과용으로 같은 자막을 여러 겹 겹쳐 놓은 영상은 한 번만 읽는다
      const key = winText.join('\n');
      if (!key || seenText.has(key)) continue;
      seenText.add(key);
      parts.push(...winText);
      const r = win.getBoundingClientRect();
      rect = grow(rect, r);
      if ((r.top + r.bottom) / 2 - pr.top >= pr.height * 0.5) bottomRect = grow(bottomRect, r);
    }
    // 위치는 아래쪽 자막 창 기준 (위·아래에 동시에 자막이 있으면 아래쪽에 맞춘다)
    if (bottomRect) rect = bottomRect;
    // 원문 줄과 한국어 번역 줄이 함께 있는 자막이면 원문 줄만 발음 변환에 쓴다
    const srcParts = parts.filter((t) => RE_SRC.test(t) && !RE_HANGUL.test(t));
    const koParts = parts.filter((t) => RE_HANGUL.test(t));
    const text = clean((srcParts.length && koParts.length ? srcParts : parts).join(' '));
    const seg = p.querySelector('.ytp-caption-segment');
    const fontSize = seg ? parseFloat(getComputedStyle(seg).fontSize) || 18 : 18;
    const host = windows.length ? windows[0].closest('.ytp-caption-window-container') : p.querySelector('.ytp-caption-window-container');
    return { text, rect, fontSize, host };
  }

  function currentVideoId() {
    const u = new URL(location.href);
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = u.pathname.match(/\/(?:embed|shorts|live)\/([\w-]{6,})/);
    return m ? m[1] : '';
  }

  function videoMeta(p) {
    const i = vs.info;
    if (i && i.videoId === vs.vid && i.title) return { title: i.title, channel: i.author, duration: i.duration };
    const h1 = document.querySelector('ytd-watch-metadata h1, h1.ytd-watch-metadata, #title h1');
    const embedTitle = p.querySelector('.ytp-title-link');
    const title = ((h1 && h1.textContent) || (embedTitle && embedTitle.textContent) || document.title || '')
      .replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
    const ch = document.querySelector('ytd-watch-metadata ytd-channel-name a, #owner ytd-channel-name a');
    const video = p.querySelector('video');
    return { title, channel: ch ? ch.textContent.trim() : '', duration: video && isFinite(video.duration) ? video.duration : 0, fromDom: true };
  }

  // ── 원문 가사 (백그라운드에서 검색·변환) ──
  function ensureLyrics(p) {
    const lyr = vs.lyr;
    if (lyr.status !== 'idle' || !alive || Date.now() < lyr.retryAt) return lyr;
    const meta = videoMeta(p);
    if (!meta.title) return lyr;
    if (meta.fromDom) {
      // 페이지 정보가 아직 없으면 잠깐 기다린다(자동재생 직후 이전 영상 제목 방지)
      if (Date.now() - vs.since < 2500) return lyr;
      const flexy = document.querySelector('ytd-watch-flexy');
      if (flexy && flexy.getAttribute('video-id') && flexy.getAttribute('video-id') !== vs.vid) return lyr;
      if (lastReq.vid && lastReq.vid !== vs.vid && meta.title === lastReq.title && Date.now() - vs.since < 5000) return lyr;
    }
    lastReq = { vid: vs.vid, title: meta.title };
    lyr.status = 'loading';
    const mine = vs;
    try {
      chrome.runtime.sendMessage({ type: 'lyrics', videoId: vs.vid, title: meta.title, channel: meta.channel, duration: meta.duration }, (res) => {
        if (mine !== vs) return;
        if (chrome.runtime.lastError || !res) { lyr.status = 'idle'; lyr.retryAt = Date.now() + 5000; return; }
        if (!res.pkg) { lyr.status = 'none'; schedule(); return; }
        lyr.pkg = res.pkg;
        lyr.matcher = globalThis.YKMatch.createMatcher(res.pkg.lines);
        lyr.status = 'ready';
        lyr.lastText = '';
        schedule();
      });
    } catch (e) {
      alive = false;
      hide();
    }
    return lyr;
  }

  // ── 다음 곡 가사 미리 준비: 지금 곡을 15초 이상 들으면 다음 곡(재생목록·자동재생)의 가사를 미리 찾아 둔다 ──
  // 백그라운드가 영상별로 저장해 두므로, 다음 곡으로 넘어가면 기다리지 않고 바로 표시된다.
  const prefetched = new Set();
  function prefetchNext(p) {
    if (!vs.vid || vs.prefetch || !alive) return;
    const v = p.querySelector('video');
    if (!v || v.paused || v.currentTime < 15 || p.classList.contains('ad-showing')) return;
    vs.prefetch = true;
    const mine = vs;
    ask('next', 6000).then((n) => {
      if (!n || !n.videoId || n.videoId === mine.vid || n.isLive || prefetched.has(n.videoId)) return;
      if (n.duration > 1200) return; // 20분 넘는 영상(믹스·라이브 다시보기)은 노래 한 곡이 아니다
      prefetched.add(n.videoId);
      try { chrome.runtime.sendMessage({ type: 'lyrics', videoId: n.videoId, title: n.title, channel: n.author, duration: n.duration }, () => void chrome.runtime.lastError); } catch (e) { /* 무시 */ }
    });
  }

  // ── 원어 자막 트랙 (한국어 자막만 보일 때·자막이 꺼져 있을 때 사용) ──
  function ensureOrig(forced) {
    // 다른 트랙이 필요해지면(자막을 바꿈 등) 새로 받는다
    if (forced && vs.orig.key !== forced.lang + '/' + forced.kind && vs.orig.status !== 'loading') {
      vs.orig = { status: 'idle', cues: null, retryAt: 0 };
    }
    const o = vs.orig;
    if (o.status !== 'idle' || Date.now() < o.retryAt) return o;
    const i = vs.info;
    if (!i || i.videoId !== vs.vid || i.ad) return o;
    // 지금 보는 자막이 자동 번역(예: 영어 자동 생성 >> 한국어)이면 번역 전 트랙이 곧 원문이다
    const cc = i.ccTrack;
    const track = forced || (cc && cc.translated && cc.lang && !/^ko/i.test(cc.lang) ? { lang: cc.lang, kind: cc.kind } : T.pickSourceTrack(i.tracks));
    o.key = track ? track.lang + '/' + track.kind : '';
    o.lang = track ? track.lang : '';
    if (!track) { o.status = 'none'; return o; }
    o.status = 'loading';
    const mine = vs;
    fetchCues(mine, track).then((cues) => {
      if (mine !== vs) return;
      if (cues && cues.length) { o.cues = cues.map((c) => ({ ...c, text: clean(c.text) })).filter((c) => c.text); o.status = 'ready'; schedule(); }
      else { o.status = 'idle'; o.retryAt = Date.now() + 15000; }
    }, () => { if (mine === vs) { o.status = 'idle'; o.retryAt = Date.now() + 15000; } });
    return o;
  }

  // ── 자막 없는 모드의 가사 싱크: 자동 자막과 가사를 비교해 시간차 계산 ──
  function ensureAlign(pkg) {
    const a = vs.align;
    if (a.status !== 'idle') return a;
    const i = vs.info;
    if (!i || i.videoId !== vs.vid || i.ad) return a;
    const list = i.tracks || [];
    const track = list.find((t) => t.kind === 'asr' && !/^ko/i.test(t.lang)) || T.pickSourceTrack(list);
    if (!track) { a.status = 'done'; return a; }
    a.status = 'running';
    const mine = vs;
    fetchCues(mine, track).then((cues) => {
      if (mine !== vs) return;
      const r = cues ? T.alignOffset(cues, pkg.lines) : null;
      if (r && r.confidence >= 1.8) { a.offset = r.offset; a.confident = true; }
      a.status = 'done';
      schedule();
    }, () => { if (mine === vs) { a.status = 'done'; schedule(); } });
    return a;
  }

  // 가사 싱크(직접 맞춘 시간차)는 영상마다 기억하고, 크롬 동기화(chrome.storage.sync)로 같은 구글 계정의 다른 컴퓨터에서도 이어진다
  const SYNC_OFFS = 'syncOffs';
  function loadManualOffset() {
    if (vs.manualLoaded) return;
    vs.manualLoaded = true;
    const mine = vs;
    try {
      chrome.storage.sync.get(SYNC_OFFS, (o) => {
        if (mine !== vs) return;
        const map = (!chrome.runtime.lastError && o && o[SYNC_OFFS]) || {};
        if (Object.prototype.hasOwnProperty.call(map, mine.vid)) { const v = Number(map[mine.vid]); if (isFinite(v)) mine.manualOffset = v; return; }
        // 예전 버전(이 컴퓨터에만 저장)에서 옮겨 오기
        chrome.storage.local.get('off:' + mine.vid, (r) => {
          if (mine !== vs || chrome.runtime.lastError) return;
          const v = Number(r && r['off:' + mine.vid]);
          if (isFinite(v) && v) { mine.manualOffset = v; saveManualOffset(mine.vid, v); }
        });
      });
    } catch (e) { /* 무시 */ }
  }
  function saveManualOffset(vid, v) {
    if (!vid) return;
    try { chrome.storage.local.set({ ['off:' + vid]: v }); } catch (e) { /* 무시 */ }
    try {
      chrome.storage.sync.get(SYNC_OFFS, (o) => {
        const map = (!chrome.runtime.lastError && o && o[SYNC_OFFS]) || {};
        delete map[vid];
        if (v) map[vid] = Math.round(v * 10) / 10; // 맨 뒤에 넣어 최근 순서 유지
        const keys = Object.keys(map);
        // 동기화 저장 칸 한도(항목당 8KB) 안에서 최근 300개 영상만
        for (let i = 0; i < keys.length - 300; i++) delete map[keys[i]];
        chrome.storage.sync.set({ [SYNC_OFFS]: map });
      });
    } catch (e) { /* 무시 */ }
  }

  // ── 발음 변환 요청 ──
  function request(text, direct = false, hint = '') {
    if (inflight.has(text) || !alive) return;
    const f = failedAt.get(text);
    if (f && Date.now() - f < 3000) return;
    const send = () => {
      inflight.add(text);
      try {
        chrome.runtime.sendMessage({ type: 'convert', text, hint }, (res) => {
          inflight.delete(text);
          if (chrome.runtime.lastError || !res) { failedAt.set(text, Date.now()); return; }
          cache.set(text, res);
          if (cache.size > 600) cache.delete(cache.keys().next().value);
          schedule();
        });
      } catch (e) {
        inflight.delete(text);
        alive = false; // 확장 프로그램이 다시 로드됨 → 페이지 새로고침 필요
        hide();
      }
    };
    if (direct) return send();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      // 자동 생성 자막처럼 글자가 계속 늘어나는 경우 마지막 상태만 요청
      if (!player || readCaption(player).text !== text) return;
      send();
    }, 100);
  }

  function lyricLines(line, withTrans) {
    const out = [];
    if (settings.showPron && line.pron) out.push(['ykpron-pron', line.pron]);
    if (settings.showOrig && line.text) out.push(['ykpron-orig', line.text]);
    if (withTrans && settings.showTrans && line.ko) out.push(['ykpron-trans', line.ko]);
    return out;
  }

  /** 원어 트랙에서 지금 시각의 줄을 발음으로 */
  function origLines(now, forced) {
    const o = ensureOrig(forced);
    if (o.status !== 'ready') return null;
    const cue = T.activeCue(o.cues, now);
    if (!cue) return null;
    // 원어가 한국어면 그 줄 자체가 한국어 발음
    const kk = karaTiming(cue.t, cue.e, cue.text, cue.w);
    if (/^ko/i.test(o.lang || '')) { if (!settings.showPron) return null; const r = [['ykpron-pron', cue.text]]; r.k = kk; return r; }
    const res = cache.get(cue.text);
    if (!res) { request(cue.text, true, (o.lang || '').split('-')[0] === 'ja' ? 'ja' : ''); return null; }
    const out = [];
    if (settings.showPron && res.pron) out.push(['ykpron-pron', res.pron]);
    if (settings.showOrig && res.pron && res.pron !== cue.text) out.push(['ykpron-orig', cue.text]);
    out.k = kk;
    return out;
  }

  /**
   * 가사 타임스탬프로 지금 부르는 줄. 싱크는 ① 자막 매칭으로 배운 시간차 ② 자동 자막으로 계산한 시간차 순으로 쓴다.
   * 엉뚱한 노래를 띄우지 않도록, 둘 다 없으면 곡 길이가 영상 길이와 비슷할 때만 시간차 0으로 표시.
   */
  function timedLyricLines(st, now, withTrans) {
    const pkg = st.pkg;
    if (!pkg || !pkg.synced || typeof now !== 'number') return null;
    let off = st.matcher && st.matcher.learnedOffset();
    if (off == null) {
      const a = ensureAlign(pkg);
      const i = vs.info;
      const durOk = pkg.duration && i && i.duration && Math.abs(pkg.duration - i.duration) <= 25;
      // 싱크 계산 중: 곡 길이가 맞으면(원곡 그대로일 가능성이 큼) 기다리지 않고 바로 표시, 계산이 끝나면 보정
      if (a.status === 'running' && !(durOk && !pkg.weak) && !pkg.manual) return null;
      if (sungInKoreanButForeignLyrics(pkg)) return null;
      // 번역한 제목으로 찾은 가사(근거 약함)는 곡 길이까지 맞아야 사용
      if (!pkg.manual && !a.confident && pkg.weak && !durOk) return null;
      // 음악 영상이거나 직접 고른 가사면 싱크 확인이 안 돼도 표시(싱크는 Alt+, / Alt+. 로 조정)
      const music = i && i.category === 'Music';
      if (!a.confident && !durOk && !pkg.manual && !music) return null;
      off = a.status === 'done' && a.confident ? a.offset : 0;
    }
    loadManualOffset();
    const o = off + vs.manualOffset;
    const idx = T.lineAtTime(pkg.lines, now, o);
    if (idx < 0) return null;
    const L = pkg.lines[idx];
    const out = lyricLines(L, withTrans);
    let next = null;
    for (let j = idx + 1; j < pkg.lines.length; j++) if (typeof pkg.lines[j].t === 'number' && pkg.lines[j].t > L.t) { next = pkg.lines[j].t; break; }
    out.k = karaTiming(L.t + o, next != null ? next + o : L.t + o + 8, L.pron || L.text);
    return out;
  }

  // 글자로 본 자막 언어 (가사 언어와 비교용)
  function scriptLang(text) {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\u3400-\u9fff]/.test(text)) return 'zh';
    if (RE_HANGUL.test(text)) return 'ko';
    return 'latin';
  }

  /** 실제로 부르는 언어가 한국어(한국어 자동 자막)인데 가사가 외국어면 번안곡이거나 다른 노래 */
  function sungInKoreanButForeignLyrics(pkg) {
    if (!pkg || pkg.manual || !pkg.lang || pkg.lang === 'ko') return false;
    const i = vs.info;
    const asr = i && i.videoId === vs.vid && (i.tracks || []).find((t) => t.kind === 'asr');
    return !!(asr && langScript(asr.lang) === 'ko');
  }

  function langScript(lang) {
    const b = String(lang || '').split('-')[0].toLowerCase();
    return b === 'ja' ? 'ja' : b === 'zh' ? 'zh' : b === 'ko' ? 'ko' : 'latin';
  }

  /**
   * 화면의 자막이 실제로 부르는(말하는) 언어가 아니라 번역이면, 원어 트랙을 돌려준다.
   *  · 자동 번역 자막(예: 한국어 자동 생성 >> 영어) → 번역 전 트랙
   *  · 자막 글자의 언어가 음성 언어(자동 자막 언어)와 다름 → 음성 언어 트랙
   */
  function spokenTrackFor(text) {
    const i = vs.info;
    if (!i || i.videoId !== vs.vid) return null;
    const cc = i.ccTrack;
    if (cc && cc.translated && cc.lang) return { lang: cc.lang, kind: cc.kind };
    const tracks = i.tracks || [];
    const asr = tracks.find((t) => t.kind === 'asr');
    if (!asr || langScript(asr.lang) === scriptLang(text)) return null;
    const base = (l) => String(l).split('-')[0];
    return tracks.find((t) => t.kind !== 'asr' && base(t.lang) === base(asr.lang)) || asr;
  }

  // 자막이 보일 때 보여 줄 줄
  function captionLines(p, text) {
    const video = p.querySelector('video');
    const now = video ? video.currentTime : undefined;
    // 박자 색칠용: 이 자막이 처음 보인 시각 (자동 자막처럼 글자가 늘어나는 동안은 그대로)
    if (typeof now === 'number' && (!capSeen.text || !text.startsWith(capSeen.text) || now < capSeen.at - 0.5 || now > capSeen.at + 30)) capSeen = { text, at: now };
    if (settings.lyricsMode && RE_HANGUL.test(text)) {
      const st = ensureLyrics(p);
      if (st.status === 'ready' && sungInKoreanButForeignLyrics(st.pkg)) return null; // 한국어로 부른 영상: 자막이 곧 가사
      if (st.status === 'ready') {
        if (st.lastText !== text) {
          st.lastText = text;
          st.lastMatch = st.matcher.match(text, now);
        }
        shownText = '';
        if (st.lastMatch) {
          const L = st.pkg.lines[st.lastMatch.index];
          const out = lyricLines(L, false);
          const lo = st.matcher.learnedOffset();
          let next = null;
          for (let j = st.lastMatch.index + 1; j < st.pkg.lines.length; j++) if (typeof st.pkg.lines[j].t === 'number' && st.pkg.lines[j].t > L.t) { next = st.pkg.lines[j].t; break; }
          const s0 = lo != null && typeof L.t === 'number' && st.pkg.synced ? L.t + lo + vs.manualOffset : capSeen.at;
          const e0 = lo != null && next != null && st.pkg.synced ? next + lo + vs.manualOffset : s0 + 30;
          if (typeof now === 'number') out.k = karaTiming(s0, e0, L.pron || L.text);
          return out;
        }
        // 번역 자막이 가사 줄과 글자로 안 맞으면(말투 차이·안내 문구 등) 시간 기준 가사 줄로
        const timed = timedLyricLines(st, now, false);
        if (timed && timed.length) return timed;
      }
      // 노래 가사를 못 찾았거나 시간으로도 못 맞추면 같은 영상의 원어 자막(자동 생성 포함)으로
      if (settings.origFallback && typeof now === 'number') {
        const r = origLines(now);
        if (r && r.length) return r;
      }
    }
    // 원문이 아닌 번역 자막(예: 일본어 노래에 영어 번역 자막)이면 자막 글자의 발음이 아니라
    // 지금 부르는 가사 줄의 발음을 보여 준다
    if (!RE_HANGUL.test(text) && typeof now === 'number') {
      const spoken = spokenTrackFor(text);
      if (spoken) {
        // 가사를 찾았고 언어가 같으면 가사가 더 정확하다
        const st = settings.lyricsMode ? ensureLyrics(p) : null;
        if (st && st.status === 'ready' && st.pkg.synced && st.pkg.lang === langScript(spoken.lang)) {
          const timed = timedLyricLines(st, now, false);
          if (timed && timed.length) return timed;
        }
        return settings.origFallback ? origLines(now, spoken) : null;
      }
    }
    if (settings.lyricsMode && !RE_HANGUL.test(text)) {
      const st = ensureLyrics(p);
      const i = vs.info;
      if (st.status === 'loading' && i && i.category === 'Music') return null; // 가사 결과를 기다린다
      if (st.status === 'ready' && st.pkg.lang && scriptLang(text) !== st.pkg.lang) {
        if (st.pkg.synced) return timedLyricLines(st, now, false);
        return null;
      }
    }
    let res = cache.get(text);
    if (!res) {
      request(text);
      // 이어지는 자막(글자 추가)일 때만 직전 결과를 유지
      if (!(shownText && text.startsWith(shownText))) return null;
      res = cache.get(shownText);
      if (!res) return null;
    } else {
      shownText = text;
    }
    const out = [];
    if (settings.showPron && res.pron) out.push(['ykpron-pron', res.pron]);
    if (settings.showTrans && res.translation) out.push(['ykpron-trans', res.translation]);
    // 화면 자막은 끝 시각을 모르니 처음 보인 시각부터 글자 수로 어림
    if (typeof now === 'number') out.k = karaTiming(capSeen.at, capSeen.at + 30, res.pron || text, null, 0.3);
    return out;
  }
  let capSeen = { text: '', at: 0 };

  // 자막이 꺼져 있거나 없는 영상에서 보여 줄 줄
  function noCaptionLines(p) {
    const i = vs.info;
    if (!i || i.videoId !== vs.vid || i.isLive) return null;
    const video = p.querySelector('video');
    if (!video) return null;
    const now = video.currentTime;
    const st = ensureLyrics(p);
    if (st.status === 'ready' && st.pkg.synced) {
      const timed = timedLyricLines(st, now, true);
      if (timed && timed.length) return timed;
    }
    // 가사가 없거나 시간을 맞출 수 없으면 영상의 원어 자동 자막(음성 인식)으로 발음 표시.
    // 음악 영상은 항상, 그 외 영상은 설정을 켰을 때만
    if (settings.noCapAsr || i.category === 'Music') return origLines(now);
    return null;
  }

  // ── 가사 글꼴 · 박자 따라 색칠 ──
  const LYRIC_FONTS = [
    ['default', '기본 (유튜브 자막 글꼴)', null],
    ['jua', '주아 · 둥글고 굵게', ['YKP Fredoka', 'YKP Jua']],
    ['dohyeon', '도현 · 반듯한 제목체', ['YKP DoHyeon']],
    ['blackhansans', '검은고딕 · 아주 굵게', ['YKP BlackHanSans']],
    ['gaegu', '개구 · 손글씨', ['YKP Gaegu']],
  ];
  const FONT_FILES = { 'YKP Jua': 'jua', 'YKP Fredoka': 'fredoka', 'YKP DoHyeon': 'dohyeon', 'YKP BlackHanSans': 'blackhansans', 'YKP Gaegu': 'gaegu' };
  // 스텔라이브 멤버 대표 색 (공개 프로필 기준 · 멤버마다 상황에 따라 조금씩 다르게 쓰기도 함)
  const STEL_COLORS = [
    ['yuni', '유니', '#6D78E2'], ['huya', '후야', '#59467C'],
    ['hina', '히나', '#D8706F'], ['mashiro', '마시로', '#525054'], ['lize', '리제', '#8C2830'], ['tabi', '타비', '#97C3E7'],
    ['shibuki', '시부키', '#BDA4E4'], ['rin', '린', '#3B64BA'], ['nana', '나나', '#D17C85'], ['riko', '리코', '#AECEA9'],
    ['toa', '토아', '#8E5BD0', true], ['rang', '랑', '#E3A53B', true], ['hiyori', '히요리', '#F28DAE', true], ['mary', '메리', '#F2C94C', true],
    ['gangzi', '강지', '#3B52BF'],
  ];
  const fontLoads = {};
  function loadFont(fam) {
    if (fontLoads[fam]) return fontLoads[fam];
    fontLoads[fam] = fetch(chrome.runtime.getURL('fonts/' + FONT_FILES[fam] + '.woff2'))
      .then((r) => r.arrayBuffer())
      .then((buf) => { const f = new FontFace(fam, buf); document.fonts.add(f); return f.load(); })
      .then(() => { lastRender = ''; schedule(); })
      .catch(() => { delete fontLoads[fam]; });
    return fontLoads[fam];
  }
  function fontStack(id) {
    const f = LYRIC_FONTS.find((x) => x[0] === id);
    if (!f || !f[2]) return '';
    f[2].forEach(loadFont);
    return f[2].map((n) => `"${n}"`).join(', ') + ', "Noto Sans KR", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
  }
  // ── 자동: 커버한 멤버를 찾아 그 멤버 색으로 ──
  // ① 멤버 개인 채널 영상이면 그 멤버 ② 공식 채널 등은 제목에 나온 멤버 이름(먼저 나온 순) ③ 못 찾으면 스텔라이브 색
  const MEMBER_CH = { UClbYIn9LDbbFZ9w2shX3K0g: 'yuni', UC0YQnenKBCu5sGb7H61n6HA: 'huya', UC1afpiIuBDcjYlmruAa0HiA: 'hina', UC_eeSpMBz8PG4ssdBPnP07g: 'mashiro', 'UC7-m6jQLinZQWIbwm9W-1iw': 'lize', UCAHVQ44O81aehLWfy9O6Elw: 'tabi', UCYxLMfeX1CbMBll9MsGlzmw: 'shibuki', UCQmcltnre6aG9SkDRYZqFIg: 'rin', UCcA21_PzN1EhNe7xS4MJGsQ: 'nana', UCj0c1jUr91dTetIQP2pFeLA: 'riko', UClcSEuDF_g_6g4snw_nAavw: 'toa', UCQ6LlsI7Bbj2yhSqLMI1gGA: 'rang', UCHAr9pWGS30akL4MQCQT4uQ: 'hiyori', 'UCGSt1yNG5l-jpYRLpJ5oNtA': 'mary', UCIVFv8AiQLqM9oLHTixrNYw: 'gangzi' };
  // 이름: 성+이름(띄어쓰기 무관)은 그대로, 짧은 이름은 앞뒤가 다른 글자가 아닐 때만 (예: '베를린'의 '린'은 제외)
  const MEMBER_NAMES = {
    yuni: ['아야츠노\\s*유니', '純角\\s*ユニ', 'ayatsuno\\s*yuni', '#유니', 'b:유니', 'b:ユニ', 'b:yuni'],
    huya: ['사키하네\\s*후야', '咲羽\\s*フヤ', 'sakihane\\s*huya', 'b:후야', 'b:フヤ', 'b:huya'],
    hina: ['시라유키\\s*히나', '白雪\\s*ひな', 'shirayuki\\s*hina', 'b:히나', 'b:ひな', 'b:hina'],
    mashiro: ['네네코\\s*마시로', 'ねねこ\\s*ましろ', 'neneko\\s*mashiro', 'b:마시로', 'b:ましろ', 'b:mashiro'],
    lize: ['아카네\\s*리제', '朱音\\s*リゼ', 'akane\\s*lize', 'b:리제', 'b:リゼ', 'b:lize'],
    tabi: ['아라하시\\s*타비', '荒波子\\s*タビ', 'arahashi\\s*tabi', 'b:타비', 'b:タビ', 'b:tabi'],
    shibuki: ['텐코\\s*시부키', '天狐\\s*紫吹', 'tenko\\s*shibuki', 'b:시부키', 'b:shibuki'],
    rin: ['아오쿠모\\s*린', '青雲\\s*凛', 'aokumo\\s*rin', 'b:린', 'b:rin'],
    nana: ['하나코\\s*나나', '花子\\s*ナナ', 'hanako\\s*nana', 'b:나나', 'b:nana'],
    riko: ['유즈하\\s*리코', '柚葉\\s*リコ', 'yuzuha\\s*riko', 'b:리코', 'b:riko'],
    toa: ['시즈키\\s*토아', '紫月\\s*トア', 'shizuki\\s*toa', 'b:토아', 'b:トア', 'b:toa'],
    rang: ['코가네\\s*랑', '琥金\\s*朗', 'cogane\\s*rang', 'kogane\\s*rang', 'b:랑', 'b:rang'],
    hiyori: ['하나요\\s*히요리', 'hanayo\\s*hiyori', 'b:히요리', 'b:ひより', 'b:hiyori'],
    mary: ['토키노\\s*메리', '常乃\\s*メリ', 'tokino\\s*mary', 'b:메리', 'b:メリ', 'b:mary'],
    gangzi: ['b:강지', 'b:gangzi'],
  };
  const MEMBER_RE = Object.entries(MEMBER_NAMES).map(([id, pats]) => [id, pats.map((x) => (x.startsWith('b:')
    ? new RegExp('(^|[^가-힣ぁ-んァ-ン一-龥a-z])' + x.slice(2) + '(?=$|[^가-힣ぁ-んァ-ン一-龥a-z])', 'i')
    : new RegExp(x, 'i')))]);
  let autoCache = { vid: '', key: '', id: null };
  function coverMember() {
    const i = vs.info;
    if (!i || i.videoId !== vs.vid) return null;
    const key = (i.channelId || '') + '|' + (i.title || '') + '|' + (i.author || '');
    if (autoCache.vid === vs.vid && autoCache.key === key) return autoCache.id;
    let id = MEMBER_CH[i.channelId] || null;
    if (!id) {
      let best = Infinity;
      for (const src of [i.title || '', i.author || '']) {
        for (const [mid, res] of MEMBER_RE) for (const re of res) { const m = re.exec(src); if (m && m.index < best) { best = m.index; id = mid; } }
        if (id) break;
      }
    }
    autoCache = { vid: vs.vid, key, id };
    return id;
  }
  const STEL_DEFAULT = '#9AA3FF';
  const karaColor = () => {
    if (settings.karaMember === 'auto' || settings.karaMember === 'custom') { const id = coverMember(); const m = id && STEL_COLORS.find((x) => x[0] === id); return m ? m[2] : STEL_DEFAULT; }
    const m = STEL_COLORS.find((x) => x[0] === settings.karaMember);
    return m ? m[2] : STEL_COLORS[0][2];
  };
  // 박자 색칠은 스텔 구독자 전용 (MR·노래방과 같은 조건)
  let karaPassAt = 0;
  const karaAllowed = () => {
    const st = Pass && Pass.cached();
    if ((!st || !st.ok) && settings.karaOn && Date.now() - karaPassAt > 60e3) { karaPassAt = Date.now(); unlocked(false).then(() => { lastRender = ''; schedule(); }).catch(() => {}); }
    return !!(st && st.ok);
  };
  // ── 보컬 박자 찾기: 그 줄 구간의 원곡 소리에서 음절이 시작되는 순간을 찾는다 (lib/vocalsync.js) ──
  const vsCache = new Map();
  let vsBusy = false, vsWant = null;
  function vocalKey(start, n) { return vs.vid + '|' + start.toFixed(1) + '|' + n; }
  function requestVocal(key, start, limit, n) {
    if (vsCache.has(key)) return;
    vsWant = { key, start, limit, n, vid: vs.vid };
    pumpVocal();
  }
  async function pumpVocal() {
    if (vsBusy || !vsWant) return;
    const w = vsWant; vsWant = null;
    if (vsCache.has(w.key) || !AiMR || !AiMR.range || !globalThis.YKVocalSync) return;
    vsBusy = true;
    vsCache.set(w.key, { status: 'busy' });
    try {
      const from = Math.max(0, w.start - 0.3);
      const open = w.limit - w.start > 25; // 줄 끝(다음 줄 시작)을 모름
      const to = open ? w.start + w.n * 0.6 + 2 : Math.min(w.limit + 0.2, w.start + w.n * 0.9 + 3);
      // AI가 분리해 둔 깨끗한 보컬이 있으면 그걸로(정확), 없으면 원곡에서 가운데 소리로(근사)
      let r = AiMR.vocalRange ? AiMR.vocalRange(w.vid, from, to) : null;
      const kind = r ? 'vocal' : 'mix';
      if (!r) r = await AiMR.range(w.vid, from, to);
      let res = null;
      if (r && r.buf && w.vid === vs.vid) res = globalThis.YKVocalSync.syllables(r.buf, r.start, from, to, w.n, open);
      // 보컬이 너무 일찍(줄 시작 0.6초 전) 잡히면 앞 줄 소리 → 버림
      if (res && res.starts[0] < w.start - 0.6) res = null;
      vsCache.set(w.key, res ? { status: 'ok', kind, from, to, starts: res.starts, end: res.end } : { status: 'none', kind, from, to, at: Date.now() });
    } catch (e) { vsCache.set(w.key, { status: 'none' }); }
    vsBusy = false;
    if (vsCache.size > 400) vsCache.delete(vsCache.keys().next().value);
    pumpVocal();
  }
  // 박자 색칠이 켜져 있고 AI 모델을 받아 둔 사용자면, AI로 보컬을 미리 분리해 박자를 정확히 찾는다
  let vocalWantOn = null;
  function syncVocalWant() {
    if (!AiMR || !AiMR.setVocalWant) return;
    if (settings.karaOn && settings.subsOn) karaAllowed(); // 구독 확인이 아직이면 시작
    const st = Pass && Pass.cached();
    const want = !!(settings.karaOn && settings.subsOn && settings.aiConsent && st && st.ok);
    if (want !== vocalWantOn) { vocalWantOn = want; AiMR.setVocalWant(want); }
    if (want && AiMR.state().ai === 'off') AiMR.initAI();
  }
  const isDark = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return false;
    const n = parseInt(m[1], 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.38;
  };
  // 부르는 글자 수(공백 제외)
  const sylCount = (str) => String(str || '').replace(/[\s.,!?'"“”‘’()\[\]「」『』、。・…~\-–—]/g, '').length || 1;
  /**
   * 한 줄의 색칠 시간표. 다음 줄까지 간주가 길면 글자 수로 실제 부르는 길이를 어림한다.
   * words(자동 자막 단어 시각)가 있으면 단어마다 그 시각에 맞춰 칠한다.
   */
  function karaTiming(start, end, text, words, perSyl) {
    if (!isFinite(start)) return null;
    const n = sylCount(text);
    const sung = Math.max(0.4, Math.min(end - start, n * (perSyl || 0.7) + 1.5));
    const k = { start, end: start + sung };
    if (settings.karaOn && vs.vid) {
      const key = vocalKey(start, n);
      let c = vsCache.get(key);
      // 원곡으로 근사했던 줄도, 그 사이 AI 보컬이 준비됐으면 다시 분석
      if (c && c.kind === 'mix' && c.status !== 'busy' && AiMR && AiMR.vocalRange && AiMR.vocalRange(vs.vid, c.from, c.to)) { vsCache.delete(key); c = null; }
      if (c && c.status === 'ok') { k.syl = c.starts; k.sylEnd = c.end; k.src = c.kind; return k; }
      if (!c) requestVocal(key, start, end, n);
    }
    if (words && words.length > 1) {
      const tot = words.reduce((a, w) => a + Math.max(1, w.n), 0);
      let acc = 0;
      k.words = words.map((w, i) => {
        const nx = words[i + 1];
        const len = Math.max(1, w.n);
        const wEnd = nx ? Math.min(nx.t, w.t + len * 0.6 + 0.3) : Math.min(k.end, w.t + len * 0.6 + 0.3);
        const o = { t: w.t, e: Math.max(w.t + 0.05, wEnd), f0: acc / tot, f1: (acc + len) / tot };
        acc += len;
        return o;
      });
    }
    return k;
  }
  // 지금 몇 %까지 불렀는지 (0~1)
  function karaProgress(k, now) {
    if (!k) return 1;
    if (k.syl) {
      const sy = k.syl, n = sy.length;
      if (now < sy[0]) return 0;
      let i = n - 1;
      while (i > 0 && sy[i] > now) i--;
      // 한 음절은 그 음절 길이 안에서(최대 0.6초) 칠한다 → 길게 끄는 소리 뒤 쉼에서는 멈춰 있음
      const nx = i + 1 < n ? sy[i + 1] : Math.max(k.sylEnd, sy[i] + 0.2);
      const d = Math.max(0.08, Math.min(0.6, nx - sy[i]));
      return Math.min(1, (i + Math.min(1, (now - sy[i]) / d)) / n);
    }
    if (k.words) {
      const w = k.words;
      if (now < w[0].t) return 0;
      for (let i = w.length - 1; i >= 0; i--) {
        if (now >= w[i].t) return w[i].f0 + (w[i].f1 - w[i].f0) * Math.min(1, (now - w[i].t) / (w[i].e - w[i].t));
      }
      return 0;
    }
    return Math.max(0, Math.min(1, (now - k.start) / (k.end - k.start)));
  }
  let karaSpans = null, karaK = null, karaRaf = 0, paintSeen = { text: '', at: 0 };
  function karaTick() {
    karaRaf = 0;
    if (!karaSpans || !overlay || overlay.style.display === 'none' || !player) return;
    const v = player.querySelector('video');
    if (!v) return;
    const prog = karaProgress(karaK, v.currentTime);
    const pos = prog * karaSpans.n;
    for (const sp of karaSpans.list) {
      // 글자마다 자기 차례에 왼쪽부터 칠해진다 (부드럽게 가속·감속)
      let f = Math.max(0, Math.min(1, pos - sp.i));
      f = f * f * (3 - 2 * f);
      const q = Math.round(f * 100);
      if (sp.q !== q) { sp.q = q; sp.el.style.setProperty('--f', q + '%'); }
    }
    if (!v.paused || prog < 1) karaRaf = requestAnimationFrame(karaTick);
  }
  function karaStart() { if (!karaRaf) karaRaf = requestAnimationFrame(karaTick); }

  // ── 표시 ──
  function ensureOverlay(p) {
    if (overlay && overlay.parentNode === p) return overlay;
    if (overlay) overlay.remove();
    overlay = document.createElement('div');
    overlay.className = 'ykpron-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    p.appendChild(overlay);
    return overlay;
  }

  function hide() {
    if (overlay) overlay.style.display = 'none';
    shownText = '';
    lastRender = '';
  }

  // 유튜브는 시작·광고 전환 때 자막 컨테이너를 새로 만든다 → 매 프레임 실제 자막이 들어 있는 컨테이너를 관찰
  function attach(p, host) {
    const next = host || (p ? p.querySelector('.ytp-caption-window-container') : null);
    if (p === player && next === container) return;
    if (container) container.style.translate = ''; // 이전 버전이 남긴 이동 값 정리
    player = p;
    container = next;
    if (observer) observer.disconnect();
    observer = null;
    if (container) {
      observer = new MutationObserver(schedule);
      observer.observe(container, { childList: true, subtree: true, characterData: true });
    }
  }

  function paint(p, lines, size) {
    const el = ensureOverlay(p);
    const pr = p.getBoundingClientRect();
    const kara = !!settings.karaOn && karaAllowed();
    const font = fontStack(settings.lyricFont);
    const outline = kara || settings.lyricOutline;
    const kc = karaColor();
    const key = JSON.stringify([lines, size, settings.color, Math.round(pr.width), kara, font, outline, kc]);
    if (key !== lastRender) {
      lastRender = key;
      el.textContent = '';
      karaSpans = null;
      // 칠할 줄: 발음 줄(없으면 첫 줄)
      const ki = kara ? Math.max(0, lines.findIndex((l) => l[0] === 'ykpron-pron')) : -1;
      lines.forEach(([cls, str], li) => {
        const div = document.createElement('div');
        div.className = cls;
        if (li === ki) {
          div.classList.add('ykpron-kline');
          const list = [];
          let i = 0;
          // 글자 단위로 나눠 차례대로 칠한다 (공백·문장부호는 박자에 세지 않음)
          for (const ch of Array.from(str)) {
            const sp = document.createElement('span');
            sp.className = 'ykpron-kc';
            sp.textContent = ch;
            div.appendChild(sp);
            if (sylCount(ch) === 1 && !/^[\s.,!?'"“”‘’()\[\]「」『』、。・…~\-–—]$/.test(ch)) { list.push({ el: sp, i, q: -1 }); i++; }
            else list.push({ el: sp, i: i - 0.001, q: -1 });
          }
          karaSpans = { list, n: Math.max(1, i) };
        } else div.textContent = str;
        el.appendChild(div);
      });
      el.style.fontSize = size + 'px';
      el.style.setProperty('--ykpron-color', settings.color || '#ffe066');
      el.style.setProperty('--ykp-kf', kc);
      el.style.setProperty('--ykp-ol', Math.max(1, Math.round(size * 0.06)) + 'px');
      el.style.fontFamily = font || '';
      el.classList.toggle('ykpron-styled', !!outline);
      el.classList.toggle('ykpron-kara', kara);
      el.classList.toggle('ykpron-kdark', kara && isDark(kc));
      el.style.maxWidth = Math.round(pr.width * 0.92) + 'px';
    }
    karaK = lines.k || null;
    if (kara && !karaK && karaSpans) {
      // 시간 정보가 없는 줄: 처음 보인 순간부터 글자 수로 어림해서 칠한다 (통째로 칠하지 않음)
      const v = p.querySelector('video');
      const txt = karaSpans.list.map((x) => x.el.textContent).join('');
      if (v && (paintSeen.text !== txt || v.currentTime < paintSeen.at - 0.5)) paintSeen = { text: txt, at: v.currentTime };
      if (v) karaK = karaTiming(paintSeen.at, paintSeen.at + 30, txt, null, 0.3);
    }
    el.classList.toggle('ykpron-knotime', false);
    el.style.display = 'block';
    if (karaSpans) karaStart();
    return { el, pr };
  }

  function bottomReserve(p) {
    const controlsVisible = !p.classList.contains('ytp-autohide');
    const bar = p.querySelector('.ytp-chrome-bottom');
    return controlsVisible && bar ? bar.offsetHeight + 8 : 6;
  }

  // 유튜브 자막은 기본 위치 그대로 두고(절대 움직이지 않음), 발음 줄은
  //  · 자막 아래에 공간이 있으면 자막 바로 아래
  //  · 없으면(기본 위치는 화면 맨 아래라 보통 공간이 없음) 자막 바로 위
  //  · 자막이 화면 위쪽에 배치된 영상이면 기본 위치(화면 아래쪽 가운데)
  function showWithCaption(p, lines, cap) {
    const size = Math.max(10, cap.fontSize * (Number(settings.scale) || 0.85));
    const { el, pr } = paint(p, lines, size);
    const gap = Math.round(size * 0.25);
    const h = el.offsetHeight;
    const capTop = cap.rect.top - pr.top;
    const capBottom = cap.rect.bottom - pr.top;
    if ((capTop + capBottom) / 2 < pr.height * 0.5) return placeDefault(p, el, pr);
    const limit = pr.height - bottomReserve(p);
    const top = capBottom + gap + h <= limit ? capBottom + gap : capTop - gap - h;
    const center = (cap.rect.left + cap.rect.right) / 2 - pr.left;
    const half = el.offsetWidth / 2;
    el.style.top = Math.round(Math.max(4, top)) + 'px';
    el.style.left = Math.round(Math.min(Math.max(center, half + 4), pr.width - half - 4)) + 'px';
  }

  function placeDefault(p, el, pr) {
    el.style.top = Math.round(pr.height - bottomReserve(p) - el.offsetHeight - Math.round(pr.height * 0.03)) + 'px';
    el.style.left = Math.round(pr.width / 2) + 'px';
  }

  // 자막 없는 모드: 유튜브 자막의 기본 위치(화면 아래쪽 가운데)에 표시
  function showAtBottom(p, lines) {
    const pr0 = p.getBoundingClientRect();
    const size = Math.max(12, (pr0.height / 20) * ((Number(settings.scale) || 0.85) / 0.85));
    const { el, pr } = paint(p, lines, size);
    placeDefault(p, el, pr);
  }

  function showToast(p, msg, ms = 1600) {
    if (!toast || toast.parentNode !== p) {
      if (toast) toast.remove();
      toast = document.createElement('div');
      toast.className = 'ykpron-toast';
      p.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
  }


  // ── 가사 직접 찾기: 플레이어 컨트롤의 '가' 버튼 → 노래 제목 검색 → 결과 선택 ──
  let panel = null;
  let hintShownFor = '';

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => resolve(chrome.runtime.lastError ? null : res));
      } catch (e) {
        alive = false;
        resolve(null);
      }
    });
  }

  function saveSetting(key, value) {
    settings[key] = value;
    try { chrome.storage.sync.set({ [key]: value }); } catch (e) { /* 무시 */ }
    lastRender = '';
    schedule();
  }

  // 유튜브 자막(CC) 버튼 바로 옆: [켜기/끄기 버튼(자막 버튼 모양 로고)] [설정 버튼(톱니 모양 로고)]
  function ensureButton(p) {
    // 예전 버전의 '가' 버튼들은 정리
    for (const old of p.querySelectorAll('.ykpron-btn, .ykpron-cc')) old.remove();
    const cc = p.querySelector('.ytp-subtitles-button');
    const right = p.querySelector('.ytp-right-controls');
    const parent = cc ? cc.parentNode : right;
    if (!parent) return;
    let tb = p.querySelector('.ykpron-onoff');
    if (settings.showOnoff === false) { if (tb) tb.remove(); tb = null; }
    else if (!tb) {
      tb = document.createElement('button');
      tb.className = 'ytp-button ykpron-onoff';
      tb.setAttribute('aria-pressed', 'false');
      tb.appendChild(logoIcon());
      tb.addEventListener('click', (e) => { e.stopPropagation(); toggleMaster(p); });
    }
    let gb = p.querySelector('.ykpron-gear');
    if (!gb) {
      gb = document.createElement('button');
      gb.className = 'ytp-button ykpron-gear';
      gb.setAttribute('aria-haspopup', 'true');
      gb.setAttribute('aria-expanded', 'false');
      gb.setAttribute('aria-label', '노래 발음·가사 설정');
      gb.title = '노래 발음·가사 설정 (스텔 커버곡 유튜브 노래방)';
      gb.appendChild(gearIcon());
      gb.addEventListener('click', (e) => { e.stopPropagation(); togglePanel(p); });
    }
    // 순서: CC → 켜기/끄기 → 설정 (유튜브가 컨트롤을 다시 그려도 맞춘다)
    const want1 = cc ? cc.nextSibling : parent.firstChild;
    const first = tb || gb;
    if (first.parentNode !== parent || want1 !== first) parent.insertBefore(first, want1);
    if (tb && tb.nextSibling !== gb) parent.insertBefore(gb, tb.nextSibling);
    if (!tb) return;
    // 켜진 기능이 하나라도 있으면 유튜브 자막 버튼처럼 밑줄 표시
    const on = String(anyOn());
    if (tb.getAttribute('data-on') !== on) {
      tb.setAttribute('data-on', on);
      tb.setAttribute('aria-pressed', on);
      const label = on === 'true' ? '노래방 기능 끄기' : '노래방 기능 켜기';
      tb.setAttribute('aria-label', label);
      tb.title = `${label} (스텔 커버곡 유튜브 노래방)`;
    }
  }

  // 켜기/끄기 버튼: 지금 켜져 있는 기능(발음 자막 · MR · 노래방)을 한 번에 끄고, 다시 누르면 그대로 되살린다
  const anyOn = () => !!settings.subsOn || Sing.isMR() || Sing.isScoring();
  let masterBusy = false;
  async function toggleMaster(p) {
    if (masterBusy) return;
    masterBusy = true;
    try {
      if (anyOn()) {
        const keep = { subs: !!settings.subsOn, mr: Sing.isMR(), score: Sing.isScoring() };
        saveSetting('masterKeep', keep);
        if (keep.score) await toggleScore(p, false, { checked: false });
        if (keep.mr) await toggleMR(p, false, { checked: false });
        if (keep.subs) saveSetting('subsOn', false);
        showToast(p, '노래방 기능을 모두 껐어요 · 다시 누르면 그대로 켜져요', 2400);
      } else {
        const k = Object.assign({ subs: false, mr: false, score: false }, settings.masterKeep || {});
        if (!k.subs && !k.mr && !k.score) k.subs = true;
        if (k.subs) saveSetting('subsOn', true);
        if (k.mr) await toggleMR(p, true, { checked: true }); // 클릭 직후라 오디오를 깨울 수 있다
        if (k.score) await toggleScore(p, true, { checked: true });
        const names = [settings.subsOn && '발음 자막', Sing.isMR() && 'MR 모드', Sing.isScoring() && '노래방 모드'].filter(Boolean);
        if (names.length) showToast(p, `켜짐: ${names.join(' · ')}`, 2400);
      }
    } finally {
      masterBusy = false;
      lastRender = '';
      if (panel && panel.style.display === 'block' && panel._refresh) panel._refresh();
      schedule();
    }
  }

  // 유튜브 자체 설정(톱니) 팝업만 찾는다 — 다른 확장 프로그램이 같은 모양으로 만든 설정창은 제외
  function ytSettingsMenu(p) {
    const btn = p.querySelector('.ytp-settings-button');
    const id = btn && btn.getAttribute('aria-controls');
    let m = id ? document.getElementById(id) : null;
    if (m && (!p.contains(m) || !m.classList.contains('ytp-settings-menu'))) m = null;
    if (!m) m = [...p.querySelectorAll('.ytp-settings-menu')].find((x) => [...x.classList].every((c) => c.startsWith('ytp-'))) || null;
    return m;
  }

  // 설정 팝업의 MR 모드 / 노래방 켜고 끄기 항목 (유튜브 기본 토글 모양)
  function karaMenuItem(p, panelMenu, cls, iconText, labelText, isOn, toggle) {
    let it = panelMenu.querySelector('.' + cls);
    if (!it) {
      it = document.createElement('div');
      it.className = 'ytp-menuitem ' + cls;
      it.setAttribute('role', 'menuitemcheckbox');
      it.tabIndex = 0;
      const icon = document.createElement('div');
      icon.className = 'ytp-menuitem-icon ykpron-menuitem-icon';
      icon.textContent = iconText;
      const label = document.createElement('div');
      label.className = 'ytp-menuitem-label';
      label.textContent = labelText;
      const content = document.createElement('div');
      content.className = 'ytp-menuitem-content';
      const tg = document.createElement('div');
      tg.className = 'ytp-menuitem-toggle-checkbox';
      const lock = document.createElement('span');
      lock.className = 'ykpron-mi-lock';
      lock.textContent = '🔒';
      content.append(tg, lock);
      it.append(icon, label, content);
      it.addEventListener('click', async (e) => {
        e.stopPropagation();
        const st = Pass.cached();
        if (st && !st.ok) { // 잠겨 있으면 설정창에서 구독할 채널을 보여 준다
          const gear = p.querySelector('.ytp-settings-button');
          if (gear) gear.click();
          openPanel(p, 'lock');
          return;
        }
        const box = { checked: !isOn() };
        it.setAttribute('aria-checked', String(box.checked));
        await toggle(p, box.checked, box);
        it.setAttribute('aria-checked', String(isOn()));
        if (panel && panel._refresh) panel._refresh();
      });
    }
    const st = Pass.cached();
    const locked = !!(st && !st.ok);
    it.classList.toggle('ykpron-mi-locked', locked);
    const on = String(isOn());
    if (it.getAttribute('aria-checked') !== on) it.setAttribute('aria-checked', on);
    return it;
  }

  // 영상 설정(톱니바퀴) 팝업에 '노래 발음·가사' 항목 추가 → 누르면 전용 설정창
  function ensureSettingsItem(p) {
    const menu = ytSettingsMenu(p);
    // 다른 확장 프로그램 설정창에 잘못 들어간 항목은 치운다
    for (const x of p.querySelectorAll('.ykpron-menuitem, .ykpron-mi-mr, .ykpron-mi-sc')) if (!menu || !menu.contains(x)) x.remove();
    if (menu && (menu.style.display === 'none' || !menu.offsetParent)) menu._ykpChecked = false;
    if (!menu || menu.style.display === 'none' || !menu.offsetParent) return;
    const panelMenu = menu.querySelector('.ytp-panel .ytp-panel-menu');
    if (!panelMenu) return;
    let item = panelMenu.querySelector('.ykpron-menuitem');
    if (!item) {
      // 자막 설정 화면(하위 메뉴)이 아니라 첫 화면에만 넣는다
      const items = [...panelMenu.querySelectorAll('.ytp-menuitem')];
      if (!items.length || panelMenu.closest('.ytp-panel').querySelector('.ytp-panel-header')) return;
      item = document.createElement('div');
      item.className = 'ytp-menuitem ykpron-menuitem';
      item.setAttribute('role', 'menuitem');
      item.setAttribute('aria-haspopup', 'true');
      item.tabIndex = 0;
      const icon = document.createElement('div');
      icon.className = 'ytp-menuitem-icon ykpron-menuitem-icon';
      icon.textContent = '가';
      const label = document.createElement('div');
      label.className = 'ytp-menuitem-label';
      label.textContent = '노래 발음·가사';
      const content = document.createElement('div');
      content.className = 'ytp-menuitem-content';
      item.append(icon, label, content);
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        const gear = p.querySelector('.ytp-settings-button');
        if (gear) gear.click(); // 유튜브 설정 팝업은 닫고
        openPanel(p);
      });
    }
    // '자막' 항목 바로 아래에 [노래 발음·가사] [MR 모드] [노래방] 순서로 둔다 (유튜브가 메뉴를 다시 그리면 다시 맞춘다)
    const mr = karaMenuItem(p, panelMenu, 'ykpron-mi-mr', '🎧', 'MR 모드', () => Sing.isMR(), toggleMR);
    const sc = karaMenuItem(p, panelMenu, 'ykpron-mi-sc', '🎤', '노래방 모드', () => Sing.isScoring(), toggleScore);
    const ours = [item, mr, sc];
    const items = [...panelMenu.querySelectorAll('.ytp-menuitem')].filter((x) => !ours.includes(x));
    const sub = items.find((x) => /자막|subtitle|caption/i.test(x.textContent));
    let after = sub || null;
    for (const el of ours) {
      const next = after ? after.nextSibling : panelMenu.firstChild;
      if (next !== el) panelMenu.insertBefore(el, next);
      after = el;
    }
    if (!menu._ykpChecked) { menu._ykpChecked = true; unlocked(false).then(() => schedule()).catch(() => {}); } // 잠금 표시용
    // 유튜브가 팝업 높이를 고정해 두므로 항목이 잘리지 않게 늘린다
    const need = panelMenu.scrollHeight;
    const cur = parseFloat(panelMenu.style.height || '0');
    const room = p.clientHeight - 70 - (parseFloat(menu.style.height || '0') - cur); // 플레이어 밖으로 넘치지 않게
    if (cur && need > cur + 1 && cur < room) {
      const d = Math.min(need, room) - cur;
      for (const el of [menu, menu.querySelector('.ytp-panel'), panelMenu]) {
        if (el && el.style.height) el.style.height = (parseFloat(el.style.height) + d) + 'px';
      }
    }
    const txt = settings.subsOn ? '켜짐' : '꺼짐';
    const c = item.querySelector('.ytp-menuitem-content');
    if (c && c.textContent !== txt) c.textContent = txt;
  }

  function statusText() {
    const l = vs.lyr;
    if (l.status === 'ready') return `가사: ${l.pkg.track} – ${l.pkg.artist}${l.pkg.synced ? '' : ' (타임스탬프 없음)'}${l.pkg.manual ? ' · 직접 선택' : ''}`;
    if (l.status === 'loading') return '가사를 찾는 중…';
    if (l.status === 'none') return '이 영상의 가사를 자동으로 찾지 못했습니다.';
    return '아직 가사를 찾지 않았습니다.';
  }

  function fmtDur(sec) {
    if (!sec) return '';
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }


  function adjustOffset(p, d) {
    vs.manualLoaded = true;
    vs.manualOffset = d ? Math.round((vs.manualOffset + d) * 10) / 10 : 0;
    saveManualOffset(vs.vid, vs.manualOffset);
    const total = (vs.align.offset || 0) + vs.manualOffset;
    showToast(p, `가사 싱크 ${vs.manualOffset >= 0 ? '+' : ''}${vs.manualOffset.toFixed(1)}초 (합계 ${total.toFixed(1)}초)`);
    if (panel && panel._refresh) panel._refresh();
    schedule();
  }

  // ── 노래방 기능 (스텔라이브 구독자 전용): MR 모드 · 마이크 점수 ──
  const Pass = globalThis.YKPass, Sing = globalThis.YKSing, AiMR = globalThis.YKAiMR;
  const speedText = (x) => (x >= 1 ? `노래보다 ${x.toFixed(1)}배 빠름` : `노래 속도의 ${x.toFixed(1)}배 (느림)`);
  const aiWanted = () => (settings.mrMethod === 'ai' || settings.mrMethod === 'auto') && settings.aiConsent;
  if (AiMR) {
    AiMR.setMode(settings.mrMethod);
    let lastAi = '';
    AiMR.onChange((st) => {
      if (panel && panel.style.display === 'block' && panel._refresh) panel._refresh();
      const p = findPlayer();
      if (p && st.ai !== lastAi) {
        if (st.ai === 'ready' && lastAi === 'loading') showToast(p, `🤖 AI MR 준비 완료 (${st.ep === 'webgpu' ? '그래픽카드' : 'CPU'}) · 앞부분부터 보컬을 분리해요`, 3200);
        if (st.ai === 'error') showToast(p, 'AI MR을 시작하지 못했어요: ' + st.error, 5000);
      }
      lastAi = st.ai;
    });
  }
  let singBox = null, resultBox = null, resultTimer = 0, endedHooked = new WeakSet(), scoreVid = '';

  async function unlocked(force) {
    const s = await Pass.check(force);
    if (panel && panel._lock) panel._lock(s);
    // 다시 확인했더니 조건이 깨졌으면(구독 취소·로그아웃) 켜져 있던 기능도 끈다
    if (!s.ok && (Sing.isMR() || Sing.isScoring())) {
      const p = findPlayer();
      const v = p && p.querySelector('video');
      if (v && Sing.isMR()) { await Sing.setMR(v, false); if (AiMR) AiMR.setOn(false); }
      if (Sing.isScoring()) Sing.stopScore();
      if (p) showToast(p, '🔒 구독 조건이 바뀌어 MR·노래방 모드를 껐어요.', 3500);
    }
    if (!s.ok && settings.karaOn) { lastRender = ''; schedule(); }
    return s.ok;
  }


  // ── 속도 · 템포 ──
  const curRate = () => { const p = findPlayer(); const v = p && p.querySelector('video'); return v ? Math.round(v.playbackRate * 100) / 100 : 1; };
  function setSpeed(p, r, save) {
    const v = p && p.querySelector('video');
    if (!v) return;
    r = Math.max(0.25, Math.min(3, Math.round(r * 100) / 100));
    v.preservesPitch = true; // 빠르기만 바꾸고 음정은 그대로
    v.playbackRate = r;
    if (save) showToast(p, `⏱ 속도 ${Math.round(r * 100)}%${baseBpm() ? ` · ${Math.round(baseBpm() * r)} bpm` : ''}`, 1600);
    if (panel && panel._refresh) panel._refresh();
  }
  const bpmState = { vid: '', bpm: 0, mult: 1, busy: false, tries: 0, nextAt: 0 };
  const baseBpm = () => (bpmState.vid === vs.vid && bpmState.bpm ? bpmState.bpm * bpmState.mult : 0);
  function fixBpm(f) {
    if (!baseBpm()) return;
    bpmState.mult *= f;
    try { chrome.storage.local.set({ ['bpm:' + vs.vid]: bpmState.mult }); } catch (e) { /* 무시 */ }
    if (panel && panel._refresh) panel._refresh();
  }
  // 원곡 소리(이미 받아 둔 부분)로 템포를 한 번 찾는다. 실패하면 조금 뒤 다시 (최대 6번)
  async function ensureBpm(p) {
    const vid = vs.vid;
    if (!vid || !AiMR || !AiMR.range || !globalThis.YKTempo) return;
    if (bpmState.vid !== vid) {
      Object.assign(bpmState, { vid, bpm: 0, mult: 1, busy: false, tries: 0, nextAt: 0 });
      try { chrome.storage.local.get('bpm:' + vid, (o) => { if (bpmState.vid === vid && o && o['bpm:' + vid]) bpmState.mult = o['bpm:' + vid]; }); } catch (e) { /* 무시 */ }
    }
    if (bpmState.bpm || bpmState.busy || bpmState.tries >= 6 || Date.now() < bpmState.nextAt) return;
    const v = p && p.querySelector('video');
    if (!v || p.classList.contains('ad-showing')) return;
    bpmState.busy = true; bpmState.tries++;
    try {
      const t = v.currentTime;
      const r = await AiMR.range(vid, Math.max(0, t - 5), t + 30);
      if (r && r.buf && bpmState.vid === vid) {
        const b = r.buf, a = b.getChannelData(0), c = b.numberOfChannels > 1 ? b.getChannelData(1) : a;
        const m = new Float32Array(a.length);
        for (let i = 0; i < a.length; i++) m[i] = (a[i] + c[i]) / 2;
        const est = globalThis.YKTempo.estimate(m, b.sampleRate);
        if (est && est.bpm) bpmState.bpm = est.bpm;
      }
    } catch (e) { /* 무시 */ }
    bpmState.busy = false;
    if (!bpmState.bpm) bpmState.nextAt = Date.now() + 8000;
    if (panel && panel._refresh) panel._refresh();
  }

  // ── 구간 반복: 마커 · A–B ──
  let marks = [], selMark = -1, ab = { a: null, b: null }, loopOn = false, markFor = '';
  function fmtTime(sec, tenth) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60), s = sec - m * 60;
    return String(m).padStart(2, '0') + ':' + (tenth ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0'));
  }
  function loadMarks(vid) {
    markFor = vid; marks = []; selMark = -1; ab = { a: null, b: null }; loopOn = false;
    if (!vid) return;
    try {
      chrome.storage.local.get('mk:' + vid, (o) => {
        if (markFor !== vid || chrome.runtime.lastError) return;
        const m = o && o['mk:' + vid];
        if (Array.isArray(m)) { marks = m.filter((x) => x && typeof x.t === 'number').map((x) => ({ t: x.t, name: String(x.name || '') })); if (panel && panel._refresh) panel._refresh(); }
      });
    } catch (e) { /* 무시 */ }
  }
  function saveMarks() {
    if (!markFor) return;
    try { if (marks.length) chrome.storage.local.set({ ['mk:' + markFor]: marks }); else chrome.storage.local.remove('mk:' + markFor); } catch (e) { /* 무시 */ }
  }
  const refreshPanel = () => { if (panel && panel._refresh) panel._refresh(); };
  function insertMark(t, name) {
    t = Math.round(t * 10) / 10;
    let i = marks.findIndex((m) => Math.abs(m.t - t) < 0.15);
    if (i >= 0) return i;
    marks.push({ t, name: name || '' });
    marks.sort((a, b) => a.t - b.t);
    i = marks.findIndex((m) => m.t === t);
    return i;
  }
  function addMark(p) {
    const v = p.querySelector('video');
    if (!v) return;
    if (marks.length >= 200) { showToast(p, '마커는 200개까지 만들 수 있어요.', 2000); return; }
    const i = insertMark(v.currentTime, `마커 ${marks.length + 1}`);
    selMark = i;
    saveMarks();
    showToast(p, `📍 ${fmtTime(marks[i].t, true)}에 마커를 추가했어요`, 1600);
    refreshPanel();
  }
  function delMark(p, i) {
    marks.splice(i, 1);
    if (selMark === i) selMark = -1; else if (selMark > i) selMark--;
    if (!loopRange(Infinity)) loopOn = false;
    saveMarks(); refreshPanel();
  }
  function renameMark(i, name) { if (marks[i]) { marks[i].name = String(name || '').trim().slice(0, 40) || `마커 ${i + 1}`; saveMarks(); } }
  function clearMarks(p) {
    if (!marks.length) return;
    marks = []; selMark = -1;
    if (!loopRange(Infinity)) loopOn = false;
    saveMarks(); showToast(p, '마커를 모두 지웠어요', 1600); refreshPanel();
  }
  function marksFromLyrics(p) {
    const l = vs.lyr;
    if (l.status !== 'ready' || !l.pkg.synced) { showToast(p, '싱크된(시간이 있는) 가사가 있을 때만 만들 수 있어요.', 2600); return; }
    const off = (vs.align.status === 'done' && vs.align.confident ? vs.align.offset : 0) + vs.manualOffset;
    let n = 0;
    for (const line of l.pkg.lines) {
      if (typeof line.t !== 'number' || !line.text || !line.text.trim()) continue;
      const t = line.t + off;
      if (t < 0) continue;
      const before = marks.length;
      insertMark(t, line.text.trim().slice(0, 40));
      if (marks.length > before) n++;
      if (marks.length >= 200) break;
    }
    saveMarks();
    showToast(p, n ? `🎵 가사 ${n}줄에 마커를 만들었어요 · 줄을 고르고 ⇄로 반복` : '새로 만들 마커가 없어요', 2600);
    refreshPanel();
  }
  function abToMarks(p) {
    if (ab.a == null || ab.b == null) { showToast(p, '먼저 A–B로 시작과 끝을 정해 주세요.', 2200); return; }
    const a = Math.min(ab.a, ab.b), b = Math.max(ab.a, ab.b);
    selMark = insertMark(a, `A 구간 시작`);
    insertMark(b, `B 구간 끝`);
    selMark = marks.findIndex((m) => Math.abs(m.t - Math.round(a * 10) / 10) < 0.01);
    ab = { a: null, b: null };
    saveMarks(); showToast(p, 'A–B 구간을 마커로 저장했어요', 1800); refreshPanel();
  }
  function loopRange(dur) {
    if (ab.a != null && ab.b != null) return [Math.min(ab.a, ab.b), Math.max(ab.a, ab.b)];
    if (selMark >= 0 && marks[selMark]) {
      const nx = marks[selMark + 1];
      const end = nx ? nx.t : dur;
      return isFinite(end) || end === Infinity ? [marks[selMark].t, end] : null;
    }
    return null;
  }
  const loopActive = () => { const p = findPlayer(); const v = p && p.querySelector('video'); return loopOn && !!(v && loopRange(v.duration)); };
  function selectSegmentAt(p) {
    const v = p.querySelector('video');
    if (!v || !marks.length) { showToast(p, '마커가 없어요. +로 먼저 마커를 추가해 주세요.', 2200); return; }
    let i = -1;
    for (let k = 0; k < marks.length; k++) if (marks[k].t <= v.currentTime + 0.05) i = k;
    if (i < 0) i = 0;
    selMark = i; ab = { a: null, b: null };
    const r = loopRange(v.duration);
    showToast(p, `구간 ${i + 1}: ${fmtTime(r[0], true)} – ${fmtTime(r[1], true)}${loopOn ? '' : ' · ⇄로 반복'}`, 2000);
    refreshPanel();
  }
  function toggleLoop(p) {
    const v = p.querySelector('video');
    if (!v) return;
    if (!loopOn) {
      if (!loopRange(v.duration)) {
        if (marks.length) selectSegmentAt(p);
        else { showToast(p, '반복할 구간이 없어요. 마커를 고르거나 A–B로 정해 주세요.', 2400); return; }
      }
      loopOn = true;
      const r = loopRange(v.duration);
      if (v.currentTime < r[0] - 0.05 || v.currentTime >= r[1]) v.currentTime = r[0];
      showToast(p, `🔁 구간 반복 ${fmtTime(r[0], true)} – ${fmtTime(r[1], true)}`, 1800);
    } else {
      loopOn = false;
      showToast(p, '구간 반복 끔', 1400);
    }
    refreshPanel();
  }
  function pressAB(p) {
    const v = p.querySelector('video');
    if (!v) return;
    const t = Math.round(v.currentTime * 10) / 10;
    if (ab.a == null) { ab = { a: t, b: null }; showToast(p, `A ${fmtTime(t, true)} · 끝낼 곳에서 한 번 더`, 1800); }
    else if (ab.b == null) {
      if (Math.abs(t - ab.a) < 0.5) { showToast(p, 'A와 B 사이가 너무 짧아요.', 1600); return; }
      ab.b = t; loopOn = true;
      const [a] = loopRange(v.duration);
      v.currentTime = a;
      showToast(p, `🔁 A–B 반복 ${fmtTime(Math.min(ab.a, ab.b), true)} – ${fmtTime(Math.max(ab.a, ab.b), true)}`, 1800);
    } else {
      ab = { a: null, b: null };
      if (!loopRange(v.duration)) loopOn = false;
      showToast(p, 'A–B 반복 해제', 1400);
    }
    refreshPanel();
  }
  function jumpPrev(p) {
    const v = p.querySelector('video');
    if (!v) return;
    const pts = [0, ...marks.map((m) => m.t)];
    if (ab.a != null) pts.push(Math.min(ab.a, ab.b == null ? ab.a : ab.b));
    const t = v.currentTime;
    const prev = pts.filter((x) => x < t - 1).sort((a, b) => b - a)[0];
    v.currentTime = prev == null ? 0 : prev;
  }
  // 반복 구간 끝에 닿으면 시작으로
  setInterval(() => {
    if (!loopOn) return;
    const p = findPlayer();
    const v = p && p.querySelector('video');
    if (!v || v.seeking || p.classList.contains('ad-showing')) return;
    const r = loopRange(v.duration);
    if (!r) return;
    if (v.currentTime >= r[1] - 0.06 || v.ended) {
      v.currentTime = r[0];
      if (v.paused && v.ended) v.play().catch(() => {});
    }
  }, 40);
  // 키 화면이 열려 있으면 재생 시간·진행 막대를 계속 갱신
  setInterval(() => {
    if (panel && panel.style.display === 'block' && panel._page && panel._page() === 'key' && panel._keyRefresh) panel._keyRefresh();
  }, 250);

  // ── 키 조절 ──
  let keySemi = 0, keyFor = '', keyPending = false;
  const keyText = (v) => (v === 0 ? '원키' : (v > 0 ? '+' : '−') + Math.abs(v));
  const keyRatioNow = () => Math.pow(2, keySemi / 12) * (settings.keyHz || 440) / 440;
  async function applyKey(p, quiet) {
    const v = p && p.querySelector('video');
    if (!v || !Sing) return;
    const r = keyRatioNow();
    const res = await Sing.setKey(v, r);
    keyPending = !res.ok;
    if (!res.ok && (r !== 1 || !quiet)) showToast(p, quiet ? `키 ${keyText(keySemi)}를 적용하려면 영상을 한 번 눌러 주세요` : '키를 바꾸지 못했어요: ' + res.error, 3500);
  }
  // 새 곡: 같은 키 유지면 그 키, 아니면 이 영상에서 쓰던 키 (처음이면 원키)
  function loadKeyFor(p, vid) {
    keyFor = vid;
    if (settings.keyKeep) { keySemi = settings.keySemi || 0; applyKey(p, true); return; }
    keySemi = 0;
    applyKey(p, true);
    if (!vid) return;
    try {
      chrome.storage.local.get('key:' + vid, (o) => {
        if (keyFor !== vid || chrome.runtime.lastError) return;
        const k = o && o['key:' + vid];
        if (k) { keySemi = k; applyKey(p, true); if (panel && panel._refresh) panel._refresh(); }
      });
    } catch (e) { /* 무시 */ }
  }
  function setKeySemi(p, v, save) {
    v = Math.max(-24, Math.min(24, Math.round(v)));
    Sing.prime(); // 누른 순간 오디오를 깨워 둔다
    const changed = v !== keySemi;
    keySemi = v;
    if (changed || save) applyKey(p, false);
    if (save) {
      if (settings.keyKeep) saveSetting('keySemi', v);
      else if (vs.vid) { try { if (v) chrome.storage.local.set({ ['key:' + vs.vid]: v }); else chrome.storage.local.remove('key:' + vs.vid); } catch (e) { /* 무시 */ } }
      showToast(p, `🎵 키 ${keyText(v)}${v ? ' (원곡 대비)' : ''}`, 1600);
    }
    if (panel && panel._refresh) panel._refresh();
  }
  function setKeyHz(p, v, save) {
    v = Math.max(400, Math.min(480, Math.round(v)));
    Sing.prime();
    const changed = v !== (settings.keyHz || 440);
    if (save) saveSetting('keyHz', v); else settings.keyHz = v;
    if (changed || save) applyKey(p, false);
    if (save) showToast(p, `🎵 기준음 A4 = ${v}Hz`, 1600);
    if (panel && panel._refresh) panel._refresh();
  }
  // 오디오를 깨우지 못해 키를 못 바꿨으면 다음 클릭 때 다시
  document.addEventListener('pointerdown', () => {
    if (!keyPending || !Sing) return;
    Sing.prime();
    const p = findPlayer();
    if (p) applyKey(p, true);
  }, true);

  async function toggleMR(p, on, box) {
    const v = p.querySelector('video');
    if (!v) return;
    if (on) {
      Sing.prime(); // 클릭한 순간 오디오를 깨워 둔다 (확인이 끝난 뒤엔 사용자 동작으로 인정되지 않음)
      if (!(await unlocked(false))) { box.checked = false; showToast(p, '🔒 스텔라이브 채널을 모두 구독하면 열리는 기능이에요.', 3000); return; }
    }
    Sing.setMRLevel(settings.mrLevel);
    const r = await Sing.setMR(v, on);
    if (!r.ok) { box.checked = false; showToast(p, 'MR 모드를 켜지 못했어요: ' + r.error, 4000); return; }
    if (AiMR) { AiMR.setMode(settings.mrMethod); AiMR.setOn(on); if (on && aiWanted()) AiMR.initAI(); }
    const how = !AiMR || settings.mrMethod === 'dsp' ? '가운데 보컬을 줄였어요'
      : settings.mrMethod === 'file' ? (AiMR.state().file ? 'MR 파일로 반주를 들려줘요' : 'MR 파일을 불러오면 반주로 바뀌어요')
      : settings.aiConsent ? 'AI가 앞부분부터 보컬을 분리해요' : '설정 → MR 방식에서 AI 모델을 받으면 보컬이 훨씬 잘 지워져요';
    showToast(p, on ? `🎧 MR 모드 켜짐 · ${how}` : 'MR 모드 꺼짐', on ? 3200 : 2000);
    if (on) setTimeout(() => {
      const ratio = Sing.sideRatio();
      if (Sing.isMR() && ratio != null && ratio < 0.04) showToast(p, '이 영상은 모노 음원이라 MR 모드로 보컬을 지울 수 없어요.', 4500);
    }, 3000);
  }

  // 저장된 마이크를 지금 연결된 장치에서 찾는다 (장치 ID가 바뀌었으면 이름으로)
  async function resolveMic() {
    if (!settings.micId && !settings.micLabel) return '';
    try {
      const { mics } = await Sing.listMics();
      const byId = mics.find((m) => m.id === settings.micId);
      if (byId) return byId.id;
      const byLabel = settings.micLabel && mics.find((m) => m.label === settings.micLabel);
      if (byLabel) { saveSetting('micId', byLabel.id); return byLabel.id; }
    } catch (e) { /* 무시 */ }
    return settings.micId || '';
  }
  function shortMic(label) {
    const t = String(label || '').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim(); // 끝의 (046d:0825) 같은 장치 번호는 뺀다
    return t.length > 28 ? t.slice(0, 27) + '…' : t;
  }

  async function chooseMic(p, id, label) {
    saveSetting('micId', id);
    saveSetting('micLabel', label || '');
    if (!Sing.isScoring()) { showToast(p, `노래방 마이크: ${id ? shortMic(label) : '기본 마이크'}`, 2200); return; }
    const r = await Sing.switchMic(id);
    if (!r.ok) { showToast(p, r.error, 4000); return; }
    showToast(p, `🎤 마이크를 바꿨어요: ${r.mic && r.mic.label ? shortMic(r.mic.label) : '기본 마이크'}${r.mic && r.mic.fallback ? ' (선택한 마이크를 찾지 못해 기본 마이크)' : ''}`, 3000);
  }

  async function toggleScore(p, on, box) {
    const v = p.querySelector('video');
    if (!v) return;
    if (on) {
      Sing.prime();
      if (!(await unlocked(false))) { box.checked = false; showToast(p, '🔒 스텔라이브 채널을 모두 구독하면 열리는 기능이에요.', 3000); return; }
      const r = await Sing.startScore(v, await resolveMic());
      if (!r.ok) { box.checked = false; showToast(p, r.error, 5000); return; }
      if (r.mic && r.mic.fallback) showToast(p, '선택한 마이크를 찾지 못해 기본 마이크로 시작했어요.', 3500);
      scoreVid = vs.vid;
      hookEnd(v);
      const name = r.mic && r.mic.label ? shortMic(r.mic.label) : '기본 마이크';
      showToast(p, `🎤 노래방 모드 시작! (마이크: ${name}) 이어폰을 쓰면 더 정확해요`, 3200);
    } else {
      showResult(p, Sing.stopScore());
    }
    schedule();
  }

  let passCheckAt = 0;
  function renderSing(p) {
    if (Sing.isScoring()) { const cv = p.querySelector('video'); if (cv) { hookEnd(cv); checkEndGate(cv); } }
    if ((Sing.isMR() || Sing.isScoring()) && Date.now() - passCheckAt > 60e3) { passCheckAt = Date.now(); unlocked(false).catch(() => {}); }
    const st = Sing.isScoring() ? Sing.live() : null;
    if (!st) { if (singBox) singBox.style.display = 'none'; return; }
    if (vs.vid !== scoreVid) { // 다음 영상으로 넘어가면 이전 곡 결과를 보여 주고 새로 센다
      const prev = Sing.takeResult();
      scoreVid = vs.vid;
      if (prev && prev.score != null) showResult(p, prev);
    }
    if (!singBox || singBox.parentNode !== p) {
      if (singBox) singBox.remove();
      singBox = document.createElement('div');
      singBox.className = 'ykpron-sing';
      for (const c of ['ykpron-sing-score', 'ykpron-sing-notes', 'ykpron-sing-bar']) {
        const d = document.createElement('div');
        d.className = c;
        singBox.appendChild(d);
      }
      singBox.lastChild.appendChild(document.createElement('i'));
      p.appendChild(singBox);
    }
    singBox.style.display = '';
    singBox.classList.toggle('good', st.good);
    singBox.children[0].textContent = '🎤 ' + (st.score == null ? '--' : st.score);
    singBox.children[1].textContent = `나 ${st.me} · 원곡 ${st.ref}`;
    singBox.children[2].firstChild.style.width = Math.round(st.level * 100) + '%';
  }

  // ── 곡 끝 점수 확인: 노래방 모드면 곡이 끝나기 직전에 멈추고 점수를 보여 준 뒤 다음 곡으로 ──
  const endGate = { vid: '', timer: 0, tick: 0, video: null };
  function pauseLabel(sec) { return sec === 0 ? '멈추지 않음' : sec < 0 ? '직접 넘길 때까지' : sec + '초'; }

  function hookEnd(v) {
    if (endedHooked.has(v)) return;
    endedHooked.add(v);
    v.addEventListener('timeupdate', () => checkEndGate(v));
    v.addEventListener('ended', () => {
      // 멈춤 없이 끝난 경우(설정 0초, 또는 너무 빨리 끝남)에도 결과는 보여 준다
      if (Sing.isScoring() && endGate.vid !== vs.vid) { endGate.vid = vs.vid; showResult(findPlayer(), Sing.takeResult()); }
    });
    v.addEventListener('play', () => { if (endGate.timer || endGate.tick || (resultBox && resultBox._gate && resultBox.style.display !== 'none')) clearGate(true); });
    v.addEventListener('seeking', () => { if ((endGate.timer || endGate.tick) && v.duration - v.currentTime > 2) { clearGate(false); hideResult(); } });
  }

  function checkEndGate(v) {
    if (!Sing.isScoring() || !settings.scorePause || endGate.vid === vs.vid || loopActive()) return;
    const p = v.closest('.html5-video-player');
    if (!p || p.classList.contains('ad-showing') || v.paused || v.seeking) return;
    const d = v.duration;
    if (!isFinite(d) || d < 30) return;
    const left = d - v.currentTime;
    if (left > 0.9 || left <= 0) return;
    endGate.vid = vs.vid;
    v.pause();
    const res = Sing.takeResult();
    const wait = settings.scorePause;
    const go = () => { clearGate(true); try { v.play(); } catch (e) { /* 무시 */ } };
    showResult(p, res, { countdown: wait, onNext: go, onStay: () => { clearGate(false); } });
    if (wait > 0) endGate.timer = setTimeout(go, wait * 1000);
  }

  function clearGate(closeCard) {
    clearTimeout(endGate.timer); clearInterval(endGate.tick);
    endGate.timer = 0; endGate.tick = 0;
    if (closeCard) hideResult();
  }
  function hideResult() { if (resultBox) resultBox.style.display = 'none'; }

  function showResult(p, res, opt = {}) {
    if (!p || !res) return;
    // 곡 끝 일시정지(opt.onNext)일 때는 점수가 없어도 카드를 보여 준다 (멈춘 이유와 남은 시간 안내)
    if (!opt.onNext && res.score == null && res.seconds < 15) return;
    if (!resultBox || resultBox.parentNode !== p) {
      if (resultBox) resultBox.remove();
      resultBox = el('div', 'ykpron-result');
      resultBox.addEventListener('click', (e) => { e.stopPropagation(); if (resultBox._onBg) resultBox._onBg(); else hideResult(); });
      for (const t of ['mousedown', 'mouseup', 'dblclick']) resultBox.addEventListener(t, (e) => e.stopPropagation());
      p.appendChild(resultBox);
    }
    resultBox.textContent = '';
    const big = el('div', 'ykpron-result-score', res.score == null ? '?' : String(res.score));
    big.appendChild(el('span', '', '점'));
    const msg = el('div', 'ykpron-result-msg', Sing.comment(res.score, res.presence, res.seconds));
    resultBox.append(big, msg);
    clearTimeout(resultTimer);
    clearInterval(endGate.tick);
    if (opt.onNext) {
      // 다음 곡까지 남은 시간 + 바로 넘기기 / 멈춰 두기
      const sub = el('div', 'ykpron-result-sub');
      const btns = el('div', 'ykpron-result-btns');
      const next = el('button', 'ykpron-result-btn primary', '다음 곡 ▶');
      next.type = 'button';
      next.addEventListener('click', (e) => { e.stopPropagation(); opt.onNext(); });
      const stay = el('button', 'ykpron-result-btn', '멈춰 두기');
      stay.type = 'button';
      btns.append(next);
      if (opt.countdown > 0) btns.append(stay);
      let left = opt.countdown;
      const draw = () => { sub.textContent = left > 0 ? `${left}초 뒤 다음 곡으로 넘어가요` : '준비되면 다음 곡을 눌러 주세요'; };
      draw();
      if (left > 0) endGate.tick = setInterval(() => { left = Math.max(0, left - 1); draw(); }, 1000);
      stay.addEventListener('click', (e) => {
        e.stopPropagation(); opt.onStay(); stay.remove();
        sub.textContent = '멈춰 두었어요 · 다음 곡을 누르거나 재생하면 넘어가요';
      });
      resultBox._onBg = null; // 바깥 부분을 눌러도 닫히지 않게 (버튼으로만)
      resultBox._gate = true;
      resultBox.append(sub, btns);
    } else {
      resultBox._gate = false;
      resultBox.append(el('div', 'ykpron-result-sub', '스텔 커버곡 유튜브 노래방 · 눌러서 닫기'));
      resultBox._onBg = hideResult;
      resultTimer = setTimeout(hideResult, 15000);
    }
    resultBox.style.display = 'flex';
  }

  // ── 전용 설정 팝업 (유튜브 설정 팝업과 같은 모양) ──
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    subs: 'M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z',
    orig: 'M3 18h12v-2H3v2zM3 6v2h18V6H3zm0 7h18v-2H3v2z',
    trans: 'M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z',
    mr: 'M12 1a9 9 0 0 0-9 9v7c0 1.66 1.34 3 3 3h3v-8H5v-2a7 7 0 0 1 14 0v2h-4v8h3c1.66 0 3-1.34 3-3v-7a9 9 0 0 0-9-9z',
    mic: 'M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z',
    sync: 'M15 1H9v2h6V1zm-4 13h2V8h-2v6zm8.03-6.61l1.42-1.42c-.43-.51-.9-.99-1.41-1.41l-1.42 1.42A8.96 8.96 0 0 0 12 4a9 9 0 1 0 9 9c0-2.12-.74-4.07-1.97-5.61zM12 20a7 7 0 1 1 0-14 7 7 0 0 1 0 14z',
    search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    lock: 'M18 8h-1V6A5 5 0 0 0 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6a3.1 3.1 0 0 1 6.2 0v2z',
    gear: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2z',
    back: 'M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z',
    hourglass: 'M6 2v6h.01L6 8.01 10 12l-4 4 .01.01H6V22h12v-5.99h-.01L18 16l-4-4 4-3.99-.01-.01H18V2H6zm10 14.5V20H8v-3.5l4-4 4 4zm-4-5-4-4V4h8v3.5l-4 4z',
    check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    cafe: 'M20 3H4v10c0 2.21 1.79 4 4 4h6c2.21 0 4-1.79 4-4v-3h2c1.11 0 2-.89 2-2V5c0-1.11-.89-2-2-2zm0 5h-2V5h2v3zM4 19h16v2H4z',
    brush: 'M7 14c-1.66 0-3 1.34-3 3 0 1.31-1.16 2-2 2 .92 1.22 2.49 2 4 2 2.21 0 4-1.79 4-4 0-1.66-1.34-3-3-3zm13.71-9.37l-1.34-1.34a.996.996 0 0 0-1.41 0L9 12.25 11.75 15l8.96-8.96a.996.996 0 0 0 0-1.41z',
    note: 'M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z',
    keyboard: 'M20 5H4c-1.1 0-1.99.9-1.99 2L2 17c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm-9 3h2v2h-2V8zm0 3h2v2h-2v-2zM8 8h2v2H8V8zm0 3h2v2H8v-2zm-1 2H5v-2h2v2zm0-3H5V8h2v2zm9 7H8v-2h8v2zm0-4h-2v-2h2v2zm0-3h-2V8h2v2zm3 3h-2v-2h2v2zm0-3h-2V8h2v2z',
  };
  function svg(name, size = 24) {
    const s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', size);
    s.setAttribute('height', size);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    path.setAttribute('fill', 'currentColor');
    s.appendChild(path);
    return s;
  }
  // 자막(CC) 버튼 모양 + 제작자 로고 느낌(그라데이션 4성 별과 궤도)
  function logoIcon() {
    const mk = (tag, attrs) => { const e = document.createElementNS(SVG_NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
    const s = mk('svg', { viewBox: '0 0 24 24', width: '100%', height: '100%', class: 'ykpron-logo' });
    const defs = mk('defs', {});
    const lg = mk('linearGradient', { id: 'ykpron-logo-grad', x1: '0', y1: '0', x2: '1', y2: '1' });
    lg.append(mk('stop', { offset: '0', 'stop-color': '#9aa3ff' }), mk('stop', { offset: '.55', 'stop-color': '#b9a2f2' }), mk('stop', { offset: '1', 'stop-color': '#f0b3dc' }));
    defs.appendChild(lg);
    s.append(defs,
      mk('rect', { x: '2.5', y: '5', width: '19', height: '14', rx: '2.5', fill: 'none', stroke: '#fff', 'stroke-width': '2' }),
      mk('ellipse', { cx: '12', cy: '12', rx: '6.6', ry: '2.4', transform: 'rotate(-22 12 12)', fill: 'none', stroke: '#e4defa', 'stroke-opacity': '.85', 'stroke-width': '1.1', class: 'ykpron-logo-orbit' }),
      mk('path', { d: 'M12 6.6 Q12.7 11.3 16.6 12 Q12.7 12.7 12 17.4 Q11.3 12.7 7.4 12 Q11.3 11.3 12 6.6Z', fill: 'url(#ykpron-logo-grad)', class: 'ykpron-logo-star' }),
      mk('circle', { cx: '17.6', cy: '9.6', r: '1.1', fill: '#fff' }));
    return s;
  }
  // 설정 버튼: 유튜브 톱니 모양 + 같은 로고 색감(그라데이션 4성 별 · 궤도 · 작은 별)
  function gearIcon() {
    const mk = (tag, attrs) => { const e = document.createElementNS(SVG_NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
    const s = mk('svg', { viewBox: '0 0 24 24', width: '100%', height: '100%', class: 'ykpron-logo ykpron-gearlogo' });
    const defs = mk('defs', {});
    const lg = mk('linearGradient', { id: 'ykpron-gear-grad', x1: '0', y1: '0', x2: '1', y2: '1' });
    lg.append(mk('stop', { offset: '0', 'stop-color': '#9aa3ff' }), mk('stop', { offset: '.55', 'stop-color': '#b9a2f2' }), mk('stop', { offset: '1', 'stop-color': '#f0b3dc' }));
    defs.appendChild(lg);
    // 톱니 8개 (바깥 반지름 9.6, 안쪽 7.7)
    const T = 8, ro = 9.6, ri = 7.7, pts = [];
    for (let k = 0; k < T; k++) {
      const a = (k / T) * Math.PI * 2, w = Math.PI / T;
      for (const [ang, r] of [[a - w * 0.95, ri], [a - w * 0.5, ro], [a + w * 0.5, ro], [a + w * 0.95, ri]]) {
        pts.push((12 + r * Math.cos(ang)).toFixed(2) + ',' + (12 + r * Math.sin(ang)).toFixed(2));
      }
    }
    const teeth = mk('polygon', { points: pts.join(' '), fill: 'none', stroke: '#fff', 'stroke-width': '1.8', 'stroke-linejoin': 'round', class: 'ykpron-gear-teeth' });
    s.append(defs, teeth,
      mk('ellipse', { cx: '12', cy: '12', rx: '5.4', ry: '2', transform: 'rotate(-22 12 12)', fill: 'none', stroke: '#e4defa', 'stroke-opacity': '.85', 'stroke-width': '1', class: 'ykpron-logo-orbit' }),
      mk('path', { d: 'M12 7.6 Q12.55 11.45 16.4 12 Q12.55 12.55 12 16.4 Q11.45 12.55 7.6 12 Q11.45 11.45 12 7.6Z', fill: 'url(#ykpron-gear-grad)', class: 'ykpron-logo-star' }),
      mk('circle', { cx: '16.3', cy: '10.2', r: '.9', fill: '#fff' }));
    return s;
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function lockText(s) {
    if (!s) return '구독 상태를 확인하는 중…';
    if (s.ok) return '잠금 해제됨 · MR 모드와 노래방 모드를 쓸 수 있어요.';
    if (!s.loggedIn) return '유튜브에 로그인해야 쓸 수 있어요. 로그인 후 "다시 확인"을 눌러 주세요.';
    const n = s.missing.length + s.unknown.length;
    return `스텔라이브 멤버·공식·강지 채널을 모두 구독하면 열려요. 아직 ${n}개 남았어요.`;
  }

  function buildPanel(p) {
    const root = el('div', 'ykpron-panel ykpron-menu');
    const pages = {};
    let current = 'main';
    // 메뉴 안에서 바로 펼쳐지는(팝업) 항목: 다른 화면으로 넘어가지 않고 그 줄 아래에 설정이 열린다
    const INLINE = new Set(['key', 'lstyle']);
    const inlineOpen = new Set();
    const shown = (name) => (INLINE.has(name) ? inlineOpen.has(name) && current === 'main' : current === name);

    // 첫 화면
    const main = el('div', 'ykpron-mpage');
    const rows = [];
    const item = (icon, label, opts = {}) => {
      const it = el('div', 'ykpron-mi');
      it.tabIndex = 0;
      const ic = el('div', 'ykpron-mi-icon');
      if (icon) ic.appendChild(svg(icon));
      const lb = el('div', 'ykpron-mi-label', label);
      const ct = el('div', 'ykpron-mi-content');
      it.append(ic, lb, ct);
      if (opts.toggle) {
        it.setAttribute('role', 'menuitemcheckbox');
        const sw = el('div', 'ykpron-switch');
        const lk = el('div', 'ykpron-mi-lockicon');
        lk.appendChild(svg('lock', 16));
        ct.append(sw, lk);
        it.addEventListener('click', () => opts.toggle(it));
        it._sync = () => {
          it.setAttribute('aria-checked', String(!!opts.isOn()));
          it.classList.toggle('locked', !!(opts.locked && opts.locked()));
        };
        rows.push(it);
      } else if (opts.page) {
        it.setAttribute('aria-haspopup', 'true');
        const val = el('span', 'ykpron-mi-value');
        const chev = el('span', 'ykpron-mi-chev', '›');
        ct.append(val, chev);
        it._val = val;
        it.addEventListener('click', () => (INLINE.has(opts.page) ? root._openInline(opts.page) : go(opts.page)));
      }
      return it;
    };
    const setting = (key) => (it) => {
      saveSetting(key, !settings[key]);
      if (key === 'subsOn') showToast(p, settings.subsOn ? '노래 발음·가사 자막 켜짐' : '노래 발음·가사 자막 꺼짐');
      it._sync();
    };
    const isLocked = () => { const s = Pass.cached(); return !!(s && !s.ok); };
    const kara = (fn, isOn) => async (it) => {
      if (isLocked()) { go('lock'); return; }
      const box = { checked: !isOn() };
      it.setAttribute('aria-checked', String(box.checked));
      await fn(p, box.checked, box);
      it._sync();
    };
    const lsItem = item('brush', '가사 글꼴 · 색칠', { page: 'lstyle' });
    main.append(
      item('subs', '노래 발음·가사 자막', { toggle: setting('subsOn'), isOn: () => settings.subsOn }),
      item('orig', '원문 가사도 함께', { toggle: setting('showOrig'), isOn: () => settings.showOrig }),
      item('trans', '한국어 번역도 함께', { toggle: setting('showTrans'), isOn: () => settings.showTrans }),
      lsItem,
      el('div', 'ykpron-mi-sep'),
      item('mr', 'MR 모드', { toggle: kara(toggleMR, () => Sing.isMR()), isOn: () => Sing.isMR(), locked: isLocked }),
      item('mic', '노래방 모드', { toggle: kara(toggleScore, () => Sing.isScoring()), isOn: () => Sing.isScoring(), locked: isLocked }),
    );
    const MR_LEVELS = [['soft', '약하게', '악기 소리를 최대한 살려요'], ['normal', '보통', '보컬과 악기의 균형 (기본)'], ['strong', '강하게', '보컬을 더 많이 지워요 · 악기도 조금 작아져요']];
    const mrLevelLabel = () => (MR_LEVELS.find((x) => x[0] === settings.mrLevel) || MR_LEVELS[1])[1];
    const mrLevelItem = item('mr', 'MR 강도 (주파수)', { page: 'mrlevel' });
    const mrMethodItem = item('mr', 'MR 방식', { page: 'mrmethod' });
    const micItem = item('mic', '마이크 선택', { page: 'micsel' });
    const pauseItem = item('hourglass', '곡 끝 점수 확인', { page: 'pause' });
    const keyItem = item('note', '키 · 속도 · 구간 반복', { page: 'key' });
    main.append(keyItem, mrMethodItem, mrLevelItem, micItem, pauseItem);
    const syncItem = item('sync', '가사 싱크', { page: 'sync' });
    const searchItem = item('search', '가사 찾기', { page: 'search' });
    const lockItem = item('lock', '노래방 잠금', { page: 'lock' });
    const keysItem = item('keyboard', '단축키', { page: 'keys' });
    // 개발자 후원 링크 (새 탭)
    const coffee = el('a', 'ykpron-mi ykpron-mi-link');
    coffee.href = 'https://chzzk.naver.com/live/61fd47147848ac0035788e31fe000090/chat?studio=true';
    coffee.target = '_blank';
    coffee.rel = 'noopener';
    { const ic = el('div', 'ykpron-mi-icon'); ic.appendChild(svg('cafe')); coffee.append(ic, el('div', 'ykpron-mi-label', '개발자 커피랑 토큰 사주기'), el('div', 'ykpron-mi-content', '☕ ↗')); }
    const onoffItem = item('subs', '자막 옆 켜기/끄기 버튼', { toggle: (it) => { saveSetting('showOnoff', settings.showOnoff === false); showToast(p, settings.showOnoff ? '켜기/끄기 버튼을 보여요' : '켜기/끄기 버튼을 숨겼어요 · 이 설정 버튼은 그대로 남아요', 2600); it._sync(); }, isOn: () => settings.showOnoff !== false });
    main.append(el('div', 'ykpron-mi-sep'), syncItem, searchItem, lockItem, el('div', 'ykpron-mi-sep'), onoffItem, keysItem, coffee);
    pages.main = main;

    // 하위 화면 공통: 머리글(뒤로)
    const subPage = (name, title) => {
      const pg = el('div', 'ykpron-mpage ykpron-sub');
      const head = el('div', 'ykpron-mhead');
      head.tabIndex = 0;
      head.appendChild(svg('back'));
      head.appendChild(el('span', '', title));
      head.addEventListener('click', () => go('main'));
      const body = el('div', 'ykpron-mbody');
      pg.append(head, body);
      pages[name] = pg;
      return body;
    };

    // 싱크
    const syncBody = subPage('sync', '가사 싱크');
    const syncLabel = el('div', 'ykpron-mtext');
    const syncBtns = el('div', 'ykpron-mbtns');
    const mkBtn = (text, d, tip) => {
      const b = el('button', 'ykpron-mbtn', text);
      b.type = 'button';
      b.title = tip;
      b.addEventListener('click', () => adjustOffset(p, d));
      return b;
    };
    syncBtns.append(mkBtn('−0.5초', -0.5, '가사를 빠르게'), mkBtn('+0.5초', 0.5, '가사를 늦게'), mkBtn('초기화', 0, '수동 조정 초기화'));
    const syncHint = el('div', 'ykpron-mhint');
    syncBody.append(syncLabel, syncBtns, syncHint);

    // 가사 찾기
    const searchBody = subPage('search', '가사 찾기');
    const status = el('div', 'ykpron-mtext ykpron-panel-status');
    const form = el('form', 'ykpron-panel-form');
    const input = el('input');
    input.type = 'text';
    input.placeholder = '노래 제목 (원어 제목이 잘 찾아집니다)';
    const goBtn = el('button', 'ykpron-mbtn', '검색');
    goBtn.type = 'submit';
    form.append(input, goBtn);
    const list = el('div', 'ykpron-panel-list');
    const clear = el('button', 'ykpron-mbtn ykpron-mbtn-wide', '이 영상 가사 끄기');
    clear.type = 'button';
    searchBody.append(status, form, list, clear);

    // 단축키 지정
    const keysBody = subPage('keys', '단축키');
    keysBody.classList.add('ykpron-mlist');
    const keysHint = el('div', 'ykpron-mhint ykpron-mhint-top', '바꿀 동작을 누른 뒤 원하는 키 조합을 누르세요. Esc 취소 · Delete 지우기');
    keysBody.appendChild(keysHint);
    const keyRows = [];
    for (const [id, label] of SHORTCUTS) {
      const r = el('div', 'ykpron-mopt ykpron-keyrow');
      r.tabIndex = 0;
      const name = el('span', 'ykpron-mopt-label', label);
      const val = el('kbd', 'ykpron-kbd');
      r.append(name, val);
      r._id = id; r._val = val;
      r.addEventListener('click', () => {
        if (capturing) capturing.cancel();
        for (const x of keyRows) x.classList.remove('capturing');
        r.classList.add('capturing');
        val.textContent = '키를 누르세요…';
        keysHint.textContent = '원하는 키 조합을 누르세요. Esc 취소 · Delete 지우기';
        capturing = {
          cancel: () => { r.classList.remove('capturing'); root._refresh(); },
          warn: (msg) => { keysHint.textContent = '⚠ ' + msg; },
          set: (c) => {
            const next = { ...(settings.shortcuts || {}) };
            // 같은 조합을 쓰던 다른 동작은 비운다
            let moved = '';
            if (c) for (const [oid, olabel] of SHORTCUTS) if (oid !== id && keyOf(oid) === c) { next[oid] = ''; moved = olabel; }
            next[id] = c;
            saveSetting('shortcuts', next);
            r.classList.remove('capturing');
            keysHint.textContent = c ? `${label}: ${comboLabel(c)}${moved ? ` (‘${moved}’에서 옮김)` : ''}` : `${label}: 단축키 없음`;
            root._refresh();
          },
        };
      });
      keyRows.push(r);
      keysBody.appendChild(r);
    }
    const keysReset = el('button', 'ykpron-mbtn ykpron-mbtn-wide ykpron-mbtn-in', '기본값으로 되돌리기');
    keysReset.type = 'button';
    keysReset.addEventListener('click', () => { if (capturing) capturing.cancel(); capturing = null; saveSetting('shortcuts', {}); keysHint.textContent = '기본 단축키로 되돌렸어요.'; root._refresh(); });
    keysBody.appendChild(keysReset);

    // 곡 끝 점수 확인 시간 (유튜브 '재생 속도'처럼 고르는 목록)
    // 키 · 속도 · 구간 반복 (연습 도구)
    const keyBody = subPage('key', '키 · 속도 · 구간 반복');
    pages.key.classList.add('ykpron-kpage');
    const vid0 = () => p.querySelector('video');
    const keyCard = (o) => {
      const card = el('div', 'ykpron-kcard');
      const head = el('div', 'ykpron-khead');
      const val = el('span', 'ykpron-kval');
      const rs = el('button', 'ykpron-kreset', '↺');
      rs.type = 'button'; rs.title = '처음 값으로';
      rs.addEventListener('click', () => o.set(o.reset, true));
      head.append(el('span', 'ykpron-ktitle', o.title), val, rs);
      const row = el('div', 'ykpron-krow');
      const minus = el('button', 'ykpron-kbtn', '−'); minus.type = 'button'; minus.title = o.minusTip || '';
      const plus = el('button', 'ykpron-kbtn', '+'); plus.type = 'button'; plus.title = o.plusTip || '';
      const sl = document.createElement('input');
      sl.type = 'range'; sl.className = 'ykpron-kslider'; sl.min = o.min; sl.max = o.max; sl.step = o.step;
      sl.addEventListener('input', () => o.set(+sl.value, false));
      sl.addEventListener('change', () => o.set(+sl.value, true));
      const bs = o.btnStep || o.step;
      minus.addEventListener('click', () => o.set(Math.round((o.get() - bs) / bs) * bs, true));
      plus.addEventListener('click', () => o.set(Math.round((o.get() + bs) / bs) * bs, true));
      row.append(minus, sl, plus);
      card.append(head);
      if (o.extra) { const sub = el('div', 'ykpron-ksub'); sub.appendChild(o.extra); card.appendChild(sub); }
      card.appendChild(row);
      card._sync = () => {
        const v = o.get();
        val.textContent = o.fmt(v);
        if (document.activeElement !== sl) sl.value = v;
        sl.style.setProperty('--ykp-fill', Math.max(0, Math.min(100, (v - o.min) / (o.max - o.min) * 100)) + '%');
        rs.disabled = v === o.reset;
      };
      return card;
    };

    // 살펴보기 배너
    const tour = el('div', 'ykpron-ktour');
    {
      const h = el('div', 'ykpron-ktour-head');
      const x = el('button', 'ykpron-ktour-x', '✕'); x.type = 'button'; x.title = '닫기';
      x.addEventListener('click', () => { saveSetting('keyTourDone', true); root._refresh(); });
      h.append(el('span', '', '키 · 속도 · 구간 반복 살펴보기'), x);
      const bt = el('div', 'ykpron-ktour-btns');
      const g1 = el('button', 'ykpron-ktour-link', '사용 가이드'); g1.type = 'button';
      g1.addEventListener('click', () => go('keyhelp'));
      const g2 = el('button', 'ykpron-ktour-go', '둘러보기 시작'); g2.type = 'button';
      g2.addEventListener('click', () => startTour());
      bt.append(g1, g2);
      tour.append(h, bt);
    }

    const semiCard = keyCard({ title: '키 (반음)', min: -24, max: 24, step: 1, reset: 0, get: () => keySemi, set: (v, save) => setKeySemi(p, v, save), fmt: keyText, minusTip: '키 내리기', plusTip: '키 올리기' });
    const hzCard = keyCard({ title: '기준음 A4', min: 400, max: 480, step: 1, reset: 440, get: () => settings.keyHz || 440, set: (v, save) => setKeyHz(p, v, save), fmt: (v) => `${v} Hz` });
    // 템포 표시: 숫자를 누르면 원하는 BPM으로 속도를 맞추고, ½·×2로 감지 결과를 고친다
    const tempoBox = el('span', 'ykpron-ktempo');
    const tempoVal = el('button', 'ykpron-ktempo-val'); tempoVal.type = 'button'; tempoVal.title = '누르면 원하는 템포(BPM)로 속도를 맞춰요';
    const tempoHalf = el('button', 'ykpron-ktempo-fix', '½'); tempoHalf.type = 'button'; tempoHalf.title = '감지한 템포가 두 배로 잡혔으면';
    const tempoDbl = el('button', 'ykpron-ktempo-fix', '×2'); tempoDbl.type = 'button'; tempoDbl.title = '감지한 템포가 절반으로 잡혔으면';
    const tempoIn = document.createElement('input');
    tempoIn.type = 'number'; tempoIn.className = 'ykpron-ktempo-in'; tempoIn.min = '20'; tempoIn.max = '400'; tempoIn.style.display = 'none';
    tempoVal.addEventListener('click', () => {
      const b = baseBpm();
      if (!b) { showToast(p, '템포를 아직 찾는 중이에요. 영상을 조금 재생해 주세요.', 2200); return; }
      tempoIn.value = Math.round(b * curRate());
      tempoVal.style.display = 'none'; tempoIn.style.display = '';
      tempoIn.focus(); tempoIn.select();
    });
    const tempoDone = (ok) => {
      if (tempoIn.style.display === 'none') return;
      tempoIn.style.display = 'none'; tempoVal.style.display = '';
      const b = baseBpm(), t = +tempoIn.value;
      if (ok && b && t > 0) setSpeed(p, t / b, true);
    };
    tempoIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') tempoDone(true); if (e.key === 'Escape') tempoDone(false); });
    tempoIn.addEventListener('blur', () => tempoDone(true));
    tempoHalf.addEventListener('click', () => fixBpm(0.5));
    tempoDbl.addEventListener('click', () => fixBpm(2));
    tempoBox.append(el('span', 'ykpron-ktempo-label', '템포'), tempoVal, tempoIn, tempoHalf, tempoDbl);
    const speedCard = keyCard({ title: '속도', min: 25, max: 300, step: 1, btnStep: 5, reset: 100, get: () => Math.round(curRate() * 100), set: (v, save) => setSpeed(p, v / 100, save), fmt: (v) => `${v}%`, extra: tempoBox, minusTip: '5% 느리게', plusTip: '5% 빠르게' });

    // 구간 반복 (마커 · A–B)
    const loopCard = el('div', 'ykpron-kcard ykpron-kloop');
    const loopHead = el('div', 'ykpron-khead');
    const iconBtn = (txt, tip, fn, cls) => { const b = el('button', 'ykpron-kicon' + (cls ? ' ' + cls : ''), txt); b.type = 'button'; b.title = tip; b.setAttribute('aria-label', tip); b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); }); return b; };
    const segBtn = iconBtn('|↔|', '지금 위치의 마커 구간 고르기', () => selectSegmentAt(p));
    const addBtn = iconBtn('+', '지금 위치에 마커 추가', () => addMark(p));
    const loopBtn = iconBtn('⇄', '구간 반복 켜기/끄기', () => toggleLoop(p), 'ykpron-kloopbtn');
    const moreBtn = iconBtn('⋮', '더 보기', () => { loopMenu.style.display = loopMenu.style.display === 'block' ? 'none' : 'block'; });
    loopHead.append(el('span', 'ykpron-ktitle', '구간 반복'), segBtn, addBtn, loopBtn, moreBtn);
    const loopMenu = el('div', 'ykpron-kmenu');
    const menuItem = (txt, fn) => { const m = el('div', 'ykpron-kmenu-item', txt); m.tabIndex = 0; m.addEventListener('click', (e) => { e.stopPropagation(); loopMenu.style.display = 'none'; fn(); }); return m; };
    loopMenu.append(
      menuItem('가사 줄마다 마커 만들기', () => marksFromLyrics(p)),
      menuItem('A–B 구간을 마커로 저장', () => abToMarks(p)),
      menuItem('마커 모두 지우기', () => clearMarks(p)));
    const abLine = el('div', 'ykpron-kab');
    const markList = el('div', 'ykpron-kmarks');
    loopCard.append(loopHead, loopMenu, abLine, markList);
    let markSig = '';
    const renderMarks = () => {
      const sig = JSON.stringify([marks, selMark]);
      if (sig === markSig) return;
      markSig = sig;
      markList.textContent = '';
      if (!marks.length) { markList.appendChild(el('div', 'ykpron-kmarks-empty', '+를 누르면 지금 위치에 마커가 생겨요. 마커를 고르고 ⇄를 켜면 그 마커부터 다음 마커까지 반복해요.')); return; }
      marks.forEach((m, i) => {
        const row = el('div', 'ykpron-kmark' + (i === selMark ? ' selected' : ''));
        const no = el('span', 'ykpron-kmark-no', String(i + 1));
        const tm = el('span', 'ykpron-kmark-time', fmtTime(m.t, true));
        const nm = el('span', 'ykpron-kmark-name', m.name);
        nm.title = '눌러서 이름 바꾸기';
        const del = el('button', 'ykpron-kmark-del', '✕'); del.type = 'button'; del.title = '마커 지우기';
        row.append(no, tm, nm, del);
        row.addEventListener('click', () => { selMark = i; const v = vid0(); if (v) v.currentTime = m.t; root._refresh(); });
        del.addEventListener('click', (e) => { e.stopPropagation(); delMark(p, i); });
        nm.addEventListener('click', (e) => {
          e.stopPropagation();
          const inp = document.createElement('input');
          inp.className = 'ykpron-kmark-input'; inp.value = m.name; inp.maxLength = 40;
          nm.replaceWith(inp); inp.focus(); inp.select();
          let done = false;
          const fin = (ok) => { if (done) return; done = true; if (ok) renameMark(i, inp.value); markSig = ''; root._refresh(); };
          inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') fin(true); if (ev.key === 'Escape') fin(false); });
          inp.addEventListener('blur', () => fin(true));
          inp.addEventListener('click', (ev) => ev.stopPropagation());
        });
        markList.appendChild(row);
      });
    };

    const keepRow = el('div', 'ykpron-mi ykpron-kkeep');
    keepRow.tabIndex = 0;
    keepRow.setAttribute('role', 'menuitemcheckbox');
    { const ct = el('div', 'ykpron-mi-content'); ct.appendChild(el('div', 'ykpron-switch')); keepRow.append(el('div', 'ykpron-mi-label', '다음 곡에도 같은 키 유지'), ct); }
    keepRow.addEventListener('click', () => {
      const on = !settings.keyKeep;
      saveSetting('keyKeep', on);
      if (on) saveSetting('keySemi', keySemi);
      showToast(p, on ? `다음 곡에도 키 ${keyText(keySemi)}를 유지해요` : '곡마다 키를 따로 기억해요 (새 곡은 원키)', 2600);
      root._refresh();
    });

    // 아래 재생 막대: 진행 표시 + ? |◀ ◀◀ ▶/❚❚ ▶▶ A–B + 시간
    const trans = el('div', 'ykpron-ktrans');
    const bar = el('div', 'ykpron-kbar');
    const barAB = el('div', 'ykpron-kbar-ab'), barFill = el('div', 'ykpron-kbar-fill'), barTicks = el('div', 'ykpron-kbar-ticks');
    bar.append(barAB, barFill, barTicks);
    bar.addEventListener('click', (e) => { const v = vid0(); if (!v || !isFinite(v.duration)) return; const r = bar.getBoundingClientRect(); v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * v.duration; root._refresh(); });
    const tb = el('div', 'ykpron-ktbtns');
    const tBtn = (txt, tip, fn, cls) => { const b = el('button', 'ykpron-ktb' + (cls ? ' ' + cls : ''), txt); b.type = 'button'; b.title = tip; b.setAttribute('aria-label', tip); b.addEventListener('click', (e) => { e.stopPropagation(); fn(); root._refresh(); }); return b; };
    const helpB = tBtn('?', '사용 가이드', () => go('keyhelp'), 'ykpron-ktb-help');
    const prevB = tBtn('⏮', '처음 / 이전 마커로', () => jumpPrev(p));
    const rwB = tBtn('⏪', '5초 뒤로', () => { const v = vid0(); if (v) v.currentTime = Math.max(0, v.currentTime - 5); });
    const playB = tBtn('▶', '재생 / 일시정지', () => { const v = vid0(); if (!v) return; if (v.paused) v.play().catch(() => {}); else v.pause(); }, 'ykpron-ktb-play');
    const ffB = tBtn('⏩', '5초 앞으로', () => { const v = vid0(); if (v && isFinite(v.duration)) v.currentTime = Math.min(v.duration - 0.1, v.currentTime + 5); });
    const abB = tBtn('A–B', 'A–B 반복: 누를 때마다 시작(A) → 끝(B) → 해제', () => pressAB(p), 'ykpron-ktb-ab');
    tb.append(helpB, prevB, rwB, playB, ffB, abB);
    const timeEl = el('div', 'ykpron-ktime');
    trans.append(bar, tb, timeEl);

    keyBody.append(tour, semiCard, hzCard, speedCard, loopCard, keepRow,
      el('div', 'ykpron-mhint', '키와 속도는 서로 영향을 주지 않아요. 키를 바꾸면 소리가 약 0.05초 늦게 나와요. 노래방 점수도 바뀐 키에 맞춰 매겨요.'));
    pages.key.appendChild(trans);
    document.addEventListener('mousedown', (e) => { if (!loopMenu.contains(e.target) && e.target !== moreBtn) loopMenu.style.display = 'none'; }, true);

    // 둘러보기: 카드마다 설명 말풍선
    const TOUR = [
      [semiCard, '키를 반음 단위로 올리거나 내려요. 위아래 두 옥타브(±24반음)까지 바꿀 수 있고, 속도는 그대로예요. 단축키 ⌥↑ ⌥↓ ⌥0'],
      [hzCard, '반주와 내 악기 음이 미묘하게 어긋날 때 기준음(라=440Hz)을 맞춰요.'],
      [speedCard, '음정은 그대로 두고 빠르기만 바꿔요. 템포 숫자를 누르면 원하는 BPM으로 맞춰요. 감지가 두 배·절반으로 잡히면 ½ ×2로 고치세요.'],
      [loopCard, '+로 지금 위치에 마커를 찍고, 마커를 고른 뒤 ⇄를 켜면 그 구간만 반복해요. ⋮ → "가사 줄마다 마커 만들기"로 한 줄씩 연습할 수 있어요.'],
      [trans, 'A–B를 한 번 누르면 시작, 한 번 더 누르면 끝이 정해지고 그 사이를 반복해요. ⏪ ⏩는 5초씩, ⏮는 이전 마커로 가요.'],
    ];
    let tourAt = -1;
    const bubble = el('div', 'ykpron-kbubble');
    const bText = el('div', 'ykpron-kbubble-text');
    const bNav = el('div', 'ykpron-kbubble-nav');
    const bCount = el('span', 'ykpron-kbubble-count');
    const bPrev = el('button', 'ykpron-kbubble-btn', '이전'); bPrev.type = 'button';
    const bNext = el('button', 'ykpron-kbubble-btn primary', '다음'); bNext.type = 'button';
    bNav.append(bCount, bPrev, bNext);
    bubble.append(bText, bNav);
    const showTour = () => {
      for (const [t] of TOUR) t.classList.remove('ykpron-ktour-on');
      if (tourAt < 0 || tourAt >= TOUR.length) { bubble.remove(); tourAt = -1; return; }
      const [t, txt] = TOUR[tourAt];
      t.classList.add('ykpron-ktour-on');
      bText.textContent = txt;
      bCount.textContent = `${tourAt + 1} / ${TOUR.length}`;
      bPrev.disabled = tourAt === 0;
      bNext.textContent = tourAt === TOUR.length - 1 ? '끝' : '다음';
      if (t === trans) trans.parentNode.insertBefore(bubble, trans); else t.after(bubble);
      try { t.scrollIntoView({ block: 'nearest' }); bubble.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 무시 */ }
    };
    function startTour() { openInline('key', true); tourAt = 0; showTour(); }
    bPrev.addEventListener('click', () => { tourAt = Math.max(0, tourAt - 1); showTour(); });
    bNext.addEventListener('click', () => { tourAt++; if (tourAt >= TOUR.length) saveSetting('keyTourDone', true); showTour(); root._refresh(); });

    // 사용 가이드
    const helpBody = subPage('keyhelp', '사용 가이드');
    helpBody.classList.add('ykpron-khelp');
    for (const [h, t] of [
      ['키 (반음)', '− / +나 슬라이더로 반음씩 올리고 내려요(±24). 곡마다 쓰던 키를 기억하고, "다음 곡에도 같은 키 유지"를 켜면 모든 곡에 같은 키를 써요. ↺는 원키로.'],
      ['기준음 A4', '보통 440Hz예요. 반주나 악기가 442Hz처럼 조금 다르게 맞춰져 있으면 여기서 맞춰요.'],
      ['속도 · 템포', '25%~300%까지 음정 변화 없이 빠르기만 바꿔요. 템포는 곡의 박자를 자동으로 찾아 지금 속도에 맞춰 보여 줘요. 숫자를 누르고 원하는 BPM을 입력하면 그 빠르기로 맞춰요.'],
      ['구간 반복', '+로 지금 위치에 마커를 추가해요. 마커를 누르면 그 위치로 가고, ⇄를 켜면 그 마커부터 다음 마커까지 반복해요. |↔|는 지금 재생 중인 마커 구간을 바로 골라요. 이름을 누르면 바꿀 수 있어요. 마커는 영상마다 저장돼요.'],
      ['A–B 반복', '아래 A–B를 한 번 누르면 시작(A), 한 번 더 누르면 끝(B)이 정해지고 바로 반복해요. 세 번째로 누르면 해제돼요. ⋮ → "A–B 구간을 마커로 저장"으로 남겨 둘 수 있어요.'],
      ['가사 줄 마커', '싱크된 가사가 있으면 ⋮ → "가사 줄마다 마커 만들기"로 줄마다 마커가 생겨요. 어려운 줄만 골라 반복 연습하기 좋아요.'],
      ['단축키', '키 ⌥↑ ⌥↓ ⌥0, 속도 ⌥[ ⌥], A–B ⌥B, 구간 반복 ⌥L 등은 설정 → 단축키에서 바꿀 수 있어요.'],
    ]) { helpBody.append(el('div', 'ykpron-khelp-h', h), el('div', 'ykpron-khelp-t', t)); }

    const keyRefresh = () => {
      tour.style.display = settings.keyTourDone ? 'none' : '';
      semiCard._sync(); hzCard._sync(); speedCard._sync();
      const b = baseBpm();
      tempoVal.textContent = b ? `${Math.round(b * curRate())} bpm` : (bpmState.busy ? '찾는 중…' : '– bpm');
      tempoHalf.style.display = tempoDbl.style.display = b ? '' : 'none';
      keepRow.setAttribute('aria-checked', String(!!settings.keyKeep));
      renderMarks();
      loopBtn.classList.toggle('on', loopOn);
      loopBtn.setAttribute('aria-pressed', String(loopOn));
      abLine.textContent = ab.a != null ? `A ${fmtTime(ab.a, true)}${ab.b != null ? `  –  B ${fmtTime(ab.b, true)}` : '  –  B를 정하려면 A–B를 한 번 더'}` : '';
      abLine.style.display = ab.a != null ? '' : 'none';
      abB.classList.toggle('a', ab.a != null && ab.b == null);
      abB.classList.toggle('on', ab.a != null && ab.b != null);
      abB.textContent = ab.a != null && ab.b == null ? 'A–?' : 'A–B';
      const v = vid0();
      const d = v && isFinite(v.duration) ? v.duration : 0, t = v ? v.currentTime : 0;
      playB.textContent = v && !v.paused ? '❚❚' : '▶';
      timeEl.textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
      barFill.style.width = d ? (t / d * 100) + '%' : '0';
      const r = d ? loopRange(d) : null;
      barAB.style.display = r ? '' : 'none';
      if (r) { barAB.style.left = (r[0] / d * 100) + '%'; barAB.style.width = Math.max(0.5, (r[1] - r[0]) / d * 100) + '%'; barAB.classList.toggle('on', loopOn); }
      const tickSig = d + ':' + marks.map((m) => m.t).join(',');
      if (barTicks._sig !== tickSig) {
        barTicks._sig = tickSig; barTicks.textContent = '';
        if (d) for (const m of marks) { const tk = el('i'); tk.style.left = (m.t / d * 100) + '%'; barTicks.appendChild(tk); }
      }
      keyItem._val.textContent = [keyText(keySemi), (settings.keyHz || 440) !== 440 ? `${settings.keyHz}Hz` : '', curRate() !== 1 ? `${Math.round(curRate() * 100)}%` : '', loopOn ? '반복' : ''].filter(Boolean).join(' · ');
      if (shown('key')) ensureBpm(p);
    };
    root._keyRefresh = keyRefresh;
    root._page = () => (shown('key') ? 'key' : current);

    // 가사 글꼴 · 박자 따라 색칠
    const lsBody = subPage('lstyle', '가사 글꼴 · 색칠');
    const pv = el('div', 'ykpron-lpreview');
    const pvOv = el('div', 'ykpron-overlay');
    const pvLine = el('div', 'ykpron-pron ykpron-kline');
    const pvOrig = el('div', 'ykpron-orig', 'hoshi ga hajimaru basho');
    const PV_TEXT = '별이 시작되는 곳에서';
    const pvSpans = Array.from(PV_TEXT).map((ch) => { const sp = el('span', 'ykpron-kc', ch); pvLine.appendChild(sp); return sp; });
    pvOv.append(pvLine, pvOrig);
    pv.appendChild(pvOv);
    let pvT0 = performance.now();
    const pvAnim = () => {
      if (!root.isConnected || root.style.display !== 'block' || !shown('lstyle')) { pvAnim.raf = 0; return; }
      const n = pvSpans.filter((s) => s.textContent.trim()).length;
      const pos = (((performance.now() - pvT0) / 1000) % 4.5) / 3.2 * n;
      let i = 0;
      for (const sp of pvSpans) {
        if (!sp.textContent.trim()) { sp.style.setProperty('--f', pos >= i ? '100%' : '0%'); continue; }
        let f = Math.max(0, Math.min(1, pos - i)); f = f * f * (3 - 2 * f);
        sp.style.setProperty('--f', (settings.karaOn && !isLocked() ? Math.round(f * 100) : 100) + '%');
        i++;
      }
      pvAnim.raf = requestAnimationFrame(pvAnim);
    };
    const pvSync = () => {
      const kara = !!settings.karaOn && !isLocked(), kc = karaColor();
      pvOv.className = 'ykpron-overlay' + (kara || settings.lyricOutline ? ' ykpron-styled' : '') + (kara ? ' ykpron-kara' : '') + (kara && isDark(kc) ? ' ykpron-kdark' : '');
      pvOv.style.fontFamily = fontStack(settings.lyricFont) || '';
      pvOv.style.setProperty('--ykp-kf', kara ? kc : (settings.color || '#ffe066'));
      pvOv.style.setProperty('--ykpron-color', settings.color || '#ffe066');
      pvOv.style.setProperty('--ykp-ol', '2px');
      if (!pvAnim.raf && shown('lstyle')) { pvT0 = performance.now(); pvAnim.raf = requestAnimationFrame(pvAnim); }
    };
    // 박자 색칠 켜기 (스텔 구독자 전용)
    const karaOnGated = async (on) => {
      if (on) {
        if (isLocked()) { go('lock'); return false; }
        if (!(await unlocked(false))) { showToast(p, '🔒 스텔라이브 채널을 모두 구독하면 열리는 기능이에요.', 3000); go('lock'); return false; }
      }
      saveSetting('karaOn', on);
      return true;
    };
    const karaRow = item('brush', '박자 따라 색칠 (테스트)', { toggle: async () => { if (await karaOnGated(!settings.karaOn)) showToast(p, settings.karaOn ? '🎤 박자 따라 색칠 (테스트 기능) 켜짐' : '박자 색칠 꺼짐', 2000); root._refresh(); }, isOn: () => !!settings.karaOn && !isLocked(), locked: isLocked });
    const outlineRow = item('subs', '배경 상자 없이 테두리 글씨', { toggle: () => { saveSetting('lyricOutline', !settings.lyricOutline); root._refresh(); }, isOn: () => !!(settings.lyricOutline || settings.karaOn) });
    lsBody.append(pv, karaRow, outlineRow, el('div', 'ykpron-lsec', '칠하는 색 · 멤버 색 (색칠은 구독자 전용)'));
    const sw = el('div', 'ykpron-lswatches');
    const swBtns = [];
    for (const [id, name, hex, guess] of STEL_COLORS) {
      const b = el('button', 'ykpron-lsw'); b.type = 'button'; b.title = `${name} ${hex}${guess ? ' (4기생 · 이름·디자인 기준 추정 색)' : ''}`;
      const dot = el('i'); dot.style.background = hex;
      b.append(dot, el('span', '', name));
      b.addEventListener('click', async () => { if (isLocked()) { go('lock'); return; } saveSetting('karaMember', id); if (!settings.karaOn && !(await karaOnGated(true))) return; showToast(p, `🎨 ${name} 색으로 칠해요`, 1600); root._refresh(); });
      b._id = id; swBtns.push(b); sw.appendChild(b);
    }
    { // 자동: 커버한 멤버 색
      const b = el('button', 'ykpron-lsw ykpron-lsw-auto'); b.type = 'button'; b.title = '자동: 커버한 멤버 색으로 (멤버 채널이면 그 멤버, 공식 채널이면 제목에 나온 멤버)';
      const dot = el('i');
      b.append(dot, el('span', '', '자동'));
      b.addEventListener('click', async () => { if (isLocked()) { go('lock'); return; } saveSetting('karaMember', 'auto'); if (!settings.karaOn && !(await karaOnGated(true))) return; const id = coverMember(); const m = id && STEL_COLORS.find((x) => x[0] === id); showToast(p, m ? `🎨 자동: ${m[1]} 색으로 칠해요` : '🎨 자동: 커버한 멤버를 못 찾아 스텔라이브 색으로 칠해요', 2000); root._refresh(); });
      b._id = 'auto'; b._dot = dot; swBtns.unshift(b); sw.insertBefore(b, sw.firstChild);
    }
    lsBody.append(sw, el('div', 'ykpron-lsec', '글꼴'));
    const fl = el('div', 'ykpron-lfonts');
    const fontRows = [];
    for (const [id, label, fams] of LYRIC_FONTS) {
      const r = el('div', 'ykpron-lfont'); r.tabIndex = 0;
      const smp = el('span', 'ykpron-lfont-sample', '가나 Aa');
      if (fams) smp.style.fontFamily = fontStack(id);
      const ck = el('span', 'ykpron-lfont-check'); ck.appendChild(svg('check', 18));
      r.append(smp, el('span', '', label), ck);
      r.addEventListener('click', () => { saveSetting('lyricFont', id); root._refresh(); });
      r._id = id; fontRows.push(r); fl.appendChild(r);
    }
    lsBody.append(fl, el('div', 'ykpron-mhint', '⚗️ 박자 따라 색칠은 테스트 기능이에요. 보컬 소리를 분석해 음절이 시작되는 순간에 맞춰 한 글자씩 칠하고, 쉬는 곳에서는 멈춰요. MR 방식에서 AI 모델을 받아 두면 AI가 반주를 지운 보컬로 박자를 찾아 훨씬 정확해요(그만큼 컴퓨터를 조금 더 써요). 분석이 안 되는 구간은 가사 시각과 글자 수로 어림해요. ‘자동’은 멤버 개인 채널이면 그 멤버, 공식 채널이면 제목에 나온 멤버 색으로 칠해요(못 찾으면 스텔라이브 색). 멤버 색은 공개 프로필의 대표 색이고, 4기생은 아직 공개된 색 코드가 없어 이름·디자인을 보고 고른 색이에요. 글꼴: 주아·도현·검은고딕·개구, Fredoka (모두 OFL).'));
    const lsRefresh = () => {
      karaRow._sync(); outlineRow._sync();
      outlineRow.classList.toggle('ykpron-mi-dim', !!settings.karaOn);
      const isAuto = settings.karaMember === 'auto' || settings.karaMember === 'custom';
      for (const b of swBtns) b.classList.toggle('selected', isAuto ? b._id === 'auto' : settings.karaMember === b._id);
      { const ab = swBtns.find((x) => x._id === 'auto'); const id = coverMember(); const m = id && STEL_COLORS.find((x) => x[0] === id);
        ab._dot.style.background = m ? m[2] : 'conic-gradient(#6D78E2, #D8706F, #97C3E7, #AECEA9, #E3A53B, #BDA4E4, #6D78E2)';
        ab.lastChild.textContent = m ? `자동·${m[1]}` : '자동'; }
      for (const r of fontRows) r.classList.toggle('selected', (settings.lyricFont || 'default') === r._id);
      const f = LYRIC_FONTS.find((x) => x[0] === (settings.lyricFont || 'default'));
      lsItem._val.textContent = [f ? f[1].split(' ·')[0].replace(' (유튜브 자막 글꼴)', '') : '기본', settings.karaOn ? '색칠 ' + ((settings.karaMember === 'auto' || settings.karaMember === 'custom') ? '자동' : (STEL_COLORS.find((x) => x[0] === settings.karaMember) || STEL_COLORS[0])[1]) : ''].filter(Boolean).join(' · ');
      pvSync();
    };

    const pauseBody = subPage('pause', '곡 끝 점수 확인');
    pauseBody.classList.add('ykpron-mlist');
    pauseBody.appendChild(el('div', 'ykpron-mhint ykpron-mhint-top', '노래방 모드에서 곡이 끝나면 다음 곡으로 넘어가기 전에 멈추고 점수를 보여 줘요.'));
    const pauseOpts = [];
    for (const sec of [0, 3, 5, 10, 15, 30, -1]) {
      const o = el('div', 'ykpron-mopt');
      o.tabIndex = 0;
      const ck = el('span', 'ykpron-mopt-check');
      ck.appendChild(svg('check', 20));
      o.append(ck, el('span', '', pauseLabel(sec)));
      o.addEventListener('click', () => { saveSetting('scorePause', sec); root._refresh(); go('main'); });
      o._sec = sec;
      pauseOpts.push(o);
      pauseBody.appendChild(o);
    }

    // MR 강도
    const mrBody = subPage('mrlevel', 'MR 강도');
    mrBody.classList.add('ykpron-mlist');
    mrBody.appendChild(el('div', 'ykpron-mhint ykpron-mhint-top', '가운데에 놓인 보컬을 주파수별로 골라 지워요. 보컬에 울림(리버브)이 많거나 좌우로 퍼진 곡은 완전히 지워지지 않아요.'));
    const mrOpts = [];
    for (const [key, label, desc] of MR_LEVELS) {
      const o = el('div', 'ykpron-mopt ykpron-mopt-2');
      o.tabIndex = 0;
      const ck = el('span', 'ykpron-mopt-check');
      ck.appendChild(svg('check', 20));
      const txt = el('span', 'ykpron-mopt-label');
      txt.append(el('span', '', label), el('small', '', desc));
      o.append(ck, txt);
      o.addEventListener('click', () => {
        saveSetting('mrLevel', key);
        Sing.setMRLevel(key);
        if (Sing.isMR()) showToast(p, `MR 강도: ${label}`, 1800);
        root._refresh(); go('main');
      });
      o._key = key;
      mrOpts.push(o);
      mrBody.appendChild(o);
    }

    // MR 방식: 자동(AI 우선) / AI / 주파수 / MR 파일
    const METHODS = [
      ['auto', '자동', 'AI가 준비되면 AI, 그래픽카드가 못 따라가면 MR 파일, 둘 다 없으면 주파수 처리'],
      ['ai', 'AI 분리', 'AI가 보컬을 분리해 원곡에서 위상 반전으로 빼요 (그래픽카드 권장)'],
      ['dsp', '주파수 처리', '가볍고 바로 동작 · 보컬이 일부 남아요'],
      ['file', 'MR 파일', '가진 MR 파일을 원곡과 샘플 단위로 맞춰 재생해요'],
    ];
    const methodLabel = () => (METHODS.find((x) => x[0] === settings.mrMethod) || METHODS[0])[1];
    const mmBody = subPage('mrmethod', 'MR 방식');
    mmBody.classList.add('ykpron-mlist');
    const mmOpts = [];
    for (const [key, label, desc] of METHODS) {
      const o = el('div', 'ykpron-mopt ykpron-mopt-2');
      o.tabIndex = 0;
      const ck = el('span', 'ykpron-mopt-check');
      ck.appendChild(svg('check', 20));
      const txt = el('span', 'ykpron-mopt-label');
      txt.append(el('span', '', label), el('small', '', desc));
      o.append(ck, txt);
      o.addEventListener('click', () => {
        saveSetting('mrMethod', key);
        if (AiMR) { AiMR.setMode(key); if (Sing.isMR() && (key === 'ai' || key === 'auto') && settings.aiConsent) AiMR.initAI(); }
        root._refresh();
      });
      o._key = key;
      mmOpts.push(o);
      mmBody.appendChild(o);
    }
    // AI 상태·모델 받기·속도 테스트
    const aiBox = el('div', 'ykpron-mbox');
    const aiText = el('div', 'ykpron-mtext');
    const aiBar = el('div', 'ykpron-mprog'); aiBar.appendChild(el('i'));
    const aiBtns = el('div', 'ykpron-mbtns');
    const aiGet = el('button', 'ykpron-mbtn', 'AI 모델 받기 (약 180MB)'); aiGet.type = 'button';
    const aiBench = el('button', 'ykpron-mbtn', 'AI 속도 테스트'); aiBench.type = 'button';
    aiBtns.append(aiGet, aiBench);
    aiBox.append(el('div', 'ykpron-msub', '🤖 AI 분리'), aiText, aiBar, aiBtns);
    aiGet.addEventListener('click', () => { saveSetting('aiConsent', true); if (AiMR) AiMR.initAI(); root._refresh(); });
    aiBench.addEventListener('click', async () => {
      if (!AiMR) return;
      saveSetting('aiConsent', true);
      aiBench.disabled = true; aiBench.textContent = '측정 중…';
      const r = await AiMR.bench().catch(() => null);
      aiBench.disabled = false; aiBench.textContent = 'AI 속도 테스트';
      if (r) showToast(p, `AI 속도: ${speedText(r.speed)} (${r.ep === 'webgpu' ? '그래픽카드' : 'CPU'})${r.speed < 1.1 ? ' · 따라가기 어려워요, MR 파일을 쓰면 정확해요' : ''}`, 5000);
      root._refresh();
    });
    // MR 파일
    const fileBox = el('div', 'ykpron-mbox');
    const fileText = el('div', 'ykpron-mtext');
    const fileBtns = el('div', 'ykpron-mbtns');
    const fileInput = el('input'); fileInput.type = 'file'; fileInput.accept = 'audio/*,.wav,.flac,.mp3,.m4a,.ogg,.opus'; fileInput.style.display = 'none';
    const filePick = el('button', 'ykpron-mbtn', 'MR 파일 불러오기'); filePick.type = 'button';
    const fileClear = el('button', 'ykpron-mbtn', '지우기'); fileClear.type = 'button';
    fileBtns.append(filePick, fileClear);
    fileBox.append(el('div', 'ykpron-msub', '🎼 MR 파일 (위상 반전으로 일치 확인)'), fileText, fileBtns, fileInput);
    filePick.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!f || !AiMR) return;
      const v = p.querySelector('video');
      Sing.prime();
      fileText.textContent = `"${f.name}" 맞추는 중… (원곡과 비교)`;
      const r = await AiMR.loadFile(f, v);
      if (r) showToast(p, r.ok ? `🎼 MR 일치! 싱크 ${r.offset >= 0 ? '+' : ''}${r.offset.toFixed(3)}초 · 반주 상쇄 ${r.matchDb.toFixed(0)}dB` : `MR을 맞췄지만 원곡 반주와 달라 보여요 (상쇄 ${r.matchDb.toFixed(0)}dB)`, 4500);
      root._refresh();
    });
    fileClear.addEventListener('click', () => { if (AiMR) AiMR.clearFile(); root._refresh(); });
    mmBody.append(aiBox, fileBox);

    // 마이크 선택 (연결된 마이크 목록)
    const micBody = subPage('micsel', '마이크 선택');
    micBody.classList.add('ykpron-mlist');
    const micHint = el('div', 'ykpron-mhint ykpron-mhint-top', '노래방 모드에서 내 목소리를 받을 마이크를 골라요. 이어폰을 쓰면 원곡 소리가 마이크로 들어가지 않아 점수가 정확해져요.');
    const micList = el('div', '');
    const micPerm = el('button', 'ykpron-mbtn ykpron-mbtn-wide ykpron-mbtn-in', '마이크 권한 허용하고 이름 보기');
    micPerm.type = 'button';
    micBody.append(micHint, micList, micPerm);
    async function renderMics() {
      micList.textContent = '';
      let info;
      try { info = await Sing.listMics(); } catch (e) { info = { mics: [], needPermission: false }; }
      const opts = [{ id: '', label: '기본 마이크 (시스템 설정)' }, ...info.mics.map((m, i) => ({ id: m.id, label: m.label || `마이크 ${i + 1}` }))];
      const cur = settings.micId && info.mics.some((m) => m.id === settings.micId) ? settings.micId : '';
      for (const m of opts) {
        const o = el('div', 'ykpron-mopt');
        o.tabIndex = 0;
        const ck = el('span', 'ykpron-mopt-check');
        ck.appendChild(svg('check', 20));
        o.append(ck, el('span', 'ykpron-mopt-label', m.id ? shortMic(m.label) : m.label));
        o.title = m.label;
        o.classList.toggle('selected', m.id === cur);
        o.addEventListener('click', async () => { await chooseMic(p, m.id, m.id ? m.label : ''); renderMics(); root._refresh(); });
        micList.appendChild(o);
      }
      if (!info.mics.length) micList.appendChild(el('div', 'ykpron-mhint ykpron-mhint-top', '연결된 마이크를 찾지 못했어요. 마이크를 연결한 뒤 다시 열어 주세요.'));
      micPerm.style.display = info.needPermission ? '' : 'none';
      if (settings.micId && !info.mics.some((m) => m.id === settings.micId) && !info.needPermission) {
        micList.appendChild(el('div', 'ykpron-mhint ykpron-mhint-top', `저장된 마이크(${shortMic(settings.micLabel) || '알 수 없음'})가 연결되어 있지 않아 기본 마이크를 써요.`));
      }
    }
    micPerm.addEventListener('click', async () => {
      micPerm.disabled = true;
      const r = await Sing.askMicPermission();
      micPerm.disabled = false;
      if (!r.ok) showToast(p, r.error, 4000);
      renderMics();
    });
    try { navigator.mediaDevices.addEventListener('devicechange', () => { if (current === 'micsel') renderMics(); root._refresh(); }); } catch (e) { /* 무시 */ }

    // 잠금
    const lockBody = subPage('lock', '노래방 잠금');
    const lockMsg = el('div', 'ykpron-mtext');
    const links = el('div', 'ykpron-panel-links');
    const again = el('button', 'ykpron-mbtn ykpron-mbtn-wide', '구독 다시 확인');
    again.type = 'button';
    lockBody.append(lockMsg, links, again);

    // 펼침 항목: 화면(page)을 그 줄 바로 아래 칸으로 옮겨 둔다
    const drops = {};
    for (const [name, row] of [['key', keyItem], ['lstyle', lsItem]]) {
      const drop = el('div', 'ykpron-mi-drop');
      drop.style.display = 'none';
      row.after(drop);
      drop.appendChild(pages[name]);
      pages[name]._inline = true;
      pages[name].style.display = '';
      drops[name] = drop;
      row.classList.add('ykpron-mi-expandable');
      row.setAttribute('aria-expanded', 'false');
    }
    function openInline(name, on) {
      if (on === undefined) on = !inlineOpen.has(name);
      if (current !== 'main') go('main');
      for (const n of INLINE) {
        const open = n === name ? on : false; // 한 번에 하나만 펼친다
        if (open) inlineOpen.add(n); else inlineOpen.delete(n);
        drops[n].style.display = open ? '' : 'none';
        const row = n === 'key' ? keyItem : lsItem;
        row.classList.toggle('open', open);
        row.setAttribute('aria-expanded', String(open));
      }
      root._refresh();
      place();
      if (on) setTimeout(() => { try { (name === 'key' ? keyItem : lsItem).scrollIntoView({ block: 'nearest' }); } catch (e) { /* 무시 */ } }, 0);
    }
    root._openInline = openInline;
    root.append(...Object.values(pages).filter((pg) => !pg._inline));

    function go(name) {
      if (name !== 'keys' && capturing) { capturing = null; }
      if (INLINE.has(name)) { openInline(name, true); return; }
      current = name;
      for (const [k, pg] of Object.entries(pages)) if (!pg._inline) pg.style.display = k === name ? '' : 'none';
      if (name === 'search' && root._vid !== vs.vid) {
        root._vid = vs.vid;
        input.value = '';
        runSearch(''); // 영상 제목으로 먼저 검색해 후보를 보여 준다
      }
      if (name === 'search') setTimeout(() => { try { input.focus(); } catch (e) { /* 무시 */ } }, 0);
      if (name === 'lock') unlocked(false).catch(() => {});
      if (name === 'micsel') renderMics();
      root._refresh();
      place();
    }

    // 플레이어 컨트롤 바로 위, 오른쪽에 (유튜브 설정 팝업 위치)
    function place() {
      const bar = p.querySelector('.ytp-chrome-bottom');
      const pr = p.getBoundingClientRect();
      const bottom = bar ? Math.max(12, pr.bottom - bar.getBoundingClientRect().top + 12) : 60;
      root.style.bottom = bottom + 'px';
      root.style.maxHeight = Math.max(160, pr.height - bottom - 12) + 'px';
      fade();
    }

    // 아래에 항목이 더 있으면 아래쪽을 흐리게 (스크롤하면 더 있다는 표시)
    function fade() { root.classList.toggle('more-below', root.scrollHeight - root.scrollTop - root.clientHeight > 8); }
    root.addEventListener('scroll', fade, { passive: true });

    // 패널 안의 키 입력·클릭이 유튜브 단축키나 재생/일시정지로 넘어가지 않게
    for (const t of ['keydown', 'keyup', 'keypress']) root.addEventListener(t, (e) => e.stopPropagation());
    for (const t of ['click', 'mousedown', 'mouseup', 'dblclick', 'wheel']) root.addEventListener(t, (e) => e.stopPropagation());

    const runSearch = async (query) => {
      list.textContent = '검색 중…';
      const meta = videoMeta(p);
      const res = await send({ type: 'search', query, title: meta.title, channel: meta.channel });
      if (!res) { list.textContent = '검색하지 못했습니다. 잠시 후 다시 시도해 주세요.'; return; }
      if (!query && res.query) input.value = res.query;
      list.textContent = '';
      if (!res.results.length) { list.textContent = '결과가 없습니다. 원어 제목이나 가수 이름으로 검색해 보세요.'; return; }
      for (const r of res.results) {
        const b = el('button', 'ykpron-panel-item');
        b.type = 'button';
        b.append(el('b', '', r.track), el('span', '', ` ${r.artist}${r.duration ? ' · ' + fmtDur(r.duration) : ''}${r.synced ? ' · 싱크' : ' · 싱크 없음'}`));
        b.addEventListener('click', () => choose(r, b));
        list.appendChild(b);
      }
    };
    const choose = async (r, b) => {
      const mine = vs;
      b.disabled = true;
      status.textContent = `"${r.track}" 가사를 준비하는 중… (줄마다 발음 변환)`;
      const res = await send({ type: 'setLyrics', videoId: mine.vid, id: r.id });
      b.disabled = false;
      if (mine !== vs) return;
      if (!res || !res.pkg) { status.textContent = '가사를 불러오지 못했습니다.'; return; }
      applyPkg(res.pkg);
      status.textContent = statusText();
      showToast(p, `가사 적용: ${res.pkg.track} – ${res.pkg.artist}`);
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); runSearch(input.value.trim()); });
    clear.addEventListener('click', async () => {
      const mine = vs;
      await send({ type: 'clearLyrics', videoId: mine.vid });
      if (mine !== vs) return;
      mine.lyr = { status: 'none', pkg: null, matcher: null, lastText: '', lastMatch: null, retryAt: 0 };
      status.textContent = '이 영상에서는 가사를 쓰지 않습니다. 다시 쓰려면 검색해서 고르세요.';
      schedule();
    });
    again.addEventListener('click', async () => {
      again.disabled = true;
      again.textContent = '확인 중…';
      const ok = await unlocked(true);
      again.disabled = false;
      again.textContent = '구독 다시 확인';
      if (ok) showToast(p, '🌟 잠금 해제! MR 모드와 노래방 모드를 쓸 수 있어요.', 3000);
    });

    root._lock = (s) => {
      lockMsg.textContent = lockText(s);
      links.textContent = '';
      if (s && s.loggedIn && !s.ok) {
        for (const ch of Pass.CHANNELS) {
          if (!s.missing.includes(ch.handle) && !s.unknown.includes(ch.handle)) continue;
          const a = el('a', '', ch.name + (s.unknown.includes(ch.handle) ? ' (확인 실패)' : ''));
          a.href = 'https://www.youtube.com/@' + ch.handle;
          a.target = '_blank';
          a.rel = 'noopener';
          links.appendChild(a);
        }
      }
      again.style.display = s && s.ok ? 'none' : '';
      lockItem.style.display = s && s.ok ? 'none' : '';
      lockItem._val.textContent = !s ? '확인 중' : s.ok ? '해제됨' : !s.loggedIn ? '로그인 필요' : `${s.missing.length + s.unknown.length}개 남음`;
      for (const r of rows) r._sync();
    };
    root._refresh = () => {
      for (const r of rows) r._sync();
      const total = (vs.align.offset || 0) + vs.manualOffset;
      const m = `${vs.manualOffset >= 0 ? '+' : ''}${vs.manualOffset.toFixed(1)}초`;
      syncItem._val.textContent = m;
      syncHint.textContent = `맞춘 싱크는 영상마다 기억하고, 크롬에 로그인한 같은 구글 계정이면 다른 컴퓨터에서도 그대로 이어져요(크롬 동기화). 단축키: ${comboLabel(keyOf('later'))} 늦게 · ${comboLabel(keyOf('earlier'))} 빠르게 · ${comboLabel(keyOf('reset'))} 초기화`;
      pauseItem._val.textContent = pauseLabel(settings.scorePause);
      for (const r of keyRows) if (!r.classList.contains('capturing')) r._val.textContent = comboLabel(keyOf(r._id));

      mrLevelItem._val.textContent = mrLevelLabel();
      for (const o of mmOpts) o.classList.toggle('selected', o._key === settings.mrMethod);
      if (AiMR) {
        const st = AiMR.state();
        const now = st.cover === 'ai' ? 'AI 반주' : st.cover === 'file' ? 'MR 파일' : st.cover === 'dsp' ? '주파수' : '';
        mrMethodItem._val.textContent = methodLabel() + (Sing.isMR() && now ? ` · ${now}` : '');
        const pr = st.progress;
        aiBar.style.display = st.ai === 'loading' && pr && pr.total ? '' : 'none';
        if (pr && pr.total) aiBar.firstChild.style.width = Math.round(pr.got / pr.total * 100) + '%';
        aiText.textContent = st.ai === 'ready' ? `준비됨 · ${st.ep === 'webgpu' ? '그래픽카드' : 'CPU'}${st.speed ? ` · ${speedText(st.speed)}` : ''}${st.cover === 'ai' ? ` · ${Math.round(st.aheadSec)}초 앞까지 분리됨` : ''}${st.speed && st.speed < 1.1 ? ' · 따라가기 어려워요' : ''}`
          : st.ai === 'loading' ? (pr && pr.phase === 'session' ? '모델을 그래픽카드에 올리는 중…' : pr && pr.total ? `모델 내려받는 중 ${Math.round(pr.got / pr.total * 100)}% (처음 한 번만)` : '준비 중…')
          : st.ai === 'error' ? `오류: ${st.error}` : settings.aiConsent ? 'MR 모드를 켜면 시작해요' : '모델을 받으면 AI로 보컬을 분리해요 (처음 한 번만 약 180MB)';
        aiGet.style.display = st.ai === 'ready' || st.ai === 'loading' ? 'none' : '';
        const f = st.file;
        fileText.textContent = st.fileBusy ? '원곡과 맞추는 중…' : f ? `${f.name} · 싱크 ${f.offset >= 0 ? '+' : ''}${f.offset.toFixed(3)}초 · 반주 상쇄 ${f.matchDb.toFixed(0)}dB ${f.ok ? '✓ 같은 MR' : '⚠ 다른 MR 같아요'}` : '같은 반주(MR)를 쓴 커버라면 원곡 대신 MR을 정확히 맞춰 들려줘요. 보컬이 쉬는 부분이 포함되면 판정이 정확해요.';
        fileClear.style.display = f ? '' : 'none';
      }
      for (const o of mrOpts) o.classList.toggle('selected', o._key === settings.mrLevel);
      const ml = Sing.isScoring() && Sing.micInfo().label ? Sing.micInfo().label : (settings.micId ? settings.micLabel : '');
      micItem._val.textContent = ml ? shortMic(ml).slice(0, 14) + (shortMic(ml).length > 14 ? '…' : '') : '기본';
      for (const o of pauseOpts) o.classList.toggle('selected', o._sec === settings.scorePause);
      keyRefresh();
      lsRefresh();
      syncLabel.textContent = `수동 조정 ${m}` + (vs.align.confident ? ` · 자동 ${vs.align.offset.toFixed(1)}초 · 합계 ${total.toFixed(1)}초` : '');
      const l = vs.lyr;
      searchItem._val.textContent = l.status === 'ready' ? (l.pkg.manual ? '직접 선택' : '찾음') : l.status === 'loading' ? '찾는 중' : l.status === 'none' ? '못 찾음' : '';
      if (current === 'search' && !list.contains(document.activeElement)) status.textContent = statusText();
    };
    root._go = go;
    root._place = place;
    root._vid = '';
    go('main');
    return root;
  }

  function ensurePanel(p) {
    if (!panel || panel.parentNode !== p) {
      if (panel) panel.remove();
      panel = buildPanel(p);
      p.appendChild(panel);
    }
    return panel;
  }

  function openPanel(p, page) {
    ensurePanel(p);
    if (panel.style.display !== 'block') togglePanel(p);
    if (page) panel._go(page);
  }

  function togglePanel(p) {
    ensurePanel(p);
    const open = panel.style.display !== 'block';
    panel.style.display = open ? 'block' : 'none';
    if (open) {
      // 유튜브 설정 팝업이 열려 있으면 닫는다
      const ym = ytSettingsMenu(p);
      if (ym && ym.style.display !== 'none' && ym.offsetParent) { const g = p.querySelector('.ytp-settings-button'); if (g) g.click(); }
      loadManualOffset();
      panel._go('main');
      panel._lock(Pass.cached());
      unlocked(false).catch(() => {});
    }
    const gb = p.querySelector('.ykpron-gear');
    if (gb) gb.setAttribute('aria-expanded', String(open));
  }

  // 팝업 바깥을 누르면 닫는다 (유튜브 설정 팝업처럼)
  document.addEventListener('mousedown', (e) => {
    if (!panel || panel.style.display !== 'block') return;
    if (panel.contains(e.target) || (e.target.closest && e.target.closest('.ykpron-gear, .ykpron-onoff, .ykpron-menuitem, .ykpron-mi-mr, .ykpron-mi-sc'))) return;
    panel.style.display = 'none';
    const gb = document.querySelector('.ykpron-gear');
    if (gb) gb.setAttribute('aria-expanded', 'false');
  }, true);

  function applyPkg(pkg) {
    vs.lyr = { status: 'ready', pkg, matcher: globalThis.YKMatch.createMatcher(pkg.lines), lastText: '', lastMatch: null, retryAt: 0 };
    vs.align = { status: 'idle', offset: 0, confident: false };
    lastRender = '';
    schedule();
  }

  // 음악 영상인데 가사를 못 찾았으면 한 번만 안내
  function maybeHint(p) {
    if (hintShownFor === vs.vid || vs.lyr.status !== 'none') return;
    const i = vs.info;
    if (!i || i.videoId !== vs.vid) return;
    // 음악 분류이거나 제목이 커버·라이브 영상처럼 보이면 안내
    const songish = i.category === 'Music' || /cover|커버|歌ってみた|노래방|live|라이브|불러/i.test(i.title || '');
    if (!songish) return;
    hintShownFor = vs.vid;
    showToast(p, "가사를 자동으로 찾지 못했어요. 자막 버튼 옆 별 톱니 버튼 → '가사 찾기'에서 노래 제목을 검색해 보세요.", 4500);
  }

  // ── 메인 루프 ──
  function schedule() {
    if (!rafId) { rafAt = Date.now(); rafId = requestAnimationFrame(update); }
  }
  // 창이 가려져 화면 그리기(requestAnimationFrame)가 멈춰도 상태는 계속 갱신
  function tick() {
    if (rafId && Date.now() - rafAt > 1000) { cancelAnimationFrame(rafId); rafId = 0; update(); return; }
    schedule();
  }

  function update() {
    rafId = 0;
    if (!alive) return;
    const p = findPlayer();
    if (!settings.enabled || !p) { attach(p, null); return hide(); }
    const vid = currentVideoId();
    if (vid !== vs.vid) {
      vs = newVideoState(vid);
      loadKeyFor(p, vid);
      loadMarks(vid);
      if (vid) loadManualOffset(); // 계정에 저장된 이 영상의 가사 싱크를 미리 불러 둔다
      lastCaptionAt = 0; // 이전 곡의 자막 기록 때문에 새 곡에서 기다리지 않게
      lastRender = '';
      if (panel) panel.style.display = 'none';
    }
    ensureButton(p);
    ensureSettingsItem(p);
    renderSing(p);
    syncVocalWant();
    if (vid) {
      refreshInfo();
      if (settings.subsOn) prefetchNext(p);
      if (panel && panel.style.display === 'block') { panel._refresh(); panel._place(); }
    }
    if (!settings.subsOn) return hide(); // 노래 발음·가사 자막이 꺼져 있음 (유튜브 자막은 그대로)
    // 광고 중에는 광고 자막을 무시
    if (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')) { attach(p, null); return hide(); }

    const cap = readCaption(p);
    attach(p, cap.host);
    if (!cap.text) capSeen = { text: '', at: 0 }; // 자막이 사라졌다가 같은 줄이 다시 나와도 처음부터 칠하게
    if (cap.text && cap.rect) {
      lastCaptionAt = Date.now();
      const lines = captionLines(p, cap.text);
      if (lines && lines.length) return showWithCaption(p, lines, cap);
      return hide();
    }
    // 자막 버튼이 켜져 있고 최근에 자막이 있었으면 줄 사이 빈틈 → 자막 없는 모드로 넘어가지 않는다.
    // 버튼을 끄면 바로 자막 없는 모드로.
    const ccBtn = p.querySelector('.ytp-subtitles-button');
    const ccOn = ccBtn ? ccBtn.getAttribute('aria-pressed') === 'true' : true;
    const inGap = ccOn && Date.now() - lastCaptionAt < (ccBtn ? 15000 : 5000);
    if (settings.noCapMode && vid && !inGap) {
      const lines = noCaptionLines(p);
      maybeHint(p);
      if (lines && lines.length) return showAtBottom(p, lines);
    }
    return hide();
  }

  // ── 단축키 ──
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const SHORTCUTS = [
    ['all', '노래방 기능 전체 켜기/끄기 (버튼과 같음)', ''],
    ['subs', '노래 발음·가사 자막 켜기/끄기', 'Alt+KeyS'],
    ['panel', '설정 팝업 열기/닫기', 'Alt+KeyO'],
    ['mr', 'MR 모드 켜기/끄기', 'Alt+KeyM'],
    ['score', '노래방 모드 켜기/끄기', 'Alt+KeyK'],
    ['orig', '원문 가사 함께 켜기/끄기', ''],
    ['trans', '한국어 번역 함께 켜기/끄기', ''],
    ['keyup', '키 올리기 (+1)', 'Alt+ArrowUp'],
    ['keydown', '키 내리기 (−1)', 'Alt+ArrowDown'],
    ['keyreset', '원키로 되돌리기', 'Alt+Digit0'],
    ['speedup', '속도 5% 빠르게', 'Alt+BracketRight'],
    ['speeddown', '속도 5% 느리게', 'Alt+BracketLeft'],
    ['speedreset', '속도 100%로', ''],
    ['ab', 'A–B 반복 (시작 → 끝 → 해제)', 'Alt+KeyB'],
    ['loop', '구간 반복 켜기/끄기', 'Alt+KeyL'],
    ['mark', '지금 위치에 마커 추가', ''],
    ['later', '가사 싱크 늦게 (+0.5초)', 'Alt+Comma'],
    ['earlier', '가사 싱크 빠르게 (−0.5초)', 'Alt+Period'],
    ['reset', '가사 싱크 초기화', 'Alt+Slash'],
  ];
  const keyOf = (id) => {
    const o = settings.shortcuts || {};
    return Object.prototype.hasOwnProperty.call(o, id) ? o[id] : (SHORTCUTS.find((x) => x[0] === id) || [])[2] || '';
  };
  function comboOf(e) {
    if (['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'].includes(e.key)) return '';
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    return [...mods, e.code].join('+');
  }
  const KEY_NAMES = { Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`', Space: 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Enter: 'Enter', Tab: 'Tab' };
  function comboLabel(c) {
    if (!c) return '없음';
    return c.split('+').map((k) => {
      if (k === 'Ctrl') return IS_MAC ? '⌃' : 'Ctrl';
      if (k === 'Alt') return IS_MAC ? '⌥' : 'Alt';
      if (k === 'Shift') return IS_MAC ? '⇧' : 'Shift';
      if (k === 'Meta') return IS_MAC ? '⌘' : 'Win';
      if (/^Key[A-Z]$/.test(k)) return k.slice(3);
      if (/^Digit\d$/.test(k)) return k.slice(5);
      if (/^Numpad/.test(k)) return 'Num ' + k.slice(6);
      return KEY_NAMES[k] || k;
    }).join(IS_MAC ? ' ' : '+');
  }
  // 브라우저·운영체제가 쓰는 조합이나 유튜브 기본 단축키(조합키 없는 글자)는 막는다
  function comboProblem(c) {
    const parts = c.split('+'), code = parts[parts.length - 1], mods = parts.slice(0, -1);
    if (!mods.length && !/^F\d{1,2}$/.test(code)) return '유튜브 기본 단축키와 겹치지 않게 Alt(⌥)·Ctrl·Shift 같은 조합키를 함께 눌러 주세요.';
    if (mods.length === 1 && mods[0] === 'Shift' && !/^F\d{1,2}$/.test(code)) return 'Shift만 쓰면 글자 입력·유튜브 단축키와 겹쳐요. Alt(⌥)나 Ctrl을 함께 눌러 주세요.';
    const reserved = ['KeyW', 'KeyT', 'KeyN', 'KeyQ', 'KeyR', 'KeyL', 'KeyF', 'KeyP', 'KeyH', 'KeyJ', 'KeyD', 'Tab'];
    if ((mods.includes('Ctrl') || mods.includes('Meta')) && !mods.includes('Alt') && reserved.includes(code)) return '브라우저가 쓰는 단축키라 쓸 수 없어요.';
    return '';
  }
  async function runShortcut(id, p) {
    switch (id) {
      case 'subs': saveSetting('subsOn', !settings.subsOn); showToast(p, settings.subsOn ? '노래 발음·가사 자막 켜짐' : '노래 발음·가사 자막 꺼짐'); break;
      case 'all': await toggleMaster(p); break;
      case 'panel': togglePanel(p); break;
      case 'mr': await toggleMR(p, !Sing.isMR(), { checked: !Sing.isMR() }); break;
      case 'score': await toggleScore(p, !Sing.isScoring(), { checked: !Sing.isScoring() }); break;
      case 'orig': saveSetting('showOrig', !settings.showOrig); showToast(p, `원문 가사 ${settings.showOrig ? '켜짐' : '꺼짐'}`); break;
      case 'trans': saveSetting('showTrans', !settings.showTrans); showToast(p, `한국어 번역 ${settings.showTrans ? '켜짐' : '꺼짐'}`); break;
      case 'keyup': setKeySemi(p, keySemi + 1, true); break;
      case 'keydown': setKeySemi(p, keySemi - 1, true); break;
      case 'keyreset': setKeySemi(p, 0, true); break;
      case 'speedup': setSpeed(p, curRate() + 0.05, true); break;
      case 'speeddown': setSpeed(p, curRate() - 0.05, true); break;
      case 'speedreset': setSpeed(p, 1, true); break;
      case 'ab': pressAB(p); break;
      case 'loop': toggleLoop(p); break;
      case 'mark': addMark(p); break;
      case 'later': adjustOffset(p, 0.5); break;
      case 'earlier': adjustOffset(p, -0.5); break;
      case 'reset': adjustOffset(p, 0); break;
    }
    if (panel && panel.style.display === 'block' && panel._refresh) panel._refresh();
  }
  let capturing = null; // 단축키 지정 중인 동작
  window.addEventListener('keydown', (e) => {
    if (capturing) {
      e.preventDefault(); e.stopPropagation();
      const done = capturing;
      if (e.key === 'Escape') { capturing = null; done.cancel(); return; }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) { capturing = null; done.set(''); return; }
      const c = comboOf(e);
      if (!c) return; // 조합키만 누른 상태
      const bad = comboProblem(c);
      if (bad) { done.warn(bad); return; }
      capturing = null; done.set(c);
      return;
    }
    if (!vs.vid || e.repeat) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return; // 글자 입력 중
    const c = comboOf(e);
    if (!c) return;
    const hit = SHORTCUTS.find((x) => keyOf(x[0]) === c);
    if (!hit) return;
    const p = findPlayer();
    if (!p) return;
    e.preventDefault();
    e.stopPropagation();
    runShortcut(hit[0], p);
  }, true);

  setInterval(tick, 250);
  window.addEventListener('resize', schedule);
  document.addEventListener('fullscreenchange', schedule);
})();
