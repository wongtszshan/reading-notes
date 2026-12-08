(() => {
  "use strict";
  const c = window.READING_NOTES_CONFIG,
    repo = c.githubOwner + "/" + c.githubRepo,
    base = "https://raw.githubusercontent.com/" + repo + "/" + c.githubBranch + "/";
  const $ = (id) => document.getElementById(id),
    esc = (x) =>
      String(x ?? "").replace(
        /[&<>"']/g,
        (a) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[a],
      );
  let books = [],
    book = null,
    notes = [],
    active = null,
    view = "library",
    editingBook = null,
    worker = (c.workerUrl || "").replace(/\/$/, ""),
    password = "",
    sessionToken = "",
    sessionExpires = 0,
    search = "",
    flip = false,
    deck = [],
    cardIndex = 0;
  const id = () => crypto.randomUUID(),
    date = () => new Date().toISOString(),
    val = (id) => $(id)?.value || "";
  const SESSION_KEY = "reading-notes-device-session-v1";
  const raw = (path) => base + path + "?v=" + Date.now();
  const FONT_KEY = "zhijian-reading-font-size";
  let readingFontSize = 18;
  try {
    const stored = Number(localStorage.getItem(FONT_KEY));
    if (Number.isInteger(stored) && stored >= 16 && stored <= 26) readingFontSize = stored;
  } catch {}
  function applyReadingFont() {
    document.documentElement.style.setProperty("--reading-font-size", readingFontSize + "px");
    document.querySelectorAll("[data-font-value]").forEach((el) => (el.textContent = readingFontSize + "px"));
  }
  function changeReadingFont(delta) {
    readingFontSize = Math.max(16, Math.min(26, delta === 0 ? 18 : readingFontSize + delta));
    try {
      localStorage.setItem(FONT_KEY, String(readingFontSize));
    } catch {}
    applyReadingFont();
  }
  function fontControls() {
    return (
      '<div class="reading-controls" aria-label="阅读字体大小"><span class="reading-controls-label">阅读字号</span><button type="button" class="font-adjust" data-action="fontminus" aria-label="缩小阅读字体">A−</button><output data-font-value>' +
      readingFontSize +
      'px</output><button type="button" class="font-adjust" data-action="fontplus" aria-label="放大阅读字体">A＋</button><button type="button" class="font-reset" data-action="fontreset">默认</button></div>'
    );
  }
  applyReadingFont();

  function clearSession() {
    sessionToken = "";
    sessionExpires = 0;
    password = "";
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {}
  }
  function restoreSession() {
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
      if (
        saved &&
        saved.url === worker &&
        saved.expires > Date.now() + 10000 &&
        typeof saved.token === "string"
      ) {
        sessionToken = saved.token;
        sessionExpires = saved.expires;
      } else localStorage.removeItem(SESSION_KEY);
    } catch {}
  }
  restoreSession();
  function msg(s, error = false) {
    let el = $("notice");
    el.hidden = false;
    el.className = "notice" + (error ? " error" : "");
    el.textContent = s;
    clearTimeout(msg.timer);
    msg.timer = setTimeout(() => (el.hidden = true), 6000);
  }
  async function read(path) {
    if (worker) {
      const response = await fetch(worker + "/file?path=" + encodeURIComponent(path), { cache: "no-store" });
      if (response.status === 404) return null;
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw Error("GitHub 实时读取失败：" + (result.error || response.status));
      if (result.encoding !== "base64" || typeof result.content !== "string")
        throw Error("云端返回的文件格式不正确：" + path);
      try {
        const binary = atob(result.content.replace(/\s/g, ""));
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch (err) {
        throw Error("笔记文件解析失败：" + path + " " + err.message);
      }
    }
    const r = await fetch(raw(path), { cache: "no-store" });
    if (r.status === 404) return null;
    if (!r.ok) throw Error("云端读取失败 " + r.status);
    return r.json();
  }
  async function file(path) {
    if (!worker) throw Error("请先在设置填写 Worker 地址");
    let r = await fetch(worker + "/file?path=" + encodeURIComponent(path));
    if (r.status === 404) return null;
    let j = await r.json();
    if (!r.ok) throw Error(j.error || "读取文件版本失败");
    return j;
  }
  async function request(action, body) {
    if (!worker || !sessionToken || sessionExpires <= Date.now()) {
      clearSession();
      throw Error("请在设置中验证写入口令");
    }
    let r = await fetch(worker + "/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + sessionToken },
      body: JSON.stringify(body),
    });
    let j = await r.json().catch(() => ({}));
    if (r.status === 401) {
      clearSession();
      throw Error("登录已失效，请在设置中重新验证写入口令");
    }
    if (!r.ok) throw Error(j.error || "GitHub 提交失败");
    return j;
  }
  async function write(path, data) {
    let f = await file(path);
    return request("write", { path, sha: f?.sha || null, content: JSON.stringify(data, null, 2) + "\n" });
  }
  async function load() {
    let d = await read("data/books.json");
    if (!d || !Array.isArray(d.books)) throw Error("书架索引暂时无法读取，请勿创建新书覆盖数据");
    books = d.books;
  }
  async function openBook(bid) {
    const latestBook = await read("data/books/" + bid + "/book.json");
    if (!latestBook) throw Error("书籍文件不存在，请检查 GitHub");
    const noteIds = latestBook.noteIds || [];
    const loaded = await Promise.all(
      noteIds.map(async (id) => {
        const note = await read("data/books/" + bid + "/notes/" + id + ".json");
        if (!note) throw Error("有笔记暂时无法加载（" + id.slice(0, 8) + "），没有删除数据，请重新读取云端");
        return note;
      }),
    );
    book = latestBook;
    notes = loaded.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    view = "book";
    render();
  }
  async function allNotes() {
    let all = await Promise.all(
      books.map(async (b) => {
        let o = await read("data/books/" + b.id + "/book.json");
        return Promise.all(
          (o?.noteIds || []).map(async (n) => {
            let x = await read("data/books/" + b.id + "/notes/" + n + ".json");
            if (!x) throw Error("知识卡暂时无法加载：" + n.slice(0, 8));
            return { ...x, bookTitle: b.title };
          }),
        );
      }),
    );
    return all.flat().filter(Boolean);
  }
  function cover(b) {
    return b.cover
      ? '<img alt="封面" src="' + esc(base + b.cover) + '">'
      : '<div class="cover-fallback">' + esc(b.title) + "</div>";
  }
  function header(title, sub, action = "", tag = "READING ARCHIVE", hand = "") {
    return (
      '<div class="hero"><div><div class="eyebrow">' +
      esc(tag) +
      '</div><h1 class="h1">' +
      esc(title) +
      '</h1><p class="sub">' +
      esc(sub) +
      "</p>" +
      (hand ? '<p class="hand"><b>+</b>' + esc(hand) + "</p>" : "") +
      "</div>" +
      action +
      "</div>"
    );
  }
  function rows(data) {
    return data.length
      ? '<div class="note-list">' +
          data
            .map(
              (n) =>
                '<div class="note-row"><button data-note="' +
                esc(n.id) +
                '" data-bid="' +
                esc(n.bookId) +
                '"><div class="note-title">' +
                esc(n.topic) +
                '</div><p class="sub line-clamp">' +
                esc(n.final?.summary || n.original?.understanding || "") +
                '</p><span class="chip ' +
                (n.status === "draft" ? "draft" : "done") +
                '">' +
                (n.status === "draft" ? "待讨论" : "知识卡") +
                '</span> <small class="muted">' +
                esc((n.updatedAt || "").slice(0, 10)) +
                '</small></button><button class="btn secondary small" data-edit="' +
                esc(n.id) +
                '" data-bid="' +
                esc(n.bookId) +
                '">编辑</button></div>',
            )
            .join("") +
          "</div>"
      : '<div class="empty">暂无笔记。用自己的话解释一个概念，就可以开始。</div>';
  }
  function render() {
    document
      .querySelectorAll(".nav-btn")
      .forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    let h = "";
    if (view === "library") {
      let filtered = books.filter((b) =>
        (b.title + " " + b.author + " " + b.category).toLowerCase().includes(search.toLowerCase()),
      );
      h =
        header(
          "我的书架",
          "微信读书负责阅读，这里负责理解和积累。",
          '<button class="btn" data-action="newbook">＋ 添加书籍</button>',
          "READING ARCHIVE",
          "reading · thinking · keeping",
        ) +
        '<div class="tools"><input class="field search" id="searchBooks" value="' +
        esc(search) +
        '" placeholder="搜索书籍"><span class="muted">' +
        filtered.length +
        " 本书</span></div>" +
        (filtered.length
          ? '<div class="book-grid">' +
            filtered
              .map(
                (b) =>
                  '<button class="book-card" data-book="' +
                  esc(b.id) +
                  '"><div class="cover">' +
                  cover(b) +
                  '</div><div class="book-name">' +
                  esc(b.title) +
                  '</div><div class="book-meta">' +
                  esc(b.author || "未填作者") +
                  " · " +
                  (b.noteCount || 0) +
                  " 条记录</div></button>",
              )
              .join("") +
            '<button class="book-card" data-action="newbook"><div class="cover add-cover"><span style="font-size:38px">＋</span> 添加书籍</div></button></div>'
          : '<div class="empty"><div class="empty-icon">📚</div><h3>从第一本书开始</h3><p>只需书名，不必输入章节目录。</p><button class="btn" data-action="newbook">添加书籍</button></div>');
    } else if (view === "book") {
      h =
        '<button class="back" data-action="library">← 返回书架</button><div class="book-head"><div class="cover">' +
        cover(book) +
        '</div><div><div class="eyebrow">' +
        esc(book.category || "READING") +
        '</div><h1 class="h1">' +
        esc(book.title) +
        '</h1><p class="sub">' +
        esc(book.author || "") +
        " · " +
        notes.length +
        ' 条学习记录</p><div class="book-actions"><button class="btn" data-action="newnote">＋ 开始复述</button><button class="btn secondary" data-action="editbook">编辑书籍</button></div></div></div>' +
        rows(notes);
    } else if (view === "note") {
      let n = active;
      h =
        '<div class="note-view"><button class="back" data-action="book">← 返回《' +
        esc(book.title) +
        '》</button><div class="eyebrow">LEARNING RECORD</div><h1 class="card-title">' +
        esc(n.topic) +
        '</h1><p class="sub">' +
        esc(book.title) +
        (n.chapter ? " · " + esc(n.chapter) : "") +
        '</p><div class="actions"><button class="btn" data-action="editnote">编辑 / 整理知识卡</button><button class="btn secondary" data-action="copyprompt">复制费曼纠错提示词</button><button class="btn secondary" data-action="copycardprompt">复制整理知识卡提示词</button><button class="btn secondary" data-action="copyoriginal">复制初次复述</button><button class="btn secondary" data-action="deletenote">删除记录</button></div><hr class="separator">' +
        fontControls() +
        '<h2 class="section-title">我的初次理解</h2>' +
        fields([
          ["一句话概括", n.original?.oneLine],
          ["我的理解", n.original?.understanding],
          ["我的例子", n.original?.example],
          ["仍有疑问", n.original?.questions],
        ]) +
        (n.status === "done"
          ? '<hr class="separator"><h2 class="section-title">讨论后的知识卡</h2>' +
            fields([
              ["一句话总结", n.final?.summary],
              ["关键概念", n.final?.concepts],
              ["我的例子", n.final?.example],
              ["曾经理解错误的地方", n.final?.misconceptions],
              ["延伸与补充", n.final?.extensions],
              ["复习问题", n.final?.question],
            ])
          : '<div class="empty">已保存初次复述，讨论完后可以继续整理知识卡。</div>') +
        "</div>";
    } else if (view === "notes")
      h =
        header("全部知识卡", "来自不同书籍的学习成果。", "", "KNOWLEDGE CARDS") +
        rows(
          deck.filter(
            (n) => n.status === "done" && JSON.stringify(n).toLowerCase().includes(search.toLowerCase()),
          ),
        );
    else if (view === "review") {
      let cards = deck.filter((n) => n.status === "done" && n.final?.question),
        n = cards[cardIndex % cards.length];
      h =
        header("主动回忆", "尝试解释，再翻开参考答案。", "", "ACTIVE RECALL") +
        (n
          ? '<div class="review-wrap"><p class="sub" style="text-align:center">' +
            (cardIndex + 1) +
            " / " +
            cards.length +
            " · " +
            esc(n.bookTitle) +
            '</p><button class="flip" data-action="flip"><small>' +
            (!flip ? "先在脑中回答" : "参考答案") +
            "</small>" +
            esc(flip ? n.final.concepts || n.final.summary : n.final.question) +
            '<small>点击翻面</small></button><div class="actions" style="justify-content:center"><button class="btn secondary" data-action="prev">上一张</button><button class="btn" data-action="next">下一张</button></div></div>'
          : '<div class="empty">尚无带复习问题的知识卡。</div>');
    } else if (view === "english") {
      window.DogEarEnglish?.render($("mainView"));
      return;
    }
    $("mainView").innerHTML = h;
  }
  function fields(f) {
    return f
      .filter((x) => x[1])
      .map(
        (x) =>
          '<div class="preview-field"><strong>' +
          x[0] +
          '</strong><p class="note-content">' +
          esc(x[1]) +
          "</p></div>",
      )
      .join("");
  }
  function modal(title, body) {
    $("modalRoot").innerHTML =
      '<div class="modal-overlay"><div class="modal"><div class="modal-head"><h2>' +
      esc(title) +
      '</h2><button class="close" data-action="close">✕</button></div>' +
      body +
      "</div></div>";
  }
  function close() {
    $("modalRoot").innerHTML = "";
  }
  function inp(id, label, content = "", rows = 0, placeholder = "") {
    return (
      '<div class="form-group"><label class="label" for="' +
      id +
      '">' +
      esc(label) +
      "</label>" +
      (rows
        ? '<textarea class="textarea" id="' +
          id +
          '" rows="' +
          rows +
          '" placeholder="' +
          esc(placeholder) +
          '">' +
          esc(content) +
          "</textarea>"
        : '<input class="field" id="' +
          id +
          '" value="' +
          esc(content) +
          '" placeholder="' +
          esc(placeholder) +
          '">') +
      "</div>"
    );
  }
  function editBook(b = null) {
    editingBook = b;
    modal(
      b ? "编辑书籍" : "添加书籍",
      '<form id="bookForm" class="stack">' +
        inp("title", "书名 *", b?.title) +
        inp("author", "作者（选填）", b?.author) +
        inp("category", "分类（选填）", b?.category) +
        '<div class="form-group"><label class="label">封面（选填）</label><input class="field" type="file" accept="image/*" id="coverFile"><small class="help">自动压缩封面并上传 GitHub</small></div><button type="submit" class="btn">☁ 保存到 GitHub</button></form>',
    );
  }
  function editNote(n = null) {
    active = n || null;
    let o = n?.original || {},
      f = n?.final || {};
    modal(
      n ? "编辑学习记录" : "费曼复述",
      '<form id="noteForm" class="stack"><p class="sub">初次复述和知识卡可以分开提交。章节完全选填。</p>' +
        inp("topic", "学习主题 *", n?.topic) +
        inp("chapter", "章节 / 位置（选填）", n?.chapter) +
        inp("oneLine", "一句话概括", o.oneLine, 2) +
        inp("understanding", "我的理解 *", o.understanding, 5, "不看书，用自己的话解释……") +
        inp("example", "我的例子（选填）", o.example, 3) +
        inp("questions", "疑问（选填）", o.questions, 3) +
        '<div class="actions"><button class="btn" type="submit">☁ 保存初次复述</button><button class="btn secondary" type="button" data-action="prompt">复制费曼纠错提示词</button></div><hr class="separator"><div class="step-number">DISCUSSION TO KNOWLEDGE</div><h3 style="margin:0">讨论结束后 · 整理知识卡</h3><p class="sub">先复制提示词给 ChatGPT / Claude，再把 JSON 整理结果粘贴回来。</p>' +
        inp("aiPaste", "粘贴 AI 整理结果", "", 4) +
        '<div class="actions"><button type="button" class="btn secondary small" data-action="cardprompt">复制整理提示词</button><button type="button" class="btn secondary small" data-action="parse">解析结果</button></div>' +
        inp("summary", "一句话总结", f.summary, 2) +
        inp("concepts", "关键概念", f.concepts, 4) +
        inp("finalExample", "我的例子", f.example, 3) +
        inp("misconceptions", "理解误区与修正", f.misconceptions, 3) +
        inp("extensions", "补充与延伸", f.extensions, 3) +
        inp("question", "复习问题", f.question, 2) +
        '<button type="button" class="btn" data-action="savecard">☁ 确认保存知识卡</button></form>',
    );
  }
  const original = () => ({
    oneLine: val("oneLine"),
    understanding: val("understanding"),
    example: val("example"),
    questions: val("questions"),
  });
  const final = () => ({
    summary: val("summary"),
    concepts: val("concepts"),
    example: val("finalExample"),
    misconceptions: val("misconceptions"),
    extensions: val("extensions"),
    question: val("question"),
  });
  async function copy(t) {
    try {
      await navigator.clipboard.writeText(t);
      msg("已复制到剪贴板");
    } catch {
      modal("手动复制", '<textarea class="textarea" rows="12" readonly>' + esc(t) + "</textarea>");
    }
  }
  function prompt(saved = null) {
    const field = (name, stored) => (saved ? (stored ?? "") : val(name));
    return (
      "你是一位严谨、耐心、善于启发思考的费曼学习教练。目标不是替我生成答案，而是帮助我通过解释、纠错、追问和再次表达，真正理解书中的知识。\n\n【第一步｜检查我的理解】\n先忠实理解并保留我的原话，不要把你的改写当成我的原始观点。简要判断：\n1. 哪些理解正确，可以保留；\n2. 哪些基本正确，但缺少条件、细节或适用范围；\n3. 哪些是概念混淆、逻辑跳跃或过度概括；\n4. 我的例子是否恰当，实际对应什么概念，是否有误用。\n区分作者观点、可核实的学科知识、我的个人推论、你的补充解释。若未提供原文，请明确说明无法直接核对作者的原意；不要凭印象编造书中原句、章节或页码。\n\n【第二步｜针对性纠错】\n优先讲清最关键的偏差：先指出问题，再解释原因，用简洁通俗的例子或反例帮助理解。正确的部分不要重复长篇讲解。对学术争议、理论局限或不确定的研究结论要标明，不把争议说成定论。不要无关扩展。\n\n【第三步｜逐轮启发提问】\n第一轮反馈后只提出一个最关键的开放式追问，然后等待我回答；根据我的回答再继续纠错或追问。不要一次抛出2～3道题，更不要立即公布追问答案。\n\n【第四步｜重新解释与巩固】\n当主要问题已澄清，邀请我不看书再用自己的话解释一次。比较前后理解是否更加准确、清晰、完整，指出仍需改进的地方。对于简单概念不强制重复，允许我自行结束讨论。\n\n【交流原则】\n自然对话，不机械套模板；客观、准确、具体，不刻意夸奖或挑错。如果我问了新问题，可以先回答再回到学习进程。在我明确要求整理学习成果之前，不要生成知识卡、JSON 或最终笔记。\n\n—— 以下是我的初次复述 ——" +
      "\n书籍：" +
      (book?.title || "未指定") +
      "\n主题：" +
      field("topic", saved?.topic) +
      "\n章节：" +
      (field("chapter", saved?.chapter) || "未提供") +
      "\n一句话概括：" +
      (field("oneLine", saved?.original?.oneLine) || "未填写") +
      "\n我的理解：" +
      field("understanding", saved?.original?.understanding) +
      "\n我的例子：" +
      (field("example", saved?.original?.example) || "未填写") +
      "\n我的疑问：" +
      (field("questions", saved?.original?.questions) || "未填写")
    );
  }
  function cardPrompt(saved = null) {
    return (
      '请把我们刚才完成的费曼学习讨论整理为一张「Dog-Ear」知识卡，目标是帮助我以后快速回顾、理解和主动回忆，而不是复述一篇泛泛的百科总结。\n\n请遵守：\n1. 只整理本次对话里真正讨论、澄清并有依据的内容，优先保留我的最终理解和关键修正。不要把我原先的错误当成正确结论。\n2. 区分作者观点、可核实的知识事实和延伸推论；若没有核对书籍原文，不要声称已核对，不要编造原文、页码或研究结论。\n3. 「我的例子」只写我确实提出的例子；你补充的例子可以标注“AI 补充”，不得冒充我的经历。某项没有讨论就留空，不要凑内容。\n4. 用通俗、准确、适合复习的中文写作，突出核心概念、成立条件、常见误区，以及一句能够真正检验理解的开放式复习问题。\n5. **只在当前聊天回复里输出一段可复制的 JSON 文本**，可以放在 json 代码块里。**不要创建、下载、附加或提供任何 .json 文件**，也不要在 JSON 前后写说明。\n6. JSON 顶层只有以下六个键，值必须全部是字符串，不要输出数组、Markdown 表格或额外字段；没有内容填空字符串：\n{"summary":"","concepts":"","example":"","misconceptions":"","extensions":"","question":""}\n\n字段含义：\nsummary：一句话总结。\nconcepts：核心概念、关键解释与适用条件。\nexample：本次讨论中的例子，区分我的例子与 AI 补充。\nmisconceptions：我最初有哪些误解、遗漏，最终如何修正；没有实际纠错就留空。\nextensions：必要的补充、知识联系与边界，标明推论或争议。\nquestion：一道不直接泄露答案、需要用自己的话解释的开放式复习问题。\n\n请只根据我们当前这段对话整理，不能因为知道书名就自行补出未讨论内容。\n\n学习主题：' +
      (saved?.topic || val("topic"))
    );
  }
  function parse() {
    let s = val("aiPaste").trim(),
      m = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (m) s = m[1];
    try {
      let o = JSON.parse(s);
      o = o.card || o;
      let keys = {
          summary: "summary",
          concepts: "concepts",
          example: "finalExample",
          misconceptions: "misconceptions",
          extensions: "extensions",
          question: "question",
        },
        count = 0;
      for (let k in keys)
        if (typeof o[k] === "string") {
          $(keys[k]).value = o[k];
          count++;
        }
      if (!count) throw Error("字段不匹配");
      msg("已解析 " + count + " 个字段，请检查后保存");
    } catch (err) {
      msg("解析失败，请使用 JSON 格式：" + err.message, true);
    }
  }
  async function coverUpload(bid) {
    let file = $("coverFile").files[0];
    if (!file) return editingBook?.cover || null;
    if (file.size > 8e6) throw Error("封面图片最大 8 MB");
    let bmp = await createImageBitmap(file),
      scale = Math.min(1, 600 / bmp.width, 900 / bmp.height),
      canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    let blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.8)),
      str = await new Promise((res, rej) => {
        let f = new FileReader();
        f.onload = () => res(f.result.split(",")[1]);
        f.onerror = rej;
        f.readAsDataURL(blob);
      }),
      path = "data/books/" + bid + "/cover.jpg",
      old = await fileInfo(path);
    await request("write", { path, sha: old?.sha || null, encoding: "base64", content: str });
    return path;
  }
  async function fileInfo(p) {
    return file(p);
  }
  async function saveBook() {
    let title = val("title").trim();
    if (!title) return msg("请填写书名", true);
    let btn = $("bookForm").querySelector('[type="submit"]');
    btn.disabled = true;
    try {
      let bid = editingBook?.id || id(),
        cover = await coverUpload(bid),
        b = {
          id: bid,
          title,
          author: val("author"),
          category: val("category"),
          cover,
          noteIds: editingBook?.noteIds || [],
          createdAt: editingBook?.createdAt || date(),
          updatedAt: date(),
        };
      await write("data/books/" + bid + "/book.json", b);
      let list = {
        version: 1,
        books: [
          ...books.filter((x) => x.id !== bid),
          { id: bid, title, author: b.author, category: b.category, cover, noteCount: b.noteIds.length },
        ],
      };
      await write("data/books.json", list);
      books = list.books;
      book = b;
      notes = editingBook ? notes : [];
      close();
      view = "book";
      render();
      msg("书籍已成功上传 GitHub");
    } catch (err) {
      msg("保存失败：" + err.message + "，如部分文件已写入请刷新检查。", true);
    } finally {
      btn.disabled = false;
    }
  }
  async function saveNote(isCard) {
    let topic = val("topic").trim(),
      understanding = val("understanding").trim();
    if (!topic || !understanding) return msg("学习主题、我的理解为必填", true);
    if (isCard && !val("summary").trim() && !val("concepts").trim())
      return msg("知识卡至少填写总结或关键概念", true);
    let btn = $("noteForm").querySelector(isCard ? '[data-action="savecard"]' : '[type="submit"]');
    btn.disabled = true;
    try {
      let n = active,
        ni = n?.id || id(),
        record = {
          id: ni,
          bookId: book.id,
          topic,
          chapter: val("chapter"),
          original: original(),
          final: final(),
          status: isCard ? "done" : n?.status || "draft",
          createdAt: n?.createdAt || date(),
          updatedAt: date(),
        };
      await write("data/books/" + book.id + "/notes/" + ni + ".json", record);
      let b = { ...book, noteIds: [...new Set([...(book.noteIds || []), ni])], updatedAt: date() };
      await write("data/books/" + book.id + "/book.json", b);
      book = b;
      notes = [record, ...notes.filter((x) => x.id !== ni)];
      let index = {
        version: 1,
        books: books.map((x) => (x.id === b.id ? { ...x, noteCount: b.noteIds.length } : x)),
      };
      try {
        await write("data/books.json", index);
        books = index.books;
      } catch (err) {
        msg("笔记已保存，书架计数未更新：" + err.message, true);
      }
      active = record;
      close();
      view = "note";
      render();
      msg("GitHub 已确认保存");
    } catch (err) {
      msg("保存失败：" + err.message + "，请先检查云端是否已部分提交。", true);
    } finally {
      btn.disabled = false;
    }
  }
  async function deleteNote() {
    if (!confirm("确定删除这张笔记吗？Git 历史仍可能保留旧版。")) return;
    try {
      let path = "data/books/" + book.id + "/notes/" + active.id + ".json",
        f = await fileInfo(path);
      await request("delete", { path, sha: f.sha });
      book.noteIds = book.noteIds.filter((x) => x !== active.id);
      await write("data/books/" + book.id + "/book.json", book);
      notes = notes.filter((x) => x.id !== active.id);
      view = "book";
      render();
      msg("已删除云端笔记");
    } catch (err) {
      msg("删除未完全完成：" + err.message, true);
    }
  }
  function settings() {
    const valid = !!sessionToken && sessionExpires > Date.now();
    const expiry = valid ? new Date(sessionExpires).toLocaleString("zh-CN") : "未登录";
    modal(
      "云端连接",
      '<div class="stack"><p class="sub">知识笔记仍全部保存在 GitHub。记住此设备时，浏览器只保存有效期内的登录凭证，不保存写入口令。</p><div class="copy-block"><span class="status-dot ' +
        (valid ? "connected" : "") +
        '"></span>登录状态：' +
        (valid ? "已记住此设备，到期 " + esc(expiry) : "未连接") +
        "</div>" +
        inp("workerUrl", "Cloudflare Worker URL", worker, 0, "https://xxx.workers.dev") +
        '<div class="form-group"><label class="label">写入口令</label><input id="writePassword" type="password" autocomplete="off" class="field" placeholder="仅首次或到期后填写"></div><label style="display:flex;align-items:center;gap:9px;font-size:14px"><input type="checkbox" id="rememberDevice" checked> 记住此设备 30 天</label><div class="actions"><button class="btn" data-action="connect">验证并连接</button><button class="btn secondary" data-action="logout">退出此设备</button></div><button class="btn secondary" data-action="refresh">重新读取 GitHub 数据</button><div class="font-settings"><div class="label">阅读字号</div><p class="help">调整笔记正文和知识卡字号，只保存在当前设备，不修改 GitHub 笔记。</p>' +
        fontControls() +
        '</div><p class="help">不勾选时，只在本次页面会话中保持登录。公共设备不要勾选。退出会清除本机登录凭证，但不会撤销已签发凭证；如需立即让全部设备失效，请更换 Cloudflare 的 WRITE_PASSWORD。</p></div>',
    );
  }
  async function connect() {
    let w = val("workerUrl").trim().replace(/\/$/, ""),
      p = val("writePassword"),
      remember = $("rememberDevice")?.checked === true;
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(w)) return msg("请输入正确的 HTTPS Worker URL", true);
    if (!p) return msg("请输入写入口令", true);
    try {
      const r = await fetch(w + "/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: p, remember }),
        }),
        j = await r.json();
      if (!r.ok || !j.token || !Number.isFinite(j.expiresIn)) throw Error(j.error || "验证失败");
      clearSession();
      worker = w;
      sessionToken = j.token;
      sessionExpires = Date.now() + j.expiresIn * 1000;
      if (remember) {
        try {
          localStorage.setItem(
            SESSION_KEY,
            JSON.stringify({ url: worker, token: sessionToken, expires: sessionExpires }),
          );
        } catch {
          msg("登录成功，但浏览器禁止存储登录状态，重新打开后仍需登录", true);
        }
      }
      close();
      msg(remember ? "已连接：本设备记住登录 30 天" : "已连接：当前页面会话有效");
    } catch (err) {
      msg("连接失败：" + err.message, true);
    }
  }
  async function logout() {
    clearSession();
    close();
    msg("已退出此设备，已清除本地登录凭证");
  }
  async function action(a, el) {
    if (a === "close") {
      close();
      return;
    }
    if (a === "library") {
      view = "library";
      render();
    } else if (a === "book") {
      view = "book";
      render();
    } else if (a === "newbook") editBook();
    else if (a === "editbook") editBook(book);
    else if (a === "newnote") editNote();
    else if (a === "editnote") editNote(active);
    else if (a === "prompt") copy(prompt());
    else if (a === "copyprompt") copy(prompt(active));
    else if (a === "cardprompt") copy(cardPrompt());
    else if (a === "copycardprompt") copy(cardPrompt(active));
    else if (a === "parse") parse();
    else if (a === "savecard") await saveNote(true);
    else if (a === "copyoriginal") copy(JSON.stringify(active.original, null, 2));
    else if (a === "fontminus") changeReadingFont(-1);
    else if (a === "fontplus") changeReadingFont(1);
    else if (a === "fontreset") changeReadingFont(0);
    else if (a === "deletenote") await deleteNote();
    else if (a === "connect") await connect();
    else if (a === "logout") await logout();
    else if (a === "refresh") {
      await load();
      if (book) await openBook(book.id);
      close();
      render();
      msg("已重新读取 GitHub");
    } else if (a === "retryload") {
      await load();
      render();
      msg("已从 GitHub 读取最新数据");
    } else if (a === "flip") {
      flip = !flip;
      render();
    } else if (a === "next" || a === "prev") {
      cardIndex = Math.max(0, cardIndex + (a === "next" ? 1 : -1));
      flip = false;
      render();
    }
  }
  document.addEventListener("click", async (ev) => {
    let b = ev.target.closest("button");
    if (!b) return;
    try {
      if (b.dataset.action) await action(b.dataset.action, b);
      else if (b.dataset.book) await openBook(b.dataset.book);
      else if (b.dataset.note || b.dataset.edit) {
        let bid = b.dataset.bid;
        if (!book || book.id !== bid) await openBook(bid);
        active = notes.find((n) => n.id === (b.dataset.note || b.dataset.edit));
        if (b.dataset.edit) editNote(active);
        else {
          view = "note";
          render();
        }
      } else if (b.dataset.view) {
        view = b.dataset.view;
        if (view === "notes" || view === "review") deck = await allNotes();
        cardIndex = 0;
        flip = false;
        render();
      } else if (b.id === "settingsBtn") settings();
      else if (b.id === "brand") {
        view = "library";
        render();
      }
    } catch (err) {
      msg(err.message, true);
    }
  });
  document.addEventListener("submit", async (ev) => {
    if (ev.target.id === "bookForm") {
      ev.preventDefault();
      await saveBook();
    }
    if (ev.target.id === "noteForm") {
      ev.preventDefault();
      await saveNote(false);
    }
  });
  document.addEventListener("input", (ev) => {
    if (ev.target.id === "searchBooks") {
      search = ev.target.value;
      let at = ev.target.selectionStart;
      render();
      $("searchBooks")?.focus();
      $("searchBooks")?.setSelectionRange(at, at);
    }
  });
  window.addEventListener("beforeunload", (ev) => {
    if ($("noteForm") || $("bookForm") || window.DogEarEnglish?.isDirty()) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  });
  // Shared helpers for the English module (assets/english.js).
  window.DogEar = {
    read,
    write,
    file,
    request,
    msg,
    modal,
    close,
    copy,
    esc,
    uid: id,
    now: date,
    getView: () => view,
    setView(next) {
      view = next;
      render();
    },
  };

  load()
    .then(render)
    .catch((err) => {
      document.getElementById("mainView").innerHTML =
        '<div class="empty"><h3>云端数据暂时加载失败</h3><p>没有删除任何笔记。请检查网络或重新加载，避免在空白书架上覆盖数据。</p><button class="btn" data-action="retryload">重新加载</button></div>';
      msg("初始读取失败：" + err.message, true);
    });
})();
