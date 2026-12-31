const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

// iconv-lite 必须是 CommonJS 版本（0.6.x）。
// 这里做懒加载 + 容错：万一依赖被换成了 ESM 版，也只是功能降级，绝不让主进程崩溃弹错误框。
let _iconv
let _iconvTried = false
function iconvLib() {
  if (_iconvTried) return _iconv
  _iconvTried = true
  try {
    _iconv = require('iconv-lite')
  } catch (e) {
    _iconv = null
    console.error('[md-reader] iconv-lite 不可用，GBK 写回功能将降级：', e.message)
  }
  return _iconv
}

/* ---------- 文本编码识别 / 编解码 ---------- */
function stripBom(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { buf: buf.slice(3), encoding: 'utf8bom' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { buf: buf.slice(2), encoding: 'utf16le' }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { buf: buf.slice(2), encoding: 'utf16be' }
  }
  return { buf, encoding: null }
}

function decodeWith(buf, encoding) {
  if (encoding === 'utf16be') {
    // Node 没有 utf16be，先按字节对调再当 utf16le 读
    const swapped = Buffer.from(buf)
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const t = swapped[i]
      swapped[i] = swapped[i + 1]
      swapped[i + 1] = t
    }
    return swapped.toString('utf16le')
  }
  if (encoding === 'utf16le') return buf.toString('utf16le')
  if (encoding === 'utf8' || encoding === 'utf8bom') return buf.toString('utf8')
  if (encoding === 'gbk' || encoding === 'gb18030') {
    const lib = iconvLib()
    if (lib) return lib.decode(buf, encoding === 'gbk' ? 'gbk' : 'gb18030')
    // 兜底：Node/Electron 自带 GB18030 解码器（只读够用）
    try { return new TextDecoder('gb18030').decode(buf) } catch (_) { return buf.toString('utf8') }
  }
  return null
}

function isValidUtf8(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return true
  } catch (_) {
    return false
  }
}

// 自动识别：BOM → 严格 UTF-8 → GB18030（GBK 超集）
function detectAndDecode(rawBuf) {
  const { buf, encoding: bomEnc } = stripBom(rawBuf)
  if (bomEnc) {
    return { content: decodeWith(buf, bomEnc), encoding: bomEnc === 'utf8bom' ? 'utf8bom' : bomEnc }
  }
  if (isValidUtf8(buf)) {
    return { content: buf.toString('utf8'), encoding: 'utf8' }
  }
  // 不是合法 UTF-8，基本就是 GBK/GB18030（中文 Windows 最常见）
  return { content: decodeWith(buf, 'gb18030'), encoding: 'gb18030' }
}

function encodeForSave(content, encoding) {
  const lib = iconvLib()
  if ((encoding === 'gbk' || encoding === 'gb18030' || encoding === 'utf16le' || encoding === 'utf16be') && !lib) {
    return null // 明确告诉调用方：写不了，别悄悄改成 UTF-8
  }
  if (encoding === 'utf16le') {
    const body = lib.encode(content, 'utf16le')
    return Buffer.concat([Buffer.from([0xff, 0xfe]), body])
  }
  if (encoding === 'utf16be') {
    const le = lib.encode(content, 'utf16le')
    const be = Buffer.from(le)
    for (let i = 0; i + 1 < be.length; i += 2) {
      const t = be[i]
      be[i] = be[i + 1]
      be[i + 1] = t
    }
    return Buffer.concat([Buffer.from([0xfe, 0xff]), be])
  }
  if (encoding === 'gbk') {
    return lib.encode(content, 'gbk')
  }
  if (encoding === 'gb18030') {
    return lib.encode(content, 'gb18030')
  }
  if (encoding === 'utf8bom') {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(content, 'utf8')])
  }
  return Buffer.from(content, 'utf8')
}

let win = null
let pendingOpenPath = null

/* ---------- 配置（本地目录记忆 / 主题） ---------- */
function configPath() {
  return path.join(app.getPath('userData'), 'config.json')
}
function getConfig() {
  try {
    const p = configPath()
    if (fs.existsSync(p)) {
      return Object.assign({ lastDir: '', theme: 'light' }, JSON.parse(fs.readFileSync(p, 'utf8')))
    }
  } catch (_) {}
  return { lastDir: '', theme: 'light' }
}
function saveConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true })
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8')
  } catch (_) {}
}

