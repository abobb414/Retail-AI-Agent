/**
 * SSE 传输与多轮检索查询工具。
 *
 * 从 chat.post.ts 拆出，保持主接口只关注「检索 → 选择 → 验钞」主链路。
 */

import type { H3Event } from 'h3'
import type { CandidateItem, CandidatesPayload } from './catalogClient'

export interface IncomingMessage {
  role: 'assistant' | 'user'
  content: string
}

export type Engine = 'llm' | 'catalog'

/**
 * SSE 心跳间隔。
 *
 * 2026-10-02 实测出来的必要性：定品链路在等待上游响应期间可能几十秒无字节输出，
 * 5s 一次的空注释行不改变协议语义，但能避免中间代理空闲回收或跨境 RST。
 */
export const SSE_HEARTBEAT_MS = 5_000

const STAGE_LABELS: Record<string, string> = {
  intent: '正在理解你的需求',
  ambient: '正在查当地天气',
  retrieval: '正在从在售商品库检索',
  select: '正在为你比对候选',
  verify: '正在核验货号与价格',
}

export function writeEvent(event: H3Event, name: string, data: unknown) {
  const res = event.node.res

  // 客户端断开后继续 write 会抛 ERR_STREAM_DESTROYED。SSE 是「尽力送达」：
  // 写不进去就不写，但这个异常绝不能把降级或兜底链路带崩。
  if (res.writableEnded || res.destroyed) {
    return
  }

  try {
    res.write(`event: ${name}\n`)
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  } catch (error) {
    console.warn(
      '[chat] 事件写入失败（客户端可能已断开）：',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** 空注释行是 SSE 标准里合法的「心跳」，客户端会直接忽略。 */
export function writeHeartbeat(event: H3Event) {
  const res = event.node.res

  if (res.writableEnded || res.destroyed) {
    return
  }

  try {
    res.write(': ping\n\n')
  } catch {
    // 连接不可写：交给后续写事件时的守卫处理。
  }
}

/**
 * 阶段进度事件（G4）：label 用用户能懂的话，不暴露内部实现细节。
 */
export function emitStage(event: H3Event, stage: string, extra: Record<string, unknown> = {}) {
  writeEvent(event, 'stage', { stage, label: STAGE_LABELS[stage] ?? stage, ...extra })
}

/** 单次请求最多保留的对话条数与单条最大字符数：温和截断，防超长上下文烧 token。 */
const MAX_MESSAGES = 20
const MAX_MESSAGE_CHARS = 2000

/** 客户端传什么都可能：丢掉结构不对的条目，别让一条脏数据把整个接口打成 500。 */
export function sanitizeMessages(raw: unknown): IncomingMessage[] {
  if (!Array.isArray(raw)) {
    return []
  }

  return raw
    .filter(
      (message): message is IncomingMessage =>
        (message?.role === 'user' || message?.role === 'assistant') && typeof message.content === 'string',
    )
    .slice(-MAX_MESSAGES)
    .map((message) => ({
      role: message.role,
      content: message.content.length > MAX_MESSAGE_CHARS
        ? message.content.slice(0, MAX_MESSAGE_CHARS)
        : message.content,
    }))
}

export function getLatestUserText(messages: IncomingMessage[]) {
  return [...messages]
    .reverse()
    .find((message) => message.role === 'user')
    ?.content
    .trim() ?? ''
}

/** 只保留有内容的对话轮次，供大模型读取上下文。 */
export function toChatHistory(messages: IncomingMessage[]) {
  return messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => ({ role: message.role, content: message.content.trim() }))
    .filter((message) => message.content.length > 0)
}

export function sanitizeExcludedSkuIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }

  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
    if (result.length >= 50) break
  }
  return result
}

function normalizeIntentText(message: string) {
  return message.toLowerCase().replace(/\s+/g, '')
}

function isStandaloneProductRequest(message: string) {
  const text = normalizeIntentText(message)
  const hasKind = /服饰|服装|外套|冲锋衣|羽绒服|跑鞋|运动鞋|鞋|裤|数码|手机|平板|电脑屏幕|电脑|轻薄本|办公本|游戏本|笔记本|显示器|显示屏|外接屏|耳机|键盘|鼠标|键鼠|手机壳|固态硬盘|硬盘|存储卡|电器|空调|冰箱|洗衣机|干衣机|厨房电器|家具|沙发|床|桌|椅|收纳|家居用品|家居日用|保温杯|水杯|茶杯|床品|餐具|香薰|个护|护手霜|护肤|食品|零食|宠物|母婴|文具|办公|灯|照明|玩具|围巾|口罩|太阳镜/.test(text)
  const hasReference = /这个|它|上面|刚才|同款|类似/.test(text)
  const hasTargetedShoppingCue = /(?:想要|买)(?:(?:一|个|套|台|把|张|件|双|款|块|副|部|条|只)\s*)?(?:服饰|服装|外套|冲锋衣|羽绒服|跑鞋|运动鞋|鞋|裤|数码|手机|平板|电脑屏幕|电脑|轻薄本|办公本|游戏本|笔记本|显示器|显示屏|外接屏|耳机|键盘|鼠标|键鼠|手机壳|固态硬盘|硬盘|存储卡|电器|空调|冰箱|洗衣机|干衣机|厨房电器|家具|沙发|床|桌|椅|收纳|家居用品|家居日用|保温杯|水杯|茶杯|床品|餐具|香薰|个护|护手霜|护肤|食品|零食|宠物|母婴|文具|办公|灯|照明|玩具|围巾|口罩|太阳镜)/.test(text)
  const hasStandaloneCue = /推荐|想买|想找|需要|有没有|给我|购买|选购|看看|看下|换看|逛逛|放宽|不限|去掉预算|预算|价格|价位|不超过|不高于|元|块|人民币|rmb|cny/.test(text) || hasTargetedShoppingCue

  return hasKind && !hasReference && hasStandaloneCue
}

