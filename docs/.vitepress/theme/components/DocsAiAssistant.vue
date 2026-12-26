<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vitepress'
import { renderQaMarkdown, type QaReference } from '../utils/qaMarkdown'
import { buildQaHistory, createSseParser, type QaSseEvent } from '../utils/qaClient'

type Lang = 'zh' | 'en'
type AssistantStatus = 'loading' | 'streaming' | 'done' | 'stopped' | 'error'
type ErrorKind = 'fallback' | 'rate' | 'daily' | 'generic'

interface ChatMessage {
  id: number
  role: 'user' | 'assistant'
  content: string
  status?: AssistantStatus
  requestId?: string
  references?: QaReference[]
  latencyMs?: number
  errorText?: string
  errorKind?: ErrorKind
  feedbackSubmitted?: boolean
  feedbackChoice?: 'up' | 'down' | null
}

const texts = {
  zh: {
    trigger: '问 AI',
    title: 'AI 问答助手',
    close: '关闭',
    placeholder: '输入你的问题，Enter 发送，Shift+Enter 换行',
    send: '发送',
    stop: '停止',
    thinking: '正在思考…',
    stopped: '已停止生成',
    emptyTitle: '有什么可以帮你的？',
    emptyDesc: '我会根据 Kuboard 文档回答你的问题，并附上参考链接。',
    suggestions: [
      '如何安装 Kuboard V4？',
      '如何导入 Kubernetes 集群？',
      '容器终端或日志打不开怎么排查？',
      '如何从 Kuboard v3 迁移到 v4？',
      '用户看不到集群或菜单怎么办？',
      '如何用 AI 智能体通过 MCP 连接 Kuboard？',
    ],
    references: '参考文档',
    feedbackPrompt: '这个回答有帮助吗？',
    helpful: '有帮助',
    notHelpful: '没帮助',
    feedbackThanks: '感谢反馈',
    dailyLimit: '今日 AI 问答请求已达上限，请明天再试',
    rateLimited: '请求过于频繁，请稍后再试',
    unavailable: 'AI 问答暂不可用，可先使用站内搜索',
    invalidRequest: '请求参数有误，请检查后重试',
    useSearch: '改用站内搜索',
  },
  en: {
    trigger: 'Ask AI',
    title: 'AI Q&A Assistant',
    close: 'Close',
    placeholder: 'Ask a question. Enter to send, Shift+Enter for new line',
    send: 'Send',
    stop: 'Stop',
    thinking: 'Thinking…',
    stopped: 'Generation stopped',
    emptyTitle: 'How can I help?',
    emptyDesc: 'I answer questions based on the Kuboard documentation and cite the sources.',
    suggestions: [
      'How do I install Kuboard V4?',
      'How do I import a Kubernetes cluster?',
      'How do I troubleshoot web terminal or logs not opening?',
      'How do I migrate from Kuboard v3 to v4?',
      "Why can't a user see clusters or menus?",
      'How do I connect an AI agent to Kuboard via MCP?',
    ],
    references: 'References',
    feedbackPrompt: 'Was this answer helpful?',
    helpful: 'Helpful',
    notHelpful: 'Not helpful',
    feedbackThanks: 'Thanks for your feedback',
    dailyLimit: 'Daily AI Q&A request limit reached, please try again tomorrow',
    rateLimited: 'Too many requests, please try again later',
    unavailable: 'AI Q&A is temporarily unavailable. Please use site search for now.',
    invalidRequest: 'Invalid request. Please check and try again.',
    useSearch: 'Use site search',
  },
} satisfies Record<Lang, {
  trigger: string
  title: string
  close: string
  placeholder: string
  send: string
  stop: string
  thinking: string
  stopped: string
  emptyTitle: string
  emptyDesc: string
  suggestions: string[]
  references: string
  feedbackPrompt: string
  helpful: string
  notHelpful: string
  feedbackThanks: string
  dailyLimit: string
  rateLimited: string
  unavailable: string
  invalidRequest: string
  useSearch: string
}>

const MAX_QUESTION_LENGTH = 1000
const REQUEST_TIMEOUT_MS = 60000
const PANEL_SIZE_STORAGE_KEY = 'kb-qa-panel-size-v1'
const PANEL_MIN_WIDTH = 340
const PANEL_MIN_HEIGHT = 360
const PANEL_EDGE_MARGIN = 16
const MOBILE_BREAKPOINT = 640

interface PanelSize {
  width: number
  height: number
}

interface ResizeState {
  type: 'top' | 'left'
  startX: number
  startY: number
  startWidth: number
  startHeight: number
}

const route = useRoute()
const lang = computed<Lang>(() => (route.path.startsWith('/en') ? 'en' : 'zh'))
const t = computed(() => texts[lang.value])

