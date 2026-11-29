import { ref } from 'vue'
import type { Ref } from 'vue'

type Route = {
  local: string | null
  remote: string | null
  protocol: string | null
  relayProtocol: string | null
}

type LocalState = {
  ice: RTCIceConnectionState
  connection: RTCPeerConnectionState
  dtls: string | null
  route: Route | null
  microphoneOn: boolean
  sendingTrack: ReturnType<typeof trackState>
  receivingTrack: ReturnType<typeof trackState>
  player: { muted: boolean; paused: boolean; volume: number } | null
}

type RtpSample = {
  stream: string
  timestampMs: number | null
  codecId: string | null
  codec: {
    mimeType: string
    clockRate: number | null
    channels: number | null
    fmtp: string | null
  } | null
  bitrateKbps: number | null
  direction: 'in' | 'out'
  packets: number | null
  bytes: number | null
  lost: number | null
  jitterMs: number | null
}

type MediaSample = {
  at: string
  rttMs: number | null
  audio: RtpSample[]
}

type DiagnosticEvent = {
  at: string
  event: string
  peer?: string
  peerName?: string
  detail?: unknown
}

export type LinkDiagnostic = {
  id: string
  name: string
  closed: boolean
  polling: boolean
  statsError: boolean
  candidates: Record<string, number>
  selectedPair?: string
  lastState?: LocalState
  stateKey?: string
  samples: MediaSample[]
}

const CONTEXT_MS = 10_000
const HISTORY_MS = 600_000
const MAX_EPISODES = 64
const MAX_EPISODE_SAMPLES = 320

type EpisodeKind = 'rtt' | 'loss' | 'connection'
type Loss = { lost: number; expected: number; percent: number }
type Episode = {
  peer: string
  name: string
  kind: EpisodeKind
  start: number
  end: number | null
  outcome: 'recovered' | 'closed' | 'last-spike' | null
  baselineMs: number | null
  peakMs: number | null
  peakLoss: Loss | null
  samples: MediaSample[]
  events: DiagnosticEvent[]
  samplesDropped: number
  eventsDropped: number
}

function intervalLoss(previous: MediaSample | undefined, current: MediaSample): Loss | null {
  const a = previous?.audio.filter((row) => row.direction === 'in') ?? []
  const b = current.audio.filter((row) => row.direction === 'in')
  if (a.length !== 1 || b.length !== 1) return null
  const [before] = a
  const [after] = b
  if (
    before.stream !== after.stream ||
    before.packets === null ||
    after.packets === null ||
    before.lost === null ||
    after.lost === null
  )
    return null
  const received = after.packets - before.packets
  const lost = after.lost - before.lost
  const expected = received + lost
  return received >= 0 && lost >= 0 && expected > 0
    ? { lost, expected, percent: (100 * lost) / expected }
    : null
}

type DiagnosticSource = {
  pc: RTCPeerConnection
  sender?: RTCRtpSender
  remote?: MediaStream
  player?: HTMLAudioElement
  diagnostic: LinkDiagnostic
}

type TrackState = {
  state: MediaStreamTrackState
  enabled: boolean
  muted: boolean
}

function numberOrNull(value: unknown, scale = 1): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value * scale : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function trackState(track: MediaStreamTrack | null | undefined): TrackState | null {
  return track ? { state: track.readyState, enabled: track.enabled, muted: track.muted } : null
}

export type SelectedIcePair = { local: string; remote: string }

export async function readSelectedIcePair(pc: RTCPeerConnection): Promise<SelectedIcePair | null> {
  const { route } = readRoute(await pc.getStats())
  if (!route?.local || !route.remote) return null
  return { local: route.local, remote: route.remote }
}

