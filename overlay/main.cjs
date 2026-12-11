const { app, BrowserWindow, ipcMain, globalShortcut, screen, shell, Tray, Menu, nativeImage } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const LOGIN_URL = 'https://www.pathofexile.com/login'
const SITE_HOME = 'https://www.pathofexile.com/'

const DEFAULT_WIDTH = 380
const DEFAULT_HEIGHT = 660
const MIN_WIDTH = 320
const MIN_HEIGHT = 420
const MARGIN = 18

let win = null
let tray = null
let agent = null
let browserProcess = null
let authBusy = false
let stateFile = ''
const smokeTest = process.argv.includes('--smoke-test')

// Log dos atalhos globais (userData/overlay-shortcuts.log). Se outro programa
// já usa Alt+O, o Windows recusa o registro e o overlay fica sem como voltar
// sem ícone na bandeja.
function shortcutLog(message) {
  const line = `[${new Date().toISOString()}] ${message}`
  console.log('[shortcut]', message)
  try {
    const file = path.join(app.getPath('userData'), 'overlay-shortcuts.log')
    fs.appendFileSync(file, line + '\n', 'utf8')
  } catch {}
}

// Log de diagnóstico do login em arquivo (userData/overlay-auth.log).
// Ajuda a entender por que o navegador não devolve a conta/personagem.
function authLog(message) {
  const line = `[${new Date().toISOString()}] ${message}`
  console.log('[auth]', message)
  try {
    const file = path.join(app.getPath('userData'), 'overlay-auth.log')
    fs.appendFileSync(file, line + '\n', 'utf8')
  } catch {}
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    const done = (open) => {
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(400)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

// No app empacotado, o .exe sobe o pc-agent sozinho (modo Node do Electron).
async function startBundledAgent() {
  if (!app.isPackaged) return
  if (await portOpen(8766)) return
  const agentPath = path.join(process.resourcesPath, 'app', 'pc-agent.js')
  if (!fs.existsSync(agentPath)) return
  agent = spawn(process.execPath, [agentPath], {
    cwd: path.dirname(process.execPath),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'ignore',
    windowsHide: true
  })
  agent.on('exit', () => { agent = null })
  agent.on('error', (error) => console.error('[agent]', error.message))
}

// ---------- Login pelo site da GGG usando o navegador real (Edge/Chrome) ----------
// O Cloudflare bloqueia o navegador embutido do Electron, então usamos o Edge
// com um perfil próprio e o protocolo de depuração (CDP) só em 127.0.0.1.

function authStateFile() {
  return path.join(app.getPath('userData'), 'auth-state.json')
}

function browserProfileDir() {
  return path.join(app.getPath('userData'), 'poe-browser-profile')
}

function readAuthState() {
  try {
    return JSON.parse(fs.readFileSync(authStateFile(), 'utf8')) || {}
  } catch {
    return {}
  }
}

function writeAuthState(patch) {
  try {
    fs.mkdirSync(path.dirname(authStateFile()), { recursive: true })
    const next = { ...readAuthState(), ...patch }
    fs.writeFileSync(authStateFile(), JSON.stringify(next, null, 2), 'utf8')
    return next
  } catch {
    return patch
  }
}

function findBrowserExecutable() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const local = process.env.LOCALAPPDATA || ''
  const candidates = [
    path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(local, 'Google\\Chrome\\Application\\chrome.exe')
  ]
  return candidates.find((file) => fs.existsSync(file)) || null
}

async function freePort(start) {
  for (let port = start; port < start + 60; port++) {
    if (!(await portOpen(port))) return port
  }
  throw new Error('Nenhuma porta livre para o navegador.')
}

function killBrowser(child) {
  if (!child || child.exitCode !== null) return
  try {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {
    try { child.kill() } catch {}
  }
}

function createCdp(wsUrl) {
  const WebSocket = require('ws')
  const socket = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 0

  socket.on('message', (raw) => {
    let message
    try { message = JSON.parse(String(raw)) } catch { return }
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message || 'Erro do navegador.'))
    else entry.resolve(message.result || {})
  })

  const ready = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })

  return {
    ready,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`O navegador não respondeu (${method}).`))
        }, 30000)
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value) },
          reject: (error) => { clearTimeout(timer); reject(error) }
        })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    close() { try { socket.close() } catch {} }
  }
}

