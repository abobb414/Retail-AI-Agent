<template>
  <div ref="viewport" class="message-viewport h-full min-h-0 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
    <TransitionGroup name="message" tag="div" class="space-y-4">
      <div
        v-for="(message, index) in messages"
        :key="message.id"
        :data-message-id="message.id"
        :data-message-role="message.role"
        class="flex items-start gap-3"
        :class="message.role === 'user' ? 'flex-row-reverse' : ''"
      >
        <div
          class="mt-1 flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full"
          :class="message.role === 'assistant' ? 'ai-avatar' : 'user-avatar'"
        >
          <span
            class="avatar-glyph"
            :class="message.role === 'assistant' ? 'avatar-glyph-ai' : 'avatar-glyph-user'"
            role="img"
            :aria-label="message.role === 'assistant' ? '顾问头像' : '用户头像'"
          />
        </div>

        <div
          class="message-stack space-y-3"
          :class="[
            message.role === 'user' ? 'user-stack' : 'assistant-stack',
            getRecommendations(message).length > 0 ? 'has-recommendation' : '',
          ]"
        >
          <div
            class="message-bubble ui-body rounded-[24px] px-4 py-3 shadow-[0_16px_36px_rgba(140,156,176,0.12)]"
            :class="message.role === 'assistant' ? 'assistant-bubble text-slate-700' : 'user-bubble text-slate-700'"
          >
            <MessageText v-if="message.content" :content="message.content" />
            <span v-else-if="message.isStreaming" class="streaming-row">
              <span class="streaming-dots" aria-label="顾问正在回复">
                <span />
                <span />
                <span />
              </span>
              <span v-if="message.stage" class="stage-label">{{ message.stage }}</span>
            </span>
          </div>
          <div
            v-if="getQuickReplies(message, index).length > 0"
            class="quick-replies"
            role="group"
            aria-label="快捷追问选项"
          >
            <button
              v-for="reply in getQuickReplies(message, index)"
              :key="reply"
              type="button"
              class="quick-reply-chip ui-meta"
              :disabled="disabled"
              @click="handleQuickReply(reply)"
            >
              {{ reply }}
            </button>
          </div>
          <div
            v-if="getRecommendations(message).length > 0"
            class="recommendation-list"
            :class="{ 'is-bundle': getRecommendations(message).length > 1 }"
          >
            <RecommendationCard
              v-for="(item, recIndex) in getRecommendations(message)"
              :key="item.sku_id || `${message.id}-${recIndex}`"
              :recommendation="item"
            />
          </div>
          <div
            v-if="showSwapActions(message, index)"
            class="quick-replies swap-actions"
            role="group"
            aria-label="推荐快捷操作"
          >
            <button
              v-for="action in SWAP_ACTIONS"
              :key="action"
              type="button"
              class="quick-reply-chip ui-meta"
              :disabled="disabled"
              @click="handleQuickReply(action)"
            >
              {{ action }}
            </button>
          </div>
          <!-- 联网只用来补实时背景，这一行让用户知道筛选依据里到底含了什么外部信息 -->
          <p v-if="message.ambientNote" class="ambient-note">{{ message.ambientNote }}</p>
        </div>
      </div>
    </TransitionGroup>
  </div>
</template>

<script setup lang="ts">
import type { ChatMessage, Recommendation } from '~/types/recommendation'

const SWAP_ACTIONS = ['换一款看看', '找更便宜的平替'] as const

const props = defineProps<{
  messages: ChatMessage[]
  disabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'quick-reply', text: string): void
}>()

const viewport = ref<HTMLElement | null>(null)

function getRecommendations(message: ChatMessage): Recommendation[] {
  if (Array.isArray(message.recommendations) && message.recommendations.length > 0) {
    return message.recommendations
  }

  return message.recommendation ? [message.recommendation] : []
}

/**
 * 仅对最后一条且非流式中的 clarify / abstain 助手消息展示快捷胶囊，
 * 发出下一句后自动消失，避免历史对话里按钮刷屏。
 */
function getQuickReplies(message: ChatMessage, index: number): string[] {
  if (index !== props.messages.length - 1) return []
  if (message.role !== 'assistant' || message.isStreaming) return []
  if (message.status && message.status !== 'clarify' && message.status !== 'abstain') return []
  if (getRecommendations(message).length > 0) return []
  if (!Array.isArray(message.quick_replies) || message.quick_replies.length === 0) return []

  const limit = message.status === 'abstain' ? 3 : 2
  return message.quick_replies
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, limit)
}

