import { onBeforeUnmount, ref, shallowRef, type Ref } from 'vue'
import {
  readSelectedIcePair,
  useCallDiagnostics,
  type CallDiagnostics,
  type LinkDiagnostic,
  type SelectedIcePair
} from './useCallDiagnostics'

export type DirectIceMode = 'lan' | 'internet'

export const DIRECT_STUN_SERVERS = [
  { label: 'Cloudflare - UDP 3478', url: 'stun:stun.cloudflare.com:3478' },
  { label: 'Twilio - UDP 3478', url: 'stun:global.stun.twilio.com:3478' },
  { label: 'STUN Protocol - UDP 3478', url: 'stun:stun.stunprotocol.org:3478' },
  { label: 'Nextcloud - UDP 443', url: 'stun:stun.nextcloud.com:443' },
  { label: 'Turnix - UDP 3478', url: 'stun:stun.turnix.io:3478' },
  { label: 'Google - UDP 19302', url: 'stun:stun.l.google.com:19302' },
  { label: 'Google 1 - UDP 19302', url: 'stun:stun1.l.google.com:19302' },
  { label: 'Google 2 - UDP 19302', url: 'stun:stun2.l.google.com:19302' }
] as const
export type DirectStunUrl = (typeof DIRECT_STUN_SERVERS)[number]['url']

type Phase = 'idle' | 'gathering' | 'waiting' | 'checking' | 'connected' | 'disconnected' | 'failed'
type Block = {
  version: 1
  type: 'offer' | 'answer'
  callId: string
  sdp: string
}

type Attempt = {
  pc: RTCPeerConnection
  diagnostic: LinkDiagnostic
  remote?: MediaStream
  player?: HTMLAudioElement
  callId: string
  abort: AbortController
  checkTimer?: number
  sender?: RTCRtpSender
  disconnectTimer?: number
  everConnected?: boolean
  mode: DirectIceMode
}

const MAX_BLOCK_BYTES = 64 * 1024
const GATHER_TIMEOUT_MS = 15_000
const CHECK_TIMEOUT_MS = 20_000
const DISCONNECT_GRACE_MS = 5_000

function hasCandidateType(sdp: string, type: 'srflx' | 'relay'): boolean {
  return sdp.split(/\r?\n/).some((line) => {
    if (!line.startsWith('a=candidate:')) return false
    const fields = line.trimEnd().split(/\s+/)
    return fields[6] === 'typ' && fields[7] === type
  })
}

function parseBlock(text: string, expected: Block['type']): Block {
  if (text.length > MAX_BLOCK_BYTES || new TextEncoder().encode(text).length > MAX_BLOCK_BYTES) {
    throw new Error('Блок слишком большой.')
  }

  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Неверный блок.')
  }

  const { version, type, callId, sdp } = value as Record<string, unknown>
  if (
    version !== 1 ||
    type !== expected ||
    typeof callId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId) ||
    typeof sdp !== 'string' ||
    !sdp.startsWith('v=0')
  ) {
    throw new Error('Неверный блок.')
  }

  if (hasCandidateType(sdp, 'relay')) {
    throw new Error('TURN-кандидаты не поддерживаются.')
  }

  return { version, type: expected, callId, sdp }
}

function waitForGathering(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', check)
      signal.removeEventListener('abort', cancel)
    }
    const cancel = (): void => {
      cleanup()
      reject(new Error('ICE gathering cancelled'))
    }
    const check = (): void => {
      if (pc.iceGatheringState !== 'complete') return
      cleanup()
      resolve()
    }
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('ICE gathering timed out'))
    }, GATHER_TIMEOUT_MS)

    pc.addEventListener('icegatheringstatechange', check)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    else check()
  })
}
type DirectCallState = {
  diagnostics: CallDiagnostics
  reportEpoch: Readonly<Ref<number>>
  formatDiagnostics: (kind: 'summary' | 'json') => string
  readRouteReport: () => Promise<string>
  sampleDiagnostics: (player: HTMLAudioElement | null, microphoneOn: () => boolean) => Promise<void>
  phase: Ref<Phase>
  error: Ref<string>
  outgoing: Ref<string>
  outgoingType: Ref<Block['type'] | null>
  applyingAnswer: Ref<boolean>
  applyAnswer: (text: string) => Promise<void>
  answerCopied: () => void
  stop: () => void
  remoteStream: Readonly<Ref<MediaStream | null>>
  hasSrflx: Readonly<Ref<boolean | null>>
  selectedPair: Readonly<Ref<SelectedIcePair | null>>
  createOffer: (mode: DirectIceMode, stunUrl: DirectStunUrl) => Promise<void>
  acceptOffer: (text: string, mode: DirectIceMode, stunUrl: DirectStunUrl) => Promise<void>
  replaceMicrophoneTrack: (track: MediaStreamTrack | null) => Promise<void>
  refreshSelectedPair: () => void
}

