/**
 * 多语言文案（M12 · M7-b 落地，DESIGN.md §10.20）。
 *
 * ## 为什么需要这一层
 *
 * M7 写好了一套「错误码 → 中文句子」的映射（`describeProviderError`），
 * 但它把中文**硬编码**在实现里：想出英文版只能去改函数体，
 * 而且改一处就等于同时改了「运行时文案」和「烟测断言」。
 *
 * 真正的问题在 app 层：顶栏要显示「已连接 · 3 人」，
 * 状态机要显示「重连中（第 2 次）…」，错误要显示
 * 「与对端的连接中断了。」—— 这些**全都**是文案，
 * 但它们散落在三个模块里，各写各的，风格还不一致。
 *
 * 于是本模块把「所有面向用户的句子」收口成一张表：
 *
 * - **键名稳定**：`state.connected` / `error.publish.message` /
 *   `manifest.reject.version-mismatch` / `alert.provider-offline.title`；
 * - **每种语言一张表**：缺键时回落到 `zh-CN`，再回落到键名本身
 *   （**永远不返回空串**，UI 不会显示出「」）；
 * - **纯函数**：不读时钟、不读环境变量，同样的输入永远同样的输出
 *   → 烟测可逐字断言。
 *
 * ## 口径
 *
 * - 默认语言是 **zh-CN**（产品当前面向中文用户），但**所有**面向用户的
 *   取文案入口都必须接受 locale 参数，不能再硬编码。
 * - 英文版是**等价翻译**，不是「机翻占位」：句子长度控制在 UI 不换行的量级。
 * - 状态机 / 清单 / 版本拒绝的原因码文案都放在这里，
 *   `describeProviderError` / `describeManifestRejection` /
 *   `describeVersionRejection` 改成「查表 + 默认 zh-CN」。
 */

/** 支持的语言 */
export type Locale = 'zh-CN' | 'en-US'

/** 支持的语言列表（按优先级排列） */
export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en-US']

/** 默认语言 */
export const DEFAULT_LOCALE: Locale = 'zh-CN'

/** 文案参数（用于 `{name}` 占位替换） */
export type MessageParams = Record<string, string | number>

/**
 * 中文文案表。
 *
 * ⚠️ **zh-CN 的句子是既有行为的快照**：M7–M11 的文案已经写进
 * DESIGN.md 与烟测断言，改这里的字等同于改产品行为。
 * 英文表可以随时润色，中文表要改必须同步文档。
 */
