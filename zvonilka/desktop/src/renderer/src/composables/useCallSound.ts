import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, type Ref } from 'vue'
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

type CallSoundOptions = {
  canCapture: () => boolean
  outputPlayers: () => Iterable<HTMLAudioElement | undefined | null>
  replaceTrack: (track: MediaStreamTrack | null) => Promise<void>
}

type CallSound = {
  selectedMicrophone: Ref<string>
  microphones: Ref<MediaDeviceInfo[]>
  outputs: Ref<MediaDeviceInfo[]>
  outputId: Ref<string>
  outputSupported: boolean
  outputNotice: Ref<string>
  busy: Ref<boolean>
  testing: Ref<boolean>
  microphone: Ref<boolean>
  level: Ref<number>
  highPassEnabled: Ref<boolean>
  echoCancellationEnabled: Ref<boolean>
  noiseMode: Ref<NoiseMode>
  rnnoiseNotice: Ref<string>
  highPassHz: Ref<number>
  microphoneGain: Ref<number>
  microphoneOverload: Ref<boolean>
  testRecordingUrl: Ref<string>
  testPlaying: Ref<boolean>
  testVolume: Ref<number>
  selectOutput: (id: string, notice?: string) => void
  setHighPassEnabled: (enabled: boolean) => void
  setHighPassHz: (hz: number) => void
  setMicrophoneGain: (percent: number) => void
  refreshMicrophones: () => Promise<void>
  bindTestPlayer: (element: unknown) => void
  toggleMicrophoneTest: () => Promise<void>
  cancelMicrophoneTest: () => void
  toggleTestPlayback: () => void
  restartTestPlayback: () => void
  setTestVolume: (event: Event) => void
  microphoneError: Ref<string>
  toggleMicrophone: () => Promise<void>
  stopCapture: () => void
  playOnOutput: (player: HTMLAudioElement, stillCurrent: () => boolean) => Promise<void>
  currentTrack: () => MediaStreamTrack | null
}

export function useCallSound(options: CallSoundOptions): CallSound {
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
    const players = [testPlayer.value, ...options.outputPlayers()]
    for (const player of players) {
      if (!player) continue
      void routePlayer(player)
        .then(() => {
          if (outputId.value !== id || disposed || !player.paused || !player.srcObject) return
          if (Array.from(options.outputPlayers()).includes(player)) {
            void player.play().catch(() => {})
          }
        })
        .catch((error: unknown) => {
          if (outputId.value === id) reportOutputError(error)
        })
    }
  }

  async function playOnOutput(
    player: HTMLAudioElement,
    stillCurrent: () => boolean
  ): Promise<void> {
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
      void playOnOutput(player, () => testPlayer.value === player && !microphone.value).catch(
        () => {
          microphoneError.value = 'Не удалось воспроизвести тестовую запись.'
        }
      )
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
    if (busy.value || microphone.value || !options.canCapture()) return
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

  async function toggleMicrophone(): Promise<void> {
    if (busy.value || testing.value || (!capture && !options.canCapture())) return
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
        if (attempt !== ticket || !options.canCapture()) return
        capture = path
        startMicrophoneMeter(path)
        microphone.value = true
        void refreshMicrophones()
      }

      await options.replaceTrack(currentTrack())
    } catch (error) {
      if (attempt === ticket) {
        if (capture === path) {
          capture = undefined
          stopMicrophoneMeter()
          microphone.value = false
        }
        microphoneError.value = microphoneErrorText(error)
      }
    } finally {
      if (path && path !== capture) closeMicrophonePath(path)
      if (attempt === ticket) busy.value = false
    }
  }

  function currentTrack(): MediaStreamTrack | null {
    return capture?.output.getAudioTracks()[0] ?? null
  }

  onMounted(() => {
    navigator.mediaDevices.addEventListener('devicechange', refreshMicrophones)
    void refreshMicrophones()
  })

  onBeforeUnmount(() => {
    disposed = true
    navigator.mediaDevices.removeEventListener('devicechange', refreshMicrophones)
    stopCapture()
  })

  return {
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
    toggleMicrophone,
    stopCapture,
    playOnOutput,
    currentTrack
  }
}