/** 把多轮对话压成一句给 Worker 的检索问题（纯文本处理，几十微秒）。 */
export function buildRetrievalQuery(messages: IncomingMessage[]) {
  const userMessages = messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content.trim())
    .filter(Boolean)

  if (userMessages.length === 0) {
    return ''
  }

  const latest = userMessages.at(-1) ?? ''

  if (isStandaloneProductRequest(latest)) {
    return latest
  }

  return userMessages.slice(-4).join('；')
}

export function isSwapOrCheaperIntent(message: string): boolean {
  const text = normalizeIntentText(message)
  return /换一款|换一个|换个|换一换|别的款|其他款|其它款|再推荐|太贵|贵了|平替|便宜点|便宜些|更便宜|低价|性价比更高|预算低/.test(text)
}

export function isBundleRequest(message: string): boolean {
  const text = normalizeIntentText(message)
  return /一套|全套|整套|穿搭|搭配|全家桶/.test(text)
}

export function buildBundleSlotQueries(query: string): string[] {
  if (!isBundleRequest(query)) {
    return []
  }

  const text = normalizeIntentText(query)
  if (/户外|徒步|登山|爬山|露营|滑雪|五台山|高海拔|冲锋衣|雪山|防风|防寒|装备|抗寒/.test(text)) {
    return [
      `${query} 冲锋衣 外套`,
      `${query} 羽绒服 抓绒 保暖中层`,
      `${query} 冲锋裤 登山鞋 徒步鞋`,
    ]
  }

  if (/穿搭|服饰|服装|衣服|通勤|秋冬|春夏|男士|女士|出门|穿什么|上班/.test(text)) {
    return [
      `${query} 外套 上衣`,
      `${query} 裤子 下装`,
      `${query} 鞋 靴`,
    ]
  }

  return []
}

const MAX_BUNDLE_CANDIDATES = 12

export function mergeBundlePayloads(
  results: Array<{ payload: CandidatesPayload | null; error?: string; latencyMs: number }>,
): { payload: CandidatesPayload | null; error?: string; latencyMs: number } {
  const validResults = results.filter(
    (item): item is { payload: CandidatesPayload; error?: string; latencyMs: number } => Boolean(item.payload),
  )
  const maxLatency = results.reduce((max, item) => Math.max(max, item.latencyMs), 0)

  if (validResults.length === 0) {
    return {
      payload: null,
      error: results.find((item) => item.error)?.error ?? '商品库不可用',
      latencyMs: maxLatency,
    }
  }

  const merged: CandidateItem[] = []
  const seen = new Set<string>()
  const maxSlotLen = Math.max(...validResults.map((item) => item.payload.candidates.length), 0)

  // 轮询交错合并，确保 2–3 个子槽位都能均衡进入 Top 12 候选池
  for (let i = 0; i < maxSlotLen && merged.length < MAX_BUNDLE_CANDIDATES; i++) {
    for (const item of validResults) {
      const candidate = item.payload.candidates[i]
      if (!candidate || seen.has(candidate.sku_id)) continue
      seen.add(candidate.sku_id)
      merged.push(candidate)
      if (merged.length >= MAX_BUNDLE_CANDIDATES) break
    }
  }

  const evidenceSet = new Set<string>()
  let bestNote = ''
  let bestProfile: CandidatesPayload['profile']
  let maxRetrievalMs = 0

  for (const item of validResults) {
    if (item.payload.constraints?.note && item.payload.constraints.note.length > bestNote.length) {
      bestNote = item.payload.constraints.note
    }
    for (const ev of item.payload.constraints?.evidence ?? []) {
      if (ev) evidenceSet.add(ev)
    }
    if (!bestProfile && item.payload.profile) {
      bestProfile = item.payload.profile
    }
    if (typeof item.payload.retrieval_ms === 'number') {
      maxRetrievalMs = Math.max(maxRetrievalMs, item.payload.retrieval_ms)
    }
  }

  return {
    payload: {
      candidates: merged,
      constraints: { note: bestNote, evidence: [...evidenceSet] },
      valid_ids: merged.map((candidate) => candidate.sku_id),
      profile: bestProfile,
      retrieval_ms: maxRetrievalMs || maxLatency,
    },
    latencyMs: maxLatency,
  }
}
