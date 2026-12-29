const range = document.getElementById('size-range');
const value = document.getElementById('size-value');
const speedRange = document.getElementById('speed-range');
const speedValue = document.getElementById('speed-value');
const languageSelect = document.getElementById('language-select');
const resetButton = document.getElementById('reset');
const closeButton = document.getElementById('close');

const STRINGS = {
  'zh-CN': {
    title: 'Moomin 设置',
    sizeLabel: '显示大小',
    markSmall: '较小',
    markNormal: '正常',
    markLarge: '较大',
    speedLabel: '行走速度',
    speedSlow: '较慢',
    speedNormal: '正常',
    speedFast: '较快',
    languageLabel: '语言',
    hint: '拖动滑块实时预览，设置会自动保存。',
    reset: '恢复默认',
    done: '完成',
  },
  'en-US': {
    title: 'Moomin Settings',
    sizeLabel: 'Display Size',
    markSmall: 'Smaller',
    markNormal: 'Normal',
    markLarge: 'Larger',
    speedLabel: 'Walk Speed',
    speedSlow: 'Slower',
    speedNormal: 'Normal',
    speedFast: 'Faster',
    languageLabel: 'Language',
    hint: 'Drag the slider for a live preview. Settings are saved automatically.',
    reset: 'Reset to Default',
    done: 'Done',
  },
};

function fallbackLanguage() {
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
}

function fitWindow() {
  document.body.style.height = 'auto';
  const height = Math.ceil(document.body.getBoundingClientRect().height);
  document.body.style.height = '';
  if (window.petBridge.fitSettingsWindow) window.petBridge.fitSettingsWindow(height);
}

function applyLanguage(language) {
  const next = language === 'zh-CN' || language === 'en-US' ? language : fallbackLanguage();
  const table = STRINGS[next];
  document.documentElement.lang = next;
  document.title = table.title;
  document.querySelectorAll('[data-i18n]').forEach((element) => {
    const key = element.getAttribute('data-i18n');
    if (table[key]) element.textContent = table[key];
  });
  languageSelect.value = next;
  requestAnimationFrame(fitWindow);
}

function showScale(scale) {
  const safe = Number.isFinite(scale) ? scale : 1;
  range.value = String(safe);
  value.textContent = `${Math.round(safe * 100)}%`;
  range.style.setProperty('--progress', `${((safe - 0.5) / 1.0) * 100}%`);
}

function showSpeed(multiplier) {
  const safe = Number.isFinite(multiplier) ? multiplier : 1;
  speedRange.value = String(safe);
  speedValue.textContent = `${safe.toFixed(2)}×`;
  speedRange.style.setProperty('--progress', `${((safe - 0.25) / 1.5) * 100}%`);
}

window.petBridge.getSettings()
  .then((settings) => {
    applyLanguage(settings && settings.language);
    showScale(settings && settings.sizeScale);
    showSpeed(settings && settings.walkSpeedMultiplier);
  })
  .catch(() => {
    applyLanguage(null);
    showScale(1);
    showSpeed(1);
  });

range.addEventListener('input', () => {
  const scale = Number(range.value);
  showScale(scale);
  window.petBridge.setSizeScale(scale);
});

speedRange.addEventListener('input', () => {
  const multiplier = Number(speedRange.value);
  showSpeed(multiplier);
  window.petBridge.setWalkSpeedMultiplier(multiplier);
});

languageSelect.addEventListener('change', () => {
  const language = languageSelect.value === 'zh-CN' ? 'zh-CN' : 'en-US';
  applyLanguage(language);
  window.petBridge.setLanguage(language);
});

resetButton.addEventListener('click', () => {
  window.petBridge.resetSize();
  window.petBridge.resetWalkSpeed();
  showScale(1);
  showSpeed(1);
});

closeButton.addEventListener('click', () => window.close());