const isOpen = ref(false)
const question = ref('')
const messages = ref<ChatMessage[]>([])
const inputRef = ref<HTMLTextAreaElement | null>(null)
const messagesRef = ref<HTMLDivElement | null>(null)
const panelRef = ref<HTMLDivElement | null>(null)
// 0 表示未自定义，使用 CSS 默认尺寸
const panelSize = reactive<PanelSize>({ width: 0, height: 0 })

const panelStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {}
  if (panelSize.width > 0) style.width = `${panelSize.width}px`
  if (panelSize.height > 0) style.height = `${panelSize.height}px`
  return style
})

let nextId = 1
let controller: AbortController | null = null
let stopRequested = false
let scrollRaf = 0
let resizeState: ResizeState | null = null

function clampPanelSize(size: PanelSize): PanelSize {
  if (typeof window === 'undefined') return size
  const maxWidth = Math.max(PANEL_MIN_WIDTH, window.innerWidth - PANEL_EDGE_MARGIN * 2)
  const maxHeight = Math.max(PANEL_MIN_HEIGHT, window.innerHeight - PANEL_EDGE_MARGIN * 2)
  return {
    width: Math.min(Math.max(size.width, PANEL_MIN_WIDTH), maxWidth),
    height: Math.min(Math.max(size.height, PANEL_MIN_HEIGHT), maxHeight),
  }
}

