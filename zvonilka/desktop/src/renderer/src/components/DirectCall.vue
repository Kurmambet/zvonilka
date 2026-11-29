<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import {
  DIRECT_STUN_SERVERS,
  useDirectCall,
  type DirectIceMode,
  type DirectStunUrl
} from '../composables/useDirectCall'
import { probeDirectStun, type StunProbeResult } from '../composables/probeDirectStun'
const stunUrl = ref<DirectStunUrl>(DIRECT_STUN_SERVERS[0].url)

const iceMode = ref<DirectIceMode>('lan')
const emit = defineEmits<{ back: [] }>()

const {
  phase,
  error,
  outgoing,
  outgoingType,
  applyingAnswer,
  createOffer,
  acceptOffer,
  applyAnswer,
  answerCopied,
  stop,
  remoteStream,
  microphoneOn,
  microphoneBusy,
  microphoneError,
  toggleMicrophone,
  hasSrflx,
  selectedPair,
  refreshSelectedPair
} = useDirectCall()

const incoming = ref('')
const copyNotice = ref('')
const canStart = computed(() => phase.value === 'idle' || phase.value === 'failed')
const waitingForAnswer = computed(() => phase.value === 'waiting' && outgoingType.value === 'offer')
const status = computed(() => {
  switch (phase.value) {
    case 'gathering':
      return 'Собираем ICE-кандидатов…'
    case 'waiting':
      return outgoingType.value === 'offer' ? 'Ожидаем ответ' : 'Ответ готов к отправке'
    case 'checking':
      return 'Проверяем прямой маршрут'
    case 'connected':
      return 'Соединено'
    case 'disconnected':
      return 'Связь с собеседником потеряна. Ждём восстановления…'
    default:
      return ''
  }
})

const player = ref<HTMLAudioElement | null>(null)
const playbackBlocked = ref(false)

const probing = ref(false)
const probeResults = ref<Partial<Record<DirectStunUrl, StunProbeResult | 'checking'>>>({})
let probeRun: AbortController | undefined

function cancelStunProbes(): void {
  const run = probeRun
  probeRun = undefined
  run?.abort()
  probing.value = false

  for (const { url } of DIRECT_STUN_SERVERS) {
    if (probeResults.value[url] === 'checking') delete probeResults.value[url]
  }
}

async function checkStunServers(): Promise<void> {
  if (!canStart.value || iceMode.value !== 'internet' || probeRun) return

  const run = new AbortController()
  probeRun = run
  probing.value = true
  probeResults.value = {}

  try {
    for (const { url } of DIRECT_STUN_SERVERS) {
      if (run.signal.aborted) break
      probeResults.value[url] = 'checking'

      const result = await probeDirectStun(url, run.signal)
      if (probeRun !== run) return
      probeResults.value[url] = result
    }
  } finally {
    if (probeRun === run) {
      probeRun = undefined
      probing.value = false
    }
  }
}

function stunStatus(url: DirectStunUrl): string {
  const result = probeResults.value[url]
  if (result === 'checking') return 'проверяем…'

  switch (result?.state) {
    case 'available':
      return `доступен · ${result.elapsedMs} мс до srflx`
    case 'no-srflx':
      return result.errorCode ? `нет srflx · ICE ${result.errorCode}` : 'нет srflx'
    case 'timeout':
      return 'нет srflx за 4 с'
    case 'error':
      return 'ошибка проверки'
    default:
      return 'не проверен'
  }
}

watch(iceMode, (mode) => {
  if (mode === 'lan') cancelStunProbes()
})

onBeforeUnmount(cancelStunProbes)

async function playRemote(): Promise<void> {
  const element = player.value
  const stream = remoteStream.value
  if (!element || !stream) return
  try {
    await element.play()
    if (element.srcObject === stream && remoteStream.value === stream) {
      playbackBlocked.value = false
    }
  } catch {
    if (element.srcObject === stream && remoteStream.value === stream) {
      playbackBlocked.value = true
    }
  }
}

watch(
  [player, remoteStream],
  ([element, stream]) => {
    playbackBlocked.value = false
    if (!element) return
    element.pause()
    element.srcObject = stream
    if (stream) void playRemote()
  },
  { flush: 'post' }
)

watch(outgoing, () => {
  copyNotice.value = ''
})

function reset(): void {
  stop()
  incoming.value = ''
  copyNotice.value = ''
}

