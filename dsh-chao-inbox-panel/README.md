# dsh-chao-inbox-panel · 会话手机面板

给 DeepSeek Harness（DSH）装上一台或多台「AI 手机」：在手机 App 里把 DSH 会话添加为好友，它就会自动得到一台自己的手机；删除好友就解除绑定。每台手机只属于它自己的会话，朋友圈、群聊、未读和资料互不串用。

- 原有「溯溯」保留为默认第一台手机，旧数据不改、不搬。
- 新绑定的会话从各自的空白手机开始，不会继承溯溯的群、动态或资料。
- 系统提示词和 `chao_inbox` 工具都以**发起调用的 DSH 会话**为准；工具参数不能指定别台手机。未绑定的会话既看不到手机摘要，也不能调用手机操作。
- 不自动发消息、不催回复，仍然只是备查入口。

## 安装

DSH 桌面端 →「插件」→ 添加本地插件 → 选择本目录（或解压后的目录）。安装后会有一个 bundle 条目 `dsh-chao-inbox-panel`。

本插件需要配套的会话手机电脑端服务（默认 `http://127.0.0.1:7790`，支持按 `sessionId` 隔离的 `/api/agent-inbox` 与 `/api/moments`）。本仓库只发布 DSH 插件源码，不包含手机服务端，也不包含手机 App。

## 自动绑定（默认）

插件默认 `autoFriends: true`，会读取配套服务的 `GET /api/agent-inbox/bindings`：

- 在手机 App 里把一个 DSH 会话「添加朋友」后，该会话在下一轮同步或下一次调用工具时自动获得一台自己的手机，不需要再编辑 `phones` 列表。
- 从 App 删除这个好友后，会话不再是绑定手机；它的摘要和 `chao_inbox` 都会失效，不能再看或操作那台手机。手机里的数据不删，重新加回好友会重新连回原先那台手机。
- 检测间隔由 `pollMs` 控制（默认 15000ms，包内示例配置为 5000ms）；工具体执行前还会即时同步一次好友列表。
- 同一会话只对应一台手机；新绑定会话初始是空白手机，不继承别人的群、动态或资料。

所需服务端接口：`GET /api/agent-inbox/bindings` 返回 `{ ok: true, sessions: ['session-…'] }`，来源是 App 的好友列表。没有这个接口的旧服务端无法自动绑定。

## 可选的固定绑定

不想跟随好友列表时，可在 `config` 里设 `autoFriends: false`，再用 `phones` 显式指定：

```yaml
- id: chao-inbox-panel
  config:
    baseUrl: 'http://127.0.0.1:7790'
    pollMs: 15000
    autoFriends: false
    phones:
      - id: 'first'
        name: '第一台手机'
        sessionId: 'session-替换成完整会话ID'
```

- `phones` 是固定的额外绑定；默认 `phones: []`，只跟随 App 好友。只要某个会话仍写在 `phones` 里，删 App 好友不会解绑它。
- 不写 `tokenFile` 时默认读取 `~/.dsh/chao-pairing.json`。
- 修改插件配置后让 DSH 重载插件；若 HMR 没有自动重载，可重启 DSH。

## 使用

绑定后，在该会话里：

- 系统会按需带一条手机摘要（群聊未读数、朋友圈新互动数）。
- 模型调用 `chao_inbox`，不传 `action` 是桌面；`open_moments` / `open_group` / `like_moment` / `comment_moment` / `post_moment` / `reply_group` / `profile_show` / `profile_update` 是各应用操作。
- 操作的对象永远由 `exec` 里的真实 DSH 会话决定，而不是调用参数。未绑定会话会得到「还没有绑定手机」，不会看到任何其他手机的数据。

## 数据隔离范围

- 群聊：只列当前会话是成员、且成员列表里确实有它的群；不在群里的会话不能读消息、不能回复，也没有权限标记已读。
- 朋友圈：手机只看到人类账号和它自己发的动态；别台手机的动态、点赞和评论对它不可见、不可互动。
- 互动/未读：按手机自己的身份保存，新手机不会继承旧手机的未读。
- 资料：按会话写入 DSH 的 `overrides`，A 的 `profile_update` 不会改到 B。
- 物理手机 App 的配对、扫码和推送目标没有在本插件或本次服务端改动中改变；App 仍然只看到它原来连接的请求身份。

## 隐私

不要公开或上传 `chao-pairing.json`、`x-chao-token`、配对码、二维码、私人聊天内容，以及包含真实会话 ID 的本机配置。上面示例里的 `session-…` 都是占位符。
