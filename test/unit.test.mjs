// 纯逻辑单元测试：不启动 Zotero，直接在 vm 里加载插件脚本。
// 运行： node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginPath = path.join(here, "..", "src", "fulltext-translate.js");

function loadPlugin() {
  const code = fs.readFileSync(pluginPath, "utf8");
  const sandbox = {
    Zotero: {
      debug() {},
      Items: { get: () => null, getAsync: async () => null },
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "fulltext-translate.js" });
  return { FTT: sandbox.FullTextTranslateFree, sandbox };
}

const { FTT, sandbox } = loadPlugin();

test("splitParagraphs 合并断行与连字符，按空行分段", () => {
  const text = "Machine trans-\nlation is hard.\nIt really is.\n\nSecond para here.";
  const paras = FTT.splitParagraphs(text);
  assert.equal(paras.length, 2);
  assert.equal(paras[0], "Machine translation is hard. It really is.");
  assert.equal(paras[1], "Second para here.");
});

test("splitParagraphs 对单块超长文本按句子切分", () => {
  const sentence = "This is a fairly long sentence about machine translation quality. ";
  const paras = FTT.splitParagraphs(sentence.repeat(80));
  assert.ok(paras.length > 1);
  for (const p of paras) assert.ok(p.length <= 1300, `chunk too long: ${p.length}`);
});

test("chunkBySentence 不超长且不丢句", () => {
  const text = "One sentence. Two sentence. Three sentence. Four sentence.";
  const chunks = FTT.chunkBySentence(text, 30);
  assert.ok(chunks.every(c => c.length <= 30));
  assert.equal(chunks.join(" ").replace(/\s+/g, " ").trim(), text);
});

test("splitForRequest 短段落原样返回", () => {
  assert.equal(JSON.stringify(FTT.splitForRequest("short paragraph")), JSON.stringify(["short paragraph"]));
});

test("escapeHTML 转义三个字符", () => {
  assert.equal(FTT.escapeHTML('<a href="x">&</a>'), '&lt;a href="x"&gt;&amp;&lt;/a&gt;');
  assert.equal(FTT.escapeHTML(null), "");
});

test("guessLang 识别常见文种", () => {
  assert.equal(FTT.guessLang("これはテストです"), "ja");
  assert.equal(FTT.guessLang("이것은 테스트입니다"), "ko");
  assert.equal(FTT.guessLang("Это тест"), "ru");
  assert.equal(FTT.guessLang("这是测试"), "zh-CN");
  assert.equal(FTT.guessLang("This is a test"), "en");
});

test("shortLang 归一化语言代码", () => {
  assert.equal(FTT.shortLang("zh-TW"), "zh-CN");
  assert.equal(FTT.shortLang("en-GB"), "en");
  assert.equal(FTT.shortLang(null), null);
});

test("hash 稳定且不同文本不同值", () => {
  assert.equal(FTT.hash("abc"), FTT.hash("abc"));
  assert.notEqual(FTT.hash("abc"), FTT.hash("abd"));
  assert.match(FTT.hash("abc"), /^[0-9a-z]+$/);
});

test("parseGoogleGtx 合并句子并记录检测语言", () => {
  const data = { sentences: [{ trans: "你好" }, { trans: "世界" }], src: "en" };
  assert.equal(FTT.parseGoogleGtx(data), "你好世界");
  assert.equal(FTT._detectedLang, "en");
});

test("parseGoogleGtx 对异常结构报错", () => {
  assert.throws(() => FTT.parseGoogleGtx({}), /返回异常/);
});

test('parseGoogleDict 处理 [["译文","语言"]] 结构', () => {
  FTT._detectedLang = null;
  assert.equal(FTT.parseGoogleDict([["你好世界", "en"]]), "你好世界");
  assert.equal(FTT._detectedLang, "en");
  assert.equal(FTT.parseGoogleDict([["甲", "en"], ["乙", "en"]]), "甲乙");
  assert.throws(() => FTT.parseGoogleDict(null), /返回异常/);
});

test("isRetryableError 只重试限流与 5xx，超时不重试", () => {
  assert.equal(FTT.isRetryableError({ status: 429 }), true);
  assert.equal(FTT.isRetryableError({ status: 502 }), true);
  assert.equal(FTT.isRetryableError({ status: 400 }), false);
  assert.equal(FTT.isRetryableError(new Error("解析失败")), false);
  // 超时不重试：否则被墙的通道会在每一段上白等整份重试预算。
  assert.equal(FTT.isRetryableError(new Error("NS_ERROR_NET_TIMEOUT")), false);
});

test("translateChunk 熔断：通道连续失败两次后本次运行内跳过", async () => {
  const probe = Object.create(FTT);
  probe._channelFailures = new Map();
  probe._cancelRequested = false;
  probe.withRetry = (label, fn) => fn();

  const calls = { google: 0, dict: 0, mymemory: 0 };
  probe.translateGoogle = async () => {
    calls.google++;
    const e = new Error("HTTP 429");
    e.status = 429;
    throw e;
  };
  probe.translateGoogleDict = async () => {
    calls.dict++;
    throw new Error("connect timeout");
  };
  probe.translateMyMemory = async () => {
    calls.mymemory++;
    return "译文";
  };

  const text = "This is an English sentence for the circuit breaker test.";
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await probe.translateChunk(text));

  assert.ok(runs.every(r => r.text === "译文" && r.channel === "MyMemory"));
  // Google 两个通道各只被打两次，之后被熔断；MyMemory 每次都成功。
  assert.equal(calls.google, 2);
  assert.equal(calls.dict, 2);
  assert.equal(calls.mymemory, 4);
});