function readRoute(stats: RTCStatsReport): {
  pairId: string | undefined
  route: Route | null
  dtls: string | null
  rttMs: number | null
} {
  const transport = [...stats.values()].find(
    (row) => row.type === 'transport' && typeof row.selectedCandidatePairId === 'string'
  )
  const pairId = stringOrNull(transport?.selectedCandidatePairId)
  const pair = pairId ? stats.get(pairId) : undefined
  const local = pair ? stats.get(pair.localCandidateId) : undefined
  const remote = pair ? stats.get(pair.remoteCandidateId) : undefined

  const route: Route | null = pair
    ? {
        local: stringOrNull(local?.candidateType),
        remote: stringOrNull(remote?.candidateType),
        protocol: stringOrNull(local?.protocol),
        relayProtocol: stringOrNull(local?.relayProtocol)
      }
    : null

  return {
    pairId: pairId ?? undefined,
    route,
    dtls: stringOrNull(transport?.dtlsState),
    rttMs: numberOrNull(pair?.currentRoundTripTime, 1000)
  }
}

function describeRoute(route: Route | null | undefined): string {
  if (!route?.local || !route.remote) return 'не определён'
  const viaTurn = route.local === 'relay' || route.remote === 'relay'

  return [
    viaTurn ? 'через TURN' : 'прямой',
    `${route.local} → ${route.remote}`,
    route.protocol,
    route.relayProtocol ? `до TURN: ${route.relayProtocol}` : null
  ]
    .filter(Boolean)
    .join(' · ')
}

function readAudio(stats: RTCStatsReport, previous: MediaSample | undefined): RtpSample[] {
  const audio: RtpSample[] = []

  for (const row of stats.values()) {
    if ((row.kind ?? row.mediaType) !== 'audio' || typeof row.id !== 'string') continue
    if (row.type !== 'inbound-rtp' && row.type !== 'outbound-rtp') continue

    const incoming = row.type === 'inbound-rtp'
    const direction = incoming ? 'in' : 'out'
    const codecId = stringOrNull(row.codecId)
    const codecRow = codecId ? stats.get(codecId) : undefined
    const mimeType = codecRow?.type === 'codec' ? stringOrNull(codecRow.mimeType) : null
    const codec = mimeType
      ? {
          mimeType,
          clockRate: numberOrNull(codecRow?.clockRate),
          channels: numberOrNull(codecRow?.channels),
          fmtp: stringOrNull(codecRow?.sdpFmtpLine)
        }
      : null
    const timestampMs = numberOrNull(row.timestamp)
    const bytes = numberOrNull(incoming ? row.bytesReceived : row.bytesSent)
    const before = previous?.audio.find(
      (item) => item.stream === row.id && item.direction === direction
    )
    const bitrateKbps =
      before &&
      before.timestampMs !== null &&
      timestampMs !== null &&
      timestampMs > before.timestampMs &&
      before.bytes !== null &&
      bytes !== null &&
      bytes >= before.bytes &&
      before.codecId === codecId
        ? ((bytes - before.bytes) * 8) / (timestampMs - before.timestampMs)
        : null

    audio.push({
      stream: row.id,
      timestampMs,
      codecId,
      codec,
      bitrateKbps,
      direction,
      packets: numberOrNull(incoming ? row.packetsReceived : row.packetsSent),
      bytes,
      lost: incoming ? numberOrNull(row.packetsLost) : null,
      jitterMs: incoming ? numberOrNull(row.jitter, 1000) : null
    })
  }

  return audio
}

function packetDelta(samples: MediaSample[], direction: RtpSample['direction']): string {
  let total = 0
  let intervals = 0

  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1].audio.filter((row) => row.direction === direction)
    const after = samples[index].audio.filter((row) => row.direction === direction)
    if (before.length !== 1 || after.length !== 1 || before[0].stream !== after[0].stream) continue

    const start = before[0].packets
    const end = after[0].packets
    if (start === null || end === null || end < start) continue

    total += end - start
    intervals++
  }

  return intervals ? `+${total} (${intervals}/${samples.length - 1} интервалов)` : 'нет данных'
}

function describeAudio(rows: RtpSample[] | undefined, direction: RtpSample['direction']): string {
  const streams = rows?.filter((row) => row.direction === direction) ?? []
  if (!streams.length) return 'нет данных'

  return streams
    .map(({ codec, bitrateKbps }) => {
      const bitrate = bitrateKbps === null ? '—' : `${Math.round(bitrateKbps * 10) / 10} кбит/с`
      return `${codec?.mimeType ?? 'кодек неизвестен'} · ${bitrate}`
    })
    .join('; ')
}