/**
 * 仅对最后一条带推荐卡片且非流式的助手消息展示「换一款看看 / 找更便宜的平替」，
 * 发出下一句后自动消失。
 */
function showSwapActions(message: ChatMessage, index: number): boolean {
  if (index !== props.messages.length - 1) return false
  if (message.role !== 'assistant' || message.isStreaming) return false
  return getRecommendations(message).length > 0
}

function handleQuickReply(reply: string) {
  if (props.disabled) return
  emit('quick-reply', reply)
}

function scrollToBottom(behavior: ScrollBehavior = 'auto') {
  const element = viewport.value
  if (element) {
    element.scrollTo({ top: element.scrollHeight, behavior })
  }
}

function scrollMessageIntoReadingPosition(messageId: number, behavior: ScrollBehavior = 'smooth') {
  const element = viewport.value
  const target = element?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)
  if (!element || !target) {
    return
  }

  const viewportTop = element.getBoundingClientRect().top
  const targetTop = target.getBoundingClientRect().top
  const readingOffset = 16
  element.scrollTo({
    top: element.scrollTop + targetTop - viewportTop - readingOffset,
    behavior,
  })
}

watch(
  () => props.messages.map((message) => `${message.id}:${message.role}`).join('|'),
  async () => {
    await nextTick()
    const latestMessage = props.messages.at(-1)
    if (!latestMessage) {
      return
    }

    if (latestMessage.role === 'assistant') {
      scrollMessageIntoReadingPosition(latestMessage.id)
      return
    }

    scrollToBottom('smooth')
  },
)

onMounted(scrollToBottom)
</script>

<style scoped>
.message-viewport {
  background: transparent;
  scrollbar-color: rgba(148, 163, 184, 0.55) transparent;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
}

@media (min-width: 1024px) {
  .message-viewport {
    border-right: 0;
  }
}

.message-viewport::-webkit-scrollbar {
  width: 6px;
}

.message-viewport::-webkit-scrollbar-track {
  background: transparent;
}

.message-viewport::-webkit-scrollbar-thumb {
  background-clip: padding-box;
  background-color: rgba(148, 163, 184, 0.42);
  border: 1px solid transparent;
  border-radius: 9999px;
}

.message-viewport::-webkit-scrollbar-thumb:hover {
  background-color: rgba(100, 116, 139, 0.56);
}

.message-bubble {
  display: inline-block;
  max-width: min(34rem, calc(100vw - 5.75rem));
  overflow: hidden;
  position: relative;
  overflow-wrap: anywhere;
  word-break: break-word;
  width: fit-content;
}

.message-stack {
  align-items: flex-start;
  display: flex;
  flex-direction: column;
  max-width: 88%;
  min-width: 0;
}

.user-stack {
  align-items: flex-end;
}

.assistant-stack {
  align-items: flex-start;
}

.message-stack.has-recommendation {
  width: min(34rem, 88%);
}

@media (min-width: 640px) {
  .message-stack {
    max-width: 84%;
  }

  .message-stack.has-recommendation {
    width: min(34rem, 84%);
  }
}

.assistant-bubble {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.92), rgba(251, 246, 239, 0.74));
  border: 1px solid rgba(255, 255, 255, 0.52);
}

.user-bubble {
  background: linear-gradient(180deg, rgba(243, 253, 247, 0.95), rgba(217, 243, 229, 0.82));
  border: 1px solid rgba(255, 255, 255, 0.65);
  box-shadow:
    0 16px 36px rgba(126, 164, 148, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.85),
    inset 0 -1px 2px rgba(132, 192, 164, 0.12);
}

.ai-avatar {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.92), rgba(241, 251, 245, 0.82));
  border: 1px solid rgba(255, 255, 255, 0.74);
  border-radius: 9999px;
  box-shadow: 0 10px 26px rgba(148, 163, 184, 0.14);
}

.user-avatar {
  background: linear-gradient(180deg, rgba(242, 252, 246, 0.96), rgba(214, 241, 228, 0.86));
  border: 1px solid rgba(255, 255, 255, 0.72);
  border-radius: 9999px;
  box-shadow:
    0 10px 26px rgba(126, 164, 148, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.8);
}

/* 头像：单色线稿走 CSS mask，颜色由 CSS 给（不把黑色原封不动贴上去） */
.avatar-glyph {
  background-color: currentColor;
  display: block;
  height: 34px;
  width: 34px;
  -webkit-mask-image: var(--avatar-mask);
  mask-image: var(--avatar-mask);
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-size: contain;
  mask-size: contain;
}

