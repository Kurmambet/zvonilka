<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { ComponentPublicInstance } from 'vue'
import SoundSettings from './SoundSettings.vue'
import {
  clampHighPassHz,
  closeMicrophonePath,
  createMicrophonePipeline,
  DEFAULT_HIGH_PASS_HZ,
  setMicrophoneHighPassEnabled,
  updateMicrophoneGain,
  updateMicrophoneHighPass,
  type NoiseMode,
  type MicrophonePath
} from '../audio/microphonePipeline'
import type { AudioPeer, AudioSignal, WsDiagnostic } from '../../../shared/audio'
import { useCallDiagnostics } from '../composables/useCallDiagnostics'
import type { LinkDiagnostic } from '../composables/useCallDiagnostics'

const props = defineProps<{ displayName?: string; iceMode: IceMode }>()

type Link = {
  peer: AudioPeer
  pc: RTCPeerConnection
  iceReady: Promise<boolean>
  sender?: RTCRtpSender
  remote?: MediaStream
  player?: HTMLAudioElement
  boost?: {
    input: MediaStream
    source: MediaStreamAudioSourceNode
    gain: GainNode
    ceiling: WaveShaperNode
    output: MediaStreamAudioDestinationNode
    consumer: HTMLAudioElement
  }
  cancelGather?: () => void
  diagnostic: LinkDiagnostic
}

const links = new Map<string, Link>()
const peers = shallowRef<AudioPeer[]>([])
const notes = ref<Record<string, string>>({})
const mutedPeers = ref<Record<string, boolean>>({})
const peerVolumes = ref<Record<string, number>>({})
let playbackContext: AudioContext | undefined
const peakCurve = Float32Array.from({ length: 2049 }, (_, i) => {
  const sample = (i / 1024 - 1) * 2
  const magnitude = Math.abs(sample)
  if (magnitude <= 0.8) return sample
  return Math.sign(sample) * (0.8 + 0.18 * Math.tanh((magnitude - 0.8) / 0.18))
})

const microphoneError = ref('')
const microphone = ref(false)
const busy = ref(false)
const microphones = shallowRef<MediaDeviceInfo[]>([])
const selectedMicrophone = ref('')
const outputs = shallowRef<MediaDeviceInfo[]>([])
const outputId = ref('')
const outputNotice = ref('')
const outputSupported =
  typeof (HTMLMediaElement.prototype as Partial<OutputPlayer>).setSinkId === 'function'
const sinkTasks = new WeakMap<HTMLAudioElement, Promise<void>>()
type OutputPlayer = HTMLAudioElement & {
  readonly sinkId: string
  setSinkId(id: string): Promise<void>
}
const microphoneGain = ref(100)
const highPassEnabled = ref(true)
const echoCancellationEnabled = ref(true)
const noiseMode = ref<NoiseMode>('standard')
const rnnoiseNotice = ref('')
const highPassHz = ref(DEFAULT_HIGH_PASS_HZ)
const microphoneOverload = ref(false)
let capture: MicrophonePath | undefined
let ticket = 0
let disposed = false
let deviceRequest = 0

const testing = ref(false)
const level = ref(0)
const testRecordingUrl = ref('')
const testPlayer = ref<HTMLAudioElement | null>(null)
const testPlaying = ref(false)
const testVolume = ref(100)
let testPath: MicrophonePath | undefined
let testRecorder: MediaRecorder | undefined
let meterFrame = 0
let testTimer = 0

const diagnostics = useCallDiagnostics()
const graphOpen = ref(false)

const diagnosticsOpen = ref(false)
const documentVisible = ref(document.visibilityState === 'visible')

const graphActive = computed(
  () => diagnosticsOpen.value && graphOpen.value && documentVisible.value
)

function syncGraphVisibility(): void {
  documentVisible.value = document.visibilityState === 'visible'
}
const graphPeer = ref('')
const graphMode = ref<'rtt' | 'bitrate' | 'loss'>('rtt')
const graphLinks = computed(() => {
  if (!graphActive.value) return []
  void diagnostics.revision.value
  return diagnostics.graphLinks().slice()
})
const graphLink = computed(
  () =>
    graphLinks.value.find((link) => link.id === graphPeer.value) ??
    graphLinks.value.find((link) => !link.closed) ??
    graphLinks.value[0]
)
const graph = computed(() => {
  const link = graphLinks.value.find((item) => item === graphLink.value)
  const samples = link?.samples ?? []
  const mode = graphMode.value
  const inbound = samples.map((sample) => sample.audio.find((row) => row.direction === 'in'))
  const outbound = samples.map((sample) => sample.audio.find((row) => row.direction === 'out'))
  const losses = inbound.map((row, i) => {
    const before = inbound[i - 1]

    if (
      !row ||
      !before ||
      row.stream !== before.stream ||
      row.packets === null ||
      before.packets === null ||
      row.lost === null ||
      before.lost === null
    ) {
      return null
    }

    const received = row.packets - before.packets
    const lost = row.lost - before.lost
    const expected = received + lost

    if (received < 0 || lost < 0 || expected <= 0) return null

    return { lost, expected, percent: (lost / expected) * 100 }
  })

  const values =
    mode === 'bitrate'
      ? [
          inbound.map((row) => row?.bitrateKbps ?? null),
          outbound.map((row) => row?.bitrateKbps ?? null)
        ]
      : [
          mode === 'rtt'
            ? samples.map((sample) => sample.rttMs)
            : losses.map((loss) => loss?.percent ?? null)
        ]

  const peak = Math.ceil(Math.max(1, ...values.flat().map((value) => value ?? 0)))
  const times = samples.map((sample) => Date.parse(sample.at))
  const first = times[0] ?? 0
  const duration = Math.max(1, (times.at(-1) ?? first) - first)
  const series = values.map((line) =>
    line.flatMap((value, index) => {
      if (value === null) return []
      const x = (i: number): number => 54 + (266 * (times[i] - first)) / duration
      const y = (v: number): number => 68 - (60 * v) / peak
      const previous = line[index - 1]
      return [
        {
          index,
          x: x(index),
          y: y(value),
          segment:
            previous != null ? `M${x(index - 1)},${y(previous)} L${x(index)},${y(value)}` : '',
          loss: mode === 'loss' ? losses[index] : null
        }
      ]
    })
  )
  return {
    series,
    peak,
    seconds: Math.round(duration / 1000),
    incoming: inbound.at(-1),
    outgoing: outbound.at(-1),
    last: samples.at(-1)
  }
})

