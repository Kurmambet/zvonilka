<script setup lang="ts">
const emit = defineEmits<{
  back: []
}>()
</script>

<template>
  <main class="direct-call" aria-labelledby="direct-call-title">
    <h1 id="direct-call-title">Без сервера Zvonilka</h1>
    <p>Звонок один на один без аккаунта и комнаты.</p>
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