async function browserTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  if (!response.ok) throw new Error(`Depuração do navegador respondeu ${response.status}`)
  return response.json()
}

async function waitForBrowserTarget(port, child, timeoutMs = 45000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (child && child.exitCode !== null) throw new Error('O navegador fechou antes de abrir a página.')
    try {
      const list = await browserTargets(port)
      const pages = list.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl)
      const page = pages.find((target) => /pathofexile\.com/.test(target.url)) || pages[0]
      if (page) return page
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error('O navegador não abriu a página de login.')
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'Erro ao executar no navegador.')
  }
  return result.result ? result.result.value : undefined
}

// O site cria POESESSID até para visitante anônimo, então o cookie não prova
// login. A prova é o link do perfil na página (só existe quando logado).
async function waitForLogin(client, timeoutMs = 4 * 60 * 1000) {
  const started = Date.now()
  let lastUrl = ''
  let lastLog = 0
  while (Date.now() - started < timeoutMs) {
    if (browserProcess && browserProcess.exitCode !== null) {
      throw new Error('O navegador foi fechado antes do login.')
    }
    let href = ''
    try { href = await evaluate(client, 'location.href') } catch {}
    if (href && href !== lastUrl) {
      lastUrl = href
      authLog('URL atual: ' + href)
    } else if (Date.now() - lastLog > 15000) {
      lastLog = Date.now()
      authLog('ainda aguardando login (URL: ' + (href || '?') + ')')
    }
    const account = await detectAccount(client)
    if (account) return account
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  authLog('timeout aguardando login sem detectar conta')
  return null
}

async function waitPageReady(client, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const href = await evaluate(client, 'location.href')
      const ready = await evaluate(client, 'document.readyState')
      if (href && (/pathofexile\.com/.test(href) || /poe\.ninja/.test(href)) && (ready === 'interactive' || ready === 'complete')) return true
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

// Wait for poe.ninja profile page to load character data dynamically
async function waitForNinjaProfileContent(client, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const text = await evaluate(client, 'document.body.innerText')
      // Check for character table content (Name, Level, etc.)
      if (text.includes('Name') && text.includes('Level') && text.includes('Dps') && text.includes('Build status')) {
        return true
      }
      // Check if it's a 404
      if (text.includes('That page did not exist') || text.includes('404')) {
        return false
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return false
}

async function detectAccount(client) {
  // 1) Tenta achar o link do perfil direto no DOM da página atual.
  try {
    const fromPage = await evaluate(client, `(() => {
      const links = document.querySelectorAll('a[href*="view-profile"]');
      for (const a of links) {
        const m = (a.getAttribute('href') || '').match(/view-profile\\/([^/?#]+)/);
        if (m) return decodeURIComponent(m[1]);
      }
      const m = location.href.match(/view-profile\\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : null;
    })()`)
    if (fromPage) { authLog('conta detectada no DOM: ' + fromPage); return fromPage }
  } catch (e) { authLog('detectAccount DOM falhou: ' + e.message) }

  // 2) Busca a home autenticada e procura o link do perfil no HTML.
  try {
    const fromHome = await evaluate(client, `fetch('/', { credentials: 'include' })
      .then((response) => response.text())
      .then((html) => {
        const m = html.match(/view-profile\\/([^"'?#<]+)/);
        return m ? decodeURIComponent(m[1]) : null;
      })`)
    if (fromHome) { authLog('conta detectada na home: ' + fromHome); return fromHome }
  } catch (e) { authLog('detectAccount fetch falhou: ' + e.message) }

  return null
}

async function pageFetch(client, url) {
  return evaluate(client, `fetch(${JSON.stringify(url)}, {
    credentials: 'include',
    headers: { accept: 'application/json' }
  }).then(async (response) => ({ status: response.status, text: await response.text() }))`)
}

// Fallback removido: navegar a aba até o endpoint quebrava o login (o site
// devolve HTML do Cloudflare) e levava minutos. O fetch autenticado basta.

function jsonHasContent(json) {
  if (json == null) return false
  if (Array.isArray(json)) return json.length > 0
  if (typeof json === 'object') {
    if (Array.isArray(json.characters) && json.characters.length > 0) return true
    if (Array.isArray(json.items) && json.items.length > 0) return true
    if (json.character && typeof json.character === 'object') return true
    return Object.keys(json).length > 0
  }
  return false
}

async function fetchFirstPage(client, urls) {
  const tried = []
  let firstEmpty = null
  for (const url of urls) {
    let result = null
    try { result = await pageFetch(client, url) } catch {}
    if (result && result.status === 200 && result.text) {
      try {
        const json = JSON.parse(result.text)
        if (jsonHasContent(json)) return json
        if (firstEmpty === null) firstEmpty = json
      } catch {}
    }
    tried.push(`${url} -> ${result?.status || 'erro'}`)
  }
  if (firstEmpty !== null) { authLog('Endpoints devolveram JSON vazio (sem conteúdo).'); return firstEmpty }
  authLog('Nenhum endpoint devolveu JSON: ' + tried.join(' | '))
  throw new Error(`A GGG não liberou os dados (${tried.join(' | ')}).`)
}

function normalizeCharacters(json) {
  const list = Array.isArray(json) ? json : (json.characters || [])
  return list
    .map((character) => ({
      name: character.name || '',
      level: Number(character.level) || 0,
      class: character.class || character.ascendancyClass || '',
      league: character.league || '',
      realm: character.realm || ''
    }))
    .filter((character) => character.name)
}

function normalizeItems(json) {
  const raw = Array.isArray(json) ? json : (json.items || json.character?.equipment || [])
  const modLine = (mod) => (typeof mod === 'string' ? mod : (mod && mod.description) || '')
  return raw
    .filter((item) => item && (item.inventoryId || item.name || item.typeLine))
    .map((item) => ({
      slot: item.inventoryId || 'Item',
      name: item.name || '',
      base: item.baseType || '',
      type: item.typeLine || '',
      icon: item.icon || '',
      properties: item.properties || [],
      mods: (item.explicitMods || []).map(modLine),
      implicit: (item.implicitMods || []).map(modLine)
    }))
}

function accountVariants(account) {
  const raw = String(account || '').trim()
  if (!raw) return []
  const variants = [raw]
  const hash = raw.replace(/-(\d+)$/, '#$1')
  if (hash !== raw) variants.push(hash)
  const dash = raw.replace(/#(\d+)$/, '-$1')
  if (dash !== raw) variants.push(dash)
  return variants.map(encodeURIComponent)
}

async function readCharacters(client, account) {
  const urls = []
  for (const acc of accountVariants(account)) {
    urls.push(
      `/character-window/get-characters?account=${acc}&realm=poe2`,
      `/character-window/get-characters?account=${acc}`,
      `/api/character-window/get-characters?account=${acc}&realm=poe2`,
      `/poe2/character-window/get-characters?account=${acc}`
    )
  }
  const json = await fetchFirstPage(client, urls)
  const characters = normalizeCharacters(json)
  authLog(`readCharacters: ${characters.length} personagem(ns) para ${account}`)
  return characters
}

async function readItems(client, account, character) {
  const chr = encodeURIComponent(character)
  const urls = []
  for (const acc of accountVariants(account)) {
    urls.push(
      `/character-window/get-items?account=${acc}&character=${chr}&realm=poe2`,
      `/character-window/get-items?account=${acc}&character=${chr}`,
      `/api/character-window/get-items?account=${acc}&character=${chr}&realm=poe2`,
      `/poe2/character-window/get-items?account=${acc}&character=${chr}`
    )
  }
  const json = await fetchFirstPage(client, urls)
  const items = normalizeItems(json)
  authLog(`readItems: ${items.length} item(ns) para ${character}`)
  return items
}

async function closeBrowser(client) {
  try {
    await Promise.race([
      client.send('Browser.close'),
      new Promise((resolve) => setTimeout(resolve, 3000))
    ])
  } catch {}
  try { client.close() } catch {}
  const child = browserProcess
  if (child && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 800))
    if (child.exitCode === null) killBrowser(child)
  }
}

async function withBrowser(startUrl, run) {
  const executable = findBrowserExecutable()
  if (!executable) {
    throw new Error('Não encontrei Edge nem Chrome neste PC. Instale um deles para fazer o login.')
  }
  const port = await freePort(9333)
  const profile = browserProfileDir()
  fs.mkdirSync(profile, { recursive: true })

  const child = spawn(executable, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    startUrl
  ], { stdio: 'ignore', windowsHide: false })
  browserProcess = child

  let client = null
  try {
    const target = await waitForBrowserTarget(port, child)
    client = createCdp(target.webSocketDebuggerUrl)
    await client.ready
    await client.send('Network.enable')
    if (!/pathofexile\.com/.test(target.url || '')) {
      await client.send('Page.navigate', { url: startUrl }).catch(() => {})
    }
    await waitPageReady(client)
    return await run(client)
  } finally {
    if (client) await closeBrowser(client)
    else killBrowser(child)
    if (browserProcess === child) browserProcess = null
  }
}

// ---------- bounds ----------

function defaultBounds() {
  const area = screen.getPrimaryDisplay().workArea
  const width = Math.min(DEFAULT_WIDTH, area.width - MARGIN * 2)
  const height = Math.min(DEFAULT_HEIGHT, area.height - MARGIN * 2)
  return {
    x: area.x + area.width - width - MARGIN,
    y: area.y + MARGIN,
    width,
    height
  }
}

function visibleOnSomeDisplay(bounds) {
  return screen.getAllDisplays().some(({ workArea }) => (
    bounds.x < workArea.x + workArea.width &&
    bounds.x + bounds.width > workArea.x &&
    bounds.y < workArea.y + workArea.height &&
    bounds.y + bounds.height > workArea.y
  ))
}

function loadBounds() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    const width = Math.min(Math.max(Number(saved.width) || DEFAULT_WIDTH, MIN_WIDTH), 900)
    const height = Math.min(Math.max(Number(saved.height) || DEFAULT_HEIGHT, MIN_HEIGHT), 1400)
    const bounds = { x: Number(saved.x), y: Number(saved.y), width, height }
    if (Number.isFinite(bounds.x) && Number.isFinite(bounds.y) && visibleOnSomeDisplay(bounds)) return bounds
  } catch {}
  return defaultBounds()
}

