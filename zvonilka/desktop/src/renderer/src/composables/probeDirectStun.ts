import type { DirectStunUrl } from './useDirectCall'

export type StunProbeResult =
  | { state: 'available'; elapsedMs: number }
  | { state: 'no-srflx'; errorCode?: number }
  | { state: 'timeout'; errorCode?: number }
  | { state: 'error' }
  | { state: 'cancelled' }

const PROBE_TIMEOUT_MS = 4_000

export async function probeDirectStun(
  url: DirectStunUrl,
  signal: AbortSignal
): Promise<StunProbeResult> {
  if (signal.aborted) return { state: 'cancelled' }

  let pc: RTCPeerConnection
  try {
    pc = new RTCPeerConnection({
      iceServers: [{ urls: url }],
      iceTransportPolicy: 'all'
    })
  } catch {
    return { state: 'error' }
  }

  const startedAt = performance.now()
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  let errorCode: number | undefined

  return new Promise<StunProbeResult>((resolve) => {
    function finish(result: StunProbeResult): void {
      if (listeners.signal.aborted) return
      listeners.abort()
      window.clearTimeout(timer)
      pc.close()
      resolve(result)
    }

    const timer = window.setTimeout(() => {
      finish({ state: 'timeout', errorCode })
    }, PROBE_TIMEOUT_MS)

    signal.addEventListener('abort', () => finish({ state: 'cancelled' }), options)

    pc.addEventListener(
      'icecandidate',
      ({ candidate }) => {
        if (candidate?.type !== 'srflx') return
        finish({
          state: 'available',
          elapsedMs: Math.round(performance.now() - startedAt)
        })
      },
      options
    )

    pc.addEventListener(
      'icecandidateerror',
      (event) => {
        errorCode = event.errorCode
      },
      options
    )

    pc.addEventListener(
      'icegatheringstatechange',
      () => {
        if (pc.iceGatheringState === 'complete') {
          finish({ state: 'no-srflx', errorCode })
        }
      },
      options
    )

    // Резервируем медиасекцию без подключения микрофонного трека.
    void (async (): Promise<void> => {
      try {
        pc.addTransceiver('audio', { direction: 'recvonly' })
        const offer = await pc.createOffer()
        if (!listeners.signal.aborted) await pc.setLocalDescription(offer)
      } catch {
        finish({ state: 'error' })
      }
    })()
  })
}
