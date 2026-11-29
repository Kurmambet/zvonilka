import { onBeforeUnmount, ref } from 'vue'

type Phase = 'idle' | 'gathering' | 'waiting' | 'checking' | 'connected' | 'failed'
type Block = {
  version: 1
  type: 'offer' | 'answer'
  callId: string
  sdp: string
}

type Attempt = {
  pc: RTCPeerConnection
  callId: string
  abort: AbortController
  checkTimer?: number
}

const MAX_BLOCK_BYTES = 64 * 1024
const GATHER_TIMEOUT_MS = 10_000
const CHECK_TIMEOUT_MS = 20_000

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

export function useDirectCall() {
  const phase = ref<Phase>('idle')
  const error = ref('')
  const outgoing = ref('')
  const outgoingType = ref<Block['type'] | null>(null)
  const applyingAnswer = ref(false)
  let current: Attempt | undefined

  function stop(): void {
    const attempt = current
    current = undefined
    if (attempt) {
      attempt.abort.abort()
      window.clearTimeout(attempt.checkTimer)
      attempt.pc.close()
    }
    phase.value = 'idle'
    error.value = ''
    outgoing.value = ''
    outgoingType.value = null
    applyingAnswer.value = false
  }

  function fail(message: string): void {
    stop()
    error.value = message
    phase.value = 'failed'
  }

  function createAttempt(callId: string): Attempt {
    const pc = new RTCPeerConnection({ iceServers: [], iceTransportPolicy: 'all' })
    const attempt: Attempt = { pc, callId, abort: new AbortController() }
    current = attempt
    pc.addEventListener('connectionstatechange', () => updateConnection(attempt), {
      signal: attempt.abort.signal
    })
    pc.addEventListener('iceconnectionstatechange', () => updateConnection(attempt), {
      signal: attempt.abort.signal
    })
    return attempt
  }

  function updateConnection(attempt: Attempt): void {
    if (current !== attempt || !['checking', 'connected'].includes(phase.value)) return
    const { pc } = attempt
    if (pc.iceConnectionState === 'failed') {
      fail('Прямой маршрут не найден.')
    } else if (pc.connectionState === 'failed') {
      fail('Не удалось установить WebRTC-соединение.')
    } else if (pc.connectionState === 'connected') {
      window.clearTimeout(attempt.checkTimer)
      phase.value = 'connected'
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

  async function publish(attempt: Attempt, type: Block['type']): Promise<boolean> {
    try {
      await waitForGathering(attempt.pc, attempt.abort.signal)
    } catch {
      if (current === attempt) fail('Сбор ICE-кандидатов не завершился. Начните новую попытку.')
      return false
    }
    if (current !== attempt) return false

    const description = attempt.pc.localDescription
    if (description?.type !== type || !description.sdp) {
      fail('Не удалось подготовить локальный SDP.')
      return false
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

  async function createOffer(): Promise<void> {
    stop()
    phase.value = 'gathering'
    let attempt: Attempt | undefined
    try {
      attempt = createAttempt(crypto.randomUUID())
      const { pc } = attempt
      pc.addTransceiver('audio', { direction: 'sendrecv' })
      const offer = await pc.createOffer()
      if (current !== attempt) return
      await pc.setLocalDescription(offer)
      if ((await publish(attempt, 'offer')) && current === attempt) phase.value = 'waiting'
    } catch {
      if (current === attempt) fail('Не удалось создать приглашение.')
    }
  }

  async function acceptOffer(text: string): Promise<void> {
    if (phase.value !== 'idle' && phase.value !== 'failed') return
    let block: Block
    try {
      block = parseBlock(text, 'offer')
    } catch {
      error.value = 'Неверный блок приглашения.'
      return
    }

    stop()
    phase.value = 'gathering'
    let attempt: Attempt | undefined
    try {
      attempt = createAttempt(block.callId)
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

  onBeforeUnmount(stop)
  return {
    phase,
    error,
    outgoing,
    outgoingType,
    applyingAnswer,
    createOffer,
    acceptOffer,
    applyAnswer,
    answerCopied,
    stop
  }
}