function saveBounds() {
  if (!win || win.isDestroyed()) return
  try {
    fs.writeFileSync(stateFile, JSON.stringify(win.getBounds()))
  } catch {}
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
}

function showOverlay(tab) {
  if (!win) return
  ensureVisibleBounds()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  if (tab) send('overlay:tab', tab)
}

// Se a janela foi salva num monitor que não existe mais (ou fora da tela),
// restaurar não mostra nada. Nesse caso volta para o canto padrão.
function ensureVisibleBounds() {
  if (!win || win.isDestroyed()) return
  try {
    if (!visibleOnSomeDisplay(win.getBounds())) win.setBounds(defaultBounds())
  } catch {}
}

function toggleOverlay() {
  if (win && win.isVisible() && !win.isMinimized()) win.hide()
  else showOverlay()
}

// Ícone na bandeja: o jeito de reabrir que funciona sempre, inclusive com o
// jogo em primeiro plano ou quando outro programa tomou o Alt+O.
function createTray() {
  if (tray) return
  try {
    let image = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'))
    if (image.isEmpty()) image = nativeImage.createEmpty()
    tray = new Tray(image)
  } catch (error) {
    shortcutLog('Falha ao criar ícone da bandeja: ' + error.message)
    return
  }
  tray.setToolTip('PoE2 Companion — clique para abrir o overlay')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir overlay', click: () => showOverlay() },
    { label: 'Esconder overlay', click: () => { if (win) win.hide() } },
    { type: 'separator' },
    { label: 'Mercado', click: () => showOverlay('market') },
    { label: 'Mapa', click: () => showOverlay('map') },
    { label: 'Campanha', click: () => showOverlay('campaign') },
    { type: 'separator' },
    { label: 'Sair do Companion', click: () => app.quit() }
  ]))
  tray.on('click', toggleOverlay)
  tray.on('double-click', () => showOverlay())
  shortcutLog('Ícone da bandeja criado.')
}

