# Markdown 阅读器（md-reader-electron）

<img src="docs/logo.png" alt="应用图标" width="96" height="96">

一款完全本地、离线运行的 Markdown 阅读 / 编辑桌面客户端。基于 Electron + 原生 JavaScript 构建，无前端框架，主打「打开即读、随手可改、GBK 不乱码」。

![界面预览](docs/screenshot-main.png)

## 特性

**阅读**

- 四栏布局：文件夹树 / 编辑 / 实时预览 / 标题大纲
- 预览支持代码语法高亮、表格、引用、任务列表、图片（按 md 所在目录解析相对路径）
- 大纲按 `#` ~ `######` 自动生成，点击跳转，滚动时自动高亮当前章节
- 单文件模式隐藏文件夹栏，界面更宽；打开文件夹时左侧栏标题变成「文件夹」
- 底部状态栏显示文件名（悬停看完整路径）与「字数 · 编码」

**编辑**

- 编辑区改动约 0.1 秒后实时刷新预览，未保存时标题旁出现「未保存」标记
- 编辑区与预览区按**标题锚点分段对齐**双向同步滚动（不是按滚动条百分比对位）
- 关窗前若有未保存改动会提示

**编码**

- 打开文件时按 **BOM → UTF-8 → GB18030** 自动识别，GBK 文件不再乱码
- 工具栏可手动切换：`自动识别 / UTF-8 / UTF-8 BOM / GB18030 / GBK / UTF-16LE`
- 保存时按原编码写回，GBK 文件存完仍是 GBK

**搜索**

- `Ctrl + F` 在预览中搜索并高亮，显示 `当前/总数`，工具栏 `↑` `↓` 逐个跳转
- 输入框右侧 ✕ 或 `Esc` 一键清空关键词与全部高亮
- 计数语义：`—` 表示没在搜，`0` 表示有关键词但没命中

**导出与系统集成**

- 导出单文件 HTML（完整样式，可直接发人）
- 导出 PDF（A4、保留背景色、代码高亮与图片一并在内）
- 安装时关联 `.md`，双击即在阅读器中打开
- 深色 / 浅色主题、目录与主题选择会被记住
- 「帮助」菜单内含使用指南（`F1`）、快捷键说明、关于（作者 / 版本 / 发布日期 / 技术栈 / 项目主页 / 联系邮箱与意见反馈，可一键复制）

![快捷键说明弹窗](docs/screenshot-shortcuts.png)

## 技术栈

| 用途 | 选型 |
| --- | --- |
| 桌面框架 | Electron 28.3.3 |
| 运行时 | Chromium 120.0.6099.291 / Node 18.18.2 |
| Markdown 解析 | marked 12.0.2 |
| 代码高亮 | highlight.js 11.13.0 |
| 编码转换 | iconv-lite 0.6.3（GBK / GB18030） |
| 界面 | 原生 JavaScript + CSS Grid，无前端框架 |
| 打包 | electron-builder 24.13.3（NSIS） |

> `iconv-lite` **必须锁 0.6.3**。0.7.x 起是纯 ESM 包，主进程 `require` 会直接 `ERR_REQUIRE_ESM` 崩溃。

## 目录结构

```
md-reader-electron/
├─ src/
│  ├─ main.js          # 主进程：窗口、菜单、IPC、编码识别、导出、冒烟自检
│  ├─ preload.js       # contextBridge 暴露 window.mdAPI / window.mdLibs
│  ├─ index.html       # 布局与样式（四栏 Grid + 工具栏 + 状态栏 + 弹窗）
│  ├─ renderer.js      # 渲染逻辑（IIFE，无 require）
│  └─ 文档/
│     └─ Markdown Reader 使用指南.md   # 随安装包分发的默认文档
├─ docs/               # README 用截图
├─ package.json        # 依赖与 electron-builder 配置
└─ dist/               # 打包产物（已 gitignore）
```

## 快速开始

```bash
npm install      # 或 pnpm install
npm start        # 开发模式启动
npm run build    # 打包 Windows 安装程序 → dist/Markdown阅读器 Setup 1.0.0.exe
```

打包产物为 NSIS 一键安装包（当前用户级安装），安装时自动建立 `.md` 文件关联。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl + O` | 打开文件 |
| `Ctrl + Shift + O` | 打开文件夹 |
| `Ctrl + S` | 保存 |
| `Ctrl + F` | 在预览中搜索 |
| `Enter` / `Shift + Enter` | 下一个 / 上一个命中 |
| `Esc` | 清空搜索（弹窗打开时关闭弹窗） |
| `F1` | 打开使用指南 |
| `Ctrl + =` / `Ctrl + -` | 放大 / 缩小 |
| `Ctrl + 0` | 实际大小 |
| `Ctrl + Shift + I` | 开发者工具 |
| `F11` | 全屏 |

## 数据与配置

配置写在 `%APPDATA%\md-reader-electron\config.json`，键位：

| 键 | 含义 |
| --- | --- |
| `lastDir` | 上次打开的文件夹 |
| `lastFile` | 上次打开的文件 |
| `lastMode` | `file` / `folder`，决定启动时的界面形态 |
| `theme` | `light` / `dark` |
| `syncScroll` | 滚动同步开关（`'1'` / `'0'`） |
| `defaultDocHash` / `defaultDocEdited` | 用于判断内置使用指南副本是否被用户改过 |

内置使用指南首次启动会复制到同目录；升级时若你没改过副本会自动刷新为新版，也可以在「帮助 → 重置使用指南（覆盖本地副本）」手动恢复。

## 开发说明

- 渲染进程 `nodeIntegration: false`，不能 `require`；第三方库经 `preload.js` 通过 `contextBridge` 暴露
- `preload.js` 需要 `require` 第三方库，因此窗口设置为 `sandbox: false`
- 应用是单实例的：安装版正在运行时，`npm start` 会因单实例锁静默退出
- 自检：设置 `MD_SMOKE=1` 启动会跑一轮冒烟测试，报告写到 `%TEMP%\md-reader-smoke-report.json`，截图写到 `%TEMP%\md-reader-smoke*.png`。开发时务必同时传 `--user-data-dir=<临时目录>`，否则会和应用本身抢单实例锁

## 应用图标

圆角蓝色渐变底板 + 粗体白色 `M`，下方一个小下箭头暗示「向下读」。图标用脚本按精确几何绘制、不依赖设计文件，可随时改色或改比例：

```bash
pwsh -File build/make-icon.ps1
```

输出 `build/icon.png`（1024×1024）与 `build/icon.ico`（256/128/64/48/32/16 六种尺寸），打包时由 `win.icon` 自动写入 exe 与安装程序。

## 权限声明

程序不联网、不上传、不统计；除你主动选择或保存的文件外不访问其它数据。完整说明（文件访问范围、剪贴板、本地配置、系统集成、安全边界与自行核查方法）见 [权限声明.md](权限声明.md)。

## 作者

**Sodinger** · 版本 1.0.0 · 发布 2026-12-31

Copyright © 2026 Sodinger

## 许可证

本项目以 [MIT License](LICENSE) 开源，可自由使用、修改、商用与再分发，请保留版权与许可声明。