function loadPanelSize() {
  if (typeof window === 'undefined') return
  try {
    const raw = window.localStorage.getItem(PANEL_SIZE_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Partial<PanelSize>
    if (
      typeof parsed.width === 'number' &&
      Number.isFinite(parsed.width) &&
      parsed.width > 0 &&
      typeof parsed.height === 'number' &&
      Number.isFinite(parsed.height) &&
      parsed.height > 0
    ) {
      const clamped = clampPanelSize({ width: parsed.width, height: parsed.height })
      panelSize.width = Math.round(clamped.width)
      panelSize.height = Math.round(clamped.height)
    }
  } catch {
    // Ignore malformed/unavailable localStorage.
  }
}

function savePanelSize() {
  if (typeof window === 'undefined' || panelSize.width <= 0 || panelSize.height <= 0) return
  try {
    window.localStorage.setItem(
      PANEL_SIZE_STORAGE_KEY,
      JSON.stringify({ width: panelSize.width, height: panelSize.height }),
    )
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}

function onWindowResize() {
  if (typeof window === 'undefined' || window.innerWidth <= MOBILE_BREAKPOINT) return
  if (panelSize.width > 0 || panelSize.height > 0) {
    const current = panelRef.value?.getBoundingClientRect()
    const clamped = clampPanelSize({
      width: panelSize.width || current?.width || 460,
      height: panelSize.height || current?.height || 640,
    })
    panelSize.width = Math.round(clamped.width)
    panelSize.height = Math.round(clamped.height)
  }
}

function startPanelResize(type: 'top' | 'left', event: PointerEvent) {
  if (typeof window === 'undefined' || window.innerWidth <= MOBILE_BREAKPOINT) return
  if (event.button !== undefined && event.button !== 0) return
  const el = panelRef.value
  if (!el) return
  event.preventDefault()
  const rect = el.getBoundingClientRect()
  resizeState = {
    type,
    startX: event.clientX,
    startY: event.clientY,
    startWidth: rect.width,
    startHeight: rect.height,
  }
  const handle = event.currentTarget as HTMLElement | null
  try {
    handle?.setPointerCapture?.(event.pointerId)
  } catch {
    // setPointerCapture may fail on some browsers; window listeners still work.
  }
  document.body.style.userSelect = 'none'
  document.documentElement.style.cursor = type === 'top' ? 'ns-resize' : 'ew-resize'
  window.addEventListener('pointermove', onPanelResizeMove)
  window.addEventListener('pointerup', onPanelResizeEnd)
  window.addEventListener('pointercancel', onPanelResizeEnd)
}

function onPanelResizeMove(event: PointerEvent) {
  if (!resizeState) return
  const { type, startX, startY, startWidth, startHeight } = resizeState
  if (type === 'top') {
    // Panel is anchored at the bottom: dragging the top edge up increases height.
    const next = clampPanelSize({
      width: panelSize.width || startWidth,
      height: startHeight + (startY - event.clientY),
    })
    panelSize.height = Math.round(next.height)
  } else {
    // Panel is anchored at the right: dragging the left edge left increases width.
    const next = clampPanelSize({
      width: startWidth + (startX - event.clientX),
      height: panelSize.height || startHeight,
    })
    panelSize.width = Math.round(next.width)
  }
}

function onPanelResizeEnd() {
  if (!resizeState) return
  resizeState = null
  if (typeof window !== 'undefined') {
    window.removeEventListener('pointermove', onPanelResizeMove)
    window.removeEventListener('pointerup', onPanelResizeEnd)
    window.removeEventListener('pointercancel', onPanelResizeEnd)
  }
  if (typeof document !== 'undefined') {
    document.body.style.userSelect = ''
    document.documentElement.style.cursor = ''
  }
  savePanelSize()
}

const busy = computed(() =>
  messages.value.some(
    (m) => m.role === 'assistant' && (m.status === 'loading' || m.status === 'streaming'),
  ),
)

function scrollToBottom() {
  if (typeof window === 'undefined' || scrollRaf) return
  scrollRaf = window.requestAnimationFrame(() => {
    scrollRaf = 0
    const el = messagesRef.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

function openPanel() {
  isOpen.value = true
  nextTick(() => {
    inputRef.value?.focus()
    scrollToBottom()
  })
}

function closePanel() {
  isOpen.value = false
}

function abortActive() {
  if (controller) {
    controller.abort()
    controller = null
  }
}

function resetSession() {
  stopRequested = false
  abortActive()
  messages.value = []
  question.value = ''
}

function onWindowKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && isOpen.value) {
    e.preventDefault()
    closePanel()
  }
}

function onInputKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    if (e.isComposing || (e as unknown as { keyCode?: number }).keyCode === 229) return
    e.preventDefault()
    void sendQuestion()
  }
}

function normalizeReferences(input: unknown[]): QaReference[] {
  const out: QaReference[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (typeof item.index !== 'number' || !Number.isFinite(item.index)) continue
    if (typeof item.url !== 'string' || !item.url.trim()) continue
    const ref: QaReference = {
      index: item.index,
      title: typeof item.title === 'string' && item.title.trim() ? item.title : item.url,
      url: item.url,
    }
    if (Array.isArray(item.headings)) {
      const headings = item.headings.filter((h): h is string => typeof h === 'string')
      if (headings.length) ref.headings = headings
    }
    out.push(ref)
  }
  return out
}

function setError(assistant: ChatMessage, kind: ErrorKind, text: string) {
  assistant.status = 'error'
  assistant.errorKind = kind
  assistant.errorText = text
}

function applyErrorCode(
  assistant: ChatMessage,
  code: string,
  serverMessage: string,
  requestLang: Lang,
) {
  const dict = texts[requestLang]
  if (code === 'DAILY_LIMIT_EXCEEDED') {
    setError(assistant, 'daily', serverMessage || dict.dailyLimit)
    return
  }
  if (code === 'RATE_LIMITED') {
    setError(assistant, 'rate', serverMessage || dict.rateLimited)
    return
  }
  if (code === 'INVALID_REQUEST' || code === 'INVALID_JSON' || code === 'PAYLOAD_TOO_LARGE') {
    setError(assistant, 'generic', serverMessage || dict.invalidRequest)
    return
  }
  setError(assistant, 'fallback', dict.unavailable)
}

function applyFallbackError(assistant: ChatMessage, requestLang: Lang) {
  setError(assistant, 'fallback', texts[requestLang].unavailable)
}

async function readErrorBody(resp: Response): Promise<{ code?: string; message?: string }> {
  try {
    const text = await resp.text()
    if (!text) return {}
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>
      return {
        code: typeof obj.code === 'string' ? obj.code : undefined,
        message: typeof obj.message === 'string' ? obj.message : undefined,
      }
    }
  } catch {
    // Non-JSON error body: fall through to generic mapping.
  }
  return {}
}

function applyHttpError(
  assistant: ChatMessage,
  status: number,
  payload: { code?: string; message?: string },
  requestLang: Lang,
) {
  const code = payload.code || ''
  const serverMessage = (payload.message || '').trim()
  if (
    code === 'DAILY_LIMIT_EXCEEDED' ||
    code === 'RATE_LIMITED' ||
    code === 'INVALID_REQUEST' ||
    code === 'INVALID_JSON' ||
    code === 'PAYLOAD_TOO_LARGE'
  ) {
    applyErrorCode(assistant, code, serverMessage, requestLang)
    return
  }
  // BUSY / UPSTREAM_ERROR / 404 / 5xx / unknown → degrade to site search.
  if (
    code === 'BUSY' ||
    code === 'UPSTREAM_ERROR' ||
    status === 404 ||
    status === 502 ||
    status === 503 ||
    status >= 500 ||
    status === 403 ||
    status === 401 ||
    status === 429
  ) {
    applyFallbackError(assistant, requestLang)
    return
  }
  if (status === 400 || status === 413) {
    setError(assistant, 'generic', serverMessage || texts[requestLang].invalidRequest)
    return
  }
  applyFallbackError(assistant, requestLang)
}