function createWindow() {
  win = new BrowserWindow({
    ...loadBounds(),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    title: 'PoE2 Companion Overlay',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })

  // 'screen-saver' mantém o painel acima de jogos em janela sem borda.
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setMenuBarVisibility(false)
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'))

  win.on('moved', saveBounds)
  win.on('resized', saveBounds)
  win.on('closed', () => { win = null })

  // Links do mercado abrem no navegador padrão, nunca dentro do overlay.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('file://')) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
  })
}

function registerShortcuts() {
  // Alt+O é o principal, mas o jogo (ou outro app) pode tomar o Alt+O.
  // Os dois alternativos garantem que sempre exista um atalho para voltar,
  // além do ícone na bandeja.
  const shortcuts = [
    ['Alt+O', toggleOverlay],
    ['Ctrl+Alt+O', toggleOverlay],
    ['Alt+Shift+O', toggleOverlay],
    ['Alt+1', () => showOverlay('market')],
    ['Alt+2', () => showOverlay('map')],
    ['Alt+3', () => showOverlay('campaign')]
  ]
  let registered = 0
  for (const [accelerator, handler] of shortcuts) {
    try {
      if (globalShortcut.register(accelerator, handler)) {
        registered++
        shortcutLog(`Atalho registrado: ${accelerator}`)
      } else {
        shortcutLog(`Atalho INDISPONÍVEL (outro programa usa): ${accelerator}`)
      }
    } catch (error) {
      shortcutLog(`Falha ao registrar ${accelerator}: ${error.message}`)
    }
  }
  shortcutLog(`Atalhos ativos: ${registered}/${shortcuts.length}. Use o ícone da bandeja se nenhum responder.`)
}

