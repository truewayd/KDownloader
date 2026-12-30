/* Shared by the main document and retained auxiliary WebViews. */
(() => {
  'use strict';
  const key = 'truedown-language-v1';
  const supported = new Set(['system', 'zh-CN', 'en']);
  const normalize = value => supported.has(value) ? value : 'system';
  let preference = 'system';
  try { preference = normalize(localStorage.getItem(key)); } catch (_) { }
  const language = () => preference === 'system'
    ? (/^zh\b/i.test(navigator.language || '') ? 'zh-CN' : 'en') : preference;
  const originals = new WeakMap();
  // User-owned names, links, diagnostics and preview payloads remain literal.
  const protectedSelector = 'script,style,pre,code,[contenteditable],.kd-selectable,#task-location-grid dd,.task-name,.task-link,.task-path,.task-detail-value,.detail-value,#preview-content,#preview-text,#logs-content,#app-log-content,.task-file-name,.task-info-value,[data-i18n-ignore]';
  const attributes = ['title', 'aria-label', 'placeholder', 'data-tooltip', 'data-kd-notice-title'];
  const messages = window.TrueDownEnglish || {};
  const chinese = {
    'the active engine does not support aria2.replaceBtTrackers': '当前引擎不支持替换 Tracker。',
    '调整此分组': '编辑分组',
    '新增分组': '添加分组',
    '暂停整个队列': '暂停全部下载',
    '恢复整个队列': '继续全部下载',
    '清理所有已完成记录': '清除已完成记录',
    '最多创建 32 个分组。': '最多可添加 32 个分组。',
    '分组已保存，已有任务会自动重新归类。': '分组已保存，现有任务会按新规则重新分类。',
  };
  // {0:entry|entries} binds both forms to one count, even in multi-count messages.
  const plurals = new Intl.PluralRules('en');
  function interpolate(output, values, render = String) {
    return output.replace(/\{(\d+)(?::([^{}|]+)\|([^{}|]+))?\}/g, (_, index, one, other) => {
      const value = values[index];
      if (one) return value + ' ' + (plurals.select(Number(value)) === 'one' ? one : other);
      return render(value);
    });
  }
  const templates = Object.entries(messages).filter(([key]) => /\{\d+\}/.test(key))
    .sort(([a], [b]) => b.replace(/\{\d+\}/g, '').length - a.replace(/\{\d+\}/g, '').length)
    .map(([key, output]) => {
      const indices = [];
      const pattern = key.split(/(\{\d+\})/).map((part, position, parts) => {
        if (/^\{\d+\}$/.test(part)) {
          const index = part.slice(1, -1);
          indices.push(index);
          // Bound count captures so a classifier cannot swallow the preceding sentence.
          const suffix = parts[position + 1];
          if (output.includes('{' + index + ':') || /^ (个|项|次|块|秒|分钟|小时)/.test(suffix)) {
            return '(\\d+(?:\\.\\d+)?)';
          }
          // A sentence-ending slot may contain version dots, but never another sentence.
          return suffix.startsWith('。') ? '([^。]*?)' : '(.*?)';
        }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      return { pattern: new RegExp(`^${pattern}$`), fragmentPattern: new RegExp(pattern, 'g'), indices, output,
        multipleSentences: /。.+/.test(key) };
    });
  const fragments = Object.entries(messages)
    .filter(([key]) => key.trim().length >= 2 && /[\u4e00-\u9fff]/.test(key) && !/\{\d+\}/.test(key))
    .sort(([a], [b]) => b.length - a.length);
  function english(value, allowFragments = false) {
    if (Object.hasOwn(messages, value)) return messages[value];
    if (value.length > 4096 || !/[\u4e00-\u9fff]/.test(value)) return value;
    // Match composed status sentences separately: a version placeholder must
    // not consume every following sentence up to the final full stop.
    if (allowFragments && value.includes('。')) {
      const sentences = (value.match(/[^。]*。|[^。]+$/g) || []).map(part => part.trim()).filter(Boolean);
      if (sentences.length > 1 && !templates.some(t => t.multipleSentences && t.pattern.test(value))) {
        return sentences.map(part => english(part, true).trim()).join(' ');
      }
    }
    for (const template of templates) {
      const match = template.pattern.exec(value);
      if (!match) continue;
      const values = Object.fromEntries(template.indices.map((index, offset) => [index, match[offset + 1]]));
      return interpolate(template.output, values, value => english(value, true));
    }
    if (allowFragments) {
      let output = value;
      for (const template of templates) {
        output = output.replace(template.fragmentPattern, (...args) => {
          const values = Object.fromEntries(template.indices.map((index, offset) => [index, args[offset + 1]]));
          return interpolate(template.output, values, value => english(value, true));
        });
      }
      for (const [source, translated] of fragments) {
        if (output.includes(source)) output = output.split(source).join(translated);
      }
      return output;
    }
    return value;
  }
  // Repeated status/attribute writes should not rescan the full catalog. Keep
  // the cache bounded: dynamic diagnostics and progress strings are unbounded.
  const translations = new Map();
  const cjkPattern = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
  function translate(value, allowFragments = false) {
    const trimmed = value.trim();
    if (!trimmed) return value;
    const lang = language();
    if (lang !== 'en') {
      if (!Object.hasOwn(chinese, trimmed)) return value;
      return value.replace(trimmed, () => chinese[trimmed]);
    }
    if (Object.hasOwn(messages, trimmed)) return value.replace(trimmed, () => messages[trimmed]);
    if (trimmed.length > 4096 || !cjkPattern.test(trimmed)) return value;
    const cacheKey = `${allowFragments}:${trimmed}`;
    let output = translations.get(cacheKey);
    if (output === undefined) {
      output = english(trimmed, allowFragments);
      if (translations.size >= 1024) translations.delete(translations.keys().next().value);
      translations.set(cacheKey, output);
    }
    return value.replace(trimmed, () => output);
  }
  // Translate the template before inserting literal filenames or diagnostics.
  function format(template, ...values) {
    return interpolate(translate(template), values);
  }
  function update(node, field, read, write) {
    const current = read();
    let fields = originals.get(node);
    const previous = fields?.get(field);
    const source = previous && current === previous.output ? previous.source : current;
    if (!source.trim()) { fields?.delete(field); return; }
    const output = translate(source, true);
    if (source !== output) {
      if (!fields) { fields = new Map(); originals.set(node, fields); }
      fields.set(field, { source, output });
    } else fields?.delete(field);
    if (current !== output) write(output);
  }
  function localize(root = document.body, insideCheckedParent = false) {
    if (!root) return;
    if (root.nodeType === 3) {
      if (root.nodeValue.trim() && root.parentElement?.tagName !== 'TEXTAREA'
        && (insideCheckedParent || !root.parentElement?.closest(protectedSelector))) {
        update(root, 'text', () => root.nodeValue, value => { root.nodeValue = value; });
      }
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.nodeType === 1 && root.hasAttribute('data-i18n-text')) {
      const output = translate(root.getAttribute('data-i18n-text'));
      if (root.textContent !== output) root.textContent = output;
      return;
    }
    if (root.nodeType === 1) {
      if (insideCheckedParent ? root.matches(protectedSelector) : root.closest(protectedSelector)) return;
      // Each native document owns a single route. Browser navigation can use all pages.
      if (root.hasAttribute("data-page")) {
        const page = { main: "tasks", settings: "settings", "task-details": "task", "new-task": "new-task" }[document.documentElement.dataset.nativeWindow];
        if (page && root.dataset.page !== page) return;
      }
      for (const attr of attributes) if (root.hasAttribute(attr)) update(root, attr, () => root.getAttribute(attr), value => root.setAttribute(attr, value));
      // Native selects also carry their accessible name in a generated button.
    }
    for (const child of root.childNodes) localize(child, true);
  }
  function apply() {
    const currentLanguage = language();
    document.documentElement.lang = currentLanguage;
    if (window.__TAURI__?.core?.invoke) {
      const role = new URLSearchParams(location.search).get('window') || 'main';
      if (['main', 'settings'].includes(role)) {
        window.__TAURI__.core.invoke('set_application_language', { language: currentLanguage }).catch(console.error);
      }
    }
    localize(document.body);
    localize(document.querySelector?.("title"));
    const select = document.getElementById('application-language');
    if (select) select.value = preference;
    window.dispatchEvent(new CustomEvent('truedown:language-changed', { detail: currentLanguage }));
  }
  function setLanguage(value) {
    const next = normalize(value);
    // Persist first: failed storage writes must not claim a saved preference.
    localStorage.setItem(key, next);
    preference = next;
    apply();
  }
  window.TrueDownI18n = Object.freeze({ get language() { return language(); }, get preference() { return preference; }, t: translate, format, localize, setLanguage });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'childList') for (const node of record.addedNodes) localize(node);
        else if (record.type === 'attributes' && record.attributeName !== 'data-i18n-text') {
          const node = record.target, attr = record.attributeName;
          if (!node.closest(protectedSelector) && node.hasAttribute(attr)) {
            update(node, attr, () => node.getAttribute(attr), value => node.setAttribute(attr, value));
          }
        }
        else localize(record.target);
      }
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...attributes, 'data-i18n-text'] });
    document.getElementById('application-language')?.addEventListener('change', event => {
      try { setLanguage(event.target.value); }
      catch (error) { event.target.value = preference; window.showToast?.(error.message, 'error'); }
    });
  });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) { preference = normalize(event.newValue); apply(); }
  });
})();
