# MontClip 对外文案（README / docs 首页 / docs/start 下载页）中英 v2

作者：JJ　日期：2026-11-02　交给：Deja（实施侧照原样落到 PR #31，JJ 再按增量核）
依据：Deja 11-02 给定的「已验证能力」清单；主人原话「我们不应该是 MontClip 吗？」；关键安全句 §6、§8。

版本：v2 = v1 全文（sha256 3ec69dbf9c2ca9b670530f97d3ad09fb6bba0030c9fc7b654f8d158ac8d57d26，JJ 2026-11-02）+ README 的封面图与两张示意图（JJ 2026-11-07 定稿，PR #201 issuecomment-6699400448）；2026-11-07 按 Deja 裁定 issuecomment-6704689435 把两张示意图挪到「Technical reference / 技术参考」一节，节标题与小标题见 JJ issuecomment-6704704979，发布后封面说明行见 JJ issuecomment-6704713780。v1 文件保留不改。

2026-12-01（#370）：README 中英的隐私句「联网只发生在你自己打开的功能里，发之前先给你看。」换成「联网 / Going online」一节，字是 JJ 在 #370 issuecomment-6937767360 第一节的定稿；其中讲 MCP 的那一段末尾加了从网址导入的一句（#375 / #376 合并后的事实，Deja 暂行，JJ 回来可改）；「计划中」里 AI 助手那条去掉了括号（Deja 暂行）。docs 首页的表格没有动。同日第二次修改（Deja 暂行，JJ 回来可改）：docs/start 下载页「录像说明 / Recordings」一行的旧句换成指向 README「联网 / Going online」一节的一句，页面里「README」带链接；README 联网一节里模型下载那一条写明标点模型只从 github.com 下（desktop/asr-manifest.json 里它只有这一个来源）。
2026-12-03（#370，QQ 在 #382 的审查 6166395656）：README 中英联网一节里审片那一条写明实际发出的音画范围：选的这一段再加前面几秒前导（默认 3 秒，最早到时间线开头），开着「只发这 N 秒」时画面和声音仍带前导；字是 Deja 在 #370 issuecomment-7373236342 给的暂行字，JJ 回来可改。依据 server/review-service.js 的 DEFAULT_LEAD_S 和 from = Math.max(0, s - l)。
2026-12-03（#370，Video 复测 7375783123）：中文 README 联网一节 AI 助手那一条补上四家服务的网址（openrouter.ai、api.meta.ai、api.deepseek.com、api.openai.com），和英文那一条一致；字是 Deja 在 #370 issuecomment-7376866394 给的暂行字，JJ 回来可改。依据 desktop/agent-service.js 的 PUBLIC_PROVIDERS。

## 落地规则（实施必读，不进页面）

1. 页面里只能出现本文的句子；不得把上游 FableCut 的宣传句、功能清单、评价引语、赞助商、徽章、演示视频搬回来。
2. 禁止出现：免费 / free、无需安装 / nothing to install、零依赖 / zero dependencies、在浏览器里运行 / runs in your browser、逐词 / 选词删除 / word-level、任何准确率数字、任何没验证过的功能名。
3. `{repo}` = https://github.com/good-night-oppie/MontClip ；`{upstream}` = https://github.com/ronak-create/FableCut ；`{upstream-docs}` = 上游文档地址（实施侧给出实际可访问的链接；没有就链 `{upstream}`）。
4. 「计划中」小节必须单独成节，不能和已验证能力混在一个列表里。
5. 下载页：在有正式安装包之前，「下载」按钮不出现；只写「安装包准备中」。有了以后，按钮文字和版本号由 Deja 给，我再审。
6. 结构化数据（JSON-LD）里的 name / url / downloadUrl / codeRepository 指向 MontClip 自己（`{repo}`），不指向 fablecut.space 或上游仓库；`isAccessibleForFree` 字段删除。
7. 「已验证能力」以合入 main 的版本为准。如果发布时可选 AI 助手（PR #26）还没合入，把该条移到「计划中」。

