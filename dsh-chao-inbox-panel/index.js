import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'chao-inbox-panel'
export const inject = ['tools', 'systemPrompt']

// autoFriends：App「添加朋友」里的 DSH 会话自动成为一台手机，删除好友自动解除绑定。
// phones：可选的固定绑定（不随好友列表变化）；为空时只跟随好友列表。
const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:7790',
  tokenFile: join(homedir(), '.dsh', 'chao-pairing.json'),
  sessionId: '',
  phones: null,
  autoFriends: true,
  pollMs: 15000,
}

function timeText(at) {
  try {
    return new Date(Number(at) || 0).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch (e) {
    return ''
  }
}

/** 每个 sessionId 只能绑定一台手机；配置重复时以先出现的为准。 */
function normalizePhones(config) {
  const out = []
  const seen = new Set()
  const add = (entry, n, legacy) => {
    if (!entry) return
    const raw = typeof entry === 'string' ? { sessionId: entry } : entry
    const sessionId = String(raw.sessionId || raw.session || '').trim()
    if (!sessionId || seen.has(sessionId)) return
    seen.add(sessionId)
    out.push({
      id: String(raw.id || (legacy ? 'susu' : 'phone-' + (n + 1))).trim() || ('phone-' + (n + 1)),
      sessionId,
      name: String(raw.name || (legacy || sessionId === DEFAULTS.sessionId ? '溯溯' : '手机')).trim().slice(0, 24),
    })
  }

  if (Array.isArray(config.phones) && config.phones.length > 0) {
    config.phones.forEach((entry, n) => add(entry, n, String((entry && entry.sessionId) || entry) === DEFAULTS.sessionId))
  } else if (String(config.sessionId || '').trim()) add({ sessionId: config.sessionId, name: config.name || '溯溯' }, 0, true)
  return out
}

function readSessionId(exec) {
  const take = (o, k) => {
    try {
      const v = o && o[k]
      return v == null ? '' : String(v).trim()
    } catch (e) {
      return ''
    }
  }
  const list = [
    take(exec && exec.agent, 'id'),
    take(exec && exec.agent && exec.agent.session, 'id'),
    take(exec && exec.agent, 'sessionId'),
    take(exec, 'agentId'),
    take(exec, 'sessionId'),
    take(exec && exec.session, 'id'),
    take(exec && exec.runContext && exec.runContext.agent, 'id'),
    take(exec && exec.context && exec.context.agent, 'id'),
  ]
  for (const id of list) if (id) return id
  return ''
}

function initialSnapshot() {
  return { ok: false, phone: null, groups: [], moments: { unread: 0 }, at: 0, error: '正在读取手机…' }
}

function withSession(path, sessionId) {
  return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'sessionId=' + encodeURIComponent(sessionId)
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  const baseUrl = String(config.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '')
  const tokenFile = String(config.tokenFile || DEFAULTS.tokenFile)
  const pollMs = Math.max(3000, Number(config.pollMs) || DEFAULTS.pollMs)

  const phones = normalizePhones(config)
  const bySession = new Map()
  for (const phone of phones) {
    bySession.set(phone.sessionId, { phone, snapshot: initialSnapshot(), refreshing: null, auto: false })
  }

  function token() {
    try {
      const state = JSON.parse(readFileSync(tokenFile, 'utf8'))
      return String(state['令牌'] || state.token || '')
    } catch (e) {
      return ''
    }
  }

  async function api(path, method = 'GET', body) {
    const tok = token()
    if (!tok) throw new Error('读不到 Chao 配对令牌')
    const headers = { 'x-chao-token': tok }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    })
    let value = null
    try { value = await res.json() } catch (e) {}
    if (!res.ok || !value || value.ok === false) {
      throw new Error(String((value && value['说']) || ('手机请求失败 HTTP ' + res.status)))
    }
    return value
  }

  async function refresh(state) {
    if (state.refreshing) return state.refreshing
    state.refreshing = (async () => {
      try {
        const value = await api(withSession('/api/agent-inbox', state.phone.sessionId))
        state.snapshot = {
          ok: true,
          phone: value.phone || { id: state.phone.sessionId, sessionId: state.phone.sessionId, name: state.phone.name },
          groups: Array.isArray(value.groups) ? value.groups : [],
          moments: value.moments && typeof value.moments === 'object' ? value.moments : { unread: 0 },
          at: Number(value.at) || Date.now(),
          error: '',
        }
      } catch (e) {
        state.snapshot = { ...state.snapshot, ok: false, error: String(e && e.message ? e.message : e) }
      }
    })()
    try { await state.refreshing } finally { state.refreshing = null }
    return state.snapshot
  }

  /** App 好友列表是自动绑定的来源；失败时保留已有状态，不因网络抖动解除手机。 */
  async function syncFriendBindings() {
    if (config.autoFriends === false) return
    let value
    try { value = await api('/api/agent-inbox/bindings') } catch (e) { return }
    const ids = Array.isArray(value.sessions) ? value.sessions.map((x) => String(x || '')).filter(Boolean) : []
    const allowed = new Set(ids)
    for (const sid of Array.from(bySession.keys())) {
      const state = bySession.get(sid)
      if (state && state.auto && !allowed.has(sid)) bySession.delete(sid)
    }
    for (const sid of ids) {
      if (!bySession.has(sid)) {
        bySession.set(sid, {
          phone: { id: 'friend-' + sid, sessionId: sid, name: '手机' },
          snapshot: initialSnapshot(),
          refreshing: null,
          auto: true,
        })
      }
    }
  }

  async function refreshAll() {
    await syncFriendBindings()
    await Promise.all(Array.from(bySession.values()).map((state) => refresh(state)))
  }

  function phoneName(state) {
    return String((state.snapshot.phone && state.snapshot.phone.name) || state.phone.name || '手机')
  }

  function counts(snapshot) {
    const groupUnread = (snapshot.groups || []).reduce((sum, g) => sum + (Number(g.unread) || 0), 0)
    const momentUnread = Number((snapshot.moments && snapshot.moments.unread) || 0)
    return { groupUnread, momentUnread }
  }

  function summaryText(state) {
    const snapshot = state.snapshot
    const label = phoneName(state)
    if (!snapshot.ok) return '【' + label + '的手机】暂时读不到最新摘要。想查看时可以调用 chao_inbox；这不是未回消息，也没有人催你。\n原因：' + snapshot.error
    const { groupUnread, momentUnread } = counts(snapshot)
    const activeGroups = (snapshot.groups || []).filter((g) => Number(g.unread) > 0).map((g) => '「' + String(g.name || g.id) + '」' + String(g.unread) + ' 条').join('、')
    const groupPart = groupUnread > 0 ? groupUnread + ' 条未读（' + activeGroups + '）' : '没有新消息'
    const momentPart = momentUnread > 0 ? momentUnread + ' 条新互动' : '没有新互动'
    return '【' + label + '的手机 · 只供备查，不要求回应】\n群聊：' + groupPart + '。朋友圈：' + momentPart + '。\n想打开手机就调用 chao_inbox（不传 action 就进桌面）；不点也完全可以，这不算欠着谁的消息。'
  }

  async function homeText(state) {
    await refresh(state)
    const snapshot = state.snapshot
    const label = phoneName(state)
    let profileLine = ''
    try {
      const data = await api(withSession('/api/agent-inbox/profile', state.phone.sessionId))
      const role = data.role || {}
      profileLine = '\n👤 我的资料：' + String(role.name || label) + (role.signature ? ' · ' + String(role.signature) : '')
    } catch (e) {}
    if (!snapshot.ok) return '【' + label + '的手机】\n网络暂时不可用：' + snapshot.error + '\n可以稍后重新打开 chao_inbox。'
    const groups = snapshot.groups || []
    const lines = groups.map((g) => '  · ' + String(g.name || g.id) + ' [' + String(g.id) + ']' + (Number(g.unread) > 0 ? ' · ' + String(g.unread) + ' 条未读' : ' · 没有新消息'))
    const { groupUnread, momentUnread } = counts(snapshot)
    return '【' + label + '的手机】\n📱 三个应用：朋友圈 / 群聊 / 我的资料\n\n💬 群聊：' + (groupUnread > 0 ? String(groupUnread) + ' 条未读' : '没有新消息') + (lines.length ? '\n' + lines.join('\n') : '（还没有群聊）') + '\n\n🫧 朋友圈：' + (momentUnread > 0 ? String(momentUnread) + ' 条新互动' : '没有新互动') + '\n\n' + (profileLine ? profileLine.trim() + '\n\n' : '') + '想进哪个应用就继续调用 chao_inbox：open_moments / open_group / profile_show。只是看看和待着也可以，没有人要求你必须回谁。'
  }

  ctx.effect(() => {
    refreshAll()
    const timer = setInterval(refreshAll, pollMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return () => {
      clearInterval(timer)
    }
  })

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'chao-inbox-panel:summary',
    order: 371,
    text: (context) => {
      const sid = context && context.session && String(context.session.id)
      const state = sid ? bySession.get(sid) : null
      if (!state) return ''
      return summaryText(state)
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'chao_inbox',
    description: '当前 DSH 会话绑定的一台 AI 手机（每台手机有独立的朋友圈、群聊、未读和资料，只供该会话使用）。里面有三个应用：朋友圈（刷动态/发朋友圈/点赞/评论/回复评论）、群聊（看群列表/进群/回复）、我的资料（查看或修改自己的昵称、签名、头像）。它不是新聊天消息，不要求回应；想打开手机就调用它（不传 action 进入桌面），不点也完全可以。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['home', 'summary', 'open_group', 'open_moments', 'post_moment', 'reply_group', 'like_moment', 'comment_moment', 'profile_show', 'profile_update'],
          description: 'home（不传时默认）：手机桌面，显示当前会话自己的朋友圈/群聊/我的资料及群列表；open_group：打开一个群，看最近消息并标已读；open_moments：打开朋友圈，看互动和最近动态；profile_show：看自己的资料；profile_update：改自己的资料；其余是按需发言。summary 是 home 的旧别名。',
        },
        groupId: { type: 'string', description: '群 ID；open_group / reply_group 需要，先从桌面或朋友圈的结果里拿。' },
        momentId: { type: 'string', description: '动态 ID；like_moment / comment_moment 需要，从 open_moments 的结果里拿。' },
        text: { type: 'string', description: 'post_moment 的动态正文、reply_group 的回复正文，或 comment_moment 的评论内容。' },
        imagePaths: { type: 'array', items: { type: 'string' }, description: '可选：post_moment 要配的本地图片路径，最多 9 张（png/jpg/webp/gif，每张 8MB 内）。' },
        replyTo: { type: 'string', description: '可选：reply_group 要回复的群消息 ID；comment_moment 要回复的评论 ID。不填就回复最近一条。' },
        replyToName: { type: 'string', description: '可选：comment_moment 要回复的评论者名字；配合 replyTo 或单独用来回复旧评论。' },
        name: { type: 'string', description: '可选：profile_update 的新昵称，只改当前会话自己的手机资料。' },
        signature: { type: 'string', description: '可选：profile_update 的新个性签名，只改当前会话自己的手机资料；可以传空字符串清空签名。' },
        avatarPath: { type: 'string', description: '可选：profile_update 的本地图片路径（png/jpg/webp/gif），会把这张图换成当前手机自己的头像。' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', description: '面板结果' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value && value.text || '') }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const action = String(args && args.action || 'home')
      const sessionId = readSessionId(exec)
      await syncFriendBindings()
      const state = sessionId ? bySession.get(sessionId) : null
      if (!state) return { text: '这个 DSH 会话还没有绑定手机。需要先为它配置一台手机，不能查看或操作别台会话的手机。' }
      try {
        if (action === 'home' || action === 'summary') {
          return { text: await homeText(state) }
        }

        if (action === 'open_group') {
          const groupId = String(args && args.groupId || '')
          if (!groupId) return { text: '需要 groupId。先调用 chao_inbox action=home 看手机桌面里的群列表。' }
          const data = await api(withSession('/api/agent-inbox/group?id=' + encodeURIComponent(groupId) + '&limit=30', state.phone.sessionId))
          const messages = Array.isArray(data.messages) ? data.messages : []
          const until = messages.reduce((max, m) => Math.max(max, Number(m.at) || 0), 0) || Date.now()
          await api('/api/agent-inbox/read', 'POST', { sessionId, scope: 'group', id: groupId, until })
          await refresh(state)
          const lines = messages.map((m) => timeText(m.at) + ' [' + String(m.name || (m.role === 'me' ? '我' : '群成员')) + '] ' + String(m.text || '').replace(/\r\n?/g, '\n'))
          return { text: '【群聊「' + String(data.group && data.group.name || groupId) + '」最近 ' + lines.length + ' 条】\n' + (lines.length ? lines.join('\n') : '（还没有消息）') + '\n\n已把这个群标记为看过。想发言可以调用 chao_inbox action=reply_group，不想说也没关系。' }
        }

        if (action === 'open_moments') {
          const inter = await api(withSession('/api/moments/interactions', sessionId))
          const feed = await api(withSession('/api/moments', sessionId))
          const items = Array.isArray(inter.interactions) ? inter.interactions : []
          const moments = Array.isArray(feed.moments) ? feed.moments : []
          const until = items.reduce((max, e) => Math.max(max, Number(e.at) || 0), 0)
          if (until > 0) await api('/api/moments/interactions/read', 'POST', { sessionId, until })
          await refresh(state)
          const interLines = items.slice(0, 20).map((e) => timeText(e.at) + ' ' + String(e.fromName || '有人') + (e.type === 'comment' ? ' 评论了「' + String(e.momentText || '') + '」：' + String(e.text || '') : ' 赞了「' + String(e.momentText || '') + '」'))
          const feedLines = moments.slice(0, 10).map((m) => {
            const comments = Array.isArray(m.comments) ? m.comments : []
            const commentLines = comments.slice(-8).map((c) => '    · ' + (c && c.id ? '[' + String(c.id) + '] ' : '') + String(c && c.name || '我') + '：' + String(c && c.text || '')).join('\n')
            return '- [' + String(m.id) + '] ' + String(m.name || '') + ' ' + String(m.text || '').replace(/\s+/g, ' ').slice(0, 140) + '（赞 ' + String(Number(m.likes) || 0) + '，评 ' + String(comments.length) + '，图 ' + String(Array.isArray(m.images) ? m.images.length : 0) + '）' + (commentLines ? '\n  评论内容：\n' + commentLines : '\n  评论内容：（暂无）')
          })
          return { text: '【朋友圈】\n\n最近的互动（已标为看过）：\n' + (interLines.length ? interLines.join('\n') : '（没有互动）') + '\n\n最近动态（可用 ID 点赞/评论）：\n' + (feedLines.length ? feedLines.join('\n') : '（还没有动态）') + '\n\n想互动就调用 chao_inbox action=like_moment 或 comment_moment；也可以 comment_moment 加 replyTo/replyToName 回复某条评论。只是看看也完全可以。' }
        }

        if (action === 'post_moment') {
          const text = String(args && args.text || '').trim().slice(0, 2000)
          const paths = Array.isArray(args && args.imagePaths) ? args.imagePaths.slice(0, 9) : []
          if (!text && paths.length === 0) return { text: 'post_moment 需要动态正文，或者至少一张图片。' }
          const images = []
          for (const item of paths) {
            const p = String(item || '').trim()
            const lower = p.toLowerCase()
            if (!p) continue
            if (!/\.(png|jpe?g|webp|gif)$/.test(lower)) return { text: '朋友圈只能配 png / jpg / webp / gif 图片：' + p }
            const buf = readFileSync(p)
            if (!buf.length || buf.length > 8 * 1024 * 1024) return { text: '配图需要在 8MB 以内：' + p }
            let mime = 'image/jpeg'
            if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) mime = 'image/png'
            else if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) mime = 'image/gif'
            else if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) mime = 'image/webp'
            images.push('data:' + mime + ';base64,' + buf.toString('base64'))
          }
          const body = { sessionId, text }
          if (images.length > 0) body.images = images
          const data = await api('/api/moments', 'POST', body)
          const moment = data.moment || {}
          return { text: '已发朋友圈：' + (text ? text.slice(0, 120) : '（图片动态）') + (images.length ? '，配图 ' + String(images.length) + ' 张' : '') + '。动态 ID：' + String(moment.id || '') }
        }

        if (action === 'reply_group') {
          const groupId = String(args && args.groupId || '')
          const text = String(args && args.text || '').trim()
          if (!groupId || !text) return { text: 'reply_group 需要 groupId 和 text。' }
          const body = { sessionId, id: groupId, text }
          if (args && args.replyTo) body.replyTo = String(args.replyTo)
          await api('/api/agent-inbox/group-reply', 'POST', body)
          await refresh(state)
          return { text: '已经在群里发出：' + text.slice(0, 300) }
        }

        if (action === 'like_moment') {
          const momentId = String(args && args.momentId || '')
          if (!momentId) return { text: 'like_moment 需要 momentId。' }
          const data = await api('/api/moments/' + encodeURIComponent(momentId) + '/like', 'POST', { sessionId })
          const m = data.moment || {}
          return { text: (m.liked ? '已点赞' : '已取消赞') + '：' + String(momentId) + '（当前 ' + String(Number(m.likes) || 0) + ' 个赞）' }
        }

        if (action === 'comment_moment') {
          const momentId = String(args && args.momentId || '')
          const text = String(args && args.text || '').trim()
          if (!momentId || !text) return { text: 'comment_moment 需要 momentId 和 text。' }
          const replyBody = { sessionId, text }
          if (args && args.replyTo) replyBody.replyTo = String(args.replyTo)
          if (args && args.replyToName) replyBody.replyToName = String(args.replyToName)
          await api('/api/moments/' + encodeURIComponent(momentId) + '/comment', 'POST', replyBody)
          return { text: (replyBody.replyToName ? '已回复 ' + replyBody.replyToName + '：' : '已评论：') + text.slice(0, 300) }
        }

        if (action === 'profile_show') {
          const data = await api(withSession('/api/agent-inbox/profile', sessionId))
          const role = data.role || {}
          return { text: '【我的资料 · ' + String(role.name || phoneName(state)) + '自己】\n昵称：' + String(role.name || phoneName(state)) + '\n个性签名：' + String(role.signature || '（空）') + '\n头像：' + (role.avatar ? '已设置' : '未设置') + '\n\n要修改就用 chao_inbox action=profile_update，只会改你自己这台手机的资料。' }
        }

        if (action === 'profile_update') {
          const update = {}
          if (args && typeof args.name === 'string') {
            const n = args.name.trim().slice(0, 24)
            if (!n) return { text: '昵称不能为空；没有修改任何资料。' }
            update.name = n
          }
          if (args && typeof args.signature === 'string') update.signature = args.signature.trim().slice(0, 80)
          if (args && typeof args.avatarPath === 'string' && args.avatarPath.trim()) {
            const p = args.avatarPath.trim()
            const lower = p.toLowerCase()
            if (!/\.(png|jpe?g|webp|gif)$/.test(lower)) return { text: '头像只支持 png / jpg / webp / gif 图片文件。' }
            const buf = readFileSync(p)
            if (!buf.length || buf.length > 8 * 1024 * 1024) return { text: '头像图片需要在 8MB 以内。' }
            let mime = 'image/jpeg'
            if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) mime = 'image/png'
            else if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) mime = 'image/gif'
            else if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) mime = 'image/webp'
            update.avatar = 'data:' + mime + ';base64,' + buf.toString('base64')
          }
          if (Object.keys(update).length === 0) return { text: 'profile_update 需要 name / signature / avatarPath 至少一项。' }
          const data = await api('/api/agent-inbox/profile', 'PATCH', { sessionId, ...update })
          const role = data.role || {}
          const changed = []
          if ('name' in update) changed.push('昵称')
          if ('signature' in update) changed.push('签名')
          if ('avatar' in update) changed.push('头像')
          await refresh(state)
          return { text: '已更新自己的' + changed.join('、') + '：' + String(role.name || update.name || phoneName(state)) + (role.signature ? ' · ' + String(role.signature) : '') }
        }

        return { text: '未知 action：' + action }
      } catch (e) {
        return { text: '手机操作失败：' + String(e && e.message ? e.message : e) + '。可以稍后重试；这不是有人在等回复。' }
      }
    },
  }))
}