function graphValue(value: number | null | undefined, unit: string): string {
  return value == null ? '—' : `${Math.round(value * 10) / 10} ${unit}`
}
const diagnosticsAvailable = diagnostics.available
const diagnosticsText = ref('')
const diagnosticsStatus = ref('')
const routeReport = ref('')
type IceMode = 'all' | 'relay'

const lastIceMode = ref<IceMode | null>(null)

function iceModeLabel(mode: IceMode): string {
  return mode === 'relay' ? 'Только TURN' : 'Авто'
}
let diagnosticTimer = 0
let copyRequest = 0
let routeRequest = 0

const wsDiagnostics = shallowRef<WsDiagnostic[]>([])
let currentAuthRequestId: string | undefined

function recordWs(item: WsDiagnostic): void {
  if (item.event === 'ws.started') {
    diagnostics.reset()
    copyRequest++
    diagnosticsText.value = ''
    diagnosticsStatus.value = ''
    currentAuthRequestId = undefined
    wsDiagnostics.value = [item]
    return
  }

  // Поздний close от сокета, который заменили после обновления токена,
  // не должен выглядеть как закрытие новой попытки.
  if (item.event === 'ws.attempt') currentAuthRequestId = item.authRequestId
  if (item.authRequestId && item.authRequestId !== currentAuthRequestId) return

  const rows = wsDiagnostics.value
  if (item.event === 'ws.heartbeat-ack') {
    wsDiagnostics.value = [...rows.filter((row) => row.event !== 'ws.heartbeat-ack'), item].slice(
      -64
    )
  } else {
    wsDiagnostics.value = [...rows, item].slice(-64)
  }
}

function key(peer: AudioPeer): string {
  return `${peer.roomId}:${peer.userId}:${peer.generation}`
}

function current(link: Link): boolean {
  return links.get(key(link.peer)) === link
}

function peerLabel(peer: AudioPeer, index: number): string {
  return peer.displayName || `Собеседник ${index + 1}`
}

function setNote(link: Link, text: string): void {
  notes.value[key(link.peer)] = text
}

async function copyDiagnostics(kind: 'summary' | 'json'): Promise<void> {
  const attempt = ++copyRequest
  const media = diagnostics.format(props.displayName ?? '', kind)
  const rows = wsDiagnostics.value

  const text =
    kind === 'json'
      ? JSON.stringify({
          ...JSON.parse(media),
          iceTransportPolicy: lastIceMode.value,
          websocket: rows
        })
      : [
          `Режим ICE: ${lastIceMode.value ? iceModeLabel(lastIceMode.value) : 'нет данных'}`,
          media,
          '',
          'WebSocket:',
          ...(rows.length
            ? rows.map((row) =>
                [
                  row.at,
                  row.event,
                  row.authRequestId ? `auth=${row.authRequestId}` : '',
                  row.generation ? `generation=${row.generation}` : '',
                  row.reason ? `reason=${row.reason}` : '',
                  row.closeCode !== undefined ? `close=${row.closeCode}` : '',
                  row.wasClean !== undefined ? `clean=${row.wasClean}` : ''
                ]
                  .filter(Boolean)
                  .join(' · ')
              )
            : ['нет данных'])
        ].join('\n')
  diagnosticsText.value = ''
  diagnosticsStatus.value = ''

  try {
    await navigator.clipboard.writeText(text)
    if (attempt === copyRequest) diagnosticsStatus.value = 'Диагностика скопирована.'
  } catch {
    if (attempt !== copyRequest) return
    diagnosticsText.value = text
    diagnosticsStatus.value = 'Буфер обмена недоступен. Скопируйте текст из поля ниже.'
  }
}