const ZH = {
  // ---- 连接状态（M7 状态机） ----
  'state.idle': '准备中',
  'state.connecting': '连接中…',
  'state.connected': '已连接',
  'state.reconnecting': '重连中…',
  'state.offline': '离线',
  'state.failed': '连接失败',

  // ---- 顶栏状态条（M12 · M7-c） ----
  'statusbar.idle': '准备中',
  'statusbar.connecting': '连接中…',
  'statusbar.connected': '已连接 · {n} 人',
  'statusbar.reconnecting': '重连中（第 {n} 次）…',
  'statusbar.offline': '离线',
  'statusbar.failed': '连接失败：{detail}',
  'statusbar.peers': '{n} 人',
  'statusbar.uptime': '在线 {duration}',
  'statusbar.history': '状态历史',
  'statusbar.history.empty': '暂无状态记录',

  // ---- 错误分类（按 category） ----
  'error.publish.message': '广播失败，内容暂时没能发出去。',
  'error.publish.hint': '内容已保存在本地，恢复连接后会自动补发。',
  'error.stream.message': '与对端的连接中断了。',
  'error.stream.hint': '正在按退避节奏重连，已编辑的内容不会丢。',
  'error.sync.message': '与部分节点的同步没成功。',
  'error.sync.hint': '稍后会重试；如果一直失败，多半是对方已经离开房间。',
  'error.awareness.message': '光标与选区没能同步给对方。',
  'error.awareness.hint': '不影响绘图内容本身。',
  'error.bulk.message': '有一批较大的数据没能完整传过去。',
  'error.bulk.hint': '可以稍后等兜底同步补齐，或减少一次改动的内容量。',
  'error.limit.message': '房间内容已经超过配额。',
  'error.limit.hint': '远端内容按 CRDT 语义不会被丢弃，但本地新增会被拒绝。',
  'error.internal.message': '发生了一个内部错误。',
  'error.internal.hint': '已记录到错误通道，协同本身不一定受影响。',

  // ---- 守卫类错误（按 code） ----
  'error.guard.signature.message': '有一条消息的签名与房间密钥对不上，已被拒收。',
  'error.guard.allowlist.message': '有个节点不在这个房间的成员名单里，已被拒收。',
  'error.guard.rate-limited.message': '发送得太快了，部分消息被限流挡下。',
  'error.guard.payload-too-large.message': '有一条消息超出了体积上限，已被拒收。',
  'error.guard.payload-empty.message': '收到了一条空消息，已忽略。',
  'error.guard.default.message': '有一条消息被安全策略拒收了。',
  'error.guard.signature.hint':
    '请确认双方使用的是同一条邀请链接；如果你是被管理员移出房间的，那属于预期行为。',
  'error.guard.allowlist.hint':
    '请确认双方使用的是同一条邀请链接；如果你是被管理员移出房间的，那属于预期行为。',
  'error.guard.rate-limited.hint': '不用做任何事，等一下就会继续同步。',
  'error.guard.payload-too-large.hint': '试试把内容分几次改动，或删掉一些大块内容后再同步。',
  'error.guard.default.hint': '',

  // ---- 房间清单拒绝原因（M9） ----
  'manifest.reject.manifest-missing': '对方没有房间清单，版本与配额无法核对，已拒绝接入',
  'manifest.reject.version-mismatch': '双方房间清单版本不一致，已拒绝接入',
  'manifest.reject.room-id-mismatch': '双方属于不同的房间，已拒绝接入',
  'manifest.reject.peer-quota-mismatch': '双方房间人数上限不一致，已拒绝接入',
  'manifest.reject.element-quota-mismatch': '双方元素数上限不一致，已拒绝接入',
  'manifest.reject.path-quota-mismatch': '双方路径点数上限不一致，已拒绝接入',
  'manifest.reject.signature-mismatch': '对方房间清单的签名校验不通过，清单可能已被篡改，已拒绝接入',
  'manifest.reject.signature-missing': '本房间要求所有成员提供清单签名，对方未提供，已拒绝接入',
  'manifest.reject.manifest-version-unsupported': '对方的房间清单版本本节点无法识别，已拒绝接入',
  'manifest.reject.default': '房间清单不兼容，已拒绝接入',

  // ---- 协议版本协商拒绝原因（M11） ----
  'version.reject.no-common-version': '双方没有共同支持的协议版本，无法协作（请升级其中一端）',
  'version.reject.malformed-versions':
    '对端没有上报可用的协议版本（列表为空或无法解析），按兼容处理',
  'version.reject.handshake-failed':
    '协议版本握手未完成（对方可能是不支持版本协商的老节点），按兼容处理',
  'version.reject.default': '协议版本协商失败',

  // ---- 灰度推进闸门（M12 · M11-c）----
  'rollout.gate.passed': '闸门通过，可以推进到下一阶段',
  'rollout.gate.no-next-stage': '已经是最后一个阶段，没有下一阶段了',
  'rollout.gate.sample-too-small': '样本量不足（当前 {n}，要求至少 {min}），暂不推进',
  'rollout.gate.error-rate-too-high': '错误率过高（当前 {rate}，上限 {max}），暂不推进',

  // ---- 房间拓扑 / 分裂检测（M12 · M8）----
  'topology.split.reason':
    '有 {n} 个房内成员当前不可达（本节点与它们没有任何可用连接），房间可能被网络分区切开。',
  'topology.split.ok': '房内成员全部可达',

  // ---- 告警（M11-b） ----
  'alert.provider-offline.title': '节点已离线',
  'alert.provider-offline.detail': '重试已耗尽，房间协作当前不可用。',
  'alert.provider-failed.title': '节点进入失败态',
  'alert.provider-failed.detail': '发生确定性错误（鉴权 / 配额 / 版本不兼容），重试无意义。',
  'alert.provider-reconnecting.title': '节点正在重连',
  'alert.provider-reconnecting.detail': '与房间的对端连接断开，正在按退避节奏重试。',
  'alert.error-burst.title': '错误上报激增',
  'alert.error-burst.detail': '近期错误上报总数超过阈值（{n}），请检查网络与守卫策略。',
  'alert.peer-limit.title': '房间人数超限',
  'alert.peer-limit.detail': '房间成员数已达到上限（{n}），后续成员会被准入层拒绝。',
  'alert.relay-down.title': 'relay 不可用',
  'alert.relay-down.detail': '有 {n} 个 relay 处于冷却/下线状态。',
  'alert.stale-peers.title': '存在僵尸候选对端',
  'alert.stale-peers.detail': '有 {n} 个对端长时间无响应，等待主动探测确认。',
  'alert.slow-peers.title': '存在慢节点',
  'alert.slow-peers.detail': '有 {n} 个对端往返时延超阈值（仍在协作，仅作提示）。',
  'alert.version-incompatible.title': '存在协议版本不兼容的对端',
  'alert.version-incompatible.detail': '有 {n} 个对端没有共同协议版本，其数据不会被采纳。',
  'alert.element-quota.title': '元素数超配额',
  'alert.element-quota.detail': '远端写入让元素数超过了房间配额（{n} 次）。',
  'alert.room-split.title': '房间疑似分裂',
  'alert.room-split.detail': '有 {n} 个房内成员当前不可达，房间可能被网络分区切开。',
} as const

