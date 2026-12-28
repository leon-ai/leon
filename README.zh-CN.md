<h1 align="center">
  <a href="https://getleon.ai"><img width="96" src="apps/desktop/packaging/icons/shell.png" alt="Leon"></a><br>
  Leon
</h1>

<p align="center">你的开源个人 AI 助手。</p>

<p align="center">
  <em>网上粗制滥造的 AI 产品已经够多了。<br>
  2017 年，我们开始做 Leon，纯粹是因为对个人 AI 的热爱已经到了痴迷的地步。</em>
</p>

<p align="center">
  🇬🇧 <a href="./README.md">English</a> ·
  🇨🇳 <a href="./README.zh-CN.md">简体中文</a> ·
  🇫🇷 <a href="./README.fr.md">Français</a>
</p>

<p align="center">
  <a href="https://discord.gg/MNQqqKg"><img src="https://img.shields.io/badge/Discord-%235865F2.svg?style=for-the-badge&logo=discord&logoColor=white" alt="加入 Leon 的 Discord 社区" /></a>
  <a href="https://github.com/leon-ai/leon/blob/develop/LICENSE.md"><img src="https://img.shields.io/badge/License-MIT-1c75db?style=for-the-badge" alt="MIT 许可证" /></a>
</p>

<p align="center">
  <a href="https://x.com/grenlouis">在 X 上关注进展 / @grenlouis</a> ·
  <a href="https://getleon.ai">官网</a> ·
  <a href="https://leonai.substack.com/subscribe">邮件订阅</a> ·
  <a href="http://roadmap.getleon.ai">路线图</a> ·
  <a href="https://blog.getleon.ai/the-story-behind-leon/">背后的故事</a>
</p>


---

## 安装 Leon

**Leon 桌面版目前处于 Pre-Alpha 阶段。** 打开 Leon 即可完成设置。更新会在后台自动下载。

| 系统 | 下载 |
| --- | --- |
| <img src=".github/assets/platforms/macos.svg" width="20" height="20" alt=""> macOS (Apple silicon) | [.dmg][mac-arm64] |
| <img src=".github/assets/platforms/windows.svg" width="15" height="15" alt=""> Windows (x64) | [.exe][win-x64] |
| <img src=".github/assets/platforms/linux.svg" width="20" height="20" alt=""> Linux (Intel/AMD x64) | [.deb][deb-x64] · [AppImage][appimage-x64] |
| <img src=".github/assets/platforms/linux.svg" width="20" height="20" alt=""> Linux (ARM64) | [.deb][deb-arm64] · [AppImage][appimage-arm64] |

**Windows** 可能会显示警告。我们正在等待代码签名证书，安装包暂未签名。

