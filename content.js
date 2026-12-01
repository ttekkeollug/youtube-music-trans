// 유튜브 자막을 읽어 한글 발음 표시 + 자막 없는 영상 모드
(() => {
  if (window.__ykpronLoaded) return;
  window.__ykpronLoaded = true;

  const DEFAULTS = {
    enabled: true, showPron: true, showTrans: false, lyricsMode: true, showOrig: true,
    origFallback: true, noCapMode: true, noCapAsr: true, scale: 0.85, color: '#ffe066',
    subsOn: true, // 플레이어의 '노래 발음·가사 자막' 버튼 상태 (유튜브 자막 버튼과 별개)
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
    if (now - vs.infoAt < 1000) return;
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

  function loadManualOffset() {
    if (vs.manualLoaded) return;
    vs.manualLoaded = true;
    const mine = vs;
    try {
      chrome.storage.local.get('off:' + vs.vid, (r) => {
        if (mine !== vs || chrome.runtime.lastError) return;
        const v = Number(r && r['off:' + mine.vid]);
        if (isFinite(v)) mine.manualOffset = v;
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
    if (/^ko/i.test(o.lang || '')) return settings.showPron ? [['ykpron-pron', cue.text]] : null;
    const res = cache.get(cue.text);
    if (!res) { request(cue.text, true, (o.lang || '').split('-')[0] === 'ja' ? 'ja' : ''); return null; }
    const out = [];
    if (settings.showPron && res.pron) out.push(['ykpron-pron', res.pron]);
    if (settings.showOrig && res.pron && res.pron !== cue.text) out.push(['ykpron-orig', cue.text]);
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
      if (a.status === 'running') return null;
      const i = vs.info;
      const durOk = pkg.duration && i && i.duration && Math.abs(pkg.duration - i.duration) <= 25;
      if (sungInKoreanButForeignLyrics(pkg)) return null;
      // 번역한 제목으로 찾은 가사(근거 약함)는 곡 길이까지 맞아야 사용
      if (!pkg.manual && !a.confident && pkg.weak && !durOk) return null;
      // 음악 영상이거나 직접 고른 가사면 싱크 확인이 안 돼도 표시(싱크는 Alt+, / Alt+. 로 조정)
      const music = i && i.category === 'Music';
      if (!a.confident && !durOk && !pkg.manual && !music) return null;
      off = a.confident ? a.offset : 0;
    }
    loadManualOffset();
    const idx = T.lineAtTime(pkg.lines, now, off + vs.manualOffset);
    return idx >= 0 ? lyricLines(pkg.lines[idx], withTrans) : null;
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
    if (settings.lyricsMode && RE_HANGUL.test(text)) {
      const st = ensureLyrics(p);
      if (st.status === 'ready' && sungInKoreanButForeignLyrics(st.pkg)) return null; // 한국어로 부른 영상: 자막이 곧 가사
      if (st.status === 'ready') {
        if (st.lastText !== text) {
          st.lastText = text;
          st.lastMatch = st.matcher.match(text, now);
        }
        shownText = '';
        if (st.lastMatch) return lyricLines(st.pkg.lines[st.lastMatch.index], false);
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
    return out;
  }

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
    const key = JSON.stringify([lines, size, settings.color, Math.round(pr.width)]);
    if (key !== lastRender) {
      lastRender = key;
      el.textContent = '';
      for (const [cls, str] of lines) {
        const div = document.createElement('div');
        div.className = cls;
        div.textContent = str;
        el.appendChild(div);
      }
      el.style.fontSize = size + 'px';
      el.style.setProperty('--ykpron-color', settings.color || '#ffe066');
      el.style.maxWidth = Math.round(pr.width * 0.92) + 'px';
    }
    el.style.display = 'block';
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

  // 유튜브 자막(CC) 버튼 바로 옆에 '노래 발음·가사 자막' 전용 버튼
  function ensureButton(p) {
    const old = p.querySelector('.ykpron-btn'); // 이전 버전의 '가' 버튼 정리
    if (old) old.remove();
    let b = p.querySelector('.ykpron-cc');
    if (!b) {
      const cc = p.querySelector('.ytp-subtitles-button');
      const right = p.querySelector('.ytp-right-controls');
      const parent = cc ? cc.parentNode : right;
      if (!parent) return;
      b = document.createElement('button');
      b.className = 'ytp-button ykpron-cc';
      const icon = document.createElement('span');
      icon.className = 'ykpron-cc-icon';
      icon.textContent = '가';
      b.appendChild(icon);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        saveSetting('subsOn', !settings.subsOn);
        showToast(p, settings.subsOn ? '노래 발음·가사 자막 켜짐' : '노래 발음·가사 자막 꺼짐');
      });
      if (cc && cc.nextSibling) parent.insertBefore(b, cc.nextSibling);
      else if (cc) parent.appendChild(b);
      else parent.insertBefore(b, parent.firstChild);
    }
    const on = !!settings.subsOn;
    if (b.getAttribute('aria-pressed') !== String(on)) {
      b.setAttribute('aria-pressed', String(on));
      b.title = `노래 발음·가사 자막 ${on ? '끄기' : '켜기'} (스텔 커버곡 유튜브 노래방)`;
      b.setAttribute('aria-label', '노래 발음·가사 자막');
    }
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
          openPanel(p);
          showToast(p, '🔒 스텔라이브 채널을 모두 구독하면 열리는 기능이에요.', 3000);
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
    const menu = p.querySelector('.ytp-settings-menu');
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

  function toggleRow(label, key) {
    const row = document.createElement('label');
    row.className = 'ykpron-panel-row';
    const span = document.createElement('span');
    span.textContent = label;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !!settings[key];
    box.addEventListener('change', () => saveSetting(key, box.checked));
    row.append(span, box);
    row._sync = () => { box.checked = !!settings[key]; };
    return row;
  }

  function adjustOffset(p, d) {
    vs.manualLoaded = true;
    vs.manualOffset = d ? Math.round((vs.manualOffset + d) * 10) / 10 : 0;
    try { chrome.storage.local.set({ ['off:' + vs.vid]: vs.manualOffset }); } catch (err) { /* 무시 */ }
    const total = (vs.align.offset || 0) + vs.manualOffset;
    showToast(p, `가사 싱크 ${vs.manualOffset >= 0 ? '+' : ''}${vs.manualOffset.toFixed(1)}초 (합계 ${total.toFixed(1)}초) · Alt+, / Alt+. / Alt+/`);
    if (panel && panel._refresh) panel._refresh();
    schedule();
  }

  // ── 노래방 기능 (스텔라이브 구독자 전용): MR 모드 · 마이크 점수 ──
  const Pass = globalThis.YKPass, Sing = globalThis.YKSing;
  let singBox = null, resultBox = null, resultTimer = 0, endedHooked = new WeakSet(), scoreVid = '';

  async function unlocked(force) {
    const s = await Pass.check(force);
    if (panel && panel._lock) panel._lock(s);
    return s.ok;
  }

  function lockText(s) {
    if (!s) return '구독 상태를 확인하는 중…';
    if (s.ok) return '';
    if (!s.loggedIn) return '유튜브에 로그인해야 쓸 수 있어요. 로그인 후 "다시 확인"을 눌러 주세요.';
    const n = s.missing.length + s.unknown.length;
    return `스텔라이브 멤버·공식·강지 채널을 모두 구독하면 열려요. 아직 ${n}개 남았어요:`;
  }

  async function toggleMR(p, on, box) {
    const v = p.querySelector('video');
    if (!v) return;
    if (on) {
      Sing.prime(); // 클릭한 순간 오디오를 깨워 둔다 (확인이 끝난 뒤엔 사용자 동작으로 인정되지 않음)
      if (!(await unlocked(false))) { box.checked = false; showToast(p, '🔒 스텔라이브 채널을 모두 구독하면 열리는 기능이에요.', 3000); return; }
    }
    const r = await Sing.setMR(v, on);
    if (!r.ok) { box.checked = false; showToast(p, 'MR 모드를 켜지 못했어요: ' + r.error, 4000); return; }
    showToast(p, on ? '🎧 MR 모드 켜짐 · 가운데 보컬을 줄였어요' : 'MR 모드 꺼짐', 2200);
    if (on) setTimeout(() => {
      const ratio = Sing.sideRatio();
      if (Sing.isMR() && ratio != null && ratio < 0.04) showToast(p, '이 영상은 모노 음원이라 MR 모드로 보컬을 지울 수 없어요.', 4500);
    }, 3000);
  }

  async function toggleScore(p, on, box) {
    const v = p.querySelector('video');
    if (!v) return;
    if (on) {
      Sing.prime();
      if (!(await unlocked(false))) { box.checked = false; showToast(p, '🔒 스텔라이브 채널을 모두 구독하면 열리는 기능이에요.', 3000); return; }
      const r = await Sing.startScore(v);
      if (!r.ok) { box.checked = false; showToast(p, r.error, 5000); return; }
      scoreVid = vs.vid;
      if (!endedHooked.has(v)) {
        endedHooked.add(v);
        v.addEventListener('ended', () => { if (Sing.isScoring()) showResult(findPlayer(), Sing.takeResult()); });
      }
      showToast(p, '🎤 마이크 점수 시작! 노래를 따라 불러 보세요 (이어폰 권장)', 3000);
    } else {
      showResult(p, Sing.stopScore());
    }
    schedule();
  }

  function renderSing(p) {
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

  function showResult(p, res) {
    if (!p || !res || (res.score == null && res.seconds < 15)) return;
    if (!resultBox || resultBox.parentNode !== p) {
      if (resultBox) resultBox.remove();
      resultBox = document.createElement('div');
      resultBox.className = 'ykpron-result';
      resultBox.addEventListener('click', (e) => { e.stopPropagation(); resultBox.style.display = 'none'; });
      p.appendChild(resultBox);
    }
    resultBox.textContent = '';
    const big = document.createElement('div');
    big.className = 'ykpron-result-score';
    big.textContent = res.score == null ? '?' : String(res.score);
    const unit = document.createElement('span');
    unit.textContent = '점';
    big.appendChild(unit);
    const msg = document.createElement('div');
    msg.className = 'ykpron-result-msg';
    msg.textContent = Sing.comment(res.score, res.presence);
    const sub = document.createElement('div');
    sub.className = 'ykpron-result-sub';
    sub.textContent = '스텔 커버곡 유튜브 노래방 · 눌러서 닫기';
    resultBox.append(big, msg, sub);
    resultBox.style.display = 'flex';
    clearTimeout(resultTimer);
    resultTimer = setTimeout(() => { if (resultBox) resultBox.style.display = 'none'; }, 15000);
  }

  function buildKara(p) {
    const box = document.createElement('div');
    box.className = 'ykpron-panel-kara';
    const head = document.createElement('div');
    head.className = 'ykpron-panel-kara-head';
    head.textContent = '🎤 노래방 기능 · 스텔라이브 구독자 전용';
    const mk = (label, onToggle, isOn) => {
      const row = document.createElement('label');
      row.className = 'ykpron-panel-row';
      const span = document.createElement('span');
      span.textContent = label;
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.addEventListener('change', () => onToggle(p, cb.checked, cb));
      row.append(span, cb);
      row._sync = () => { cb.checked = isOn(); };
      return row;
    };
    const mr = mk('MR 모드 (보컬 줄이기)', toggleMR, () => Sing.isMR());
    const sc = mk('노래방 모드 (마이크 점수)', toggleScore, () => Sing.isScoring());
    const lock = document.createElement('div');
    lock.className = 'ykpron-panel-lock';
    box.append(head, mr, sc, lock);
    box._rows = [mr, sc];
    box._lock = (s) => {
      box.classList.toggle('locked', !(s && s.ok));
      lock.textContent = '';
      if (s && s.ok) return;
      const t = document.createElement('div');
      t.textContent = '🔒 ' + lockText(s);
      lock.appendChild(t);
      if (s && s.loggedIn) {
        const links = document.createElement('div');
        links.className = 'ykpron-panel-links';
        for (const ch of Pass.CHANNELS) {
          if (!s.missing.includes(ch.handle) && !s.unknown.includes(ch.handle)) continue;
          const a = document.createElement('a');
          a.href = 'https://www.youtube.com/@' + ch.handle;
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = ch.name + (s.unknown.includes(ch.handle) ? ' (확인 실패)' : '');
          links.appendChild(a);
        }
        lock.appendChild(links);
      }
      const again = document.createElement('button');
      again.type = 'button';
      again.textContent = '구독 다시 확인';
      again.addEventListener('click', async () => {
        again.disabled = true;
        again.textContent = '확인 중…';
        const ok = await unlocked(true);
        if (ok) showToast(p, '🌟 잠금 해제! MR 모드와 마이크 점수를 쓸 수 있어요.', 3000);
        else { again.disabled = false; again.textContent = '구독 다시 확인'; }
      });
      lock.appendChild(again);
    };
    return box;
  }

  function buildPanel(p) {
    const el = document.createElement('div');
    el.className = 'ykpron-panel';
    const title = document.createElement('div');
    title.className = 'ykpron-panel-title';
    title.textContent = '노래 발음·가사';
    const rows = [toggleRow('노래 발음·가사 자막 표시', 'subsOn'), toggleRow('원문 가사도 함께', 'showOrig'), toggleRow('한국어 번역도 함께', 'showTrans')];
    const kara = buildKara(p);
    rows.push(...kara._rows);
    el._lock = kara._lock;
    const sync = document.createElement('div');
    sync.className = 'ykpron-panel-sync';
    const syncLabel = document.createElement('span');
    const mk = (text, d, tip) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.title = tip;
      b.addEventListener('click', () => adjustOffset(p, d));
      return b;
    };
    sync.append(syncLabel, mk('−0.5초', -0.5, '가사를 빠르게 (Alt+.)'), mk('+0.5초', 0.5, '가사를 늦게 (Alt+,)'), mk('초기화', 0, '수동 조정 초기화 (Alt+/)'));
    const status = document.createElement('div');
    status.className = 'ykpron-panel-status';
    const form = document.createElement('form');
    form.className = 'ykpron-panel-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '노래 제목 (원어 제목이 잘 찾아집니다)';
    const go = document.createElement('button');
    go.type = 'submit';
    go.textContent = '검색';
    form.append(input, go);
    const list = document.createElement('div');
    list.className = 'ykpron-panel-list';
    const foot = document.createElement('div');
    foot.className = 'ykpron-panel-foot';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = '이 영상 가사 끄기';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '닫기';
    const hint = document.createElement('span');
    hint.textContent = '가사 직접 찾기: 노래 제목 검색 후 선택';
    foot.append(hint, clear, close);
    el.append(title, ...rows.slice(0, 3), kara, sync, status, form, list, foot);

    // 패널 안의 키 입력·클릭이 유튜브 단축키나 재생/일시정지로 넘어가지 않게
    for (const t of ['keydown', 'keyup', 'keypress']) el.addEventListener(t, (e) => e.stopPropagation());
    for (const t of ['click', 'mousedown', 'mouseup', 'dblclick', 'wheel']) el.addEventListener(t, (e) => e.stopPropagation());

    const runSearch = async (query) => {
      list.textContent = '검색 중…';
      const meta = videoMeta(p);
      const res = await send({ type: 'search', query, title: meta.title, channel: meta.channel });
      if (!res) { list.textContent = '검색하지 못했습니다. 잠시 후 다시 시도해 주세요.'; return; }
      if (!query && res.query) input.value = res.query;
      list.textContent = '';
      if (!res.results.length) { list.textContent = '결과가 없습니다. 원어 제목이나 가수 이름으로 검색해 보세요.'; return; }
      for (const r of res.results) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'ykpron-panel-item';
        const name = document.createElement('b');
        name.textContent = r.track;
        const sub = document.createElement('span');
        sub.textContent = ` ${r.artist}${r.duration ? ' · ' + fmtDur(r.duration) : ''}${r.synced ? ' · 싱크' : ' · 싱크 없음'}`;
        item.append(name, sub);
        item.addEventListener('click', () => choose(r, item));
        list.appendChild(item);
      }
    };

    const choose = async (r, item) => {
      const mine = vs;
      item.disabled = true;
      status.textContent = `"${r.track}" 가사를 준비하는 중… (줄마다 발음 변환)`;
      const res = await send({ type: 'setLyrics', videoId: mine.vid, id: r.id });
      item.disabled = false;
      if (mine !== vs) return;
      if (!res || !res.pkg) { status.textContent = '가사를 불러오지 못했습니다.'; return; }
      applyPkg(res.pkg);
      status.textContent = statusText();
      showToast(p, `가사 적용: ${res.pkg.track} – ${res.pkg.artist}`);
    };

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      runSearch(input.value.trim());
    });
    clear.addEventListener('click', async () => {
      const mine = vs;
      await send({ type: 'clearLyrics', videoId: mine.vid });
      if (mine !== vs) return;
      mine.lyr = { status: 'none', pkg: null, matcher: null, lastText: '', lastMatch: null, retryAt: 0 };
      status.textContent = '이 영상에서는 가사를 쓰지 않습니다. 다시 쓰려면 검색해서 고르세요.';
      schedule();
    });
    close.addEventListener('click', () => { el.style.display = 'none'; });
    el._refresh = () => {
      status.textContent = statusText();
      for (const r of rows) r._sync();
      const total = (vs.align.offset || 0) + vs.manualOffset;
      syncLabel.textContent = `싱크 ${vs.manualOffset >= 0 ? '+' : ''}${vs.manualOffset.toFixed(1)}초` + (vs.align.confident ? ` (자동 ${vs.align.offset.toFixed(1)}초 · 합계 ${total.toFixed(1)}초)` : '');
    };
    el._search = runSearch;
    el._vid = '';
    return el;
  }

  function openPanel(p) {
    if (!panel || panel.parentNode !== p) {
      if (panel) panel.remove();
      panel = buildPanel(p);
      p.appendChild(panel);
    }
    if (panel.style.display === 'block') return;
    togglePanel(p);
  }

  function togglePanel(p) {
    if (!panel || panel.parentNode !== p) {
      if (panel) panel.remove();
      panel = buildPanel(p);
      p.appendChild(panel);
    }
    const open = panel.style.display !== 'block';
    panel.style.display = open ? 'block' : 'none';
    if (open) {
      loadManualOffset();
      panel._refresh();
      panel._lock(Pass.cached());
      unlocked(false).catch(() => {});
      if (panel._vid !== vs.vid) {
        panel._vid = vs.vid;
        panel.querySelector('input').value = '';
        panel._search(''); // 영상 제목으로 먼저 검색해 후보를 보여 준다
      }
      setTimeout(() => { try { panel.querySelector('input').focus(); } catch (e) { /* 무시 */ } }, 0);
    }
  }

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
    showToast(p, "가사를 자동으로 찾지 못했어요. 설정(⚙) → '노래 발음·가사'에서 노래 제목을 검색해 보세요.", 4500);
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
      if (panel) panel.style.display = 'none';
    }
    ensureButton(p);
    ensureSettingsItem(p);
    renderSing(p);
    if (vid) {
      refreshInfo();
      if (panel && panel.style.display === 'block') panel._refresh();
    }
    if (!settings.subsOn) return hide(); // 노래 발음·가사 자막이 꺼져 있음 (유튜브 자막은 그대로)
    // 광고 중에는 광고 자막을 무시
    if (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')) { attach(p, null); return hide(); }

    const cap = readCaption(p);
    attach(p, cap.host);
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

  // 자막 없는 모드 싱크 수동 조정: Alt+, (가사 늦게) / Alt+. (가사 빠르게) / Alt+/ (초기화)
  window.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || !vs.vid) return;
    let d = 0;
    if (e.code === 'Comma') d = 0.5;
    else if (e.code === 'Period') d = -0.5;
    else if (e.code !== 'Slash') return;
    const p = findPlayer();
    if (!p) return;
    e.preventDefault();
    e.stopPropagation();
    adjustOffset(p, d);
  }, true);

  setInterval(tick, 250);
  window.addEventListener('resize', schedule);
  document.addEventListener('fullscreenchange', schedule);
})();