async function sendQuestion(preset?: string) {
  if (busy.value) return
  const raw = (preset !== undefined ? preset : question.value).trim()
  if (!raw) return
  const q = raw.length > MAX_QUESTION_LENGTH ? raw.slice(0, MAX_QUESTION_LENGTH) : raw
  if (preset === undefined) question.value = ''
  if (q !== raw) {
    // Truncated over-long input; keep behavior explicit in dev console only.
    console.warn(`[docs-ai-assistant] question truncated to ${MAX_QUESTION_LENGTH} chars`)
  }

  const history = buildQaHistory(messages.value)
  const userMsg: ChatMessage = { id: nextId++, role: 'user', content: q }
  const assistant: ChatMessage = reactive({
    id: nextId++,
    role: 'assistant',
    content: '',
    status: 'loading',
    references: [],
  })
  messages.value.push(userMsg, assistant)
  scrollToBottom()

  const requestLang = lang.value
  const page = route.path
  stopRequested = false
  const ctrl = new AbortController()
  controller = ctrl
  let timedOut = false
  const timeoutId =
    typeof window !== 'undefined'
      ? window.setTimeout(() => {
          timedOut = true
          ctrl.abort()
        }, REQUEST_TIMEOUT_MS)
      : null

  try {
    const resp = await fetch('/api/doc-qa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: q,
        lang: requestLang,
        page,
        history,
      }),
      signal: ctrl.signal,
    })

    if (!resp.ok) {
      const payload = await readErrorBody(resp)
      applyHttpError(assistant, resp.status, payload, requestLang)
      return
    }

    if (!resp.body) {
      applyFallbackError(assistant, requestLang)
      return
    }

    let streamDone = false
    const parser = createSseParser((event: QaSseEvent) => {
      if (event.type === 'meta') {
        if (typeof event.requestId === 'string' && event.requestId) {
          assistant.requestId = event.requestId
        }
        if (Array.isArray(event.references)) {
          assistant.references = normalizeReferences(event.references)
        }
        scrollToBottom()
      } else if (event.type === 'delta') {
        if (typeof event.text === 'string' && event.text) {
          assistant.content += event.text
          if (assistant.status === 'loading') assistant.status = 'streaming'
          scrollToBottom()
        }
      } else if (event.type === 'done') {
        streamDone = true
        if (typeof event.requestId === 'string' && event.requestId) {
          assistant.requestId = event.requestId
        }
        if (typeof event.latencyMs === 'number' && Number.isFinite(event.latencyMs)) {
          assistant.latencyMs = event.latencyMs
        }
        assistant.status = 'done'
        scrollToBottom()
      } else if (event.type === 'error') {
        streamDone = true
        const code = typeof event.code === 'string' ? event.code : ''
        const message = typeof event.message === 'string' ? event.message.trim() : ''
        if (typeof event.requestId === 'string' && event.requestId) {
          assistant.requestId = event.requestId
        }
        applyErrorCode(assistant, code, message, requestLang)
        scrollToBottom()
      }
    })

    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) parser.feed(decoder.decode(value, { stream: true }))
    }
    parser.feed(decoder.decode())
    parser.flush()

    if (!streamDone && (assistant.status === 'loading' || assistant.status === 'streaming')) {
      if (assistant.content.trim()) {
        assistant.status = 'done'
      } else {
        applyFallbackError(assistant, requestLang)
      }
    }
  } catch {
    if (ctrl.signal.aborted) {
      if (stopRequested) {
        if (assistant.status === 'loading' || assistant.status === 'streaming') {
          assistant.status = 'stopped'
        }
      } else if (timedOut) {
        applyFallbackError(assistant, requestLang)
      } else {
        applyFallbackError(assistant, requestLang)
      }
    } else {
      applyFallbackError(assistant, requestLang)
    }
  } finally {
    if (timeoutId !== null && typeof window !== 'undefined') window.clearTimeout(timeoutId)
    if (controller === ctrl) controller = null
    scrollToBottom()
  }
}

function stopGeneration() {
  if (!busy.value) return
  stopRequested = true
  controller?.abort()
}

async function submitFeedback(msg: ChatMessage, helpful: boolean) {
  if (!msg.requestId || msg.feedbackSubmitted) return
  msg.feedbackSubmitted = true
  msg.feedbackChoice = helpful ? 'up' : 'down'
  try {
    await fetch('/api/doc-qa/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: msg.requestId, helpful }),
    })
  } catch {
    // Feedback failures are silent; state is already recorded locally.
  }
}