async function refreshRouteReport(): Promise<void> {
  const request = ++routeRequest
  routeReport.value = ''

  const rows = await Promise.all(
    peers.value.map(async (peer, index) => {
      const label = peerLabel(peer, index)
      const link = links.get(key(peer))
      if (!link) return `${label}: активного аудиосоединения нет`

      try {
        const route = await diagnostics.routeNow(link.pc)
        return current(link) ? `${label}: ${route}` : `${label}: соединение изменилось`
      } catch {
        return `${label}: не удалось прочитать статистику`
      }
    })
  )

  if (request === routeRequest) routeReport.value = rows.join('\n')
}

function togglePeerMute(peer: AudioPeer): void {
  const id = key(peer)
  const link = links.get(id)
  const player = link?.player
  if (!link || !player) return

  player.muted = !player.muted
  mutedPeers.value[id] = player.muted
  diagnostics.record('player.mute-changed', link, { muted: player.muted })

  if (!player.muted && player.paused && player.srcObject) {
    void playOnOutput(player, () => current(link) && link.player === player).catch(() => {})
  }
}

function setPlayerVolume(player: HTMLAudioElement | null | undefined, event: Event): void {
  const input = event.currentTarget
  if (!player || !(input instanceof HTMLInputElement)) return
  player.volume = input.valueAsNumber / 100
}

function routePlayer(player: HTMLAudioElement): Promise<void> {
  if (!outputSupported) return Promise.resolve()
  const audio = player as OutputPlayer
  const sync = async (): Promise<void> => {
    while (audio.sinkId !== outputId.value) {
      const requested = outputId.value
      try {
        await audio.setSinkId(requested)
      } catch (error) {
        if (requested !== outputId.value) continue
        throw error
      }
    }
  }
  const task = (sinkTasks.get(player) ?? Promise.resolve()).then(sync, sync)
  sinkTasks.set(player, task)
  return task
}

function reportOutputError(error: unknown): void {
  const detail = error instanceof Error ? ` (${error.name})` : ''
  outputNotice.value = `Не удалось переключить выход${detail}. Выберите другое устройство.`
}

function selectOutput(id: string, notice = ''): void {
  outputId.value = id
  outputNotice.value = notice
  const players = [testPlayer.value, ...Array.from(links.values(), (link) => link.player)]
  for (const player of players) {
    if (!player) continue
    void routePlayer(player)
      .then(() => {
        if (outputId.value !== id || disposed || !player.paused || !player.srcObject) return
        if (Array.from(links.values()).some((link) => link.player === player)) {
          void player.play().catch(() => {})
        }
      })
      .catch((error: unknown) => {
        if (outputId.value === id) reportOutputError(error)
      })
  }
}

async function playOnOutput(player: HTMLAudioElement, stillCurrent: () => boolean): Promise<void> {
  try {
    await routePlayer(player)
  } catch (error) {
    if (stillCurrent()) reportOutputError(error)
    return
  }
  if (stillCurrent()) await player.play()
}

function bindTestPlayer(element: unknown): void {
  testPlayer.value = element instanceof HTMLAudioElement ? element : null
}

function setTestVolume(event: Event): void {
  const input = event.currentTarget
  if (!(input instanceof HTMLInputElement)) return
  testVolume.value = input.valueAsNumber
  setPlayerVolume(testPlayer.value, event)
}

function toggleTestPlayback(): void {
  const player = testPlayer.value
  if (!player) return

  if (player.paused) {
    void playOnOutput(player, () => testPlayer.value === player && !microphone.value).catch(() => {
      microphoneError.value = 'Не удалось воспроизвести тестовую запись.'
    })
  } else {
    player.pause()
  }
}

function restartTestPlayback(): void {
  const player = testPlayer.value
  if (!player) return
  player.currentTime = 0
  if (player.paused) toggleTestPlayback()
}

function clearTestRecording(): void {
  testPlaying.value = false
  testPlayer.value?.pause()
  if (testRecordingUrl.value) URL.revokeObjectURL(testRecordingUrl.value)
  testRecordingUrl.value = ''
}

function startTestRecording(input: MediaStream, attempt: number): void {
  const recorder = new MediaRecorder(input)
  const chunks: Blob[] = []
  testRecorder = recorder

  recorder.ondataavailable = ({ data }) => {
    if (data.size > 0) chunks.push(data)
  }

  recorder.onstop = () => {
    if (testRecorder !== recorder || attempt !== ticket) return
    testRecorder = undefined
    stopMicrophoneTest()
    busy.value = false

    const recording = new Blob(chunks, { type: recorder.mimeType })
    if (!recording.size) {
      microphoneError.value = 'Запись пуста. Запустите проверку ещё раз.'
      return
    }

    const url = URL.createObjectURL(recording)
    testRecordingUrl.value = url
    void nextTick(() => {
      const player = testPlayer.value
      if (!player || testRecordingUrl.value !== url || microphone.value) return
      player.volume = testVolume.value / 100
      void playOnOutput(
        player,
        () => testPlayer.value === player && testRecordingUrl.value === url && !microphone.value
      ).catch(() => {})
    })
  }

  recorder.onerror = () => {
    if (testRecorder !== recorder || attempt !== ticket) return
    stopMicrophoneTest()
    busy.value = false
    microphoneError.value = 'Не удалось записать звук для проверки.'
  }

  recorder.start()
}

