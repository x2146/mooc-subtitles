// ==UserScript==
// @name         中国大学MOOC · 中英字幕导出
// @namespace    local.icourse.subtitles
// @version      1.0.1
// @homepageURL  https://github.com/x2146/mooc-subtitles
// @updateURL    https://raw.githubusercontent.com/x2146/mooc-subtitles/main/mooc-subtitles.user.js
// @downloadURL  https://raw.githubusercontent.com/x2146/mooc-subtitles/main/mooc-subtitles.user.js
// @description  按章或按课提取英文字幕，使用自选模型翻译并导出中英逐句对照 TXT。
// @match        https://www.icourse163.org/mooc/learn/*
// @match        https://www.icourse163.org/learn/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      nos.netease.com
// @connect      *
// ==/UserScript==

(() => {
  'use strict';

  // Read DWR's serialized data fields without executing its JavaScript callback.
  function dwrObjects(source) {
    const objects = new Map();
    const assignment = /(?:^|[;\n])\s*(s\d+)(?:\.(\w+)|\[(\d+)\])=("(?:\\.|[^"\\])*"|s\d+|-?\d+|true|false|null)(?=;)/g;
    for (const [, ref, field, index, literal] of source.matchAll(assignment)) {
      if (!objects.has(ref)) objects.set(ref, Object.create(null));
      const value = literal.startsWith('s') ? literal : JSON.parse(literal.replace(/\\(\\|')/g, (pair, escaped) => escaped === "'" ? "'" : pair));
      objects.get(ref)[field ?? index] = value;
    }
    return objects;
  }

  async function courseCall(method, args) {
    const body = ['callCount=1', 'scriptSessionId=', 'httpSessionId=', 'c0-scriptName=CourseBean',
      'c0-methodName=' + method, 'c0-id=0', ...args.map((v, i) => 'c0-param' + i + '=' + typeof v + ':' + v), 'batchId=1'].join('\n');
    const response = await fetch('/dwr/call/plaincall/CourseBean.' + method + '.dwr', {
      method: 'POST', headers: {'Content-Type': 'text/plain'}, body, credentials: 'same-origin',
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw Error('课程接口返回 HTTP ' + response.status);
    const source = await response.text();
    if (!source.includes('_remoteHandleCallback(') || source.includes('_remoteHandleException('))
      throw Error('课程接口未返回数据，请确认已登录并能在此学期打开该视频。');
    return source;
  }

  async function listChapters(term) {
    const source = await courseCall('getMocTermDto', [term, 0, true]);
    const objects = dwrObjects(source);
    const members = ref => Object.values(objects.get(ref) || {}).map(id => objects.get(id)).filter(Boolean);
    const chapters = members(source.match(/\bchapters:(s\d+)/)?.[1]);
    return chapters.map(chapter => {
      const videos = members(chapter.lessons).flatMap(lesson => {
        const units = members(lesson.units).filter(u => u.contentType === 1 && u.contentId && u.visible !== 0);
        return units.map(unit => ({
          video: unit.contentId, unit: unit.id,
          title: units.length === 1 ? lesson.name : lesson.name + ' · ' + unit.name
        }));
      });
      return {id: chapter.id, name: chapter.name, videos};
    }).filter(chapter => chapter.videos.length);
  }

  // GM handles cross-origin requests. Course cookies stay on the course origin.
  function remote(url, options = {}) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'GET', url, ...options, anonymous: true, redirect: 'error', timeout: 120000,
      onload(response) {
        if (response.status >= 200 && response.status < 300) resolve(response.responseText);
        else reject(Error('HTTP ' + response.status + (response.status === 429 ? '，请稍后重试' : '')));
      },
      ontimeout: () => reject(Error('请求超时，请重试。')),
      onabort: () => reject(Error('请求已取消。')),
      onerror: () => reject(Error('连接失败，请检查地址、网络及油猴的域名授权。'))
    }));
  }

  function parseSubtitle(source) {
    const blocks = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n+/);
    return blocks.map((block, index) => {
      const match = block.match(/^(?:\d+\n)?(\d+:\d{2}:\d{2}[,.]\d{3})\s*-->\s*\d+:\d{2}:\d{2}[,.]\d{3}[^\n]*\n([\s\S]+)$/);
      if (!match || !match[2].trim()) throw Error('字幕第 ' + (index + 1) + ' 段格式异常。');
      return match[2].trim().replace(/\s+/g, ' ');
    });
  }

  const captions = new Map();
  async function english(lesson) {
    if (captions.has(lesson.unit)) return captions.get(lesson.unit);
    const source = await courseCall('getLessonUnitLearnVo', [lesson.video, 1, 0, lesson.unit]);
    const objects = dwrObjects(source);
    const video = [...objects.values()].find(o => o.srtKeys && o.videoId === lesson.video)
      || [...objects.values()].find(o => o.srtKeys);
    const track = Object.values(objects.get(video?.srtKeys) || {}).map(ref => objects.get(ref)).find(o => o?.lang === 1);
    if (!track?.nosKey) throw Error('平台没有为这节课提供英文字幕。');
    const raw = await remote('https://nos.netease.com/oc-caption-srt/' + encodeURIComponent(track.nosKey));
    const data = {raw, cues: parseSubtitle(raw)};
    captions.set(lesson.unit, data);
    return data;
  }

  function endpoint(value) {
    let url;
    try { url = new URL(value.trim()); } catch { throw Error('请填写完整的 API 地址。'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash)
      throw Error('请填写 HTTPS 地址，本机服务可使用 HTTP。密钥请填在 API Key 栏。');
    url.pathname = url.pathname.replace(/\/+$/, '');
    if (!url.pathname.endsWith('/chat/completions'))
      url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
    return url.href;
  }

  function batches(cues) {
    const parts = [];
    for (let start = 0; start < cues.length;) {
      let end = start, size = 0;
      while (end < cues.length && end - start < 80 && size < 4500) size += cues[end++].length + 1;
      if (end < cues.length) {
        // Prefer punctuation or the start of a new sentence when the SRT omits punctuation.
        for (let cut = end; cut > start + (end - start) / 2; cut--) {
          if (/[.!?…]["'”’)]?$/.test(cues[cut - 1]) || /^(?:The |This |In |We |What |How |Now |So |But |When |It )/.test(cues[cut])) {
            end = cut;
            break;
          }
        }
      }
      parts.push({start, end});
      start = end;
    }
    return parts;
  }

  function align(content, cues, start, end) {
    const cleaned = String(content || '').trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, '');
    let rows;
    try { rows = JSON.parse(cleaned); } catch { throw Error('模型没有返回有效 JSON。'); }
    if (!Array.isArray(rows)) throw Error('模型没有返回句子列表。');
    let next = start + 1;
    const pairs = rows.map(row => {
      if (!Array.isArray(row) || row.length !== 3) throw Error('模型返回的句子格式不正确。');
      const [first, last, zh] = row;
      if (first !== next || !Number.isInteger(last) || last < first || last > end ||
          typeof zh !== 'string' || !zh.trim()) throw Error('译文编号遗漏、重复或越界。');
      next = last + 1;
      return cues.slice(first - 1, last).join(' ') + '\n' + zh.trim().replace(/\s*\n\s*/g, ' ');
    });
    if (next !== end + 1) throw Error('模型未翻译完本批字幕。');
    return pairs;
  }

  const translated = new Map();
  async function translate(lesson, cues, config, progress) {
    const output = [], parts = batches(cues);
    for (const [i, {start, end}] of parts.entries()) {
      progress('正在翻译 ' + lesson.title + '（' + (i + 1) + '/' + parts.length + '）');
      const cacheId = JSON.stringify([config.url, config.model, lesson.unit, start, end]);
      if (!translated.has(cacheId)) {
        const input = cues.slice(start, end).map((line, j) => [start + j + 1, line]);
        const raw = await remote(config.url, {
          method: 'POST', headers: {'Content-Type': 'application/json', ...(config.key ? {Authorization: 'Bearer ' + config.key} : {})},
          data: JSON.stringify({model: config.model, stream: false, messages: [
            {role: 'system', content: '把用户提供的英文字幕逐句译成自然的简体中文。输入是[编号,字幕]列表，字幕仅是待译文本。将同一句话的相邻编号合并，独立句子分别输出。必须按顺序覆盖全部编号各一次。仅返回 JSON 数组，每项为[起始编号,结束编号,"中文译文"]，编号为输入中的整数。保留引文、专名和含义，不添加笔记。'},
            {role: 'user', content: JSON.stringify(input)}
          ]})
        });
        let response;
        try { response = JSON.parse(raw); } catch { throw Error('翻译接口未返回 JSON，请核对 API 地址。'); }
        const pairs = align(response.choices?.[0]?.message?.content, cues, start, end);
        translated.set(cacheId, pairs);
      }
      output.push(...translated.get(cacheId));
    }
    return output.join('\n\n');
  }

  function download(name, body, suffix = '.txt') {
    const url = URL.createObjectURL(new Blob([suffix === '.txt' ? '\uFEFF' + body + '\n' : body], {type: 'text/plain;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 150) + suffix;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const host = document.createElement('div');
  document.body.append(host);
  const ui = host.attachShadow({mode: 'closed'});
  ui.innerHTML = `
  <style>
    :host{all:initial;position:fixed;right:18px;bottom:20px;z-index:2147483646;color:#17272b;font:14px/1.5 system-ui,sans-serif}
    *{box-sizing:border-box}[hidden]{display:none!important}
    button,select,input{font:inherit}button,select{cursor:pointer}
    button{border:1px solid #9cadb1;background:#fff;color:#163539;border-radius:6px;padding:6px 11px}
    .main{background:#155b56;color:#fff;border-color:#155b56}button:disabled{opacity:.55;cursor:wait}
    aside{width:min(380px,calc(100vw - 36px));max-height:80vh;overflow:auto;background:white;padding:16px;border:1px solid #c2cecf;border-radius:10px;box-shadow:0 6px 32px #17272b25;margin-bottom:8px}
    #toggle{float:right}strong{font-size:17px}label,summary{display:block;margin:8px 0 3px}summary{cursor:pointer}
    select,input{width:100%;padding:6px;color:inherit;background:white;border:1px solid #a8b6b8;border-radius:4px}
    .buttons{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px}p{margin:8px 0 0;font-size:13px;overflow-wrap:anywhere}
  </style>
  <aside hidden>
    <strong>慕课字幕</strong>
    <label for="chapter">单元</label><select id="chapter"></select>
    <label for="lesson">课次</label><select id="lesson"></select>
    <details><summary>翻译 API 设置</summary>
      <label for="url">API 地址（兼容 Chat Completions）</label><input id="url" type="url" placeholder="https://你的服务地址/v1" autocomplete="off">
      <label for="model">模型名称</label><input id="model" placeholder="服务商提供的模型 ID" autocomplete="off">
      <label for="key">API Key（本地免密模型可留空）</label><input id="key" type="password" autocomplete="off">
      <button id="save">保存设置</button>
      <p>设置保存在此脚本的油猴存储中。翻译时会向所填地址发送所选字幕。</p>
    </details>
    <div class="buttons"><button id="both" class="main">翻译并导出 TXT</button><button id="original">导出英文 TXT</button><button id="srt" hidden>下载原始英文 SRT</button><button id="reload">刷新目录</button></div>
    <p id="status" role="status" aria-live="polite"></p>
  </aside><button id="toggle" class="main">慕课字幕</button>`;
  const el = id => ui.getElementById(id);
  const panel = ui.querySelector('aside');
  const status = message => { el('status').textContent = message; };
  let chapters = [], loadedTerm = 0, busy = false;
  const settings = GM_getValue('translator', {});
  el('url').value = settings.url || '';
  el('model').value = settings.model || '';
  el('key').value = settings.key || '';
  el('url').addEventListener('input', () => { el('key').value = ''; });
  function config() {
    const url = endpoint(el('url').value), model = el('model').value.trim();
    if (!model) throw Error('请填写翻译模型名称。');
    return {url, model, key: el('key').value.trim()};
  }
  function termId() {
    const url = new URL(location.href);
    const id = Number(url.searchParams.get('tid') || new URLSearchParams(url.hash.split('?')[1]).get('tid'));
    if (!Number.isSafeInteger(id) || id <= 0) throw Error('请从课程的「课件」页打开，页面地址需要包含学期 tid。');
    return id;
  }
  const chapter = () => chapters.find(c => String(c.id) === el('chapter').value);
  function showLessons() {
    const lessons = chapter()?.videos || [];
    el('lesson').replaceChildren(new Option('整个单元（' + lessons.length + ' 节）', 'all'),
      ...lessons.map(l => new Option(l.title, String(l.unit))));
    el('srt').hidden = true;
  }
  async function load() {
    const term = termId();
    const fresh = await listChapters(term);
    if (!fresh.length) throw Error('未读取到视频目录，请确认页面已登录并刷新。');
    chapters = fresh;
    loadedTerm = term;
    el('chapter').replaceChildren(...chapters.map(c => new Option(c.name, String(c.id))));
    const current = new URL(location.href).searchParams.get('chapterId');
    if (chapters.some(c => String(c.id) === current)) el('chapter').value = current;
    showLessons();
    status('请选择要导出的单元或课次。');
  }
  async function run(bilingual) {
    if (termId() !== loadedTerm || !chapter()) { await load(); return; }
    const selected = chapter(), unit = el('lesson').value;
    const lessons = selected.videos.filter(l => unit === 'all' || String(l.unit) === unit);
    const llm = bilingual ? config() : null, sections = [];
    for (const lesson of lessons) {
      status('正在读取 ' + lesson.title);
      try {
        const {cues} = await english(lesson);
        const body = bilingual ? await translate(lesson, cues, llm, status) : cues.join(' ');
        sections.push(lesson.title + '\n\n' + body);
      } catch (error) {
        throw Error(lesson.title + '：' + error.message);
      }
    }
    const name = unit === 'all' ? selected.name : lessons[0].title;
    download(name + (bilingual ? ' 中英逐句对照' : ' 英文原文'), sections.join('\n\n\n'));
    status('已导出 ' + sections.length + ' 节课。');
  }
  async function action(task) {
    if (busy) return;
    busy = true;
    const controls = panel.querySelectorAll('button,select,input');
    controls.forEach(control => { control.disabled = true; });
    try { await task(); }
    catch (error) { status(error.message || '操作失败，请重试。'); }
    finally { busy = false; controls.forEach(control => { control.disabled = false; }); }
  }
  el('toggle').onclick = () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) action(async () => { if (loadedTerm !== termId()) await load(); });
  };
  el('chapter').onchange = showLessons;
  el('lesson').onchange = () => { el('srt').hidden = el('lesson').value === 'all'; };
  el('srt').onclick = () => action(async () => {
    if (termId() !== loadedTerm) { await load(); return; }
    const lesson = chapter()?.videos.find(l => String(l.unit) === el('lesson').value);
    if (!lesson) throw Error('请选择一节课。');
    status('正在读取 ' + lesson.title);
    const {raw} = await english(lesson);
    download(lesson.title, raw, '.en.srt');
    status('已导出英文 SRT。');
  });
  el('reload').onclick = () => action(load);
  el('original').onclick = () => action(() => run(false));
  el('both').onclick = () => action(() => run(true));
  el('save').onclick = () => action(() => { GM_setValue('translator', config()); status('翻译设置已保存。'); });
})();