/* ---------- 从命令行参数里取 .md 路径（双击关联文件） ---------- */
function pickMarkdownFromArgv(argv) {
  for (const arg of argv.slice(1)) {
    if (typeof arg !== 'string') continue
    if (/\.(md|markdown|mdown|mkd|txt)$/i.test(arg) && fs.existsSync(arg)) {
      return path.resolve(arg)
    }
  }
  return null
}

/* ---------- 内置默认文档：「Markdown Reader 使用指南」 ---------- */
const DEFAULT_DOC_NAME = 'Markdown Reader 使用指南.md'

function bundledDocPath() {
  return path.join(app.getAppPath(), 'src', '文档', DEFAULT_DOC_NAME)
}

function hashCode(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex')
}

// 把内置指南复制到 userData，用户可直接编辑保存；程序升级时若用户没改过则自动刷新为新版
function ensureDefaultDoc() {
  const target = path.join(app.getPath('userData'), DEFAULT_DOC_NAME)
  let bundledBuf = null
  try {
    bundledBuf = fs.readFileSync(bundledDocPath())
  } catch (_) {
    return fs.existsSync(target) ? target : ''
  }

  const bundledHash = hashCode(bundledBuf)
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, bundledBuf)
    } else {
      const curHash = hashCode(fs.readFileSync(target))
      const cfg = getConfig()
      if (curHash === cfg.defaultDocHash && curHash !== bundledHash) {
        // 用户没动过副本 → 覆盖成新版指南
        fs.writeFileSync(target, bundledBuf)
      } else if (curHash !== bundledHash) {
        // 用户改过 → 保留用户版本
        saveConfig(Object.assign({}, cfg, { defaultDocHash: curHash, defaultDocEdited: true }))
        return target
      }
    }
    const cfg2 = getConfig()
    cfg2.defaultDocHash = bundledHash
    cfg2.defaultDocEdited = false
    saveConfig(cfg2)
  } catch (e) {
    console.error('[md-reader] 写入默认指南失败：', e.message)
  }
  return fs.existsSync(target) ? target : ''
}

/* ---------- 应用菜单（含「帮助 → 关于」） ---------- */
function readPackageJson() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'))
  } catch (_) {
    return {}
  }
}

function depVersion(name, fallback) {
  try {
    return require(`${name}/package.json`).version || fallback
  } catch (_) {
    return fallback
  }
}

function clickInPage(elementId) {
  if (!win || win.isDestroyed()) return
  win.webContents
    .executeJavaScript(`document.getElementById('${elementId}')?.click()`)
    .catch(() => {})
}

function buildAboutDetail() {
  const pkg = readPackageJson()
  const version = app.getVersion() || pkg.version || '1.0.0'
  const author = pkg.author || 'Sodinger'
  const releaseDate = pkg.releaseDate || '未知'

  const el = process.versions.electron
  const chrome = process.versions.chrome
  const node = process.versions.node
  const markedV = depVersion('marked', '12.x')
  const hljsV = depVersion('highlight.js', '11.x')
  const iconvV = depVersion('iconv-lite', '0.6.x')

  const repoUrl = 'https://github.com/sodinger/md-reader-electron'
  const email = '396732521@qq.com'
  const issuesUrl = `${repoUrl}/issues/new`

  return {
    version,
    author,
    releaseDate,
    repoUrl,
    email,
    issuesUrl,
    text: [
      `版本号：${version}`,
      `作者：${author}`,
      `发布日期：${releaseDate}`,
      `项目主页：${repoUrl}`,
      `联系邮箱：${email}`,
      `意见与反馈：${issuesUrl}`,
      '',
      '技术栈：',
      `· Electron ${el}（Chromium ${chrome} / Node ${node}）`,
      `· marked ${markedV}　Markdown 解析`,
      `· highlight.js ${hljsV}　代码高亮`,
      `· iconv-lite ${iconvV}　GBK / GB18030 编码`,
      '· 原生 JavaScript + CSS Grid，无前端框架',
      '',
      `Copyright © ${String(releaseDate).slice(0, 4)} ${author}`
    ].join('\n'),
    stack: [
      { k: '桌面框架', v: `Electron ${el}` },
      { k: '运行时', v: `Chromium ${chrome} / Node ${node}` },
      { k: 'Markdown 解析', v: `marked ${markedV}` },
      { k: '代码高亮', v: `highlight.js ${hljsV}` },
      { k: '编码转换', v: `iconv-lite ${iconvV}（GBK / GB18030）` },
      { k: '界面', v: '原生 JavaScript + CSS Grid，无前端框架' }
    ]
  }
}