function finishMicrophoneTest(): void {
  const recorder = testRecorder
  if (!recorder || recorder.state === 'inactive') return
  busy.value = true
  window.clearTimeout(testTimer)
  recorder.stop()
}

async function refreshMicrophones(): Promise<void> {
  const request = ++deviceRequest
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    if (disposed || request !== deviceRequest) return

    outputs.value = devices.filter(
      (device) =>
        device.kind === 'audiooutput' &&
        Boolean(device.deviceId) &&
        device.deviceId !== 'default' &&
        device.deviceId !== 'communications'
    )
    if (outputId.value && !outputs.value.some((device) => device.deviceId === outputId.value)) {
      selectOutput('', 'Выбранный выход недоступен. Звук переключается на системный выход.')
    }

    microphones.value = devices.filter(
      (device) =>
        device.kind === 'audioinput' &&
        Boolean(device.deviceId) &&
        device.deviceId !== 'default' &&
        device.deviceId !== 'communications'
    )
  } catch {
    // Сохраняем выбранное устройство при временной ошибке перечисления.
  }
}

async function openMicrophone(mode: NoiseMode): Promise<MediaStream> {
  const deviceId = selectedMicrophone.value
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      echoCancellation: echoCancellationEnabled.value,
      noiseSuppression: mode === 'standard'
    }
  })
  const settings = stream.getAudioTracks()[0]?.getSettings()
  console.info('[Zvonilka] microphone capture', {
    echoCancellation: settings?.echoCancellation ?? 'not reported',
    noiseSuppression: settings?.noiseSuppression ?? 'not reported',
    autoGainControl: settings?.autoGainControl ?? 'not reported'
  })
  return stream
}

function microphoneErrorText(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') {
      return 'Нет доступа к микрофону. Проверьте разрешения системы.'
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      return 'Выбранный микрофон недоступен. Выберите другой вход.'
    }
    if (error.name === 'NotReadableError') {
      return 'Не удалось открыть микрофон. Проверьте устройство и другие приложения.'
    }
  }
  return 'Не удалось запустить микрофон.'
}

function openMicrophonePath(): Promise<MicrophonePath> {
  rnnoiseNotice.value = ''
  const attempt = ticket
  return createMicrophonePipeline(
    openMicrophone,
    noiseMode.value,
    (duringCapture) => {
      if (attempt !== ticket || disposed) return
      rnnoiseNotice.value = duringCapture
        ? 'RNNoise остановился. Звук идёт без шумоподавления до перезапуска микрофона.'
        : 'RNNoise недоступен. Используется штатное шумоподавление.'
      noiseMode.value = 'standard'
    },
    () => ({
      gainPercent: microphoneGain.value,
      highPassHz: highPassHz.value,
      highPassEnabled: highPassEnabled.value
    })
  )
}

function setHighPassEnabled(enabled: boolean): void {
  highPassEnabled.value = enabled
  const path = capture ?? testPath
  if (path) setMicrophoneHighPassEnabled(path, enabled)
}

function setHighPassHz(hz: number): void {
  if (!Number.isFinite(hz)) return
  highPassHz.value = clampHighPassHz(hz)
  const path = capture ?? testPath
  if (path) updateMicrophoneHighPass(path, highPassHz.value)
}

let microphonePeakAt = -Infinity

function stopMicrophoneMeter(): void {
  microphonePeakAt = -Infinity
  microphoneOverload.value = false
  window.cancelAnimationFrame(meterFrame)
  level.value = 0
}

function startMicrophoneMeter(path: MicrophonePath): void {
  stopMicrophoneMeter()
  microphoneOverload.value = false
  const samples = new Float32Array(path.analyser.fftSize)
  function sample(now = performance.now()): void {
    if (capture !== path && testPath !== path) return
    path.analyser.getFloatTimeDomainData(samples)
    let sum = 0
    let peak = 0
    for (const value of samples) {
      sum += value * value
      peak = Math.max(peak, Math.abs(value))
    }
    level.value = Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 400))
    if (peak >= 0.98) microphonePeakAt = now
    microphoneOverload.value = now - microphonePeakAt < 500
    meterFrame = window.requestAnimationFrame(sample)
  }
  sample()
}

function setMicrophoneGain(percent: number): void {
  if (!Number.isFinite(percent)) return
  microphoneGain.value = Math.max(50, Math.min(200, percent))
  microphoneOverload.value = false
  const path = capture ?? testPath
  if (path) updateMicrophoneGain(path, microphoneGain.value)
}

function cancelMicrophoneTest(): void {
  testPlayer.value?.pause()
  if (microphone.value) return
  ticket++
  stopMicrophoneTest()
  clearTestRecording()
  busy.value = false
  microphoneOverload.value = false
}

function stopMicrophoneTest(): void {
  const recorder = testRecorder
  testRecorder = undefined
  if (recorder) {
    recorder.ondataavailable = null
    recorder.onstop = null
    recorder.onerror = null
    if (recorder.state !== 'inactive') recorder.stop()
  }

  stopMicrophoneMeter()
  window.clearTimeout(testTimer)
  closeMicrophonePath(testPath)
  testPath = undefined
  testing.value = false
}

