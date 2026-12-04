import type { ChatMessage, Recommendation } from '~/types/recommendation'
import {
  SHOWCASE_PRESETS,
  getShowcasePreset,
  type ShowcaseId,
} from '~/constants/showcases'

interface StreamTarget {
  assistantMessage: ChatMessage
  activeRecommendation: Ref<Recommendation | null>
  recommendedSkuIds: Set<string>
}

function recordSkuId(bucket: Set<string>, recommendation?: Recommendation | null) {
  const id = typeof recommendation?.sku_id === 'string' ? recommendation.sku_id.trim() : ''
  if (id) {
    bucket.add(id)
  }
}

/** 按空行切出完整的 SSE 事件块；末尾不完整的那段留给下一次拼接。 */
function splitServerEvents(buffer: string) {
  const parts = buffer.split('\n\n')
  return {
    complete: parts.slice(0, -1),
    remainder: parts.at(-1) ?? '',
  }
}

function applyServerEvent(rawEvent: string, { assistantMessage, activeRecommendation, recommendedSkuIds }: StreamTarget) {
  const lines = rawEvent.split('\n')
  const eventName = lines.find((line) => line.startsWith('event:'))?.slice(6).trim()
  const payload = lines.find((line) => line.startsWith('data:'))?.slice(5).trim()

  if (!eventName || !payload) {
    return
  }

  let data: Record<string, any>
  try {
    data = JSON.parse(payload)
  } catch {
    // 单条数据损坏不应毁掉整轮回复，跳过即可。
    return
  }

  if (eventName === 'chunk' && data.text) {
    assistantMessage.content += data.text
    // 已经有正文了，阶段提示就没必要了 —— 留着反而像「还在等」。
    assistantMessage.stage = undefined
    return
  }

  if (eventName === 'stage' && data.label) {
    // 阶段事件只对「还没有正文」的那段等待有意义。
    assistantMessage.stage = data.label
    return
  }

  if (eventName === 'product' && data.product) {
    assistantMessage.recommendation = data.product
    assistantMessage.stage = undefined
    activeRecommendation.value = data.product
    recordSkuId(recommendedSkuIds, data.product)
    return
  }

  if (eventName === 'done') {
    assistantMessage.stage = undefined
    return
  }

  // meta 可能带多种信息：三态状态、快捷追问、套装多卡、实时天气注脚、以及卡片是否保留。
  if (eventName === 'meta') {
    if (data.ambient_note) assistantMessage.ambientNote = data.ambient_note
    if (data.status === 'recommend' || data.status === 'clarify' || data.status === 'abstain') {
      assistantMessage.status = data.status
    }
    if (Array.isArray(data.quick_replies)) {
      assistantMessage.quick_replies = data.quick_replies
    }

    // 非定品阶段（思考中 / 追问 / 无货）没有卡片，清掉上一轮残留。
    if (data.stage && data.stage !== 'rag_recommendation') {
      assistantMessage.recommendation = null
      assistantMessage.recommendations = undefined
      activeRecommendation.value = null
      return
    }

    if (Array.isArray(data.recommendations) && data.recommendations.length > 0) {
      assistantMessage.recommendations = data.recommendations
      assistantMessage.recommendation = data.recommendations[0]
      activeRecommendation.value = data.recommendations[0]
      assistantMessage.stage = undefined
      for (const item of data.recommendations) {
        recordSkuId(recommendedSkuIds, item)
      }
    } else if (data.recommendation && !assistantMessage.recommendation) {
      assistantMessage.recommendation = data.recommendation
      activeRecommendation.value = data.recommendation
      assistantMessage.stage = undefined
      recordSkuId(recommendedSkuIds, data.recommendation)
    }
    return
  }

  if (eventName === 'error') {
    assistantMessage.content = typeof data.message === 'string' && data.message.trim()
      ? data.message.trim()
      : '买手顾问暂时有点忙，请稍后再试。'
  }
}

function welcomeMessages(showcaseId: ShowcaseId): ChatMessage[] {
  const preset = getShowcasePreset(showcaseId)
  return [{ id: 1, role: 'assistant', content: preset.welcomeMessage, recommendation: null }]
}

