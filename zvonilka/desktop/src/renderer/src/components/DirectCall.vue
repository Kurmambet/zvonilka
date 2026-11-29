<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useDirectCall } from '../composables/useDirectCall'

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
  stop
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
    default:
      return ''
  }
})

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
    <p>LAN-проверка: STUN и TURN выключены, микрофон пока не используется.</p>

    <template v-if="canStart">
      <button type="button" @click="createOffer">Создать приглашение</button>
      <label for="direct-offer">Или вставьте приглашение</label>
      <textarea id="direct-offer" v-model="incoming" rows="3" spellcheck="false" />
      <button type="button" :disabled="!incoming.trim()" @click="acceptOffer(incoming)">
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

    <p v-if="status" role="status">{{ status }}</p>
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