async function toggleMicrophoneTest(): Promise<void> {
  if (busy.value || microphone.value || !peers.value.length) return
  if (testing.value) {
    finishMicrophoneTest()
    return
  }

  clearTestRecording()
  const attempt = ++ticket
  let path: MicrophonePath | undefined
  microphoneError.value = ''
  busy.value = true

  try {
    path = await openMicrophonePath()
    if (attempt !== ticket) return
    testPath = path
    void refreshMicrophones()
    startTestRecording(path.output, attempt)
    testing.value = true
    startMicrophoneMeter(path)
    testTimer = window.setTimeout(finishMicrophoneTest, 10_000)
  } catch (error) {
    if (attempt === ticket) {
      stopMicrophoneTest()
      microphoneError.value = microphoneErrorText(error)
    }
  } finally {
    if (path && path !== testPath && attempt !== ticket) closeMicrophonePath(path)
    if (attempt === ticket) busy.value = false
  }
}

function stopCapture(): void {
  ticket++
  stopMicrophoneTest()
  clearTestRecording()
  closeMicrophonePath(capture)
  stopMicrophoneMeter()
  microphoneOverload.value = false
  capture = undefined
  microphone.value = false
  busy.value = false
  microphoneError.value = ''
}

function drop(link: Link): void {
  diagnostics.closeLink(link)
  const id = key(link.peer)
  delete mutedPeers.value[id]
  delete peerVolumes.value[id]
  clearPeerBoost(link)
  links.delete(id)
  link.cancelGather?.()
  link.pc.ontrack = null
  link.pc.onconnectionstatechange = null
  link.pc.close()
  if (link.player) link.player.srcObject = null
  delete notes.value[id]
}

function fail(link: Link): void {
  if (!current(link)) return
  drop(link)
  setNote(link, 'Нет связи с этим участником. Можно переподключиться к комнате.')
}

function clearPeerBoost(link: Link): void {
  const boost = link.boost
  if (!boost) return
  link.boost = undefined
  boost.consumer.pause()
  boost.consumer.srcObject = null
  boost.source.disconnect()
  boost.gain.disconnect()
  boost.ceiling.disconnect()
  boost.output.stream.getTracks().forEach((track) => track.stop())
}

async function setPeerVolume(peer: AudioPeer, event: Event): Promise<void> {
  const input = event.currentTarget
  if (!(input instanceof HTMLInputElement)) return
  const id = key(peer)
  const link = links.get(id)
  const volume = input.valueAsNumber
  if (!link || !Number.isFinite(volume)) return
  peerVolumes.value[id] = Math.max(0, Math.min(200, volume))
  if (volume <= 100) {
    play(link)
    return
  }
  try {
    const context = (playbackContext ??= new AudioContext())
    if (context.state !== 'running') await context.resume()
    if (current(link)) play(link)
  } catch {
    if (!current(link) || (peerVolumes.value[id] ?? 100) <= 100) return
    peerVolumes.value[id] = 100
    play(link)
    setNote(link, 'Не удалось включить усиление звука.')
  }
}

function play(link: Link): void {
  const { player, remote } = link
  if (!player || !remote) return
  const volume = peerVolumes.value[key(link.peer)] ?? 100
  player.volume = Math.min(volume, 100) / 100
  let stream = remote
  const context = playbackContext
  if (volume > 100 && context?.state === 'running') {
    let boost = link.boost
    if (!boost || boost.input !== remote) {
      clearPeerBoost(link)
      const source = context.createMediaStreamSource(remote)
      const gain = context.createGain()
      const ceiling = context.createWaveShaper()
      const output = context.createMediaStreamDestination()
      ceiling.curve = peakCurve
      gain.gain.value = volume / 200
      source.connect(gain).connect(ceiling).connect(output)
      // Chromium may need a playing media element to feed a remote track to Web Audio.
      const consumer = new Audio()
      consumer.muted = true
      consumer.srcObject = remote
      const activeBoost = { input: remote, source, gain, ceiling, output, consumer }
      boost = activeBoost
      link.boost = activeBoost
      void consumer.play().catch((error: unknown) => {
        if (!current(link) || link.boost !== activeBoost) return
        console.warn('Remote audio consumer failed to start', error)
        peerVolumes.value[key(link.peer)] = 100
        play(link)
        setNote(link, 'Не удалось запустить усиление; громкость возвращена к 100%.')
      })
    }
    boost.gain.gain.setTargetAtTime(volume / 200, context.currentTime, 0.01)
    stream = boost.output.stream
  } else {
    clearPeerBoost(link)
  }
  if (player.srcObject === stream) return
  player.srcObject = stream
  void playOnOutput(
    player,
    () => current(link) && link.player === player && player.srcObject === stream
  ).catch(() => {
    if (current(link)) setNote(link, 'Автозапуск не сработал. Нажмите кнопку звука дважды.')
  })
}

function bindPlayer(peer: AudioPeer, el: Element | ComponentPublicInstance | null): void {
  const link = links.get(key(peer))
  if (!link) return
  link.player = el instanceof HTMLAudioElement ? el : undefined
  play(link)
}

