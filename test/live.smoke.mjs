// 联网冒烟测试：用 fetch 顶替 Zotero.HTTP，真实打一遍免费翻译通道。
// 需要外网，默认不随 node --test 运行： node test/live.smoke.mjs
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginPath = path.join(here, "..", "src", "fulltext-translate.js");

const sandbox = {
  Zotero: {
    debug() {},
    HTTP: {
      async request(method, url, opts) {
        const init = { method, headers: (opts && opts.headers) || {} };
        if (opts && opts.body !== undefined) init.body = opts.body;
        const res = await fetch(url, init);
        const text = await res.text();
        if (!res.ok) {
          const err = new Error(`${method} ${url} -> HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return { responseText: text, status: res.status };
      },
    },
  },
  console,
};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(pluginPath, "utf8"), sandbox, { filename: "fulltext-translate.js" });
const FTT = sandbox.FullTextTranslateFree;
FTT.version = "0.1.2";
FTT._channelFailures = new Map();

const sample = "Machine translation of scholarly articles remains difficult because of specialized terminology and long sentences.";
let failures = 0;

// 单通道探测只是信息：Google 在某些网络下会被限流/阻断，
// 真正必须成立的是下面整条链路能拿到译文。
async function probe(name, fn) {
  const started = Date.now();
  try {
    const out = await fn();
    console.log(`  OK   ${name}  (${Date.now() - started}ms): ${String(out).slice(0, 60)}`);
  }
  catch (e) {
    console.log(`  --   ${name} 不可用 (${Date.now() - started}ms): ${e && e.message}`);
  }
}

console.log("--- 单通道探测（仅供参考）---");
await probe("translateGoogle (gtx POST dj=1)", () => FTT.translateGoogle(sample));
await probe("translateGoogleDict (clients5)", () => FTT.translateGoogleDict(sample));
await probe("translateMyMemory", () => FTT.translateMyMemory(sample));

console.log("--- 完整链路（分块 → 翻译 → 组装笔记） ---");
const text = [
  "Deep learning has changed natural language processing dramatically over the past decade.",
  "However, domain specific terminology still confuses general purpose translation systems.",
  "We therefore evaluate a terminology aware post editing pipeline on three corpora.",
].join("\n\n");

const paragraphs = FTT.splitParagraphs(text);
const units = [];
paragraphs.forEach((p, i) => { for (const piece of FTT.splitForRequest(p)) units.push({ paraIndex: i, text: piece }); });

const t0 = Date.now();
const translatedByPara = paragraphs.map(() => []);
const channelsUsed = new Set();
let failed = 0;
for (const unit of units) {
  try {
    const r = await FTT.translateChunk(unit.text);
    translatedByPara[unit.paraIndex].push(r.text);
    channelsUsed.add(r.channel);
  }
  catch (e) {
    failed++;
    translatedByPara[unit.paraIndex].push("【失败】");
    console.log(`   chunk failed: ${e.message}`);
  }
  await new Promise(r => setTimeout(r, 300));
}

console.log(`paragraphs=${paragraphs.length} units=${units.length} channels=${[...channelsUsed].join(",")} failed=${failed} elapsed=${Date.now() - t0}ms`);
translatedByPara.forEach((tr, i) => console.log(`  [${i}] ${tr.join(" ")}`));

const html = FTT.buildNoteHTML({
  title: "Smoke Test Paper",
  pdfKey: "SMOKE0001",
  paragraphs,
  translatedByPara,
  channelsUsed,
  cached: 0,
  failed,
  cancelled: false,
});
const okStructure = /data-fulltext-translate="0\.1\.2"/.test(html) && /data-fulltext-translate-src="SMOKE0001"/.test(html);
console.log(`note html: ${html.length} chars, structure ${okStructure ? "OK" : "BAD"}`);

const translatedCount = translatedByPara.filter(tr => tr.join("").trim()).length;
if (translatedCount < paragraphs.length) { console.log("FAIL: 有段落没拿到译文"); failures++; }
if (!okStructure) failures++;

console.log(failures === 0 ? "\nSMOKE PASS" : `\nSMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);