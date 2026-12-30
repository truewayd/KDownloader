import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
const web = new URL('../truedown/web/', import.meta.url);
function runtime(saved = null, system = 'en-US') {
 const events = {}, storage = new Map(saved ? [['truedown-language-v1', saved]] : []);
 const context = vm.createContext({ navigator: {language:system}, document:{body:null, documentElement:{}, getElementById:()=>null, addEventListener(){}}, localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}, CustomEvent:class {}, MutationObserver:class {} });
 context.window=context; context.addEventListener=(k,v)=>{events[k]=v};context.dispatchEvent=()=>{};
 for(const file of ['i18n-en.js','i18n.js']) vm.runInContext(readFileSync(new URL(file,web),'utf8'),context);
 return {api:context.TrueDownI18n, context, events, storage};
}
test('language defaults, persistence, invalid preferences and cross-window changes',()=>{
 const {api, events, storage}=runtime();assert.equal(api.language,'en');assert.equal(api.t('下载中'),'Downloading');assert.equal(api.t('已创建 12 个任务'),'Created 12 tasks');assert.equal(api.t('保存失败：opaque error'),'Save failed: opaque error');
 api.setLanguage('zh-CN');assert.equal(api.t('下载中'),'下载中');assert.equal(storage.get('truedown-language-v1'),'zh-CN');
 events.storage({key:'truedown-language-v1',newValue:'en'});assert.equal(api.language,'en');
 assert.equal(runtime('invalid','zh-CN').api.language,'zh-CN');assert.equal(runtime('en','zh-CN').api.language,'en');
});
test('all static HTML UI text has an English message',()=>{
 const {context}=runtime();
 for(const name of readdirSync(web).filter(n=>n.endsWith('.html'))) {
  const source=readFileSync(new URL(name,web),'utf8');
  assert.match(source,/i18n-en.js/);assert.match(source,/i18n.js/);
  for (const [, attribute, value] of source.matchAll(/\b(aria-label|placeholder|title|data-tooltip)="([^"]+)"/g)) {
    if (!/[\u4e00-\u9fff]/.test(value)) continue;
    assert.doesNotMatch(context.TrueDownI18n.t(value, true), /[\u4e00-\u9fff]/, `${name} ${attribute}: ${value}`);
  }
  for(const match of source.matchAll(/>([^<>]*[\u4e00-\u9fff。；，、？！：][^<>]*)</g)) {
   const value=match[1].trim();if(value==='简体中文')continue;
   assert.ok(context.TrueDownEnglish[value],`${name}: ${value}`);
  }
 }
});
test('missing messages and user-supplied values remain literal',()=>{
 const {api}=runtime();for(const text of ['https://example.test/下载中','客户文件.png','<script>alert(1)</script>']) assert.equal(api.t(text),text);
});
test('every English count form agrees across direct formatting and localized UI text', () => {
  const {api, context} = runtime('en');
  for (const [key, message] of Object.entries(context.TrueDownEnglish)) {
    assert.doesNotMatch(message, /\w\(s\)/, key);
    if (!/\{\d+:/.test(message)) continue;
    for (const count of [0, 1, 2, 11, 101, 10000]) {
      const source = key.replace(/\{\d+\}/g, String(count));
      const result = api.format(key, count, count, count, count);
      assert.doesNotMatch(result, /[{}\u4e00-\u9fff]/, key);
      assert.equal(api.t(source, true), result, source);
      for (const [, one, other] of message.matchAll(/\{\d+:([^|]+)\|([^}]+)\}/g)) {
        assert.ok(result.includes(count + ' ' + (count === 1 ? one : other)), result);
      }
    }
  }
});
test('separate quantities, fractional ETA, nested fragments and literal archive names', () => {
  const {api} = runtime('en');
  const archive = '{0} · {1} MiB · {2} 个文件 · {3} 个目录';
  const name = '下载 1 个任务 {2}.zip';
  assert.equal(api.format(archive, name, '1.50', 1, 0), name + ' · 1.50 MiB · 1 file · 0 directories');
  assert.equal(api.format(archive, name, 2, 10, 1), name + ' · 2 MiB · 10 files · 1 directory');
  assert.equal(api.t('已创建 1 个任务'), 'Created 1 task');
  assert.equal(api.t('检测到 0 个链接'), '0 links detected');
  assert.equal(api.t('找到 1 项设置'), 'Found 1 setting');
  assert.equal(api.t('1.5 小时'), '1.5 h');
  assert.equal(api.t('正在录制 · 1 秒', true), 'Recording · 1 second');
  assert.equal(api.t('目录解析完成：加入 1 个文件，过滤 2 个，复用 1 个续传任务', true),
    'Folder resolved: added 1 file, filtered 2, reused 1 resumable task');
  assert.equal(api.t('加密归档 · 已显示 1 个条目', true), 'Encrypted archive · Showing 1 entry');
  assert.equal(api.t('relay 已运行；已配置 1 个任务、改写 0 个 HTTP(S) tracker、转发 3 次请求', true),
    'Relay running · 1 task configured · 0 HTTP(S) trackers rewritten · 3 requests forwarded');
  assert.equal(api.t('删除 MEGA 的更新包并切回内置版本吗？下载记录会保留。', true),
    'Remove the MEGA update and switch to the bundled version? Your download history will be kept.');
  api.setLanguage('zh-CN');
  assert.equal(api.format(archive, name, 2, 1, 0), name + ' · 2 MiB · 1 个文件 · 0 个目录');
  assert.equal(api.format('{0} 项', 1), '1 项');
});
test('composed status sentences do not get swallowed by template placeholders',()=>{
 const {api}=runtime('en');
 assert.equal(api.t('已安装 NEXT v3.1.1。 TrueDown 推荐 v3.1.1。',true),
   'NEXT v3.1.1 installed. TrueDown recommends v3.1.1.');
 assert.equal(api.t('已安装 NEXT v3.0.2。TrueDown 推荐使用 NEXT v3.1.1。已暂停自动安装 v3.1.1，可手动恢复推荐版本。',true),
   'NEXT v3.0.2 installed. TrueDown recommends NEXT v3.1.1. Automatic installation of v3.1.1 is paused. You can install the recommended version manually.');
 assert.equal(api.t('已准备 NEXT v3.1.1。队列空闲后自动切换。',true),
   'Ready: NEXT v3.1.1. Switches automatically when the queue is idle.');
 assert.equal(api.t('当前已是最新版本。上次检查：Dec 30, 2026。',true),
   'Already up to date. Last checked: Dec 30, 2026.');
 const status='当前使用随包提供的稳定内核 v1.37.0。 已安装 NEXT v3.0.8。跟随 TrueDown 推荐版本更新。 本次 TrueDown 推荐 v3.0.8。';
 assert.equal(api.t(status,true),'Using the bundled stable engine v1.37.0. NEXT v3.0.8 installed. Automatic updates use the recommended version. TrueDown recommends v3.0.8.');
 assert.equal(api.t('当前使用 NEXT v3.0.8。 尚未安装 NEXT。',true),'Using NEXT v3.0.8. NEXT is not installed.');
 api.setLanguage('zh-CN');assert.equal(api.t(status,true),status);
});
test('update and task messages use complete phrases, including actions and errors', () => {
 const {api}=runtime('en');
 for (const [source, expected] of [
   ['TrueDown 自动更新已关闭。', 'Automatic updates for TrueDown are off.'],
   ['Aria2 Next 自动更新已启用。', 'Automatic updates for Aria2 Next are on.'],
   ['MEGA 模块已启用。', 'MEGA module enabled.'],
   ['Google Drive 模块已停用。', 'Google Drive module disabled.'],
   ['更新 Google Drive 模块 · 查看详情', 'Updating the Google Drive module · View details'],
   ['已提交 NEXT 更新请求。', 'NEXT update requested.'],
   ['无法启动 MEGA 更新：offline', 'Could not start the MEGA update: offline'],
   ['手动更新 Aria2 Next', 'Update Aria2 Next manually'],
   ['Aria2 Next 更新失败：offline', 'Failed to update Aria2 Next: offline'],
   ['本页设置未保存：offline', 'Could not save settings on this page: offline'],
   ['应用更新', 'App update'],
   ['暂停成功 1 项，失败 2 项；offline', 'Pause: 1 succeeded, 2 failed: offline'],
   ['暂停中断（已处理 1 / 3 项）：offline；请检查任务状态后再操作。', 'Pause interrupted after processing 1 of 3: offline. Check task status before trying again.'],
 ]) assert.equal(api.t(source,true), expected, source);
});
test('NEXT status distinguishes installed, active, pending and blocked versions', () => {
 const {api,context}=runtime('en');
 const source=readFileSync(new URL('settings.js',web),'utf8');
 vm.runInContext(source.slice(source.indexOf('function engineUpdateMessage('),source.indexOf('function renderSystemUpdateState(')),context);
 const engine = { active: 'stable', nextInstalled: true, nextInstalledVersion: '3.1.1', nextRecommendedVersion: '3.1.1', autoUpdateSupported: true };
 const status = overrides => context.engineUpdateMessage({...engine, ...overrides});
 assert.equal(status({}), 'The recommended version of NEXT (v3.1.1) is installed.');
 assert.equal(status({active: 'next',activeVersion: '3.1.1'}), 'The recommended version of NEXT is active.');
 assert.equal(status({restartRequired: true, preference: 'next', autoUpdate: true}), 'Ready: NEXT v3.1.1. Switches automatically when the queue is idle.');
 assert.equal(status({nextInstalled: false}), 'NEXT is not installed. TrueDown recommends NEXT v3.1.1.');
 assert.equal(status({nextInstalled: false, autoUpdateSupported: false}), 'NEXT is currently available only on Windows.');
 assert.equal(status({nextInstalledVersion: '',nextRecommendedVersion: ''}), 'NEXT is installed.');
 const rollback = {active: 'next',activeVersion: '3.0.2',nextInstalledVersion: '3.0.2',nextBlockedVersion: '3.1.1'};
 assert.equal(status(rollback), 'Automatic installation of v3.1.1 is paused. You can install the recommended version manually.');
 api.setLanguage('zh-CN');
 assert.equal(status(rollback), '已暂停自动安装 v3.1.1，可手动恢复推荐版本。');
 assert.equal(status({}), '已安装 TrueDown 推荐的 NEXT v3.1.1。');
});
test('task confirmations show the task ID or record count without protocol tokens', () => {
 const {api,context}=runtime('en');
 const source=readFileSync(new URL('app.js',web),'utf8');
 vm.runInContext(source.slice(source.indexOf('function formatStartOutcome('),source.indexOf('function buildStartBody(')),context);
 assert.equal(context.formatStartOutcome('OK 123',false),'已创建任务 #123');
 assert.equal(api.t(context.formatStartOutcome('OK 123',false),true),'Created task #123');
 assert.equal(context.formatStartOutcome('OK 42 DUPLICATE',true),'已复用原记录并检查更新');
 assert.equal(context.formatStartOutcome('OK 3 FILES 1 FILTERED',false),'目录解析完成：加入 3 个文件，过滤 1 个');
 assert.equal(api.t('已清除 1 条已完成任务记录',true),'Cleared 1 completed task from the list');
 assert.equal(api.t('已清除 5 条已完成任务记录',true),'Cleared 5 completed tasks from the list');
});
test('group labels and menu wording follow language changes',()=>{
 const {api}=runtime('zh-CN');
 assert.equal(api.t('调整此分组'),'编辑分组');
 assert.equal(api.t('恢复整个队列'),'继续全部下载');
 api.setLanguage('en');
 assert.equal(api.t('分组名称'),'Group name');
 assert.equal(api.t('编辑分组'),'Edit group');
 api.setLanguage('zh-CN');
 assert.equal(api.t('调整此分组'),'编辑分组');
});