// 菜单里的「快捷键说明 / 关于」交给渲染进程用自定义弹窗展示（系统消息框排版不好看）
function sendToPage(channel) {
  if (win && !win.isDestroyed()) win.webContents.send(channel)
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '打开文件…', accelerator: 'CmdOrCtrl+O', click: () => clickInPage('btnOpenFile') },
        { label: '打开文件夹…', accelerator: 'CmdOrCtrl+Shift+O', click: () => clickInPage('btnOpenFolder') },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => clickInPage('btnSave') },
        { type: 'separator' },
        { label: '导出 HTML…', click: () => clickInPage('btnExportHtml') },
        { label: '导出 PDF…', click: () => clickInPage('btnExportPdf') },
        { type: 'separator' },
        { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小', accelerator: 'CmdOrCtrl+0' },
        { role: 'zoomIn', label: '放大', accelerator: 'CmdOrCtrl+=' },
        { role: 'zoomOut', label: '缩小', accelerator: 'CmdOrCtrl+-' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '使用指南',
          accelerator: 'F1',
          click: () => {
            const p = ensureDefaultDoc()
            if (p && win && !win.isDestroyed()) win.webContents.send('app:open-path', p)
          }
        },
        { label: '快捷键说明', click: () => sendToPage('app:shortcuts') },
        {
          label: '重置使用指南（覆盖本地副本）',
          click: () => {
            const target = path.join(app.getPath('userData'), DEFAULT_DOC_NAME)
            const yes = dialog.showMessageBoxSync(win, {
              type: 'warning',
              buttons: ['取消', '覆盖'],
              defaultId: 0,
              cancelId: 0,
              message: '要把本地副本重置为安装包里的最新版吗？',
              detail: '你对这份指南做过的修改将被覆盖。'
            })
            if (yes !== 1) return
            try { fs.rmSync(target, { force: true }) } catch (_) {}
            const p = ensureDefaultDoc()
            if (p && win && !win.isDestroyed()) win.webContents.send('app:open-path', p)
          }
        },
        { label: '关于 Markdown 阅读器', click: () => sendToPage('app:about') },
        { type: 'separator' },
        {
          label: '打开安装目录',
          click: () => shell.openPath(app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath())
        }
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 880,
    minHeight: 540,
    backgroundColor: '#f6f7fb',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  if (SMOKE_TEST) {
    win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
      if (level >= 1) SMOKE_LOGS.push(`[${level}] ${message} (${sourceId}:${line})`)
    })
    win.webContents.on('preload-error', (_e, p, err) => SMOKE_LOGS.push(`[preload-error] ${p} :: ${err.message}`))
    win.webContents.on('render-process-gone', (_e, d) => SMOKE_LOGS.push(`[render-process-gone] ${d.reason}`))
    win.webContents.on('did-fail-load', (_e, code, desc, url) => SMOKE_LOGS.push(`[did-fail-load] ${code} ${desc} ${url}`))
  }

  win.loadFile(path.join(__dirname, 'index.html'))
  win.once('ready-to-show', () => {
    if (SMOKE_TEST) {
      runSmokeTest()
        .catch((err) => {
          console.log('SMOKE_ERROR ' + (err && err.stack ? err.stack : err))
        })
        .finally(() => app.exit(0))
      return
    }
    win.show()
  })
  win.on('closed', () => { win = null })
}

/* ---------- 冒烟自检：设置环境变量 MD_SMOKE=1 后运行，不弹窗、打印结果后退出 ---------- */
const SMOKE_TEST = process.env.MD_SMOKE === '1'
const SMOKE_LOGS = []

