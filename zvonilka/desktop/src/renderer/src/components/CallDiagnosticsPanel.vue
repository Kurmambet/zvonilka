<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CallDiagnostics } from '../composables/useCallDiagnostics'

const props = defineProps<{
  diagnostics: CallDiagnostics
  formatReport: (kind: 'summary' | 'json') => string
  readRoute: () => Promise<string>
  routeRevision?: number
}>()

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
  void props.diagnostics.revision.value
  return props.diagnostics.graphLinks().slice()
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
const diagnosticsText = ref('')
const diagnosticsStatus = ref('')
const routeReport = ref('')
let copyRequest = 0
let routeRequest = 0

async function copyDiagnostics(kind: 'summary' | 'json'): Promise<void> {
  const attempt = ++copyRequest
  const text = props.formatReport(kind)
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
  let text: string
  try {
    text = await props.readRoute()
  } catch {
    text = 'Не удалось прочитать статистику.'
  }
  if (request === routeRequest) routeReport.value = text
}

watch(
  () => props.routeRevision,
  () => {
    routeRequest++
    routeReport.value = ''
  }
)

onMounted(() => {
  syncGraphVisibility()
  document.addEventListener('visibilitychange', syncGraphVisibility)
})

onBeforeUnmount(() => {
  copyRequest++
  routeRequest++
  document.removeEventListener('visibilitychange', syncGraphVisibility)
})
</script>

<template>
  <details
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