function milliseconds(value: number | null | undefined): string {
  return value == null ? 'нет данных' : `${Math.round(value * 10) / 10} мс`
}

const eventLabels: Record<string, string> = {
  'media.started': 'появились собеседники',
  'media.no-peers': 'собеседников больше нет',
  'peer.created': 'создано аудиосоединение',
  'peer.closed': 'аудиосоединение закрыто; состояние указано до закрытия',
  'peer.connection-state': 'состояние соединения',
  'ice.connection-state': 'состояние ICE',
  'ice.gathering-state': 'сбор кандидатов',
  'ice.selected-pair-changed': 'изменилась выбранная пара',
  'ice.candidate-error': 'ошибка сбора ICE-кандидата',
  'player.mute-changed': 'изменилось локальное заглушение',
  'microphone.changed': 'изменилось состояние микрофона',
  'microphone.replace-track-failed': 'не удалось подключить дорожку микрофона',
  'stats.read-failed': 'не удалось прочитать статистику'
}

export type CallDiagnostics = {
  available: Ref<boolean>
  revision: Ref<number>
  graphLinks: () => readonly LinkDiagnostic[]
  record: (event: string, link?: DiagnosticSource, detail?: unknown) => void
  createLink: (name?: string) => LinkDiagnostic
  closeLink: (link: DiagnosticSource) => void
  observeIce: (link: DiagnosticSource, isCurrent: () => boolean) => void
  sample: (
    link: DiagnosticSource,
    isCurrent: () => boolean,
    microphoneOn: () => boolean
  ) => Promise<void>
  routeNow: (pc: RTCPeerConnection) => Promise<string>
  reset: () => void
  format: (authorName: string, kind: 'summary' | 'json') => string
}

