// DSH「手机 App 桥」—— 宿主这半边
//
// 只做一件事：把 DSH 里的**一个会话**接成一个聊天窗口。
//   手机发一句  → sessionController.prompt(...) 走 UI 同一条路，让它开一轮
//   它回一句    → session/event 里抓出来，推给手机（SSE）
//
// 不依赖任何第三方通道：插件自己起一个小 HTTP 服务（默认 0.0.0.0:7788），
// 页面由同一个服务发出去，手机浏览器打开就能聊。

import { createServer } from 'node:http'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, readdirSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { spawn } from 'node:child_process'
import { homedir, networkInterfaces } from 'node:os'
import { join, dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'
import QRCode from 'qrcode'

export const name = 'app-bridge'

/** 需要宿主提供：agents（判活）、sessions（清单 + flush）、sessionTitle（标题）、
 *  sessionController（真正用来发消息的那条路 —— 跟 UI 里打字发出去是同一条）。 */
export const inject = ['agents', 'sessions', 'sessionTitle', 'sessionController', 'workspaceRegistry', 'deepseekAccount']

const 家 = process.env.DSH_HOME || join(homedir(), '.dsh')
const 配置文件 = join(家, 'app-bridge-config.json')
const 页面文件 = join(dirname(fileURLToPath(import.meta.url)), 'pwa', 'index.html')

const 日志缓冲 = []

const 默认配置 = {
  端口: 7788,
  令牌: '',
  目标会话: '',
  免登录: false,
  置顶: [],
  // 控制台默认不展示电脑的真实网卡 IP/端口；二维码配对不依赖显示这段文字。
  显示局域网地址: false,
}

// ---------- 配置 ----------

function 归一化(原始) {
  const o = 原始 && typeof 原始 === 'object' && !Array.isArray(原始) ? 原始 : {}
  const 字 = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  const 数 = (v, d, 低, 高) => {
    const n = Math.round(Number(v))
    return Number.isFinite(n) ? Math.max(低, Math.min(n, 高)) : d
  }
  return {
    端口: 数(o.端口, 默认配置.端口, 1024, 65535),
    令牌: 字(o.令牌, ''),
    目标会话: 字(o.目标会话, ''),
    免登录: o.免登录 === true,
    置顶: Array.isArray(o.置顶) ? o.置顶.map(String) : [],
    显示局域网地址: o.显示局域网地址 === true,
  }
}

function 读配置() {
  try {
    if (!existsSync(配置文件)) return 写配置({ ...默认配置, 令牌: randomBytes(24).toString('hex') })
    return 归一化(JSON.parse(readFileSync(配置文件, 'utf8')))
  } catch (e) {
    return { ...默认配置 }
  }
}

function 写配置(配置) {
  try {
    if (!existsSync(家)) mkdirSync(家, { recursive: true })
    const 好 = 归一化(配置)
    if (!好.令牌) 好.令牌 = randomBytes(24).toString('hex')
    writeFileSync(配置文件, JSON.stringify(好, null, 2), 'utf8')
    return 好
  } catch (e) {
    return 配置
  }
}

// ---------- 手机 App 首次配对（像 DSH 控制台）：电脑 DSH 里显示二维码 / 随机 6 位码 ----------
const 配对文件 = join(家, 'chao-pairing.json')
let DeepSeek余额缓存 = null
let DeepSeek余额缓存时 = 0
const 私密图目录 = join(家, 'chao-private-images')
const 私密图清单 = join(家, 'chao-private-images.json')
function 新配对码() {
  return String(Math.floor(100000 + Math.random() * 900000))
}
function 造配对(旧) {
  const 现在 = Date.now()
  return {
    令牌: (旧 && typeof 旧.令牌 === 'string' && 旧.令牌.length >= 32) ? 旧.令牌 : randomBytes(32).toString('hex'),
    码: 新配对码(),
    码过期: 现在 + 15 * 60 * 1000,
    票据: 'pt_' + randomBytes(18).toString('hex'),
    票过期: 现在 + 5 * 60 * 1000,
    已配对: !!(旧 && 旧.已配对 === true),
    配对时间: (旧 && Number(旧.配对时间 || 0)) || 0,
    刷新于: 现在,
  }
}
function 读配对() {
  try {
    if (existsSync(配对文件)) {
      const o = JSON.parse(readFileSync(配对文件, 'utf8'))
      const 现 = Date.now()
      let 改 = false
      if (!o || typeof o !== 'object') return 写配对(造配对(null))
      if (typeof o.令牌 !== 'string' || o.令牌.length < 32) { o.令牌 = randomBytes(32).toString('hex'); 改 = true }
      if (!o.码 || 现 >= Number(o.码过期 || 0)) { o.码 = 新配对码(); o.码过期 = 现 + 15 * 60 * 1000; 改 = true }
      if (!o.票据 || 现 >= Number(o.票过期 || 0)) { o.票据 = 'pt_' + randomBytes(18).toString('hex'); o.票过期 = 现 + 5 * 60 * 1000; 改 = true }
      if (typeof o.已配对 !== 'boolean') { o.已配对 = false; 改 = true }
      if (改) 写配对(o)
      return o
    }
  } catch (e) {}
  return 写配对(造配对(null))
}
function 写配对(o) {
  try {
    if (!existsSync(家)) mkdirSync(家, { recursive: true })
    writeFileSync(配对文件, JSON.stringify(o, null, 2), 'utf8')
  } catch (e) {}
  return o
}
function 要换配对码(状, 强制) {
  if (强制 || !状.码 || Date.now() >= Number(状.码过期 || 0)) {
    状.码 = 新配对码()
    状.码过期 = Date.now() + 15 * 60 * 1000
  }
  if (强制 || !状.票据 || Date.now() >= Number(状.票过期 || 0)) {
    状.票据 = 'pt_' + randomBytes(18).toString('hex')
    状.票过期 = Date.now() + 5 * 60 * 1000
  }
  return 写配对(状)
}
function 本机来的(req) {
  const a = String((req.socket && req.socket.remoteAddress) || '')
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}
function 配对地址() {
  const 出 = []
  try {
    const 端口 = String(process.env.CHAO_APP_PORT || 7790)
    const 表 = networkInterfaces()
    const 实网 = []
    const 兜底 = []
    for (const k of Object.keys(表)) {
      // 排除常见虚拟网卡（WSL/Hyper-V/VMware/Docker/组网/VPN），避免二维码把手机引到不可达的虚拟地址
      const 虚拟 = /(vethernet|vmware|virtualbox|hyper-v|wsl|docker|loopback|tailscale|zerotier|easy.?tier|mihomo|clash|sing-box|xray|wintun|wireguard|vpn|tun\d|tap\d|utun|wg\d)/i.test(k)
      for (const a of (表[k] || [])) {
        if (!a || !(a.family === 'IPv4' || Number(a.family) === 4) || a.internal || !a.address) continue
        const ip = String(a.address)
        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || ip.indexOf('169.254.') === 0 || ip.indexOf('127.') === 0) continue
        const 段 = ip.split('.').map(Number)
        let 顺 = 40
        if (段[0] === 192 && 段[1] === 168) 顺 = 0
        else if (段[0] === 10) 顺 = 10
        else if (段[0] === 172 && 段[1] >= 16 && 段[1] <= 31) 顺 = 20
        const u = 'http://' + ip + ':' + 端口
        const 列 = 虚拟 ? 兜底 : 实网
        if (!列.some((x) => x.u === u)) 列.push({ u, 顺 })
      }
    }
    const 候选 = (实网.length > 0 ? 实网 : 兜底).sort((a, b) => a.顺 - b.顺)
    for (const x of 候选) 出.push(x.u)
  } catch (e) {}
  // 只给电脑当前真实网卡的地址（192.168 优先，其次 10.x / 172.16-31 / 其它），不再写死 EasyTier 或任何固定 IP
  return 出
}
function 配对二维码内容(状) {
  const 址 = 配对地址()
  if (址.length === 0) return ''
  const 参 = ['b=' + encodeURIComponent(址[0]), 'k=' + encodeURIComponent(状.票据), 'v=' + Date.now()]
  for (let i = 1; i < 址.length; i++) 参.push('c=' + encodeURIComponent(址[i]))
  return 'chaopair://pair?' + 参.join('&')
}
function 配对面板HTML() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>溯忘鱼生 · 电脑配对</title>' +
    '<style>body{margin:0;background:#0d0e12;color:#eef3fb;font-family:system-ui,"Microsoft YaHei",sans-serif}.wrap{max-width:680px;margin:0 auto;padding:28px 20px}.card{background:#171b24;border:1px solid #303746;border-radius:22px;padding:22px;margin:14px 0}.brand{font-size:25px;font-weight:800}.sub{color:#96a2b5;font-size:13px;margin-top:6px}.code{font-size:46px;font-weight:800;letter-spacing:10px;color:#8fd3ff;padding:12px 0}.row{display:flex;gap:24px;flex-wrap:wrap;align-items:center}.qr{background:#fff;border-radius:18px;padding:10px;width:248px;height:248px;display:flex;align-items:center;justify-content:center}.qr svg{width:228px;height:228px}.pill{display:inline-block;padding:4px 10px;border-radius:999px;background:#1f3b82f6;color:#9ec5ff;font-size:12px}.addr{font-family:monospace;color:#a7d5ff;margin-top:6px}.hint{color:#8b97a9;font-size:12.5px;line-height:1.8}.btn{border:0;border-radius:16px;padding:10px 16px;background:#2f6bff;color:white;font-size:14px;cursor:pointer}.ok{color:#7fe0b1}</style></head><body><div class="wrap"><div class="brand">溯忘鱼生 <span style="color:#8fd3ff">·</span> 连接电脑</div><div class="sub">电脑 DSH 配对插件已启动。手机 App 第一次打开时，扫码或输入下面的随机验证码。</div>' +
    '<div class="card"><div class="row"><div id="qr" class="qr">加载二维码…</div><div style="flex:1;min-width:220px"><div class="pill">6 位随机配对码</div><div id="code" class="code">------</div><div id="left" class="hint">正在读取…</div><div style="margin-top:12px"><button class="btn" onclick="refresh()">换一个新码 / 刷新二维码</button></div><div id="state" class="hint" style="margin-top:12px"></div></div></div></div>' +
    '<div class="card"><div style="font-weight:700;margin-bottom:8px">手机扫码</div><div class="hint">打开手机 App「溯忘鱼生」首次配对页，点扫码。二维码里是 5 分钟有效的一次性票据，用掉即焚；长期令牌不会显示在二维码里。</div></div>' +
    '<div class="card"><div style="font-weight:700;margin-bottom:8px">手动输入验证码</div><div class="hint">扫码会自动带入这台电脑的地址。使用 6 位验证码时，请在手机上同时填写这台电脑当前局域网或公网地址；控制台默认不展示原始地址。</div><div id="addrs" class="addr"></div></div>' +
    '<div class="card"><div class="hint">这个页面只允许在电脑本机打开；手机端不能读取这里的状态，只能拿验证码或一次性票据来兑换。关闭 DSH 后配对服务随之停止。</div></div></div>' +
    '<script>let t=0;function draw(s){document.getElementById("qr").innerHTML=s.qr||"二维码生成失败";document.getElementById("code").textContent=s.code||"------";let a=s.addrs||[];document.getElementById("addrs").textContent=a.length?a.join("  ·  "):"地址已隐藏；扫码配对不受影响。";document.getElementById("state").innerHTML=s.paired?("手机已配对 <span class=ok>✓</span>"+(s.pairedAt?" · "+new Date(s.pairedAt).toLocaleString():"")+"<br>重新配对会继续使用同一长期访问令牌。发行手机=这件电脑的凭据请妥善保管。"):"还没有手机完成配对";t=s.left||0}async function tick(){try{let r=await fetch("api/pair/panel-state",{cache:"no-store"});draw(await r.json())}catch(e){}if(t>0)t--}async function refresh(){await fetch("api/pair/newcode",{method:"POST",body:"{}"});tick()}tick();setInterval(tick,1000);</script></body></html>'
}