function useSiteSearch() {
  closePanel()
  if (typeof document === 'undefined') return
  const selectors = [
    '.DocSearch-Button',
    '.VPNavBarSearchButton',
    '.VPNavBarSearch button',
    '#local-search button',
    'button[class*="SearchButton"]',
  ]
  const tryClick = () => {
    for (const selector of selectors) {
      const el = document.querySelector<HTMLElement>(selector)
      if (el) {
        el.click()
        return true
      }
    }
    return false
  }
  nextTick(() => {
    if (tryClick()) return
    if (typeof window !== 'undefined') window.setTimeout(tryClick, 100)
  })
}

function isExternal(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

watch(lang, () => {
  closePanel()
  resetSession()
})

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown)
  window.addEventListener('resize', onWindowResize)
  loadPanelSize()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('pointermove', onPanelResizeMove)
  window.removeEventListener('pointerup', onPanelResizeEnd)
  window.removeEventListener('pointercancel', onPanelResizeEnd)
  if (typeof document !== 'undefined') {
    document.body.style.userSelect = ''
    document.documentElement.style.cursor = ''
  }
  if (scrollRaf && typeof window !== 'undefined') window.cancelAnimationFrame(scrollRaf)
  abortActive()
})
</script>

<template>
  <div class="kb-qa-root">
    <button
      v-if="!isOpen"
      class="kb-qa-fab"
      type="button"
      :aria-label="t.trigger"
      :title="t.trigger"
      @click="openPanel"
    >
      <svg class="kb-qa-fab-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path
          fill="currentColor"
          d="M12 3C6.9 3 3 6.4 3 10.6c0 2.3 1.2 4.4 3.2 5.8-.1 1-.5 2-1.2 2.8-.2.2 0 .6.3.6 1.7-.2 3.2-.9 4.3-1.8.8.2 1.6.3 2.4.3 5.1 0 9-3.4 9-7.7S17.1 3 12 3zm-3.4 8.9a1.2 1.2 0 1 1 0-2.4 1.2 1.2 0 0 1 0 2.4zm3.4 0a1.2 1.2 0 1 1 0-2.4 1.2 1.2 0 0 1 0 2.4zm3.4 0a1.2 1.2 0 1 1 0-2.4 1.2 1.2 0 0 1 0 2.4z"
        />
      </svg>
      <span>{{ t.trigger }}</span>
    </button>

    <div
      v-else
      ref="panelRef"
      class="kb-qa-panel"
      :style="panelStyle"
      role="dialog"
      aria-modal="true"
      :aria-label="t.title"
    >
      <div
        class="kb-qa-resize kb-qa-resize-top"
        role="separator"
        aria-orientation="horizontal"
        :aria-label="lang === 'en' ? 'Drag to resize height' : '拖拽调整高度'"
        @pointerdown="startPanelResize('top', $event)"
      ></div>
      <div
        class="kb-qa-resize kb-qa-resize-left"
        role="separator"
        aria-orientation="vertical"
        :aria-label="lang === 'en' ? 'Drag to resize width' : '拖拽调整宽度'"
        @pointerdown="startPanelResize('left', $event)"
      ></div>
      <header class="kb-qa-header">
        <div class="kb-qa-header-title">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              fill="currentColor"
              d="M12 3C6.9 3 3 6.4 3 10.6c0 2.3 1.2 4.4 3.2 5.8-.1 1-.5 2-1.2 2.8-.2.2 0 .6.3.6 1.7-.2 3.2-.9 4.3-1.8.8.2 1.6.3 2.4.3 5.1 0 9-3.4 9-7.7S17.1 3 12 3z"
            />
          </svg>
          <span>{{ t.title }}</span>
        </div>
        <button class="kb-qa-icon-btn" type="button" :aria-label="t.close" @click="closePanel">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              fill="currentColor"
              d="M18.3 5.7a1 1 0 0 0-1.4-1.4L12 9.2 7.1 4.3a1 1 0 0 0-1.4 1.4L10.6 12l-4.9 4.9a1 1 0 1 0 1.4 1.4L12 13.4l4.9 4.9a1 1 0 0 0 1.4-1.4L13.4 12l4.9-4.9z"
            />
          </svg>
        </button>
      </header>

      <div ref="messagesRef" class="kb-qa-messages">
        <div v-if="messages.length === 0" class="kb-qa-empty">
          <p class="kb-qa-empty-title">{{ t.emptyTitle }}</p>
          <p class="kb-qa-empty-desc">{{ t.emptyDesc }}</p>
          <div class="kb-qa-suggestions">
            <button
              v-for="suggestion in t.suggestions"
              :key="suggestion"
              class="kb-qa-suggestion"
              type="button"
              @click="sendQuestion(suggestion)"
            >
              {{ suggestion }}
            </button>
          </div>
        </div>

        <template v-for="msg in messages" :key="msg.id">
          <div v-if="msg.role === 'user'" class="kb-qa-msg kb-qa-msg-user">
            <div class="kb-qa-bubble kb-qa-bubble-user">{{ msg.content }}</div>
          </div>
          <div v-else class="kb-qa-msg kb-qa-msg-assistant">
            <div class="kb-qa-bubble kb-qa-bubble-assistant">
              <div
                v-if="msg.content"
                class="kb-qa-md"
                v-html="renderQaMarkdown(msg.content, msg.references)"
              ></div>

              <div v-if="msg.status === 'loading'" class="kb-qa-status">
                <span class="kb-qa-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                <span>{{ t.thinking }}</span>
              </div>

              <div v-if="msg.status === 'stopped'" class="kb-qa-status kb-qa-stopped">
                <span>{{ t.stopped }}</span>
              </div>

              <div v-if="msg.status === 'error' && msg.errorText" class="kb-qa-error">
                <span>{{ msg.errorText }}</span>
                <button
                  v-if="msg.errorKind === 'fallback'"
                  class="kb-qa-search-btn"
                  type="button"
                  @click="useSiteSearch"
                >
                  {{ t.useSearch }}
                </button>
              </div>

              <div
                v-if="msg.references && msg.references.length && msg.content"
                class="kb-qa-refs"
              >
                <div class="kb-qa-refs-title">{{ t.references }}</div>
                <ol class="kb-qa-refs-list">
                  <li v-for="ref in msg.references" :key="ref.index">
                    <a
                      class="kb-qa-ref-link"
                      :href="ref.url"
                      :target="isExternal(ref.url) ? '_blank' : undefined"
                      :rel="isExternal(ref.url) ? 'noopener noreferrer' : undefined"
                    >
                      <span class="kb-qa-ref-index">[{{ ref.index }}]</span>
                      <span>{{ ref.title }}</span>
                    </a>
                  </li>
                </ol>
              </div>
            </div>

            <div
              v-if="msg.role === 'assistant' && msg.status === 'done' && msg.requestId"
              class="kb-qa-meta"
            >
              <span v-if="msg.latencyMs" class="kb-qa-latency">
                {{ formatLatency(msg.latencyMs) }}
              </span>
              <span v-if="msg.feedbackSubmitted" class="kb-qa-thanks">
                {{ t.feedbackThanks }}
              </span>
              <template v-else>
                <span>{{ t.feedbackPrompt }}</span>
                <button
                  class="kb-qa-feedback-btn"
                  type="button"
                  :aria-label="t.helpful"
                  :title="t.helpful"
                  @click="submitFeedback(msg, true)"
                >
                  👍
                </button>
                <button
                  class="kb-qa-feedback-btn"
                  type="button"
                  :aria-label="t.notHelpful"
                  :title="t.notHelpful"
                  @click="submitFeedback(msg, false)"
                >
                  👎
                </button>
              </template>
            </div>
          </div>
        </template>
      </div>

      <footer class="kb-qa-footer">
        <div class="kb-qa-input-wrap">
          <textarea
            ref="inputRef"
            v-model="question"
            class="kb-qa-input"
            rows="2"
            :maxlength="MAX_QUESTION_LENGTH"
            :placeholder="t.placeholder"
            :aria-label="t.placeholder"
            @keydown="onInputKeydown"
          ></textarea>
          <div class="kb-qa-input-meta">{{ question.length }}/{{ MAX_QUESTION_LENGTH }}</div>
        </div>
        <button
          v-if="busy"
          class="kb-qa-btn kb-qa-btn-stop"
          type="button"
          @click="stopGeneration"
        >
          {{ t.stop }}
        </button>
        <button
          v-else
          class="kb-qa-btn kb-qa-btn-send"
          type="button"
          :disabled="!question.trim()"
          @click="sendQuestion()"
        >
          {{ t.send }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.kb-qa-root {
  pointer-events: none;
}

.kb-qa-fab,
.kb-qa-panel {
  pointer-events: auto;
}

.kb-qa-fab {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 200;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border: 1px solid var(--vp-c-brand-1);
  border-radius: 999px;
  background: var(--vp-c-brand-1);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
  transition: transform 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
}

.kb-qa-fab:hover {
  transform: translateY(-1px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24);
}

.kb-qa-fab:focus-visible,
.kb-qa-icon-btn:focus-visible,
.kb-qa-btn:focus-visible,
.kb-qa-suggestion:focus-visible,
.kb-qa-search-btn:focus-visible,
.kb-qa-feedback-btn:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}

