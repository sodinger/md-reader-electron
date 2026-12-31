const { contextBridge, ipcRenderer } = require('electron')
const marked = require('marked')
const hljs = require('highlight.js')

marked.use({ gfm: true, breaks: true })

contextBridge.exposeInMainWorld('mdAPI', {
  readDir: (p) => ipcRenderer.invoke('fs:read-dir', p),
  readFile: (p) => ipcRenderer.invoke('fs:read-file', p),
  saveFile: (obj) => ipcRenderer.invoke('fs:save-file', obj),
  openFolderDialog: () => ipcRenderer.invoke('dialog:open-folder'),
  openFileDialog: () => ipcRenderer.invoke('dialog:open-file'),
  getStore: (k) => ipcRenderer.invoke('store:get', k),
  setStore: (k, v) => ipcRenderer.invoke('store:set', k, v),
  exportPdf: (payload) => ipcRenderer.invoke('export:pdf', payload),
  exportHtml: (payload) => ipcRenderer.invoke('export:html', payload),
  getStartupPath: () => ipcRenderer.invoke('app:startup-path'),
  getDefaultDoc: () => ipcRenderer.invoke('app:default-doc'),
  getAboutInfo: () => ipcRenderer.invoke('app:about-info'),
  copyText: (t) => ipcRenderer.invoke('clipboard:write', t),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  onShowShortcuts: (cb) => ipcRenderer.on('app:shortcuts', () => cb()),
  onShowAbout: (cb) => ipcRenderer.on('app:about', () => cb()),
  onOpenPath: (cb) => ipcRenderer.on('app:open-path', (_e, p) => cb(p)),
  joinPath: (dir, name) => ipcRenderer.invoke('path:join', { dir, name })
})

contextBridge.exposeInMainWorld('mdLibs', {
  parse: (md) => marked.parse(md || ''),
  highlight: (code, lang) => {
    if (lang && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang }).value
    }
    return hljs.highlightAuto(code).value
  }
})