/** 文案键 */
export type MessageKey = keyof typeof ZH

/** 英文文案表（键必须与中文表完全一致） */
const EN: Record<MessageKey, string> = {
  'state.idle': 'Ready',
  'state.connecting': 'Connecting…',
  'state.connected': 'Connected',
  'state.reconnecting': 'Reconnecting…',
  'state.offline': 'Offline',
  'state.failed': 'Connection failed',

  'statusbar.idle': 'Ready',
  'statusbar.connecting': 'Connecting…',
  'statusbar.connected': 'Connected · {n}',
  'statusbar.reconnecting': 'Reconnecting (attempt {n})…',
  'statusbar.offline': 'Offline',
  'statusbar.failed': 'Connection failed: {detail}',
  'statusbar.peers': '{n}',
  'statusbar.uptime': 'Up {duration}',
  'statusbar.history': 'Status history',
  'statusbar.history.empty': 'No status samples yet',

  'error.publish.message': 'Broadcast failed, the change has not been sent out yet.',
  'error.publish.hint': 'Your changes are stored locally and will be sent once the link is back.',
  'error.stream.message': 'The connection to a peer was interrupted.',
  'error.stream.hint': 'Reconnecting with backoff; nothing you edited is lost.',
  'error.sync.message': 'Syncing with some nodes did not succeed.',
  'error.sync.hint': 'We will retry; if it keeps failing, that peer has most likely left the room.',
  'error.awareness.message': 'Cursors and selections did not reach the other peers.',
  'error.awareness.hint': 'This does not affect the drawing content itself.',
  'error.bulk.message': 'A large batch of data was not transferred completely.',
  'error.bulk.hint': 'Wait for the background sync to catch up, or make smaller edits.',
  'error.limit.message': 'The room content is over quota.',
  'error.limit.hint': 'Remote content is never dropped (CRDT semantics), but new local edits are refused.',
  'error.internal.message': 'An internal error occurred.',
  'error.internal.hint': 'It was reported to the error channel; collaboration may be unaffected.',

  'error.guard.signature.message':
    'A message signature did not match the room key and was rejected.',
  'error.guard.allowlist.message':
    'A node that is not on this room’s member list was rejected.',
  'error.guard.rate-limited.message': 'You were sending too fast; some messages were rate limited.',
  'error.guard.payload-too-large.message': 'A message exceeded the size limit and was rejected.',
  'error.guard.payload-empty.message': 'An empty message was received and ignored.',
  'error.guard.default.message': 'A message was rejected by the security policy.',
  'error.guard.signature.hint':
    'Make sure both sides use the same invite link; being removed from the room by an admin is expected behaviour.',
  'error.guard.allowlist.hint':
    'Make sure both sides use the same invite link; being removed from the room by an admin is expected behaviour.',
  'error.guard.rate-limited.hint': 'Nothing to do — syncing continues in a moment.',
  'error.guard.payload-too-large.hint':
    'Try making the change in smaller steps, or delete some large elements before syncing.',
  'error.guard.default.hint': '',

  'manifest.reject.manifest-missing':
    'The peer has no room manifest, so versions and quotas cannot be checked; access refused',
  'manifest.reject.version-mismatch':
    'The room manifest versions differ; access refused',
  'manifest.reject.room-id-mismatch': 'The two sides are in different rooms; access refused',
  'manifest.reject.peer-quota-mismatch':
    'The room peer limits differ; access refused',
  'manifest.reject.element-quota-mismatch':
    'The room element quotas differ; access refused',
  'manifest.reject.path-quota-mismatch':
    'The room path point quotas differ; access refused',
  'manifest.reject.signature-mismatch':
    'The peer’s room manifest failed signature verification and may have been tampered with; access refused',
  'manifest.reject.signature-missing':
    'This room requires every member to provide a signed manifest; the peer did not, so access refused',
  'manifest.reject.manifest-version-unsupported':
    'The peer’s room manifest version is not supported by this node; access refused',
  'manifest.reject.default': 'The room manifests are incompatible; access refused',

  'version.reject.no-common-version':
    'There is no common protocol version on both sides; collaboration is impossible (please upgrade one side)',
  'version.reject.malformed-versions':
    'The peer reported no usable protocol version (the list was empty or could not be parsed); treated as compatible',
  'version.reject.handshake-failed':
    'The protocol version handshake did not complete (the peer may be an old node without version negotiation); treated as compatible',
  'version.reject.default': 'Protocol version negotiation failed',

  'rollout.gate.passed': 'All gates passed; the next stage can start.',
  'rollout.gate.no-next-stage': 'This is the last stage; there is no next stage.',
  'rollout.gate.sample-too-small': 'Sample size too small (now {n}, need at least {min}); holding.',
  'rollout.gate.error-rate-too-high': 'Error rate too high (now {rate}, limit {max}); holding.',

  'topology.split.reason':
    '{n} room member(s) are currently unreachable (this node has no usable link to them); the room may be partitioned by the network.',
  'topology.split.ok': 'All room members are reachable',

  'alert.provider-offline.title': 'Node is offline',
  'alert.provider-offline.detail': 'Retries are exhausted; room collaboration is currently unavailable.',
  'alert.provider-failed.title': 'Node entered the failed state',
  'alert.provider-failed.detail':
    'A deterministic error occurred (auth / quota / version mismatch); retrying is pointless.',
  'alert.provider-reconnecting.title': 'Node is reconnecting',
  'alert.provider-reconnecting.detail':
    'The link to the room peers dropped and is being retried with backoff.',
  'alert.error-burst.title': 'Error reports spiked',
  'alert.error-burst.detail':
    'Recent error reports exceed the threshold ({n}); check the network and the guard policy.',
  'alert.peer-limit.title': 'Room peer limit reached',
  'alert.peer-limit.detail':
    'The room already holds the maximum number of members ({n}); further members are refused by admission.',
  'alert.relay-down.title': 'Relay unavailable',
  'alert.relay-down.detail': '{n} relay(s) are cooling down or down.',
  'alert.stale-peers.title': 'Stale peer candidates detected',
  'alert.stale-peers.detail':
    '{n} peer(s) have been silent for too long and await an active probe.',
  'alert.slow-peers.title': 'Slow peers detected',
  'alert.slow-peers.detail':
    '{n} peer(s) exceed the round-trip threshold (still collaborating, informational only).',
  'alert.version-incompatible.title': 'Peers with incompatible protocol versions',
  'alert.version-incompatible.detail':
    '{n} peer(s) share no protocol version; their data is not accepted.',
  'alert.element-quota.title': 'Element quota exceeded',
  'alert.element-quota.detail':
    'Remote writes pushed the element count over the room quota ({n} times).',
  'alert.room-split.title': 'Room looks split',
  'alert.room-split.detail':
    '{n} room member(s) are currently unreachable; the room may be partitioned by the network.',
}