async function runSmokeTest() {
  const logs = SMOKE_LOGS
  await new Promise((r) => setTimeout(r, 900))
  const report = await win.webContents.executeJavaScript(`(function(){
    const beep = {
      hasApi: typeof window.mdAPI === 'object',
      hasLibs: typeof window.mdLibs === 'object',
      treeRows: document.querySelectorAll('#fileTree .tree-item').length,
      treeCountText: document.getElementById('treeCount').textContent,
      truncatedHint: document.getElementById('fileTree').innerText.includes('未显示'),
      startupFile: document.getElementById('currentFile').textContent,
      previewHtmlLength: document.getElementById('preview').innerHTML.length,
      layout: (function(){
        const appEl = document.getElementById('app');
        const cf = document.getElementById('currentFile');
        const sb = document.getElementById('statusbar');
        const sbr = sb.getBoundingClientRect();
        return {
          mode: appEl.classList.contains('no-tree') ? 'file' : 'folder',
          noTree: appEl.classList.contains('no-tree'),
          treeDisplay: getComputedStyle(document.getElementById('treePane')).display,
          treeHead: document.querySelector('#treePane .pane-head span').textContent,
          docTitle: document.title,
          titleText: cf.textContent,
          inStatusbar: cf.closest('#statusbar') !== null,
          inToolbar: cf.closest('.toolbar') !== null,
          statusbarHeight: Math.round(sbr.height),
          statusbarAtBottom: Math.round(window.innerHeight - sbr.bottom),
          statusInfo: document.getElementById('statusInfo').textContent,
          editorScroll: (function(){
            const pane = document.querySelector('.editor-pane');
            const ta = document.getElementById('editor');
            const pr = pane.getBoundingClientRect();
            const tr = ta.getBoundingClientRect();
            return {
              paneOverflowY: getComputedStyle(pane).overflowY,
              paneScrollable: pane.scrollHeight > pane.clientHeight + 1,
              taScrollable: ta.scrollHeight > ta.clientHeight + 1,
              taBottomGap: Math.round(pr.bottom - tr.bottom)
            };
          })()
        };
      })()
    };
    return beep;
  })()`)

  // 截一张启动后（默认文档）的界面图
  let shotStartup = ''
  try {
    const img0 = await win.webContents.capturePage()
    shotStartup = path.join(os.tmpdir(), 'md-reader-smoke-start.png')
    fs.writeFileSync(shotStartup, img0.toPNG())
  } catch (_) {}

  // 再验一次：写入临时 md 并走 openPath 通道渲染
  const tmp = path.join(os.tmpdir(), `md-reader-smoke-${Date.now()}.md`)
  const sample = [
    '# 标题一', '',
    '正文 **加粗** 与 `code`，还有 [外链](https://example.com)。', '',
    '> 这是一段引用文字。', '',
    '- [x] 已完成事项',
    '- [ ] 待办事项', '',
    '## 标题二', '', '',
    '| 功能 | 说明 |', '| --- | --- |', '| 搜索 | Ctrl+F |', '| 保存 | Ctrl+S |', '',
    '## 标题三', '',
    '```js', 'const a = 1', 'function hi(name) { return `hello ${name}` }', '```', '',
    // 加一段长内容（含多个小节标题），便于验证长文档滚动与大纲联动
    ...Array.from({ length: 24 }, (_, i) => [
      `#### 小节 ${i + 1}`, '',
      `这是第 ${i + 1} 个小节的正文内容，用于验证长文档的滚动表现与大纲联动。`, ''
    ]).flat(), ''
  ].join('\n')
  fs.writeFileSync(tmp, sample, 'utf8')
  win.webContents.send('app:open-path', tmp)
  await new Promise((r) => setTimeout(r, 1200))

  const after = await win.webContents.executeJavaScript(`(function(){
    const p = document.getElementById('preview');
    return {
      headings: p.querySelectorAll('h1,h2,h3').length,
      outlineItems: document.querySelectorAll('#outline .outline-item').length,
      highlighted: p.querySelectorAll('.hljs-keyword,.hljs-string,.hljs-number,.hljs-title,.hljs-literal').length,
      wordCount: document.getElementById('wordCount').textContent,
      currentFile: document.getElementById('currentFile').textContent,
      layout: (function(){
        const appEl = document.getElementById('app');
        const cf = document.getElementById('currentFile');
        const sb = document.getElementById('statusbar');
        const sbr = sb.getBoundingClientRect();
        return {
          mode: appEl.classList.contains('no-tree') ? 'file' : 'folder',
          noTree: appEl.classList.contains('no-tree'),
          treeDisplay: getComputedStyle(document.getElementById('treePane')).display,
          treeHead: document.querySelector('#treePane .pane-head span').textContent,
          docTitle: document.title,
          titleText: cf.textContent,
          inStatusbar: cf.closest('#statusbar') !== null,
          inToolbar: cf.closest('.toolbar') !== null,
          statusbarHeight: Math.round(sbr.height),
          statusbarAtBottom: Math.round(window.innerHeight - sbr.bottom),
          statusInfo: document.getElementById('statusInfo').textContent,
          editorScroll: (function(){
            const pane = document.querySelector('.editor-pane');
            const ta = document.getElementById('editor');
            const pr = pane.getBoundingClientRect();
            const tr = ta.getBoundingClientRect();
            return {
              paneOverflowY: getComputedStyle(pane).overflowY,
              paneScrollable: pane.scrollHeight > pane.clientHeight + 1,
              taScrollable: ta.scrollHeight > ta.clientHeight + 1,
              taBottomGap: Math.round(pr.bottom - tr.bottom)
            };
          })()
        };
      })()
    };
  })()`)

  try { fs.unlinkSync(tmp) } catch (_) {}

  // 验证编辑区 / 预览区滚动同步（按标题锚点对齐，双向）
  let syncCheck = null
  try {
    syncCheck = await win.webContents.executeJavaScript(`(async function(){
      const ta = document.getElementById('editor');
      const pv = document.getElementById('preview');
      const wait = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const info = window.__mdSyncInfo ? window.__mdSyncInfo() : { mode: 'none', anchors: [] };
      const anchor = info.anchors[1] || info.anchors[0] || null;
      const out = { mode: info.mode, anchorCount: info.anchors.length, anchors: info.anchors };
      if (anchor) {
        ta.scrollTop = anchor.editorTop; await wait();
        out.previewAfterEditor = Math.round(pv.scrollTop);
        out.deltaEditorToPreview = Math.round(pv.scrollTop - Math.max(0, anchor.previewTop));
        pv.scrollTop = anchor.previewTop; await wait();
        out.editorAfterPreview = Math.round(ta.scrollTop);
        out.deltaPreviewToEditor = Math.round(ta.scrollTop - anchor.editorTop);
        // 视觉校验：此时该标题在预览区顶部应基本对齐（差值应很小）
        const heads = Array.from(pv.querySelectorAll('h1,h2,h3,h4,h5,h6'));
        const target = heads.find((h) => h.textContent.trim() === anchor.text);
        if (target) {
          const pRect = pv.getBoundingClientRect();
          out.headingTopDelta = Math.round(target.getBoundingClientRect().top - pRect.top);
        }
      }
      out.toggleOn = document.getElementById('btnSync').classList.contains('on');
      return out;
    })()`)
  } catch (e) {
    syncCheck = { error: e.message }
  }

  // 验证右上大纲的滚动条是否跟着走（滚到文末时大纲面板应滚到底，高亮项可见）
  let outlineCheck = null
  try {
    outlineCheck = await win.webContents.executeJavaScript(`(async function(){
      const pv = document.getElementById('preview');
      const pane = document.getElementById('outlinePane');
      const wait = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const total = document.querySelectorAll('#outline .outline-item').length;
      const scrollable = pane.scrollHeight > pane.clientHeight + 1;
      const before = Math.round(pane.scrollTop);
      pv.scrollTop = pv.scrollHeight; await wait();
      const after = Math.round(pane.scrollTop);
      const pvTop = Math.round(pv.scrollTop);
      const pvMax = Math.round(pv.scrollHeight - pv.clientHeight);
      const active = document.querySelector('#outline .outline-item.active');
      const items = Array.from(document.querySelectorAll('#outline .outline-item'));
      const activeIdx = active ? items.indexOf(active) : -1;
      const pr = pane.getBoundingClientRect();
      let activeVisible = false, activeText = '';
      if (active) {
        const ar = active.getBoundingClientRect();
        activeText = active.textContent;
        activeVisible = ar.top >= pr.top - 1 && ar.bottom <= pr.bottom + 1;
      }
      pv.scrollTop = 0; await wait();
      const back = Math.round(pane.scrollTop);
      return { total, scrollable, before, after, pvTop, pvMax, activeIdx, activeText, activeVisible, back };
    })()`)
  } catch (e) {
    outlineCheck = { error: e.message }
  }

  // 验证自定义弹窗（快捷键说明 / 关于）的排版对齐
  let modalCheck = null
  const modalShots = []
  try {
    win.show()
    await new Promise((r) => setTimeout(r, 300))
    win.webContents.send('app:shortcuts')
    await new Promise((r) => setTimeout(r, 400))
    modalCheck = await win.webContents.executeJavaScript(`(function(){
      const m = document.getElementById('modal');
      const rights = Array.from(document.querySelectorAll('#modalBody .k-k')).map((el) => Math.round(el.getBoundingClientRect().right));
      const lefts = Array.from(document.querySelectorAll('#modalBody .k-d')).map((el) => Math.round(el.getBoundingClientRect().left));
      const card = document.querySelector('.modal-card').getBoundingClientRect();
      return {
        shortcutsVisible: !m.hidden,
        shortcutsTitle: document.getElementById('modalTitle').textContent,
        shortcutRows: lefts.length,
        keyRightEdges: Array.from(new Set(rights)),
        keyLeftEdges: Array.from(new Set(lefts)),
        kbdCount: document.querySelectorAll('#modalBody kbd').length,
        cardWidth: Math.round(card.width)
      };
    })()`)
    const imgS = await win.webContents.capturePage()
    const pS = path.join(os.tmpdir(), 'md-reader-smoke-modal-shortcuts.png')
    fs.writeFileSync(pS, imgS.toPNG())
    modalShots.push(pS)

    await win.webContents.executeJavaScript(`document.getElementById('modalClose').click()`)
    await new Promise((r) => setTimeout(r, 300))

    win.webContents.send('app:about')
    await new Promise((r) => setTimeout(r, 500))
    const aboutInfo = await win.webContents.executeJavaScript(`(function(){
      const m = document.getElementById('modal');
      return {
        aboutVisible: !m.hidden,
        aboutTitle: document.getElementById('modalTitle').textContent,
        aboutSub: (document.querySelector('.about-sub') || {}).textContent || '',
        stackRows: document.querySelectorAll('#modalBody .kv-grid.about .k-d').length,
        sections: Array.from(document.querySelectorAll('#modalBody .m-section')).map((s) => s.textContent),
        repoLink: (document.querySelector('.about-link') || {}).textContent || '',
        repoLinkVisible: !!(document.querySelector('.about-link') && document.querySelector('.about-link').getBoundingClientRect().height > 0),
        mailText: (document.getElementById('aboutMailLink') || {}).textContent || '',
        issueText: (document.getElementById('aboutIssueLink') || {}).textContent || '',
        mailVisible: !!(document.getElementById('aboutMailLink') && document.getElementById('aboutMailLink').getBoundingClientRect().height > 0),
        buttons: Array.from(document.querySelectorAll('#modalFoot button')).map((b) => b.textContent)
      };
    })()`)
    Object.assign(modalCheck, aboutInfo)
    const imgA = await win.webContents.capturePage()
    const pA = path.join(os.tmpdir(), 'md-reader-smoke-modal-about.png')
    fs.writeFileSync(pA, imgA.toPNG())
    modalShots.push(pA)

    await win.webContents.executeJavaScript(`document.getElementById('modalClose').click()`)
    await new Promise((r) => setTimeout(r, 200))
    modalCheck.afterCloseHidden = await win.webContents.executeJavaScript(`document.getElementById('modal').hidden`)
    // 非 http(s) 协议应被拒绝，避免文档/用户诱导执行本地程序
    modalCheck.badUrlRejected = await win.webContents.executeJavaScript(`window.mdAPI.openExternal('file:///C:/Windows/notepad.exe')`)
  } catch (e) {
    modalCheck = { error: e.message }
  }

  // 验证搜索框内的清空按钮
  let searchClearCheck = null
  try {
    searchClearCheck = await win.webContents.executeJavaScript(`(async function(){
      const inp = document.getElementById('searchInput');
      const btn = document.getElementById('btnClearSearch');
      const cnt = document.getElementById('searchCount');
      const wait = () => new Promise((r) => setTimeout(r, 120));
      inp.value = '小节'; inp.dispatchEvent(new Event('input', { bubbles: true })); await wait();
      const afterType = {
        value: inp.value, btnHidden: btn.hidden,
        hits: document.querySelectorAll('#preview mark.hit').length,
        count: cnt.textContent
      };
      btn.click(); await wait();
      const afterClear = {
        value: inp.value, btnHidden: btn.hidden,
        hits: document.querySelectorAll('#preview mark.hit').length,
        count: cnt.textContent, focused: document.activeElement === inp
      };
      // 空搜索时点上一个/下一个，计数不应变成 0
      document.getElementById('btnNext').click(); await wait();
      const afterNext = { count: cnt.textContent };
      document.getElementById('btnPrev').click(); await wait();
      const afterPrev = { count: cnt.textContent };
      return { afterType, afterClear, afterNext, afterPrev };
    })()`)
  } catch (e) {
    searchClearCheck = { error: e.message }
  }

  // 再验一次：GBK 编码文件能否正确识别
  let gbkCheck = null
  try {
    const gbkFile = path.join(os.tmpdir(), `md-reader-gbk-${Date.now()}.md`)
    fs.writeFileSync(gbkFile, iconvLib().encode('# GBK 文档\n\n这是用 GBK 编码保存的中文内容，读出来不能是乱码。\n', 'gbk'))
    win.webContents.send('app:open-path', gbkFile)
    await new Promise((r) => setTimeout(r, 1200))
    gbkCheck = await win.webContents.executeJavaScript(`(function(){
      return {
        text: document.getElementById('preview').textContent.trim().slice(0, 40),
        encoding: document.getElementById('encSelect').title,
        selectValue: document.getElementById('encSelect').value,
        garbled: document.getElementById('preview').textContent.includes('\\uFFFD')
      };
    })()`)

    // 再验保存：往 GBK 文件里追加内容，保存后必须仍是 GBK，不能变成 UTF-8
    await win.webContents.executeJavaScript(`(function(){
      const ed = document.getElementById('editor');
      ed.value = ed.value + '\\n\\n追加一行：保存后仍应是 GBK。';
      document.getElementById('btnSave').click();
      return true;
    })()`)
    await new Promise((r) => setTimeout(r, 900))
    const savedBuf = fs.readFileSync(gbkFile)
    gbkCheck.savedBytes = savedBuf.length
    gbkCheck.savedTextOk = iconvLib().decode(savedBuf, 'gbk').includes('追加一行：保存后仍应是 GBK。')
    gbkCheck.savedStillGbk = !isValidUtf8(savedBuf) // 仍是 GBK 就不可能同时是合法 UTF-8
    fs.unlinkSync(gbkFile)
  } catch (e) {
    gbkCheck = { error: e.message }
  }

  // 截一张图，便于人工核对界面（截图前先在搜索框里输入关键词，好看到清空按钮与高亮）
  let shot = ''
  try {
    await win.webContents.executeJavaScript(`(function(){
      const inp = document.getElementById('searchInput');
      inp.value = 'GBK';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`)
    win.show()
    await new Promise((r) => setTimeout(r, 500))
    const image = await win.webContents.capturePage()
    shot = path.join(os.tmpdir(), 'md-reader-smoke.png')
    fs.writeFileSync(shot, image.toPNG())
  } catch (_) {}

  const out = JSON.stringify({
    report,
    after,
    syncCheck,
    outlineCheck,
    modalCheck,
    searchClearCheck,
    gbkCheck,
    menu: (() => {
      try {
        const m = Menu.getApplicationMenu()
        return {
          topLevel: m.items.map((i) => i.label),
          helpItems: (m.items.find((i) => i.label === '帮助')?.submenu?.items || []).map((i) => i.label || '—'),
          about: buildAboutDetail()
        }
      } catch (e) {
        return { error: e.message }
      }
    })(),
    consoleErrors: logs,
    shot
  }, null, 2)
  console.log('SMOKE_REPORT ' + out)
  try {
    fs.writeFileSync(path.join(os.tmpdir(), 'md-reader-smoke-report.json'), out, 'utf8')
  } catch (_) {}
  console.log('SMOKE_DONE')
  app.exit(logs.length ? 1 : 0)
}