---

## 1. README.md（开头 + 正文）

### 中文版（docs/i18n/README.zh-CN.md）

````markdown
# MontClip

**MontClip：给剪自己直播的主播用的剪辑软件。** 导入直播录像，按字幕一句一句挑出想留的部分，导出 MP4 和字幕。按句选段和字幕导出还在验证；现在能用的是导入和导出 MP4。

目前还没有安装包，需要从源码运行。[怎么开始](#怎么开始) · [现在能做的](#现在能做的) · [计划中](#计划中) · [English](../../README.md)

基于 [ronak-create/FableCut](https://github.com/ronak-create/FableCut)（MIT 许可）。

<p align="center">
  <img src="../../docs/assets/demo/readme-demo-cover.png" width="720" alt="MontClip 演示片的一帧：左边是合成直播间的原画，右边是 MontClip 裁切、放大并遮住一块区域后的导出画面。画面是合成的，不是真实录像。">
  <br><sub>演示片（22 秒，合成素材，不是真实录像）。<a href="https://github.com/good-night-oppie/MontClip/releases/tag/readme-demo-2026-11-07">观看演示片</a></sub>
</p>

## 现在能做的

- **导入本地录像**：把电脑里的视频文件导进项目。
- **导出 MP4**：导出成片 MP4。

录像默认在你的电脑上处理。

## 联网

MontClip 不会自己往外发东西。会联网的只有下面几处：

- **审片「检查这 N 秒」（只有桌面版有）**：默认关，没存密钥也不会发。点一下这个按钮就直接发，不会再问你一次。发的是：你选的这一段加上前面几秒前导（默认 3 秒，最早到时间线开头；比如选 10–15 秒，实际发 7–15 秒）的画面（视频里不带声音）和单独一段声音，以及和这段送检范围有重叠的字幕文字、剪辑时间点、你存的好坏例子；开着「只发这 N 秒」时，后面三样不发，但画面和声音仍带这几秒前导。画面里看得到的观众昵称和弹幕，原样在内。一次最多 16 MB。发到 openrouter.ai，由它交给 Google AI Studio；请求里要求对方不拿这段内容训练，但对方到底做不做，我们没法核实。不想用：在设置里关掉这个开关，或者把密钥删掉。「先看要发的内容」那一页还在，但不是必经的一步。
- **AI 助手（只有桌面版有）**：开关默认开，但你没为你选的服务（openrouter.ai、api.meta.ai、api.deepseek.com、api.openai.com）存密钥就不会发。每次发送前都有核对框，列出这次要发的全部内容：你写的、你引用的、一份只有数字的事实。不发录像、音频、截图、项目文件。不想用：关掉「使用 AI 助手」，或者在「助手 › AI 服务」里点「删除这个连接」。
- **听写模型下载**：约 232 MB，从 hf-mirror.com，不行再 github.com；标点模型另 76 MB，只从 github.com 下。只有你点「下载」才会连，而且先弹框写清楚大小和网站。
- **用浏览器打开的那种用法**（`node server/server.js` 然后用浏览器打开）：会用到 Google 字体、AI 去背景要下载的文件（cdn.jsdelivr.net）、还有你自己填网址的「+ URL」导入。每一处都先问你；桌面版没有这三种，而且会拒绝「+ URL」导入。

如果你用它的 MCP 工具来驱动（开发用的方式），审片走的是同一个开关，不会等你点一下。这样连上的智能体也能从网址导入素材：用浏览器打开的那种用法里，它直接下载，不会先问你；在 Cindy 里（通过 MontClip 插件），它会先问你，要你自己点「下载」才会下；桌面版会拒绝。

其它都在你这台电脑上做：导入、听写（模型下好以后）、找高光、导出。没有自动更新、没有崩溃上报、没有统计。

## 怎么开始

目前还没有安装包，需要用开发者方式从源码运行。

需要先装好：

- [Git](https://git-scm.com/downloads)（用来下载 MontClip）
- [Node.js](https://nodejs.org/) 18 或更新
- Chromium 内核的浏览器（Chrome 或 Edge）
- 建议装 [FFmpeg](https://ffmpeg.org/download.html) 6.0 或更新，用来快速导出；没装或太旧的话，MontClip 会提示你

这些步骤目前有人在 Windows 11 上照着走过一遍；在 Linux 上只试过启动。

然后在终端里运行：

```bash
git clone https://github.com/good-night-oppie/MontClip.git
cd MontClip
node server/server.js
```

用浏览器打开 <http://localhost:7777>。用的时候别关掉那个终端窗口。一开始是一个空项目。要导入视频，把它拖进窗口，或者点 **+ 导入**；看不到这个按钮的话，先点开 **素材** 面板。如果终端报 `EADDRINUSE`，说明 7777 端口已经被占用，常见原因是之前开的 MontClip 还在运行。先把它关掉，不然打开的会是旧的那个。项目和导出的文件默认存在 MontClip 文件夹里（就是你下载下来的那个文件夹）；想存到别处，见 [DEVELOPMENT.md](../../DEVELOPMENT.md)。

## 计划中

下面这些还在做，或者还没验证完，现在不能用：

- 按句选段：还在验证，验证完才算数。
- 导出配套的 SRT 字幕文件：还在验证。
- 可选的 AI 助手：还在验证。
- 更多中文界面（部分面板和弹窗还是英文）
- 安装包（目前需要开发者方式运行）
- 中文按单个字词剪辑（现在中文听写只有整句的时间）
- macOS 和 Linux 版本（还没有完整验证；Linux 上目前只试过启动）

## 关于上游

MontClip 基于 FableCut 修改而来，并沿用它的 MIT 许可。FableCut 本身还有很多功能，MontClip 没有逐一验证，所以这里不列出。想了解可以看 [上游 FableCut 文档](https://github.com/ronak-create/FableCut)。

## 许可

MIT。详见 [LICENSE](../../LICENSE) 和[第三方许可说明](../../LICENSES.md)。

## 给开发者

从源码运行的详细说明：[DEVELOPMENT.md](../../DEVELOPMENT.md)。架构示意图、导出和智能体/API 说明：[技术参考](../technical-reference.md)（英文）。
````

### English version (README.md)

````markdown
# MontClip

**MontClip: a video editor for streamers who cut their own streams.** Bring in your recordings, pick the parts to keep sentence by sentence from the subtitles, and export an MP4 with subtitles. Keeping by sentence and subtitle export are still being verified; what works today is importing and exporting MP4.

There is no installer yet: for now you run it from source. [Get started](#get-started) · [What it can do today](#what-it-can-do-today) · [Planned](#planned) · [简体中文](docs/i18n/README.zh-CN.md)

Based on [ronak-create/FableCut](https://github.com/ronak-create/FableCut) (MIT).

<p align="center">
  <img src="docs/assets/demo/readme-demo-cover.png" width="720" alt="One frame from the MontClip demo: on the left, the original picture of a synthetic live room; on the right, the MontClip export after cropping, zooming in and hiding one area. The footage is synthetic, not a real recording.">
  <br><sub>Demo (22 seconds, synthetic footage, not a real recording). <a href="https://github.com/good-night-oppie/MontClip/releases/tag/readme-demo-2026-11-07">Watch the demo video</a></sub>
</p>

## What it can do today

- **Import local recordings**: add video files from your computer to a project.
- **Export MP4**: export the finished clip as MP4.

Your recordings are processed on your computer by default.

## Going online

MontClip does not send anything out unless you use one of these:

- **Review check (“Check these N seconds”) - desktop app only.** Off by default, and nothing is sent without a saved key. One click sends it: there is no second question and no box first. What goes: the stretch you selected plus a few lead-in seconds before it (3 seconds by default, stopping at the start of the timeline - for example, selecting 10-15 s sends 7-15 s) as picture (the video carries no sound) and a separate WAV for sound, along with the subtitle text overlapping that sent range, the cut points, and the good/bad examples you saved; with “Send only these N seconds” on, the last three are left out, but the picture and sound still include the lead-in seconds. Whatever is visible in the picture - viewer names, chat - goes along as it is. At most 16 MB per check. Where: openrouter.ai, which hands it to Google AI Studio. The request asks that this content not be used for training; we cannot verify that it is not. To stop: turn the setting off, or remove the key. The “see what would be sent” page exists, but it is not a step you must go through.
- **AI assistant - desktop app only.** The switch is on by default, but nothing is sent until you save a key for the service you pick (openrouter.ai, api.meta.ai, api.deepseek.com, api.openai.com). Every send shows a box listing all of it: what you typed, the parts you quoted, and a facts list that holds only numbers. No recordings, audio, screenshots or project files. To stop: turn off “use the AI assistant”, or remove the connection.
- **Transcription model download.** About 232 MB, from hf-mirror.com, then github.com; the punctuation model, 76 MB more, comes from github.com only. Only when you click Download, and the box shows the size and the site first.
- **Browser way only** (running `node server/server.js` and opening it in a browser): Google Fonts, the files AI background removal needs from cdn.jsdelivr.net, and “+ URL” import from an address you type. Each asks first. The desktop app does none of these three, and it refuses “+ URL” import.

If you drive MontClip through its MCP tools (a development feature), the review check uses the same setting and does not wait for a click. An agent connected this way can also import media from a web address: in the browser way it downloads without asking you; inside Cindy (through the MontClip plugin) it asks you first and downloads only after your own click on “下载” (Download); the desktop app refuses it.

Everything else stays on your computer: importing, transcription once the model is downloaded, finding highlights, and export. There is no auto-update, no crash reporting and no telemetry.

## Get started

There is no installer yet. For now MontClip runs from source, the developer way.

You need:

- [Git](https://git-scm.com/downloads) (to download MontClip)
- [Node.js](https://nodejs.org/) 18 or newer
- A Chromium-based browser (Chrome or Edge)
- Recommended: [FFmpeg](https://ffmpeg.org/download.html) 6.0 or newer, for fast export. If it is missing or too old, MontClip tells you.

So far these steps have been walked through on Windows 11; on Linux, only starting MontClip has been tried.

Then, in a terminal:

```bash
git clone https://github.com/good-night-oppie/MontClip.git
cd MontClip
node server/server.js
```

Open <http://localhost:7777> in your browser. Keep the terminal window open while you edit. You start with an empty project. To bring in a video, drag it into the window, or click **+ 导入** (the Import button; most of the interface is in Chinese for now). If you don't see that button, open the **素材** (Media) panel first. If the terminal says `EADDRINUSE`, port 7777 is already in use, often by a MontClip you started earlier. Close that one first; otherwise the page you open is the old one. Your projects and exports are saved inside the MontClip folder (the folder you downloaded); to keep them somewhere else, see [DEVELOPMENT.md](DEVELOPMENT.md).

## Planned

These are still in progress or not yet verified, and are not available now:

- Keep by sentence: still being verified; it counts only once verified.
- Export a matching SRT subtitle file: still being verified.
- Optional AI assistant: still being verified.
- More of the interface in Chinese (some panels and dialogs are still in English)
- An installer (for now MontClip runs the developer way)
- Cutting Chinese by individual words (Chinese transcription currently has sentence-level timing only)
- macOS and Linux versions (not fully verified yet; on Linux, only starting MontClip has been tried)

## About the upstream project

MontClip is a modified version of FableCut and keeps its MIT license. FableCut has many more features that MontClip has not verified one by one, so they are not listed here. See the [upstream FableCut documentation](https://github.com/ronak-create/FableCut).

## License

MIT. See [LICENSE](LICENSE) and the [third-party notices](LICENSES.md).

## For developers

Running from source in detail: [DEVELOPMENT.md](DEVELOPMENT.md). Architecture diagrams, export and agent/API notes: [technical reference](docs/technical-reference.md).
````

---

## 2. docs/index.html 首页

页面结构：标题 → 一句话 → 「基于 FableCut」 → 现在能做的（4 张卡）→ 计划中（单独一节）→ 关于上游 → 页脚。不放评价、赞助、演示视频、徽章。

### 中文

| 位置 | 文字 |
|---|---|
| `<title>` | MontClip · 给主播的直播切片剪辑软件 |
| meta description | 装在自己电脑上的剪辑软件：导入直播录像，按字幕逐句挑出想留的部分，导出 MP4 和 SRT 字幕。录像默认在本机处理。 |
| 主标题 | MontClip |
| 副标题 | 把直播录像剪成切片，按句挑，挑完就导出。 |
| 基于 | 基于 FableCut（MIT 许可）修改而来。 |
| 主按钮 | 查看源码 → `{repo}` |
| 次按钮 | 怎么开始 → `start/` |
| 小节标题 | 现在能做的 |
| 卡 1 标题 / 正文 | 导入本地录像 / 把电脑里的视频文件导进项目。录像只在你的电脑上处理。 |
| 卡 2 标题 / 正文 | 按句选段 / 勾选想留的字幕句子，软件按顺序接好。先试听再应用，一步撤销，原文件不动。 |
| 卡 3 标题 / 正文 | 导出 MP4 和字幕 / 导出成片 MP4，同时导出对应的 SRT 字幕文件。 |
| 卡 4 标题 / 正文 | 可选的 AI 助手 / 连接你自己的 AI 服务账号，让它提剪辑建议。发送前先给你看要发的文字；点「应用」才会改，可以撤销。费用由你自己的账号承担。不连接也能正常剪辑。 |
| 小节标题 | 计划中 |
| 计划中说明 | 下面这些还在做，或者还没验证完，现在不能用。 |
| 计划中列表 | 更多中文界面 · 安装包 · 中文按单个字词剪辑 · macOS 和 Linux 版本 |
| 小节标题 | 关于上游 |
| 关于上游正文 | MontClip 基于 FableCut 修改，沿用 MIT 许可。FableCut 还有很多功能，MontClip 没有逐一验证，这里不列出。 |
| 链接 | 上游 FableCut 文档 → `{upstream-docs}` |
| 页脚 | MontClip · MIT 许可 · 基于 FableCut |

### English

| Position | Text |
|---|---|
| `<title>` | MontClip · A clip editor for streamers |
| meta description | An editor that runs on your own computer: import stream recordings, keep the parts you want sentence by sentence from the subtitles, and export MP4 with SRT subtitles. Recordings are processed on your computer by default. |
| Heading | MontClip |
| Subheading | Turn stream recordings into clips. Pick by sentence, then export. |
| Based on | A modified version of FableCut (MIT). |
| Primary button | View source → `{repo}` |
| Secondary button | Get started → `start/` |
| Section | What it can do today |
| Card 1 | Import local recordings / Add video files from your computer to a project. Recordings are processed on your computer. |
| Card 2 | Keep by sentence / Tick the subtitle sentences you want to keep and MontClip joins them in order. Preview, then apply; one Undo reverts it, and your original files are never changed. |
| Card 3 | Export MP4 and subtitles / Export the finished clip as MP4, with a matching SRT subtitle file. |
| Card 4 | Optional AI assistant / Connect your own AI service account and ask it for editing suggestions. You see the text before it is sent; nothing changes until you click Apply, and it can be undone. Charges are billed to your own account. Editing works fine without it. |
| Section | Planned |
| Planned note | These are still in progress or not yet verified, and are not available now. |
| Planned list | More of the interface in Chinese · An installer · Cutting Chinese by individual words · macOS and Linux versions |
| Section | About the upstream project |
| Upstream text | MontClip is a modified version of FableCut and keeps its MIT license. FableCut has many more features that MontClip has not verified one by one, so they are not listed here. |
| Link | Upstream FableCut documentation → `{upstream-docs}` |
| Footer | MontClip · MIT license · Based on FableCut |

---

## 3. docs/start 下载页

在有正式安装包之前，按本节「安装包准备中」版本落地。页面里不出现命令行步骤；开发者运行方式只放在 README 和仓库文档里。

### 中文

| 位置 | 文字 |
|---|---|
| `<title>` | 开始使用 · MontClip |
| 主标题 | 开始使用 MontClip |
| 状态框标题 | 安装包准备中 |
| 状态框正文 | 现在还没有可以直接双击安装的版本。做好之后会放在这一页，并写明版本号和支持的系统。 |
| 小节标题 | 系统要求 |
| 系统要求正文 | 目前只在 Windows 11 上测试过。macOS 和 Linux 还没有测试。 |
| 小节标题 | 你的录像去哪了 |
| 录像说明 | 录像默认在你的电脑上处理。MontClip 不会往外发任何东西，除非你用了 README「联网」一节列出的功能；那一节写明每项发什么、发给谁、怎么关。 |
| 小节标题 | 关于 AI 助手 |
| AI 说明 | AI 助手是可选的。要用的话，在软件里连接你自己的 AI 服务账号，费用由该账号承担。每次发送前会先给你看要发出去的文字。不连接也能正常剪辑。 |
| 小节标题 | 常见问题 |
| 问 1 | MontClip 和 FableCut 是什么关系？ |
| 答 1 | MontClip 基于 FableCut 修改，沿用 MIT 许可。FableCut 的完整功能见 上游 FableCut 文档（链接 `{upstream-docs}`）；那些功能 MontClip 没有逐一验证。 |
| 问 2 | 中文能按单个字词剪吗？ |
| 答 2 | 现在还不能。中文听写目前只有整句的时间，可以按句剪。按字词剪还在验证。 |
| 问 3 | 需要登录或注册吗？ |
| 答 3 | 剪辑本身不需要。只有使用 AI 助手时，才需要你自己的 AI 服务账号。 |
| 返回链接 | ← 回到首页 |

### English

| Position | Text |
|---|---|
| `<title>` | Get started · MontClip |
| Heading | Get started with MontClip |
| Status box title | Installer in preparation |
| Status box body | There is no ready-to-install version yet. When it is ready, it will be posted on this page with its version number and supported systems. |
| Section | System requirements |
| Requirements | Tested on Windows 11 only so far. macOS and Linux have not been tested. |
| Section | Where your recordings go |
| Recordings | Your recordings are processed on your computer by default. MontClip does not send anything out unless you use one of the features listed under “Going online” in the README, which says what each one sends, where it goes and how to stop it. |
| Section | About the AI assistant |
| AI note | The AI assistant is optional. To use it, connect your own AI service account in the app; charges are billed to that account. Before each send you see the text that will go out. Editing works fine without it. |
| Section | FAQ |
| Q1 | How is MontClip related to FableCut? |
| A1 | MontClip is a modified version of FableCut and keeps its MIT license. For FableCut's full feature set, see the upstream FableCut documentation (`{upstream-docs}`); MontClip has not verified those features one by one. |
| Q2 | Can I cut Chinese by individual words? |
| A2 | Not yet. Chinese transcription currently has sentence-level timing only, so you can cut by sentence. Word-level cutting is still being verified. |
| Q3 | Do I need to sign in or register? |
| A3 | Not for editing. You only need your own AI service account if you use the AI assistant. |
| Back link | ← Back to home |

---

## 4. 等 Deja 确认的（不影响落地）

- `{upstream-docs}` 的实际地址。
- 隐私句：旧句「录像不上传」已在 #272、#273 换成「录像默认在你的电脑上处理。联网只发生在你自己打开的功能里，发之前先给你看。」（meta 用短句「录像默认在本机处理。」），依据是 SOP v4 第 3 条：联网功能存在，只发生在主播自己打开的功能里。不再写「不上传」。
- 导入格式：本文只写「视频文件」，不列格式名。FLV 等录播格式的支持情况，等实测结果出来再补。