export function useChat() {
  const activeShowcaseId = ref<ShowcaseId>('all')
  const activeShowcase = computed(() => getShowcasePreset(activeShowcaseId.value))
  const quickPrompts = computed(() => activeShowcase.value.prompts)

  const draft = ref('')
  const isStreaming = ref(false)
  const nextId = ref(2)
  const activeRecommendation = ref<Recommendation | null>(null)
  const messages = ref<ChatMessage[]>(welcomeMessages(activeShowcaseId.value))
  const recommendedSkuIds = new Set<string>()

  function resetChat() {
    draft.value = ''
    isStreaming.value = false
    nextId.value = 2
    activeRecommendation.value = null
    recommendedSkuIds.clear()
    messages.value = welcomeMessages(activeShowcaseId.value)
  }

  function selectShowcase(id: ShowcaseId) {
    if (isStreaming.value || activeShowcaseId.value === id) {
      return
    }
    activeShowcaseId.value = id
    resetChat()
  }

  async function sendMessage(overrideText?: string) {
    const userText = (overrideText ?? draft.value).trim()
    if (!userText || isStreaming.value) {
      return
    }

    // 收集本会话历史助手消息里已推荐过的所有 sku_id，用于「换一款 / 平替」去重排除
    for (const message of messages.value) {
      if (message.role !== 'assistant') continue
      recordSkuId(recommendedSkuIds, message.recommendation)
      if (Array.isArray(message.recommendations)) {
        for (const item of message.recommendations) {
          recordSkuId(recommendedSkuIds, item)
        }
      }
    }
    const excludedSkuIds = [...recommendedSkuIds]

    messages.value.push({ id: nextId.value++, role: 'user', content: userText, recommendation: null })
    draft.value = ''
    activeRecommendation.value = null
    messages.value = messages.value.map((message) =>
      message.recommendation || message.recommendations?.length
        ? { ...message, recommendation: null, recommendations: undefined }
        : message,
    )

    const requestMessages = messages.value.map(({ role, content }) => ({ role, content }))

    messages.value.push({ id: nextId.value++, role: 'assistant', content: '', isStreaming: true, recommendation: null })
    // 取响应式代理：直接改原始对象不会触发界面更新。
    const assistantMessage = messages.value.at(-1)!
    const target: StreamTarget = { assistantMessage, activeRecommendation, recommendedSkuIds }
    isStreaming.value = true

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: requestMessages,
          showcase: activeShowcaseId.value,
          ...(excludedSkuIds.length > 0 ? { excluded_sku_ids: excludedSkuIds } : {}),
        }),
      })

      if (!response.ok) {
        if (response.status === 429) {
          assistantMessage.content = '提问有点频繁，歇几秒再问我吧。'
          return
        }
        throw new Error('顾问服务暂时不可用。')
      }

      if (!response.body) {
        throw new Error('当前浏览器不支持流式读取。')
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''

      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          break
        }

        buffer += decoder.decode(value, { stream: true })
        const { complete, remainder } = splitServerEvents(buffer)
        buffer = remainder
        complete.forEach((rawEvent) => applyServerEvent(rawEvent, target))
      }

      // 流结束时补上最后一个没有空行结尾的事件。
      buffer += decoder.decode()
      splitServerEvents(`${buffer}\n\n`).complete.forEach((rawEvent) => applyServerEvent(rawEvent, target))

      if (!assistantMessage.content.trim()) {
        assistantMessage.content = '我暂时还没有整理出明确判断，你可以再补一句你更想要的氛围或使用方式。'
      }
    } catch {
      assistantMessage.content = '买手顾问暂时有点忙，请稍后再试。'
    } finally {
      assistantMessage.isStreaming = false
      isStreaming.value = false
    }
  }

  return {
    activeRecommendation,
    activeShowcase,
    activeShowcaseId,
    draft,
    isStreaming,
    messages,
    quickPrompts,
    resetChat,
    selectShowcase,
    sendMessage,
    showcases: SHOWCASE_PRESETS,
  }
}
