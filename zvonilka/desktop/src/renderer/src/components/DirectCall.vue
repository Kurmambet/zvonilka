<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount, onMounted } from 'vue'
import {
  DIRECT_STUN_SERVERS,
  useDirectCall,
  type DirectIceMode,
  type DirectStunUrl
} from '../composables/useDirectCall'
import { probeDirectStun, type StunProbeResult } from '../composables/probeDirectStun'
import CallDiagnosticsPanel from './CallDiagnosticsPanel.vue'
import SoundSettings from './SoundSettings.vue'
import { useCallSound } from '../composables/useCallSound'

const stunUrl = ref<DirectStunUrl>(DIRECT_STUN_SERVERS[0].url)

const iceMode = ref<DirectIceMode>('lan')
const emit = defineEmits<{ back: [] }>()

const {
  diagnostics,
  reportEpoch,
  formatDiagnostics,
  readRouteReport,
  sampleDiagnostics,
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
  hasSrflx,
  selectedPair,
  refreshSelectedPair,
  replaceMicrophoneTrack
} = useDirectCall()

const diagnosticsAvailable = diagnostics.available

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
const sound = useCallSound({
  canCapture: () => phase.value === 'connected',
  outputPlayers: () => [player.value],
  replaceTrack: replaceMicrophoneTrack
})
const {
  selectedMicrophone,
  microphones,
  outputs,
  outputId,
  outputSupported,
  outputNotice,
  busy,
  testing,
  microphone,
  level,
  highPassEnabled,
  echoCancellationEnabled,
  noiseMode,
  rnnoiseNotice,
  highPassHz,
  microphoneGain,
  microphoneOverload,
  testRecordingUrl,
  testPlaying,
  testVolume,
  selectOutput,
  setHighPassEnabled,
  setHighPassHz,
  setMicrophoneGain,
  refreshMicrophones,
  bindTestPlayer,
  toggleMicrophoneTest,
  cancelMicrophoneTest,
  toggleTestPlayback,
  restartTestPlayback,
  setTestVolume,
  microphoneError,
  toggleMicrophone
} = sound

watch(
  phase,
  (value) => {
    if (value === 'idle' || value === 'failed') sound.stopCapture()
  },
  { flush: 'sync' }
)

function sampleCurrentCall(): void {
  void sampleDiagnostics(player.value, () => microphone.value)
}

watch(phase, (value) => {
  if (value === 'connected') sampleCurrentCall()
})