function createLink(peer: AudioPeer): Link {
  const policy = props.iceMode
  lastIceMode.value = policy
  const pc = new RTCPeerConnection({ iceTransportPolicy: policy })
  const iceReady = window.api
    .getIceServers()
    .then((result) => {
      if (pc.signalingState === 'closed') return false
      if (!result.ok) return policy === 'all'
      if (
        policy === 'relay' &&
        !result.value.some((item) => item.urls.some((url) => /^turns?:/.test(url)))
      ) {
        return false
      }
      pc.setConfiguration({ iceServers: result.value, iceTransportPolicy: policy })
      return true
    })
    .catch(() => policy === 'all')
  const link: Link = { peer, pc, iceReady, diagnostic: diagnostics.createLink(peer.displayName) }
  links.set(key(peer), link)

  diagnostics.record('peer.created', link, {
    initiator: peer.initiator,
    ice: pc.iceConnectionState,
    connection: pc.connectionState
  })
  diagnostics.observeIce(link, () => current(link))

  setNote(link, 'Подключение…')
  pc.ontrack = ({ track }) => {
    if (!current(link)) return
    link.remote = new MediaStream([track])
    play(link)
  }
  pc.onconnectionstatechange = () => {
    if (!current(link)) return
    diagnostics.record('peer.connection-state', link, pc.connectionState)
    if (pc.connectionState === 'connected') {
      if (notes.value[key(peer)] === 'Подключение…') setNote(link, 'Аудиосвязь установлена.')
    } else if (pc.connectionState === 'failed') {
      fail(link)
    }
  }

  return link
}

function gather(link: Link): Promise<'complete' | 'timeout'> {
  const { pc } = link
  if (pc.iceGatheringState === 'complete') return Promise.resolve('complete')

  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup()
      resolve('timeout')
    }, 5000)

    function cleanup(): void {
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', check)
      link.cancelGather = undefined
    }

    function cancel(): void {
      cleanup()
      reject(new Error('ICE gathering interrupted'))
    }

    function check(): void {
      if (pc.iceGatheringState !== 'complete') return
      cleanup()
      resolve('complete')
    }

    link.cancelGather = cancel
    pc.addEventListener('icegatheringstatechange', check)
    check()
  })
}

async function sendDescription(link: Link, type: AudioSignal['type']): Promise<void> {
  if (!current(link)) return
  const gathering = await gather(link)
  if (!current(link)) return
  const sdp = link.pc.localDescription?.sdp
  const relayOnly = link.pc.getConfiguration().iceTransportPolicy === 'relay'
  const candidates = sdp?.split(/\r?\n/).filter((line) => line.startsWith('a=candidate:')) ?? []
  const usable = relayOnly
    ? candidates.some((line) => /\s+typ\s+relay(?:\s|$)/i.test(line))
    : candidates.length > 0
  if (gathering === 'timeout') {
    diagnostics.record('ice.gather-timeout', link, { type, relayOnly, usable })
  }
  if (!sdp || !usable) {
    drop(link)
    setNote(link, relayOnly ? 'Не найден кандидат TURN.' : 'Не найден кандидат ICE.')
    return
  }
  const sent = await window.api.sendAudio(link.peer, { type, sdp })
  if (!current(link)) return
  if (sent) diagnostics.record('sdp.sent', link, { type, gathering })
  else fail(link)
}

async function attach(link: Link, transceiver: RTCRtpTransceiver): Promise<void> {
  transceiver.direction = 'sendrecv'
  link.sender = transceiver.sender
  const track = capture?.output.getAudioTracks()[0]
  if (track) await link.sender.replaceTrack(track)
}

async function waitForIce(link: Link): Promise<boolean> {
  const ready = await link.iceReady
  if (!current(link)) return false
  if (ready) return true
  drop(link)
  setNote(link, 'Режим «Только TURN»: сервер не выдал настройки реле.')
  return false
}

async function offer(link: Link): Promise<void> {
  if (!(await waitForIce(link))) return
  const { pc } = link
  await attach(link, pc.addTransceiver('audio', { direction: 'sendrecv' }))
  if (!current(link)) return
  await pc.setLocalDescription(await pc.createOffer())
  await sendDescription(link, 'offer')
}

async function receive(link: Link, signal: AudioSignal): Promise<void> {
  if (!(await waitForIce(link))) return
  const { pc } = link
  if (signal.type === 'answer') {
    if (pc.signalingState === 'have-local-offer') await pc.setRemoteDescription(signal)
    return
  }

  if (link.sender || pc.signalingState !== 'stable') return
  await pc.setRemoteDescription(signal)
  if (!current(link)) return

  const transceiver = pc.getTransceivers().find((item) => item.receiver.track.kind === 'audio')
  if (!transceiver) throw new Error('Audio transceiver missing')
  await attach(link, transceiver)
  if (!current(link)) return
  await pc.setLocalDescription(await pc.createAnswer())
  await sendDescription(link, 'answer')
}