.kb-qa-panel {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 210;
  display: flex;
  flex-direction: column;
  width: min(460px, calc(100vw - 32px));
  height: min(calc(100vh - 32px), 960px);
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 32px);
  border: 1px solid var(--vp-c-border);
  border-radius: 16px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.24);
  overflow: hidden;
}

/* 顶部/左侧拖拽调整大小（面板锚定右下角，向上/向左拖拽增加尺寸） */
.kb-qa-resize {
  position: absolute;
  z-index: 5;
  touch-action: none;
}

.kb-qa-resize-top {
  top: 0;
  left: 0;
  right: 0;
  height: 10px;
  cursor: ns-resize;
}

.kb-qa-resize-top::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 50%;
  transform: translateX(-50%);
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: var(--vp-c-border);
  opacity: 0.75;
  transition: background-color 0.15s ease, opacity 0.15s ease;
}

.kb-qa-resize-top:hover::after,
.kb-qa-resize-top:active::after {
  background: var(--vp-c-brand-1);
  opacity: 1;
}

.kb-qa-resize-left {
  top: 0;
  bottom: 0;
  left: 0;
  width: 8px;
  cursor: ew-resize;
}

.kb-qa-resize-left::after {
  content: '';
  position: absolute;
  left: 2px;
  top: 50%;
  transform: translateY(-50%);
  width: 4px;
  height: 32px;
  border-radius: 999px;
  background: var(--vp-c-border);
  opacity: 0;
  transition: opacity 0.15s ease, background-color 0.15s ease;
}

