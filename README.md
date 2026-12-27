# 整篇翻译（免费）

右键条目或 PDF 附件即可提取 PDF 全文，调用免费翻译接口生成**双语对照子笔记**。支持 Zotero 8–11，**无需 API Key**。

> 只做文本翻译：**不保留原 PDF 的排版、公式和图表**，机器翻译结果仅供理解与速读参考。

---

## 安装

1. 下载 `fulltext-translate-0.1.2.xpi`；
2. Zotero → 工具 → 插件 → 右上角齿轮 → **Install Plugin From File…**；
3. 选择 xpi 即可，无需重启（首次安装后建议重启一次，确保右键菜单出现）。

升级：直接安装新版本覆盖，插件 ID 未变（`fulltext-translate-free@example.com`），设置和笔记不受影响。

## 使用

1. 在文献列表里右键**一条**带 PDF 的文献，或右键 PDF 附件本身；
2. 选择「整篇翻译（免费）」；
3. 进度窗口显示百分比，翻完后在条目下生成子笔记；展开条目即可查看。

翻译中想停下：**右键 →「取消整篇翻译」**。已翻好的部分会立即写入笔记，不会白翻。

## 0.1.2 修了什么

| # | 问题 | 处理 |
|---|------|------|
| 1 | 每更新一次进度就新建一个进度窗口，长文会叠出上百个窗口 | 整轮只用一个窗口，只改标题文字，结束才自动关闭 |
| 2 | 第三个通道 LibreTranslate 公共实例已强制要求 API Key，每次只白等一次超时 | 删除该通道，换成实测可用的 Google `dict-chrome-ex` 通道 |
| 3 | Google 用 GET 传 1500 字符，URL 超长且极易被限流（实测直接 429） | 改为 POST + `dj=1` JSON 返回，解析更稳 |
| 4 | MyMemory 硬编码 `en|zh-CN`，非英文文献会翻错 | 用通道回报的检测语言，本机再按假名/谚文/西里尔字母兜底 |
| 5 | 长文要跑十几分钟，期间无法中止，Zotero 一关全部丢失 | 新增「取消整篇翻译」菜单 + 译文磁盘缓存，重跑从断点续翻 |
| 6 | 反复运行会堆出重复笔记 | 笔记内写入来源标记，重跑**更新原笔记**而不是新建 |
| 7 | `update_url` / `homepage_url` 还是 `example.com` 占位符 | 更新地址改为本仓库；`update_url` 先移除（没有可用的 updates.json） |

额外改动：

- **通道熔断**：同一通道连续失败 2 次，本次运行内不再尝试，避免被墙的通道在每一段上白等超时；
- 超时/网络错误不再重试（只有 429/5xx 重试），降级更快；
- 通道全部失败时，前 3 段就报错退出，不再把整篇跑成一张“失败清单”；
- 分块打包、进度、失败段标注都会写进笔记，取消/失败后可以直接重跑补齐。

**重跑不会产生重复笔记**（三层兜底，任一层命中即更新原笔记）：

1. 缓存里记着这条文献对应哪篇笔记（noteID），跨会话有效；
2. 普通条目：扫描已有子笔记，认「来源标记属性」或「标题前缀 + 类名」；
3. 独立 PDF 附件：按标题前缀在库里搜索顶层笔记，再校验它确实挂在这个附件下。

认不出的笔记一律不碰，绝不误改别人的笔记。

## 翻译通道

按顺序尝试，前一个失败才降级到下一个：

1. **Google**（`translate.googleapis.com`，POST）— 质量最好，但国内网络经常不可达或 429；
2. **Google**（`clients5.google.com`，`dict-chrome-ex`）— 另一个主机与配额桶，常能兜住；
3. **MyMemory**（`api.mymemory.translated.net`）— 匿名约 500 字符/请求，**有每日配额**，仅作最后兜底。

三个都不需要 API Key，也都可能限流。全部失败时笔记里会标出失败段落，稍后重跑会从断点继续。

## 隐私提醒

插件会把**论文全文**发送到上述第三方免费翻译服务（Google / MyMemory）。涉及未发表数据、保密材料或敏感内容时，请自行评估是否使用。

## 目录结构

```
.
├── src/                         ← 源码（打包进 xpi 的就是这个目录）
│   ├── manifest.json
│   ├── bootstrap.js             ← Zotero 8–11 启动/关闭生命周期
│   ├── fulltext-translate.js    ← 主逻辑
│   ├── locale/{zh-CN,en-US}/fulltext-translate.ftl
│   └── content/icon.png
├── test/
│   ├── unit.test.mjs            ← 纯逻辑单元测试（无需外网）
│   └── live.smoke.mjs           ← 联网冒烟测试（真实请求翻译接口）
├── build.ps1                    ← 打包脚本
└── README.md
```

0.1.1 及更早版本只提交了打包好的 xpi，没有源码；0.1.2 起把 `.xpi` 解包后的内容作为可编辑源码放在 `src/`，打包只是一次 zip。

## 构建

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1                  # 输出到 dist/
powershell -ExecutionPolicy Bypass -File .\build.ps1 -OutDir D:\tmp   # 输出到别处
```

脚本会重新打开产物校验根目录存在 `manifest.json`，并用正斜杠写入 zip 内路径（`Compress-Archive` / `CreateFromDirectory` 在部分 .NET 版本下会写成反斜杠，导致 Zotero 装不上）。

## 测试

```powershell
node --test test/          # 21 项单元测试，离线
node test/live.smoke.mjs   # 联网冒烟：探测通道 + 跑完整链路 + 校验笔记 HTML
```

## 已知限制

- 扫描版 PDF 没有文本层，需要先 OCR 再用本插件；
- 只输出纯文本双语对照，公式、表格、图片、参考文献编号一律不保留；
- 译文缓存写在 Zotero 数据目录的 `fulltext-translate-cache.json`（上限 4000 条，超出丢最旧的），换机器不会带走；
- 目前只翻成简体中文，目标语言写死在代码里。

## 许可

未添加 LICENSE 文件；如需公开分发，建议先补一个（MIT / GPL-3.0 之类）。