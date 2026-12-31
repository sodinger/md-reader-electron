/* Markdown 阅读器 · 渲染进程
 * 注意：窗口开启了 contextIsolation 且关闭了 nodeIntegration，
 * 这里不能出现 require()/module 等 Node 语法，所有能力走 window.mdAPI / window.mdLibs。
 */
(function () {
  'use strict'

  const api = window.mdAPI
  const libs = window.mdLibs

  const MB_TEXT_RE = /\.(md|markdown|mdown|mkd)$/i

  const el = {
    app: document.getElementById('app'),
    treePane: document.getElementById('treePane'),
    tree: document.getElementById('fileTree'),
    treeCount: document.getElementById('treeCount'),
    editor: document.getElementById('editor'),
    preview: document.getElementById('preview'),
    outline: document.getElementById('outline'),
    outlinePane: document.getElementById('outlinePane'),
    headingCount: document.getElementById('headingCount'),
    wordCount: document.getElementById('wordCount'),
    dirtyFlag: document.getElementById('dirtyFlag'),
    currentFile: document.getElementById('currentFile'),
    statusInfo: document.getElementById('statusInfo'),
    searchInput: document.getElementById('searchInput'),
    btnClearSearch: document.getElementById('btnClearSearch'),
    searchCount: document.getElementById('searchCount'),
    encSelect: document.getElementById('encSelect'),
    toast: document.getElementById('toast')
  }

  const state = {
    currentPath: '',
    rootDir: '',
    mode: 'none', // 'file' 单文件模式（隐藏左侧栏） / 'folder' 文件夹模式（显示左侧栏）
    dirHistory: [],
    headingList: [],
    hits: [],
    hitIndex: -1,
    renderTimer: null,
    toastTimer: null,
    dirty: false,
    encoding: 'utf8',
    syncScroll: true,
    anchors: [],
    mirror: null
  }

  const ENC_LABEL = {
    auto: '自动识别',
    utf8: 'UTF-8',
    utf8bom: 'UTF-8 BOM',
    gb18030: 'GB18030',
    gbk: 'GBK',
    utf16le: 'UTF-16LE',
    utf16be: 'UTF-16BE'
  }

  /* ===================== 小工具 ===================== */
  function toast(msg) {
    clearTimeout(state.toastTimer)
    el.toast.textContent = msg
    el.toast.classList.add('show')
    state.toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2200)
  }

  function baseName(p) {
    const s = String(p || '').replace(/[\\/]+$/, '')
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
    return i >= 0 ? s.slice(i + 1) : s
  }

  function dirName(p) {
    const s = String(p || '')
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
    return i > 0 ? s.slice(0, i) : s
  }

  function toFileUrl(absPath) {
    let p = String(absPath).replace(/\\/g, '/')
    if (!p.startsWith('/')) p = '/' + p
    return 'file://' + encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F')
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]))
  }

  // 标题栏：文件名居中显示（现在放在底部状态栏）
  function setDocTitle(name, fullPath) {
    el.currentFile.textContent = name || '未打开文件'
    el.currentFile.classList.toggle('empty', !name)
    el.currentFile.title = fullPath || name || ''
    document.title = name ? `${name} - Markdown 阅读器` : 'Markdown 阅读器 By Sodinger'
    updateStatus()
  }

  // 左侧栏显隐：'file' = 单文件模式（隐藏），'folder' = 文件夹模式（显示）
  function setMode(mode) {
    state.mode = mode
    el.app.classList.toggle('no-tree', mode === 'file')
  }

  /* ===================== 渲染 ===================== */
  function parseMarkdown(text) {
    return libs.parse(text)
  }

  function renderPreview(text) {
    const html = parseMarkdown(text || '')
    el.preview.innerHTML = html
    decorate()
    buildOutline()
    updateStats()
    // 重建滚动同步锚点（标题 ↔ 源码行）
    rebuildAnchors(text || '')
    // 渲染后重新套用当前搜索词，保持高亮连续
    if (el.searchInput.value.trim()) applySearch(el.searchInput.value.trim())
  }

  // 渲染后的收尾处理：代码高亮、图片路径、外链、表格滚动
  function decorate() {
    // 代码高亮：marked 已输出 <pre><code class="language-xxx">
    el.preview.querySelectorAll('pre > code').forEach((code) => {
      const cls = code.getAttribute('class') || ''
      const m = cls.match(/language-([\w#+.-]+)/i)
      const lang = m ? m[1].toLowerCase() : ''
      const raw = code.textContent
      try {
        code.innerHTML = libs.highlight(raw, lang)
        code.classList.add('hljs')
      } catch (_) {
        code.textContent = raw
      }
      if (lang) {
        const tag = document.createElement('span')
        tag.className = 'lang-tag'
        tag.textContent = lang
        code.parentElement.appendChild(tag)
      }
    })

    // 图片：相对路径按当前 md 所在目录解析成 file:// 绝对路径
    if (state.currentPath) {
      const baseDir = dirName(state.currentPath)
      el.preview.querySelectorAll('img').forEach((img) => {
        const src = img.getAttribute('src') || ''
        if (!src || /^(https?:|data:|file:|blob:|\/\/)/i.test(src)) return
        img.src = toFileUrl(`${baseDir}/${src.replace(/^\.\//, '')}`)
        img.loading = 'lazy'
      })
    }

    // 外链加安全属性
    el.preview.querySelectorAll('a[href]').forEach((a) => {
      if (/^https?:/i.test(a.getAttribute('href'))) {
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
      }
    })

    // 表格外包一层，窄屏可横向滚动
    el.preview.querySelectorAll('table').forEach((table) => {
      if (table.parentElement.classList.contains('table-scroll')) return
      const box = document.createElement('div')
      box.className = 'table-scroll'
      box.style.overflowX = 'auto'
      table.parentNode.insertBefore(box, table)
      box.appendChild(table)
    })
  }

  // 节点相对预览滚动内容的纵向位置（与 preview.scrollTop 同一坐标系）
  function previewRelativeTop(node) {
    const pr = el.preview.getBoundingClientRect()
    const r = node.getBoundingClientRect()
    return r.top - pr.top + el.preview.scrollTop
  }

  /* ===================== 大纲 ===================== */
  function buildOutline() {
    state.headingList = []
    el.outline.innerHTML = ''
    outlineActiveId = ''
    el.outlinePane.scrollTop = 0

    const headings = Array.from(el.preview.querySelectorAll('h1,h2,h3,h4,h5,h6'))
    el.headingCount.textContent = String(headings.length)

    if (!headings.length) {
      el.outline.innerHTML = '<div class="tree-empty">当前文档没有标题。<br>用 # / ## 写标题后这里会自动生成目录。</div>'
      return
    }

    headings.forEach((h, i) => {
      const level = Number(h.tagName.slice(1))
      const id = `h-${i}`
      h.id = id
      const text = h.textContent.trim() || '(无标题)'
      const relTop = previewRelativeTop(h)
      state.headingList.push({ id, level, text, relTop })

      const item = document.createElement('div')
      item.className = `outline-item lv${level}`
      item.textContent = text
      item.title = text
      item.dataset.id = id
      item.addEventListener('click', () => {
        const target = el.preview.querySelector(`#${id}`)
        if (!target) return
        el.preview.scrollTo({ top: Math.max(0, previewRelativeTop(target) - 8), behavior: 'smooth' })
      })
      el.outline.appendChild(item)
    })

    syncOutlineActive()
  }  // 滚动时联动高亮当前章节
  let outlineActiveId = ''

  function syncOutlineActive() {
    if (!state.headingList.length) return
    const top = el.preview.scrollTop + 24
    let currentId = state.headingList[0].id
    for (const h of state.headingList) {
      if (h.relTop <= top) currentId = h.id
    }

    let activeItem = null
    el.outline.querySelectorAll('.outline-item').forEach((item) => {
      const on = item.dataset.id === currentId
      item.classList.toggle('active', on)
      if (on) activeItem = item
    })

    // 让高亮项滚动到大纲面板中部（滚动的是面板 #outlinePane，不是里面的 #outline）
    if (!activeItem || currentId === outlineActiveId) return
    outlineActiveId = currentId

    const container = el.outlinePane
    const cRect = container.getBoundingClientRect()
    const iRect = activeItem.getBoundingClientRect()
    const delta = iRect.top - cRect.top // 高亮项相对面板可视区顶部的偏移
    const target = container.scrollTop + delta - (container.clientHeight - iRect.height) / 2
    const max = container.scrollHeight - container.clientHeight
    container.scrollTop = Math.max(0, Math.min(max, target))
  }

  el.preview.addEventListener('scroll', syncOutlineActive, { passive: true })

  /* ===================== 编辑区 / 预览区滚动同步（按标题锚点对齐） =====================
   * 思路：把文档里的每个 # 标题当作锚点，分别测出它
   *   1) 在编辑区里的像素位置（用隐藏镜像 div 还原 textarea 的换行布局来量）
   *   2) 在预览区里的像素位置（标题元素的 offsetTop）
   * 两轴之间做分段线性映射：滚到某个标题时两栏正好对齐该标题，标题之间按段内比例平滑过渡。
   */
  let lockTarget = ''
  let lockTimer = null

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v
  }

  // 分段线性映射：给定 from 轴坐标，求 to 轴坐标
  function mapByAnchors(anchors, value, fromKey, toKey, fromMax, toMax) {
    const first = anchors[0]
    if (value <= first[fromKey]) {
      const base = first[fromKey]
      const f = base > 0 ? value / base : 0
      return clamp01(f) * first[toKey]
    }
    const last = anchors[anchors.length - 1]
    if (value >= last[fromKey]) {
      const denom = fromMax - last[fromKey]
      const f = denom > 0 ? (value - last[fromKey]) / denom : 0
      return last[toKey] + clamp01(f) * Math.max(0, toMax - last[toKey])
    }
    for (let i = 0; i < anchors.length - 1; i++) {
      const a = anchors[i]
      const b = anchors[i + 1]
      if (value >= a[fromKey] && value < b[fromKey]) {
        const denom = b[fromKey] - a[fromKey]
        const f = denom > 0 ? (value - a[fromKey]) / denom : 0
        return a[toKey] + clamp01(f) * (b[toKey] - a[toKey])
      }
    }
    return value
  }

  // 和 textarea 版式一致的隐藏镜像，用来量"某一行行首在编辑区里的像素偏移"
  function getMirror() {
    if (state.mirror && state.mirror.isConnected) return state.mirror
    const m = document.createElement('div')
    m.setAttribute('aria-hidden', 'true')
    m.className = 'editor-mirror'
    document.body.appendChild(m)
    state.mirror = m
    return m
  }

  function styleMirror(mirror) {
    const cs = getComputedStyle(el.editor)
    Object.assign(mirror.style, {
      position: 'absolute',
      left: '0',
      top: '-99999px',
      visibility: 'hidden',
      pointerEvents: 'none',
      boxSizing: 'border-box',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'break-word',
      wordBreak: 'break-word',
      font: cs.font,
      fontSize: cs.fontSize,
      fontFamily: cs.fontFamily,
      lineHeight: cs.lineHeight,
      letterSpacing: cs.letterSpacing,
      wordSpacing: cs.wordSpacing,
      tabSize: cs.tabSize,
      paddingTop: cs.paddingTop,
      paddingBottom: cs.paddingBottom,
      paddingLeft: cs.paddingLeft,
      paddingRight: cs.paddingRight,
      width: el.editor.clientWidth + 'px'
    })
  }

  // 重新计算锚点：每次渲染后、窗口尺寸变化后调用
  function rebuildAnchors(text) {
    const src = typeof text === 'string' ? text : el.editor.value
    const lines = src.split('\n')
    const headingLines = []
    lines.forEach((line, i) => {
      if (/^#{1,6}\s/.test(line)) headingLines.push(i)
    })

    const heads = Array.from(el.preview.querySelectorAll('h1,h2,h3,h4,h5,h6'))
    const n = Math.min(headingLines.length, heads.length)
    if (!n) {
      state.anchors = []
      return
    }

    const mirror = getMirror()
    styleMirror(mirror)
    const padBottom = parseFloat(getComputedStyle(el.editor).paddingBottom) || 0

    const anchors = []
    for (let i = 0; i < n; i++) {
      const lineIdx = headingLines[i]
      // 前 lineIdx 行拼起来的高度，即第 lineIdx 行行首的像素偏移
      mirror.textContent = lineIdx > 0 ? lines.slice(0, lineIdx).join('\n') : ''
      const editorTop = Math.max(0, mirror.offsetHeight - padBottom)
      const head = heads[i]
      anchors.push({
        line: lineIdx,
        editorTop,
        previewTop: previewRelativeTop(head),
        text: (head.textContent || '').trim()
      })
    }
    anchors.sort((a, b) => a.previewTop - b.previewTop)
    state.anchors = anchors
  }

  function syncScroll(from) {
    if (!state.syncScroll) return

    // 程序性滚动触发的回声：忽略目标面板自己那一次 scroll 事件，避免两栏来回互相拉扯
    if (lockTarget) {
      if (from === lockTarget) lockTarget = ''
      return
    }

    const anchors = state.anchors || []
    const editorMax = el.editor.scrollHeight - el.editor.clientHeight
    const previewMax = el.preview.scrollHeight - el.preview.clientHeight

    let target
    if (!anchors.length) {
      // 文档没有标题时退回按百分比对齐
      const frac = from === 'editor'
        ? (editorMax > 0 ? el.editor.scrollTop / editorMax : 0)
        : (previewMax > 0 ? el.preview.scrollTop / previewMax : 0)
      target = clamp01(frac) * (from === 'editor' ? previewMax : editorMax)
    } else if (from === 'editor') {
      target = mapByAnchors(anchors, el.editor.scrollTop, 'editorTop', 'previewTop', editorMax, previewMax)
    } else {
      target = mapByAnchors(anchors, el.preview.scrollTop, 'previewTop', 'editorTop', previewMax, editorMax)
    }

    lockTarget = from === 'editor' ? 'preview' : 'editor'
    clearTimeout(lockTimer)
    lockTimer = setTimeout(() => { lockTarget = '' }, 160)

    if (from === 'editor') el.preview.scrollTop = target
    else el.editor.scrollTop = target
  }

  el.editor.addEventListener('scroll', () => syncScroll('editor'), { passive: true })
  el.preview.addEventListener('scroll', () => syncScroll('preview'), { passive: true })

  // 窗口尺寸变化后换行位置会变，锚点需要重算
  let resizeTimer = null
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => rebuildAnchors(el.editor.value), 150)
  })

  // 供自检 / 排查使用
  window.__mdSyncInfo = () => ({
    mode: (state.anchors || []).length ? 'anchor' : 'ratio',
    syncScroll: state.syncScroll,
    anchors: (state.anchors || []).map((a) => ({
      line: a.line,
      text: a.text,
      editorTop: Math.round(a.editorTop),
      previewTop: Math.round(a.previewTop)
    }))
  })

  const btnSync = document.getElementById('btnSync')

  function applySyncState() {
    btnSync.classList.toggle('on', state.syncScroll)
    btnSync.title = state.syncScroll
      ? '编辑区与预览区滚动同步：开（点一下关闭）'
      : '编辑区与预览区滚动同步：关（点一下开启）'
  }

  btnSync.addEventListener('click', async () => {
    state.syncScroll = !state.syncScroll
    applySyncState()
    await api.setStore('syncScroll', state.syncScroll ? '1' : '0')
    toast(state.syncScroll ? '滚动同步已开启' : '滚动同步已关闭')
  })

  /* ===================== 搜索高亮 ===================== */
  function clearHits() {
    el.preview.querySelectorAll('mark.hit').forEach((mark) => {
      mark.replaceWith(document.createTextNode(mark.textContent))
    })
    el.preview.normalize()
    state.hits = []
    state.hitIndex = -1
    el.searchCount.textContent = '—'
  }

  // 清空按钮：有内容才显示
  function updateClearBtn() {
    el.btnClearSearch.hidden = !el.searchInput.value
  }

  function clearSearch() {
    el.searchInput.value = ''
    clearHits()
    updateClearBtn()
    el.searchInput.focus()
  }

  function applySearch(keyword) {
    clearHits()
    if (!keyword) return
    const lower = keyword.toLowerCase()

    const walker = document.createTreeWalker(el.preview, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement
        if (!parent) return NodeFilter.FILTER_REJECT
        if (parent.closest('script,style,mark.hit,.lang-tag')) return NodeFilter.FILTER_REJECT
        return node.nodeValue.toLowerCase().includes(lower)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT
      }
    })

    const nodes = []
    while (walker.nextNode()) nodes.push(walker.currentNode)

    nodes.forEach((node) => {
      const text = node.nodeValue
      const lowText = text.toLowerCase()
      const frag = document.createDocumentFragment()
      let from = 0
      let at = lowText.indexOf(lower)
      if (at === -1) return
      while (at !== -1) {
        if (at > from) frag.appendChild(document.createTextNode(text.slice(from, at)))
        const mark = document.createElement('mark')
        mark.className = 'hit'
        mark.textContent = text.slice(at, at + keyword.length)
        frag.appendChild(mark)
        state.hits.push(mark)
        from = at + keyword.length
        at = lowText.indexOf(lower, from)
      }
      if (from < text.length) frag.appendChild(document.createTextNode(text.slice(from)))
      node.parentNode.replaceChild(frag, node)
    })

    el.searchCount.textContent = state.hits.length ? `1/${state.hits.length}` : '0'
    if (state.hits.length) {
      state.hitIndex = 0
      focusHit(0)
    }
  }

  function focusHit(index) {
    // 没有命中（搜索框为空或关键词无结果）时保持计数栏原样，不要改成 0
    if (!state.hits.length) return
    const total = state.hits.length
    state.hitIndex = ((index % total) + total) % total
    state.hits.forEach((m) => m.classList.remove('current'))
    const target = state.hits[state.hitIndex]
    target.classList.add('current')
    el.searchCount.textContent = `${state.hitIndex + 1}/${total}`

    const nodeTop = previewRelativeTop(target)
    el.preview.scrollTo({ top: Math.max(0, nodeTop - el.preview.clientHeight / 2), behavior: 'smooth' })
  }

  /* ===================== 统计 ===================== */
  function updateStats() {
    const text = el.preview.textContent || ''
    const cn = (text.match(/[\u4e00-\u9fa5]/g) || []).length
    const en = (text.replace(/[\u4e00-\u9fa5]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []).length
    el.wordCount.textContent = `${(cn + en).toLocaleString('zh-CN')} 字`
    updateStatus()
  }

  // 状态栏右侧信息：字数 · 编码
  function updateStatus() {
    if (!state.currentPath) {
      el.statusInfo.textContent = ''
      return
    }
    const enc = ENC_LABEL[state.encoding] || state.encoding
    el.statusInfo.textContent = `${el.wordCount.textContent || '0 字'} · ${enc}`
  }

  /* ===================== 文件树 ===================== */
  async function loadTree(dir) {
    state.rootDir = dir
    setMode('folder')
    const list = await api.readDir(dir)
    el.treeCount.textContent = String(list.length)
    el.tree.innerHTML = ''

    if (state.dirHistory.length) {
      const back = document.createElement('div')
      back.className = 'tree-item'
      back.innerHTML = '<span class="ico">⬆</span><span class="nm">返回上级</span>'
      back.addEventListener('click', () => {
        const prev = state.dirHistory.pop()
        loadTree(prev)
      })
      el.tree.appendChild(back)
    }

    if (!list.length) {
      el.tree.insertAdjacentHTML('beforeend', '<div class="tree-empty">这个文件夹里没有可读取的内容。</div>')
      return
    }

    // 大目录只渲染前 400 项，避免几千个 DOM 节点拖慢界面
    const LIMIT = 400
    const shown = list.slice(0, LIMIT)

    shown.forEach((item) => {
      const row = document.createElement('div')
      row.className = 'tree-item' + (item.path === state.currentPath ? ' active' : '')
      row.title = item.path
      row.innerHTML =
        `<span class="ico">${item.isDir ? '📁' : item.isMd ? '📄' : '·'}</span>` +
        `<span class="nm">${escapeHtml(item.name)}</span>`
      row.addEventListener('click', async () => {
        if (item.isDir) {
          state.dirHistory.push(state.rootDir)
          await loadTree(item.path)
        } else if (item.isMd || MB_TEXT_RE.test(item.name)) {
          await openByPath(item.path)
          el.tree.querySelectorAll('.tree-item').forEach((r) => r.classList.remove('active'))
          row.classList.add('active')
        } else {
          toast('只支持 Markdown / 文本文件')
        }
      })
      el.tree.appendChild(row)
    })

    if (list.length > shown.length) {
      const more = document.createElement('div')
      more.className = 'tree-empty'
      more.textContent = `还有 ${list.length - shown.length} 项未显示（只显示前 ${LIMIT} 项）`
      el.tree.appendChild(more)
    }
  }

  /* ===================== 打开 / 保存 ===================== */
  // opts.standalone = true 表示"单独打开一个文件"：隐藏左侧文件夹栏、隐藏文件树
  async function openByPath(filePath, forcedEncoding, opts) {
    const standalone = !!(opts && opts.standalone)
    const res = await api.readFile({ path: filePath, encoding: forcedEncoding || 'auto' })
    if (!res || !res.ok) {
      toast('文件不存在或无法读取：' + baseName(filePath))
      return false
    }
    const content = res.content
    state.currentPath = filePath
    state.encoding = res.encoding || 'utf8'
    el.encSelect.value = ['utf8', 'utf8bom', 'gb18030', 'gbk', 'utf16le', 'utf16be'].includes(state.encoding)
      ? state.encoding
      : 'auto'
    el.encSelect.title = `当前编码：${ENC_LABEL[state.encoding] || state.encoding}`
    state.dirty = false
    el.dirtyFlag.textContent = ''
    el.editor.value = content
    setDocTitle(baseName(filePath), filePath)
    if (standalone) {
      setMode('file')
      await api.setStore('lastMode', 'file')
    }
    await api.setStore('lastFile', filePath)
    // 文件夹模式下保留文件夹根目录，不被单个文件的目录覆盖
    if (standalone || !state.rootDir) await api.setStore('lastDir', dirName(filePath))
    const kw = el.searchInput.value.trim()
    renderPreview(content)
    if (kw) applySearch(kw)
    el.preview.scrollTop = 0
    el.editor.scrollTop = 0
    return true
  }

  async function saveCurrent() {
    if (!state.currentPath) {
      toast('还没有打开文件')
      return
    }
    const res = await api.saveFile({
      filePath: state.currentPath,
      content: el.editor.value,
      encoding: state.encoding
    })
    if (res && res.ok) {
      state.dirty = false
      el.dirtyFlag.textContent = ''
      toast(`已保存（${ENC_LABEL[state.encoding] || state.encoding}）`)
    } else {
      toast('保存失败：' + ((res && res.message) || '未知错误'))
    }
  }

  /* ===================== 导出 ===================== */
  function buildExportHtml() {
    const title = state.currentPath ? baseName(state.currentPath).replace(/\.[^.]+$/, '') : 'Markdown 文档'
    const body = el.preview.innerHTML
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>
  body{max-width:820px;margin:48px auto;padding:0 24px;color:#1b2333;background:#fff;
    font-family:-apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
    font-size:15px;line-height:1.8;word-wrap:break-word;}
  h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.3em 0 .6em}
  h1{font-size:1.9em;border-bottom:1px solid #e3e7ef;padding-bottom:.28em}
  h2{font-size:1.45em;border-bottom:1px solid #e3e7ef;padding-bottom:.22em}
  h3{font-size:1.2em}
  h1:first-child{margin-top:0}
  p{margin:.75em 0}
  ul,ol{padding-left:1.5em;margin:.7em 0}
  li{margin:.25em 0}
  blockquote{margin:1em 0;padding:.6em 1em;border-left:3px solid #2f6fed;background:#f9fafc;
    border-radius:0 8px 8px 0;color:#6b7688}
  hr{border:0;height:1px;background:#e3e7ef;margin:1.8em 0}
  a{color:#2f6fed}
  img{max-width:100%;height:auto;border-radius:8px}
  table{border-collapse:collapse;width:100%;margin:1em 0;font-size:.94em}
  th,td{border:1px solid #e3e7ef;padding:8px 12px;text-align:left;vertical-align:top}
  th{background:#f9fafc;font-weight:700}
  code{font-family:Consolas,Menlo,monospace;font-size:.88em;background:#f7f9fc;
    border:1px solid #e3e7ef;border-radius:5px;padding:.1em .35em}
  pre{position:relative;margin:1em 0;padding:14px 16px;overflow-x:auto;background:#f7f9fc;
    border:1px solid #e3e7ef;border-radius:10px;line-height:1.6}
  pre code{background:none;border:0;padding:0;font-size:.86em;white-space:pre}
  .lang-tag{position:absolute;top:0;right:0;padding:2px 8px;font-size:10px;color:#6b7688;
    background:#eef2f8;border-radius:0 10px 0 8px;text-transform:uppercase}
  .hljs-comment,.hljs-quote{color:#8a94a6;font-style:italic}
  .hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-section{color:#a626a4}
  .hljs-string,.hljs-title,.hljs-name,.hljs-attribute,.hljs-symbol{color:#50a14f}
  .hljs-number,.hljs-meta,.hljs-built_in,.hljs-type{color:#986801}
  .hljs-variable,.hljs-template-variable,.hljs-params,.hljs-tag{color:#e45649}
  @media print{body{margin:0;max-width:none}@page{margin:16mm}}
</style>
</head>
<body>
${body}
</body>
</html>`
  }

  async function exportHtml() {
    if (!state.currentPath) return toast('先打开一个 Markdown 文件')
    const name = baseName(state.currentPath).replace(/\.[^.]+$/, '') + '.html'
    const res = await api.exportHtml({ html: buildExportHtml(), defaultName: name })
    if (res && res.ok) toast('已导出 HTML')
    else if (res && !res.canceled) toast('导出失败：' + (res.message || '未知错误'))
  }

  async function exportPdf() {
    if (!state.currentPath) return toast('先打开一个 Markdown 文件')
    const name = baseName(state.currentPath).replace(/\.[^.]+$/, '') + '.pdf'
    toast('正在生成 PDF…')
    const res = await api.exportPdf({ html: buildExportHtml(), defaultName: name })
    if (res && res.ok) toast('已导出 PDF')
    else toast('导出失败：' + ((res && res.message) || '未知错误'))
  }

  /* ===================== 主题 ===================== */
  async function applyTheme(theme) {
    document.body.classList.toggle('dark', theme === 'dark')
    document.getElementById('btnTheme').textContent = theme === 'dark' ? '浅色' : '深色'
    await api.setStore('theme', theme)
  }

  async function toggleTheme() {
    const next = document.body.classList.contains('dark') ? 'light' : 'dark'
    await applyTheme(next)
  }

  /* ===================== 事件绑定 ===================== */
  document.getElementById('btnOpenFile').addEventListener('click', async () => {
    const p = await api.openFileDialog()
    if (p) await openByPath(p, 'auto', { standalone: true })
  })

  document.getElementById('btnOpenFolder').addEventListener('click', async () => {
    const dir = await api.openFolderDialog()
    if (!dir) return
    state.dirHistory = []
    await loadTree(dir)
    await api.setStore('lastMode', 'folder')
    const lastFile = await api.getStore('lastFile')
    if (lastFile && lastFile.startsWith(dir)) {
      await openByPath(lastFile)
    }
  })

  document.getElementById('btnSave').addEventListener('click', saveCurrent)
  document.getElementById('btnExportHtml').addEventListener('click', exportHtml)
  document.getElementById('btnExportPdf').addEventListener('click', exportPdf)
  document.getElementById('btnTheme').addEventListener('click', toggleTheme)

  // 编码切换：按所选编码重新读取（用于自动识别误判时手动纠正）
  el.encSelect.addEventListener('change', async () => {
    if (!state.currentPath) {
      el.encSelect.value = 'auto'
      toast('先打开一个文件')
      return
    }
    const picked = el.encSelect.value
    if (state.dirty && !window.confirm('切换编码会重新读取文件，未保存的修改会丢失。继续？')) {
      el.encSelect.value = state.encoding
      return
    }
    const ok = await openByPath(state.currentPath, picked === 'auto' ? 'auto' : picked)
    if (ok) toast(`已按 ${pig(picked)} 重新读取`)
  })

  function pig(v) {
    return ENC_LABEL[v] || v
  }

  // 编辑 → 预览（防抖）
  el.editor.addEventListener('input', () => {
    state.dirty = true
    el.dirtyFlag.textContent = '未保存'
    clearTimeout(state.renderTimer)
    state.renderTimer = setTimeout(() => {
      renderPreview(el.editor.value)
    }, 120)
  })

  // 搜索
  el.searchInput.addEventListener('input', () => {
    updateClearBtn()
    applySearch(el.searchInput.value.trim())
  })
  el.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      focusHit(state.hitIndex + (e.shiftKey ? -1 : 1))
    } else if (e.key === 'Escape') {
      e.preventDefault()
      clearSearch()
    }
  })
  el.btnClearSearch.addEventListener('click', () => clearSearch())
  document.getElementById('btnPrev').addEventListener('click', () => focusHit(state.hitIndex - 1))
  document.getElementById('btnNext').addEventListener('click', () => focusHit(state.hitIndex + 1))

  // 预览里点击大纲锚点 / Ctrl+滚轮缩放字号（可选，不加也行）
  el.preview.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#"]')
    if (a) {
      e.preventDefault()
      const id = decodeURIComponent(a.getAttribute('href').slice(1))
      const target = document.getElementById(id)
      if (target) el.preview.scrollTo({ top: target.offsetTop - 8, behavior: 'smooth' })
    }
  })

  // 全局快捷键（Ctrl+O / Ctrl+S 交给菜单加速键处理，这里不重复绑定，避免弹两次对话框）
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      el.searchInput.focus()
      el.searchInput.select()
    } else if (e.key === 'Escape' && document.activeElement === el.searchInput) {
      clearSearch()
    }
  })

  // 关闭前提示未保存
  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) {
      e.preventDefault()
      e.returnValue = ''
    }
  })

  /* ===================== 弹窗：快捷键说明 / 关于 ===================== */
  const modalEl = document.getElementById('modal')
  const modalTitle = document.getElementById('modalTitle')
  const modalBody = document.getElementById('modalBody')
  const modalFoot = document.getElementById('modalFoot')

  function closeModal() {
    modalEl.hidden = true
    modalBody.innerHTML = ''
    modalFoot.innerHTML = ''
  }

  function showModal(title, bodyHtml, buttons, opts) {
    modalTitle.textContent = title
    modalBody.innerHTML = bodyHtml
    modalFoot.innerHTML = ''
    const card = modalEl.querySelector('.modal-card')
    card.classList.toggle('compact', !!(opts && opts.compact))
    const list = buttons && buttons.length ? buttons : [{ label: '知道了', primary: true }]
    list.forEach((b) => {
      const btn = document.createElement('button')
      btn.textContent = b.label
      if (b.primary) btn.className = 'primary'
      btn.addEventListener('click', async () => {
        if (b.onClick) await b.onClick()
        if (!b.keepOpen) closeModal()
      })
      modalFoot.appendChild(btn)
    })
    modalEl.hidden = false
    const first = modalFoot.querySelector('button')
    if (first) first.focus()
  }

  document.getElementById('modalClose').addEventListener('click', closeModal)
  modalEl.addEventListener('mousedown', (e) => {
    if (e.target === modalEl) closeModal()
  })
  // Esc 关弹窗（捕获阶段 + 阻止冒泡，避免同时触发搜索框的清空）
  window.addEventListener(
    'keydown',
    (e) => {
      if (!modalEl.hidden && e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeModal()
      }
    },
    true
  )

  // 快捷键表：名称左对齐一列，键位右对齐成列，自动等宽对齐
  const SHORTCUTS = [
    { d: '打开文件', c: [['Ctrl', 'O']] },
    { d: '打开文件夹', c: [['Ctrl', 'Shift', 'O']] },
    { d: '保存', c: [['Ctrl', 'S']] },
    { d: '在预览中查找', c: [['Ctrl', 'F']] },
    { d: '下一个命中', c: [['Enter']] },
    { d: '上一个命中', c: [['Shift', 'Enter']] },
    { d: '清空搜索', c: [['Esc']] },
    { d: '使用指南', c: [['F1']] },
    { d: '放大 / 缩小', c: [['Ctrl', '='], ['Ctrl', '-']] },
    { d: '实际大小', c: [['Ctrl', '0']] },
    { d: '开发者工具', c: [['Ctrl', 'Shift', 'I']] },
    { d: '全屏', c: [['F11']] }
  ]

  function renderCombos(combos) {
    return combos
      .map((combo) => combo.map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join('<span class="plus">+</span>'))
      .join('<span class="plus"> / </span>')
  }

  function showShortcutsModal() {
    const rows = SHORTCUTS.map(
      (s) => `<span class="k-d">${escapeHtml(s.d)}</span><span class="k-k">${renderCombos(s.c)}</span>`
    ).join('')
    const body = `
      <div class="m-section">键盘</div>
      <div class="kv-grid">${rows}</div>
      <div class="m-tip">
        <b>鼠标</b><br>
        · 左侧目录点击文件夹可进入子目录，顶部有「返回上级」<br>
        · 大纲点击章节名可跳转；预览滚动时大纲自动高亮当前章节<br>
        · 搜索框右侧 ✕ 一键清空关键词与高亮
      </div>`
    showModal('快捷键说明', body, [{ label: '知道了', primary: true }], { compact: true })
  }

  async function showAboutModal() {
    let info = null
    try {
      info = await api.getAboutInfo()
    } catch (_) {}
    if (!info) {
      toast('无法读取版本信息')
      return
    }
    const stackRows = (info.stack || [])
      .map((s) => `<span class="k-d">${escapeHtml(s.k)}</span><span class="k-k">${escapeHtml(s.v)}</span>`)
      .join('')
    const body = `
      <div class="about-head">
        <div class="about-logo">M</div>
        <div>
          <div class="about-name">Markdown 阅读器</div>
          <div class="about-sub">v${escapeHtml(info.version)} · ${escapeHtml(info.releaseDate)} · ${escapeHtml(info.author)}</div>
        </div>
      </div>
      <div class="m-section">技术栈</div>
      <div class="kv-grid about">${stackRows}</div>
      <div class="m-section">项目主页</div>
      <a class="about-link" id="aboutRepoLink" href="${escapeHtml(info.repoUrl || '')}" title="在浏览器中打开">${escapeHtml(info.repoUrl || '')}</a>
      <div class="m-section">联系方式</div>
      <div class="about-links">
        <a class="about-link" id="aboutMailLink" href="#" title="点击复制邮箱">${escapeHtml(info.email || '')}</a>
        <a class="about-link" id="aboutIssueLink" href="${escapeHtml(info.issuesUrl || '')}" title="在浏览器中提交 Issue">意见与反馈</a>
      </div>
      <div class="m-tip">Copyright © ${escapeHtml(String(info.releaseDate).slice(0, 4))} ${escapeHtml(info.author)}</div>`
    showModal('关于 Markdown 阅读器', body, [
      {
        label: '复制信息',
        onClick: async () => {
          const ok = await api.copyText(`Markdown 阅读器 v${info.version}\n作者：${info.author}\n发布日期：${info.releaseDate}\n项目主页：${info.repoUrl}\n联系邮箱：${info.email}\n\n${info.text}`)
          toast(ok ? '版本信息已复制到剪贴板' : '复制失败')
        }
      },
      { label: '确定', primary: true }
    ])
    const repoLink = document.getElementById('aboutRepoLink')
    if (repoLink) {
      repoLink.addEventListener('click', async (e) => {
        e.preventDefault()
        const ok = await api.openExternal(info.repoUrl)
        if (!ok) toast('打开链接失败')
      })
    }
    const mailLink = document.getElementById('aboutMailLink')
    if (mailLink) {
      mailLink.addEventListener('click', async (e) => {
        e.preventDefault()
        const ok = await api.copyText(info.email)
        toast(ok ? `邮箱已复制：${info.email}` : '复制失败')
      })
    }
    const issueLink = document.getElementById('aboutIssueLink')
    if (issueLink) {
      issueLink.addEventListener('click', async (e) => {
        e.preventDefault()
        const ok = await api.openExternal(info.issuesUrl)
        if (!ok) toast('打开链接失败')
      })
    }
  }

  api.onShowShortcuts(showShortcutsModal)
  api.onShowAbout(showAboutModal)
  window.__mdModals = { shortcuts: showShortcutsModal, about: showAboutModal, close: closeModal }

  /* ===================== 初始化 ===================== */
  async function init() {
    await applyTheme((await api.getStore('theme')) || 'light')

    // 恢复滚动同步开关（默认开）
    const syncSaved = await api.getStore('syncScroll')
    state.syncScroll = syncSaved === undefined || syncSaved === '1' || syncSaved === true
    applySyncState()

    // 双击 .md 关联启动 / 第二个实例：按单文件模式打开（隐藏左侧文件夹栏）
    api.onOpenPath(async (p) => {
      if (p) await openByPath(p, 'auto', { standalone: true })
    })

    const startup = await api.getStartupPath()
    if (startup) {
      await openByPath(startup, 'auto', { standalone: true })
      return
    }

    // 恢复上次状态：文件夹模式 → 恢复文件夹栏；单文件模式 → 只开文件
    const lastMode = (await api.getStore('lastMode')) || 'folder'
    const lastDir = await api.getStore('lastDir')
    const lastFile = await api.getStore('lastFile')

    if (lastMode === 'folder' && lastDir) {
      await loadTree(lastDir)
      if (lastFile) {
        try {
          await openByPath(lastFile)
        } catch (_) {}
      }
    } else if (lastFile) {
      try {
        await openByPath(lastFile, 'auto', { standalone: true })
      } catch (_) {}
    } else {
      // 首次启动 / 没有记忆：打开随程序安装的默认文档「Markdown Reader 使用指南」
      const doc = await api.getDefaultDoc()
      if (doc) await openByPath(doc, 'auto', { standalone: true })
    }
  }

  init().catch((err) => {
    console.error(err)
    toast('初始化失败：' + err.message)
  })
})()