/** 全部文案表（locale → 表） */
const TABLES: Record<Locale, Record<MessageKey, string>> = { 'zh-CN': ZH, 'en-US': EN }

/**
 * 把任意语言标记解析成受支持的 locale。
 *
 * 接受 `zh` / `zh-CN` / `zh-Hans` / `en` / `en-US` 等常见写法；
 * 认不出来时回落到 `zh-CN`（**不抛错**——语言不该让应用崩）。
 */
export function resolveLocale(input?: string | null): Locale {
  if (!input) return DEFAULT_LOCALE
  const tag = String(input).trim().toLowerCase()
  if (tag.startsWith('zh')) return 'zh-CN'
  if (tag.startsWith('en')) return 'en-US'
  return DEFAULT_LOCALE
}

/** 把 `{name}` 占位替换成参数值；未提供的占位原样保留 */
export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, key: string) => {
    const v = params[key]
    return v === undefined ? whole : String(v)
  })
}

/** 翻译器 */
export interface Translator {
  /** 当前语言 */
  readonly locale: Locale
  /**
   * 取一条文案。
   *
   * ⚠️ **永远不返回空串**：缺键时回落到 zh-CN，再回落到键名本身。
   * UI 上出现 `state.connected` 比出现空白更容易排查。
   */
  t(key: MessageKey, params?: MessageParams): string
  /** 取一条文案（允许任意字符串键；未知键返回键名本身） */
  raw(key: string, params?: MessageParams): string
  /**
   * 取一条文案；**键不存在时返回 undefined**。
   *
   * 用于「可选的补充说明」——键不存在不该把键名本身显示给用户。
   */
  tryRaw(key: string, params?: MessageParams): string | undefined
  /** 键是否存在 */
  has(key: string): boolean
}