ipcMain.on('overlay:hide', () => { if (win) win.hide() })
ipcMain.on('overlay:min', () => { if (win) win.minimize() })
ipcMain.on('overlay:close', () => app.quit())
ipcMain.handle('overlay:info', () => ({ version: app.getVersion(), platform: process.platform }))

ipcMain.handle('auth:status', async () => {
  const saved = readAuthState()
  return { ok: true, loggedIn: Boolean(saved.loggedIn && saved.account), ...saved }
})

ipcMain.handle('auth:connect', async () => {
  if (authBusy) return { ok: false, error: 'O login já está aberto.' }
  authBusy = true
  try {
    return await withBrowser(LOGIN_URL, async (client) => {
      let account = await detectAccount(client)
      if (!account) account = await waitForLogin(client)
      if (!account) return { ok: true, loggedIn: false, needAccount: true }
      const characters = await readCharacters(client, account)
      writeAuthState({ loggedIn: true, account })
      return { ok: true, loggedIn: true, account, characters }
    })
  } catch (error) {
    return { ok: false, error: error.message }
  } finally {
    authBusy = false
  }
})

ipcMain.handle('auth:characters', async (_event, account) => {
  const acc = String(account || readAuthState().account || '').trim()
  if (!acc) return { ok: false, error: 'Informe o nome da conta.' }
  try {
    return await withBrowser(SITE_HOME, async (client) => {
      const detected = await detectAccount(client)
      if (!detected) throw new Error('Sessão expirada. Clique em "Entrar na Path of Exile" de novo.')
      const name = acc || detected
      const characters = await readCharacters(client, name)
      writeAuthState({ loggedIn: true, account: name })
      return { ok: true, account: name, characters }
    })
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

ipcMain.handle('auth:build', async (_event, payload) => {
  const account = String(payload?.account || readAuthState().account || '').trim()
  const character = String(payload?.character || readAuthState().character || '').trim()
  if (!account || !character) return { ok: false, error: 'Conta ou personagem não informado.' }
  try {
    return await withBrowser(SITE_HOME, async (client) => {
      const detected = await detectAccount(client)
      if (!detected) throw new Error('Sessão expirada. Clique em "Entrar na Path of Exile" de novo.')
      const items = await readItems(client, account, character)
      if (!items.length) throw new Error('O personagem não retornou itens legíveis.')
      writeAuthState({ loggedIn: true, account, character })
      return { ok: true, account, character, items }
    })
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

// ---------- poe.ninja character search/import via browser (CDP) ----------

const NINJA_LEAGUES = [
  { id: 'standard', name: 'Standard', url: 'standard', version: 'd5cab16a270639e0f76c53cdf309fbf4cb49df982c763c435bef1ae0f9b5ed20', snapshot: 'standard' },
  { id: 'forbidden-rites', name: 'Forbidden Rites', url: 'forbiddenrites', version: 'd2192fdfed86e882b7f878e93b5004c05abc83fb8ea42f5252e670b821a7a187', snapshot: 'forbidden-rites' },
  // Covens version/snapshot to be added when available
]

// Map league display names from profile page to NINJA_LEAGUES
const LEAGUE_NAME_MAP = {
  'standard': { id: 'standard', name: 'Standard' },
  'forbidden rites': { id: 'forbidden-rites', name: 'Forbidden Rites' },
  'forbiddenrites': { id: 'forbidden-rites', name: 'Forbidden Rites' },
  'runes of aldur': { id: 'runesofaldur', name: 'Runes of Aldur' },
  'runesofaldur': { id: 'runesofaldur', name: 'Runes of Aldur' },
}

async function ninjaSearchCharacters(name, accountHint) {
  const dashAccount = accountToDashFormat(accountHint)
  if (!dashAccount) {
    return { ok: true, results: [], error: 'Informe a conta (ex.: Quilocura-9075 ou Quilocura#9075) para buscar personagens.' }
  }

  // Fetch the profile page once (lists all leagues)
  const profileUrl = `https://poe.ninja/poe2/profile/${encodeURIComponent(dashAccount)}`
  const response = await withBrowser('https://poe.ninja/poe2/builds', async (client) => {
    await client.send('Page.navigate', { url: profileUrl })
    // Wait for dynamic content to load (character table)
    await waitForNinjaProfileContent(client)
    // Extract characters via DOM - more reliable than text parsing
    const chars = await evaluate(client, `(() => {
      const result = []
      const links = document.querySelectorAll('a[href*="/poe2/builds/"]')
      for (const link of links) {
        const href = link.getAttribute('href')
        const m = href.match(/\/poe2\/builds\/([^\/]+)\/character\/([^\/]+)\/([^\/]+)/)
        if (m) {
          const league = m[1]
          const account = m[2]
          const charName = m[3]
          // Get level/class from nearby text
          let level = 0
          let className = ''
          const parent = link.closest('tr, div, li, [class*="row"], [class*="item"]') || link.parentElement
          if (parent) {
            const ptext = parent.innerText
            const lv = ptext.match(/Level\s+(\d+)\s+(\w+(?:\s+\w+)?)/i)
            if (lv) {
              level = parseInt(lv[1], 10)
              className = lv[2]
            }
          }
          result.push({ league, account, name: charName, level, class: className, href })
        }
      }
      return result
    })()`)
    const bodyText = await evaluate(client, 'document.body.innerText')
    return { href: response.href, title: response.title, bodyText, chars }
  })

  if (!response || response.href.includes('404') || !response.bodyText) {
    return { ok: true, results: [], error: 'Perfil não encontrado no poe.ninja.' }
  }

  const allChars = response.chars || []
  
  const results = []
  for (const char of allChars) {
    // Filter by name if provided
    if (name && char.name.toLowerCase() !== name.toLowerCase()) continue
    
    // Find matching league info
    const leagueKey = char.league.toLowerCase().replace(/\s+/g, '')
    const leagueInfo = LEAGUE_NAME_MAP[leagueKey]
    const ninjaLeague = leagueInfo ? NINJA_LEAGUES.find(l => l.id === leagueInfo.id) : null
    
    if (ninjaLeague) {
      results.push({
        name: char.name,
        level: char.level,
        class: char.class || '',
        league: ninjaLeague.id,
        leagueName: ninjaLeague.name,
        version: ninjaLeague.version,
        snapshot: ninjaLeague.snapshot,
        account: dashAccount
      })
    }
  }
  
  return { ok: true, results }
}

function parseCharacterPage(text, league, searchName) {
  // Extract character info from the individual character page
  const lines = text.split('\n').map(l => l.trim()).filter(l => l)
  
  let name = searchName
  let level = 0
  let className = ''
  let ascendancy = ''
  let account = ''
  
  for (const line of lines) {
    const levelMatch = line.match(/Level\s+(\d+)\s+(\w+(?:\s+\w+)?)/i)
    if (levelMatch) {
      level = parseInt(levelMatch[1], 10)
      className = levelMatch[2]
    }
    const accountMatch = line.match(/([A-Za-z0-9_-]+#\d+)/)
    if (accountMatch) {
      account = accountMatch[1]
    }
  }
  
  if (level > 0) {
    return { name, level, class: className, ascendancy, account }
  }
  return null
}

// Convert account format from hash (Name#1234) to dash (Name-1234) for URLs
function accountToDashFormat(account) {
  if (!account) return ''
  return account.replace(/#(\d+)$/, '-$1')
}

async function ninjaImportCharacter({ league, version, snapshot, name, account }) {
  try {
    const charUrl = `https://poe.ninja/api/protected/characters/poe2/builds/${version}/character?account=${encodeURIComponent(account || '')}&name=${encodeURIComponent(name)}&overview=${encodeURIComponent(snapshot)}`
    const response = await withBrowser('https://poe.ninja/poe2/builds', async (client) => {
      const result = await evaluate(client, `fetch(${JSON.stringify(charUrl)}, {
        credentials: 'include',
        headers: { accept: 'application/json' }
      }).then(async (r) => {
        const text = await r.text()
        return { status: r.status, ct: r.headers.get('content-type'), len: text.length, body: text }
      })`)
      return result
    })
    if (!response || response.status !== 200 || !response.body) {
      throw new Error('Falha ao buscar personagem no poe.ninja (status ' + (response?.status || 'erro') + ')')
    }
    const data = JSON.parse(response.body)
    return { ok: true, data }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

ipcMain.handle('ninja:search', async (_event, payload) => {
  const name = payload?.name?.trim()
  const account = payload?.account?.trim()
  if (!name) return { ok: false, error: 'Nome do personagem vazio' }
  return await ninjaSearchCharacters(name, account)
})

ipcMain.handle('ninja:import', async (_event, payload) => {
  const { league, version, snapshot, name, account } = payload || {}
  if (!league || !version || !snapshot || !name) return { ok: false, error: 'Parâmetros incompletos' }
  return await ninjaImportCharacter({ league, version, snapshot, name, account })
})

ipcMain.handle('auth:logout', async () => {
  try {
    if (browserProcess) killBrowser(browserProcess)
    browserProcess = null
    await fs.promises.rm(browserProfileDir(), { recursive: true, force: true })
    try { fs.unlinkSync(authStateFile()) } catch {}
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => showOverlay())

  app.whenReady().then(() => {
    stateFile = path.join(app.getPath('userData'), 'overlay-window.json')
    startBundledAgent().catch((error) => console.error('[agent]', error.message))
    createWindow()
    createTray()
    registerShortcuts()

    if (smokeTest && win) {
      win.webContents.once('did-finish-load', () => {
        console.log('[smoke] overlay carregado')
        setTimeout(() => app.quit(), 500)
      })
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    if (tray) { try { tray.destroy() } catch {} tray = null }
    if (agent && !agent.killed) {
      try { agent.kill() } catch {}
    }
    if (browserProcess) killBrowser(browserProcess)
  })
}