.kb-qa-panel:hover .kb-qa-resize-left::after,
.kb-qa-resize-left:hover::after,
.kb-qa-resize-left:active::after {
  opacity: 0.7;
}

.kb-qa-resize-left:hover::after,
.kb-qa-resize-left:active::after {
  background: var(--vp-c-brand-1);
  opacity: 1;
}

.kb-qa-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--vp-c-border);
  background: var(--vp-c-bg-soft);
}

.kb-qa-header-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.kb-qa-header-title svg {
  color: var(--vp-c-brand-1);
}

.kb-qa-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--vp-c-text-2, #666);
  cursor: pointer;
}

.kb-qa-icon-btn:hover {
  background: var(--vp-c-default-soft, rgba(128, 128, 128, 0.14));
  color: var(--vp-c-text-1);
}

.kb-qa-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.kb-qa-empty {
  margin: auto 0;
  padding: 8px 2px;
  text-align: center;
}

.kb-qa-empty-title {
  margin: 0 0 6px;
  font-size: 17px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.kb-qa-empty-desc {
  margin: 0 0 16px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2, #666);
}

.kb-qa-suggestions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.kb-qa-suggestion {
  padding: 9px 12px;
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-size: 13px;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}

.kb-qa-suggestion:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.kb-qa-msg {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.kb-qa-msg-user {
  align-items: flex-end;
}

.kb-qa-msg-assistant {
  align-items: flex-start;
}

.kb-qa-bubble {
  max-width: 88%;
  padding: 10px 12px;
  border-radius: 12px;
  font-size: 14px;
  line-height: 1.6;
  word-break: break-word;
}

.kb-qa-bubble-user {
  background: var(--vp-c-brand-1);
  color: #fff;
  border-bottom-right-radius: 4px;
  white-space: pre-wrap;
}

.kb-qa-bubble-assistant {
  width: 100%;
  max-width: 100%;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-border);
  border-bottom-left-radius: 4px;
}

.kb-qa-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--vp-c-text-2, #666);
}

.kb-qa-dots {
  display: inline-flex;
  gap: 3px;
}

.kb-qa-dots i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--vp-c-text-2, #666);
  animation: kb-qa-blink 1.2s infinite ease-in-out;
}

.kb-qa-dots i:nth-child(2) {
  animation-delay: 0.2s;
}

.kb-qa-dots i:nth-child(3) {
  animation-delay: 0.4s;
}

@keyframes kb-qa-blink {
  0%,
  80%,
  100% {
    opacity: 0.25;
  }
  40% {
    opacity: 1;
  }
}

.kb-qa-stopped {
  margin-top: 6px;
  font-style: italic;
}

.kb-qa-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--vp-c-danger-soft, rgba(220, 38, 38, 0.1));
  color: var(--vp-c-danger-1, #b91c1c);
  font-size: 13px;
  line-height: 1.5;
}

.kb-qa-search-btn {
  padding: 4px 10px;
  border: 1px solid currentColor;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.kb-qa-refs {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--vp-c-border);
}