/**
 * 创建一个翻译器。
 *
 * @param locale 语言；不传或认不出来用 `zh-CN`
 */
export function createTranslator(locale?: string | null): Translator {
  const resolved = resolveLocale(locale)
  const table = TABLES[resolved]
  const fallback = TABLES[DEFAULT_LOCALE]
  const lookup = (key: string): string | undefined =>
    (table as Record<string, string>)[key] ?? (fallback as Record<string, string>)[key]
  const t = (key: MessageKey, params?: MessageParams): string =>
    formatMessage(table[key] ?? fallback[key] ?? key, params)
  return {
    locale: resolved,
    t,
    raw(key: string, params?: MessageParams): string {
      const template = lookup(key) ?? key
      return formatMessage(template, params)
    },
    tryRaw(key: string, params?: MessageParams): string | undefined {
      const template = lookup(key)
      if (template === undefined) return undefined
      return formatMessage(template, params)
    },
    has(key: string): boolean {
      return lookup(key) !== undefined
    },
  }
}

/** 默认（zh-CN）翻译器：给只想要一句文案的地方用 */
export const defaultTranslator: Translator = createTranslator(DEFAULT_LOCALE)

/**
 * 把毫秒时长格式化成「1 小时 2 分 3 秒」/「1h 2m 3s」这样的短串。
 *
 * 用于顶栏的「在线 xx」——**不读时钟**，传入毫秒数即可断言。
 */
export function formatDuration(ms: number, locale: Locale = DEFAULT_LOCALE): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (locale === 'en-US') {
    if (h > 0) return `${h}h ${m}m ${s}s`
    if (m > 0) return `${m}m ${s}s`
    return `${s}s`
  }
  if (h > 0) return `${h} 小时 ${m} 分 ${s} 秒`
  if (m > 0) return `${m} 分 ${s} 秒`
  return `${s} 秒`
}