export function useDirectCall(): DirectCallState {
  const phase = ref<Phase>('idle')
  const error = ref('')
  const outgoing = ref('')
  const outgoingType = ref<Block['type'] | null>(null)
  const applyingAnswer = ref(false)
  const remoteStream = shallowRef<MediaStream | null>(null)
  const hasSrflx = ref<boolean | null>(null)
  const selectedPair = ref<SelectedIcePair | null>(null)
  let current: Attempt | undefined
  const diagnostics = useCallDiagnostics()
  const reportEpoch = ref(0)
  let report:
    | {
        mode: DirectIceMode
        stun: DirectStunUrl | null
        gathering: 'pending' | 'complete' | 'timeout'
        srflx: boolean | null
        lastPair: SelectedIcePair | null
        outcome: 'active' | 'cancelled' | 'ended' | 'failed'
        failure: string | null
      }
    | undefined

  function beginReport(mode: DirectIceMode, stunUrl: DirectStunUrl): void {
    diagnostics.reset()
    reportEpoch.value++
    report = {
      mode,
      stun: mode === 'internet' ? stunUrl : null,
      gathering: 'pending',
      srflx: null,
      lastPair: null,
      outcome: 'active',
      failure: null
    }
    diagnostics.record('media.started', undefined, { mode })
  }

  function formatDiagnostics(kind: 'summary' | 'json'): string {
    const media = diagnostics.format('Прямой звонок', kind)
    if (!report) return media
    if (kind === 'json') return JSON.stringify({ ...JSON.parse(media), direct: report })
    const pair = report.lastPair
    return [
      `Режим: ${report.mode === 'lan' ? 'LAN' : 'Интернет'}`,
      `STUN: ${report.stun ?? 'выключен'}`,
      `Сбор ICE: ${report.gathering}`,
      `Внешний кандидат: ${report.srflx === null ? 'нет данных' : report.srflx ? 'да' : 'нет'}`,
      `Последняя выбранная пара: ${pair ? `${pair.local} ↔ ${pair.remote}` : 'нет данных'}`,
      `Итог: ${report.failure ?? report.outcome}`,
      '',
      media
    ].join('\n')
  }

  async function readRouteReport(): Promise<string> {
    const attempt = current
    if (attempt) {
      const route = await diagnostics.routeNow(attempt.pc)
      if (current === attempt) return route
    }
    const pair = report?.lastPair
    return pair
      ? `Последняя выбранная ICE-пара: ${pair.local} ↔ ${pair.remote}`
      : 'Активного соединения и сохранённой ICE-пары нет.'
  }

  async function sampleDiagnostics(
    player: HTMLAudioElement | null,
    microphoneOn: () => boolean
  ): Promise<void> {
    const attempt = current
    if (!attempt) return
    attempt.player = player ?? undefined
    await diagnostics.sample(attempt, () => current === attempt, microphoneOn)
  }

  function stop(): void {
    const attempt = current
    current = undefined
    if (attempt) {
      if (report?.outcome === 'active') {
        report.outcome = attempt.everConnected ? 'ended' : 'cancelled'
      }
      diagnostics.closeLink(attempt)
      attempt.abort.abort()
      window.clearTimeout(attempt.checkTimer)
      window.clearTimeout(attempt.disconnectTimer)
      attempt.pc.close()
    }
    hasSrflx.value = null
    selectedPair.value = null
    remoteStream.value = null
    phase.value = 'idle'
    error.value = ''
    outgoing.value = ''
    outgoingType.value = null
    applyingAnswer.value = false
  }

  function fail(message: string): void {
    if (report) {
      report.outcome = 'failed'
      report.failure = message
    }
    diagnostics.record('direct.failed', current, { reason: message })
    stop()
    error.value = message
    phase.value = 'failed'
  }

  function createAttempt(callId: string, mode: DirectIceMode, stunUrl: DirectStunUrl): Attempt {
    const pc = new RTCPeerConnection({
      iceTransportPolicy: 'all',
      iceServers: mode === 'internet' ? [{ urls: stunUrl }] : []
    })

    const attempt: Attempt = {
      pc,
      callId,
      mode,
      abort: new AbortController(),
      diagnostic: diagnostics.createLink('Собеседник')
    }
    current = attempt

    diagnostics.observeIce(attempt, () => current === attempt)
    pc.addEventListener(
      'connectionstatechange',
      () => {
        if (current !== attempt) return
        diagnostics.record('peer.connection-state', attempt, pc.connectionState)
        updateConnection(attempt)
      },
      { signal: attempt.abort.signal }
    )
    pc.addEventListener('iceconnectionstatechange', () => updateConnection(attempt), {
      signal: attempt.abort.signal
    })

    pc.addEventListener(
      'track',
      ({ track }) => {
        if (current !== attempt || track.kind !== 'audio') return
        attempt.remote = new MediaStream([track])
        remoteStream.value = attempt.remote
      },
      { signal: attempt.abort.signal }
    )
    return attempt
  }

  function updateConnection(attempt: Attempt): void {
    if (current !== attempt) return
    const waitingWithAnswer = phase.value === 'waiting' && outgoingType.value === 'answer'
    if (!waitingWithAnswer && !['checking', 'connected', 'disconnected'].includes(phase.value)) {
      return
    }

    const { pc } = attempt
    if (pc.iceConnectionState === 'failed') {
      fail(attempt.everConnected ? 'Связь с собеседником потеряна.' : 'Прямой маршрут не найден.')
    } else if (pc.connectionState === 'failed') {
      fail(
        attempt.everConnected
          ? 'Связь с собеседником потеряна.'
          : 'Не удалось установить WebRTC-соединение.'
      )
    } else if (pc.connectionState === 'connected' && pc.iceConnectionState !== 'disconnected') {
      window.clearTimeout(attempt.checkTimer)
      window.clearTimeout(attempt.disconnectTimer)
      attempt.disconnectTimer = undefined
      attempt.everConnected = true
      if (phase.value !== 'connected') {
        phase.value = 'connected'
        void inspectSelectedPair(attempt)
      }
    } else if (
      attempt.everConnected &&
      (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected')
    ) {
      phase.value = 'disconnected'
      selectedPair.value = null
      if (attempt.disconnectTimer !== undefined) return
      attempt.disconnectTimer = window.setTimeout(() => {
        if (current === attempt && phase.value === 'disconnected') {
          fail('Связь с собеседником потеряна.')
        }
      }, DISCONNECT_GRACE_MS)
    }
  }

  function startChecking(attempt: Attempt): void {
    if (current !== attempt) return
    phase.value = 'checking'
    attempt.checkTimer = window.setTimeout(() => {
      if (current !== attempt || phase.value !== 'checking') return
      const ice = attempt.pc.iceConnectionState
      fail(
        ice === 'connected' || ice === 'completed'
          ? 'ICE-маршрут найден, но WebRTC-соединение не установилось.'
          : 'Прямой маршрут не найден.'
      )
    }, CHECK_TIMEOUT_MS)
    updateConnection(attempt)
  }

  async function inspectSelectedPair(attempt: Attempt): Promise<void> {
    let pair: SelectedIcePair | null
    try {
      pair = await readSelectedIcePair(attempt.pc)
    } catch {
      pair = null
    }

    if (current !== attempt || phase.value !== 'connected') return
    if (pair?.local === 'relay' || pair?.remote === 'relay') {
      fail('Выбрана пара с TURN. Попытка остановлена.')
      return
    }
    selectedPair.value = pair
    if (report && pair) report.lastPair = pair
  }

  function refreshSelectedPair(): void {
    if (current && phase.value === 'connected') void inspectSelectedPair(current)
  }

  async function publish(attempt: Attempt, type: Block['type']): Promise<boolean> {
    try {
      await waitForGathering(attempt.pc, attempt.abort.signal)
    } catch {
      if (current === attempt) {
        if (report) {
          report.gathering = 'timeout'
          if (attempt.mode === 'internet' && attempt.diagnostic.candidates.srflx) {
            report.srflx = true
          }
        }
        fail('Сбор ICE-кандидатов не завершился. Начните новую попытку.')
      }
      return false
    }
    if (current !== attempt) return false

    if (report) report.gathering = 'complete'
    const description = attempt.pc.localDescription
    if (description?.type !== type || !description.sdp) {
      fail('Не удалось подготовить локальный SDP.')
      return false
    }
    if (hasCandidateType(description.sdp, 'relay')) {
      fail('Обнаружен TURN-кандидат. Попытка остановлена.')
      return false
    }
    if (attempt.mode === 'internet') {
      hasSrflx.value = hasCandidateType(description.sdp, 'srflx')
      if (report) report.srflx = hasSrflx.value
    }
    if (!/^a=candidate:/m.test(description.sdp)) {
      fail('Сбор завершился, но локальных ICE-кандидатов нет.')
      return false
    }

    const block: Block = { version: 1, type, callId: attempt.callId, sdp: description.sdp }
    const text = JSON.stringify(block)
    if (new TextEncoder().encode(text).length > MAX_BLOCK_BYTES) {
      fail('Локальный блок превысил допустимый размер.')
      return false
    }
    outgoing.value = text
    outgoingType.value = type
    return true
  }

  async function createOffer(mode: DirectIceMode, stunUrl: DirectStunUrl): Promise<void> {
    stop()
    beginReport(mode, stunUrl)
    phase.value = 'gathering'
    let attempt: Attempt | undefined
    try {
      attempt = createAttempt(crypto.randomUUID(), mode, stunUrl)
      const { pc } = attempt
      attempt.sender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender
      const offer = await pc.createOffer()
      if (current !== attempt) return
      await pc.setLocalDescription(offer)
      if ((await publish(attempt, 'offer')) && current === attempt) phase.value = 'waiting'
    } catch {
      if (current === attempt) fail('Не удалось создать приглашение.')
    }
  }

  async function acceptOffer(
    text: string,
    mode: DirectIceMode,
    stunUrl: DirectStunUrl
  ): Promise<void> {
    if (phase.value !== 'idle' && phase.value !== 'failed') return
    let block: Block
    try {
      block = parseBlock(text, 'offer')
    } catch {
      error.value = 'Неверный блок приглашения.'
      return
    }

    stop()
    beginReport(mode, stunUrl)
    phase.value = 'gathering'
    let attempt: Attempt | undefined
    try {
      attempt = createAttempt(block.callId, mode, stunUrl)
      const { pc } = attempt
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: block.sdp })
      } catch {
        if (current === attempt) fail('Не удалось применить SDP приглашения.')
        return
      }
      if (current !== attempt) return
      const audio = pc.getTransceivers().find((item) => item.receiver.track.kind === 'audio')
      if (!audio) {
        fail('В приглашении нет аудиоканала.')
        return
      }
      audio.direction = 'sendrecv'
      attempt.sender = audio.sender
      const answer = await pc.createAnswer()
      if (current !== attempt) return
      await pc.setLocalDescription(answer)
      if ((await publish(attempt, 'answer')) && current === attempt) phase.value = 'waiting'
    } catch {
      if (current === attempt) fail('Не удалось подготовить ответ.')
    }
  }

  async function applyAnswer(text: string): Promise<void> {
    const attempt = current
    if (
      !attempt ||
      applyingAnswer.value ||
      phase.value !== 'waiting' ||
      outgoingType.value !== 'offer' ||
      attempt.pc.signalingState !== 'have-local-offer'
    ) {
      return
    }

    let block: Block
    try {
      block = parseBlock(text, 'answer')
    } catch {
      error.value = 'Неверный блок ответа.'
      return
    }
    if (block.callId !== attempt.callId) {
      error.value = 'Этот ответ относится к другой попытке звонка.'
      return
    }

    error.value = ''
    applyingAnswer.value = true
    try {
      await attempt.pc.setRemoteDescription({ type: 'answer', sdp: block.sdp })
      if (current === attempt) startChecking(attempt)
    } catch {
      if (current === attempt) {
        if (attempt.pc.signalingState === 'have-local-offer') {
          error.value = 'Не удалось применить SDP ответа. Можно вставить исправленный блок.'
        } else {
          fail('Не удалось применить SDP ответа. Начните новую попытку.')
        }
      }
    } finally {
      if (current === attempt) applyingAnswer.value = false
    }
  }

  function answerCopied(): void {
    if (!current || phase.value !== 'waiting' || outgoingType.value !== 'answer') return
    phase.value = 'checking'
    updateConnection(current)
  }

  async function replaceMicrophoneTrack(track: MediaStreamTrack | null): Promise<void> {
    const sender = current?.sender
    if (!sender || (track && phase.value !== 'connected')) {
      if (track) throw new Error('Audio sender is no longer available')
      return
    }
    await sender.replaceTrack(track)
    if (current?.sender === sender) {
      diagnostics.record('microphone.changed', current, { enabled: Boolean(track) })
    }
  }

  onBeforeUnmount(stop)
  return {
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
  }
}