function update(next: AudioPeer[]): void {
  if (!peers.value.length && next.length) {
    diagnostics.reset()
    copyRequest++
    diagnosticsStatus.value = ''
    diagnosticsText.value = ''
    diagnostics.record('media.started', undefined, { peers: next.length })
  } else if (peers.value.length && !next.length) {
    diagnostics.record('media.no-peers')
  }

  routeRequest++
  routeReport.value = ''
  const keys = new Set(next.map(key))
  for (const link of links.values()) {
    if (!keys.has(key(link.peer))) drop(link)
  }
  for (const id of Object.keys(notes.value)) {
    if (!keys.has(id)) delete notes.value[id]
  }

  const previous = new Set(peers.value.map(key))
  peers.value = next
  if (next.length === 0) stopCapture()

  for (const peer of next) {
    if (previous.has(key(peer))) continue
    try {
      const link = createLink(peer)
      if (peer.initiator) void offer(link).catch(() => fail(link))
    } catch {
      notes.value[key(peer)] = 'Не удалось создать аудиосоединение.'
    }
  }
}

const unsubscribe = window.api.onAudio((event) => {
  if ('wsDiagnostic' in event) {
    recordWs(event.wsDiagnostic)
  } else if ('peers' in event) {
    update(event.peers)
  } else if ('signal' in event) {
    const link = links.get(key(event.peer))
    if (link) void receive(link, event.signal).catch(() => fail(link))
  }
})

async function toggleMicrophone(): Promise<void> {
  if (busy.value || testing.value || !peers.value.length) return
  testPlayer.value?.pause()
  microphoneError.value = ''
  busy.value = true
  const attempt = ++ticket
  let path: MicrophonePath | undefined

  try {
    if (capture) {
      closeMicrophonePath(capture)
      stopMicrophoneMeter()
      microphoneOverload.value = false
      capture = undefined
      microphone.value = false
    } else {
      path = await openMicrophonePath()
      if (attempt !== ticket) return
      capture = path
      startMicrophoneMeter(path)
      microphone.value = true
      void refreshMicrophones()
    }

    diagnostics.record('microphone.changed', undefined, { enabled: microphone.value })
    // Музыка должна быть отдельным источником, а не заменой дорожки микрофона.
    const track = capture?.output.getAudioTracks()[0] ?? null

    await Promise.all(
      [...links.values()].map(async (link) => {
        try {
          await link.sender?.replaceTrack(track)
        } catch {
          if (!current(link)) return
          setNote(link, 'Не удалось переключить микрофон для этого участника.')
          diagnostics.record('microphone.replace-track-failed', link)
        }
      })
    )
  } catch (error) {
    if (attempt === ticket) microphoneError.value = microphoneErrorText(error)
  } finally {
    if (path && path !== capture) closeMicrophonePath(path)
    if (attempt === ticket) busy.value = false
  }
}

onMounted(() => {
  diagnosticTimer = window.setInterval(() => {
    for (const link of links.values()) {
      void diagnostics.sample(
        link,
        () => current(link),
        () => microphone.value
      )
    }
  }, 2000)

  navigator.mediaDevices.addEventListener('devicechange', refreshMicrophones)
  void refreshMicrophones()
  syncGraphVisibility()
  document.addEventListener('visibilitychange', syncGraphVisibility)
})

onBeforeUnmount(() => {
  window.clearInterval(diagnosticTimer)
  copyRequest++
  disposed = true
  navigator.mediaDevices.removeEventListener('devicechange', refreshMicrophones)
  unsubscribe()
  update([])
  if (playbackContext) void playbackContext.close().catch(() => {})
  document.removeEventListener('visibilitychange', syncGraphVisibility)
})
</script>