let diagnosticTimer = 0
onMounted(() => {
  diagnosticTimer = window.setInterval(sampleCurrentCall, 2000)
})
onBeforeUnmount(() => window.clearInterval(diagnosticTimer))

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
    await sound.playOnOutput(
      element,
      () =>
        player.value === element && remoteStream.value === stream && element.srcObject === stream
    )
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
  sound.stopCapture()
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
  <main class="panel panel--workspace direct-call" aria-labelledby="direct-call-title">
    <header class="call-header">
      <div>
        <h1 id="direct-call-title">Без сервера Zvonilka</h1>
        <p v-if="status" role="status">{{ status }}</p>
        <p v-else class="route-label">Звонок один на один без аккаунта и комнаты</p>
      </div>
      <div class="call-header-actions">
        <button v-if="!canStart" class="disconnect call-disconnect" type="button" @click="reset">
          {{
            phase === 'connected' || phase === 'disconnected'
              ? 'Завершить звонок'
              : 'Отменить попытку'
          }}
        </button>
        <button type="button" @click="emit('back')">Назад ко входу</button>
      </div>
    </header>

    <section v-if="canStart" class="room-card" aria-label="Подготовка звонка">
      <template v-if="iceMode === 'internet'">
        <label>
          STUN-сервер
          <select v-model="stunUrl">
            <option v-for="server in DIRECT_STUN_SERVERS" :key="server.url" :value="server.url">
              {{ server.label }} : {{ stunStatus(server.url) }}
            </option>
          </select>
        </label>

        <button v-if="probing" type="button" @click="cancelStunProbes">Остановить проверку</button>
        <button v-else type="button" @click="checkStunServers">Проверить STUN-серверы</button>
      </template>
      <label>
        Режим соединения
        <select v-model="iceMode">
          <option value="lan">LAN - без STUN и TURN</option>
          <option value="internet">Интернет - STUN, без TURN</option>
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
    </section>

    <section
      v-if="outgoing && phase !== 'connected' && phase !== 'disconnected'"
      class="room-card"
      aria-label="Исходящий блок звонка"
    >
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
    </section>

    <section v-if="waitingForAnswer" class="room-card" aria-label="Ответ собеседника">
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
    </section>
    <audio ref="player"></audio>
    <section
      v-if="phase === 'connected' || phase === 'disconnected'"
      class="room-card"
      aria-label="Управление звуком"
    >
      <h3>Звук</h3>
      <button v-if="playbackBlocked" type="button" @click="playRemote">
        Включить звук собеседника
      </button>
      <button
        v-if="phase === 'connected' || microphone"
        type="button"
        :disabled="busy || testing"
        :aria-pressed="microphone"
        @click="toggleMicrophone"
      >
        {{ microphone ? 'Выключить микрофон' : 'Включить микрофон' }}
      </button>
      <SoundSettings
        v-model="selectedMicrophone"
        :microphones="microphones"
        :outputs="outputs"
        :output-id="outputId"
        :output-supported="outputSupported"
        :output-notice="outputNotice"
        :busy="busy"
        :testing="testing"
        :microphone="microphone"
        :level="level"
        :high-pass-enabled="highPassEnabled"
        :echo-cancellation-enabled="echoCancellationEnabled"
        :noise-mode="noiseMode"
        :rnnoise-notice="rnnoiseNotice"
        :high-pass-hz="highPassHz"
        :microphone-gain="microphoneGain"
        :microphone-overload="microphoneOverload"
        :test-recording-url="testRecordingUrl"
        :test-playing="testPlaying"
        :test-volume="testVolume"
        @output="selectOutput"
        @high-pass-enabled="setHighPassEnabled"
        @echo-cancellation-enabled="echoCancellationEnabled = $event"
        @noise-mode="noiseMode = $event"
        @high-pass-hz="setHighPassHz"
        @microphone-gain="setMicrophoneGain"
        @refresh-devices="refreshMicrophones"
        @player="bindTestPlayer"
        @playing="testPlaying = $event"
        @toggle-test="toggleMicrophoneTest"
        @close-test="cancelMicrophoneTest"
        @toggle-playback="toggleTestPlayback"
        @restart-playback="restartTestPlayback"
        @volume="setTestVolume"
      />
      <p v-if="microphoneError" class="error" role="alert">{{ microphoneError }}</p>
    </section>

    <section
      v-if="hasSrflx !== null || phase === 'connected'"
      class="room-card"
      aria-label="Маршрут звонка"
    >
      <h3>Маршрут звонка</h3>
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
    </section>
    <p v-if="copyNotice" role="status">{{ copyNotice }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <CallDiagnosticsPanel
      v-if="diagnosticsAvailable"
      :key="reportEpoch"
      :diagnostics="diagnostics"
      :format-report="formatDiagnostics"
      :read-route="readRouteReport"
    />
  </main>
</template>

<style scoped src="../App.css"></style>
<style scoped src="./RoomsPanel.css"></style>

<style scoped>
.direct-call {
  display: grid;
  gap: 0.875rem;
}

.direct-call textarea {
  width: 100%;
  min-width: 0;
  resize: vertical;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--ev-c-gray-1);
  border-radius: 0.5rem;
  background: var(--color-background-soft);
  color: var(--color-text);
  color-scheme: dark;
  font: inherit;
  user-select: text;
}

.direct-call textarea:focus-visible {
  outline: 1px solid #9baec2;
  outline-offset: -1px;
}
</style>