test("translateChunk 短文本与中文文本原样保留", async () => {
  const probe = Object.create(FTT);
  probe._channelFailures = new Map();
  probe._cancelRequested = false;
  probe.translateGoogle = async () => { throw new Error("不该被调用"); };

  const short = await probe.translateChunk("Fig. 3");
  assert.deepEqual([short.text, short.channel], ["Fig. 3", "原文保留"]);

  const chinese = await probe.translateChunk("这是一段已经很长的中文文本，用来测试跳过逻辑是否正确触发。");
  assert.equal(chinese.channel, "原文保留");
});

test("buildNoteHTML 写入标记、原文与译文，并转义 HTML", () => {
  FTT.version = "0.1.2";
  const html = FTT.buildNoteHTML({
    title: "A <Paper>",
    pdfKey: "ABCD1234",
    paragraphs: ["Orig <b>text</b>", "Second"],
    translatedByPara: [["译文一"], []],
    channelsUsed: new Set(["Google"]),
    cached: 0,
    failed: 0,
    cancelled: false,
  });
  assert.match(html, /data-fulltext-translate="0\.?[^"]*"/);
  assert.match(html, /data-fulltext-translate-src="ABCD1234"/);
  assert.match(html, /A &lt;Paper&gt;/);
  assert.match(html, /Orig &lt;b&gt;text&lt;\/b&gt;/);
  assert.match(html, /<strong>译：<\/strong>译文一/);
  assert.match(html, /（未翻译）/);
  assert.ok(!/<\/b>/.test(html));
});

test("buildNoteHTML 标注失败段与取消状态", () => {
  const html = FTT.buildNoteHTML({
    title: "T",
    pdfKey: "K",
    paragraphs: ["p1"],
    translatedByPara: [["【本段翻译失败：429】"]],
    channelsUsed: new Set(),
    cached: 3,
    failed: 1,
    cancelled: true,
  });
  assert.match(html, /1 段翻译失败/);
  assert.match(html, /中途取消/);
  assert.match(html, /复用缓存 3 段/);
});
// ---------------------------------------------------------------------------
// 去重（0.1.2 的修复 6）：必须能在缓存、子笔记、库内搜索三种情况下找回同一篇笔记
// ---------------------------------------------------------------------------

function fakeParent(overrides = {}) {
  return Object.assign(
    { id: 10, libraryID: 1, isRegularItem: () => true, getNotes: () => [] },
    overrides
  );
}

test("findExistingNote 先用缓存里记住的 noteID", async () => {
  const parent = fakeParent();
  const note = { id: 55, parentID: 10, isNote: () => true, getNote: () => "<p>x</p>" };
  sandbox.Zotero.Items = {
    getAsync: async (id) => (id === 55 ? note : null),
    get: () => null,
  };
  FTT._noteMap = new Map([["KEY1", 55]]);
  assert.equal(await FTT.findExistingNote(parent, { key: "KEY1" }, "标题"), note);
});

test("findExistingNote 在缓存失效时回退到子笔记扫描", async () => {
  const parent = fakeParent({ getNotes: () => [77] });
  const note = {
    id: 77,
    parentID: 10,
    isNote: () => true,
    getNote: () => '<div class="fulltext-translate-note" data-fulltext-translate-src="KEY2">'
      + "<h1>整篇翻译（免费）：标题</h1></div>",
  };
  sandbox.Zotero.Items = { get: () => note, getAsync: async () => null };
  FTT._noteMap = new Map([["KEY1", 999]]);  // 记的 noteID 已经不存在
  assert.equal(await FTT.findExistingNote(parent, { key: "KEY2" }, "标题"), note);
});

test("findExistingNote 不认别人的笔记", async () => {
  const parent = fakeParent({ getNotes: () => [88] });
  const otherNote = {
    id: 88,
    parentID: 10,
    isNote: () => true,
    getNote: () => "<p>我自己写的笔记</p>",
  };
  sandbox.Zotero.Items = { get: () => otherNote, getAsync: async () => null };
  FTT._noteMap = new Map();
  assert.equal(await FTT.findExistingNote(parent, { key: "KEY3" }, "标题"), null);
});

test("findExistingNote 拒绝挂在别的条目下的笔记", async () => {
  const parent = fakeParent({ getNotes: () => [99] });
  const foreignNote = {
    id: 99,
    parentID: 12345,
    isNote: () => true,
    getNote: () => '<div class="fulltext-translate-note">'
      + "<h1>整篇翻译（免费）：标题</h1></div>",
  };
  sandbox.Zotero.Items = { get: () => foreignNote, getAsync: async () => null };
  FTT._noteMap = new Map();
  assert.equal(await FTT.findExistingNote(parent, { key: "KEY4" }, "标题"), null);
});

test("isOwnNote 兼容属性被编辑器清掉的情况", () => {
  const withAttr = {
    getNote: () => '<div data-fulltext-translate-src="KEY5"><h1>别的标题</h1></div>',
  };
  assert.equal(FTT.isOwnNote(withAttr, "KEY5", "整篇翻译（免费）：标题"), true);

  const classOnly = {
    getNote: () => '<div class="fulltext-translate-note"><h1>整篇翻译（免费）：标题</h1></div>',
  };
  assert.equal(FTT.isOwnNote(classOnly, "KEY5", "整篇翻译（免费）：标题"), true);

  const unrelated = { getNote: () => "<p>普通笔记</p>" };
  assert.equal(FTT.isOwnNote(unrelated, "KEY5", "整篇翻译（免费）：标题"), false);
  assert.equal(FTT.isOwnNote(null, "KEY5", "整篇翻译（免费）：标题"), false);
});