<template>
  <div v-if="peers.length" class="audio-links">
    <section class="audio-section" aria-label="Собеседники">
      <div class="audio-heading">
        <h4>Собеседники</h4>
        <span class="peer-count">{{ peers.length }}</span>
      </div>

      <div v-for="(peer, index) in peers" :key="key(peer)" class="audio-item">
        <div class="audio-heading">
          <p class="peer-name">{{ peerLabel(peer, index) }}</p>
          <p v-if="notes[key(peer)]" class="audio-caption" role="status">
            {{ notes[key(peer)] }}
          </p>
        </div>

        <audio :ref="(el) => bindPlayer(peer, el)" hidden />

        <div class="audio-controls">
          <button
            type="button"
            :aria-label="`Заглушить: ${peerLabel(peer, index)}`"
            :aria-pressed="!!mutedPeers[key(peer)]"
            @click="togglePeerMute(peer)"
          >
            {{ mutedPeers[key(peer)] ? 'Звук выкл.' : 'Звук вкл.' }}
          </button>
          <input
            type="range"
            min="0"
            max="200"
            :value="peerVolumes[key(peer)] ?? 100"
            :aria-label="`Громкость: ${peerLabel(peer, index)}`"
            @input="setPeerVolume(peer, $event)"
          />
        </div>
      </div>
    </section>
  </div>

  <section v-if="peers.length" class="audio-section" aria-label="Ваш микрофон">
    <div class="audio-heading">
      <h4>Ваш микрофон</h4>
      <span class="mic-state" :class="{ 'mic-state-live': microphone }" role="status">
        {{ testing ? 'Идёт проверка' : microphone ? 'Включён в звонке' : 'Выключен в звонке' }}
      </span>
    </div>

    <div class="mic-actions">
      <button
        class="call-button"
        :class="{ 'call-button-live': microphone }"
        type="button"
        :disabled="busy || testing"
        @click="toggleMicrophone"
      >
        {{ microphone ? 'Выключить микрофон' : 'Включить микрофон' }}
      </button>
      <!-- Действия камеры и демонстрации добавляются в панель звонка. -->
    </div>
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

    <p v-if="microphoneError" class="audio-error" role="alert">{{ microphoneError }}</p>
  </section>

  <details
    v-if="diagnosticsAvailable || wsDiagnostics.length"
    class="diagnostics-panel"
    @toggle="diagnosticsOpen = ($event.currentTarget as HTMLDetailsElement).open"
  >
    <summary>Диагностика звонка</summary>
    <details
      class="call-graph"
      @toggle="graphOpen = ($event.currentTarget as HTMLDetailsElement).open"
    >
      <summary>График связи</summary>
      <div v-if="graphActive && graphLink" class="call-graph-body">
        <div class="call-graph-controls">
          <label v-if="graphLinks.length > 1">
            Собеседник
            <select
              :value="graphLink.id"
              @change="graphPeer = ($event.target as HTMLSelectElement).value"
            >
              <option v-for="link in graphLinks" :key="link.id" :value="link.id">
                {{ link.name }}{{ link.closed ? ' · закрыто' : '' }}
              </option>
            </select>
          </label>
          <label>
            Метрика
            <select v-model="graphMode">
              <option value="rtt">RTT</option>
              <option value="bitrate">Битрейт</option>
              <option value="loss">Входящие потери</option>
            </select>
          </label>
        </div>
        <p>
          Приём: {{ graph.incoming?.codec?.mimeType ?? '—' }} ·
          {{ graphValue(graph.incoming?.bitrateKbps, 'кбит/с') }}
        </p>
        <p>
          Передача: {{ graph.outgoing?.codec?.mimeType ?? '—' }} ·
          {{ graphValue(graph.outgoing?.bitrateKbps, 'кбит/с') }}
        </p>
        <p>
          RTT: {{ graphValue(graph.last?.rttMs, 'мс') }} · Джиттер:
          {{ graphValue(graph.incoming?.jitterMs, 'мс') }}
        </p>
        <template v-if="graph.series.some((line) => line.length)">
          <svg viewBox="0 0 328 89" role="img" aria-label="История выбранной метрики">
            <path d="M54,8 V68 H320" fill="none" stroke="#657080" />
            <g fill="currentColor" font-size="9">
              <text x="49" y="11" text-anchor="end">
                {{ graph.peak }}
                {{ graphMode === 'rtt' ? 'мс' : graphMode === 'bitrate' ? 'кбит/с' : '%.' }}
              </text>
              <text x="49" y="71" text-anchor="end">0</text>
              <text x="54" y="82">−{{ graph.seconds }} с</text>
              <text x="320" y="82" text-anchor="end">0 с</text>
            </g>
            <g
              v-for="(line, index) in graph.series"
              :key="index"
              :color="index ? '#ffbf77' : '#9cc5ff'"
            >
              <g v-for="point in line" :key="point.index">
                <path v-if="point.segment" :d="point.segment" fill="none" stroke="currentColor" />
                <circle :cx="point.x" :cy="point.y" r="1.5" fill="currentColor">
                  <title v-if="point.loss">
                    {{ point.loss.percent.toFixed(2) }}% · потеряно {{ point.loss.lost }} из
                    {{ point.loss.expected }} ожидаемых
                  </title>
                </circle>
              </g>
            </g>
          </svg>
          <p v-if="graphMode === 'loss'">Доля входящих RTP-потерь за интервал замера.</p>
          <p v-if="graphMode === 'bitrate'">Голубой — приём, оранжевый — передача.</p>
        </template>
        <p v-else>Пока нет данных для этой метрики.</p>
      </div>
      <p v-else-if="graphActive">Ожидаем замеры соединения.</p>
    </details>
    <button type="button" @click="refreshRouteReport">Сетевой отчёт</button>
    <p v-if="routeReport" class="route-report" role="status">{{ routeReport }}</p>
    <div class="audio-controls">
      <button type="button" @click="copyDiagnostics('summary')">Скопировать сводку</button>
      <button type="button" @click="copyDiagnostics('json')">Скопировать JSON</button>
    </div>
    <p v-if="diagnosticsStatus" role="status">{{ diagnosticsStatus }}</p>
    <textarea
      v-if="diagnosticsText"
      :value="diagnosticsText"
      aria-label="Диагностика звонка"
      rows="8"
      readonly
    />
  </details>
</template>

<style scoped src="./RoomMeshAudio.css"></style>

<style scoped>
.call-graph {
  margin-block: 0.5rem;
}

.call-graph-body {
  margin-block: 0.375rem;
  padding: 0.5rem;
  background: var(--color-background-soft);
  border-radius: 0.5rem;
  font-size: 0.8125rem;
}

.call-graph-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 0.375rem;
}

.call-graph svg {
  display: block;
  width: 100%;
}
</style>