.kb-qa-refs-title {
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-2, #666);
}

.kb-qa-refs-list {
  margin: 0;
  padding-left: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.kb-qa-ref-link {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.kb-qa-ref-link:hover {
  text-decoration: underline;
}

.kb-qa-ref-index {
  flex: none;
}

.kb-qa-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 0 2px;
  font-size: 12px;
  color: var(--vp-c-text-2, #666);
}

.kb-qa-latency {
  margin-right: 2px;
}

.kb-qa-feedback-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  border: 1px solid var(--vp-c-border);
  border-radius: 6px;
  background: var(--vp-c-bg);
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
}

.kb-qa-feedback-btn:hover {
  border-color: var(--vp-c-brand-1);
}

.kb-qa-thanks {
  color: var(--vp-c-text-2, #666);
}

.kb-qa-md {
  font-size: 14px;
  line-height: 1.65;
}

.kb-qa-md :deep(.kb-qa-p) {
  margin: 0 0 8px;
}

.kb-qa-md :deep(.kb-qa-p:last-child) {
  margin-bottom: 0;
}

.kb-qa-md :deep(.kb-qa-heading) {
  margin-top: 4px;
}

.kb-qa-md :deep(.kb-qa-list) {
  margin: 0 0 8px;
  padding-left: 20px;
}

.kb-qa-md :deep(.kb-qa-list li) {
  margin: 2px 0;
}

.kb-qa-md :deep(.kb-qa-pre) {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--vp-code-block-bg, #1e1e1e);
  color: var(--vp-code-block-color, #e5e5e5);
  overflow-x: auto;
  font-size: 12px;
  line-height: 1.55;
}

.kb-qa-md :deep(.kb-qa-pre code) {
  font-family: var(--vp-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  white-space: pre;
}

.kb-qa-md :deep(.kb-qa-table-wrap) {
  margin: 8px 0;
  overflow-x: auto;
  border-radius: 8px;
}

.kb-qa-md :deep(.kb-qa-table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  line-height: 1.5;
}

.kb-qa-md :deep(.kb-qa-table th),
.kb-qa-md :deep(.kb-qa-table td) {
  padding: 6px 8px;
  border: 1px solid var(--vp-c-border);
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}

.kb-qa-md :deep(.kb-qa-table th) {
  background: var(--vp-c-bg-soft);
  font-weight: 600;
}

.kb-qa-md :deep(.kb-qa-table tbody tr:nth-child(even) td) {
  background: var(--vp-c-bg-soft);
}

.kb-qa-md :deep(.kb-qa-inline-code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--vp-c-default-soft, rgba(128, 128, 128, 0.14));
  font-family: var(--vp-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.9em;
}

.kb-qa-md :deep(.kb-qa-link),
.kb-qa-md :deep(.kb-qa-cite) {
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.kb-qa-md :deep(.kb-qa-link:hover),
.kb-qa-md :deep(.kb-qa-cite:hover) {
  text-decoration: underline;
}

.kb-qa-md :deep(strong) {
  font-weight: 600;
}

.kb-qa-footer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--vp-c-border);
  background: var(--vp-c-bg);
}

.kb-qa-input-wrap {
  flex: 1;
  min-width: 0;
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  background: var(--vp-c-bg-soft);
  padding: 6px 8px 2px;
  transition: border-color 0.15s ease;
}

.kb-qa-input-wrap:focus-within {
  border-color: var(--vp-c-brand-1);
}

.kb-qa-input {
  display: block;
  width: 100%;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--vp-c-text-1);
  font-size: 14px;
  line-height: 1.5;
  font-family: inherit;
  box-sizing: border-box;
}

.kb-qa-input::placeholder {
  color: var(--vp-c-text-3, #999);
}

.kb-qa-input-meta {
  margin-top: 2px;
  text-align: right;
  font-size: 11px;
  color: var(--vp-c-text-3, #999);
}

.kb-qa-btn {
  flex: none;
  height: 40px;
  padding: 0 14px;
  border: 1px solid var(--vp-c-brand-1);
  border-radius: 10px;
  background: var(--vp-c-brand-1);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.kb-qa-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.kb-qa-btn-stop {
  border-color: var(--vp-c-border);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

@media (max-width: 640px) {
  .kb-qa-fab {
    right: 16px;
    bottom: 16px;
    padding: 10px 14px;
  }

  .kb-qa-panel {
    inset: 0;
    width: 100vw !important;
    height: 100vh !important;
    height: 100dvh !important;
    max-width: none;
    max-height: none;
    border: none;
    border-radius: 0;
  }

  .kb-qa-resize {
    display: none;
  }

  .kb-qa-messages {
    padding: 12px;
  }
}
</style>
