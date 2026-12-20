<script setup>
import { useAppStore } from '../store.js';

const store = useAppStore();
</script>

<template>
  <div id="toast-root">
    <TransitionGroup name="toast">
      <div v-for="t in store.toasts" :key="t.id" class="toast" :class="{ err: t.type === 'err' }">{{ t.msg }}</div>
    </TransitionGroup>
  </div>
</template>
