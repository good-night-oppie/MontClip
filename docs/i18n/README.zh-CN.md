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
