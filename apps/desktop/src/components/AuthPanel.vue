<script setup lang="ts">
/**
 * 账号与同步面板。
 *
 * 设置窗口与浮窗共用同一套登录表单：输入项、模式切换都在组件内部完成，
 * 提交时把「填了什么」抛给外层，网络与令牌处理由外层负责。
 * 这样两个入口的登录体验一致，也不需要在页面里各写一遍表单状态。
 */
import { computed, ref } from 'vue';

const props = defineProps<{
  /** 已登录用户 ID；为空表示未登录 */
  userId: string | null;
  /** 脱敏后的账号展示文本 */
  accountLabel: string;
  /** 提示文案（验证码发送结果、登录失败原因等） */
  statusDetail: string;
  /** 验证码通道是否开放 */
  codeLoginEnabled: boolean;
  /** 验证码发送中 */
  codeSending: boolean;
  /** 验证码重发倒计时（秒），大于 0 时按钮禁用 */
  codeCooldown: number;
}>();

export interface LoginPayload {
  target: string;
  credential: { password: string } | { code: string };
  registering: boolean;
}

const emit = defineEmits<{
  (e: 'send-code', target: string, scene: 'login' | 'register'): void;
  (e: 'login', payload: LoginPayload): void;
  (e: 'logout'): void;
  (e: 'sync'): void;
}>();

const registering = ref(false);
const mode = ref<'password' | 'code'>('password');
const target = ref('');
const password = ref('');
const code = ref('');

/** 验证码与密码共用一个输入框，按模式决定读写哪个值 */
const credentialValue = computed({
  get: () => (mode.value === 'code' ? code.value : password.value),
  set: (v: string) => {
    if (mode.value === 'code') code.value = v;
    else password.value = v;
  },
});

const credentialPlaceholder = computed(() => {
  if (mode.value === 'code') return '验证码';
  return registering.value ? '密码（至少 8 位）' : '密码';
});

/** 账号可以是手机号或邮箱，按是否含 @ 区分 */
function scene(): 'login' | 'register' {
  return registering.value ? 'register' : 'login';
}

function onSendCode(): void {
  emit('send-code', target.value.trim(), scene());
}

function onSubmit(): void {
  const trimmed = target.value.trim();
  if (!trimmed) return;
  emit('login', {
    target: trimmed,
    credential: mode.value === 'code' ? { code: code.value } : { password: password.value },
    registering: registering.value,
  });
}
</script>

<template>
  <!-- 已登录 -->
  <template v-if="props.userId">
    <div class="account-chip">
      <div class="avatar">{{ props.accountLabel.slice(0, 1).toUpperCase() }}</div>
      <div class="info">
        <div class="name">{{ props.accountLabel }}</div>
        <div class="desc">已登录 · 多设备同步已开启</div>
      </div>
    </div>
    <button class="primary-btn" @click="emit('sync')">立即同步</button>
    <button class="ghost-btn" @click="emit('logout')">退出登录</button>
  </template>

  <!-- 未登录：极简表单 -->
  <template v-else>
    <div class="auth-switch">
      <span>{{ registering ? '还没有账号？' : '已有账号？' }}</span>
      <button @click="registering = !registering">
        {{ registering ? '去登录' : '去注册' }}
      </button>
    </div>
    <input v-model="target" class="field" placeholder="手机号或邮箱" autocomplete="username" />
    <div class="code-row">
      <input
        v-model="credentialValue"
        class="field"
        :type="mode === 'code' ? 'text' : 'password'"
        :placeholder="credentialPlaceholder"
        :inputmode="mode === 'code' ? 'numeric' : 'text'"
        :maxlength="mode === 'code' ? 6 : undefined"
      />
      <button
        v-if="props.codeLoginEnabled && mode === 'code'"
        class="code-btn"
        :disabled="props.codeSending || props.codeCooldown > 0 || !target.trim()"
        @click="onSendCode"
      >
        {{ props.codeCooldown > 0 ? `${props.codeCooldown}s` : '发送' }}
      </button>
    </div>
    <button class="primary-btn" @click="onSubmit">
      {{ registering ? '注册并登录' : '登录' }}
    </button>
    <!-- 验证码通道未开放时不显示切换入口，避免点了才知道用不了 -->
    <button
      v-if="props.codeLoginEnabled"
      class="mode-link"
      @click="mode = mode === 'code' ? 'password' : 'code'"
    >
      {{ mode === 'code' ? '改用密码登录' : '改用验证码登录' }}
    </button>
    <div class="overlay-note">未登录也能背单词；登录后可用同步与 AI 释义。</div>
  </template>

  <div v-if="props.statusDetail" class="overlay-status">{{ props.statusDetail }}</div>
</template>
