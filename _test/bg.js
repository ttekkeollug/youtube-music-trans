(() => {
  // ../../home/claude/yt-kpron/lib/hangul.js
  var L = "\u3131\u3132\u3134\u3137\u3138\u3139\u3141\u3142\u3143\u3145\u3146\u3147\u3148\u3149\u314A\u314B\u314C\u314D\u314E";
  var V = "\u314F\u3150\u3151\u3152\u3153\u3154\u3155\u3156\u3157\u3158\u3159\u315A\u315B\u315C\u315D\u315E\u315F\u3160\u3161\u3162\u3163";
  var T = ["", "\u3131", "\u3132", "\u3133", "\u3134", "\u3135", "\u3136", "\u3137", "\u3139", "\u313A", "\u313B", "\u313C", "\u313D", "\u313E", "\u313F", "\u3140", "\u3141", "\u3142", "\u3144", "\u3145", "\u3146", "\u3147", "\u3148", "\u314A", "\u314B", "\u314C", "\u314D", "\u314E"];
  function compose(l, v, t = "") {
    const li = L.indexOf(l || "\u3147");
    const vi = V.indexOf(v);
    const ti = T.indexOf(t || "");
    if (li < 0 || vi < 0 || ti < 0) return "";
    return String.fromCharCode(44032 + (li * 21 + vi) * 28 + ti);
  }
  function render(sylls) {
    return sylls.map((s) => compose(s.l, s.v, s.t)).join("");
  }
  function addCoda(sylls, coda) {
    const last = sylls[sylls.length - 1];
    if (last && !last.t) last.t = coda;
    else sylls.push({ l: "\u3147", v: "\u3161", t: coda });
  }
  var Y_GLIDE = { "\u314F": "\u3151", "\u3150": "\u3152", "\u3153": "\u3155", "\u3154": "\u3156", "\u3157": "\u315B", "\u315C": "\u3160", "\u3163": "\u3163", "\u3161": "\u3163" };
  var W_GLIDE = { "\u314F": "\u3158", "\u3150": "\u3159", "\u3153": "\u315D", "\u3154": "\u315E", "\u3157": "\u315D", "\u315C": "\u315C", "\u3163": "\u315F", "\u3161": "\u315C" };
  var DEPALATAL = { "\u3151": "\u314F", "\u3152": "\u3150", "\u3155": "\u3153", "\u3156": "\u3154", "\u315B": "\u3157", "\u3160": "\u315C" };
  function stripMarks(s) {
    return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
  }

  // ../../home/claude/yt-kpron/lib/english.js
  var VOWEL = {
    AA: ["\u314F"],
    AE: ["\u3150"],
    AH: ["\u3153"],
    AO: ["\u3157"],
    AW: ["\u314F", "\u315C"],
    AY: ["\u314F", "\u3163"],
    EH: ["\u3154"],
    ER: ["\u3153"],
    EY: ["\u3154", "\u3163"],
    IH: ["\u3163"],
    IY: ["\u3163"],
    OW: ["\u3157"],
    OY: ["\u3157", "\u3163"],
    UH: ["\u315C"],
    UW: ["\u315C"]
  };
  var SHORT = /* @__PURE__ */ new Set(["AE", "EH", "IH", "AH", "UH", "AA"]);
  var ONSET = {
    B: "\u3142",
    CH: "\u314A",
    D: "\u3137",
    DH: "\u3137",
    F: "\u314D",
    G: "\u3131",
    HH: "\u314E",
    JH: "\u3148",
    K: "\u314B",
    L: "\u3139",
    M: "\u3141",
    N: "\u3134",
    NG: "\u3147",
    P: "\u314D",
    R: "\u3139",
    S: "\u3145",
    SH: "\u3145",
    T: "\u314C",
    TH: "\u3145",
    V: "\u3142",
    Z: "\u3148",
    ZH: "\u3148",
    W: "\u3147",
    Y: "\u3147"
  };
  var LONE = {
    B: ["\u3142", "\u3161"],
    CH: ["\u314A", "\u3163"],
    D: ["\u3137", "\u3161"],
    DH: ["\u3137", "\u3161"],
    F: ["\u314D", "\u3161"],
    G: ["\u3131", "\u3161"],
    JH: ["\u3148", "\u3163"],
    K: ["\u314B", "\u3161"],
    P: ["\u314D", "\u3161"],
    S: ["\u3145", "\u3161"],
    SH: ["\u3145", "\u3163"],
    T: ["\u314C", "\u3161"],
    TH: ["\u3145", "\u3161"],
    V: ["\u3142", "\u3161"],
    Z: ["\u3148", "\u3161"],
    ZH: ["\u3148", "\u3163"],
    W: ["\u3147", "\u315C"],
    Y: ["\u3147", "\u3163"],
    M: ["\u3141", "\u3161"],
    N: ["\u3134", "\u3161"]
  };
  var STOP_CODA = { K: "\u3131", P: "\u3142", T: "\u3145" };
  var NASAL_CODA = { M: "\u3141", N: "\u3134", NG: "\u3147", L: "\u3139" };
  function isVowel(p) {
    return p.replace("0", "") in VOWEL;
  }
  function arpabetToHangul(phones) {
    const sylls = [];
    let pending = [];
    let lastVowel = null;
    const emitLone = (c) => {
      if (c === "R" || c === "HH") return;
      if (c in NASAL_CODA) {
        const last = sylls[sylls.length - 1];
        if (last && !last.t) {
          last.t = NASAL_CODA[c];
          return;
        }
        if (c === "L") {
          sylls.push({ l: "\u3139", v: "\u3161", t: "" });
          return;
        }
        if (c === "NG") {
          addCoda(sylls, "\u3147");
          return;
        }
      }
      const [l, v] = LONE[c] || ["\u3147", "\u3161"];
      sylls.push({ l, v, t: "" });
    };
    const flush = (cons, onsetNext) => {
      let list = cons.slice();
      let onset = null;
      if (onsetNext && list.length) onset = list.pop();
      let glide = null;
      if (onset === "W" || onset === "Y") {
        glide = onset;
        const prev = list[list.length - 1];
        if (prev && (glide === "Y" || ["K", "G", "HH"].includes(prev)) && prev !== "NG" && prev !== "R") {
          onset = list.pop();
        } else onset = null;
      }
      if (list.length) {
        const c = list[0];
        const last = sylls[sylls.length - 1];
        if (last && !last.t && lastVowel) {
          if (c in NASAL_CODA && c !== "L") {
            last.t = NASAL_CODA[c];
            list.shift();
          } else if (c === "L") {
            last.t = "\u3139";
            list.shift();
          } else if (c in STOP_CODA && SHORT.has(lastVowel)) {
            last.t = STOP_CODA[c];
            list.shift();
          } else if (c === "R") list.shift();
        }
      }
      for (const c of list) emitLone(c);
      return { onset, glide };
    };
    for (let i = 0; i < phones.length; i++) {
      const p = phones[i];
      if (!isVowel(p)) {
        pending.push(p);
        continue;
      }
      const base = p.replace("0", "");
      const unstressed = p.endsWith("0");
      let { onset, glide } = flush(pending, true);
      pending = [];
      if (onset === "NG") {
        addCoda(sylls, "\u3147");
        onset = null;
      }
      let vs = VOWEL[base].slice();
      const next = phones[i + 1];
      if (base === "AH" && unstressed && next === "L" && (i + 2 >= phones.length || !isVowel(phones[i + 2]))) vs = ["\u3161"];
      if (glide === "W") vs[0] = W_GLIDE[vs[0]] || vs[0];
      if (glide === "Y" || onset === "SH") vs[0] = Y_GLIDE[vs[0]] || vs[0];
      if (glide === "W" && base === "UW" && onset == null) vs[0] = "\u315C";
      let l = onset ? ONSET[onset] : "\u3147";
      if (onset === "L") {
        const last = sylls[sylls.length - 1];
        if (last && !last.t) last.t = "\u3139";
      }
      sylls.push({ l, v: vs[0], t: "" });
      for (let k = 1; k < vs.length; k++) sylls.push({ l: "\u3147", v: vs[k], t: "" });
      lastVowel = vs.length > 1 ? "DIPH" : base;
      if (base === "ER" && next && isVowel(next)) pending = ["R"];
    }
    flush(pending, false);
    return render(sylls);
  }
  var VOW_LETTER = { a: "AA", e: "EH", i: "IY", o: "AO", u: "UW" };
  function spellToPhones(word, english = false) {
    let w = stripMarks(word.toLowerCase().replace(/ñ/g, "ny").replace(/ß/g, "ss")).replace(/[^a-z]/g, "");
    if (english && w.length > 3 && /[^aeiou]e$/.test(w)) w = w.slice(0, -1);
    const out = [];
    const isV = (ch) => "aeiou".includes(ch);
    for (let i = 0; i < w.length; i++) {
      const c = w[i], n = w[i + 1], n2 = w[i + 2];
      if (c === n && !isV(c)) continue;
      const tri = w.substr(i, 3), di = w.substr(i, 2);
      if (tri === "sch") {
        out.push("SH");
        i += 2;
        continue;
      }
      if (tri === "tch") {
        out.push("CH");
        i += 2;
        continue;
      }
      if (di === "ch") {
        out.push("CH");
        i++;
        continue;
      }
      if (di === "sh") {
        out.push("SH");
        i++;
        continue;
      }
      if (di === "th") {
        out.push("TH");
        i++;
        continue;
      }
      if (di === "ph") {
        out.push("F");
        i++;
        continue;
      }
      if (di === "ck") {
        out.push("K");
        i++;
        continue;
      }
      if (di === "ng") {
        out.push("NG");
        i++;
        continue;
      }
      if (di === "gh") {
        out.push("G");
        i++;
        continue;
      }
      if (di === "qu") {
        out.push("K");
        if (!"ei".includes(n2 || "")) out.push("W");
        i++;
        continue;
      }
      if (english) {
        if (di === "ee" || di === "ea") {
          out.push("IY");
          i++;
          continue;
        }
        if (di === "oo") {
          out.push("UW");
          i++;
          continue;
        }
        if (di === "ou" || di === "ow") {
          out.push("AW");
          i++;
          continue;
        }
        if (di === "ay" || di === "ai") {
          out.push("EY");
          i++;
          continue;
        }
      }
      if (isV(c)) {
        out.push(VOW_LETTER[c]);
        continue;
      }
      switch (c) {
        case "c":
          out.push(n && "eiy".includes(n) ? "S" : "K");
          break;
        case "x":
          out.push("K", "S");
          break;
        case "j":
          out.push("JH");
          break;
        case "q":
          out.push("K");
          break;
        case "h":
          if (n && isV(n)) out.push("HH");
          break;
        case "y":
          out.push(n && isV(n) ? "Y" : "IY");
          break;
        case "w":
          out.push(n && isV(n) ? "W" : "UW");
          break;
        default: {
          const m = { b: "B", d: "D", f: "F", g: "G", k: "K", l: "L", m: "M", n: "N", p: "P", r: "R", s: "S", t: "T", v: "V", z: "Z" }[c];
          if (m) out.push(m);
        }
      }
    }
    return out;
  }
  function englishWord(word, lookup) {
    const key = word.toLowerCase().replace(/^'+|'+$/g, "");
    if (!key) return "";
    let phones = lookup(key);
    if (!phones && key.endsWith("'s")) {
      const b = lookup(key.slice(0, -2));
      if (b) phones = b + " Z";
    }
    if (!phones && key.endsWith("in'")) phones = lookup(key.slice(0, -1) + "g");
    const arr = phones ? phones.split(" ") : spellToPhones(key, true);
    return arpabetToHangul(arr);
  }
  function latinWord(word) {
    return arpabetToHangul(spellToPhones(word, false));
  }

  // ../../home/claude/yt-kpron/lib/japanese.js
  var VOW = { a: "\u314F", i: "\u3163", u: "\u315C", e: "\u3154", o: "\u3157" };
  var ONSETS = {
    ky: ["\u314B", "y"],
    gy: ["\u3131", "y"],
    ny: ["\u3134", "y"],
    hy: ["\u314E", "y"],
    by: ["\u3142", "y"],
    py: ["\u314D", "y"],
    my: ["\u3141", "y"],
    ry: ["\u3139", "y"],
    sh: ["\u3145", "y"],
    ch: ["\u314A", ""],
    ts: ["\u314A", ""],
    jy: ["\u3148", ""],
    dy: ["\u3137", "y"],
    ty: ["\u314C", "y"],
    sy: ["\u3145", "y"],
    zy: ["\u3148", ""],
    k: ["\u314B", ""],
    g: ["\u3131", ""],
    s: ["\u3145", ""],
    z: ["\u3148", ""],
    t: ["\u314C", ""],
    d: ["\u3137", ""],
    n: ["\u3134", ""],
    h: ["\u314E", ""],
    f: ["\u314E", "w"],
    b: ["\u3142", ""],
    p: ["\u314D", ""],
    m: ["\u3141", ""],
    r: ["\u3139", ""],
    l: ["\u3139", ""],
    j: ["\u3148", ""],
    y: ["\u3147", "y"],
    w: ["\u3147", "w"],
    v: ["\u3142", ""],
    c: ["\u314B", ""]
  };
  function romajiWord(word) {
    const w = stripMarks(word.toLowerCase()).replace(/[^a-z']/g, "");
    const sylls = [];
    let i = 0;
    while (i < w.length) {
      const c = w[i];
      if (c === "'" || c === "-") {
        i++;
        continue;
      }
      if (c in VOW) {
        sylls.push({ l: "\u3147", v: VOW[c], t: "" });
        i++;
        continue;
      }
      const next = w[i + 1];
      if (c === "n" && (next === void 0 || next === "'" || !(next in VOW || next === "y"))) {
        addCoda(sylls, "\u3134");
        i++;
        continue;
      }
      if (c === "m" && next && "bpm".includes(next)) {
        addCoda(sylls, "\u3134");
        i++;
        continue;
      }
      if (next === c && c !== "n" || c === "t" && w.substr(i + 1, 2) === "ch") {
        addCoda(sylls, "\u3145");
        i++;
        continue;
      }
      let key = w.substr(i, 2) in ONSETS ? w.substr(i, 2) : c in ONSETS ? c : null;
      if (!key) {
        i++;
        continue;
      }
      const after = w[i + key.length];
      if (!(after in VOW)) {
        sylls.push({ l: ONSETS[key][0], v: key === "ch" || key === "sh" || key === "j" ? "\u3163" : "\u3161", t: "" });
        i += key.length;
        continue;
      }
      const [l, glide] = ONSETS[key];
      let v = VOW[after];
      if (after === "u" && ["s", "z", "ts"].includes(key)) v = "\u3161";
      else if (glide === "y") v = key === "sh" && after === "e" ? "\u3156" : Y_GLIDE[v];
      else if (glide === "w") v = key === "w" && after === "o" ? "\u3157" : W_GLIDE[v];
      sylls.push({ l, v, t: "" });
      i += key.length + 1;
    }
    return render(sylls);
  }
  var KANA = {
    \u3042: "a",
    \u3044: "i",
    \u3046: "u",
    \u3048: "e",
    \u304A: "o",
    \u304B: "ka",
    \u304D: "ki",
    \u304F: "ku",
    \u3051: "ke",
    \u3053: "ko",
    \u3055: "sa",
    \u3057: "shi",
    \u3059: "su",
    \u305B: "se",
    \u305D: "so",
    \u305F: "ta",
    \u3061: "chi",
    \u3064: "tsu",
    \u3066: "te",
    \u3068: "to",
    \u306A: "na",
    \u306B: "ni",
    \u306C: "nu",
    \u306D: "ne",
    \u306E: "no",
    \u306F: "ha",
    \u3072: "hi",
    \u3075: "fu",
    \u3078: "he",
    \u307B: "ho",
    \u307E: "ma",
    \u307F: "mi",
    \u3080: "mu",
    \u3081: "me",
    \u3082: "mo",
    \u3084: "ya",
    \u3086: "yu",
    \u3088: "yo",
    \u3089: "ra",
    \u308A: "ri",
    \u308B: "ru",
    \u308C: "re",
    \u308D: "ro",
    \u308F: "wa",
    \u3090: "i",
    \u3091: "e",
    \u3092: "o",
    \u3093: "n'",
    \u304C: "ga",
    \u304E: "gi",
    \u3050: "gu",
    \u3052: "ge",
    \u3054: "go",
    \u3056: "za",
    \u3058: "ji",
    \u305A: "zu",
    \u305C: "ze",
    \u305E: "zo",
    \u3060: "da",
    \u3062: "ji",
    \u3065: "zu",
    \u3067: "de",
    \u3069: "do",
    \u3070: "ba",
    \u3073: "bi",
    \u3076: "bu",
    \u3079: "be",
    \u307C: "bo",
    \u3071: "pa",
    \u3074: "pi",
    \u3077: "pu",
    \u307A: "pe",
    \u307D: "po",
    \u3094: "vu",
    \u3041: "a",
    \u3043: "i",
    \u3045: "u",
    \u3047: "e",
    \u3049: "o",
    \u308E: "wa"
  };
  var SMALL_Y = { \u3083: "ya", \u3085: "yu", \u3087: "yo" };
  function kanaToRomaji(text) {
    const s = text.replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 96));
    let out = "";
    let sokuon = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\u3063") {
        sokuon = true;
        continue;
      }
      if (ch === "\u30FC") continue;
      let r = KANA[ch];
      if (r === void 0) {
        out += /[　-〿＀-￯\s]/.test(ch) ? " " : ch;
        sokuon = false;
        continue;
      }
      const nx = s[i + 1];
      if (nx in SMALL_Y && /i$/.test(r)) {
        const base = r.slice(0, -1);
        const y = SMALL_Y[nx];
        r = ["sh", "ch", "j"].includes(base) ? base + y.slice(1) : base + y;
        i++;
      } else if (nx && "\u3041\u3043\u3045\u3047\u3049".includes(nx) && /u$/.test(r)) {
        r = r.slice(0, -1).replace(/^$/, "w") + KANA[nx];
        i++;
      }
      if (sokuon) {
        r = (r.startsWith("ch") ? "t" : r[0]) + r;
        sokuon = false;
      }
      out += r;
    }
    return out;
  }

  // ../../home/claude/yt-kpron/lib/chinese.js
  var INITIALS = {
    b: "\u3142",
    p: "\u314D",
    m: "\u3141",
    f: "\u314D",
    d: "\u3137",
    t: "\u314C",
    n: "\u3134",
    l: "\u3139",
    g: "\u3131",
    k: "\u314B",
    h: "\u314E",
    j: "\u3148",
    q: "\u314A",
    x: "\u3145",
    zh: "\u3148",
    ch: "\u314A",
    sh: "\u3145",
    r: "\u3139",
    z: "\u3149",
    c: "\u314A",
    s: "\u3146"
  };
  var FINALS = {
    a: [["\u314F"]],
    o: [["\u3157"]],
    e: [["\u3153"]],
    ai: [["\u314F"], ["\u3163"]],
    ei: [["\u3154"], ["\u3163"]],
    ao: [["\u314F"], ["\u3157"]],
    ou: [["\u3153"], ["\u315C"]],
    an: [["\u314F", "\u3134"]],
    en: [["\u3153", "\u3134"]],
    ang: [["\u314F", "\u3147"]],
    eng: [["\u3153", "\u3147"]],
    ong: [["\u3157", "\u3147"]],
    er: [["\u3153", "\u3139"]],
    i: [["\u3163"]],
    ia: [["\u3151"]],
    ie: [["\u3156"]],
    iao: [["\u3151"], ["\u3157"]],
    iu: [["\u3160"]],
    ian: [["\u3156", "\u3134"]],
    in: [["\u3163", "\u3134"]],
    iang: [["\u3151", "\u3147"]],
    ing: [["\u3163", "\u3147"]],
    iong: [["\u3160", "\u3147"]],
    u: [["\u315C"]],
    ua: [["\u3158"]],
    uo: [["\u315D"]],
    uai: [["\u3158"], ["\u3163"]],
    ui: [["\u315C"], ["\u3163"]],
    uan: [["\u3158", "\u3134"]],
    un: [["\u315C", "\u3134"]],
    uang: [["\u3158", "\u3147"]],
    ueng: [["\u315D", "\u3147"]],
    v: [["\u315F"]],
    ve: [["\u315E"]],
    van: [["\u315F"], ["\u314F", "\u3134"]],
    vn: [["\u315F", "\u3134"]]
  };
  var ZERO = {
    yi: "i",
    ya: "ia",
    ye: "ie",
    yao: "iao",
    you: "iu",
    yan: "ian",
    yin: "in",
    yang: "iang",
    ying: "ing",
    yong: "iong",
    yu: "v",
    yue: "ve",
    yuan: "van",
    yun: "vn",
    wu: "u",
    wa: "ua",
    wo: "uo",
    wai: "uai",
    wang: "uang",
    weng: "ueng"
  };
  var ZERO_SPECIAL = { wei: [["\u315E"], ["\u3163"]], wan: [["\u3158", "\u3134"]], wen: [["\u315D", "\u3134"]] };
  var PLAIN_ZERO = ["a", "o", "e", "ai", "ei", "ao", "ou", "an", "en", "ang", "eng", "er"];
  function syllable(s) {
    if (ZERO_SPECIAL[s]) return ZERO_SPECIAL[s].map(([v, t]) => ({ l: "\u3147", v, t: t || "" }));
    if (ZERO[s]) return build("", ZERO[s]);
    if (PLAIN_ZERO.includes(s)) return build("", s);
    const ini = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcs])/.exec(s);
    if (!ini) return null;
    let fin = s.slice(ini[1].length);
    if ("jqx".includes(ini[1]) && fin[0] === "u") fin = "v" + fin.slice(1);
    if (["zh", "ch", "sh", "r", "z", "c", "s"].includes(ini[1]) && fin === "i") {
      return [{ l: INITIALS[ini[1]], v: "\u3161", t: "" }];
    }
    return build(ini[1], fin);
  }
  function build(ini, fin) {
    const f = FINALS[fin];
    if (!f) return null;
    return f.map(([v, t], k) => {
      let vv = v;
      if (k === 0 && ["j", "q", "zh", "ch", "sh"].includes(ini)) vv = DEPALATAL[v] || v;
      return { l: k === 0 && ini ? INITIALS[ini] : "\u3147", v: vv, t: t || "" };
    });
  }
  function split(word, memo = /* @__PURE__ */ new Map()) {
    if (word === "") return [];
    if (memo.has(word)) return memo.get(word);
    let res = null;
    for (let len = Math.min(6, word.length); len >= 1 && !res; len--) {
      const head = word.slice(0, len);
      const sy = syllable(head);
      if (!sy) continue;
      const rest = split(word.slice(len), memo);
      if (rest) res = [sy, ...rest];
    }
    memo.set(word, res);
    return res;
  }
  function normalizePinyin(s) {
    return s.normalize("NFD").replace(/ü/g, "v").replace(/[̀-ͯ]/g, "").toLowerCase();
  }
  function pinyinWord(word) {
    const parts = normalizePinyin(word).split("'").filter(Boolean);
    let out = "";
    for (const p of parts) {
      const sy = split(p.replace(/[^a-z]/g, ""));
      if (!sy) return null;
      out += sy.map(render).join("");
    }
    return out;
  }

  // ../../home/claude/yt-kpron/lib/convert.js
  var RE_KANA = /[぀-ヿㇰ-ㇿ]/;
  var RE_HAN = /[㐀-鿿豈-﫿]/;
  var RE_HANGUL = /[가-힣ㄱ-ㆎ]/;
  var RE_LATIN = /[A-Za-zÀ-ɏ]/;
  var TOKEN = /[A-Za-zÀ-ɏ']+|[^A-Za-zÀ-ɏ'\s]+/g;
  function detectScript(text) {
    if (RE_KANA.test(text)) return "ja";
    if (RE_HAN.test(text)) return "zh";
    if (RE_HANGUL.test(text)) return "ko";
    if (RE_LATIN.test(text)) return "latin";
    return "other";
  }
  function latinWordsIn(text) {
    return new Set((text.match(/[A-Za-z']+/g) || []).map((w) => w.toLowerCase()));
  }
  function mapTokens(src, fn) {
    return (src.match(TOKEN) || []).map((tok) => RE_LATIN.test(tok) ? fn(tok) : tok.replace(/[♪♫]/g, "").trim()).filter(Boolean).join(" ").replace(/\s+([,.!?、。！？])/g, "$1").trim();
  }
  function pronounce(text, g, lookup) {
    const script = detectScript(text);
    const lang = g && g.lang || "";
    const roman = g && g.roman ? g.roman : "";
    const eng = (w) => englishWord(w, lookup);
    if (script === "ko") {
      if (!RE_LATIN.test(text)) return "";
      return mapTokens(text, (w) => /^[A-Za-z']+$/.test(w) ? eng(w) : latinWord(w));
    }
    if (script === "ja" || script === "zh" && lang.startsWith("ja")) {
      const keep = latinWordsIn(text);
      const src = roman || (RE_HAN.test(text) ? "" : kanaToRomaji(text));
      if (!src) return "";
      return mapTokens(src, (w) => keep.has(w.toLowerCase()) ? eng(w) : romajiWord(w));
    }
    if (script === "zh") {
      if (!roman) return "";
      const keep = latinWordsIn(text);
      return mapTokens(roman, (w) => keep.has(w.toLowerCase()) ? eng(w) : pinyinWord(w) ?? latinWord(w));
    }
    if (script === "latin") {
      const isEnglish = !lang || lang === "en" || lang === "und";
      return mapTokens(text, isEnglish ? eng : latinWord);
    }
    if (!roman) return "";
    return mapTokens(roman, latinWord);
  }

  // ../../home/claude/yt-kpron/lib/lyrics.js
  var RE_HANGUL2 = /[가-힣ㄱ-ㆎ]/;
  var RE_CJK = /[぀-ヿ㐀-鿿豈-﫿]/;
  var NOISE = /(cover|covered|커버|歌ってみた|불러\s*보았다|불러봤|mv|m\/v|official|music\s*video|lyrics?|가사|자막|번역|발음|full\s*ver|video|live|라이브|acoustic|piano|ver\.)/i;
  var OPEN = "([\uFF08\u3010\u3014{\uFF3B";
  var CLOSE = ")]\uFF09\u3011\u3015}\uFF3D";
  var QUOTES = /[「『“"]([^」』”"]{1,80})[」』”"]/g;
  function chunksOf(title) {
    const groups = [];
    let outside = "";
    let depth = 0, buf = "";
    for (const ch of title) {
      if (OPEN.includes(ch)) {
        if (depth === 0) {
          outside += " \0 ";
          buf = "";
        } else buf += ch;
        depth++;
        continue;
      }
      if (CLOSE.includes(ch) && depth > 0) {
        depth--;
        if (depth === 0) groups.push(buf);
        else buf += ch;
        continue;
      }
      if (depth > 0) buf += ch;
      else outside += ch;
    }
    if (depth > 0 && buf) groups.push(buf);
    const SEP = /\s+\/\s*|\s*\/\s+|\s*[|｜ㅣ×]\s*|\s+[-–—:]\s+|\s+[-–—]|[-–—]\s+|\s*[:：]\s+|\s+l\s+|\s+x\s+/i;
    const pieces = [];
    for (const seg of outside.split(/\u0000/)) for (const p of seg.split(SEP)) pieces.push({ text: p, inBracket: false });
    for (const g of groups) for (const p of g.split(SEP)) pieces.push({ text: p, inBracket: true });
    return pieces.map((p) => ({ ...p, text: p.text.replace(/[「」『』“”"]/g, " ").replace(/\s+/g, " ").trim() })).filter((p) => p.text);
  }
  function foreignPart(s) {
    s = s.replace(/[(（][^)）]*[\uac00-\ud7a3][^)）]*[)）]/g, " ");
    return s.split(/\s+/).filter((w) => !RE_HANGUL2.test(w)).join(" ").trim();
  }
  var okQuery = (s) => s.length >= 2 || RE_CJK.test(s);
  function analyzeTitle(rawTitle, channel = "") {
    const title = String(rawTitle || "").replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube\s*$/i, "").trim();
    const ch = String(channel || "").toLowerCase();
    const chWords = new Set(ch.split(/\s+/).filter((w) => w.length >= 2));
    const isSinger = (t) => {
      const low = t.toLowerCase();
      if (ch && (ch.includes(low) || low.includes(ch))) return true;
      const ws = low.split(/\s+/).filter(Boolean);
      return ws.length > 0 && ws.every((w) => chWords.has(w));
    };
    const quoted = [...title.matchAll(QUOTES)].map((m) => m[1].trim()).filter(Boolean);
    const terms = [];
    const korean = [];
    for (const piece of chunksOf(title)) {
      let t = piece.text;
      if (NOISE.test(t)) {
        t = t.replace(new RegExp(NOISE.source, "gi"), " ").replace(/\s+/g, " ").trim();
        if (!t || isSinger(t) || !piece.inBracket) continue;
      }
      if (!t || isSinger(t)) continue;
      const f = foreignPart(t);
      if (f && okQuery(f)) terms.push(f);
      else if (RE_HANGUL2.test(t)) korean.push(t);
    }
    for (const q of quoted) if (!terms.includes(q)) terms.unshift(q);
    const uniqTerms = [...new Set(terms)].slice(0, 4);
    const queries = [];
    const cjk = uniqTerms.filter((t) => RE_CJK.test(t));
    const latin = uniqTerms.filter((t) => !RE_CJK.test(t));
    const ordered = [...cjk, ...latin];
    const pair = (a, b) => a && b && !a.includes(b) && !b.includes(a) && queries.push(`${a} ${b}`);
    pair(ordered[0], ordered[1]);
    pair(ordered[0], ordered[2]);
    for (const t of ordered) queries.push(t);
    const seen = /* @__PURE__ */ new Set();
    return {
      queries: queries.filter((q) => okQuery(q) && !seen.has(q.toLowerCase()) && seen.add(q.toLowerCase())).slice(0, 5),
      korean: [...new Set(korean)].slice(0, 3),
      terms: uniqTerms
    };
  }
  function parseLrc(synced) {
    const out = [];
    for (const line of String(synced || "").split("\n")) {
      const stamps = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      const text = line.replace(/\[[^\]]*\]/g, "").trim();
      if (!stamps.length || !text) continue;
      for (const s of stamps) out.push({ t: Number(s[1]) * 60 + Number(s[2]), text });
    }
    return out.sort((a, b) => a.t - b.t);
  }
  function hangulRatio(s) {
    const letters = s.match(/[\p{L}]/gu) || [];
    if (!letters.length) return 0;
    return (s.match(/[가-힣]/g) || []).length / letters.length;
  }
  var squash = (s) => String(s || "").toLowerCase().normalize("NFKC").replace(/[\s・·.,'’!?！？、。~〜\-–_()（）\[\]]/g, "");
  function pickBest(results, { title = "", duration = 0, terms = [] } = {}) {
    const hay = [squash(title), ...terms.map(squash)].filter(Boolean);
    let best = null, bestScore = -Infinity;
    for (const r of results) {
      const lyr = r.syncedLyrics || r.plainLyrics;
      if (!lyr || r.instrumental) continue;
      const allLines = String(lyr).split("\n").map((l) => l.replace(/\[[^\]]*\]/g, "").trim()).filter(Boolean);
      const foreignLines = allLines.filter((l) => !/[\uac00-\ud7a3]/.test(l));
      if (hangulRatio(lyr) > 0.3 && foreignLines.length < allLines.length * 0.3) continue;
      const artist = squash(r.artistName);
      const artistWords = String(r.artistName || "").split(/[,、&×x]|\bfeat\.?|\bft\.?/i).map(squash).filter(Boolean);
      const isArtistish = (x) => x === artist || artist && artist.includes(x) || artistWords.some((w) => w && (w === x || x.includes(w) || w.includes(x)));
      const segs = String(r.trackName || "").replace(/[(（[]?\s*(feat|ft)\.?\s[^)）\]]*[)）\]]?/gi, " ").split(/\s[-–]\s|[(（]|\s\/\s|[：|｜]/).map(squash).filter((x) => x && !isArtistish(x) && !/^(musicvideo|mv|officialvideo|lyricvideo)$/.test(x));
      const hayNoArtist = hay.filter((h) => !isArtistish(h));
      const trackHit = segs.some((track) => hay.some((h) => h.includes(track)) || hayNoArtist.some((h) => h.length >= 2 && track.includes(h) && h.length >= track.length * 0.6));
      const artistHit = artist.length > 0 && hay.some((h) => h.includes(artist) || artist.includes(h) && h.length >= 2);
      if (!trackHit) continue;
      let score = 2;
      if (artistHit) score += 1;
      if (r.syncedLyrics) score += 1.5;
      if (/[\uac00-\ud7a3]/.test(String(r.trackName || "")) && !r.syncedLyrics) score -= 1;
      if (duration && r.duration) score -= Math.min(2, Math.abs(duration - r.duration) / 40);
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    return best;
  }
  function koSimilarity(a, b) {
    const g = (t) => {
      const n = String(t).replace(/[^\uac00-\ud7a3]/g, "");
      const m = /* @__PURE__ */ new Map();
      for (let i = 0; i < n.length; i++) {
        m.set(n[i], (m.get(n[i]) || 0) + 1);
        if (i + 1 < n.length) m.set(n.slice(i, i + 2), (m.get(n.slice(i, i + 2)) || 0) + 1);
      }
      return m;
    };
    const A = g(a), B = g(b);
    let x = 0, sa = 0, sb = 0;
    for (const v of A.values()) sa += v;
    for (const v of B.values()) sb += v;
    for (const [k, v] of A) if (B.has(k)) x += Math.min(v, B.get(k));
    return sa + sb ? 2 * x / (sa + sb) : 0;
  }
  async function searchLrclib(q, fetchImpl = fetch) {
    const url = "https://lrclib.net/api/search?q=" + encodeURIComponent(q);
    const opts = { headers: { "Lrclib-Client": "yt-kpron/1.2.0" } };
    const timed = async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8e3);
      try {
        return await fetchImpl(url, { ...opts, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
    };
    let res = await timed();
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1500));
      res = await timed();
    }
    if (!res.ok) throw new Error("lrclib " + res.status);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  // ../../home/claude/yt-kpron/background.js
  var dictPromise = null;
  function loadDict() {
    if (!dictPromise) {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 2e4);
      dictPromise = fetch(chrome.runtime.getURL("data/cmudict.txt"), { signal: ctrl.signal }).then((r) => r.text()).then((txt) => {
        const map = /* @__PURE__ */ new Map();
        for (const line of txt.split("\n")) {
          const i = line.indexOf(" ");
          if (i > 0) map.set(line.slice(0, i), line.slice(i + 1));
        }
        return map;
      }).catch((e) => {
        dictPromise = null;
        throw e;
      });
    }
    return dictPromise;
  }
  var cache = /* @__PURE__ */ new Map();
  var CACHE_MAX = 2e3;
  function remember(key, val) {
    cache.set(key, val);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  async function google(text, sl = "auto") {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=ko&dt=t&dt=rm&q=` + encodeURIComponent(text);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5e3);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      let translation = "";
      let roman = "";
      for (const seg of Array.isArray(data) && Array.isArray(data[0]) ? data[0] : []) {
        if (!Array.isArray(seg)) continue;
        if (typeof seg[0] === "string") translation += seg[0];
        else if (seg[0] == null && typeof seg[3] === "string") roman += (roman ? " " : "") + seg[3];
      }
      const lang = typeof data[2] === "string" ? data[2] : "";
      return { lang, roman: roman.trim(), translation: translation.trim() };
    } finally {
      clearTimeout(timer);
    }
  }
  async function translateTo(text, tl) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=` + encodeURIComponent(text);
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    return (data[0] || []).map((seg) => typeof seg[0] === "string" ? seg[0] : "").join("").trim();
  }
  async function convert(text, hint = "") {
    if (hint && !/[\u3040-\u30ff\u3400-\u9fff]/.test(text)) hint = "";
    const key = (hint ? hint + "|" : "") + text;
    if (cache.has(key)) return cache.get(key);
    const script = detectScript(text);
    let g = null;
    if (script !== "ko") {
      try {
        g = await google(text, hint || "auto");
        if (hint && g && !g.lang) g.lang = hint;
      } catch (e) {
        g = null;
      }
    }
    let lookup = () => void 0;
    if (/[A-Za-z]/.test(text) || g && g.roman) {
      try {
        const dict = await loadDict();
        lookup = (w) => dict.get(w);
      } catch (e) {
      }
    }
    let pron = "";
    try {
      pron = pronounce(text, g, lookup);
    } catch (e) {
      pron = "";
    }
    const lang = g && g.lang || script;
    const translation = g && g.translation && (hint || !lang.startsWith("ko")) && g.translation !== text ? g.translation : "";
    const result = { pron, translation, lang, ok: !!g };
    if (g || script === "ko") remember(key, result);
    return result;
  }
  var LYR_VER = "v7";
  var lyricsJobs = /* @__PURE__ */ new Map();
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }
  async function buildLyrics({ videoId, title, channel, duration }) {
    const key = `lyr:${LYR_VER}:${videoId}`;
    const stored = (await chrome.storage.local.get(key))[key];
    if (stored && (stored.lines || stored.manual || Date.now() - stored.at < 6 * 3600 * 1e3)) return stored.lines ? stored : null;
    const info = analyzeTitle(title, channel);
    const seen = /* @__PURE__ */ new Map();
    let best = null;
    const terms = [...info.terms];
    let searched = 0;
    const tryQueries = async (queries) => {
      for (const q of queries) {
        try {
          for (const r of await searchLrclib(q)) if (!seen.has(r.id)) seen.set(r.id, r);
          searched++;
        } catch (e) {
        }
        best = pickBest([...seen.values()], { title, duration, terms });
        if (best && best.syncedLyrics) return;
      }
    };
    await tryQueries(info.queries);
    let weak = false;
    if (!best && info.korean.length) {
      weak = true;
      const translated = [];
      for (const k of info.korean) {
        try {
          const t = await translateTo(k, "ja");
          if (t && t !== k) translated.push(t);
        } catch (e) {
        }
      }
      terms.push(...translated);
      const latin = info.terms.filter((t) => !/[\u3040-\u9fff]/.test(t));
      const qs = [];
      for (const t of translated) {
        for (const o of [...translated.filter((x) => x !== t), ...latin]) qs.push(`${t} ${o}`);
        qs.push(t);
      }
      await tryQueries([...new Set(qs)].slice(0, 6));
    }
    if (!best && info.korean.length) {
      const artists = info.terms.filter((t) => t.length >= 2).slice(0, 2);
      const pool = /* @__PURE__ */ new Map();
      for (const a of artists) {
        try {
          for (const r of await searchLrclib(a)) if ((r.syncedLyrics || r.plainLyrics) && !r.instrumental) pool.set(r.id, r);
          searched++;
        } catch (e) {
        }
      }
      const names = [...new Set([...pool.values()].map((r) => String(r.trackName || "").split(/\s[-–]\s|[(（]/)[0].trim()).filter(Boolean))].slice(0, 25);
      let bestName = null, bestSim = 0;
      await mapLimit(names, 4, async (n) => {
        let ko = "";
        try {
          ko = await translateTo(n, "ko");
        } catch (e) {
          return;
        }
        for (const k of info.korean) {
          const sim = koSimilarity(ko, k);
          if (sim > bestSim) {
            bestSim = sim;
            bestName = n;
          }
        }
      });
      if (bestName && bestSim >= 0.4) {
        const same = [...pool.values()].filter((r) => String(r.trackName || "").startsWith(bestName));
        best = pickBest(same, { title: title + " " + bestName, duration, terms: [...terms, bestName] });
        if (best) weak = true;
      }
    }
    if (!best) {
      if (searched) await chrome.storage.local.set({ [key]: { none: true, at: Date.now() } });
      return null;
    }
    const pkg = await buildPkg(best);
    if (!pkg) return null;
    if (weak) pkg.weak = true;
    await chrome.storage.local.set({ [key]: pkg });
    return pkg;
  }
  async function buildPkg(rec, { manual = false } = {}) {
    let raw = rec.syncedLyrics ? parseLrc(rec.syncedLyrics) : [];
    if (!raw.length) raw = String(rec.plainLyrics || "").split("\n").map((t) => ({ t: null, text: t.trim() })).filter((l) => l.text);
    const hasHangul = (t) => /[\uac00-\ud7a3]/.test(t);
    const foreign = raw.filter((l) => !hasHangul(l.text));
    if (foreign.length && foreign.length < raw.length && foreign.length >= raw.length * 0.3) raw = foreign;
    raw = raw.slice(0, 150);
    if (!raw.length) return null;
    const hint = raw.some((l) => /[\u3040-\u30ff]/.test(l.text)) ? "ja" : "";
    const uniq = [...new Set(raw.map((l) => l.text))];
    const conv = /* @__PURE__ */ new Map();
    await mapLimit(uniq, 4, async (text) => conv.set(text, await convert(text, hint)));
    const lines = raw.map((l) => {
      const c = conv.get(l.text) || {};
      return { t: l.t, text: l.text, pron: c.pron || "", ko: c.translation || "" };
    });
    if (![...conv.values()].some((c) => c && c.ok)) return null;
    const all = raw.map((l) => l.text).join("\n");
    const lang = /[\u3040-\u30ff]/.test(all) ? "ja" : /[\u3400-\u9fff]/.test(all) ? "zh" : /[\uac00-\ud7a3]/.test(all) ? "ko" : "latin";
    return {
      id: rec.id,
      track: rec.trackName,
      artist: rec.artistName,
      duration: Number(rec.duration) || 0,
      synced: !!rec.syncedLyrics,
      manual,
      lang,
      lines,
      at: Date.now()
    };
  }
  async function searchSongs({ query, title, channel }) {
    const queries = query ? [query] : analyzeTitle(title, channel).queries.slice(0, 3);
    const seen = /* @__PURE__ */ new Map();
    for (const q of queries) {
      try {
        for (const r of await searchLrclib(q)) if (!seen.has(r.id) && (r.syncedLyrics || r.plainLyrics) && !r.instrumental) seen.set(r.id, r);
      } catch (e) {
      }
      if (seen.size >= 8) break;
    }
    const results = [...seen.values()].sort((a, b) => (b.syncedLyrics ? 1 : 0) - (a.syncedLyrics ? 1 : 0)).slice(0, 12).map((r) => ({ id: r.id, track: r.trackName, artist: r.artistName, album: r.albumName || "", duration: Math.round(Number(r.duration) || 0), synced: !!r.syncedLyrics }));
    return { query: queries[0] || "", results };
  }
  async function setLyrics({ videoId, id }) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1e4);
    const res = await fetch("https://lrclib.net/api/get/" + encodeURIComponent(id), { headers: { "Lrclib-Client": "yt-kpron/2.1" }, signal: ctrl.signal }).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error("lrclib " + res.status);
    const pkg = await buildPkg(await res.json(), { manual: true });
    if (!pkg) return null;
    await chrome.storage.local.set({ [`lyr:${LYR_VER}:${videoId}`]: pkg });
    return pkg;
  }
  async function clearLyrics({ videoId }) {
    await chrome.storage.local.set({ [`lyr:${LYR_VER}:${videoId}`]: { none: true, manual: true, at: Date.now() } });
  }
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "lyrics" && msg.videoId) {
      let job = lyricsJobs.get(msg.videoId);
      if (!job) {
        job = buildLyrics(msg).catch(() => null).finally(() => setTimeout(() => lyricsJobs.delete(msg.videoId), 1e3));
        lyricsJobs.set(msg.videoId, job);
      }
      job.then((pkg) => sendResponse({ pkg }), () => sendResponse({ pkg: null }));
      return true;
    }
    if (msg && msg.type === "search") {
      searchSongs(msg).then(sendResponse, () => sendResponse({ query: msg.query || "", results: [], error: true }));
      return true;
    }
    if (msg && msg.type === "setLyrics" && msg.videoId && msg.id) {
      setLyrics(msg).then((pkg) => sendResponse({ pkg }), () => sendResponse({ pkg: null, error: true }));
      return true;
    }
    if (msg && msg.type === "clearLyrics" && msg.videoId) {
      clearLyrics(msg).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    }
    if (msg && msg.type === "convert" && typeof msg.text === "string") {
      convert(msg.text.slice(0, 500), typeof msg.hint === "string" ? msg.hint.slice(0, 10) : "").then(sendResponse, () => sendResponse({ pron: "", translation: "", lang: "" }));
      return true;
    }
    return false;
  });
})();