async function copyBlock(): Promise<void> {
  const text = outgoing.value
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    if (outgoing.value !== text) return
    copyNotice.value = 'Блок скопирован.'
    answerCopied()
  } catch {
    if (outgoing.value === text) copyNotice.value = 'Выделите и скопируйте блок вручную.'
  }
}
</script>

<template>
  <main class="direct-call" aria-labelledby="direct-call-title">
    <h1 id="direct-call-title">Без сервера Zvonilka</h1>
    <p>
      В LAN STUN выключен. В интернете используется выбранный STUN. TURN выключен в обоих режимах.
    </p>

    <template v-if="canStart">
      <template v-if="iceMode === 'internet'">
        <label>
          STUN-сервер
          <select v-model="stunUrl">
            <option v-for="server in DIRECT_STUN_SERVERS" :key="server.url" :value="server.url">
              {{ server.label }} — {{ stunStatus(server.url) }}
            </option>
          </select>
        </label>

        <button v-if="probing" type="button" @click="cancelStunProbes">Остановить проверку</button>
        <button v-else type="button" @click="checkStunServers">Проверить STUN-серверы</button>
      </template>
      <label>
        Режим соединения
        <select v-model="iceMode">
          <option value="lan">LAN — без STUN и TURN</option>
          <option value="internet">Интернет — STUN, без TURN</option>
        </select>
      </label>
      <button type="button" :disabled="probing" @click="createOffer(iceMode, stunUrl)">
        Создать приглашение
      </button>
      <label for="direct-offer">Или вставьте приглашение</label>
      <textarea id="direct-offer" v-model="incoming" rows="3" spellcheck="false" />
      <button
        type="button"
        :disabled="probing || !incoming.trim()"
        @click="acceptOffer(incoming, iceMode, stunUrl)"
      >
        Принять приглашение
      </button>
    </template>

    <template v-if="outgoing">
      <label for="direct-outgoing">{{ outgoingType === 'offer' ? 'Приглашение' : 'Ответ' }}</label>
      <textarea id="direct-outgoing" :value="outgoing" readonly rows="3" spellcheck="false" />
      <button type="button" @click="copyBlock">Копировать блок</button>
      <button
        v-if="phase === 'waiting' && outgoingType === 'answer'"
        type="button"
        @click="answerCopied"
      >
        Ответ отправлен вручную
      </button>
    </template>

    <template v-if="waitingForAnswer">
      <label for="direct-answer">Вставьте ответ</label>
      <textarea
        id="direct-answer"
        v-model="incoming"
        :disabled="applyingAnswer"
        rows="3"
        spellcheck="false"
      />
      <button
        type="button"
        :disabled="applyingAnswer || !incoming.trim()"
        @click="applyAnswer(incoming)"
      >
        Применить ответ
      </button>
    </template>
    <audio ref="player"></audio>
    <button v-if="playbackBlocked" type="button" @click="playRemote">
      Включить звук собеседника
    </button>

    <button
      v-if="phase === 'connected' || (phase === 'disconnected' && microphoneOn)"
      type="button"
      :disabled="microphoneBusy"
      :aria-pressed="microphoneOn"
      @click="toggleMicrophone"
    >
      {{ microphoneOn ? 'Выключить микрофон' : 'Включить микрофон' }}
    </button>

    <p v-if="microphoneError" role="alert">{{ microphoneError }}</p>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="hasSrflx !== null" role="status">
      {{
        hasSrflx ? 'Внешний кандидат STUN получен (srflx).' : 'Внешний кандидат STUN не получен.'
      }}
    </p>

    <template v-if="phase === 'connected'">
      <p v-if="selectedPair" role="status">
        Выбранная ICE-пара: {{ selectedPair.local }} ↔ {{ selectedPair.remote }}.
      </p>
      <p v-else role="status">Типы выбранной ICE-пары пока недоступны.</p>
      <button type="button" @click="refreshSelectedPair">Обновить ICE-пару</button>
    </template>
    <p v-if="copyNotice" role="status">{{ copyNotice }}</p>
    <p v-if="error" role="alert">{{ error }}</p>

    <button v-if="phase !== 'idle'" type="button" @click="reset">
      {{ phase === 'connected' ? 'Завершить' : 'Сбросить попытку' }}
    </button>
    <button type="button" @click="emit('back')">Назад ко входу</button>
  </main>
</template>

<style scoped>
.direct-call {
  display: grid;
  gap: 0.75rem;
  width: min(25rem, calc(100vw - 2rem));
  padding: 1.5rem;
  border-radius: 0.75rem;
  background: var(--color-background-soft);
}

button {
  justify-self: start;
}
</style>