[mac-arm64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-mac-arm64.dmg
[win-x64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-win-x64.exe
[appimage-x64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-x86_64.AppImage
[deb-x64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-linux-amd64.deb
[appimage-arm64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-arm64.AppImage
[deb-arm64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-linux-arm64.deb

<details>
<summary>从源码运行 Leon</summary>

- macOS、Linux 或 Windows
- [Node.js](https://nodejs.org/) >= 24

```sh
# 克隆仓库
git clone --depth 1 https://github.com/leon-ai/leon.git

# 进入项目根目录
cd leon

# 安装 pnpm
npm install --global pnpm@latest

# 安装依赖
pnpm install

# 启动 Leon
pnpm start
```

- 在 `pnpm install` 期间按照提示完成配置。
- 打开 **[http://localhost:5366/](http://localhost:5366/)** 体验新网页应用。
- 运行 `pnpm run check` 检查安装情况。
- 如果你想使用还没有引入智能体机制的上一代版本，请切换到 [`master` 分支](https://github.com/leon-ai/leon/tree/master)。

</details>

## 2.0 发布前，想说几句话

你好，我是 Louis 👋

我从 2017 年开始开发 Leon，在 2019 年发布了第一个开源版本。之后就一直做到了现在。

最初的想法一直没变。做一个会慢慢了解你、记住你在意的事，并在日常生活中帮上忙的个人 AI 助手。

**把人放在中心。** 我希望 Leon 是一个温暖、舒服、用心打磨的地方。你可以在这里创造，也可以按照自己的节奏慢慢来。了解更多[我们的理念](#理念)。

## Leon 能做什么

找一件你需要帮忙的事，让 Leon 试试。

Aurora 是专为 Leon 用心打造的组件库，让交互图表、表单和可视化回答融入你的对话。

Vibes 把窗外的世界带进应用，让背景氛围随着季节、一天中的时段和天气变化。

我只是让 Leon「录制一个新教程，演示如何搜索会话」。下面就是它录好的视频。

https://github.com/user-attachments/assets/90d0880a-7e87-4063-a5bb-09d400da6bc0

点击截图可查看大图。

| 新网页应用和 vibes | 任务规划与执行 |
| --- | --- |
| <a href="./.github/assets/previews/web-app-vibes-light.png#gh-light-mode-only"><img src="./.github/assets/previews/web-app-vibes-light.png#gh-light-mode-only" width="400" alt="Leon 完整网页应用，带有雨夜氛围的 vibes 场景"></a><a href="./.github/assets/previews/web-app-vibes-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/web-app-vibes-dark.png#gh-dark-mode-only" width="400" alt="Leon 完整网页应用，带有雨夜氛围的 vibes 场景"></a> | <a href="./.github/assets/previews/task-planning-light.png#gh-light-mode-only"><img src="./.github/assets/previews/task-planning-light.png#gh-light-mode-only" width="400" alt="Leon 完整网页应用，展示执行计划和工具输出"></a><a href="./.github/assets/previews/task-planning-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/task-planning-dark.png#gh-dark-mode-only" width="400" alt="Leon 完整网页应用，展示执行计划和工具输出"></a> |

| 生成式界面与趋势图 | 生成式界面与柱状图 |
| --- | --- |
| <a href="./.github/assets/previews/generative-trends-light.png#gh-light-mode-only"><img src="./.github/assets/previews/generative-trends-light.png#gh-light-mode-only" width="400" alt="Leon 完整网页应用，展示月度与地区销售趋势图"></a><a href="./.github/assets/previews/generative-trends-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/generative-trends-dark.png#gh-dark-mode-only" width="400" alt="Leon 完整网页应用，展示月度与地区销售趋势图"></a> | <a href="./.github/assets/previews/generative-bars-light.png#gh-light-mode-only"><img src="./.github/assets/previews/generative-bars-light.png#gh-light-mode-only" width="400" alt="Leon 完整网页应用，展示可交互的季度销售柱状图"></a><a href="./.github/assets/previews/generative-bars-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/generative-bars-dark.png#gh-dark-mode-only" width="400" alt="Leon 完整网页应用，展示可交互的季度销售柱状图"></a> |

| 连接你的工具 | 帮你写点代码 |
| --- | --- |
| <a href="./.github/assets/previews/tool-connection-light.png#gh-light-mode-only"><img src="./.github/assets/previews/tool-connection-light.png#gh-light-mode-only" width="400" alt="Leon 完整网页应用，展示 Spotify 连接配置"></a><a href="./.github/assets/previews/tool-connection-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/tool-connection-dark.png#gh-dark-mode-only" width="400" alt="Leon 完整网页应用，展示 Spotify 连接配置"></a> | <a href="./.github/assets/previews/coding-light.png#gh-light-mode-only"><img src="./.github/assets/previews/coding-light.png#gh-light-mode-only" width="400" alt="Leon 完整网页应用，展示 TypeScript 代码及其输出"></a><a href="./.github/assets/previews/coding-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/coding-dark.png#gh-dark-mode-only" width="400" alt="Leon 完整网页应用，展示 TypeScript 代码及其输出"></a> |

## 为个人 AI 而构建

一个好的模型很重要。围绕它构建的一切也同样重要。Leon 拥有自己的持续智能体循环、在隔离 worker 中执行的工具、渐进式上下文管理和多层记忆。下面是这套设计背后的一些选择。

- **按需加载当前任务需要的内容。** 上下文和工具指引会逐步加载，细化到 Leon 此刻需要调用的函数。较大的工具输出保存在结果文件中，较早的对话会在必要时压缩，让工作上下文保持相关和聚焦。
- **让工具有明确的职责和归属。** 每个工具都声明自己的函数、设置、依赖和二进制程序。准备和执行过程由明确的代码流程负责，这样下一次需要时，Leon 就可以复用已经准备好的能力。
- **保留可预测的工作流。** 原生技能按照明确的动作执行。智能体技能则引导智能体循环处理更灵活的任务。两者使用同一套工具系统。
- **有选择地记住有用的信息。** Leon 保存临时上下文、长期事实与偏好、每日摘要和近期对话记忆，不同配置档案（profile）之间彼此隔离。它会在需要时检索相关记录，也可以查阅原始对话来核实具体细节。
- **行动、观察，并从失败中恢复。** 智能体循环根据工具返回的结果决定下一步，检查实际结果，也能在遇到问题时调整并继续。彼此独立的工具调用可以在隔离的 worker 中并行执行。

### 了解当前的项目

新文档还在编写中。这些自动生成的上下文文件可以帮助你了解项目，具体实现仍请以源码为准。

- [`core/context/LEON.md`](./core/context/LEON.md) 介绍 Leon 的身份、行为和能力。
- [`core/context/ARCHITECTURE.md`](./core/context/ARCHITECTURE.md) 介绍运行时、记忆、工具、技能和客户端如何协作。

## 用实际表现衡量个人 AI

我们希望通过 Leon 推动个人 AI 的前沿发展。在已公开的对比中，Leon 在 WildClawBench 和 PinchBench 所选任务上的综合得分领先。

你可以在 **[benchmarks.getleon.ai](https://benchmarks.getleon.ai/)** 查看不同维度的结果，以及测试方法和局限。

## 理念

我很喜欢做个人 AI。已经花了很多年，也还有好多想尝试的事。同时，我希望我们能享受这个过程。理解自己在做什么。也在屏幕之外，留一点时间给生活。

围绕 AI 的声音已经够嘈杂了。我希望你打开 Leon 时，能感到自在，像回到自己的空间一样，按照自己的节奏慢慢来。这也是我想带给 2.0 的感觉。温暖、舒服，而且能感受到背后的用心。

2017 年，我开始做 Leon，因为我喜欢个人 AI，也想看看它能走到哪一步。如今，给别人的智能体循环套一层壳，再到网上说自己做出了最好的助手，这很容易。自己做智能体循环，就得想清楚 Leon 该记住什么、怎么用工具、出了问题又该怎么办。这些还只是皮毛。

越往深处钻，问题就越多，有时甚至会变成哲学问题。对一个助手来说，了解你到底意味着什么？它该什么时候主动帮忙，又该什么时候退一步？自己掌握智能体循环，我们就能从底层重新思考 Leon 是怎么工作的。做套壳应用，就得在别人为这套循环定下的框架里做事。我喜欢做 Leon，很大一部分原因就是我们能自己做这些决定。

热潮终会退去。博士项目会结束，融来的钱会花完，下个季度的目标转眼就到了。我相信，多年后还能走下去的项目，背后会有一群对手头的事有点着迷的人。他们相信自己在做的东西，也真心在乎用它的人。我希望 Leon 就是这样的项目。

- **人的手艺依然重要。** 我们用 AI 帮助自己构建、学习，提高作品的质量。同时，也花时间理解、做决定、检查结果。我希望我们能为自己给 Leon 带来的东西感到自豪。即使用着 AI 和编程智能体，也依然能保留那些小小的“耶，我做到了！”的时刻。

- **你的个人 AI 应该属于你。** 一个很了解你的助手，会保存对你很重要的东西。这是一份责任。Leon 是开源的，可以运行在你自己的机器上，也支持本地和远程模型。使用哪些模型、连接哪些服务，都由你来选择。

- **开源也是人与人之间的事。** Leon 的未来取决于我们一起建起一个怎样的社区，也取决于新来的朋友能不能感受到大家的热情。我希望你来这里串门，就像在网上找朋友聊天一样自在。你可以聊聊还没成形的想法，晒晒自己做的东西，也可以帮刚来的朋友上手。我们打算定期组织线上通话，欢迎大家和核心团队的贡献者一起聊聊天、交流点子，商量接下来做点什么。我希望我们就这样一起把 Leon 越做越好。

- **我们可以花时间，把事情做好。** 我希望 Leon 能为你的想法、创造力和身边的人腾出一点空间。我们构建 Leon 的方式也应该如此。一次认真思考后的改进，一场好的交流，一个实用的修复。这些都很重要。

我在[《在 Leon AI 2.0 之前，我想说几句话》](https://blog.getleon.ai/before-leon-ai-2-0-i-want-to-say-this/)里聊了更多。

## 一起写下接下来的故事

如果你已经关注 Leon 很多年，谢谢你一直都在。如果你刚刚发现这个项目，欢迎。很高兴你能来到这里。

很长一段时间里，我限制了贡献的开放，因为我一直在重写 Leon，经常会做出不兼容的改动。这也是仓库目前贡献者数量还不多的原因。我想先把基础打得更好，再请大家投入自己的时间。

**超过 130 位朋友表示愿意为 Leon AI 做贡献。** 这对我来说意义很大。

首个 2.0 alpha 版本发布后，我们会把这个社区聚起来，一起改进 Leon。交流想法，组织社区通话，做一些实用的东西，也互相帮帮忙。我希望大家在这里能自在地提问，分享自己用心做的作品。

一个能认识网名背后那些人的地方。尊重彼此的时间和想法。即使还没想好怎么做，也愿意过来坐坐、聊聊。

欢迎 **[加入我们的 Discord](https://discord.gg/MNQqqKg)**，认识大家，看看项目最近在做什么。

如果你也想参与构建 Leon，欢迎填写 **[Leon AI 贡献意向表](https://forms.gle/6PCG2D5rYo1q8tKMA)**。在准备 alpha 版本的这段时间里，这能帮助我了解你，也安排好接下来的事情。

代码、测试、文档、设计、翻译、视频，或是帮助新朋友熟悉项目，都可以。不需要是开发者，你也能带来有价值的东西。

目前，服务端和界面仍然变化比较多。我会考虑到这一点来组织贡献，希望给大家找到合适的起点，也尊重每个人愿意付出的时间。

很期待看到我们会一起做出什么。

## 给中国朋友们的一点问候

大家好 👋 我是 Louis，一个住在深圳的法国人。很开心能通过 Leon 认识你们。欢迎来聊聊、分享想法，或者一起做点有意思的东西。希望这里也能让你们感到自在，就像和朋友在一起一样。

## 与时间同行

早在这一轮 AI 浪潮到来之前，我就开始开发 Leon 了。我们今天还在做 Leon，理由和我当初开始时一样：喜欢做这件事，也想做出一个大家在未来很多年里都能信赖的个人助手。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/star-history-dark.svg">
  <img alt="Leon 在 GitHub 上的星标数变化" src="./.github/assets/star-history-light.svg">
</picture>

## 关注进展

我最常在 **[X / @grenlouis](https://x.com/grenlouis)** 分享开发进展。你也可以通过下面这些地方继续关注。

- [邮件订阅](https://leonai.substack.com/subscribe)
- [博客](https://blog.getleon.ai)
- [路线图](http://roadmap.getleon.ai)
- [GitHub Issues](https://github.com/leon-ai/leon/issues)
- [YouTube](https://www.youtube.com/channel/UCW6mk6j6nQUzFYY97r47emQ)

想了解项目更早的经历，可以看看 [Leon 背后的故事](https://blog.getleon.ai/the-story-behind-leon/)。

## 作者

**Louis Grenard**（[@grenlouis](https://x.com/grenlouis)）

## 支持 Leon

如果你愿意支持投入这个项目的时间与心力，可以[赞助 Leon](http://sponsor.getleon.ai)。

Leon 以 [MIT 许可证](./LICENSE.md) 开源。

## 感谢

| ![OpenAI 标志。](./.github/assets/thanks/openai-logo-light-mode.svg?v=3#gh-light-mode-only)![OpenAI 标志。](./.github/assets/thanks/openai-logo-dark-mode.svg?v=3#gh-dark-mode-only) | ![JetBrains 标志。](./.github/assets/thanks/jetbrains-mono-black.svg?v=3#gh-light-mode-only)![JetBrains 标志。](./.github/assets/thanks/jetbrains-mono-white.svg?v=3#gh-dark-mode-only) | ![SignPath 标志。](./.github/assets/thanks/signpath-logo-light-mode.svg?v=3#gh-light-mode-only)![SignPath 标志。](./.github/assets/thanks/signpath-logo-dark-mode.svg?v=3#gh-dark-mode-only) | ![MacStadium 标志。](./.github/assets/thanks/macstadium-logo-light-mode.svg?v=3#gh-light-mode-only)![MacStadium 标志。](./.github/assets/thanks/macstadium-logo-dark-mode.svg?v=3#gh-dark-mode-only) |
| :---: | :---: | :---: | :---: |
| [openai.com](https://openai.com/form/codex-for-oss/) | [jb.gg/OpenSource](https://jb.gg/OpenSource) | [signpath.org](https://signpath.org/) | [macstadium.com](https://macstadium.com/company/opensource) |
