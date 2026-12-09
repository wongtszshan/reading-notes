/* =========================================================
   Dog-Ear 折角 · English module
   Daily English → Chinese translation practice.

   Flow: sentence pool → daily draw → tap unknown words →
         find the main clause → own translation →
         copy coach prompt to an external AI → paste the
         summary JSON back → save as a learning card → review.

   Data (GitHub, through the same Cloudflare Worker):
     data/english/pool.json            sentences waiting to be practised
     data/english/index.json           list of practice entries
     data/english/vocab.json           vocabulary with review schedule
     data/english/entries/<id>.json    one practice entry per file

   Dictionary: ./dict/<letter>.json, trimmed from ECDICT (MIT).
   ========================================================= */
(() => {
  "use strict";

  const D = window.DogEar;
  if (!D) return;

  const PATHS = {
    pool: "data/english/pool.json",
    index: "data/english/index.json",
    vocab: "data/english/vocab.json",
    entry: (id) => "data/english/entries/" + id + ".json",
    books: "data/english/bookworms.json",
  };
  const BW = window.DogEarBookworms || { levels: [] };
  const BW_LEVEL_KEY = "dogear-bookworms-level";
  const DAILY_KEY = "dogear-daily-count";
  const INTERVALS = [1, 2, 4, 7, 15, 30, 60];
  const esc = D.esc;
  const $ = (id) => document.getElementById(id);

  const state = {
    loaded: false,
    loading: false,
    error: "",
    workerOutdated: false,
    pool: [],
    entries: [],
    vocab: [],
    tab: "today",
    shuffle: 0,
    current: null,
    dirty: false,
    review: null,
    vocabSearch: "",
    root: null,
    // Oxford Bookworms reading checklist (书虫打卡)
    books: null,
    booksLoading: false,
    booksError: "",
    booksOutdated: false,
    booksSaving: Promise.resolve(),
  };

  /* ---------------------------------------------------------
     Small helpers
     --------------------------------------------------------- */

  function today() {
    const d = new Date();
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }

  function addDays(dayString, n) {
    const d = new Date(dayString + "T00:00:00");
    d.setDate(d.getDate() + n);
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }

  function localDay(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }

  function dailyCount() {
    try {
      const n = Number(localStorage.getItem(DAILY_KEY));
      if ([1, 2, 3, 5].includes(n)) return n;
    } catch {}
    return 3;
  }

  // Deterministic shuffle so "today's sentences" stay the same all day.
  function seededShuffle(list, seedText) {
    let h = 2166136261;
    for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    const rand = () => {
      h += 0x6d2b79f5;
      let t = h;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function shortText(text, max = 140) {
    const t = String(text || "")
      .replace(/\s+/g, " ")
      .trim();
    return t.length > max ? t.slice(0, max) + "…" : t;
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  function googleUrl(text) {
    return "https://translate.google.com/?sl=en&tl=zh-CN&op=translate&text=" + encodeURIComponent(text);
  }

  function speak(text) {
    if (!("speechSynthesis" in window)) return D.msg("这个浏览器不支持朗读", true);
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.rate = 0.9;
    const voice = speechSynthesis.getVoices().find((v) => /^en(-|_)US/i.test(v.lang));
    if (voice) u.voice = voice;
    speechSynthesis.speak(u);
  }

  function streak() {
    const days = new Set(state.entries.map((e) => localDay(e.createdAt)));
    let day = today();
    if (!days.has(day)) day = addDays(day, -1);
    let n = 0;
    while (days.has(day)) {
      n++;
      day = addDays(day, -1);
    }
    return n;
  }

  function dueWords() {
    const t = today();
    return state.vocab.filter((w) => (w.due || t) <= t);
  }

  /* ---------------------------------------------------------
     Dictionary (offline, lazy-loaded by first letter)
     --------------------------------------------------------- */

  const dictCache = {};

  async function dictLetter(letter) {
    if (!/^[a-z]$/.test(letter)) return {};
    if (!dictCache[letter]) {
      dictCache[letter] = fetch("./dict/" + letter + ".json")
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
    }
    return dictCache[letter];
  }

  async function dictGet(key) {
    const data = await dictLetter(key[0]);
    let val = data[key];
    if (typeof val === "string" && val.startsWith("=")) {
      const lemma = val.slice(1);
      const lemmaData = await dictLetter(lemma[0]);
      return lemmaData[lemma] ? { word: lemma, val: lemmaData[lemma] } : null;
    }
    return val ? { word: key, val } : null;
  }

  function candidates(word) {
    const w = word
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/'s$/, "")
      .replace(/^'+|'+$/g, "");
    const list = [w];
    const add = (x) => x && x.length > 1 && !list.includes(x) && list.push(x);
    if (w.endsWith("ies")) add(w.slice(0, -3) + "y");
    if (w.endsWith("es")) add(w.slice(0, -2));
    if (w.endsWith("s")) add(w.slice(0, -1));
    if (w.endsWith("ied")) add(w.slice(0, -3) + "y");
    if (w.endsWith("ed")) {
      add(w.slice(0, -2));
      add(w.slice(0, -1));
      if (/(.)\1ed$/.test(w)) add(w.slice(0, -3));
    }
    if (w.endsWith("ing")) {
      add(w.slice(0, -3));
      add(w.slice(0, -3) + "e");
      if (/(.)\1ing$/.test(w)) add(w.slice(0, -4));
    }
    if (w.endsWith("ly")) add(w.slice(0, -2));
    if (w.includes("-")) add(w.split("-").pop());
    return list;
  }

  async function lookup(word) {
    for (const key of candidates(word)) {
      const hit = await dictGet(key);
      if (hit) return { word: hit.word, phonetic: hit.val[0] || "", zh: hit.val[1] || "" };
    }
    return null;
  }

  /* ---------------------------------------------------------
     Data loading & saving
     --------------------------------------------------------- */

  async function readList(path, key) {
    const data = await D.read(path);
    return Array.isArray(data?.[key]) ? data[key] : [];
  }

  async function loadAll() {
    state.loading = true;
    state.error = "";
    state.workerOutdated = false;
    try {
      const [pool, entries, vocab] = await Promise.all([
        readList(PATHS.pool, "items"),
        readList(PATHS.index, "entries"),
        readList(PATHS.vocab, "words"),
      ]);
      state.pool = pool;
      state.entries = entries;
      state.vocab = vocab;
      state.loaded = true;
      // The reading checklist loads on its own so a missing Worker rule never blocks practice.
      if (state.books === null && !state.booksLoading) loadBooks().then(() => render());
    } catch (err) {
      state.error = err.message;
      state.workerOutdated = /Invalid path/i.test(err.message);
    } finally {
      state.loading = false;
    }
  }

  // Read the latest copy, apply a change, then write it back.
  async function update(path, key, change) {
    const latest = await readList(path, key);
    const next = change(latest);
    await D.write(path, { version: 1, [key]: next });
    return next;
  }

  async function addToPool(text, source, url) {
    const item = { id: D.uid(), text, source, url, addedAt: D.now() };
    state.pool = await update(PATHS.pool, "items", (items) => [...items, item]);
    return item;
  }

  async function removeFromPool(id) {
    state.pool = await update(PATHS.pool, "items", (items) => items.filter((x) => x.id !== id));
  }

  function indexRecord(e) {
    return {
      id: e.id,
      text: shortText(e.text, 300),
      source: e.source || "",
      status: e.status,
      reference: e.final?.reference || "",
      wordCount: e.words.length,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
  }

  async function saveEntry(done) {
    const e = state.current;
    if (!e) return;
    if (!e.myTranslation.trim()) return D.msg("请先写下你自己的翻译，再保存", true);
    if (done && !e.final.reference.trim() && !e.final.mistakes.trim())
      return D.msg("收获卡至少需要参考译文或误区记录。可以先“保存草稿”", true);

    const buttons = document.querySelectorAll("[data-en='save'],[data-en='savedone']");
    buttons.forEach((b) => (b.disabled = true));
    try {
      e.status = done ? "done" : e.status === "done" ? "done" : "draft";
      e.updatedAt = D.now();
      await D.write(PATHS.entry(e.id), e);
      state.entries = await update(PATHS.index, "entries", (list) => [
        indexRecord(e),
        ...list.filter((x) => x.id !== e.id),
      ]);

      // Add newly marked words to the vocabulary.
      const known = new Set(state.vocab.map((w) => w.word));
      if (e.words.some((w) => !known.has(w.word))) {
        state.vocab = await update(PATHS.vocab, "words", (words) => {
          const have = new Set(words.map((w) => w.word));
          const added = e.words
            .filter((w) => !have.has(w.word))
            .map((w) => ({
              word: w.word,
              phonetic: w.phonetic || "",
              zh: w.zh || "",
              surface: w.surface || w.word,
              context: e.text,
              entryId: e.id,
              box: 0,
              due: today(),
              addedAt: D.now(),
            }));
          return [...added, ...words];
        });
      }

      // A pool sentence leaves the pool once it has been practised.
      if (e.poolId && state.pool.some((p) => p.id === e.poolId)) {
        await removeFromPool(e.poolId);
      }

      state.dirty = false;
      D.msg(done ? "收获卡已保存到 GitHub" : "草稿已保存到 GitHub");
      render();
    } catch (err) {
      D.msg("保存失败：" + err.message + "（如部分已写入，请刷新后检查）", true);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  async function deleteEntry() {
    const e = state.current;
    if (!e || !confirm("确定删除这条练习记录吗？生词本里的单词会保留。")) return;
    try {
      const f = await D.file(PATHS.entry(e.id));
      if (f) await D.request("delete", { path: PATHS.entry(e.id), sha: f.sha });
      state.entries = await update(PATHS.index, "entries", (list) => list.filter((x) => x.id !== e.id));
      state.current = null;
      state.dirty = false;
      state.tab = "log";
      render();
      D.msg("已删除这条练习记录");
    } catch (err) {
      D.msg("删除失败：" + err.message, true);
    }
  }

  /* ---------------------------------------------------------
     Practice entry
     --------------------------------------------------------- */

  function newEntry(item) {
    return {
      id: D.uid(),
      poolId: item.id || "",
      text: item.text,
      source: item.source || "",
      url: item.url || "",
      words: [],
      mainClause: "",
      myTranslation: "",
      final: { reference: "", mistakes: "", structure: "", wordNotes: "", chunks: "" },
      status: "draft",
      createdAt: D.now(),
      updatedAt: D.now(),
    };
  }

  function startPractice(item) {
    if (state.dirty && !confirm("当前练习还没保存，确定离开吗？")) return;
    state.current = newEntry(item);
    state.dirty = false;
    state.tab = "practice";
    render();
    window.scrollTo(0, 0);
  }

  async function openEntry(id) {
    if (state.dirty && !confirm("当前练习还没保存，确定离开吗？")) return;
    const e = await D.read(PATHS.entry(id));
    if (!e) return D.msg("这条练习记录在 GitHub 上找不到了", true);
    e.words = e.words || [];
    e.final = { reference: "", mistakes: "", structure: "", wordNotes: "", chunks: "", ...(e.final || {}) };
    state.current = e;
    state.dirty = false;
    state.tab = "practice";
    render();
    window.scrollTo(0, 0);
  }

  // Let draft boxes grow with their content, so long drafts stay fully visible.
  function autoGrow(box) {
    const minHeight = Number(box.getAttribute("rows") || 3) * 30 + 26;
    box.style.height = "auto";
    box.style.height = Math.max(box.scrollHeight + 4, minHeight) + "px";
  }

  function tokenize(text) {
    return String(text).split(/([A-Za-z][A-Za-z'’\-]*[A-Za-z]|[A-Za-z])/);
  }

  function coachPrompt(e) {
    const words = e.words.length ? e.words.map((w) => w.surface || w.word).join(", ") : "（没有标记）";
    return (
      "你是一位耐心、严谨的英语翻译教练。我在做每日英译中练习：先自己读懂、再自己翻译，然后请你帮我找出理解上的问题。目标是让我真正读懂英文，而不是只给我一个漂亮的译文。\n\n" +
      "【请按这个顺序反馈】\n" +
      "1. 判断我的理解：哪些地方理解正确；哪些是理解错了（意思偏了、主语或逻辑关系搞反、漏掉了限定条件）；哪些只是中文表达不够自然。请把“理解错误”和“表达问题”分开说，理解错误优先。\n" +
      "2. 拆解句子结构：用通俗的话指出主干（谁做了什么），再说明各个修饰成分、从句、插入语分别修饰什么。\n" +
      "3. 解释我标出的生词在这句话里的具体意思（语境义）；如果和词典里的常见意思不同，请特别说明。\n" +
      "4. 给出参考译文：先给贴近原文结构的直译，再给通顺自然的意译。\n" +
      "5. 挑出 1～2 个值得积累的搭配或表达，各附一个简单例句。\n" +
      "6. 最后只提一个问题，检验我是否真的读懂了这句话，然后等我回答。\n\n" +
      "【原则】\n" +
      "- 不确定的地方直接说明，不要编造新闻背景。\n" +
      "- 只讲解语言，不评价新闻里的观点。\n" +
      "- 在我明确要求整理之前，不要输出 JSON。\n\n" +
      "—— 我的练习 ——\n" +
      "英文原文：" +
      e.text +
      "\n" +
      "出处：" +
      (e.source || e.url || "未填写") +
      "\n" +
      "我标出的生词：" +
      words +
      "\n" +
      "我找的主干：" +
      (e.mainClause.trim() || "未填写") +
      "\n" +
      "我的翻译：" +
      e.myTranslation.trim()
    );
  }

  function cardPrompt(e) {
    return (
      "请把我们刚才的英译中练习整理成一张「Dog-Ear」英语收获卡，帮助我以后复习。\n\n" +
      "请遵守：\n" +
      "1. 只整理本次对话里真正讨论过的内容，以修正后的理解为准，不要把我原来的错误当成正确结论。\n" +
      "2. 用通俗、准确的中文，适合复习时快速看懂。\n" +
      "3. **只在聊天回复里输出一段可复制的 JSON 文本**，可以放在 json 代码块里。**不要创建或提供任何 .json 文件**，JSON 前后不要写说明。\n" +
      "4. JSON 顶层只有以下五个键，值必须全部是字符串；没有内容就填空字符串：\n" +
      '{"reference":"","mistakes":"","structure":"","wordNotes":"","chunks":""}\n\n' +
      "字段含义：\n" +
      "reference：参考译文（通顺自然的意译）。\n" +
      "mistakes：我理解错或漏掉的地方，以及怎么修正；纯表达问题请标注“表达”；没有就留空。\n" +
      "structure：句子结构拆解，先写主干，再写修饰成分，简洁清楚。\n" +
      "wordNotes：生词在这句话里的意思，每行一个，格式“单词：语境义”。\n" +
      "chunks：值得背的搭配，每行一个，格式“搭配 — 中文 — 简单例句”。\n\n" +
      "英文原文：" +
      e.text
    );
  }

  function parseCard() {
    const box = $("enPaste");
    let s = (box?.value || "").trim();
    const m = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (m) s = m[1];
    try {
      const o = JSON.parse(s);
      const fields = ["reference", "mistakes", "structure", "wordNotes", "chunks"];
      let n = 0;
      for (const k of fields) {
        if (typeof o[k] === "string") {
          state.current.final[k] = o[k];
          n++;
        }
      }
      if (!n) throw Error("没有找到需要的字段");
      state.dirty = true;
      render();
      D.msg("已解析 " + n + " 个字段，检查一下再保存");
    } catch (err) {
      D.msg("解析失败，请粘贴 AI 给出的 JSON：" + err.message, true);
    }
  }

  /* ---------------------------------------------------------
     Word popover
     --------------------------------------------------------- */

  async function showWord(surface) {
    const info = await lookup(surface);
    const e = state.current;
    const key = info?.word || surface.toLowerCase();
    const marked = e.words.some((w) => w.word === key);
    const pop = document.createElement("div");
    pop.className = "word-pop-overlay";
    pop.id = "wordPop";
    pop.innerHTML =
      '<div class="word-pop" role="dialog" aria-label="单词释义">' +
      '<div class="head"><span class="word">' +
      esc(key) +
      "</span>" +
      (info?.phonetic ? '<span class="phon">/' + esc(info.phonetic) + "/</span>" : "") +
      '<button class="speak" data-en="speak" data-text="' +
      esc(key) +
      '" aria-label="朗读">▶</button></div>' +
      (surface.toLowerCase() !== key ? '<p class="help">原文里是 “' + esc(surface) + "”</p>" : "") +
      '<div class="zh">' +
      esc(info?.zh || "离线词典里没有这个词，可以用下面的按钮查一下。") +
      "</div>" +
      '<div id="enDef"></div>' +
      '<div class="actions">' +
      '<button class="btn ' +
      (marked ? "secondary" : "accent") +
      '" data-en="toggleword" data-word="' +
      esc(key) +
      '" data-surface="' +
      esc(surface) +
      '">' +
      (marked ? "✓ 已加入 · 点击移除" : "＋ 加入生词本") +
      "</button>" +
      '<button class="btn secondary small" data-en="endef" data-word="' +
      esc(key) +
      '">英英释义</button>' +
      '<a class="btn secondary small" target="_blank" rel="noopener" href="' +
      esc(googleUrl(key)) +
      '">谷歌翻译 ↗</a>' +
      '<button class="btn ghost small" data-en="closepop">关闭</button>' +
      "</div></div>";
    pop.addEventListener("click", (ev) => {
      if (ev.target === pop) pop.remove();
    });
    $("wordPop")?.remove();
    document.body.appendChild(pop);
    pop.dataset.zh = info?.zh || "";
    pop.dataset.phonetic = info?.phonetic || "";
  }

  async function englishDefinition(word) {
    const box = $("enDef");
    if (!box) return;
    box.innerHTML = '<p class="en-def">查询中…</p>';
    try {
      const r = await fetch("https://api.dictionaryapi.dev/api/v2/entries/en/" + encodeURIComponent(word));
      if (!r.ok) throw Error("没有找到");
      const data = await r.json();
      const lines = [];
      for (const m of data[0]?.meanings || []) {
        for (const d of (m.definitions || []).slice(0, 2))
          lines.push("<b>" + esc(m.partOfSpeech) + "</b> " + esc(d.definition));
        if (lines.length >= 4) break;
      }
      box.innerHTML = '<p class="en-def">' + (lines.join("<br>") || "没有找到英英释义") + "</p>";
    } catch (err) {
      box.innerHTML = '<p class="en-def">英英释义暂时查不到：' + esc(err.message) + "</p>";
    }
  }

  function toggleWord(btn) {
    const e = state.current;
    const word = btn.dataset.word;
    const pop = $("wordPop");
    if (e.words.some((w) => w.word === word)) {
      e.words = e.words.filter((w) => w.word !== word);
    } else {
      e.words.push({
        word,
        surface: btn.dataset.surface,
        phonetic: pop?.dataset.phonetic || "",
        zh: pop?.dataset.zh || "",
      });
    }
    state.dirty = true;
    pop?.remove();
    render();
  }

  /* ---------------------------------------------------------
     Review
     --------------------------------------------------------- */

  function startReview(mode) {
    let queue;
    if (mode === "words") {
      queue = seededShuffle(dueWords(), String(Math.random())).slice(0, 20);
    } else {
      queue = seededShuffle(
        state.entries.filter((e) => e.status === "done" && e.reference),
        String(Math.random()),
      ).slice(0, 10);
    }
    state.review = { mode, queue, i: 0, flip: false, changed: false };
    render();
  }

  function gradeWord(grade) {
    const r = state.review;
    const item = r.queue[r.i];
    const word = state.vocab.find((w) => w.word === item.word);
    if (word) {
      if (grade === "again") word.box = 0;
      else if (grade === "good") word.box = Math.min((word.box || 0) + 1, INTERVALS.length - 1);
      const days = grade === "again" ? 1 : INTERVALS[word.box || 0];
      word.due = addDays(today(), days);
      word.reviewedAt = D.now();
      r.changed = true;
    }
    r.i++;
    r.flip = false;
    render();
  }

  async function saveReview() {
    const r = state.review;
    if (!r?.changed) {
      state.review = null;
      render();
      return;
    }
    try {
      const updates = new Map(state.vocab.map((w) => [w.word, w]));
      state.vocab = await update(PATHS.vocab, "words", (words) =>
        words.map((w) => {
          const u = updates.get(w.word);
          return u ? { ...w, box: u.box, due: u.due, reviewedAt: u.reviewedAt } : w;
        }),
      );
      state.review = null;
      D.msg("复习进度已保存");
      render();
    } catch (err) {
      D.msg("复习进度保存失败：" + err.message, true);
    }
  }

  async function deleteWord(word) {
    if (!confirm("从生词本删除 “" + word + "” 吗？")) return;
    try {
      state.vocab = await update(PATHS.vocab, "words", (words) => words.filter((w) => w.word !== word));
      render();
      D.msg("已删除");
    } catch (err) {
      D.msg("删除失败：" + err.message, true);
    }
  }

  /* ---------------------------------------------------------
     Views
     --------------------------------------------------------- */

  function blocks() {
    const due = dueWords().length;
    const items = [
      ["today", "c-pink", "T", "TODAY", "今日翻译", todayItems().length + " 句"],
      ["pool", "c-yellow", "P", "POOL", "句子池", state.pool.length + " 句待练"],
      ["words", "c-orange", "W", "WORDS", "生词本", state.vocab.length + " 个词"],
      ["review", "c-blue", "R", "REVIEW", "复习", due + " 个到期"],
      ["log", "c-stone", "L", "LOG", "练习记录", state.entries.length + " 条"],
      ["books", "c-ink", "B", "BOOKWORMS", "书虫打卡", (state.books ? state.books.length : "–") + " / " + bwTotal() + " 本"],
    ];
    return (
      '<div class="en-blocks">' +
      items
        .map(
          ([tab, cls, letter, name, zh, count]) =>
            '<button class="en-block ' +
            cls +
            (state.tab === tab ? " is-active" : "") +
            '" data-en="tab" data-tab="' +
            tab +
            '">' +
            '<span class="letter">' +
            letter +
            '</span><span class="name">' +
            name +
            '</span><span class="zh">' +
            zh +
            '</span><span class="count">' +
            count +
            " →</span></button>",
        )
        .join("") +
      "</div>"
    );
  }

  function todayItems() {
    const list = seededShuffle(state.pool, today() + "#" + state.shuffle);
    return list.slice(0, dailyCount());
  }

  function heroHtml() {
    return (
      '<div class="hero"><div><div class="eyebrow">ENGLISH LAB</div>' +
      '<h1 class="h1">每日翻译练习</h1>' +
      '<p class="sub">先自己读懂、自己翻译，再请 AI 帮你找问题。</p>' +
      '<p class="hand"><b>+</b>read · translate · remember</p></div></div>'
    );
  }

  function statsHtml() {
    const doneToday = state.entries.filter((e) => localDay(e.createdAt) === today()).length;
    return (
      '<div class="en-stats">' +
      "<span><b>" +
      streak() +
      "</b>天连续练习</span>" +
      "<span><b>" +
      doneToday +
      "</b>今天已练</span>" +
      "<span><b>" +
      dueWords().length +
      "</b>个生词待复习</span>" +
      "</div>"
    );
  }

  function viewToday() {
    const items = todayItems();
    const count = dailyCount();
    const head =
      '<div class="flex-between" style="flex-wrap:wrap;margin-bottom:18px">' +
      '<h2 class="section-title" style="margin:0">今天抽到的句子</h2>' +
      '<div class="actions" style="margin:0">' +
      '<label class="label" for="enDaily">每天</label>' +
      '<select class="select" id="enDaily" style="width:auto;min-height:44px">' +
      [1, 2, 3, 5]
        .map((n) => '<option value="' + n + '"' + (n === count ? " selected" : "") + ">" + n + " 句</option>")
        .join("") +
      "</select>" +
      (state.pool.length > count
        ? '<button class="btn secondary small" data-en="reshuffle">换一组</button>'
        : "") +
      "</div></div>";
    if (!items.length) {
      return (
        head +
        '<div class="empty"><div class="empty-icon">📰</div><h3>句子池还是空的</h3>' +
        "<p>刷新闻时看到值得翻译的句子，先存进句子池，每天就会从里面随机抽。</p>" +
        '<button class="btn" data-en="tab" data-tab="pool">去添加句子</button></div>'
      );
    }
    return (
      head +
      '<div class="today-grid">' +
      items
        .map(
          (p, i) =>
            '<button class="today-card" data-en="practicepool" data-id="' +
            esc(p.id) +
            '">' +
            '<span class="num">NO.' +
            String(i + 1).padStart(2, "0") +
            "</span>" +
            '<span class="text">' +
            esc(shortText(p.text, 220)) +
            "</span>" +
            '<span class="meta">' +
            esc(p.source || hostOf(p.url) || "未填出处") +
            " · 开始翻译 →</span></button>",
        )
        .join("") +
      "</div>"
    );
  }

  function viewPool() {
    return (
      '<div class="panel" style="margin-bottom:24px"><div class="stack">' +
      '<div class="form-group"><label class="label" for="enText">粘贴英文句子或段落 *</label>' +
      '<textarea class="textarea" id="enText" rows="4" placeholder="Paste a sentence from the news…"></textarea>' +
      '<small class="help">复制新闻里的一段就好，几句都可以。长段落可以在第 2 步逐句找主干。</small></div>' +
      '<div class="form-row">' +
      '<div class="form-group"><label class="label" for="enSource">出处（选填）</label><input class="field" id="enSource" placeholder="例如 BBC、Reuters、The Economist"></div>' +
      '<div class="form-group"><label class="label" for="enUrl">原文链接（选填）</label><input class="field" id="enUrl" inputmode="url" placeholder="https://"></div>' +
      "</div>" +
      '<div class="actions" style="margin:0"><button class="btn" data-en="addpool">☁ 存进句子池</button>' +
      '<button class="btn secondary" data-en="practicenow">直接练这句</button></div>' +
      "</div></div>" +
      '<h2 class="section-title">句子池 · ' +
      state.pool.length +
      " 句</h2>" +
      (state.pool.length
        ? '<div class="en-list">' +
          state.pool
            .slice()
            .reverse()
            .map(
              (p) =>
                '<div class="en-row"><div class="en-row-main"><p class="text">' +
                esc(p.text) +
                "</p>" +
                '<small class="muted">' +
                esc(p.source || hostOf(p.url) || "未填出处") +
                " · " +
                esc(localDay(p.addedAt)) +
                "</small></div>" +
                '<div class="en-row-actions"><button class="btn small" data-en="practicepool" data-id="' +
                esc(p.id) +
                '">练这句</button>' +
                '<button class="btn secondary small" data-en="delpool" data-id="' +
                esc(p.id) +
                '">删除</button></div></div>',
            )
            .join("") +
          "</div>"
        : '<div class="empty">句子池是空的。</div>')
    );
  }

  function viewPractice() {
    const e = state.current;
    if (!e) {
      state.tab = "today";
      return viewToday();
    }
    const hasTranslation = !!e.myTranslation.trim();
    const sentence = tokenize(e.text)
      .map((part, i) => {
        if (i % 2 === 0) return esc(part);
        const key = part.toLowerCase();
        const marked = e.words.some((w) => w.surface === part || w.word === key);
        return (
          '<button class="w' +
          (marked ? " marked" : "") +
          '" data-en="word" data-word="' +
          esc(part) +
          '">' +
          esc(part) +
          "</button>"
        );
      })
      .join("");
    const chips = e.words.length
      ? '<div class="word-chips">' +
        e.words
          .map(
            (w) =>
              '<button class="word-chip" data-en="word" data-word="' +
              esc(w.surface || w.word) +
              '">' +
              esc(w.word) +
              (w.zh ? "<small>" + esc(w.zh.split("\n")[0]) + "</small>" : "") +
              "</button>",
          )
          .join("") +
        "</div>"
      : "";
    const field = (key, label, rows, placeholder) =>
      '<div class="form-group"><label class="label" for="enf-' +
      key +
      '">' +
      label +
      "</label>" +
      '<textarea class="textarea" id="enf-' +
      key +
      '" data-final="' +
      key +
      '" rows="' +
      rows +
      '" placeholder="' +
      esc(placeholder || "") +
      '">' +
      esc(e.final[key]) +
      "</textarea></div>";

    return (
      '<div class="practice">' +
      '<button class="back" data-en="leave">← 返回</button>' +
      '<div class="eyebrow">' +
      (e.status === "done" ? "LEARNING CARD" : "TRANSLATION PRACTICE") +
      "</div>" +
      '<h1 class="card-title">' +
      (e.status === "done" ? "英语收获卡" : "翻译这一段") +
      "</h1>" +
      '<p class="sub" style="margin-bottom:18px">' +
      esc(localDay(e.createdAt)) +
      (e.source ? " · " + esc(e.source) : "") +
      "</p>" +
      // Step 1
      '<section class="step"><div class="step-badge">1</div><div class="step-body">' +
      "<h2>读一读，点出生词</h2>" +
      '<p class="hint">先完整读一遍。点不熟的单词看意思，觉得值得记就加入生词本。</p>' +
      '<div class="sentence">' +
      sentence +
      "</div>" +
      '<div class="actions"><button class="btn secondary small" data-en="speak" data-text="' +
      esc(e.text) +
      '">▶ 朗读整段</button>' +
      (e.url
        ? '<a class="btn secondary small" href="' + esc(e.url) + '" target="_blank" rel="noopener">原文 ↗</a>'
        : "") +
      "</div>" +
      chips +
      "</div></section>" +
      // Step 2
      '<section class="step"><div class="step-badge">2</div><div class="step-body">' +
      "<h2>找主干（选填）</h2>" +
      '<p class="hint">长句先抓骨架：谁 + 做了什么。修饰成分先放一边。</p>' +
      '<textarea class="textarea" id="enMain" data-field="mainClause" rows="6" placeholder="例如：The government … announced … a plan">' +
      esc(e.mainClause) +
      "</textarea>" +
      "</div></section>" +
      // Step 3
      '<section class="step"><div class="step-badge">3</div><div class="step-body">' +
      "<h2>写下你的翻译</h2>" +
      '<p class="hint">不看任何译文，按你的理解翻。翻得不顺也没关系，错的地方才是要学的地方。</p>' +
      '<textarea class="textarea" id="enMine" data-field="myTranslation" rows="7" placeholder="我的翻译……">' +
      esc(e.myTranslation) +
      "</textarea>" +
      "</div></section>" +
      // Step 4
      '<section class="step' +
      (hasTranslation ? "" : " is-locked") +
      '"><div class="step-badge">4</div><div class="step-body">' +
      "<h2>请 AI 帮你找问题</h2>" +
      '<p class="hint">复制提示词，到 ChatGPT / Claude 里讨论。回答完 AI 的追问，再进行下一步。</p>' +
      '<div class="actions" style="margin-top:0">' +
      '<button class="btn blue" data-en="coach" ' +
      (hasTranslation ? "" : "disabled") +
      ">复制翻译纠错提示词</button>" +
      '<a class="btn secondary" target="_blank" rel="noopener" href="' +
      esc(googleUrl(e.text)) +
      '"' +
      (hasTranslation ? "" : ' aria-disabled="true" tabindex="-1" style="pointer-events:none;opacity:.45"') +
      ">谷歌翻译对照 ↗</a>" +
      "</div>" +
      (hasTranslation ? "" : '<p class="lock-note">先完成第 3 步，自己翻过再看答案，记得更牢。</p>') +
      "</div></section>" +
      // Step 5
      '<section class="step' +
      (hasTranslation ? "" : " is-locked") +
      '"><div class="step-badge">5</div><div class="step-body">' +
      "<h2>整理收获卡</h2>" +
      '<p class="hint">讨论结束后，复制整理提示词给同一个 AI，把它回复的 JSON 粘贴回来解析。</p>' +
      '<div class="actions" style="margin-top:0"><button class="btn secondary small" data-en="cardprompt" ' +
      (hasTranslation ? "" : "disabled") +
      ">复制整理提示词</button></div>" +
      '<div class="form-group" style="margin-top:14px"><label class="label" for="enPaste">粘贴 AI 的整理结果</label>' +
      '<textarea class="textarea" id="enPaste" rows="3" placeholder="{ &quot;reference&quot;: … }"></textarea></div>' +
      '<div class="actions"><button class="btn secondary small" data-en="parse">解析结果</button></div>' +
      '<details class="final-details"' +
      (Object.values(e.final).some((v) => String(v || "").trim()) ? " open" : "") +
      "><summary>收获卡内容（解析后自动填入，也可以手动改）</summary>" +
      '<div class="final-fields">' +
      field("reference", "参考译文", 3) +
      field("mistakes", "我理解错 / 漏掉的地方", 3) +
      field("structure", "句子结构", 3) +
      field("wordNotes", "生词语境义（每行一个）", 3) +
      field("chunks", "值得背的搭配（每行一个）", 3) +
      "</div></details></div></section>" +
      '<hr class="separator"><div class="actions">' +
      '<button class="btn secondary" data-en="save">☁ 保存草稿</button>' +
      '<button class="btn accent" data-en="savedone">☁ 保存为收获卡</button>' +
      (state.entries.some((x) => x.id === e.id)
        ? '<button class="btn ghost" data-en="delentry">删除这条记录</button>'
        : "") +
      "</div></div>"
    );
  }

  function viewWords() {
    const q = state.vocabSearch.toLowerCase();
    const list = state.vocab.filter((w) => !q || (w.word + " " + w.zh).toLowerCase().includes(q));
    return (
      '<div class="tools"><input class="field search" id="enVocabSearch" value="' +
      esc(state.vocabSearch) +
      '" placeholder="搜索生词"><span class="muted">' +
      list.length +
      " 个词</span></div>" +
      (list.length
        ? '<div class="en-list">' +
          list
            .map(
              (w) =>
                '<div class="en-row"><div class="en-row-main">' +
                '<span class="vocab-word">' +
                esc(w.word) +
                "</span>" +
                (w.phonetic ? '<span class="muted">/' + esc(w.phonetic) + "/</span>" : "") +
                '<p class="text" style="margin:6px 0 0">' +
                esc((w.zh || "").split("\n")[0]) +
                "</p>" +
                '<p class="vocab-ctx">“' +
                esc(shortText(w.context, 160)) +
                "”</p>" +
                '<small class="muted">下次复习 ' +
                esc(w.due || today()) +
                "</small></div>" +
                '<div class="en-row-actions"><button class="speak" data-en="speak" data-text="' +
                esc(w.word) +
                '" aria-label="朗读">▶</button>' +
                '<button class="btn secondary small" data-en="delword" data-word="' +
                esc(w.word) +
                '">删除</button></div></div>',
            )
            .join("") +
          "</div>"
        : '<div class="empty">还没有生词。练习时点单词，就能加入生词本。</div>')
    );
  }

  function viewReview() {
    const r = state.review;
    if (!r) {
      const due = dueWords().length;
      const cards = state.entries.filter((e) => e.status === "done" && e.reference).length;
      return (
        '<div class="today-grid">' +
        '<div class="today-card"><span class="num">MODE 01</span><span class="text"><b>生词回想</b><br>在原句里看到生词，回想它的意思。</span>' +
        '<span class="meta">' +
        due +
        ' 个到期</span><button class="btn" data-en="startreview" data-mode="words" ' +
        (due ? "" : "disabled") +
        ">开始</button></div>" +
        '<div class="today-card"><span class="num">MODE 02</span><span class="text"><b>回译练习</b><br>只看中文译文，试着说出英文原句。</span>' +
        '<span class="meta">' +
        cards +
        ' 张收获卡</span><button class="btn" data-en="startreview" data-mode="back" ' +
        (cards ? "" : "disabled") +
        ">开始</button></div>" +
        "</div>"
      );
    }
    if (r.i >= r.queue.length) {
      return (
        '<div class="review-wrap"><div class="review-card"><span class="big">本轮完成 ✓</span>' +
        "<small>" +
        r.queue.length +
        " 张</small></div>" +
        '<div class="actions" style="justify-content:center"><button class="btn accent" data-en="savereview">' +
        (r.changed ? "☁ 保存复习进度" : "完成") +
        "</button></div></div>"
      );
    }
    const item = r.queue[r.i];
    const progress =
      '<p class="sub" style="text-align:center;margin-bottom:12px">' +
      (r.i + 1) +
      " / " +
      r.queue.length +
      "</p>";
    if (r.mode === "words") {
      const surface = item.surface || item.word;
      const ctx = esc(item.context || "").replace(
        new RegExp("\\b(" + surface.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")\\b", "i"),
        "<mark>$1</mark>",
      );
      return (
        '<div class="review-wrap">' +
        progress +
        '<button class="review-card" data-en="flip">' +
        (r.flip
          ? '<span class="big">' +
            esc(item.word) +
            "</span>" +
            (item.phonetic ? "<small>/" + esc(item.phonetic) + "/</small>" : "") +
            '<span style="white-space:pre-wrap">' +
            esc(item.zh || "") +
            "</span>"
          : '<small>它在这句话里是什么意思？</small><span class="ctx">' +
            ctx +
            "</span><small>想好后点击翻面</small>") +
        "</button>" +
        (r.flip
          ? '<div class="grade"><button class="btn g-again" data-en="grade" data-grade="again">忘了</button>' +
            '<button class="btn g-hard" data-en="grade" data-grade="hard">模糊</button>' +
            '<button class="btn g-good" data-en="grade" data-grade="good">记得</button></div>'
          : "") +
        '<div class="actions" style="justify-content:center"><button class="speak" data-en="speak" data-text="' +
        esc(item.word) +
        '">▶</button>' +
        '<button class="btn ghost small" data-en="savereview">结束本轮</button></div></div>'
      );
    }
    return (
      '<div class="review-wrap">' +
      progress +
      '<button class="review-card" data-en="flip">' +
      (r.flip
        ? '<small>英文原句</small><span class="ctx">' + esc(item.text) + "</span>"
        : '<small>试着说出 / 写出英文原句</small><span class="ctx">' +
          esc(item.reference) +
          "</span><small>点击翻面</small>") +
      "</button>" +
      '<div class="actions" style="justify-content:center">' +
      (r.flip
        ? '<button class="btn secondary small" data-en="speak" data-text="' +
          esc(item.text) +
          '">▶ 朗读</button>'
        : "") +
      '<button class="btn" data-en="nextback">下一张</button>' +
      '<button class="btn ghost small" data-en="savereview">结束</button></div></div>'
    );
  }

  function viewLog() {
    if (!state.entries.length) return '<div class="empty">还没有练习记录。</div>';
    return (
      '<div class="en-list">' +
      state.entries
        .slice()
        .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
        .map(
          (e) =>
            '<div class="en-row"><div class="en-row-main"><p class="text">' +
            esc(shortText(e.text, 200)) +
            "</p>" +
            (e.reference ? '<p class="vocab-ctx">' + esc(shortText(e.reference, 120)) + "</p>" : "") +
            '<span class="chip ' +
            (e.status === "done" ? "done" : "draft") +
            '">' +
            (e.status === "done" ? "收获卡" : "草稿") +
            "</span> " +
            '<small class="muted">' +
            esc(localDay(e.createdAt)) +
            (e.source ? " · " + esc(e.source) : "") +
            "</small></div>" +
            '<div class="en-row-actions"><button class="btn secondary small" data-en="openentry" data-id="' +
            esc(e.id) +
            '">打开</button></div></div>',
        )
        .join("") +
      "</div>"
    );
  }

  /* ---------------------------------------------------------
     Oxford Bookworms checklist (书虫打卡)
     One file: data/english/bookworms.json
       { version: 1, read: [{ key, level, title, doneAt }] }
     A book counts as read when its key is in the list.
     --------------------------------------------------------- */

  function bwKey(levelId, title) {
    return levelId + "|" + title;
  }

  function bwTotal() {
    return BW.levels.reduce((n, l) => n + l.fiction.length + l.factfiles.length, 0);
  }

  function bwLevel() {
    let id = "s2";
    try {
      id = localStorage.getItem(BW_LEVEL_KEY) || id;
    } catch {}
    return BW.levels.find((l) => l.id === id) || BW.levels[0];
  }

  function bwDone(levelId) {
    const set = new Map((state.books || []).map((b) => [b.key, b]));
    return (title) => set.get(bwKey(levelId, title));
  }

  function bwLevelCount(level) {
    const done = bwDone(level.id);
    const all = level.fiction.concat(level.factfiles);
    return { done: all.filter((t) => done(t)).length, total: all.length };
  }

  async function loadBooks() {
    state.booksLoading = true;
    state.booksError = "";
    state.booksOutdated = false;
    try {
      state.books = await readList(PATHS.books, "read");
    } catch (err) {
      state.booksError = err.message;
      state.booksOutdated = /Invalid path/i.test(err.message);
    } finally {
      state.booksLoading = false;
    }
  }

  // Tick or untick one book. Writes are queued so fast taps never clash.
  function toggleBook(levelId, title, btn) {
    const key = bwKey(levelId, title);
    const was = (state.books || []).find((b) => b.key === key);
    if (was && !confirm("取消「" + title + "」的打卡吗？完成日期会一起删除。")) return;
    const record = { key, level: levelId, title, doneAt: D.now() };
    // Show the change right away, then save.
    state.books = was ? state.books.filter((b) => b.key !== key) : [...(state.books || []), record];
    render();
    state.booksSaving = state.booksSaving.then(async () => {
      try {
        state.books = await update(PATHS.books, "read", (list) => {
          const rest = list.filter((b) => b.key !== key);
          return was ? rest : [...rest, record];
        });
        D.msg(was ? "已取消打卡：" + title : "读完啦 ✓ " + title);
      } catch (err) {
        D.msg("保存失败，已恢复原状态：" + err.message, true);
        state.books = null;
        await loadBooks();
      }
      render();
    });
  }

  function viewBooks() {
    if (state.books === null) {
      if (state.booksError) {
        return state.booksOutdated
          ? '<div class="panel worker-help"><h2 class="section-title">还差一步：更新 Cloudflare Worker</h2>' +
              '<p class="sub">书虫打卡的记录保存在 <code>data/english/bookworms.json</code>，现在的 Worker 还不允许读写这个文件。' +
              "请把仓库里 <code>worker/src/index.js</code> 的最新代码复制到 Cloudflare Worker，点击部署，然后回来刷新。</p>" +
              '<div class="actions"><button class="btn" data-en="booksreload">已更新，重新读取</button></div></div>'
          : '<div class="empty"><h3>打卡记录暂时读取失败</h3><p>' +
              esc(state.booksError) +
              '</p><button class="btn" data-en="booksreload">重新读取</button></div>';
      }
      if (!state.booksLoading) loadBooks().then(() => render());
      return '<div class="empty">正在读取打卡记录…</div>';
    }

    const level = bwLevel();
    const total = bwTotal();
    const done = bwDone(level.id);
    const chips = BW.levels
      .map((l) => {
        const c = bwLevelCount(l);
        return (
          '<button class="bw-level' +
          (l.id === level.id ? " is-active" : "") +
          '" data-en="booklevel" data-level="' +
          esc(l.id) +
          '"><span class="bw-level-name">' +
          esc(l.label) +
          '</span><span class="bw-level-count">' +
          c.done +
          "/" +
          c.total +
          "</span></button>"
        );
      })
      .join("");

    const list = (titles, kind) =>
      titles.length
        ? '<h3 class="bw-group">' +
          kind +
          ' <small class="muted">' +
          titles.filter((t) => done(t)).length +
          " / " +
          titles.length +
          "</small></h3>" +
          '<div class="bw-list">' +
          titles
            .map((t) => {
              const rec = done(t);
              return (
                '<button class="bw-book' +
                (rec ? " is-done" : "") +
                '" data-en="booktoggle" data-level="' +
                esc(level.id) +
                '" data-title="' +
                esc(t) +
                '" aria-pressed="' +
                (rec ? "true" : "false") +
                '"><span class="bw-box" aria-hidden="true">' +
                (rec ? "✓" : "") +
                '</span><span class="bw-title">' +
                esc(t) +
                "</span>" +
                (rec ? '<span class="bw-date">' + esc(localDay(rec.doneAt)) + "</span>" : "") +
                "</button>"
              );
            })
            .join("") +
          "</div>"
        : "";

    const c = bwLevelCount(level);
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
    return (
      '<div class="bw-head"><div><h2 class="section-title" style="margin:0">牛津书虫 · 读完一本打个勾</h2>' +
      '<p class="sub" style="margin:6px 0 0">总共读完 <b>' +
      (state.books || []).length +
      "</b> / " +
      total +
      " 本。建议从 Stage 2 开始；每页生词超过 2 个就降一级，几乎没有生词就升一级。</p></div></div>" +
      '<div class="bw-levels" role="tablist">' +
      chips +
      "</div>" +
      '<div class="bw-panel"><div class="bw-panel-head"><div><b class="bw-panel-title">' +
      esc(level.label) +
      "</b> · " +
      level.headwords.toLocaleString("en") +
      " 词 · CEFR " +
      esc(level.cefr) +
      '</div><div class="bw-progress-text">' +
      c.done +
      " / " +
      c.total +
      " 本</div></div>" +
      '<div class="bw-bar"><span style="width:' +
      pct +
      '%"></span></div>' +
      list(level.fiction, "故事 Fiction") +
      list(level.factfiles, "非虚构 Factfiles") +
      "</div>" +
      '<p class="muted bw-source">书目来自 <a href="' +
      esc(BW.source) +
      '" target="_blank" rel="noopener">牛津大学出版社书虫页面 ↗</a>（' +
      esc(BW.checkedAt) +
      " 整理），以后出版社有新书可能不在这里。</p>"
    );
  }

  function viewWorkerHelp() {
    return (
      '<div class="panel worker-help"><h2 class="section-title">还差一步：更新 Cloudflare Worker</h2>' +
      '<p class="sub">英语练习的数据保存在 <code>data/english/</code>，现在的 Worker 还不允许读写这个文件夹。' +
      "请把仓库里 <code>worker/src/index.js</code> 的最新代码复制到 Cloudflare Worker，点击部署，然后回来刷新。</p>" +
      '<div class="actions"><button class="btn" data-en="reload">已更新，重新读取</button></div></div>'
    );
  }

  function render(root) {
    if (root) state.root = root;
    const el = state.root || $("mainView");
    if (!el || D.getView() !== "english") return;
    if (!state.loaded && !state.loading && !state.error) {
      el.innerHTML = heroHtml() + '<div class="empty">正在读取英语练习数据…</div>';
      loadAll().then(() => render());
      return;
    }
    if (state.loading) {
      el.innerHTML = heroHtml() + '<div class="empty">正在读取英语练习数据…</div>';
      return;
    }
    if (state.error) {
      el.innerHTML =
        heroHtml() +
        (state.workerOutdated
          ? viewWorkerHelp()
          : '<div class="empty"><h3>英语数据暂时读取失败</h3><p>' +
            esc(state.error) +
            '</p><button class="btn" data-en="reload">重新读取</button></div>');
      return;
    }
    let body;
    if (state.tab === "practice") {
      el.innerHTML = viewPractice();
      el.querySelectorAll("textarea[data-field], textarea[data-final]").forEach(autoGrow);
      return;
    }
    if (state.tab === "pool") body = viewPool();
    else if (state.tab === "words") body = viewWords();
    else if (state.tab === "review") body = viewReview();
    else if (state.tab === "log") body = viewLog();
    else if (state.tab === "books") body = viewBooks();
    else body = viewToday();
    el.innerHTML = heroHtml() + statsHtml() + blocks() + body;
  }

  /* ---------------------------------------------------------
     Events
     --------------------------------------------------------- */

  async function handle(action, btn) {
    const e = state.current;
    switch (action) {
      case "tab":
        if (state.tab === "practice" && state.dirty && !confirm("当前练习还没保存，确定离开吗？")) return;
        if (state.tab === "practice") state.dirty = false;
        state.tab = btn.dataset.tab;
        state.review = null;
        render();
        break;
      case "leave":
        if (state.dirty && !confirm("当前练习还没保存，确定离开吗？")) return;
        state.dirty = false;
        state.current = null;
        state.tab = state.entries.length ? "log" : "today";
        render();
        break;
      case "reload":
        state.loaded = false;
        state.error = "";
        render();
        break;
      case "reshuffle":
        state.shuffle++;
        render();
        break;
      case "practicepool": {
        const item = state.pool.find((p) => p.id === btn.dataset.id);
        if (item) startPractice(item);
        break;
      }
      case "addpool":
      case "practicenow": {
        const text = ($("enText")?.value || "").trim();
        if (!text) return D.msg("请先粘贴英文句子", true);
        if (!/[A-Za-z]{2,}/.test(text)) return D.msg("这段好像不是英文", true);
        const source = ($("enSource")?.value || "").trim();
        const url = ($("enUrl")?.value || "").trim();
        if (action === "practicenow") {
          startPractice({ text, source, url });
          break;
        }
        btn.disabled = true;
        try {
          await addToPool(text, source, url);
          D.msg("已存进句子池");
          render();
        } catch (err) {
          D.msg("保存失败：" + err.message, true);
          btn.disabled = false;
        }
        break;
      }
      case "delpool":
        if (!confirm("从句子池删除这句吗？")) return;
        try {
          await removeFromPool(btn.dataset.id);
          render();
        } catch (err) {
          D.msg("删除失败：" + err.message, true);
        }
        break;
      case "word":
        await showWord(btn.dataset.word);
        break;
      case "toggleword":
        toggleWord(btn);
        break;
      case "endef":
        await englishDefinition(btn.dataset.word);
        break;
      case "closepop":
        $("wordPop")?.remove();
        break;
      case "speak":
        speak(btn.dataset.text);
        break;
      case "coach":
        if (e) D.copy(coachPrompt(e));
        break;
      case "cardprompt":
        if (e) D.copy(cardPrompt(e));
        break;
      case "parse":
        parseCard();
        break;
      case "save":
        await saveEntry(false);
        break;
      case "savedone":
        await saveEntry(true);
        break;
      case "delentry":
        await deleteEntry();
        break;
      case "openentry":
        await openEntry(btn.dataset.id);
        break;
      case "delword":
        await deleteWord(btn.dataset.word);
        break;
      case "startreview":
        startReview(btn.dataset.mode);
        break;
      case "flip":
        state.review.flip = !state.review.flip;
        render();
        break;
      case "grade":
        gradeWord(btn.dataset.grade);
        break;
      case "nextback":
        state.review.i++;
        state.review.flip = false;
        render();
        break;
      case "savereview":
        await saveReview();
        break;
      case "booklevel":
        try {
          localStorage.setItem(BW_LEVEL_KEY, btn.dataset.level);
        } catch {}
        render();
        break;
      case "booktoggle":
        toggleBook(btn.dataset.level, btn.dataset.title, btn);
        break;
      case "booksreload":
        state.books = null;
        state.booksError = "";
        render();
        break;
    }
  }

  document.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("[data-en]");
    if (!btn || btn.disabled) return;
    try {
      await handle(btn.dataset.en, btn);
    } catch (err) {
      D.msg(err.message, true);
    }
  });

  document.addEventListener("input", (ev) => {
    const t = ev.target;
    const e = state.current;
    if (t.id === "enVocabSearch") {
      state.vocabSearch = t.value;
      const at = t.selectionStart;
      render();
      $("enVocabSearch")?.focus();
      $("enVocabSearch")?.setSelectionRange(at, at);
      return;
    }
    if (!e) return;
    if (t.dataset.field || t.dataset.final) autoGrow(t);
    if (t.dataset.field) {
      const hadTranslation = !!e.myTranslation.trim();
      e[t.dataset.field] = t.value;
      state.dirty = true;
      // Unlock steps 4–5 as soon as the learner has written something.
      if (t.dataset.field === "myTranslation" && hadTranslation !== !!t.value.trim()) {
        const pos = t.selectionStart;
        render();
        const again = $("enMine");
        again?.focus();
        again?.setSelectionRange(pos, pos);
      }
    } else if (t.dataset.final) {
      e.final[t.dataset.final] = t.value;
      state.dirty = true;
    }
  });

  document.addEventListener("change", (ev) => {
    if (ev.target.id === "enDaily") {
      try {
        localStorage.setItem(DAILY_KEY, ev.target.value);
      } catch {}
      render();
    }
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") $("wordPop")?.remove();
  });

  // Leaving the English page with unsaved work: ask first.
  document.addEventListener(
    "click",
    (ev) => {
      const nav = ev.target.closest(".nav-btn, #brand");
      if (!nav || D.getView() !== "english" || !state.dirty) return;
      if (nav.dataset.view === "english") return;
      if (!confirm("当前练习还没保存，确定离开吗？")) {
        ev.stopImmediatePropagation();
        ev.preventDefault();
      } else {
        state.dirty = false;
      }
    },
    true,
  );

  window.DogEarEnglish = {
    render,
    isDirty: () => state.dirty,
  };
})();