// ---------- 小工具 ----------

const 正文 = (message) => {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

const 短 = (s, n = 60) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : t.slice(0, n) + '…'
}

function 回(res, 码, 对象, 类型 = 'application/json; charset=utf-8') {
  const 体 = 类型.startsWith('application/json') ? JSON.stringify(对象) : String(对象)
  res.writeHead(码, { 'content-type': 类型, 'cache-control': 'no-store', 'access-control-allow-origin': '*' })
  res.end(体)
}

function 读体(req) {
  return new Promise((完成) => {
    const 块们 = []
    let 总 = 0
    req.on('data', (块) => {
      总 += 块.length
      if (总 > 16 * 1024 * 1024) {
        try {
          req.destroy()
        } catch (e) {}
        return
      }
      块们.push(块)
    })
    req.on('end', () => {
      try {
        const 文 = Buffer.concat(块们).toString('utf8')
        完成(JSON.parse(文 || '{}'))
      } catch (e) {
        完成({})
      }
    })
    req.on('error', () => 完成({}))
  })
}

// ---------- 插件主体 ----------

export function apply(ctx) {
  const 日志 = (文) => {
    try {
      ctx.logger?.info?.(`app-bridge: ${文}`)
    } catch (e) {}
  }

  let 配置 = 读配置()
  /** 每条 SSE 连接 */
  const 订阅者 = new Set()
  /** 每个会话这一轮攒到的最新一句：键 = 会话 id */
  const 本轮 = new Map()
  let 服务 = null
  let 实际端口 = 0

  // ---------- 会话头像 ----------
  const 头像目录 = join(家, 'app-bridge-avatars')
  const 头像文件 = (id) => join(头像目录, String(id).replace(/[^a-zA-Z0-9_-]/g, '') + '.img')
  const 有头像 = (id) => {
    try {
      return existsSync(头像文件(id))
    } catch (e) {
      return false
    }
  }

  const ASR脚本 = join(dirname(fileURLToPath(import.meta.url)), 'asr_daemon.py')
  const ASR解释器 = 配置.ASR解释器 || process.env.DSH_ASR_PYTHON || 'python'
  const 临时目录 = join(家, 'app-bridge-tmp')
  let asr进程 = null
  let asr缓冲 = ''
  let asr就绪 = false
  let asr排队 = []   // 等待中的 {路径, 完成}
  let asr忙 = false

  const asr收行 = (行) => {
    let o = null
    try {
      o = JSON.parse(行)
    } catch (e) {
      return
    }
    if (o && o.ready !== undefined) {
      asr就绪 = !!o.ready
      if (!asr就绪) {
        日志('ASR 起不来：' + (o.error || ''))
        冲洗()
      } else {
        日志('ASR 就绪')
        跑下一个()
      }
      return
    }
    const 项 = asr排队.shift()
    asr忙 = false
    if (项) {
      try {
        项.完成(o && o.ok ? String(o.text || '') : '')
      } catch (e) {}
    }
    跑下一个()
  }

  const 冲洗 = () => {
    while (asr排队.length) {
      const 项 = asr排队.shift()
      try {
        项.完成('')
      } catch (e) {}
    }
  }

  const 起ASR = () => {
    if (asr进程) return
    try {
      asr进程 = spawn(ASR解释器, [ASR脚本], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
      asr缓冲 = ''
      asr就绪 = false
      asr进程.stdout.setEncoding('utf8')
      asr进程.stdout.on('data', (块) => {
        asr缓冲 += 块
        let i
        while ((i = asr缓冲.indexOf('\n')) >= 0) {
          const 行 = asr缓冲.slice(0, i).trim()
          asr缓冲 = asr缓冲.slice(i + 1)
          if (行) asr收行(行)
        }
      })
      asr进程.stderr.setEncoding('utf8')
      asr进程.stderr.on('data', () => {})
      asr进程.on('exit', () => {
        asr进程 = null
        asr就绪 = false
        冲洗()
      })
      asr进程.on('error', () => {
        asr进程 = null
        asr就绪 = false
        冲洗()
      })
      日志('ASR 进程已拉起，正在加载模型（第一次要二十多秒）')
    } catch (e) {
      asr进程 = null
      日志('ASR 起不来：' + String((e && e.message) || e))
    }
  }

  const 跑下一个 = () => {
    if (asr忙 || !asr排队.length || !asr进程 || !asr就绪) return
    const 项 = asr排队[0]
    asr忙 = true
    try {
      asr进程.stdin.write(项.路径 + '\n')
    } catch (e) {
      asr忙 = false
      asr排队.shift()
      项.完成('')
    }
  }

  /** 把一个音频文件交给 ASR，回调文字（失败给空串） */
  const 识别 = (路径, 完成) => {
    起ASR()
    asr排队.push({ 路径, 完成 })
    跑下一个()
  }


  const 广播 = (对象) => {
    const 报文 = `data: ${JSON.stringify(对象)}\n\n`
    for (const res of 订阅者) {
      try {
        res.write(报文)
      } catch (e) {
        try {
          res.end()
        } catch (e2) {}
        订阅者.delete(res)
      }
    }
  }

  /** sessionId → 工作区路径（读 DSH 自己的 workspace.json） */
  const 工作区表 = () => {
    const 表 = new Map()
    try {
      const j = JSON.parse(readFileSync(join(家, 'storages', 'workspace.json'), 'utf8'))
      const ws = (j && j.tables && j.tables.workspaces) || {}
      for (const k of Object.keys(ws)) {
        const w = ws[k] || {}
        const 名 = String(w.path || w.title || '')
        for (const sid of (w.sessionIds || [])) 表.set(String(sid), 名)
      }
    } catch (e) {}
    return 表
  };

  /** 会话清单（归档的不列） */
  const 会话清单 = () => {
    const 出 = []
    try {
      const 归档 = new Set()
      try {
        const 登记 = ctx.workspaceRegistry || ctx.get('workspaceRegistry')
        for (const x of (登记 && 登记.archivedSessionIds) || []) 归档.add(String(x))
      } catch (e) {}
      const 会话服务 = ctx.get('sessions')
      const 标题服务 = ctx.get('sessionTitle')
      const 目录表 = 工作区表()
      if (会话服务 && typeof 会话服务.list === 'function') {
        for (const s of 会话服务.list()) {
          if (归档.has(String(s.id))) continue
          let 标题 = ''
          try {
            const 快照 = 标题服务 && typeof 标题服务.get === 'function' ? 标题服务.get(s) : undefined
            标题 = 快照 && 快照.title ? String(快照.title) : ''
          } catch (e) {}
          // 工作区（按 cwd 分组用）
          let 目录 = ''
          try {
            目录 = String(s.cwd || (s.meta && s.meta.cwd) || 目录表.get(String(s.id)) || '')
          } catch (e) {}
          // 最后活动时间：拿会话日志文件的修改时间，最准
          let 最后 = 0
          try {
            const 文件 = 找会话文件(String(s.id))
            if (文件) 最后 = statSync(文件).mtimeMs
          } catch (e) {}
          let 活 = false
          let 在干 = false
          try {
            const 这代理 = 找agent(String(s.id))
            活 = !!这代理
            // agent.status === 'running'：正在思考 / 调工具 / 回复，手机好友列表显示蓝点
            在干 = !!(这代理 && 这代理.status === 'running')
          } catch (e) {}
          出.push({
            id: String(s.id),
            title: 标题 || '(未命名会话)',
            avatar: 有头像(String(s.id)),
            alive: 活,
            working: 在干,
            lastAt: 最后 || 0,
            cwd: 目录,
            pinned: (配置.置顶 || []).indexOf(String(s.id)) >= 0,
          })
        }
      }
    } catch (e) {}
    出.sort((a, b) => {
      const pa = a.pinned ? 1 : 0
      const pb = b.pinned ? 1 : 0
      if (pa !== pb) return pb - pa
      return (b.lastAt || 0) - (a.lastAt || 0)
    })
    return 出
  }

  /** 拿活着的 agent：带 / 不带 `session-` 前缀两个方向都试 */
  const 找agent = (id) => {
    const 原 = String(id ?? '').trim()
    if (!原) return undefined
    const 候选 = [原]
    if (原.startsWith('session-')) 候选.push(原.slice('session-'.length))
    else 候选.push('session-' + 原)
    for (const 一个 of 候选) {
      try {
        const a = ctx.agents.get(一个)
        if (a !== undefined) return a
      } catch (e) {}
    }
    return undefined
  }

  const 目标id = () => {
    if (配置.目标会话) return 配置.目标会话
    const 清单 = 会话清单()
    return 清单.length ? 清单[0].id : ''
  }

  /** 这个会话最近的消息：直接读会话日志文件（只读，不改任何东西） */
  const 历史缓存 = new Map()
  const 找会话文件 = (id) => {
    const 基 = join(家, 'sessions')
    try {
      for (const ws of readdirSync(基)) {
        const p = join(基, ws, id, 'session.v4.jsonl.zstd')
        if (existsSync(p)) return p
      }
    } catch (e) {}
    return ''
  }

  /** 解多帧 zstd 拿行（DSH 的日志是一帧一帧追加的） */
  const 读会话行 = (路径) => {
    let st = null
    try {
      st = statSync(路径)
    } catch (e) {
      return []
    }
    const 缓存 = 历史缓存.get(路径)
    if (缓存 && 缓存.大小 === st.size && 缓存.时间 === st.mtimeMs) return 缓存.行
    let 行 = []
    try {
      const buf = readFileSync(路径)
      const M = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      const 起点 = []
      let i = 0
      while (i < buf.length - 4) {
        const k = buf.indexOf(M, i)
        if (k < 0) break
        起点.push(k)
        i = k + 4
      }
      起点.push(buf.length)
      let 文 = ''
      for (let n = 0; n < 起点.length - 1; n++) {
        try {
          文 += zstdDecompressSync(buf.subarray(起点[n], 起点[n + 1])).toString('utf8')
        } catch (e) {}
      }
      行 = 文.split('\n').filter((x) => x.trim())
    } catch (e) {
      行 = []
    }
    历史缓存.set(路径, { 大小: st.size, 时间: st.mtimeMs, 行 })
    return 行
  }

  const 历史 = (id) => {
    const 出 = []
    try {
      const 文件 = 找会话文件(id)
      if (!文件) return 出
      const 行 = 读会话行(文件)
      for (const l of 行) {
        let o = null
        try {
          o = JSON.parse(l)
        } catch (e) {
          continue
        }
        if (!o || (o.type !== 'user/message' && o.type !== 'assistant/message')) continue
        const d = o.data || {}
        const m = d.message || d
        let 文 = ''
        let 图 = ''
        if (Array.isArray(m.content)) {
          文 = m.content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
          // 图片块：可能是内联 data，也可能只是一个 attachment 引用
          for (const b of m.content) {
            if (!b || b.type !== 'image') continue
            if (typeof b.data === 'string' && b.data.length > 0) {
              if (b.data.length > 2 * 1024 * 1024) break
              图 = 'data:' + (b.mediaType || 'image/jpeg') + ';base64,' + b.data
              break
            }
            const 附 = b.attachment
            if (附 && 附.attachmentId) {
              图 = '/api/attachment?id=' + encodeURIComponent(String(附.attachmentId))
              break
            }
          }
        } else if (typeof m.content === 'string') {
          文 = m.content
        }
        // 只留真人对话；系统注入的一律不显示（时间、运行环境、人设、技能表、定时任务…）
        const 来源 = String((m.source && m.source.kind) || '')
        const 系统注入 = new Set([
          'time-context', 'runtime-context', 'speak-up',
          'agent-instructions', 'skill-catalog', 'goal', 'compact-checkpoint',
          'user-approval', 'schedule', 'tool-jobs', 'tool-goal', 'system-reminder',
          'agent-preset', 'workspace', 'app-bridge-echo',
        ])
        if (系统注入.has(来源)) continue
        文 = String(文 || '').trim()
        if (!文 && !图) continue
        // 太长的（工具输出）截一下
        if (文.length > 4000) 文 = 文.slice(0, 4000) + '…'
        const 条 = { role: o.type === 'user/message' ? 'user' : 'assistant', text: 文 }
        if (图) 条.image = 图
        出.push(条)
      }
    } catch (e) {}
    return 出.slice(-40)
  }

  /**
   * 通知用：只数「已经收尾的轮次里真正给用户看的回复」，文本也只在 turn/end 完成时才更新。
   * 以前把每个 assistant/message（思考步骤、工具调用步骤）都算一条，一长串过程里条数一直涨、
   * 文本却还是上一条旧回复，手机后台就会一遍遍通知同一条最后消息。
   */
  const 统计 = (id) => {
    let 条数 = 0
    let 文本 = ''
    let 本轮文 = ''
    let 本轮有文 = false
    try {
      const 文件 = 找会话文件(id)
      if (!文件) return { 条数, 文本 }
      const 行 = 读会话行(文件)
      for (const l of 行) {
        let o = null
        try {
          o = JSON.parse(l)
        } catch (e) {
          continue
        }
        if (!o) continue
        if (o.type === 'turn/start') {
          本轮文 = ''
          本轮有文 = false
          continue
        }
        if (o.type === 'assistant/message') {
          const d = o.data || {}
          const m = d.message || d
          const 来源 = String((m.source && m.source.kind) || '')
          if (来源 === 'app-bridge-echo') continue
          const 文 = 正文(m).trim()
          if (文) {
            本轮文 = 文
            本轮有文 = true
          }
          continue
        }
        if (o.type === 'turn/end') {
          const d = o.data || {}
          const 原因 = d.reason && d.reason.kind ? String(d.reason.kind) : 'completed'
          if (原因 === 'completed' && 本轮有文 && 本轮文) {
            条数++
            文本 = 本轮文
          }
          本轮文 = ''
          本轮有文 = false
        }
      }
    } catch (e) {}
    return { 条数, 文本: 文本.slice(0, 400) }
  }

  const 鉴权 = (req, url) => {
    if (配置.免登录) return true
    const 带 = String(url.searchParams.get('t') || req.headers['x-app-token'] || '')
    return 带.length > 0 && 带 === 配置.令牌
  }

  // 2026-12-20：向用户提问。正在等回答的问题：callId -> { session, callId, questions, at, resolve, reject }
  const 待问 = new Map()
  const 题调试 = []
  const 记题调 = (msg) => {
    try {
      题调试.push(new Date().toISOString() + ' ' + String(msg))
      while (题调试.length > 120) 题调试.shift()
    } catch (e) {}
  }

  // ---------- HTTP ----------

  const 处理 = async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const 路径 = url.pathname.replace(/\/+$/, '') || '/'

    if (路径 === '/' || 路径 === '/index.html') {
      try {
        const 页 = readFileSync(页面文件, 'utf8')
        回(res, 200, 页, 'text/html; charset=utf-8')
      } catch (e) {
        回(res, 500, { ok: false, 说: '页面文件丢了：' + 页面文件 })
      }
      return
    }

    // 电脑 DSH 里的配对面板：只许电脑本机打开，手机不能来这里偷看验证码
    if (路径 === '/pair' && req.method === 'GET') {
      if (!本机来的(req)) return 回(res, 403, { ok: false, 说: '配对面板只允许在电脑本机打开' })
      return 回(res, 200, 配对面板HTML(), 'text/html; charset=utf-8')
    }
    if (路径 === '/api/pair/panel-state' && req.method === 'GET') {
      if (!本机来的(req) && !鉴权(req, url)) return 回(res, 403, { ok: false, 说: '只允许电脑本机' })
      const 状 = 读配对()
      const 内容 = 配对二维码内容(状)
      let 图 = ''
      try { if (内容) 图 = await QRCode.toString(内容, { type: 'svg', width: 228, margin: 0, errorCorrectionLevel: 'M' }) } catch (e) {}
      return 回(res, 200, { ok: true, code: 状.码, left: Math.max(0, Math.floor((Number(状.码过期) - Date.now()) / 1000)), qr: 图, paired: 状.已配对 === true, pairedAt: 状.配对时间 || 0, addrs: 读配置().显示局域网地址 === true ? 配对地址() : [] })
    }
    if (路径 === '/api/pair/newcode' && req.method === 'POST') {
      if (!本机来的(req) && !鉴权(req, url)) return 回(res, 403, { ok: false, 说: '只允许电脑本机' })
      const 状 = 要换配对码(读配对(), true)
      return 回(res, 200, { ok: true, code: 状.码 })
    }
    if (路径 === '/api/pair/claim-code' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 码 = String(体.code || '').replace(/\s+/g, '')
      const 状 = 读配对()
      if (!状.码 || Date.now() >= Number(状.码过期 || 0) || 码.length !== 6 || 码 !== String(状.码)) {
        return 回(res, 403, { ok: false, 说: '验证码不对或已过期，请看电脑上的新码' })
      }
      状.已配对 = true
      状.配对时间 = Date.now()
      状.码 = 新配对码()
      状.码过期 = Date.now() + 15 * 60 * 1000
      状.票据 = 'pt_' + randomBytes(18).toString('hex')
      状.票过期 = Date.now() + 5 * 60 * 1000
      写配对(状)
      return 回(res, 200, { ok: true, token: 状.令牌, pairedAt: 状.配对时间 })
    }
    if (路径 === '/api/pair/claim-ticket' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 票 = String(体.ticket || '')
      const 状 = 读配对()
      if (!状.票据 || Date.now() >= Number(状.票过期 || 0) || 票.length < 16 || 票 !== String(状.票据)) {
        return 回(res, 403, { ok: false, 说: '二维码票据无效或已过期，请在电脑上刷新二维码' })
      }
      状.已配对 = true
      状.配对时间 = Date.now()
      状.码 = 新配对码()
      状.码过期 = Date.now() + 15 * 60 * 1000
      状.票据 = 'pt_' + randomBytes(18).toString('hex')
      状.票过期 = Date.now() + 5 * 60 * 1000
      写配对(状)
      return 回(res, 200, { ok: true, token: 状.令牌, pairedAt: 状.配对时间 })
    }

    // 配对状态诊断：只返回是否已配对/有效期，不泄露码和令牌
    if (路径 === '/api/pair/status' && req.method === 'GET') {
      const 状 = 读配对()
      return 回(res, 200, { ok: true, paired: 状.已配对 === true, addresses: 读配置().显示局域网地址 === true ? 配对地址() : [] })
    }

    // 小隐私模式：本机生图工具把文件投到桥，桥复制到 App 私有目录；图片不进入 DSH 会话/日志。
    if (路径 === '/api/private/image' && req.method === 'POST') {
      if (!本机来的(req)) return 回(res, 403, { ok: false, 说: '只允许本机工具投递私密图片' })
      const 体 = await 读体(req)
      const 源 = String(体.path || '').trim()
      const 会话 = String(体.session || '')
      const 说 = String(体.caption || '')
      if (!源 || !existsSync(源)) return 回(res, 400, { ok: false, 说: '图片文件不存在' })
      try {
        const st = statSync(源)
        if (!st.isFile() || st.size < 50 || st.size > 40 * 1024 * 1024) return 回(res, 400, { ok: false, 说: '不是图片或文件太大' })
        const 原扩展 = /\.png$/i.test(源) ? '.png' : (/\.webp$/i.test(源) ? '.webp' : (/\.gif$/i.test(源) ? '.gif' : '.jpg'))
        if (!existsSync(私密图目录)) mkdirSync(私密图目录, { recursive: true })
        const id = 'pv_' + Date.now() + '_' + randomBytes(4).toString('hex')
        const 目标 = join(私密图目录, id + 原扩展)
        writeFileSync(目标, readFileSync(源))
        let 表 = []
        try { const o = JSON.parse(readFileSync(私密图清单, 'utf8')); if (Array.isArray(o)) 表 = o } catch (e) {}
        const 项 = { id, session: 会话, file: 目标, at: Date.now(), 说 }
        表.push(项)
        writeFileSync(私密图清单, JSON.stringify(表.slice(-2000), null, 1), 'utf8')
        return 回(res, 200, { ok: true, id, at: 项.at })
      } catch (e) {
        return 回(res, 500, { ok: false, 说: '私密图片保存失败：' + String((e && e.message) || e) })
      }
    }
    if (路径 === '/api/private/image/delete' && req.method === 'POST') {
      if (!鉴权(req, url) && !本机来的(req)) return 回(res, 401, { ok: false, 说: '令牌不对' })
      const 体 = await 读体(req)
      const 要删 = new Set((Array.isArray(体.ids) ? 体.ids : []).map(String))
      let 表 = []
      try { const o = JSON.parse(readFileSync(私密图清单, 'utf8')); if (Array.isArray(o)) 表 = o } catch (e) {}
      let 删数 = 0
      const 剩 = []
      for (const x of 表) {
        if (x && 要删.has(String(x.id))) {
          删数++
          try { if (x.file && existsSync(x.file)) unlinkSync(x.file) } catch (e) {}
        } else 剩.push(x)
      }
      try { writeFileSync(私密图清单, JSON.stringify(剩, null, 1), 'utf8') } catch (e) {}
      return 回(res, 200, { ok: true, deleted: 删数 })
    }
    if (路径 === '/api/private/images' && req.method === 'GET') {
      if (!鉴权(req, url)) return 回(res, 401, { ok: false, 说: '令牌不对' })
      const 会话 = String(url.searchParams.get('session') || '')
      let 表 = []
      try { const o = JSON.parse(readFileSync(私密图清单, 'utf8')); if (Array.isArray(o)) 表 = o } catch (e) {}
      const 出 = 表.filter((x) => x && x.id && (!会话 || String(x.session || '') === 会话)).map((x) => ({ id: x.id, url: '/api/private/image/' + encodeURIComponent(x.id), at: Number(x.at || 0), caption: x.说 || '' }))
      return 回(res, 200, { ok: true, images: 出.reverse() })
    }
    if (路径.indexOf('/api/private/image/') === 0 && req.method === 'GET') {
      const id = decodeURIComponent(路径.substring('/api/private/image/'.length))
      let 表 = []
      try { const o = JSON.parse(readFileSync(私密图清单, 'utf8')); if (Array.isArray(o)) 表 = o } catch (e) {}
      const 项 = 表.find((x) => x && x.id === id)
      if (!项 || !项.file || !existsSync(项.file)) return 回(res, 404, { ok: false, 说: '图片不存在' })
      const 类 = /\.png$/i.test(项.file) ? 'image/png' : (/\.webp$/i.test(项.file) ? 'image/webp' : (/\.gif$/i.test(项.file) ? 'image/gif' : 'image/jpeg'))
      const buf = readFileSync(项.file)
      res.writeHead(200, { 'Content-Type': 类, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
      return res.end(buf)
    }

    if (!鉴权(req, url)) {
      回(res, 401, { ok: false, 说: '令牌不对' })
      return
    }

    // 归档会话 ID（给服务端扫描历史会话时排除归档）
    if (路径 === '/api/archived-sessions' && req.method === 'GET') {
      let ids = []
      try {
        const 登记 = ctx.get('workspaceRegistry') || ctx.workspaceRegistry
        ids = Array.from((登记 && 登记.archivedSessionIds) || []).map(String)
      } catch (e) {}
      return 回(res, 200, { ok: true, ids })
    }

    // 2026-12-21：App 设置页显示 DSH 的 DeepSeek 钱包余额。直接读 DSH 账户服务的 getBalance（不碰 token/资料）。
    if (路径 === '/api/deepseek-balance' && req.method === 'GET') {
      try {
        if (DeepSeek余额缓存 && Date.now() - DeepSeek余额缓存时 < 60000) return 回(res, 200, DeepSeek余额缓存)
        const 账户 = ctx.get('deepseekAccount')
        if (!账户 || typeof 账户.getBalance !== 'function') return 回(res, 200, { ok: false, 状态: 'unavailable', 说: 'DSH 账户服务还没就绪' })
        const 元 = { version: '0.3.0-rc.4', locale: 'zh-CN', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }
        const r = await 账户.getBalance(元)
        if (r === null || r === undefined) return 回(res, 200, { ok: true, 状态: 'signed_out', 钱包: [], 赠送钱包: [], 拉取时间: Date.now() })
        if (r.status !== 'ready') return 回(res, 200, { ok: false, 状态: 'failed', 说: '余额暂时查不到（可能登录已过期或网络失败）', 拉取时间: Date.now() })
        const 好 = { ok: true, 状态: 'ready', 钱包: Array.isArray(r.value) ? r.value : [], 赠送钱包: Array.isArray(r.bonusWallets) ? r.bonusWallets : [], 拉取时间: Date.now() }
        DeepSeek余额缓存 = 好
        DeepSeek余额缓存时 = Date.now()
        return 回(res, 200, 好)
      } catch (e) {
        return 回(res, 200, { ok: false, 状态: 'failed', 说: '余额查询失败：' + String((e && e.message) || e).slice(0, 120), 拉取时间: Date.now() })
      }
    }

    // 2026-12-20：手机输入条的模型选择器。列模型/档位，改当前会话模型（走官方 sessionController.selectModel）
    if (路径 === '/api/models' && req.method === 'GET') {
      try {
        const 控 = ctx.get('modelController')
        const 目 = await 控.catalog()
        let 选 = null
        try {
          const 代理 = ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(目标id()) : null
          if (代理 && 代理.model && typeof 代理.model.current === 'function') 选 = 代理.model.current() || null
        } catch (e) {}
        if (!选 && 目 && 目.default) 选 = 目.default
        const 组 = ((目 && 目.groups) || []).map((g) => ({
          id: g.id,
          name: g.name,
          models: (g.models || []).map((m) => ({
            id: m.id,
            name: m.name,
            reasoning: m.reasoning ? {
              defaultEffort: m.reasoning.defaultEffort || '',
              efforts: (m.reasoning.efforts || []).map((x) => ({ id: x.id, name: x.name })),
            } : null,
          })),
        }))
        回(res, 200, { ok: true, groups: 组, default: (目 && 目.default) || null, selected: 选 })
      } catch (e) {
        回(res, 500, { ok: false, 说: String((e && e.message) || e) })
      }
      return
    }

    if (路径 === '/api/select-model' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 会话 = String(体.session || 目标id())
      const provider = String(体.provider || '')
      const model = String(体.model || '')
      const 档 = String(体.reasoningEffort || '')
      try {
        const 控 = ctx.get('sessionController')
        if (!控 || typeof 控.selectModel !== 'function') {
          回(res, 503, { ok: false, 说: '拿不到 selectModel' })
          return
        }
        const 请求 = { sessionId: 会话, provider, model }
        if (档) 请求.reasoningEffort = 档
        const 果 = await 控.selectModel(请求)
        回(res, 200, { ok: true, selected: (果 && 果.selected) || 请求 })
      } catch (e) {
        回(res, 500, { ok: false, 说: String((e && e.message) || e) })
      }
      return
    }

    // 停止当前这一轮（App 发送按钮在深度求索时变成的停止键）。走官方 sessionController.cancel → agent.cancel({kind:'user'}, keepInbox:true)
    if (路径 === '/api/cancel' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 会话 = String(体.session || 目标id())
      try {
        const 控 = ctx.get('sessionController')
        if (!控 || typeof 控.cancel !== 'function') {
          回(res, 200, { ok: false, 说: '拿不到 cancel' })
          return
        }
        const 果 = 控.cancel({ sessionId: 会话 })
        回(res, 200, { ok: true, accepted: !!(果 && 果.accepted) })
      } catch (e) {
        回(res, 200, { ok: false, 说: String((e && e.message) || e) })
      }
      return
    }

    if (路径 === '/api/question-debug' && req.method === 'GET') {
      回(res, 200, { ok: true, log: 题调试, pending: Array.from(待问.keys()) })
      return
    }

    // 自测用：直接让 DSH 向当前会话提问（8 秒超时），验证提问能不能送到手机 / App 的回答能不能交回来
    if (路径 === '/api/test-question' && req.method === 'POST') {
      const 体 = await 读体(req)
      try {
        const 控 = ctx.get('userQuestions')
        const 会话 = String(体.session || 目标id())
        const 代理 = ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(会话) : null
        记题调('test-question 被调用 session=' + 会话 + ' agent=' + !!代理)
        if (!控 || !代理) {
          回(res, 200, { ok: false, 说: '服务或会话不在线' })
          return
        }
        const 答 = await 控.ask({
          agent: 代理,
          questions: [{ id: 'selftest', header: '连接自测', question: '这是一条自动自测的提问，不需要你操作。', options: [{ label: 'A' }, { label: 'B' }] }],
          timeoutMs: Number(体.timeoutMs) || 8000,
        })
        回(res, 200, { ok: true, answer: 答 })
      } catch (e) {
        回(res, 200, { ok: false, 说: String((e && e.message) || e) })
      }
      return
    }

    // App 回答某个提问：优先 resolve 我们挂在 user-questions/request 瀑布上的等待；
    // 找不到（比如超时后继续的问题）再退回官方 userQuestions.answer。
    if (路径 === '/api/answer-question' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 会话 = String(体.session || 目标id())
      const callId = String(体.callId || '')
      const 原答 = Array.isArray(体.answers) ? 体.answers : []
      const answers = 原答.map((a) => ({
        id: String((a && a.id) || ''),
        selected: Array.isArray(a && a.selected) ? a.selected.map(String) : [],
        ...(a && a.custom !== undefined && String(a.custom).length > 0 ? { custom: String(a.custom) } : {}),
      }))
      try {
        const 等 = 待问.get(callId)
        if (等) {
          待问.delete(callId)
          等.resolve({ answers })
          广播({ type: 'question_done', session: 等.session || 会话, callId, at: Date.now() })
          回(res, 200, { ok: true })
          return
        }
        const 控 = ctx.get('userQuestions')
        const 代理 = ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(会话) : null
        if (!控 || typeof 控.answer !== 'function' || !代理) {
          回(res, 200, { ok: false, 说: '这个问题已经不在等待回答' })
          return
        }
        const 接 = 控.answer(代理, callId, { answers })
        if (接 === false) {
          回(res, 200, { ok: false, 说: '这个问题已经答过或已经过期' })
          return
        }
        广播({ type: 'question_done', session: 会话, callId, at: Date.now() })
        回(res, 200, { ok: true })
      } catch (e) {
        回(res, 500, { ok: false, 说: String((e && e.message) || e) })
      }
      return
    }

    // 手机把日志推到电脑来，开发时直接看，不用来回截图
    if (路径 === '/api/log' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 行 = String(体.行 || '')
      if (行) {
        日志缓冲.push(行)
        while (日志缓冲.length > 800) 日志缓冲.shift()
      }
      回(res, 200, { ok: true, 条数: 日志缓冲.length })
      return
    }
    if (路径 === '/api/log') {
      回(res, 200, { ok: true, 日志: 日志缓冲 })
      return
    }

    // 极轻量：只看哪些会话正在干活（agent.status==='running'），给好友列表蓝点用
    if (路径 === '/api/working' && req.method === 'GET') {
      const 表 = {}
      for (const c of 会话清单()) {
        表[String(c.id)] = { working: c.working === true, alive: c.alive === true }
      }
      回(res, 200, { ok: true, 表: 表 })
      return
    }

    // App 的运行统计 / 上下文：直接读 DSH 官方运行时投影，不再由手机端或服务端从日志猜。
    // tokenUsage / sessionStats 是完整会话日志的累计值；contextPressure 的已用值优先用
    // projectedTokens（最近一次提供方实测 + 之后可见内容的增量估算），上限用当前路由的
    // contextWindow；contextBreakdown 官方本身就是启发式构成，和总占用不是同一口径。
    if (路径 === '/api/runtime-stats' && req.method === 'GET') {
      const 会话 = String(url.searchParams.get('session') || 目标id() || '')
      try {
        const 代理 = 找agent(会话)
        const 实会话 = 代理 && 代理.session
        if (!实会话) {
          return 回(res, 200, { ok: false, 可用: false, 状态: 'session_not_live', 说: '这个会话当前没有在 DSH 里运行' })
        }
        const 投影 = ctx.get('sessionProjections') || ctx.sessionProjections
        if (!投影 || typeof 投影.getProjections !== 'function') {
          return 回(res, 200, { ok: false, 可用: false, 状态: 'projection_unavailable', 说: 'DSH 没有提供会话投影服务' })
        }
        const 快 = 投影.getProjections(实会话, ['sessionStats', 'tokenUsage', 'contextPressure', 'contextBreakdown'])
        const 值 = (快 && 快.values) || {}
        const 元 = (快 && 快.meta) || {}
        return 回(res, 200, {
          ok: true,
          可用: true,
          会话: String(实会话.id || 会话),
          序列: Number.isFinite(Number((快 && 快.asOfSeq) ?? (实会话.seq))) ? Number((快 && 快.asOfSeq) ?? (实会话.seq)) : 0,
          读取时间: Date.now(),
          正在运行: 代理.status === 'running',
          状态: 代理.status || '',
          官方投影: {
            sessionStats: 值.sessionStats || null,
            tokenUsage: 值.tokenUsage || null,
            contextPressure: 值.contextPressure || null,
            contextBreakdown: 值.contextBreakdown || null,
          },
          投影元: 元,
        })
      } catch (e) {
        return 回(res, 200, { ok: false, 可用: false, 状态: 'read_failed', 说: '读取 DSH 运行时统计失败：' + String((e && e.message) || e).slice(0, 160) })
      }
    }

    // 轻量接口：手机后台轮询用。只列「手机上确实是好友」的会话，给出已完成回复条数和最后一句助手回复
    if (路径 === '/api/latest') {
      const 好友键 = new Set()
      try {
        const 原 = JSON.parse(readFileSync('D:\\harmony\\chao\\server\\data\\friends.json', 'utf8'))
        if (Array.isArray(原)) {
          for (const x of 原) 好友键.add(String(x || '').replace(/^session-/, ''))
        }
      } catch (e) {}
      const 清单3 = 会话清单()
        .filter((c) => 好友键.has(String(c.id || '').replace(/^session-/, '')))
        .slice(0, 6)
      const 出 = []
      for (const c of 清单3) {
        try {
          const s = 统计(c.id)
          出.push({
            id: String(c.id),
            标题: c.title || '',
            条数: s.条数,
            文本: s.文本,
          })
        } catch (e) {}
      }
      回(res, 200, { ok: true, 会话: 出 })
      return
    }

    if (路径 === '/api/state') {
      const 目标 = 目标id()
      const ag = 找agent(目标)
      const 清单2 = 会话清单()
      回(res, 200, {
        ok: true,
        清单: 清单2,
        目标会话: 目标,
        目标活着: !!ag,
        目标标题: (清单2.find((x) => x.id === 目标) || {}).title || '',
        历史: 目标 ? 历史(目标) : [],
        端口: 实际端口,
      })
      return
    }

    if (路径 === '/api/new' && req.method === 'POST') {
      const 控制器 = ctx.get('sessionController')
      if (!控制器 || typeof 控制器.create !== 'function') {
        回(res, 503, { ok: false, 说: '没有 create' })
        return
      }
      const 体 = await 读体(req)
      const cwd = String(体.cwd || process.cwd())
      const 错误 = []
      const 试法 = [
        () => 控制器.create({ cwd, title: 体.title || 'App 桥测试' }),
        () => 控制器.create({ cwd }),
        () => 控制器.create({}),
      ]
      for (const 一个 of 试法) {
        try {
          const r = await 一个()
          回(res, 200, { ok: true, 结果: r || null })
          return
        } catch (e) {
          错误.push(String((e && e.message) || e))
        }
      }
      回(res, 500, { ok: false, 试过: 错误 })
      return
    }

    // 2026-12-23 群聊修正：从某个会话切一条 side 分支（DSH 原生 sessionController.fork）。
    // 子会话继承父会话到切点为止的全部事件（人格指令、记忆注入、历史），挂同一个工作区/preset；
    // 之后子会话新产生的事件只写自己，父会话一个字节都不动。群聊用它当「溯溯的群聊旁支」：
    // 还是同一个溯溯，但群里的广播/回复不会写进她的私聊历史。
    if (路径 === '/api/fork' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 源 = String(体.session || 体.sessionId || '').trim()
      if (!源) {
        回(res, 400, { ok: false, 说: '没给源会话 id' })
        return
      }
      const 控制器 = ctx.get('sessionController')
      if (!控制器 || typeof 控制器.fork !== 'function') {
        回(res, 503, { ok: false, 说: '当前 DSH 的 sessionController 没有 fork' })
        return
      }
      // 会话 id 带不带 session- 前缀，两种写法都兜一下
      const 候选 = [源]
      if (源.startsWith('session-')) 候选.push(源.slice('session-'.length))
      else 候选.push('session-' + 源)
      let 最后错 = ''
      for (const 一个 of 候选) {
        try {
          const 请求 = { sessionId: 一个 }
          if (体.origin === 'side') 请求.origin = 'side'
          if (Number.isSafeInteger(体.atSeq)) 请求.atSeq = 体.atSeq
          const r = await 控制器.fork(请求)
          const sid = String((r && r.sessionId) || '').trim()
          if (!sid) throw new Error('fork 没有返回 sessionId')
          日志(`fork ${短(源, 28)} → ${短(sid, 28)}${请求.origin ? '（' + 请求.origin + '）' : ''}`)
          回(res, 200, { ok: true, sessionId: sid, 结果: r || null })
          return
        } catch (e) {
          最后错 = String((e && e.message) || e)
        }
      }
      回(res, 500, { ok: false, 说: 'fork 失败：' + 最后错 })
      return
    }

    if (路径 === '/apk') {
      // 安装包放在聊天服务上一起发，省得另开端口被防火墙拦
      const f = String(配置.安装包文件 || join(家, 'app-bridge.apk'))
      if (!existsSync(f)) {
        回(res, 404, { ok: false, 说: '安装包不在' })
        return
      }
      try {
        const buf = readFileSync(f)
        res.writeHead(200, {
          'content-type': 'application/vnd.android.package-archive',
          'content-length': buf.length,
          'content-disposition': 'attachment; filename="suwangyusheng.apk"',
          'cache-control': 'no-store',
        })
        res.end(buf)
      } catch (e) {
        回(res, 500, { ok: false, 说: '读不出安装包' })
      }
      return
    }

    if (路径 === '/api/attachment') {
      // 会话里图片存的是 attachment 引用，按 id 从 DSH 的附件库读原文件
      const 原 = String(url.searchParams.get('id') || '')
      const id = 原.replace(/^sha256:/, '').toLowerCase()
      if (!/^[a-f0-9]{16,128}$/.test(id)) {
        回(res, 400, { ok: false, 说: 'id 不对' })
        return
      }
      const 文件2 = join(家, 'attachments', 'v1', 'objects', id.slice(0, 2), id)
      if (!existsSync(文件2)) {
        回(res, 404, { ok: false, 说: '附件不在' })
        return
      }
      try {
        const buf2 = readFileSync(文件2)
        let 型 = 'image/jpeg'
        if (buf2.length > 8) {
          if (buf2[0] === 0x89 && buf2[1] === 0x50) 型 = 'image/png'
          else if (buf2[0] === 0x47 && buf2[1] === 0x49) 型 = 'image/gif'
          else if (buf2[8] === 0x57 && buf2[9] === 0x45) 型 = 'image/webp'
        }
        res.writeHead(200, {
          'content-type': 型,
          'content-length': buf2.length,
          'cache-control': 'max-age=604800',
        })
        res.end(buf2)
      } catch (e) {
        回(res, 500, { ok: false, 说: '读不出附件' })
      }
      return
    }

    if (路径 === '/api/local-image') {
      // 回复里的 markdown 图片指向电脑本地文件（比如表情包），只允许读 ~/.dsh 下面的
      const 原路径 = String(url.searchParams.get('p') || '').trim()
      if (!原路径) {
        回(res, 400, { ok: false, 说: '没给路径' })
        return
      }
      let 绝对 = ''
      try {
        绝对 = resolve(原路径.replace(/\//g, '\\'))
      } catch (e) {
        回(res, 400, { ok: false, 说: '路径不对' })
        return
      }
      const 根 = resolve(家)
      const 小写绝对 = 绝对.toLowerCase()
      const 小写根 = 根.toLowerCase()
      if (!小写绝对.startsWith(小写根 + '\\')) {
        回(res, 403, { ok: false, 说: '只允许读 DSH 目录里的图' })
        return
      }
      if (!existsSync(绝对)) {
        回(res, 404, { ok: false, 说: '文件不存在' })
        return
      }
      try {
        const buf3 = readFileSync(绝对)
        let 型3 = 'image/png'
        const 后缀 = 绝对.toLowerCase().split('.').pop()
        if (后缀 === 'jpg' || 后缀 === 'jpeg') 型3 = 'image/jpeg'
        else if (后缀 === 'gif') 型3 = 'image/gif'
        else if (后缀 === 'webp') 型3 = 'image/webp'
        res.writeHead(200, {
          'content-type': 型3,
          'content-length': buf3.length,
          'cache-control': 'max-age=604800',
        })
        res.end(buf3)
      } catch (e) {
        回(res, 500, { ok: false, 说: '读不出这张图' })
      }
      return
    }

    if (路径 === '/api/avatar' && req.method === 'POST') {
      const 体4 = await 读体(req)
      const sid = String(体4.session || '').trim()
      const 图4 = String(体4.image || '').trim()
      if (!sid || !图4) {
        回(res, 400, { ok: false, 说: '缺会话或图片' })
        return
      }
      try {
        if (!existsSync(头像目录)) mkdirSync(头像目录, { recursive: true })
        writeFileSync(头像文件(sid), Buffer.from(图4, 'base64'))
        回(res, 200, { ok: true })
      } catch (e) {
        回(res, 500, { ok: false, 说: '存不下：' + String((e && e.message) || e) })
      }
      return
    }

    if (路径 === '/api/avatar-get') {
      const sid = String(url.searchParams.get('session') || '').trim()
      if (!sid || !有头像(sid)) {
        回(res, 404, { ok: false, 说: '没有头像' })
        return
      }
      try {
        const buf = readFileSync(头像文件(sid))
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'content-length': buf.length,
          'cache-control': 'no-cache',
        })
        res.end(buf)
      } catch (e) {
        回(res, 500, { ok: false, 说: '读不出' })
      }
      return
    }

    if (路径 === '/api/avatar-del' && req.method === 'POST') {
      const 体5 = await 读体(req)
      const sid = String(体5.session || '').trim()
      try {
        if (sid && 有头像(sid)) unlinkSync(头像文件(sid))
        回(res, 200, { ok: true })
      } catch (e) {
        回(res, 500, { ok: false, 说: '删不掉' })
      }
      return
    }

    if (路径 === '/api/asr' && req.method === 'POST') {
      const 体3 = await 读体(req)
      const 音频 = String(体3.audio || '').trim()
      if (!音频) {
        回(res, 400, { ok: false, 说: '没有音频' })
        return
      }
      let buf = null
      try {
        buf = Buffer.from(音频, 'base64')
      } catch (e) {
        回(res, 400, { ok: false, 说: '音频解不开' })
        return
      }
      if (buf.length < 800) {
        回(res, 400, { ok: false, 说: '太短了' })
        return
      }
      try {
        if (!existsSync(临时目录)) mkdirSync(临时目录, { recursive: true })
      } catch (e) {}
      const 文件 = join(临时目录, `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`)
      try {
        writeFileSync(文件, buf)
      } catch (e) {
        回(res, 500, { ok: false, 说: '存不下音频' })
        return
      }
      const 文 = await new Promise((完成) => {
        let 收尾 = false
        const 兜 = setTimeout(() => {
          if (!收尾) {
            收尾 = true
            完成('')
          }
        }, 90000)
        识别(文件, (t) => {
          if (收尾) return
          收尾 = true
          clearTimeout(兜)
          完成(t)
        })
      })
      try {
        unlinkSync(文件)
      } catch (e) {}
      回(res, 200, { ok: true, text: 文 })
      return
    }

    if (路径 === '/api/stickers') {
      const 目录 = join(家, 'fish-stickers')
      let 索引 = {}
      try {
        索引 = JSON.parse(readFileSync(join(目录, 'index.json'), 'utf8')).stickers || {}
      } catch (e) {}
      let 文件们 = []
      try {
        文件们 = readdirSync(目录).filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f))
      } catch (e) {}
      const 出 = []
      for (const f of 文件们) {
        const 名 = f.replace(/\.[^.]+$/, '')
        const 项 = 索引[名] || {}
        出.push({ 名, 文件: join(目录, f), 说: 项.desc || '', 标签: 项.tags || [] })
      }
      回(res, 200, { ok: true, 表情: 出 })
      return
    }
    if (路径 === '/api/stickers/del' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 文件 = String(体.file || 体.文件 || '').trim()
      if (!文件) {
        回(res, 400, { ok: false, 说: '没说删哪个' })
        return
      }
      const 目录 = resolve(join(家, 'fish-stickers'))
      const 目标 = resolve(文件)
      // 只许删表情目录里的文件，别的一律不碰
      if (!目标.toLowerCase().startsWith(目录.toLowerCase() + sep)) {
        回(res, 403, { ok: false, 说: '只能删表情目录里的图' })
        return
      }
      try {
        unlinkSync(目标)
      } catch (e) {
        回(res, 500, { ok: false, 说: '删不掉：' + String((e && e.message) || e) })
        return
      }
      // 索引里也去掉这条
      try {
        const 索引路径 = join(目录, 'index.json')
        const 全 = JSON.parse(readFileSync(索引路径, 'utf8'))
        const 名 = 目标.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')
        if (全.stickers && 全.stickers[名]) {
          delete 全.stickers[名]
          writeFileSync(索引路径, JSON.stringify(全, null, 2), 'utf8')
        }
      } catch (e) {}
      回(res, 200, { ok: true })
      return
    }
    if (路径 === '/api/tts') {
      const 文 = String(url.searchParams.get('text') || '').trim()
      if (!文) {
        回(res, 400, { ok: false, 说: '没有要念的内容' })
        return
      }
      // 走电脑上的 audio.cpp：音色和 QQ 语音条、桌面朗读是同一套
      let 配置2 = {}
      try {
        配置2 = JSON.parse(readFileSync(join(家, 'qq-bridge-config.json'), 'utf8'))
      } catch (e) {}
      const 端口2 = Number(配置2.端口 || 配置2.TTS端口 || 8080) || 8080
      try {
        const 体2 = JSON.stringify({
          model: 配置2.模型 || 配置2.TTS模型 || 'qwen3-tts-0.6b',
          input: 文,
          voice_ref: 配置2.语音参考音 || '',
          reference_text: 配置2.语音参考文本 || '',
        })
        const r2 = await fetch(`http://127.0.0.1:${端口2}/v1/audio/speech`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: 体2,
        })
        if (!r2.ok) {
          回(res, 502, { ok: false, 说: '合成服务返回 ' + r2.status })
          return
        }
        const buf = Buffer.from(await r2.arrayBuffer())
        res.writeHead(200, {
          'content-type': r2.headers.get('content-type') || 'audio/wav',
          'content-length': buf.length,
          'cache-control': 'no-store',
        })
        res.end(buf)
      } catch (e) {
        回(res, 502, { ok: false, 说: '连不上 audio.cpp（' + 端口2 + '）：' + String((e && e.message) || e) })
      }
      return
    }

    if (路径 === '/api/pin' && req.method === 'POST') {
      const 体6 = await 读体(req)
      const id = String(体6.id || '').trim()
      const 要 = !!体6.pinned
      if (!id) {
        回(res, 400, { ok: false, 说: '没给会话 id' })
        return
      }
      const 集 = new Set(配置.置顶 || [])
      if (要) 集.add(id)
      else 集.delete(id)
      配置 = 写配置({ ...配置, 置顶: [...集] })
      回(res, 200, { ok: true, pinned: 要 })
      return
    }

    if (路径 === '/api/target' && req.method === 'POST') {
      const 体 = await 读体(req)
      const id = String(体.id || '').trim()
      if (!id) {
        回(res, 400, { ok: false, 说: '没给会话 id' })
        return
      }
      配置 = 写配置({ ...配置, 目标会话: id })
      日志(`目标会话切到 ${短(id, 40)}`)
      回(res, 200, { ok: true, 目标会话: id })
      return
    }

    if (路径 === '/api/send' && req.method === 'POST') {
      const 体 = await 读体(req)
      const 文 = String(体.text || '').trim()
      const 图 = String(体.image || '').trim()
      const 图类 = String(体.mediaType || 'image/jpeg').trim() || 'image/jpeg'
      if (!文 && !图) {
        回(res, 400, { ok: false, 说: '空的' })
        return
      }
      const 目标 = String(体.session || 目标id())
      // 跟 UI 里敲字发出去走同一条路：sessionController.prompt。
      // 用 agent.followup 只对「UI 正开着的会话」有效，后台会话只会落一条消息、不开轮。
      const 控制器 = ctx.get('sessionController')
      if (!控制器 || typeof 控制器.prompt !== 'function') {
        回(res, 503, { ok: false, 说: '拿不到 sessionController，发不了' })
        return
      }
      const 短id = 目标.replace(/^session-/, '')
      try {
        // App 的强制插话：DSH 的 steer 只是放到「当前步骤结束后」，模型流式输出或长工具没结束时
        // 用户看起来就是没插进去。先取消旧回合（取消本身保留待处理消息），新消息会立即接手成为下一回合。
        // 只有 App 一对一发送带 interrupt:true 才这样做；群 AI 投递不带，不会互相打断。
        let 打断了 = false
        if (体.interrupt === true) {
          try {
            const 正在干 = 找agent(目标)
            if (正在干 && 正在干.status === 'running' && typeof 控制器.cancel === 'function') {
              const 停 = 控制器.cancel({ sessionId: 目标 })
              打断了 = !!(停 && 停.accepted)
            }
          } catch (e) {}
        }
        let 时区 = ''
        try {
          时区 = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
        } catch (e) {}
        const 内容 = []
        if (图) 内容.push({ type: 'image', mediaType: 图类, data: 图 })
        if (文) 内容.push({ type: 'text', text: 文 })
        const 请求 = {
          requestId: randomUUID(),
          sessionId: 目标,
          mode: 'steer',
          content: 内容,
        }
        if (时区) 请求.clientTimeZone = 时区
        if (文) 广播({ type: 'user', text: 文, at: Date.now() })
        // prompt 的第二个参数是 AbortSignal（不传会炸在 throwIfAborted 上）
        const 闸 = new AbortController()
        const 计时 = setTimeout(() => {
          try {
            闸.abort()
          } catch (e) {}
        }, 120000)
        let 结果 = null
        try {
          结果 = await 控制器.prompt(请求, 闸.signal)
          // 2026-12-21 回滚：把已入队消息从 next-turn 搬到 next-step 的内部操作会导致插话消息/图片被吞，恢复 DSH 原生队列投递。
        } finally {
          clearTimeout(计时)
        }
        回(res, 200, { ok: true, 结果: 结果 || null, sessionId: 短id, interrupted: 打断了 })
      } catch (e) {
        回(res, 500, { ok: false, 说: '发不进去：' + String((e && e.message) || e) })
      }
      return
    }

    if (路径 === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(`retry: 3000\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'hello', at: Date.now() })}\n\n`)
      订阅者.add(res)
      const 心跳 = setInterval(() => {
        try {
          res.write(`: ping\n\n`)
        } catch (e) {}
      }, 25000)
      const 收 = () => {
        clearInterval(心跳)
        订阅者.delete(res)
      }
      req.on('close', 收)
      req.on('error', 收)
      return
    }

    回(res, 404, { ok: false, 说: '没有这个路由' })
  }

  // ---------- 起服务 ----------

  try {
    const 试 = (端口, 试次) => {
      服务 = createServer((req, res) => {
        Promise.resolve()
          .then(() => 处理(req, res))
          .catch((e) => {
            try {
              回(res, 500, { ok: false, 说: String((e && e.message) || e) })
            } catch (e2) {}
          })
      })
      服务.on('error', (e) => {
        if (e && e.code === 'EADDRINUSE' && 试次 < 10) {
          日志(`端口 ${端口} 被占，顺延一个`)
          try {
            服务.close()
          } catch (e2) {}
          试(端口 + 1, 试次 + 1)
          return
        }
        日志('起不来：' + String((e && e.message) || e))
      })
      服务.listen(端口, '0.0.0.0', () => {
        实际端口 = 服务.address().port
        日志(`聊天窗口在 http://0.0.0.0:${实际端口}/?t=${配置.令牌.slice(0, 8)}…（目标会话 ${短(目标id(), 24)}）`)
      })
    }
    试(配置.端口, 0)
  } catch (e) {
    日志('服务没起来：' + String((e && e.message) || e))
  }

  // 提前把语音识别的模型加载起来（二十多秒），别等用户第一次说话才等
  setTimeout(() => {
    try {
      起ASR()
    } catch (e) {}
  }, 2000)

  // ---------- 兜底：直接盯会话日志 ----------
  // 2026-11-23 实测：手机发消息能进（accepted）、会话里也真回了，但 SSE 只收到
  // hello / user，一条 reply 都没有 —— 说明 session/event 那条路没兜住（turn/end
  // 没广播）。这里每 1.5 秒读一次目标会话的日志，最后一句换了就补推；两条路共用
  // 一个去重表，谁先到谁发，不会重复。
  const 推过 = new Map() // 会话键 → 上次推出去的文本
  const 归一键 = (v) => String(v || '').replace(/^session-/, '')
  const 推回复 = (键, 文本) => {
    const 文 = String(文本 || '').trim()
    if (!文) return
    if (推过.get(键) === 文) return
    推过.set(键, 文)
    广播({ type: 'reply', text: 文, at: Date.now() })
  }
  /** 目标会话里最后一句助手的话（读日志，不依赖事件） */
  const 最后一句 = (id) => {
    try {
      const 列 = 历史(id)
      for (let i = 列.length - 1; i >= 0; i--) {
        if (列[i].role === 'assistant' && 列[i].text) return 列[i].text
      }
    } catch (e) {}
    return ''
  }
  try {
    ctx.effect(() => {
      const 停 = setInterval(() => {
        try {
          const 目标 = 目标id()
          if (!目标) return
          const 键 = 归一键(目标)
          const 末 = 最后一句(目标)
          if (!末) return
          // 第一次看到就当基线，不倒灌历史；之后变了才推
          if (!推过.has(键)) {
            推过.set(键, 末)
            return
          }
          推回复(键, 末)
        } catch (e) {}
      }, 1500)
      return () => {
        try {
          clearInterval(停)
        } catch (e) {}
      }
    }, 'app-bridge: 兜底盯会话日志')
  } catch (e) {}

  // ---------- 盯会话说话 ----------

  try {
    ctx.effect(() => {
      const 摘 = ctx.on('session/event', (session, event) => {
        try {
          const 键 = String((session && session.id) || '')
          if (!键) return
          // 会话 id 有 `xxx` / `session-xxx` 两种写法，比较时统一去掉前缀
          const 归一 = (v) => String(v || '').replace(/^session-/, '')
          if (归一(键) !== 归一(目标id())) return
          if (!event) return
          if (event.type === 'assistant/message') {
            const d = event.data || {}
            if (d.interrupted) return
            const 文 = 正文(d.message).trim()
            if (文) 本轮.set(键, { turn: d.turn, text: 文 })
            return
          }
          if (event.type === 'turn/end') {
            const d = event.data || {}
            const 完成 = !!(d.reason && d.reason.kind === 'completed')
            const 记的 = 本轮.get(键)
            if (完成 && 记的 && 记的.turn === d.turn && 记的.text) {
              本轮.delete(键)
              推回复(归一键(键), 记的.text)
            }
            return
          }
          if (event.type === 'user/message') {
            const d = event.data || {}
            const m = d.message || d
            const 文 = 正文(m).trim()
            if (文) 广播({ type: 'echo', text: 短(文, 4000), at: Date.now() })
          }
        } catch (e) {}
      })
      return () => {
        try {
          if (typeof 摘 === 'function') 摘()
        } catch (e) {}
      }
    }, 'app-bridge: 盯目标会话说话')
  } catch (e) {
    日志('挂监听失败：' + String((e && e.message) || e))
  }

  // ---------- 2026-12-20：把 DSH 向用户提的问题转到手机，等 App 回答 ----------
  // 挂在官方 user-questions/request 瀑布最前面（prepend），目标会话的提问由这里接管：
  // 广播 question 给 7790 → App 弹题 → 回答 POST /api/answer-question → resolve({answers}) 交回 DSH。
  try {
    ctx.effect(() => {
      const 摘 = ctx.on('user-questions/request', async (request, next) => {
        try {
          const agent = request && request.agent
          const sid = String((agent && agent.session && agent.session.id) || '')
          const 净 = (v) => String(v || '').replace(/^session-/, '')
          记题调('listener enter sid=' + sid + ' target=' + 目标id() + ' qs=' + (request && request.questions ? request.questions.length : 0))
          if (!sid) return next()
          // 只有「此刻有 App 长连接订阅这个会话」才由我们接管；否则交回官方 Web UI / 下一个回答器
          let 有App = false
          try {
            const 路 = await fetch('http://127.0.0.1:7790/api/question-route?session=' + encodeURIComponent(sid))
            const 判 = await 路.json()
            有App = !!(判 && 判.ok === true && 判.subscribed === true)
          } catch (e) {}
          记题调('route sid=' + sid + ' appSubscribed=' + 有App)
          if (!有App) return next()
          const qs = Array.isArray(request.questions) ? request.questions : []
          if (qs.length === 0) return next()
          let callId = (request.wait && request.wait.callId) ? String(request.wait.callId) : ''
          if (!callId) callId = 'ask-' + Date.now() + '-' + Math.floor(Math.random() * 1000)
          const 问们 = qs.map((q) => ({
            id: String(q.id || ''),
            question: String(q.question || ''),
            ...(q.header ? { header: String(q.header) } : {}),
            ...(q.detail ? { detail: String(q.detail) } : {}),
            ...(q.options ? { options: q.options.map((o) => ({ label: String(o.label || ''), ...(o.description ? { description: String(o.description) } : {}) })) } : {}),
            multiSelect: q.multiSelect === true,
          }))
          const 条 = { session: sid, callId, questions: 问们, at: Date.now() }
          return await new Promise((resolve, reject) => {
            const signal = request.signal
            const 当断 = () => {
              const 旧 = 待问.get(callId)
              if (旧 && 旧.resolve === 交答) 待问.delete(callId)
              try { if (signal) signal.removeEventListener('abort', 当断) } catch (e) {}
              广播({ type: 'question_done', session: sid, callId, at: Date.now() })
              reject(signal && signal.reason ? signal.reason : new Error('提问已取消'))
            }
            const 交答 = (答案) => {
              try { if (signal) signal.removeEventListener('abort', 当断) } catch (e) {}
              resolve(答案)
            }
            if (signal && signal.aborted) {
              当断()
              return
            }
            待问.set(callId, { ...条, resolve: 交答, reject, signal })
            if (signal) signal.addEventListener('abort', 当断, { once: true })
            记题调('broadcast question callId=' + callId)
            广播({ type: 'question', ...条 })
          })
        } catch (e) {
          记题调('listener error ' + String((e && e.stack) || e))
          return next()
        }
      }, { prepend: true })
      记题调('mounted listener type=' + typeof 摘)
      return () => {
        try {
          if (typeof 摘 === 'function') 摘()
        } catch (e) {}
      }
    }, 'app-bridge: 把向用户提的问题转给手机')
  } catch (e) {
    记题调('mount outer error ' + String((e && e.stack) || e))
    日志('挂提问监听失败：' + String((e && e.message) || e))
  }

  // ---------- 推流式增量 ----------
  // 2026-12-14：DSH 的 assistant 文本是逐块产出的（agent/assistant-stream 进程内事件，
  // 不落会话日志）。这里只读地把它转成 SSE 广播，手机就能边写边出字。
  // 只推 text-delta（正文），reasoning-delta（思考）和工具调用增量不推。
  try {
    ctx.effect(() => {
      const 摘 = ctx.on('agent/assistant-stream', (载荷) => {
        try {
          if (!载荷) return
          const agent = 载荷.agent
          const frame = 载荷.frame
          if (!agent || !frame) return
          const 会话 = String((agent.session && agent.session.id) || '')
          if (!会话) return
          const attemptId = String(frame.attemptId || '')
          if (frame.type === 'start') {
            广播({
              type: 'delta_start',
              session: 会话,
              attemptId,
              turn: frame.turn,
              step: frame.step,
              at: Date.now(),
            })
            return
          }
          if (frame.type === 'chunk') {
            const 块 = frame.chunk || {}
            // 2026-12-20：思考（reasoning-delta）和工具参数（tool-call-delta）也实时转发。
            // 会话日志要等这一步 assistant/message 落盘才有，光靠读日志，模型思考的那几十秒在手机上什么都看不到。
            const 索 = (typeof 块.index === 'number') ? 块.index : frame.index
            if (块.type === 'reasoning-delta') {
              const 思 = typeof 块.text === 'string' ? 块.text : ''
              if (!思) return
              广播({
                type: 'reasoning_delta',
                session: 会话,
                attemptId,
                turn: frame.turn,
                step: frame.step,
                index: 索,
                text: 思,
                at: Date.now(),
              })
              return
            }
            if (块.type === 'tool-call-delta') {
              const 名 = typeof 块.name === 'string' ? 块.name : ''
              const 增 = typeof 块.argumentsDelta === 'string' ? 块.argumentsDelta : ''
              if (!名 && !增) return
              广播({
                type: 'tool_delta',
                session: 会话,
                attemptId,
                turn: frame.turn,
                step: frame.step,
                index: 索,
                id: typeof 块.id === 'string' ? 块.id : '',
                name: 名,
                delta: 增,
                at: Date.now(),
              })
              return
            }
            if (块.type !== 'text-delta') return
            const 文 = typeof 块.text === 'string' ? 块.text : ''
            if (!文) return
            广播({
              type: 'delta',
              session: 会话,
              attemptId,
              turn: frame.turn,
              step: frame.step,
              index: frame.index,
              text: 文,
              at: Date.now(),
            })
            return
          }
          if (frame.type === 'end') {
            广播({
              type: 'delta_end',
              session: 会话,
              attemptId,
              turn: frame.turn,
              step: frame.step,
              outcome: frame.outcome || null,
              at: Date.now(),
            })
          }
        } catch (e) {}
      })
      return () => {
        try {
          if (typeof 摘 === 'function') 摘()
        } catch (e) {}
      }
    }, 'app-bridge: 推流式增量')
  } catch (e) {
    日志('挂流式监听失败：' + String((e && e.message) || e))
  }

  // 关掉时报个到
  try {
    ctx.effect(() => () => {
      try {
        for (const res of 订阅者) {
          try {
            res.end()
          } catch (e) {}
        }
        订阅者.clear()
      } catch (e) {}
      try {
        if (服务) 服务.close()
      } catch (e) {}
    }, 'app-bridge: 收摊')
  } catch (e) {}

  return { 读配置, 会话清单, 目标id }
}