/* ---------- 单实例：第二次双击 .md 复用同一窗口 ---------- */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    const p = pickMarkdownFromArgv(argv)
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
      if (p) win.webContents.send('app:open-path', p)
    }
  })

  pendingOpenPath = pickMarkdownFromArgv(process.argv)

  app.whenReady().then(() => {
    buildMenu()
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

/* ---------- IPC：文件系统 ---------- */
ipcMain.handle('fs:read-dir', async (_evt, dirPath) => {
  try {
    const list = fs.readdirSync(dirPath, { withFileTypes: true })
    const tree = list
      .filter((item) => !item.name.startsWith('.'))
      .map((item) => ({
        name: item.name,
        path: path.join(dirPath, item.name),
        isDir: item.isDirectory(),
        isMd: /\.(md|markdown|mdown|mkd|txt)$/i.test(item.name)
      }))
    tree.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh') : a.isDir ? -1 : 1))
    return tree
  } catch (e) {
    return []
  }
})

ipcMain.handle('fs:read-file', async (_evt, payload) => {
  const filePath = typeof payload === 'string' ? payload : payload && payload.path
  const forced = typeof payload === 'object' && payload ? payload.encoding : null
  try {
    const buf = fs.readFileSync(filePath)
    if (forced && forced !== 'auto') {
      const { buf: body } = stripBom(buf)
      const text = decodeWith(body, forced)
      return {
        ok: true,
        content: text === null ? buf.toString('utf8') : text,
        encoding: forced,
        bytes: buf.length
      }
    }
    const res = detectAndDecode(buf)
    return { ok: true, content: res.content, encoding: res.encoding, bytes: buf.length }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('fs:save-file', async (_evt, { filePath, content, encoding }) => {
  try {
    const buf = encodeForSave(content, encoding || 'utf8')
    if (!buf) {
      return { ok: false, message: '当前安装缺少编码组件（iconv-lite），无法按 GBK 写回' }
    }
    fs.writeFileSync(filePath, buf)
    return { ok: true }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('path:join', (_evt, { dir, name }) => path.join(dir, name))

/* ---------- IPC：对话框 ---------- */
ipcMain.handle('dialog:open-folder', async () => {
  const cfg = getConfig()
  const res = await dialog.showOpenDialog(win, {
    title: '选择 Markdown 文件夹',
    properties: ['openDirectory'],
    defaultPath: cfg.lastDir || undefined
  })
  if (res.canceled || !res.filePaths.length) return null
  cfg.lastDir = res.filePaths[0]
  saveConfig(cfg)
  return res.filePaths[0]
})

ipcMain.handle('dialog:open-file', async () => {
  const cfg = getConfig()
  const res = await dialog.showOpenDialog(win, {
    title: '打开 Markdown 文件',
    properties: ['openFile'],
    defaultPath: cfg.lastDir || undefined,
    filters: [
      { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd', 'txt'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  if (res.canceled || !res.filePaths.length) return null
  return res.filePaths[0]
})

/* ---------- IPC：配置读写 ---------- */
ipcMain.handle('store:get', (_evt, key) => getConfig()[key])
ipcMain.handle('store:set', (_evt, key, val) => {
  const cfg = getConfig()
  cfg[key] = val
  saveConfig(cfg)
  return true
})

/* ---------- IPC：启动时传入的文件 ---------- */
ipcMain.handle('app:startup-path', () => {
  const p = pendingOpenPath
  pendingOpenPath = null
  return p
})

/* ---------- IPC：内置默认文档（使用指南） ---------- */
ipcMain.handle('app:default-doc', () => ensureDefaultDoc())

/* ---------- IPC：关于信息 / 剪贴板 ---------- */
ipcMain.handle('app:about-info', () => buildAboutDetail())
ipcMain.handle('clipboard:write', (_evt, text) => {
  try {
    require('electron').clipboard.writeText(String(text || ''))
    return true
  } catch (_) {
    return false
  }
})
// 只允许打开 http/https 链接，避免被文档内容诱导执行本地协议
ipcMain.handle('shell:open-external', async (_evt, url) => {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    await shell.openExternal(u.toString())
    return true
  } catch (_) {
    return false
  }
})

/* ---------- IPC：导出 ---------- */
ipcMain.handle('export:html', async (_evt, { html, defaultName }) => {
  const res = await dialog.showSaveDialog(win, {
    title: '导出 HTML',
    defaultPath: defaultName || 'document.html',
    filters: [{ name: 'HTML', extensions: ['html'] }]
  })
  if (res.canceled || !res.filePath) return { ok: false, canceled: true }
  try {
    fs.writeFileSync(res.filePath, html, 'utf-8')
    return { ok: true, path: res.filePath }
  } catch (e) {
    return { ok: false, message: e.message }
  }
})

ipcMain.handle('export:pdf', async (_evt, { html, defaultName }) => {
  const res = await dialog.showSaveDialog(win, {
    title: '导出 PDF',
    defaultPath: defaultName || 'document.pdf',
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  if (res.canceled || !res.filePath) return { ok: false, canceled: true }

  // 先写到临时文件，再等页面真正加载完成后打印，避免导出空白 PDF
  const tmpFile = path.join(os.tmpdir(), `md-reader-export-${Date.now()}.html`)
  let pdfWin = null
  try {
    fs.writeFileSync(tmpFile, html, 'utf-8')
    pdfWin = new BrowserWindow({
      show: false,
      webPreferences: { offscreen: true, javascript: false }
    })

    await new Promise((resolve, reject) => {
      pdfWin.webContents.once('did-finish-load', resolve)
      pdfWin.webContents.once('did-fail-load', (_e, code, desc) => reject(new Error(`${code} ${desc}`)))
      pdfWin.loadFile(tmpFile)
    })

    // 等一帧布局完成，保证字体和表格就位
    await new Promise((r) => setTimeout(r, 260))

    const pdf = await pdfWin.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0, bottom: 0, left: 0, right: 0 }
    })
    fs.writeFileSync(res.filePath, pdf)
    return { ok: true, path: res.filePath }
  } catch (e) {
    return { ok: false, message: e.message }
  } finally {
    if (pdfWin && !pdfWin.isDestroyed()) pdfWin.destroy()
    try { fs.unlinkSync(tmpFile) } catch (_) {}
  }
})
