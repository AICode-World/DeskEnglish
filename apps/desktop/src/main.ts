import { createApp } from 'vue';
import App from './App.vue';
import './style.css';
import './app.css';
import { reportDiagnostic } from './diagnostics';

const app = createApp(App);
app.config.errorHandler = (error, _instance, info) => {
  console.error('[DeskEnglish] Vue 错误:', error);
  void reportDiagnostic(`vue:${info}`, error);
};
window.addEventListener('error', (event) => {
  void reportDiagnostic('window.error', event.error ?? event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  void reportDiagnostic('unhandledrejection', event.reason);
});
app.mount('#app');
