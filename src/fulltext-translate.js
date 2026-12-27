// 整篇翻译（免费）0.1.2 — Zotero 8–11 bootstrapped plugin main logic.
// Extracts PDF full text, translates it paragraph by paragraph through free,
// no-API-key channels, and stores one bilingual HTML child note.
// Text only: original PDF layout, formulas and figures are not preserved.

var FullTextTranslateFree = {
  id: null,
  version: null,
  rootURI: null,

  // Attributes written into the generated note so a later run can find the
  // same note again instead of creating a duplicate.
  MARKER_ATTR: "data-fulltext-translate",
  SRC_ATTR: "data-fulltext-translate-src",
  NOTE_CLASS: "fulltext-translate-note",

  CACHE_FILE: "fulltext-translate-cache.json",
  CACHE_MAX_ENTRIES: 4000,
  REQUEST_PACING_MS: 300,
  REQUEST_MAX_LEN: 1500,

  _menuIDs: [],
  _running: false,
  _cancelRequested: false,
  _progressWindow: null,
  _detectedLang: null,
  _cache: null,
  _cacheDirty: false,
  _channelFailures: new Map(),
  CHANNEL_FAILURE_LIMIT: 2,
  _noteMap: new Map(),

  init({ id, version, rootURI }) {
    this.id = id;
    this.version = version;
    this.rootURI = rootURI;
  },

  // ---------------------------------------------------------------------
  // Window / menu wiring
  // ---------------------------------------------------------------------

  addToAllWindows() {
    for (let win of Zotero.getMainWindows()) {
      try {
        this.addToWindow(win);
      }
      catch (e) {
        Zotero.debug("[fulltext-translate] addToWindow failed: " + e);
      }
    }
    this.registerMenus();
  },

  addToWindow(window) {
    try {
      window.MozXULElement.insertFTLIfNeeded("fulltext-translate.ftl");
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] insertFTL failed: " + e);
    }
  },

  removeFromAllWindows() {
    if (!Zotero.MenuManager) {
      this._menuIDs = [];
      return;
    }
    for (let menuID of this._menuIDs) {
      try {
        Zotero.MenuManager.unregisterMenu(menuID);
      }
      catch (e) {
        Zotero.debug("[fulltext-translate] unregisterMenu failed: " + e);
      }
    }
    this._menuIDs = [];
  },

  destroy() {
    this.closeProgressWindow();
    if (this._cacheDirty) {
      this.saveCache().catch(e => Zotero.debug("[fulltext-translate] cache flush failed: " + e));
    }
  },

  registerMenus() {
    if (this._menuIDs.length) return;
    if (!Zotero.MenuManager || !Zotero.MenuManager.registerMenu) {
      Zotero.debug("[fulltext-translate] MenuManager unavailable (requires Zotero 8+)");
      return;
    }

    let add = (options) => {
      try {
        let registeredID = Zotero.MenuManager.registerMenu(options);
        if (registeredID) this._menuIDs.push(registeredID);
        else Zotero.debug("[fulltext-translate] registerMenu returned no id for " + options.menuID);
      }
      catch (e) {
        Zotero.logError(e);
      }
    };

    add({
      menuID: "fulltext-translate-menu",
      pluginID: this.id,
      target: "main/library/item",
      menus: [
        {
          menuType: "menuitem",
          l10nID: "fulltext-translate-menu",
          onShowing: (event, context) => {
            let items = (context && context.items) || [];
            let ok = items.length === 1 && items[0]
              && (items[0].isRegularItem() || items[0].isAttachment());
            if (context && context.setVisible) context.setVisible(!!ok);
          },
          onCommand: (event, context) => {
            let items = (context && context.items) || [];
            if (!items.length) {
              let pane = Zotero.getActiveZoteroPane && Zotero.getActiveZoteroPane();
              items = pane ? pane.getSelectedItems() : [];
            }
            this.translateSelected(items).catch((e) => {
              Zotero.logError(e);
              this.finishProgress("整篇翻译失败", String((e && e.message) || e), 12000);
            });
          },
        },
      ],
    });

    // Only visible while a translation is running: lets the user stop a
    // long paper without killing Zotero or closing the progress window.
    add({
      menuID: "fulltext-translate-cancel-menu",
      pluginID: this.id,
      target: "main/library/item",
      menus: [
        {
          menuType: "menuitem",
          l10nID: "fulltext-translate-cancel-menu",
          onShowing: (event, context) => {
            if (context && context.setVisible) context.setVisible(this._running);
          },
          onCommand: () => {
            if (this._running) this._cancelRequested = true;
          },
        },
      ],
    });
  },

  // ---------------------------------------------------------------------
  // Progress reporting: ONE window for the whole run.
  // Creating a ProgressWindow per update (0.1.1 behaviour) leaves dozens of
  // stacked windows on screen for long papers.
  // ---------------------------------------------------------------------

  showProgress(headline, description) {
    try {
      let pw = new Zotero.ProgressWindow({ closeOnClick: false });
      pw.changeHeadline(headline);
      if (description) pw.addDescription(description);
      pw.show();
      this._progressWindow = pw;
      return pw;
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] progress window failed: " + e);
      return null;
    }
  },

  setProgress(text) {
    let pw = this._progressWindow;
    if (!pw) return;
    try {
      pw.changeHeadline(text);
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] setProgress failed: " + e);
    }
  },

  finishProgress(headline, description, ms) {
    let pw = this._progressWindow;
    this._progressWindow = null;
    if (!pw) {
      this.notifyOnce(headline, description, ms);
      return;
    }
    try {
      pw.changeHeadline(headline);
      if (description) pw.addDescription(description);
      pw.startCloseTimer(ms || 6000);
    }
    catch (e) {
      this.notifyOnce(headline, description, ms);
    }
  },

  notifyOnce(headline, description, ms) {
    try {
      let pw = new Zotero.ProgressWindow({ closeOnClick: true });
      pw.changeHeadline(headline);
      if (description) pw.addDescription(description);
      pw.show();
      pw.startCloseTimer(ms || 5000);
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] " + headline + " " + (description || ""));
    }
  },

  // Kept for backwards compatibility with 0.1.1 call sites.
  notify(headline, description, ms) {
    this.notifyOnce(headline, description, ms);
  },

  closeProgressWindow() {
    let pw = this._progressWindow;
    this._progressWindow = null;
    if (!pw) return;
    try {
      pw.close();
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] close progress failed: " + e);
    }
  },

  // ---------------------------------------------------------------------
  // Translation cache: makes Cancel / Crash / re-run resume where it stopped
  // instead of paying for every paragraph again.
  // ---------------------------------------------------------------------

  cachePath() {
    try {
      let dir = Zotero.DataDirectory && Zotero.DataDirectory.dir;
      if (!dir || typeof PathUtils === "undefined") return null;
      return PathUtils.join(dir, this.CACHE_FILE);
    }
    catch (e) {
      return null;
    }
  },

  async loadCache() {
    if (this._cache) return this._cache;
    this._cache = new Map();
    let path = this.cachePath();
    if (!path || typeof IOUtils === "undefined") return this._cache;
    try {
      if (await IOUtils.exists(path)) {
        let parsed = JSON.parse(await IOUtils.readUTF8(path));
        if (parsed && Array.isArray(parsed.entries)) {
          for (let entry of parsed.entries) {
            if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
              this._cache.set(entry[0], entry[1]);
            }
          }
        }
        if (parsed && parsed.notes && typeof parsed.notes === "object") {
          for (let key of Object.keys(parsed.notes)) {
            let noteID = parsed.notes[key];
            if (typeof noteID === "number") this._noteMap.set(key, noteID);
          }
        }
      }
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] cache load failed: " + e);
    }
    return this._cache;
  },

  async saveCache() {
    if (!this._cache || !this._cacheDirty) return;
    let path = this.cachePath();
    if (!path || typeof IOUtils === "undefined") {
      this._cacheDirty = false;
      return;
    }
    let entries = Array.from(this._cache.entries());
    if (entries.length > this.CACHE_MAX_ENTRIES) {
      entries = entries.slice(entries.length - this.CACHE_MAX_ENTRIES);
      this._cache = new Map(entries);
    }
    this._cacheDirty = false;
    try {
      let notes = {};
      for (let [key, noteID] of this._noteMap) notes[key] = noteID;
      await IOUtils.writeUTF8(path, JSON.stringify({ version: 1, entries, notes }));
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] cache save failed: " + e);
    }
  },

  cacheKey(pdfItem, text) {
    let key = "item";
    try {
      key = pdfItem.libraryID + ":" + (pdfItem.key || pdfItem.id);
    }
    catch (e) {}
    return key + ":" + this.hash(text);
  },

  // 32-bit FNV-1a; only used as a cache key, not for security.
  hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  },

  // ---------------------------------------------------------------------
  // Item / PDF resolution
  // ---------------------------------------------------------------------

  async resolvePdfAttachment(item) {
    if (!item) return null;
    if (item.isAttachment()) {
      return item.attachmentContentType === "application/pdf" ? item : null;
    }
    if (item.isRegularItem()) {
      let pdfs = [];
      for (let id of item.getAttachments()) {
        let att = await Zotero.Items.getAsync(id);
        if (att && att.attachmentContentType === "application/pdf") pdfs.push(att);
      }
      // Prefer an attachment whose file is really on this machine.
      for (let att of pdfs) {
        let path = null;
        try {
          path = att.getFilePath();
        }
        catch (e) {}
        if (path) return att;
      }
      return pdfs[0] || null;
    }
    return null;
  },

  textFromPDFResult(result) {
    if (typeof result === "string") return result;
    if (!result) return "";
    if (typeof result.text === "string") return result.text;
    if (typeof result.content === "string") return result.content;
    return "";
  },

  async extractText(pdfItem) {
    // Primary: Zotero's PDF worker (reading the text layer / full-text index).
    if (Zotero.PDFWorker && typeof Zotero.PDFWorker.getFullText === "function") {
      try {
        let text = this.textFromPDFResult(await Zotero.PDFWorker.getFullText(pdfItem.id));
        if (text && text.trim().length > 50) return text;
      }
      catch (e) {
        Zotero.debug("[fulltext-translate] PDFWorker.getFullText failed: " + e);
      }
    }
    // Fallback: the cached full-text index file.
    try {
      if (Zotero.FullText && Zotero.FullText.getItemCacheFile) {
        let cacheFile = Zotero.FullText.getItemCacheFile(pdfItem);
        let path = typeof cacheFile === "string" ? cacheFile : (cacheFile && cacheFile.path);
        if (path && typeof IOUtils !== "undefined" && await IOUtils.exists(path)) {
          let text = await IOUtils.readUTF8(path);
          if (text && text.trim().length > 50) return text;
        }
      }
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] cache fallback failed: " + e);
    }
    return "";
  },

  // ---------------------------------------------------------------------
  // Text splitting
  // ---------------------------------------------------------------------

  splitParagraphs(text) {
    let cleaned = text
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      // Join hyphenated line breaks: "trans-\nlation" -> "translation"
      .replace(/(\w)-\n(\w)/g, "$1$2")
      // Join wrapped lines inside a paragraph (single newline -> space),
      // keep blank lines as paragraph breaks.
      .replace(/([^\n])\n(?!\n)/g, "$1 ");
    let paras = cleaned.split(/\n\s*\n/)
      .map(p => p.replace(/\s+/g, " ").trim())
      .filter(p => p.length > 0);
    // If extraction produced one giant block, chunk by sentence instead.
    if (paras.length <= 2 && cleaned.length > 4000) {
      paras = this.chunkBySentence(cleaned.replace(/\s+/g, " ").trim(), 1200);
    }
    return paras;
  },

  chunkBySentence(text, maxLen) {
    let sentences = text.match(/[^.!?。！？]+[.!?。！？]+["')\]]*\s*|[^.!?。！？]+$/g) || [text];
    let chunks = [];
    let cur = "";
    for (let s of sentences) {
      if ((cur + s).length > maxLen && cur) {
        chunks.push(cur.trim());
        cur = s;
      }
      else {
        cur += s;
      }
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  },

  // Split a long paragraph into request-sized pieces. Free endpoints choke on
  // very long queries (and Google's GET endpoint returns 429 long before the
  // documented limit), so keep pieces small.
  splitForRequest(paragraph, maxLen) {
    maxLen = maxLen || this.REQUEST_MAX_LEN;
    if (paragraph.length <= maxLen) return [paragraph];
    return this.chunkBySentence(paragraph, maxLen);
  },

  escapeHTML(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  },
  // ---------------------------------------------------------------------
  // HTTP helpers
  // ---------------------------------------------------------------------

  async httpJSON(method, url, opts) {
    opts = opts || {};
    let req = {
      timeout: opts.timeout || 25000,
      headers: { Accept: "application/json" },
    };
    if (opts.form) {
      req.body = Object.keys(opts.form)
        .map(k => encodeURIComponent(k) + "=" + encodeURIComponent(opts.form[k]))
        .join("&");
      req.headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    else if (opts.body !== undefined) {
      req.body = JSON.stringify(opts.body);
      req.headers["Content-Type"] = "application/json";
    }
    let xhr = await Zotero.HTTP.request(method, url, req);
    let text = (xhr && xhr.responseText) || "";
    if (!text.trim()) throw new Error("服务返回空内容");
    return JSON.parse(text);
  },

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  // Only status-code throttling/server hiccups are worth repeating. Network
  // timeouts are NOT: a blocked host would otherwise burn the full retry budget
  // on every single paragraph before falling back to the next channel.
  isRetryableError(e) {
    let status = e && (e.status || (e.xmlhttp && e.xmlhttp.status));
    if (status === 408 || status === 429 || status === 500 || status === 502
        || status === 503 || status === 504) {
      return true;
    }
    let msg = String((e && e.message) || e || "");
    return /\b(408|429|500|502|503|504)\b/.test(msg);
  },

  async withRetry(label, fn, attempts) {
    attempts = attempts || 3;
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await fn();
      }
      catch (e) {
        lastError = e;
        if (this._cancelRequested || !this.isRetryableError(e) || attempt === attempts - 1) throw e;
        let wait = 700 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
        Zotero.debug("[fulltext-translate] " + label + " retry in " + wait + "ms: " + e);
        await this.sleep(wait);
      }
    }
    throw lastError;
  },

  // ---------------------------------------------------------------------
  // Translation channels (all keyless).
  //
  // 1. Google "gtx" endpoint — POST with dj=1. The GET form of the same
  //    endpoint is throttled hard (HTTP 429 after a couple of calls), POST
  //    is not, and GET would also overflow the URL length for 1500 chars.
  // 2. Google "dict-chrome-ex" on clients5.google.com — different host and
  //    quota bucket, also reports the detected source language.
  // 3. MyMemory — pure fallback, ~500 chars per request, daily quota.
  //
  // LibreTranslate was dropped in 0.1.2: the public instance now requires an
  // API key (HTTP 400/403 without one), so it only ever burned a timeout.
  // ---------------------------------------------------------------------

  async translateGoogle(text) {
    let url = "https://translate.googleapis.com/translate_a/single"
      + "?client=gtx&sl=auto&tl=zh-CN&dt=t&dj=1";
    let data = await this.httpJSON("POST", url, { form: { q: text }, timeout: 15000 });
    return this.parseGoogleGtx(data);
  },

  parseGoogleGtx(data) {
    if (!data || !Array.isArray(data.sentences)) throw new Error("Google 通道返回异常");
    if (data.src) this._detectedLang = data.src;
    let out = data.sentences.map(s => (s && s.trans) || "").join("");
    if (!out.trim()) throw new Error("Google 通道返回空译文");
    return out;
  },

  async translateGoogleDict(text) {
    let url = "https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN";
    let data = await this.httpJSON("POST", url, { form: { q: text }, timeout: 15000 });
    return this.parseGoogleDict(data);
  },

  parseGoogleDict(data) {
    if (!Array.isArray(data)) throw new Error("Google(dict) 通道返回异常");
    let parts = [];
    for (let entry of data) {
      if (typeof entry === "string") {
        parts.push(entry);
      }
      else if (Array.isArray(entry)) {
        if (typeof entry[0] === "string") parts.push(entry[0]);
        if (typeof entry[1] === "string") this._detectedLang = entry[1];
      }
    }
    let out = parts.join("");
    if (!out.trim()) throw new Error("Google(dict) 通道返回空译文");
    return out;
  },

  shortLang(lang) {
    if (!lang) return null;
    let value = String(lang).toLowerCase().replace(/_/g, "-");
    if (/^zh/.test(value)) return "zh-CN";
    return value.split("-")[0] || null;
  },

  // Cheap local guess, only used to pick MyMemory's langpair when no channel
  // has reported a detected language yet.
  guessLang(text) {
    if (/[\u3040-\u30ff]/.test(text)) return "ja";
    if (/[\uac00-\ud7af]/.test(text)) return "ko";
    if (/[\u0400-\u04ff]/.test(text)) return "ru";
    if (/[\u4e00-\u9fff]/.test(text)) return "zh-CN";
    return "en";
  },

  async translateMyMemory(text) {
    let source = this.shortLang(this._detectedLang) || this.guessLang(text);
    if (this.shortLang(source) === "zh-CN" || /^zh/.test(source)) return text;
    let out = [];
    for (let piece of this.chunkBySentence(text, 450)) {
      let url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(piece)
        + "&langpair=" + encodeURIComponent(source + "|zh-CN");
      let data = await this.httpJSON("GET", url);
      let translated = data && data.responseData && data.responseData.translatedText;
      if (!translated || /QUERY LENGTH LIMIT|INVALID (SOURCE|LANG)|MYMEMORY WARNING|TOO MANY/i.test(translated)) {
        throw new Error("MyMemory 通道限流或返回异常");
      }
      out.push(translated);
    }
    let result = out.join(" ");
    if (!result.trim()) throw new Error("MyMemory 通道返回空译文");
    return result;
  },

  async translateChunk(text) {
    // Skip chunks that are already Chinese or contain almost no words.
    let cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    let letters = (text.match(/[A-Za-z]/g) || []).length;
    if (letters < 10 || cjk > letters) return { text, channel: "原文保留" };

    let channels = [
      ["Google", () => this.withRetry("Google", () => this.translateGoogle(text), 3)],
      ["Google(dict)", () => this.withRetry("Google(dict)", () => this.translateGoogleDict(text), 2)],
      ["MyMemory", () => this.withRetry("MyMemory", () => this.translateMyMemory(text), 2)],
    ];
    let errors = [];
    for (let channel of channels) {
      let name = channel[0];
      if (this._cancelRequested) throw new Error("已取消");
      // Circuit breaker: a channel that already failed twice in this run is
      // skipped, so a blocked host costs at most two paragraphs, not one per
      // paragraph of a 40-page PDF.
      if ((this._channelFailures.get(name) || 0) >= this.CHANNEL_FAILURE_LIMIT) {
        errors.push(name + ": 本次已跳过（连续失败）");
        continue;
      }
      try {
        let translated = await channel[1]();
        this._channelFailures.delete(name);
        return { text: translated, channel: name };
      }
      catch (e) {
        if (this._cancelRequested) throw new Error("已取消");
        this._channelFailures.set(name, (this._channelFailures.get(name) || 0) + 1);
        errors.push(name + ": " + ((e && e.message) || e));
        Zotero.debug("[fulltext-translate] " + name + " failed: " + e);
      }
    }
    throw new Error("免费翻译通道全部失败（" + errors.join("；") + "）。可能是限流或网络问题，稍后再试。");
  },

  // ---------------------------------------------------------------------
  // Note management
  // ---------------------------------------------------------------------

  noteKey(pdfItem) {
    try {
      return pdfItem.key || String(pdfItem.id);
    }
    catch (e) {
      return "unknown";
    }
  },

  noteTitlePrefix(title) {
    return "整篇翻译（免费）：" + (title || "未命名文献");
  },

  // Does this note look like one of ours for this PDF?
  // Zotero 8 的笔记走 ProseMirror 编辑器，schema 可能丢掉未知的 data-* 属性，
  // 所以除了标记属性，还认容器 class + 标题，避免升级后去重突然失效。
  isOwnNote(note, key, titlePrefix) {
    let content = String((note && note.getNote && note.getNote()) || "");
    if (!content) return false;
    if (key && content.indexOf(this.SRC_ATTR + '="' + key + '"') !== -1) return true;
    return content.indexOf(this.NOTE_CLASS) !== -1
      && content.indexOf(titlePrefix) !== -1;
  },

  // Find the note this plugin generated for the same PDF in an earlier run so
  // that re-running updates it instead of piling up duplicates.
  //
  // Three layers, cheapest first:
  //   1. note ID remembered in the plugin cache (survives restarts);
  //   2. child notes of a regular item;
  //   3. library search, for standalone PDF attachments (notes can only be
  //      top-level items there).
  async findExistingNote(parent, pdfItem, title) {
    let key = this.noteKey(pdfItem);
    let titlePrefix = this.noteTitlePrefix(title);
    let belongsHere = (note) => {
      if (!note || typeof note.isNote !== "function" || !note.isNote()) return false;
      if (parent.isRegularItem()) return note.parentID === parent.id;
      return !note.parentID;
    };

    let rememberedID = this._noteMap.get(key);
    if (rememberedID) {
      let note = null;
      try {
        note = await Zotero.Items.getAsync(rememberedID);
      }
      catch (e) {}
      if (belongsHere(note)) return note;
      this._noteMap.delete(key);
    }

    if (parent.isRegularItem()) {
      for (let id of (parent.getNotes() || [])) {
        let note = Zotero.Items.get(id);
        if (belongsHere(note) && this.isOwnNote(note, key, titlePrefix)) return note;
      }
      return null;
    }

    try {
      let search = new Zotero.Search();
      search.libraryID = parent.libraryID;
      search.addCondition("itemType", "is", "note");
      search.addCondition("note", "contains", titlePrefix);
      for (let id of await search.search()) {
        let note = await Zotero.Items.getAsync(id);
        if (belongsHere(note) && this.isOwnNote(note, key, titlePrefix)) return note;
      }
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] note lookup failed: " + e);
    }
    return null;
  },

  buildNoteHTML({ title, pdfKey, paragraphs, translatedByPara, channelsUsed, cached, failed, cancelled }) {
    let dateStr = new Date().toLocaleString("zh-CN");
    let marker = this.MARKER_ATTR + '="' + this.escapeHTML(this.version || "") + '"';
    let html = "<div class=\"" + this.NOTE_CLASS + "\" " + marker + " " + this.SRC_ATTR + '="'
      + this.escapeHTML(pdfKey || "") + '" spellcheck="false" lang="zh-CN">';
    html += "<h1>整篇翻译（免费）：" + this.escapeHTML(title || "未命名文献") + "</h1>";

    let meta = "由「整篇翻译（免费）」插件生成于 " + this.escapeHTML(dateStr)
      + "；通道：" + this.escapeHTML(Array.from(channelsUsed).join("、") || "缓存")
      + "。提取文本翻译，不保留原 PDF 排版、公式和图表；机器翻译，仅供理解参考。";
    if (cached) meta += "本次复用缓存 " + cached + " 段。";
    if (cancelled) meta += "本次是中途取消的未完成版本，重新运行会从断点继续。";
    html += "<p><em>" + meta + "</em></p>";
    if (failed) {
      html += "<p><strong>有 " + failed + " 段翻译失败，已在正文中标出，可重新运行补齐。</strong></p>";
    }
    paragraphs.forEach((paragraph, i) => {
      let translated = (translatedByPara[i] || []).join(" ");
      html += "<p>" + this.escapeHTML(paragraph) + "</p>";
      html += "<p><strong>译：</strong>"
        + (translated ? this.escapeHTML(translated) : "<em>（未翻译）</em>") + "</p>";
    });
    html += "</div>";
    return html;
  },

  async saveNote(parent, pdfItem, html, title) {
    let note = await this.findExistingNote(parent, pdfItem, title);
    let created = false;
    if (!note) {
      note = new Zotero.Item("note");
      note.libraryID = parent.libraryID;
      if (parent.isRegularItem()) note.parentID = parent.id;
      created = true;
    }
    note.setNote(html);
    await note.saveTx();
    try {
      this._noteMap.set(this.noteKey(pdfItem), note.id);
      this._cacheDirty = true;
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] remember note failed: " + e);
    }
    return { note, created };
  },
  // ---------------------------------------------------------------------
  // Main entry point
  // ---------------------------------------------------------------------

  async translateSelected(items) {
    if (this._running) {
      this.notifyOnce("整篇翻译正在进行中",
        "等当前这一篇翻完；要中止请用右键菜单里的「取消整篇翻译」。", 7000);
      return;
    }
    if (!items || items.length !== 1) {
      this.notifyOnce("整篇翻译（免费）", "请先选中一条带 PDF 的文献或 PDF 附件。", 6000);
      return;
    }

    let item = items[0];
    let pdf = await this.resolvePdfAttachment(item);
    if (!pdf) {
      this.notifyOnce("没找到 PDF", "这条文献下没有 PDF 附件，先把 PDF 存进来再翻译。", 7000);
      return;
    }
    let parent = item.isRegularItem() ? item : (pdf.parentItem || pdf);
    let title = "";
    try {
      title = parent.getField("title") || pdf.getField("title") || "";
    }
    catch (e) {}

    this._running = true;
    this._cancelRequested = false;
    this._detectedLang = null;
    this._channelFailures = new Map();

    try {
      this.showProgress("整篇翻译：正在提取 PDF 全文…",
        "提取文本翻译，不保留原排版/公式/图表。翻译中可右键 →「取消整篇翻译」。");

      let fullText = await this.extractText(pdf);
      if (!fullText || fullText.trim().length < 50) {
        this.finishProgress("提取不到文本",
          "这份 PDF 可能没有文本层（扫描版），或文件不在本机。扫描版需要先 OCR。", 10000);
        return;
      }

      let paragraphs = this.splitParagraphs(fullText);
      let units = [];
      paragraphs.forEach((paragraph, index) => {
        for (let piece of this.splitForRequest(paragraph)) {
          units.push({ paraIndex: index, text: piece });
        }
      });

      let cache = await this.loadCache();
      let translatedByPara = paragraphs.map(() => []);
      let channelsUsed = new Set();
      let failed = 0;
      let cached = 0;
      let liveSucceeded = 0;
      let attempted = 0;
      let completedUnits = 0;
      let cancelled = false;

      for (let i = 0; i < units.length; i++) {
        if (this._cancelRequested) {
          cancelled = true;
          break;
        }
        let unit = units[i];
        let pct = Math.round(((i + 1) / units.length) * 100);
        this.setProgress("整篇翻译中… " + pct + "%（" + (i + 1) + "/" + units.length + " 段）");

        let key = this.cacheKey(pdf, unit.text);
        let cachedText = cache.get(key);
        if (typeof cachedText === "string" && cachedText) {
          translatedByPara[unit.paraIndex].push(cachedText);
          cached++;
          completedUnits++;
          continue;
        }

        attempted++;
        try {
          let result = await this.translateChunk(unit.text);
          translatedByPara[unit.paraIndex].push(result.text);
          channelsUsed.add(result.channel);
          if (result.channel !== "原文保留") {
            cache.set(key, result.text);
            this._cacheDirty = true;
          }
          liveSucceeded++;
          completedUnits++;
        }
        catch (e) {
          if (this._cancelRequested) {
            cancelled = true;
            break;
          }
          failed++;
          translatedByPara[unit.paraIndex].push(
            "【本段翻译失败：" + String((e && e.message) || e) + "】");
          // Nothing works at all: stop early instead of hammering dead channels.
          if (!liveSucceeded && attempted >= 3) throw e;
        }

        if ((i + 1) % 20 === 0) await this.saveCache();
        await this.sleep(this.REQUEST_PACING_MS);
      }

      let html = this.buildNoteHTML({
        title,
        pdfKey: pdf.key || String(pdf.id),
        paragraphs,
        translatedByPara,
        channelsUsed,
        cached,
        failed,
        cancelled,
      });
      let saved = await this.saveNote(parent, pdf, html, title);
      await this.saveCache();

      if (cancelled) {
        this.finishProgress("已取消，已保存部分译文",
          "已完成 " + completedUnits + "/" + units.length + " 段并写入"
          + (saved.created ? "新" : "原有") + "子笔记；重新运行会从断点继续。", 12000);
      }
      else {
        this.finishProgress("整篇翻译完成 ✅",
          (saved.created ? "双语对照已存为" : "已更新原有") + "子笔记（" + paragraphs.length + " 段"
          + (cached ? "，缓存复用 " + cached + " 段" : "")
          + (failed ? "，" + failed + " 段失败" : "") + "）。", 9000);
      }
    }
    finally {
      this._running = false;
      this._cancelRequested = false;
      this._detectedLang = null;
      this.closeProgressWindow();
    }
  },
};