/* 顾问（AI）：品牌绿 —— 沿用改造前内联 SVG 的墨色 #059669 */
.avatar-glyph-ai {
  --avatar-mask: url('/avatar-bot.svg');
  color: #059669;
  /* 机器人是「宽而扁 + 内部细节多」的形，同样 34px 下比用户的人形读起来轻，
     所以单独放大一档做光学配平（36/40 仍留有安全边距） */
  height: 36px;
  width: 36px;
}

/* 用户：中性石板灰 —— 沿用改造前内联 SVG 的墨色 #475569 */
.avatar-glyph-user {
  --avatar-mask: url('/avatar-user.svg');
  color: #475569;
}

.streaming-row {
  align-items: center;
  display: inline-flex;
  gap: 0.5rem;
}

.streaming-dots {
  align-items: center;
  display: inline-flex;
  gap: 0.3rem;
  min-height: 1.5rem;
}

/*
 * 阶段提示（解析条件 → 检索库 → 核验货号）。
 * 比正文弱一档：它是「在干什么」的旁白，不该抢走用户对答案的注意力。
 */
.stage-label {
  animation: stage-fade 0.35s ease-out;
  color: rgba(71, 85, 105, 0.75);
  font-size: 0.82rem;
  letter-spacing: 0.01em;
}

/*
 * 实时背景注脚。刻意做得比正文更弱：它是「我参考了什么」的说明，
 * 不是营销卖点，也不该让人以为商品数据来自外部。
 */
.ambient-note {
  margin: 0.6rem 0 0;
  /* 与气泡内正文（1px border + px-4）左边缘严格对齐 */
  padding-left: calc(1rem + 1px);
  color: rgba(71, 85, 105, 0.68);
  font-size: 0.78rem;
  line-height: 1.5;
}

.message-stack.has-recommendation .ambient-note {
  /* 有推荐卡片时，与卡片内「查看官网」及「换一款看看」左边缘对齐 */
  padding-left: calc(1.25rem + 1px);
}

.ambient-note::before {
  content: "天气参考 · ";
  color: rgba(100, 116, 139, 0.85);
}

/* clarify 态快捷追问胶囊 & 推荐卡片下方平替/换款胶囊 */
.recommendation-list {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  width: 100%;
}

.quick-replies {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  max-width: min(34rem, calc(100vw - 5.75rem));
}

.swap-actions {
  margin-top: 0.15rem;
  /* 与推荐卡片内（1px border + px-5）的「查看官网」按钮左边缘严格对齐 */
  padding-left: calc(1.25rem + 1px);
}

.quick-reply-chip {
  align-items: center;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.9), rgba(248, 252, 250, 0.8));
  border: 1px solid rgba(215, 232, 223, 0.78);
  border-radius: 9999px;
  box-shadow: 0 6px 16px rgba(140, 156, 176, 0.08);
  color: #475569;
  cursor: pointer;
  display: inline-flex;
  font-weight: 500;
  line-height: inherit;
  padding: 0.5rem 1rem;
  transition: background 0.18s ease, border-color 0.18s ease, color 0.18s ease, transform 0.18s ease, box-shadow 0.18s ease;
}

.quick-reply-chip:hover:not(:disabled) {
  background: linear-gradient(180deg, rgba(238, 250, 243, 0.96), rgba(226, 245, 235, 0.9));
  border-color: rgba(196, 228, 212, 0.95);
  box-shadow: 0 8px 18px rgba(140, 156, 176, 0.1);
  color: #2f5e4b;
  transform: translateY(-1px);
}

.quick-reply-chip:active:not(:disabled) {
  transform: translateY(0);
}

.quick-reply-chip:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

@keyframes stage-fade {
  from {
    opacity: 0;
    transform: translateY(2px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.streaming-dots span {
  animation: pulse 1s ease-in-out infinite;
  background: rgba(15, 23, 42, 0.45);
  border-radius: 9999px;
  height: 0.42rem;
  width: 0.42rem;
}

.streaming-dots span:nth-child(2) {
  animation-delay: 0.14s;
}

.streaming-dots span:nth-child(3) {
  animation-delay: 0.28s;
}

.message-enter-active {
  transition: opacity 0.32s ease, transform 0.32s ease;
}

.message-enter-from {
  opacity: 0;
  transform: translateY(10px);
}

.message-enter-to {
  opacity: 1;
  transform: translateY(0);
}

@keyframes pulse {
  0%,
  80%,
  100% {
    opacity: 0.28;
    transform: translateY(0);
  }

  40% {
    opacity: 1;
    transform: translateY(-2px);
  }
}
</style>