export function useCallDiagnostics(): CallDiagnostics {
  const available = ref(false)
  const revision = ref(0)
  const events: DiagnosticEvent[] = []
  const links: LinkDiagnostic[] = []
  const episodes: Episode[] = []
  const active = new Map<string, Episode>()
  const recentRtt = new Map<string, number[]>()
  const pendingRtt = new Map<string, MediaSample>()
  let episodesDropped = 0
  let sequence = 0
  let eventsDropped = 0
  let linksDropped = 0
  let startedAt: string | null = null

  function newEpisode(link: LinkDiagnostic, kind: EpisodeKind, start: number): Episode {
    const episode: Episode = {
      peer: link.id,
      name: link.name,
      kind,
      start,
      end: null,
      outcome: null,
      baselineMs: null,
      peakMs: null,
      peakLoss: null,
      samples: [],
      events: [],
      samplesDropped: 0,
      eventsDropped: 0
    }
    episode.samples = link.samples.filter((point) => Date.parse(point.at) >= start - CONTEXT_MS)
    episode.events = events.filter(
      (item) => (!item.peer || item.peer === link.id) && Date.parse(item.at) >= start - CONTEXT_MS
    )
    episodes.push(episode)
    if (episodes.length > MAX_EPISODES) {
      const index = episodes.findIndex((item) => item.end !== null && item !== episode)
      const [removed] = episodes.splice(index < 0 ? 0 : index, 1)
      for (const [key, item] of active) if (item === removed) active.delete(key)
      episodesDropped++
    }
    return episode
  }

  function finish(episode: Episode, now: number, outcome: NonNullable<Episode['outcome']>): void {
    episode.end = now
    episode.outcome = outcome
    active.delete(`${episode.peer}:${episode.kind}`)
  }

  function inspect(
    link: LinkDiagnostic,
    previous: MediaSample | undefined,
    point: MediaSample
  ): void {
    const now = Date.parse(point.at)
    const loss = intervalLoss(previous, point)
    if (loss && loss.expected >= 40 && loss.lost >= 3 && loss.percent >= 3) {
      const last = [...episodes]
        .reverse()
        .find((item) => item.peer === link.id && item.kind === 'loss')
      const episode =
        last && last.end !== null && now - last.end <= CONTEXT_MS
          ? last
          : newEpisode(link, 'loss', previous ? Date.parse(previous.at) : now)
      episode.end = now
      episode.outcome = 'last-spike'
      if (!episode.peakLoss || loss.percent > episode.peakLoss.percent) episode.peakLoss = loss
    }

    const rtt = point.rttMs
    const key = `${link.id}:rtt`
    const episode = active.get(key)
    if (rtt === null) {
      pendingRtt.delete(link.id)
      return
    }
    if (episode && episode.baselineMs !== null) {
      episode.peakMs = Math.max(episode.peakMs ?? rtt, rtt)
      if (rtt <= episode.baselineMs + Math.max(25, episode.baselineMs * 0.25)) {
        finish(episode, now, 'recovered')
      }
      return
    }

    const baseline = recentRtt.get(link.id) ?? []
    const sorted = [...baseline].sort((a, b) => a - b)
    const usual = sorted[Math.floor(sorted.length / 2)]
    if (baseline.length >= 5 && rtt >= usual + Math.max(75, usual * 0.75)) {
      const first = pendingRtt.get(link.id)
      if (first?.rttMs != null && now - Date.parse(first.at) <= 6000) {
        const opened = newEpisode(link, 'rtt', Date.parse(first.at))
        opened.baselineMs = usual
        opened.peakMs = Math.max(first.rttMs, rtt)
        active.set(key, opened)
        pendingRtt.delete(link.id)
      } else {
        pendingRtt.set(link.id, point)
      }
      return
    }
    pendingRtt.delete(link.id)
    baseline.push(rtt)
    if (baseline.length > 15) baseline.shift()
    recentRtt.set(link.id, baseline)
  }

  function record(event: string, link?: DiagnosticSource, detail?: unknown): void {
    const at = new Date().toISOString()
    if (event === 'media.started') startedAt = at

    const entry: DiagnosticEvent = {
      at,
      event,
      peer: link?.diagnostic.id,
      peerName: link?.diagnostic.name,
      detail
    }
    events.push(entry)
    const now = Date.parse(at)
    for (const episode of episodes) {
      if (entry.peer && entry.peer !== episode.peer) continue
      if (episode.end !== null && now > episode.end + CONTEXT_MS) continue
      if (episode.events.length < 128) episode.events.push(entry)
      else episode.eventsDropped++
    }
    if (link && event === 'peer.connection-state') {
      const key = `${link.diagnostic.id}:connection`
      const episode = active.get(key)
      if (!episode && (detail === 'disconnected' || detail === 'failed')) {
        active.set(key, newEpisode(link.diagnostic, 'connection', now))
      } else if (episode && detail === 'connected') {
        finish(episode, now, 'recovered')
      }
    }
    if (link && event === 'peer.closed') {
      for (const episode of active.values()) {
        if (episode.peer === link.diagnostic.id) finish(episode, now, 'closed')
      }
      recentRtt.delete(link.diagnostic.id)
      pendingRtt.delete(link.diagnostic.id)
    }
    if (events.length > 512) {
      events.shift()
      eventsDropped++
    }
    available.value = true
    revision.value++
  }

  function createLink(name?: string): LinkDiagnostic {
    const id = `peer-${++sequence}`
    const diagnostic: LinkDiagnostic = {
      id,
      name: name?.trim() || `Собеседник ${sequence}`,
      closed: false,
      polling: false,
      statsError: false,
      candidates: {},
      samples: []
    }
    links.push(diagnostic)
    return diagnostic
  }

  function closeLink(link: DiagnosticSource): void {
    link.diagnostic.closed = true
    record('peer.closed', link, {
      connection: link.pc.connectionState,
      ice: link.pc.iceConnectionState
    })

    const closed = links.filter((item) => item.closed)
    if (closed.length > 8) {
      links.splice(links.indexOf(closed[0]), 1)
      linksDropped++
    }
  }

  function observeIce(link: DiagnosticSource, isCurrent: () => boolean): void {
    const { pc, diagnostic } = link
    pc.addEventListener('icecandidate', ({ candidate }) => {
      if (!isCurrent() || !candidate?.type) return
      const type = candidate.type
      diagnostic.candidates[type] = (diagnostic.candidates[type] ?? 0) + 1
    })
    pc.addEventListener('icecandidateerror', ({ errorCode, url }) => {
      if (!isCurrent()) return
      record('ice.candidate-error', link, {
        code: errorCode,
        serverKind: /^(stuns?|turns?):/i.exec(url)?.[1]?.toLowerCase() ?? null
      })
    })
    pc.addEventListener('icegatheringstatechange', () => {
      if (!isCurrent()) return
      record('ice.gathering-state', link, {
        state: pc.iceGatheringState,
        candidates: { ...diagnostic.candidates }
      })
    })
    pc.addEventListener('iceconnectionstatechange', () => {
      if (isCurrent()) record('ice.connection-state', link, pc.iceConnectionState)
    })
  }

  async function sample(
    link: DiagnosticSource,
    isCurrent: () => boolean,
    microphoneOn: () => boolean
  ): Promise<void> {
    const { pc, diagnostic } = link
    if (!isCurrent() || diagnostic.polling) return
    diagnostic.polling = true

    try {
      const stats = await pc.getStats()
      if (!isCurrent()) return
      diagnostic.statsError = false

      const { pairId, route, dtls, rttMs } = readRoute(stats)
      if (diagnostic.selectedPair !== pairId) {
        diagnostic.selectedPair = pairId
        record('ice.selected-pair-changed', link, route)
      }

      const state: LocalState = {
        ice: pc.iceConnectionState,
        connection: pc.connectionState,
        dtls,
        route,
        microphoneOn: microphoneOn(),
        sendingTrack: trackState(link.sender?.track),
        receivingTrack: trackState(link.remote?.getAudioTracks()[0]),
        player: link.player
          ? { muted: link.player.muted, paused: link.player.paused, volume: link.player.volume }
          : null
      }

      const stateKey = JSON.stringify(state)
      if (diagnostic.stateKey !== stateKey) {
        diagnostic.stateKey = stateKey
        diagnostic.lastState = state
        record('media.state-changed', link, state)
      }

      const previous = diagnostic.samples.at(-1)
      const point: MediaSample = {
        at: new Date().toISOString(),
        rttMs,
        audio: readAudio(stats, previous)
      }
      diagnostic.samples.push(point)
      const now = Date.parse(point.at)
      while (
        diagnostic.samples.length > 301 ||
        now - Date.parse(diagnostic.samples[0].at) > HISTORY_MS
      )
        diagnostic.samples.shift()
      for (const episode of episodes) {
        if (
          episode.peer !== diagnostic.id ||
          (episode.end !== null && now > episode.end + CONTEXT_MS)
        )
          continue
        episode.samples.push(point)
        if (episode.samples.length > MAX_EPISODE_SAMPLES) {
          episode.samples.splice(6, 1)
          episode.samplesDropped++
        }
      }
      inspect(diagnostic, previous, point)
      revision.value++
    } catch {
      if (isCurrent() && !diagnostic.statsError) {
        diagnostic.statsError = true
        record('stats.read-failed', link)
      }
    } finally {
      diagnostic.polling = false
    }
  }

  async function routeNow(pc: RTCPeerConnection): Promise<string> {
    const { route } = readRoute(await pc.getStats())
    return route?.local && route.remote
      ? describeRoute(route)
      : `маршрут пока не определён (ICE: ${pc.iceConnectionState})`
  }

  function reset(): void {
    episodes.length = 0
    active.clear()
    recentRtt.clear()
    pendingRtt.clear()
    episodesDropped = 0
    events.length = 0
    links.length = 0
    sequence = 0
    eventsDropped = 0
    linksDropped = 0
    startedAt = null
    available.value = false
    revision.value++
  }

  function format(authorName: string, kind: 'summary' | 'json'): string {
    const author = authorName.trim() || 'Имя автора не передано'
    const exportedAt = new Date().toISOString()

    if (kind === 'json') {
      return JSON.stringify({
        format: 'zvonilka-media-diagnostics-v2',
        author,
        startedAt,
        exportedAt,
        userAgent: navigator.userAgent,
        diagnosticEventsDropped: eventsDropped,
        diagnosticLinksDropped: linksDropped,
        episodesDropped,
        episodes: episodes.map((episode) => ({
          ...episode,
          start: new Date(episode.start).toISOString(),
          end: episode.end === null ? null : new Date(episode.end).toISOString()
        })),
        events,
        links: links.map((link) => ({
          id: link.id,
          name: link.name,
          closed: link.closed,
          gatheredCandidates: link.candidates,
          lastState: link.lastState ?? null,
          samples: link.samples
        }))
      })
    }

    const lines = [
      `Отчёт клиента: ${author}`,
      `Начало наблюдения: ${startedAt ?? 'нет данных'}`,
      `Экспорт: ${exportedAt}`
    ]

    for (const link of links) {
      const last = link.samples.at(-1)
      const incoming = last?.audio.find((row) => row.direction === 'in')
      const candidates = Object.entries(link.candidates)
        .map(([type, count]) => `${type}=${count}`)
        .join(', ')

      lines.push(
        '',
        `${link.name} (${link.id}) — ${link.closed ? 'закрыто' : 'ещё не закрыто'}`,
        `  Последний маршрут: ${describeRoute(link.lastState?.route)}`,
        `  Собранные кандидаты: ${candidates || 'нет данных'}`,
        `  Окно RTP: ${link.samples[0]?.at ?? '—'} → ${last?.at ?? '—'}`,
        `  Пакеты: принято ${packetDelta(link.samples, 'in')}; отправлено ${packetDelta(link.samples, 'out')}`,
        `  Приём (RTP): ${describeAudio(last?.audio, 'in')}`,
        `  Передача (RTP): ${describeAudio(last?.audio, 'out')}`,
        `  Последний RTT: ${milliseconds(last?.rttMs)}; jitter: ${milliseconds(incoming?.jitterMs)}`
      )
    }

    lines.push('', 'Заметные эпизоды:')
    if (!episodes.length) lines.push('  Не зафиксированы по текущим правилам.')
    for (const episode of [...episodes].sort((a, b) => a.start - b.start)) {
      const from = new Date(episode.start).toISOString()
      const until = episode.end === null ? '' : ` → ${new Date(episode.end).toISOString()}`
      const outcome =
        episode.outcome === 'recovered'
          ? ' · восстановилось'
          : episode.outcome === 'closed'
            ? ' · закрыто без наблюдаемого восстановления'
            : episode.outcome === null
              ? ' · восстановление пока не зафиксировано'
              : ''
      const loss = episode.peakLoss
      const detail =
        episode.kind === 'rtt'
          ? `RTT: обычно ${milliseconds(episode.baselineMs)} → пик ${milliseconds(episode.peakMs)}`
          : loss
            ? `входящие RTP-потери: ${loss.percent.toFixed(1)}% (${loss.lost} из ${loss.expected})`
            : 'соединение прервалось или завершилось ошибкой'
      lines.push(`  ${from}${until} · ${episode.name} · ${detail}${outcome}`)
    }
    if (episodesDropped) lines.push(`  Вытеснено эпизодов: ${episodesDropped}.`)

    const recent = events.filter((item) => item.event !== 'media.state-changed').slice(-12)
    if (recent.length) {
      lines.push('', 'Последние события:')
      for (const item of recent) {
        const peer = item.peerName ? `${item.peerName} (${item.peer}): ` : ''
        const detail = item.detail === undefined ? '' : ` · ${JSON.stringify(item.detail)}`
        lines.push(`${item.at} — ${peer}${eventLabels[item.event] ?? item.event}${detail}`)
      }
    }

    if (eventsDropped || linksDropped) {
      lines.push('', `Вытеснено: событий ${eventsDropped}, соединений ${linksDropped}.`)
    }

    return lines.join('\n')
  }

  return {
    available,
    revision,
    graphLinks: () => links.map((link) => ({ ...link, samples: link.samples.slice(-60) })),
    record,
    createLink,
    closeLink,
    observeIce,
    sample,
    routeNow,
    reset,
    format
  }
}
