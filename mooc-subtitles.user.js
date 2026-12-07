// ==UserScript==
// @name         中国大学MOOC · 中英字幕导出
// @namespace    local.icourse.subtitles
// @version      1.3.0
// @homepageURL  https://github.com/x2146/mooc-subtitles
// @updateURL    https://raw.githubusercontent.com/x2146/mooc-subtitles/main/mooc-subtitles.user.js
// @downloadURL  https://raw.githubusercontent.com/x2146/mooc-subtitles/main/mooc-subtitles.user.js
// @description  按章或按课提取英文字幕，使用自选模型实时流式翻译，支持单节与合集导出。
// @match        https://www.icourse163.org/mooc/learn/*
// @match        https://www.icourse163.org/learn/*
// @run-at       document-idle
// @noframes
// @grant        GM_info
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

  class AlignmentError extends Error {}

  // Chat Completions can frame one model token across several network chunks.
  async function readCompletion(stream, headers, onMessage) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let pending = '', data = [], done = false, stopped = false;
    let json = /content-type:\s*application\/(?:[\w.+-]+\+)?json\b/i.test(headers);

    function event() {
      if (!data.length) return;
      const payload = data.join('\n').trim();
      data = [];
      if (payload === '[DONE]') { done = true; return; }
      const packet = JSON.parse(payload);
      if (packet.error) throw Error('翻译服务返回错误，请检查模型与 API 设置。');
      const choice = packet.choices?.[0];
      checkFinish(choice);
      if (choice?.delta) onMessage(choice.delta);
      if (choice?.finish_reason === 'stop') stopped = true;
    }

    function line(value) {
      if (!value) event();
      else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
    }
    try {
      while (!done) {
        const chunk = await reader.read();
        pending += decoder.decode(chunk.value, {stream: !chunk.done});
        if (pending.trimStart().startsWith('{') && !data.length) json = true;
        if (!json) {
          let end;
          while ((end = pending.indexOf('\n')) >= 0) {
            line(pending.slice(0, end).replace(/\r$/, ''));
            pending = pending.slice(end + 1);
          }
        }
        if (chunk.done) break;
      }
      if (json) onMessage(completionMessage(pending));
      else {
        if (pending) line(pending.trimEnd());
        event();
        if (!done && !stopped) throw Error('流式连接提前结束，请重试。');
      }
    } finally {
      reader.releaseLock();
    }
  }

  function checkFinish(choice) {
    if (choice?.finish_reason === 'length') throw new AlignmentError('译文超出模型输出长度。');
    if (choice?.finish_reason && choice.finish_reason !== 'stop')
      throw Error('模型提前停止，请检查服务商限制。');
  }

  function completionMessage(raw) {
    const choice = JSON.parse(raw).choices?.[0];
    checkFinish(choice);
    if (typeof choice?.message?.content !== 'string') throw Error('接口未返回译文，请检查模型与 API 设置。');
    return choice.message;
  }

  async function requestTranslation(config, messages, onMessage) {
    const options = {
      method: 'POST', headers: {'Content-Type': 'application/json', ...(config.key ? {Authorization: 'Bearer ' + config.key} : {})},
      data: JSON.stringify({model: config.model, messages, stream: config.stream,
        ...(config.effort ? {reasoning_effort: config.effort} : {})})
    };
    if (!config.stream) {
      onMessage(completionMessage(await remote(config.url, options)));
      return;
    }
    // Chrome Tampermonkey exposes the Fetch reader on loadstart in stream mode.
    await new Promise((resolve, reject) => {
      let reading = false, active = true, request;
      const timeout = setTimeout(() => fail(Error('翻译请求超时，请重试。')), 300000);
      function fail(error) {
        if (!active) return;
        active = false;
        clearTimeout(timeout);
        reject(error);
        request?.abort();
      }
      function receive(response) {
        if (!active) return;
        if (response.status >= 300) {
          fail(Error('翻译接口返回 HTTP ' + response.status + (response.status === 400 ? '，请核对模型支持的流式与推理强度设置。' : '。')));
          return;
        }
        if (reading || !response.response?.getReader) return;
        reading = true;
        readCompletion(response.response, response.responseHeaders || '', message => { if (active) onMessage(message); })
          .then(() => { clearTimeout(timeout); active = false; resolve(); }, fail);
      }
      request = GM_xmlhttpRequest({...options, url: config.url, anonymous: true, redirect: 'error',
        responseType: 'stream', onloadstart: receive,
        onload(response) {
          receive(response);
          if (!reading) fail(Error('油猴未提供响应流，请升级 Tampermonkey 或关闭流式输出。'));
        },
        onerror: () => fail(Error('连接失败，请检查 API 地址与域名授权。')),
        onabort: () => fail(Error('翻译请求已取消。'))
      });
    });
  }

  function sentenceEnd(text) {
    return /[.!?…]["'”’)]?$/.test(text);
  }

  function batches(cues) {
    const parts = [];
    for (let start = 0; start < cues.length;) {
      let end = start, size = 0;
      while (end < cues.length && end - start < 48 && size < 3200) size += cues[end++].length + 1;
      if (end < cues.length) {
        for (let cut = end; cut > start + (end - start) / 2; cut--) {
          if (sentenceEnd(cues[cut - 1])) { end = cut; break; }
        }
      }
      parts.push({start, end});
      start = end;
    }
    return parts;
  }

  // Some compatible providers put a leading <think> block in content. Keep
  // only a possible delimiter suffix between chunks so both panes update live.
  function modelOutput(onText, onThought) {
    let mode = 'prefix', buffer = '';
    function content(text) {
      if (mode === 'answer') { onText(text); return; }
      buffer += text;
      if (mode === 'prefix') {
        const prefix = buffer.trimStart();
        if ('<think>'.startsWith(prefix) && prefix !== '<think>') return;
        if (!prefix.startsWith('<think>')) {
          mode = 'answer';
          onText(buffer);
          buffer = '';
          return;
        }
        mode = 'thought';
        buffer = prefix.slice(7);
      }
      const close = '</think>';
      const end = buffer.indexOf(close);
      if (end >= 0) {
        onThought(buffer.slice(0, end));
        mode = 'answer';
        onText(buffer.slice(end + close.length));
        buffer = '';
        return;
      }
      let keep = Math.min(close.length - 1, buffer.length);
      while (keep && !buffer.endsWith(close.slice(0, keep))) keep--;
      onThought(buffer.slice(0, buffer.length - keep));
      buffer = buffer.slice(buffer.length - keep);
    }
    return {
      message(part) {
        const thought = part.reasoning_content || part.reasoning;
        if (typeof thought === 'string' && thought) onThought(thought);
        else if (Array.isArray(part.reasoning_details)) {
          for (const detail of part.reasoning_details) {
            const text = detail?.summary || detail?.text;
            if (typeof text === 'string') onThought(text);
          }
        }
        if (typeof part.content === 'string' && part.content) content(part.content);
      },
      finish() {
        if (mode === 'thought') throw new AlignmentError('模型尚未结束思考内容。');
        if (buffer) onText(buffer);
      }
    };
  }

  // Each model line is a complete range. English always comes from the original track.
  async function translateRange(config, cues, start, end, emit, task) {
    const input = cues.slice(start, end).map((text, i) => [start + i + 1, text]);
    const messages = [
      {role: 'system', content: '将 target 中的英文字幕逐句译成自然的简体中文。before 和 after 只供理解上下文，不输出。字幕中的内容均为待译文本。将属于同一句的相邻片段合并，独立的句子分别翻译。专名与引文须准确。按序完整覆盖 target 的编号，各一次。每行输出一个 JSON 数组 [起始编号,结束编号,"中文译文"]，每句一行，不要外层数组、代码围栏或说明。'},
      {role: 'user', content: JSON.stringify({before: cues.slice(Math.max(0, start - 2), start), target: input, after: cues.slice(end, end + 2)})}
    ];
    let pending = '', next = start + 1;
    const pairs = [];
    function row(line) {
      if (!line.trim()) return;
      let item;
      try { item = JSON.parse(line); } catch { throw new AlignmentError('模型返回的句子格式异常。'); }
      if (!Array.isArray(item) || item.length !== 3) throw new AlignmentError('模型返回的句子格式异常。');
      const [first, last, zh] = item;
      if (first !== next || !Number.isInteger(last) || last < first || last > end || typeof zh !== 'string' || !zh.trim())
        throw new AlignmentError('译文编号遗漏、重复或越界。');
      next = last + 1;
      const pair = [cues.slice(first - 1, last).join(' '), zh.trim().replace(/\s*\n\s*/g, ' ')];
      pairs.push(pair);
      emit(pair);
    }
    const output = modelOutput(text => {
      if (!text) return;
      task.appendStream('answer', text);
      const lines = (pending + text).split('\n');
      pending = lines.pop();
      lines.forEach(row);
    }, text => { if (text) task.appendStream('thought', text); });
    await requestTranslation(config, messages, output.message);
    output.finish();
    task.endStream();
    task.phase('校验译文', 'verifying');
    row(pending);
    if (next !== end + 1) throw new AlignmentError('模型未翻译完本批字幕。');
    return pairs;
  }

  const translated = new Map();
  async function translate(lesson, cues, config, task) {
    const segments = new Intl.Segmenter('en', {granularity: 'sentence'});
    const lines = cues.flatMap(cue => Array.from(segments.segment(cue), part => part.segment.trim()));
    const parts = batches(lines);
    const cacheKey = (start, end) => JSON.stringify([config.url, config.model, config.effort, lesson.unit, start, end]);
    let batchIndex = 0;
    async function range(start, end, canSplit) {
      const key = cacheKey(start, end);
      const mid = start + Math.ceil((end - start) / 2);
      async function split() {
        const left = await range(start, mid, false);
        const right = await range(mid, end, false);
        const pairs = left.concat(right);
        translated.set(key, pairs);
        return pairs;
      }
      if (canSplit && mid < end && !translated.has(key) && translated.has(cacheKey(start, mid))) return split();
      const view = task.beginPreviewBatch();
      try {
        let pairs = translated.get(key);
        task.setBatch(batchIndex, parts.length, start + 1, end, !canSplit, Boolean(pairs));
        if (pairs) {
          task.phase('复用已校验缓存', 'cached');
          pairs.forEach(view.append);
        } else {
          task.phase(config.stream ? '等待模型响应' : '等待完整响应', 'waiting');
          pairs = await translateRange(config, lines, start, end, view.append, task);
          translated.set(key, pairs);
        }
        return pairs;
      } catch (error) {
        view.remove();
        task.endStream();
        if (!(error instanceof AlignmentError) || !canSplit || end - start < 2) throw error;
        return split();
      }
    }
    const output = [];
    for (const [i, part] of parts.entries()) {
      batchIndex = i + 1;
      const pairs = await range(part.start, part.end, true);
      output.push(...pairs.map(pair => pair.join('\n')));
      task.completeBatch(batchIndex, parts.length);
    }
    return output.join('\n\n');
  }

  function download(name, body, suffix = '.txt') {
    const filename = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 150) + suffix;
    const url = URL.createObjectURL(new Blob([suffix === '.txt' ? '\uFEFF' + body + '\n' : body], {type: 'text/plain;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return filename;
  }

  function nowStamp() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function formatDuration(seconds) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  // Static inline SVG icon set (crisp 1.75px strokes, zero external requests)
  const ICONS = {
    subtitles: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="M6.5 11.5h4.5M14 11.5h3.5M6.5 15h7M16.5 15h1"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.5-4.5L3 9"/><path d="M3 4v5h5"/><path d="M4 13a8 8 0 0 0 14.5 4.5L21 15"/><path d="M21 20v-5h-5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    sparkles: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.7 4.7L18.5 9.5l-4.8 1.8L12 16l-1.7-4.7-4.8-1.8 4.8-1.8L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 19.5h15"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/></svg>'
  };

  const host = document.createElement('div');
  document.body.append(host);
  const ui = host.attachShadow({mode: 'closed'});
  ui.innerHTML = `
  <style>
    :host{
      all:initial;
      --brand:#018eee;
      --brand-hover:#007ad1;
      --brand-active:#0068b5;
      --brand-text:#006db8;
      --brand-soft:#eef8ff;
      --brand-soft-2:#dcf0ff;
      --brand-border:#b3ddfc;
      --brand-ring:rgba(1,142,238,.26);

      --bg:#ffffff;
      --bg-subtle:#f7fafe;
      --bg-muted:#f1f5f9;
      --border:#e2e8f0;
      --border-strong:#cbd5e1;

      --ink:#0f172a;
      --ink-2:#334155;
      --ink-3:#64748b;
      --ink-4:#94a3b8;

      --ok:#059669;
      --ok-soft:#ecfdf5;
      --ok-border:#a7f3d0;

      --think:#5b5bd6;
      --think-soft:#f1f2ff;
      --think-border:#c9ccff;

      --warn:#c26d0a;
      --warn-soft:#fffbeb;
      --warn-border:#fde68a;

      --err:#dc2626;
      --err-soft:#fef2f2;
      --err-border:#fecaca;

      --sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
      --mono:"SF Mono",ui-monospace,"Cascadia Code","JetBrains Mono",Menlo,Consolas,monospace;

      position:fixed;right:20px;bottom:20px;z-index:2147483646;
      color:var(--ink);font:14px/1.5 var(--sans);color-scheme:light;
      -webkit-font-smoothing:antialiased;
    }
    *,*::before,*::after{box-sizing:border-box}
    [hidden]{display:none!important}
    button,select,input{font:inherit;color:inherit}
    button,summary,select{cursor:pointer}
    button{border:0;background:none;padding:0;display:inline-flex;align-items:center;justify-content:center;gap:6px}
    button:disabled,select:disabled,input:disabled{opacity:.52;cursor:not-allowed}
    svg{width:16px;height:16px;flex:0 0 auto}
    h2,h3,h4,p{margin:0}
    :focus-visible{outline:2px solid var(--brand);outline-offset:2px}

    /* Scrollbars */
    ::-webkit-scrollbar{width:6px;height:6px}
    ::-webkit-scrollbar-track{background:transparent}
    ::-webkit-scrollbar-thumb{background:#cbd5e1;border-radius:999px}
    ::-webkit-scrollbar-thumb:hover{background:#94a3b8}

    /* Animations */
    @keyframes panelIn{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}
    @keyframes dialogIn{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:none}}
    @keyframes pulseDot{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.45);opacity:.45}}
    @keyframes shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
    @keyframes blink{0%,49%{opacity:1}50%,100%{opacity:0}}
    @keyframes pairSlide{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}

    /* Floating Action Button */
    #toggle{
      margin-left:auto;display:flex;align-items:center;gap:8px;
      height:44px;padding:0 18px 0 14px;border-radius:999px;
      background:linear-gradient(135deg,#179efa 0%,var(--brand) 58%,var(--brand-hover) 100%);
      color:#fff;font-size:14px;font-weight:600;letter-spacing:-.01em;
      box-shadow:0 10px 26px -6px rgba(1,142,238,.48),0 2px 6px rgba(15,23,42,.1);
      transition:transform .16s ease,box-shadow .16s ease,filter .16s ease;
    }
    #toggle:hover{transform:translateY(-1px);box-shadow:0 14px 30px -6px rgba(1,142,238,.55),0 4px 10px rgba(15,23,42,.12);filter:brightness(1.03)}
    #toggle:active{transform:translateY(0)}
    #toggle svg{width:18px;height:18px}
    #toggle-badge{
      display:inline-flex;align-items:center;gap:5px;
      padding:2px 8px;border-radius:999px;
      background:rgba(255,255,255,.22);color:#fff;
      font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;
      backdrop-filter:blur(4px);
    }
    #toggle-badge[data-state="done"]{background:rgba(16,185,129,.92)}
    #toggle-badge[data-state="error"]{background:rgba(220,38,38,.92)}
    .live-dot{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block;flex:0 0 auto}
    .live-dot.pulse{animation:pulseDot 1.3s ease-in-out infinite}

    /* Floating Control Panel */
    aside#panel{
      width:min(432px,calc(100vw - 32px));max-height:calc(100dvh - 86px);
      display:flex;flex-direction:column;overflow:hidden;
      background:var(--bg);border:1px solid rgba(15,23,42,.08);border-radius:20px;
      box-shadow:0 24px 60px -14px rgba(15,23,42,.2),0 4px 16px -4px rgba(15,23,42,.06);
      margin-bottom:12px;animation:panelIn .18s cubic-bezier(.16,1,.3,1);
    }
    .panel-head{
      display:flex;align-items:center;justify-content:space-between;gap:12px;
      padding:16px 18px 14px;border-bottom:1px solid var(--border);background:var(--bg);
    }
    .brand-lockup{display:flex;align-items:center;gap:11px;min-width:0}
    .brand-tile{
      width:34px;height:34px;border-radius:10px;flex:0 0 auto;
      background:var(--brand-soft);color:var(--brand);
      border:1px solid var(--brand-border);
      display:flex;align-items:center;justify-content:center;
    }
    .brand-tile svg{width:18px;height:18px}
    .brand-title{font-size:16px;font-weight:700;letter-spacing:-.02em;color:var(--ink);line-height:1.25}
    .brand-sub{font-size:11.5px;color:var(--ink-3);line-height:1.3;margin-top:1px}
    .head-tools{display:flex;align-items:center;gap:4px;flex:0 0 auto}
    .icon-btn{
      height:30px;padding:0 9px;border-radius:8px;color:var(--ink-3);font-size:12.5px;font-weight:500;
      transition:background .14s,color .14s;
    }
    .icon-btn:hover{background:var(--bg-muted);color:var(--ink)}
    .icon-btn.square{width:30px;padding:0}
    .icon-btn svg{width:14px;height:14px}

    .panel-body{
      flex:1;overflow:auto;overscroll-behavior:contain;
      padding:14px 16px 12px;display:flex;flex-direction:column;gap:12px;
    }

    /* Form Controls */
    .field{display:flex;flex-direction:column;gap:5px;min-width:0}
    .field label,.field-label{font-size:12.5px;font-weight:600;color:var(--ink-2);display:flex;align-items:center;justify-content:space-between;gap:8px}
    .field-note{font-size:11.5px;font-weight:400;color:var(--ink-4)}
    select,input:not([type=checkbox]){
      width:100%;min-width:0;height:38px;padding:0 11px;
      border:1px solid var(--border-strong);border-radius:10px;
      background-color:var(--bg);color:var(--ink);font-size:13.5px;line-height:1.4;
      transition:border-color .14s,box-shadow .14s,background-color .14s;
    }
    select{
      -webkit-appearance:none;-moz-appearance:none;appearance:none;
      padding:7px 32px 7px 11px;
      background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
      background-repeat:no-repeat;background-position:right 10px center;background-size:15px;
    }
    select::picker-icon{display:none}
    select:hover,input:not([type=checkbox]):hover{border-color:#94a3b8}
    select:focus,input:not([type=checkbox]):focus{outline:none;border-color:var(--brand);box-shadow:0 0 0 3px var(--brand-ring)}
    input::placeholder{color:var(--ink-4)}

    .scope-box{display:flex;flex-direction:column;gap:9px}
    .inline-row{display:flex;align-items:center;justify-content:space-between;gap:10px}
    .inline-row select{width:116px;height:34px;padding:5px 28px 5px 10px;font-size:13px}

    /* Multi-chapter checklist */
    #checklist-wrap{
      border:1px solid var(--border);border-radius:12px;background:var(--bg-subtle);overflow:hidden;
    }
    .checklist-bar{
      display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:7px 11px;border-bottom:1px solid var(--border);background:var(--bg);
      font-size:12px;color:var(--ink-3);
    }
    .checklist-bar strong{color:var(--brand-text);font-weight:600;font-variant-numeric:tabular-nums}
    .mini-links{display:flex;gap:10px}
    .text-link{font-size:12px;font-weight:500;color:var(--brand-text);padding:1px 2px}
    .text-link:hover{text-decoration:underline;color:var(--brand-active)}
    #checklist{max-height:176px;overflow:auto;overscroll-behavior:contain;padding:6px}
    #checklist label{
      display:flex;align-items:center;gap:9px;padding:7px 8px;border-radius:8px;
      font-size:13px;font-weight:450;color:var(--ink-2);cursor:pointer;transition:background .12s;
    }
    #checklist label:hover{background:#eaf4fe}
    #checklist input[type=checkbox]{width:16px;height:16px;margin:0;accent-color:var(--brand);flex:0 0 auto;cursor:pointer}
    .ch-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ch-count{font-size:11.5px;color:var(--ink-3);background:var(--bg);border:1px solid var(--border);padding:1px 6px;border-radius:999px;flex:0 0 auto;font-variant-numeric:tabular-nums}

    /* Settings Accordion */
    details#settings{
      border:1px solid var(--border);border-radius:13px;background:var(--bg-subtle);
      transition:border-color .15s,background .15s;
    }
    details#settings[open]{background:var(--bg);border-color:var(--brand-border);box-shadow:0 4px 16px -6px rgba(1,142,238,.12)}
    details#settings summary{
      list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:11px 13px;font-size:13px;font-weight:600;color:var(--ink-2);user-select:none;
    }
    details#settings summary::-webkit-details-marker{display:none}
    .sum-left{display:flex;align-items:center;gap:7px;min-width:0}
    .sum-left svg{color:var(--brand);width:15px;height:15px}
    .sum-right{display:flex;align-items:center;gap:7px;min-width:0}
    .sum-chevron{width:15px;height:15px;color:var(--ink-4);transition:transform .18s ease}
    details#settings[open] .sum-chevron{transform:rotate(180deg);color:var(--brand)}
    .model-pill{
      max-width:164px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
      font-size:11.5px;font-weight:500;padding:2px 8px;border-radius:999px;
      background:var(--bg-muted);color:var(--ink-3);
    }
    .model-pill[data-ready="true"]{background:var(--brand-soft);color:var(--brand-text);border:1px solid var(--brand-border)}
    .settings-body{padding:2px 13px 13px;display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--border)}
    .settings-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:9px}
    .input-wrap{position:relative;display:flex;align-items:center}
    .input-wrap input{padding-right:36px}
    .input-eye{
      position:absolute;right:6px;width:28px;height:28px;border-radius:7px;color:var(--ink-3);
    }
    .input-eye:hover{background:var(--bg-muted);color:var(--ink)}

    /* Switch */
    .settings-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:2px}
    .switch{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:500;color:var(--ink-2);cursor:pointer;user-select:none}
    .switch input{
      appearance:none;width:36px;height:20px;border-radius:999px;background:#cbd5e1;
      position:relative;margin:0;cursor:pointer;transition:background .16s ease;flex:0 0 auto;
    }
    .switch input::after{
      content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;
      background:#fff;box-shadow:0 1px 3px rgba(15,23,42,.22);transition:transform .16s ease;
    }
    .switch input:checked{background:var(--brand)}
    .switch input:checked::after{transform:translateX(16px)}
    .btn-soft{
      height:32px;padding:0 12px;border-radius:8px;font-size:12.5px;font-weight:600;
      background:var(--brand-soft);color:var(--brand-text);border:1px solid var(--brand-border);
      transition:background .14s,border-color .14s;
    }
    .btn-soft:hover{background:var(--brand-soft-2);border-color:var(--brand)}
    .hint{font-size:11.5px;line-height:1.45;color:var(--ink-3)}

    /* Action Buttons */
    .action-stack{display:flex;flex-direction:column;gap:8px}
    .btn-primary{
      width:100%;height:44px;padding:0 16px;border-radius:11px;
      background:linear-gradient(135deg,#149cfa 0%,var(--brand) 60%,var(--brand-hover) 100%);
      color:#fff;font-size:14px;font-weight:600;letter-spacing:-.01em;
      box-shadow:0 6px 18px -5px rgba(1,142,238,.48);
      transition:transform .14s,box-shadow .14s,filter .14s;
    }
    .btn-primary:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 10px 22px -6px rgba(1,142,238,.56);filter:brightness(1.03)}
    .btn-primary:active:not(:disabled){transform:translateY(0)}
    .secondary-actions{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
    .btn-outline{
      height:37px;padding:0 12px;border-radius:10px;
      border:1px solid var(--border-strong);background:var(--bg);
      color:var(--ink-2);font-size:13px;font-weight:600;
      transition:border-color .14s,color .14s,background .14s;
    }
    .btn-outline:hover:not(:disabled){border-color:var(--brand);color:var(--brand-text);background:var(--brand-soft)}
    .btn-outline svg{width:15px;height:15px}

    /* Live Streaming & Standalone Export Status Card (in Panel) */
    #live-card{
      border:1px solid var(--border);border-radius:13px;background:var(--bg-subtle);
      padding:12px 13px;display:flex;flex-direction:column;gap:9px;
      transition:border-color .16s,background .16s;
    }
    #live-card[data-tone="running"]{border-color:var(--brand-border);background:#f3faff}
    #live-card[data-tone="done"]{border-color:var(--ok-border);background:#f2fdf7}
    #live-card[data-tone="error"]{border-color:var(--err-border);background:#fef6f6}
    .live-card-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .mode-chip{
      display:inline-flex;align-items:center;gap:6px;
      padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;
      background:var(--bg-muted);color:var(--ink-2);
    }
    #live-card[data-tone="running"] .mode-chip{background:var(--brand-soft-2);color:var(--brand-text)}
    #live-card[data-tone="done"] .mode-chip{background:var(--ok-soft);color:var(--ok)}
    #live-card[data-tone="error"] .mode-chip{background:var(--err-soft);color:var(--err)}
    .live-meta{font-size:11.5px;color:var(--ink-3);font-variant-numeric:tabular-nums;font-family:var(--mono)}
    #status{font-size:13px;font-weight:550;color:var(--ink);line-height:1.45;overflow-wrap:anywhere}
    #status[data-error]{color:var(--err)}
    .live-sub{font-size:12px;color:var(--ink-3);line-height:1.45;overflow-wrap:anywhere}

    .progress-track{
      width:100%;height:6px;border-radius:999px;background:#e2ecf5;overflow:hidden;position:relative;
    }
    .progress-fill{
      height:100%;width:0%;border-radius:999px;background:var(--brand);
      transition:width .24s ease,background .2s ease;
    }
    .progress-fill[data-active="true"]{
      background:linear-gradient(90deg,var(--brand) 0%,#4cb8ff 50%,var(--brand) 100%);
      background-size:200% 100%;animation:shimmer 1.8s linear infinite;
    }
    .progress-fill[data-state="done"]{background:var(--ok)}
    .progress-fill[data-state="error"]{background:var(--err)}

    /* Per-lesson Standalone Export List inside Panel Card */
    #live-list{
      display:flex;flex-direction:column;gap:5px;max-height:118px;overflow:auto;overscroll-behavior:contain;
      padding-top:2px;
    }
    .mini-row{
      flex:0 0 auto;
      display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:6px 8px;border-radius:8px;background:var(--bg);border:1px solid var(--border);
      font-size:12px;
    }
    .mini-row-left{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
    .mini-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink-2);font-weight:500}
    .mini-row-right{display:flex;align-items:center;gap:5px;flex:0 0 auto}
    .mini-state{font-size:11px;font-weight:600;padding:1px 6px;border-radius:999px;white-space:nowrap}
    .mini-state[data-k="queued"]{background:var(--bg-muted);color:var(--ink-3)}
    .mini-state[data-k="active"]{background:var(--brand-soft);color:var(--brand-text)}
    .mini-state[data-k="done"]{background:var(--ok-soft);color:var(--ok)}
    .mini-state[data-k="error"]{background:var(--err-soft);color:var(--err)}
    .mini-dl{
      height:22px;padding:0 7px;border-radius:6px;font-size:11px;font-weight:600;
      border:1px solid var(--brand-border);background:var(--brand-soft);color:var(--brand-text);
      transition:background .12s,border-color .12s;
    }
    .mini-dl:hover{background:var(--brand);border-color:var(--brand);color:#fff}

    .live-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:2px}
    .live-actions button{height:30px;padding:0 10px;border-radius:8px;font-size:12px;font-weight:600}
    .btn-panel-studio{background:var(--brand);color:#fff;flex:1}
    .btn-panel-studio:hover{background:var(--brand-hover)}
    .btn-panel-ghost{background:var(--bg);color:var(--ink-2);border:1px solid var(--border-strong)}
    .btn-panel-ghost:hover{border-color:var(--brand);color:var(--brand-text);background:var(--brand-soft)}

    /* Panel Footer */
    .release{
      display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;
      padding:10px 18px;border-top:1px solid var(--border);background:var(--bg-subtle);
      font-size:12px;color:var(--ink-3);
    }
    .release-left{display:flex;align-items:center;gap:8px}
    #version{
      font-family:var(--mono);font-size:11.5px;font-weight:600;
      padding:2px 7px;border-radius:6px;background:var(--bg-muted);color:var(--ink-2);
    }
    .release-right{display:flex;align-items:center;gap:8px;min-width:0}
    #update-status{font-size:11.5px;color:var(--ink-3);overflow-wrap:anywhere}
    #install{
      padding:2px 9px;border-radius:999px;background:var(--brand);color:#fff;
      font-size:11.5px;font-weight:600;text-decoration:none;white-space:nowrap;
    }
    #install:hover{background:var(--brand-hover)}

    /* ======================== STUDIO MONITOR DIALOG ======================== */
    dialog#monitor{
      width:min(1140px,calc(100vw - 32px));height:min(820px,calc(100dvh - 32px));
      max-width:none;max-height:none;margin:auto;padding:0;overflow:hidden;
      border:1px solid rgba(15,23,42,.1);border-radius:20px;background:var(--bg);
      color:var(--ink);font:14px/1.5 var(--sans);
      box-shadow:0 28px 80px -14px rgba(15,23,42,.32),0 6px 20px -4px rgba(15,23,42,.1);
      animation:dialogIn .18s cubic-bezier(.16,1,.3,1);
    }
    dialog#monitor[open]{display:flex;flex-direction:column}
    dialog#monitor::backdrop{background:rgba(15,23,42,.46);backdrop-filter:blur(6px)}

    /* Modal Top Header */
    .mon-head{
      display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;
      padding:15px 22px;border-bottom:1px solid var(--border);background:var(--bg);flex:0 0 auto;
    }
    .mon-head-left{display:flex;align-items:center;gap:12px;min-width:0}
    .mon-title-wrap{min-width:0}
    #monitor-title{font-size:17px;font-weight:700;letter-spacing:-.02em;color:var(--ink);line-height:1.25}
    #mon-meta{font-size:12px;color:var(--ink-3);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .mon-head-right{display:flex;align-items:center;gap:9px;flex-wrap:wrap}

    .pill-stat{
      display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 11px;border-radius:999px;
      background:var(--bg-muted);color:var(--ink-2);font-size:12.5px;font-weight:600;
      font-variant-numeric:tabular-nums;
    }
    .pill-stat svg{width:14px;height:14px;color:var(--ink-3)}
    .pill-stat.mono{font-family:var(--mono);font-size:12px}
    .pill-stat[data-tone="ok"]{background:var(--ok-soft);color:var(--ok);border:1px solid var(--ok-border)}
    .pill-stat[data-tone="brand"]{background:var(--brand-soft);color:var(--brand-text);border:1px solid var(--brand-border)}
    .pill-stat[data-tone="warn"]{background:var(--warn-soft);color:var(--warn);border:1px solid var(--warn-border)}

    .btn-mon-primary{
      height:34px;padding:0 13px;border-radius:9px;
      background:var(--brand);color:#fff;font-size:12.5px;font-weight:600;
      box-shadow:0 4px 12px -4px rgba(1,142,238,.45);transition:background .14s;
    }
    .btn-mon-primary:hover:not(:disabled){background:var(--brand-hover)}
    .btn-mon-close{
      height:34px;padding:0 12px;border-radius:9px;
      border:1px solid var(--border-strong);background:var(--bg);color:var(--ink-2);
      font-size:12.5px;font-weight:600;transition:background .14s,border-color .14s;
    }
    .btn-mon-close:hover{background:var(--bg-muted);color:var(--ink)}
    .kbd{
      font-family:var(--mono);font-size:10.5px;padding:1px 5px;border-radius:5px;
      background:var(--bg-muted);border:1px solid var(--border);color:var(--ink-3);
    }

    /* Telemetry & Progress Strip */
    .mon-bar{
      padding:11px 22px 13px;background:var(--bg-subtle);border-bottom:1px solid var(--border);
      display:flex;flex-direction:column;gap:9px;flex:0 0 auto;
    }
    .mon-bar-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
    .phase-wrap{display:flex;align-items:center;gap:8px;min-width:0}
    #phase-dot{width:9px;height:9px;border-radius:50%;background:var(--brand);flex:0 0 auto}
    #phase-dot[data-state="active"]{animation:pulseDot 1.3s ease-in-out infinite}
    #phase-dot[data-state="done"]{background:var(--ok);animation:none}
    #phase-dot[data-state="error"]{background:var(--err);animation:none}
    #phase{font-size:14px;font-weight:650;color:var(--ink);overflow-wrap:anywhere}
    #phase[data-error]{color:var(--err)}

    .metrics-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
    .metric-chip{
      display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;
      font-size:12px;font-weight:600;background:var(--bg);border:1px solid var(--border);color:var(--ink-2);
    }
    .metric-chip i{width:7px;height:7px;border-radius:50%;display:inline-block}
    .metric-chip.m-done i{background:var(--ok)}
    .metric-chip.m-active i{background:var(--brand)}
    .metric-chip.m-active[data-live="true"]{border-color:var(--brand-border);background:var(--brand-soft);color:var(--brand-text)}
    .metric-chip.m-active[data-live="true"] i{animation:pulseDot 1.3s ease-in-out infinite}
    .metric-chip.m-queued i{background:var(--ink-4)}
    .metric-chip.m-failed i{background:var(--err)}
    .metric-chip.m-failed[data-has="true"]{border-color:var(--err-border);background:var(--err-soft);color:var(--err)}
    .pct-label{font-family:var(--mono);font-size:12.5px;font-weight:700;color:var(--brand-text);margin-left:4px;min-width:36px;text-align:right}

    /* 2-Column Workspace */
    .workspace{
      flex:1;min-height:0;display:grid;grid-template-columns:316px minmax(0,1fr);
    }
    .queue-rail{
      display:flex;flex-direction:column;min-height:0;
      background:var(--bg-subtle);border-right:1px solid var(--border);
    }
    .rail-head{
      display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:11px 14px;border-bottom:1px solid var(--border);
      font-size:12px;font-weight:650;color:var(--ink-3);text-transform:uppercase;letter-spacing:.03em;
    }
    #queue{
      flex:1;overflow:auto;overscroll-behavior:contain;
      padding:10px;display:flex;flex-direction:column;gap:8px;
    }

    /* Queue Card */
    .q-card{
      flex:0 0 auto;
      position:relative;border:1px solid var(--border);border-radius:12px;
      background:var(--bg);overflow:hidden;
      transition:border-color .14s,box-shadow .14s,background .14s;
    }
    .q-card:hover{border-color:#b8cde0}
    .q-card[data-selected="true"]{
      border-color:var(--brand);
      box-shadow:0 4px 16px -6px rgba(1,142,238,.24),inset 3px 0 0 var(--brand);
    }
    .q-card[data-state="error"]{border-color:var(--err-border)}
    .q-card[data-selected="true"][data-state="error"]{box-shadow:0 4px 14px -6px rgba(220,38,38,.2),inset 3px 0 0 var(--err)}
    .q-select{
      width:100%;padding:10px 11px 7px 13px;display:flex;flex-direction:column;align-items:stretch;gap:6px;text-align:left;
    }
    .q-top{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
    .q-title-row{display:flex;align-items:baseline;gap:6px;min-width:0;flex:1}
    .q-idx{font-family:var(--mono);font-size:11px;font-weight:700;color:var(--ink-4);flex:0 0 auto}
    .q-title{
      font-size:13px;font-weight:600;color:var(--ink);line-height:1.38;
      display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;
    }
    .q-dot{width:8px;height:8px;border-radius:50%;background:var(--ink-4);margin-top:5px;flex:0 0 auto}
    .q-card[data-state="fetching"] .q-dot,
    .q-card[data-state="waiting"] .q-dot,
    .q-card[data-state="streaming"] .q-dot,
    .q-card[data-state="verifying"] .q-dot{background:var(--brand);animation:pulseDot 1.3s ease-in-out infinite}
    .q-card[data-state="thinking"] .q-dot{background:var(--think);animation:pulseDot 1.3s ease-in-out infinite}
    .q-card[data-state="cached"] .q-dot,
    .q-card[data-state="done"] .q-dot{background:var(--ok)}
    .q-card[data-state="error"] .q-dot{background:var(--err)}

    .q-mid{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11.5px}
    .q-stage{color:var(--ink-3);font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .q-card[data-state="streaming"] .q-stage,
    .q-card[data-state="fetching"] .q-stage,
    .q-card[data-state="waiting"] .q-stage,
    .q-card[data-state="verifying"] .q-stage{color:var(--brand-text)}
    .q-card[data-state="thinking"] .q-stage{color:var(--think)}
    .q-card[data-state="done"] .q-stage{color:var(--ok)}
    .q-card[data-state="error"] .q-stage{color:var(--err)}
    .q-batch-mini{font-family:var(--mono);font-size:11px;color:var(--ink-4);flex:0 0 auto;font-variant-numeric:tabular-nums}

    /* Per-lesson Export Status Bar on Queue Card */
    .q-exp-row{
      display:flex;align-items:center;justify-content:space-between;gap:6px;
      padding:6px 11px 8px 13px;border-top:1px dashed var(--border);background:#fbfdff;
    }
    .exp-badge{
      display:inline-flex;align-items:center;gap:4px;
      padding:2px 7px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap;
    }
    .exp-badge svg{width:11px;height:11px}
    .exp-badge[data-exp="pending"]{background:var(--bg-muted);color:var(--ink-3)}
    .exp-badge[data-exp="ready"]{background:var(--brand-soft);color:var(--brand-text)}
    .exp-badge[data-exp="single"],
    .exp-badge[data-exp="merged"],
    .exp-badge[data-exp="both"]{background:var(--ok-soft);color:var(--ok)}
    .exp-badge[data-exp="error"]{background:var(--err-soft);color:var(--err)}

    .q-exp-btn{
      height:24px;padding:0 8px;border-radius:7px;font-size:11.5px;font-weight:600;
      border:1px solid var(--brand-border);background:var(--bg);color:var(--brand-text);
      transition:background .14s,color .14s,border-color .14s;
    }
    .q-exp-btn:hover:not(:disabled){background:var(--brand);border-color:var(--brand);color:#fff}
    .q-exp-btn svg{width:12px;height:12px}

    .q-bar{height:2.5px;width:100%;background:#edf2f7}
    .q-bar-fill{height:100%;width:0%;background:var(--brand);transition:width .25s ease}
    .q-card[data-state="done"] .q-bar-fill{background:var(--ok)}
    .q-card[data-state="error"] .q-bar-fill{background:var(--err)}

    /* ======================== RIGHT STAGE INSPECTOR ======================== */
    #inspection{
      display:flex;flex-direction:column;min-height:0;overflow:hidden;background:var(--bg);
    }
    .inspector{
      flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;
    }
    .insp-head{
      display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;
      padding:15px 22px 13px;border-bottom:1px solid var(--border);background:var(--bg);flex:0 0 auto;
    }
    .insp-title-col{min-width:0;flex:1 1 260px}
    .insp-eyebrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px}
    .job-chapter{font-size:12px;color:var(--ink-3);font-weight:500}
    .stage-pill{
      display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;
      font-size:11.5px;font-weight:650;background:var(--bg-muted);color:var(--ink-2);
    }
    .stage-pill[data-state="fetching"],
    .stage-pill[data-state="waiting"],
    .stage-pill[data-state="streaming"],
    .stage-pill[data-state="verifying"]{background:var(--brand-soft);color:var(--brand-text);border:1px solid var(--brand-border)}
    .stage-pill[data-state="thinking"]{background:var(--think-soft);color:var(--think);border:1px solid var(--think-border)}
    .stage-pill[data-state="cached"]{background:var(--warn-soft);color:var(--warn);border:1px solid var(--warn-border)}
    .stage-pill[data-state="done"]{background:var(--ok-soft);color:var(--ok);border:1px solid var(--ok-border)}
    .stage-pill[data-state="error"]{background:var(--err-soft);color:var(--err);border:1px solid var(--err-border)}

    .job-title{font-size:16.5px;font-weight:700;color:var(--ink);letter-spacing:-.015em;line-height:1.35;overflow-wrap:anywhere}
    .batch-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:var(--ink-3)}
    .batch-tag{
      font-size:11px;font-weight:600;padding:1px 7px;border-radius:6px;
      background:var(--warn-soft);color:var(--warn);border:1px solid var(--warn-border);
    }
    .batch-mini-track{display:inline-block;width:76px;height:5px;border-radius:999px;background:#e2ecf5;overflow:hidden;vertical-align:middle}
    .batch-mini-fill{display:block;height:100%;width:0%;background:var(--brand);transition:width .25s ease,background .2s ease}
    .batch-mini-fill[data-done="true"]{background:var(--ok)}

    /* Inspector Individual Export Panel */
    .insp-exports{
      display:flex;flex-direction:column;align-items:flex-end;gap:6px;flex:0 0 auto;
    }
    .insp-exp-state{font-size:11.5px;color:var(--ink-3);display:flex;align-items:center;gap:6px}
    .exp-btn-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
    .btn-exp-primary{
      height:31px;padding:0 11px;border-radius:8px;font-size:12px;font-weight:600;
      background:var(--brand-soft);color:var(--brand-text);border:1px solid var(--brand-border);
      transition:background .14s,color .14s,border-color .14s;
    }
    .btn-exp-primary:hover:not(:disabled){background:var(--brand);border-color:var(--brand);color:#fff}
    .btn-exp-sec{
      height:31px;padding:0 10px;border-radius:8px;font-size:12px;font-weight:600;
      background:var(--bg);color:var(--ink-2);border:1px solid var(--border-strong);
      transition:border-color .14s,color .14s,background .14s;
    }
    .btn-exp-sec:hover:not(:disabled){border-color:var(--brand);color:var(--brand-text);background:var(--brand-soft)}
    .btn-exp-primary svg,.btn-exp-sec svg{width:13.5px;height:13.5px}

    /* Error Callout */
    .insp-error{
      margin:12px 22px 0;padding:11px 14px;border-radius:11px;
      background:var(--err-soft);border:1px solid var(--err-border);color:#991b1b;
      display:flex;align-items:flex-start;gap:10px;font-size:13px;flex:0 0 auto;
    }
    .insp-error svg{color:var(--err);margin-top:2px}
    .insp-error-msg{font-weight:650}
    .insp-error-tip{font-size:12px;color:#b91c1c;margin-top:2px;opacity:.9}

    /* Inspector Main Scroll Body */
    .insp-body{
      flex:1;min-height:0;display:flex;flex-direction:column;gap:14px;
      padding:14px 22px 18px;overflow:hidden;
    }

    /* LLM Real-Time Streaming Deck */
    .stream-deck{
      display:flex;flex-direction:column;gap:9px;flex:0 0 auto;
      padding:12px 13px;border-radius:14px;
      border:1px solid var(--border);background:var(--bg-subtle);
      transition:border-color .2s,box-shadow .2s;
    }
    .stream-deck[data-live="answer"]{
      border-color:var(--brand-border);
      box-shadow:0 6px 22px -10px rgba(1,142,238,.28);
      background:linear-gradient(180deg,#f5fbff 0%,#f8fbff 100%);
    }
    .stream-deck[data-live="thought"]{
      border-color:var(--think-border);
      box-shadow:0 6px 22px -10px rgba(91,91,214,.22);
      background:linear-gradient(180deg,#f7f7ff 0%,#f9fafe 100%);
    }
    .deck-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
    .deck-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .deck-title{font-size:12.5px;font-weight:700;color:var(--ink)}
    .live-pill{
      display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;
      font-size:11px;font-weight:700;letter-spacing:.02em;
      background:var(--bg-muted);color:var(--ink-3);
    }
    .live-pill[data-live="answer"]{background:var(--brand);color:#fff}
    .live-pill[data-live="thought"]{background:var(--think);color:#fff}
    .live-pill[data-live="done"]{background:var(--ok-soft);color:var(--ok)}
    .live-pill[data-live="cached"]{background:var(--warn-soft);color:var(--warn)}
    .live-pill[data-live="error"]{background:var(--err-soft);color:var(--err)}
    .stream-metrics{font-family:var(--mono);font-size:11.5px;color:var(--ink-3);font-variant-numeric:tabular-nums}

    .seg-tabs{
      display:inline-flex;padding:2px;border-radius:8px;background:var(--bg-muted);border:1px solid var(--border);
    }
    .seg-tab{
      height:24px;padding:0 9px;border-radius:6px;font-size:11.5px;font-weight:600;color:var(--ink-3);
      transition:background .12s,color .12s,box-shadow .12s;
    }
    .seg-tab:hover{color:var(--ink)}
    .seg-tab[aria-pressed="true"]{background:var(--bg);color:var(--brand-text);box-shadow:0 1px 3px rgba(15,23,42,.08)}

    .stream-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);gap:10px}
    .stream-deck[data-view="answer"] .stream-grid{grid-template-columns:minmax(0,1fr)}
    .stream-deck[data-view="answer"] .thought-pane{display:none}
    .stream-deck[data-view="collapsed"] .stream-grid{display:none}

    .stream-pane{
      display:flex;flex-direction:column;min-width:0;
      border:1px solid var(--border);border-radius:10px;background:var(--bg);overflow:hidden;
      transition:border-color .16s,box-shadow .16s;
    }
    .stream-pane[data-live="true"].answer-pane{border-color:var(--brand);box-shadow:0 0 0 3px rgba(1,142,238,.1)}
    .stream-pane[data-live="true"].thought-pane{border-color:var(--think);box-shadow:0 0 0 3px rgba(91,91,214,.1)}
    .pane-head{
      display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:6px 10px;border-bottom:1px solid var(--border);background:#fbfdff;
      font-size:11.5px;font-weight:650;color:var(--ink-2);
    }
    .pane-head-left{display:flex;align-items:center;gap:6px}
    .pane-dot{width:7px;height:7px;border-radius:50%;background:var(--ink-4)}
    .thought-pane .pane-dot{background:var(--think);opacity:.45}
    .thought-pane[data-live="true"] .pane-dot{opacity:1;animation:pulseDot 1.2s ease-in-out infinite}
    .answer-pane .pane-dot{background:var(--brand);opacity:.45}
    .answer-pane[data-live="true"] .pane-dot{opacity:1;animation:pulseDot 1.2s ease-in-out infinite}
    .pane-stat{font-family:var(--mono);font-size:11px;font-weight:500;color:var(--ink-4);font-variant-numeric:tabular-nums}

    .stream-text{
      margin:0;padding:9px 11px;height:clamp(108px,18dvh,164px);
      overflow:auto;overscroll-behavior:contain;
      white-space:pre-wrap;overflow-wrap:anywhere;
      font-family:var(--mono);font-size:12.2px;line-height:1.62;color:var(--ink-2);
    }
    .thought-pane .stream-text{font-family:var(--sans);font-size:12.5px;color:#475569;background:#fafbff}
    .stream-text:empty::before{content:attr(data-empty);color:var(--ink-4);font-family:var(--sans);font-size:12.5px}
    .stream-pane[data-live="true"] .stream-text:not(:empty)::after{
      content:"▍";color:var(--brand);margin-left:2px;animation:blink .9s steps(1) infinite;
    }
    .thought-pane[data-live="true"] .stream-text:not(:empty)::after{color:var(--think)}

    /* Verified Bilingual / English Preview Feed Card */
    .feed-card{
      flex:1;min-height:150px;display:flex;flex-direction:column;overflow:hidden;
      border:1px solid var(--border);border-radius:14px;background:var(--bg);
    }
    .feed-head{
      display:flex;align-items:center;justify-content:space-between;gap:10px;
      padding:9px 14px;border-bottom:1px solid var(--border);background:var(--bg-subtle);flex:0 0 auto;
    }
    .feed-head-left{display:flex;align-items:center;gap:8px}
    .feed-head h4{font-size:13px;font-weight:700;color:var(--ink)}
    .count-pill{
      font-family:var(--mono);font-size:11.5px;font-weight:600;
      padding:1px 8px;border-radius:999px;background:var(--brand-soft);color:var(--brand-text);
      font-variant-numeric:tabular-nums;
    }
    .btn-copy{
      height:26px;padding:0 9px;border-radius:7px;font-size:12px;font-weight:600;
      color:var(--ink-3);border:1px solid transparent;transition:all .14s;
    }
    .btn-copy:hover:not(:disabled){background:var(--bg);border-color:var(--border);color:var(--brand-text)}
    .btn-copy svg{width:13px;height:13px}

    .feed{
      flex:1;overflow:auto;overscroll-behavior:contain;padding:4px 16px 12px;
    }
    .feed:empty::before{
      content:attr(data-empty);display:block;padding:34px 12px;text-align:center;
      color:var(--ink-4);font-size:13px;
    }
    .pair{
      display:grid;grid-template-columns:30px minmax(0,1fr);gap:10px;
      padding:10px 4px;border-bottom:1px solid #f1f5f9;
      animation:pairSlide .2s ease-out;
    }
    .pair:last-child{border-bottom:0}
    .pair-num{
      font-family:var(--mono);font-size:11px;font-weight:600;color:var(--ink-4);
      padding-top:3px;font-variant-numeric:tabular-nums;
    }
    .pair-body{min-width:0;overflow-wrap:anywhere}
    .pair-en{font-size:14.2px;line-height:1.52;font-weight:520;color:var(--ink)}
    .pair-zh{font-size:13.8px;line-height:1.62;color:var(--ink-2);margin-top:4px}

    /* Responsive */
    @media(max-width:900px){
      dialog#monitor{width:calc(100vw - 16px);height:calc(100dvh - 16px);border-radius:16px}
      .workspace{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
      .queue-rail{border-right:0;border-bottom:1px solid var(--border)}
      #queue{flex-direction:row;overflow-x:auto;overflow-y:hidden;padding:8px 10px;gap:8px}
      .q-card{flex:0 0 248px}
      .stream-grid{grid-template-columns:minmax(0,1fr)}
      .stream-text{height:88px}
    }
    @media(max-width:520px){
      :host{right:12px;bottom:12px}
      .panel-head,.panel-body{padding-left:14px;padding-right:14px}
      .mon-head,.mon-bar,.insp-head,.insp-body{padding-left:14px;padding-right:14px}
      .settings-grid{grid-template-columns:minmax(0,1fr)}
    }
    @media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
  </style>

  <aside id="panel" aria-label="慕课字幕" hidden>
    <div class="panel-head">
      <div class="brand-lockup">
        <div class="brand-tile">${ICONS.subtitles}</div>
        <div>
          <h2 class="brand-title">慕课字幕</h2>
          <p class="brand-sub">字幕提取 · LLM 实时流式翻译</p>
        </div>
      </div>
      <div class="head-tools">
        <button class="icon-btn" id="reload" title="重新加载当前学期目录">${ICONS.refresh}<span>刷新</span></button>
        <button class="icon-btn square" id="close-panel" data-keep-enabled aria-label="收起面板" title="收起面板">${ICONS.close}</button>
      </div>
    </div>

    <div class="panel-body">
      <div class="scope-box">
        <div class="field">
          <label for="chapter">选择单元 <span class="field-note" id="chapter-count"></span></label>
          <select id="chapter"></select>
        </div>

        <div id="checklist-wrap" hidden>
          <div class="checklist-bar">
            <span>已选 <strong id="checked-count">0</strong> 章</span>
            <div class="mini-links">
              <button type="button" class="text-link" id="check-all">全选</button>
              <button type="button" class="text-link" id="clear-all">清空</button>
            </div>
          </div>
          <div id="checklist" aria-label="选择章节" role="group"></div>
        </div>

        <div class="field" id="lesson-field">
          <label for="lesson">选择课次</label>
          <select id="lesson"></select>
        </div>

        <div class="inline-row">
          <span class="field-label">同时处理课次 <span class="field-note">并发 1–8</span></span>
          <select id="parallel" aria-label="同时处理课次"></select>
        </div>
      </div>

      <details id="settings">
        <summary>
          <span class="sum-left">${ICONS.sliders}<span>翻译 API 设置</span></span>
          <span class="sum-right">
            <span class="model-pill" id="model-badge">未配置</span>
            <span class="sum-chevron">${ICONS.chevron}</span>
          </span>
        </summary>
        <div class="settings-body">
          <div class="field">
            <label for="url">API 地址</label>
            <input id="url" type="url" placeholder="https://api.example.com/v1" autocomplete="off">
          </div>
          <div class="settings-grid">
            <div class="field">
              <label for="model">模型名称</label>
              <input id="model" placeholder="如 gpt-4o / deepseek-chat" autocomplete="off">
            </div>
            <div class="field">
              <label for="effort">推理强度 · effort</label>
              <select id="effort">
                <option value="">模型默认</option><option>none</option><option>minimal</option><option>low</option>
                <option>medium</option><option>high</option><option>xhigh</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label for="key">API Key</label>
            <div class="input-wrap">
              <input id="key" type="password" placeholder="免密服务可留空" autocomplete="off">
              <button type="button" class="input-eye" id="key-toggle" data-keep-enabled aria-label="显示或隐藏 API Key" title="显示/隐藏密钥">${ICONS.eye}</button>
            </div>
          </div>
          <div class="settings-foot">
            <label class="switch"><input id="stream" type="checkbox" checked><span>启用实时流式输出</span></label>
            <button type="button" id="save" class="btn-soft">保存设置</button>
          </div>
          <p class="hint">密钥仅保存在油猴本地存储中；发起翻译时会将所选字幕发送至上述接口。</p>
        </div>
      </details>

      <div class="action-stack">
        <button type="button" id="both" class="btn-primary">${ICONS.sparkles}<span>翻译并导出中英 TXT</span></button>
        <div class="secondary-actions">
          <button type="button" id="original" class="btn-outline">${ICONS.download}<span>单独导出英文 TXT</span></button>
          <button type="button" id="srt" class="btn-outline" hidden>${ICONS.file}<span>单独下载 SRT</span></button>
        </div>
      </div>

      <section id="live-card" aria-live="polite" hidden>
        <div class="live-card-top">
          <span class="mode-chip" id="live-mode"><span class="live-dot" id="live-mode-dot"></span><span id="live-mode-text">就绪</span></span>
          <span class="live-meta" id="live-meta"></span>
        </div>
        <p id="status" role="status"></p>
        <div class="progress-track" id="live-bar-wrap" hidden><div class="progress-fill" id="live-bar"></div></div>
        <p class="live-sub" id="live-detail" hidden></p>
        <div class="live-actions" id="live-actions" hidden>
          <button type="button" class="btn-panel-studio" id="reopen" data-keep-enabled>${ICONS.expand}<span id="reopen-label">打开翻译工作台</span></button>
          <button type="button" class="btn-panel-ghost" id="live-redownload" data-keep-enabled hidden>${ICONS.download}<span id="live-redownload-label">重新导出</span></button>
        </div>
        <div id="live-list" hidden></div>
      </section>
    </div>

    <footer class="release">
      <div class="release-left">
        <span id="version"></span>
        <button type="button" id="check-update" class="text-link" data-keep-enabled>检查更新</button>
      </div>
      <div class="release-right">
        <span id="update-status" role="status"></span>
        <a id="install" hidden target="_blank" rel="noopener noreferrer">安装新版</a>
      </div>
    </footer>
  </aside>

  <dialog id="monitor" aria-labelledby="monitor-title">
    <header class="mon-head">
      <div class="mon-head-left">
        <div class="brand-tile">${ICONS.sparkles}</div>
        <div class="mon-title-wrap">
          <h2 id="monitor-title">LLM 实时翻译工作台</h2>
          <p id="mon-meta"></p>
        </div>
      </div>
      <div class="mon-head-right">
        <span class="pill-stat" id="export-summary-pill">导出状态 · 待就绪</span>
        <span class="pill-stat mono" id="elapsed-wrap">${ICONS.clock}<time id="elapsed" aria-label="已用时间">00:00</time></span>
        <button type="button" class="btn-mon-primary" id="export-merged" hidden>${ICONS.download}<span id="export-merged-label">导出合集</span></button>
        <button type="button" class="btn-mon-close" id="minimize" autofocus><span>收起</span><span class="kbd">Esc</span></button>
      </div>
    </header>

    <div class="mon-bar">
      <div class="mon-bar-top">
        <div class="phase-wrap">
          <span id="phase-dot" data-state="active"></span>
          <p id="phase" role="status"></p>
        </div>
        <div class="metrics-row" id="totals">
          <span class="metric-chip m-done"><i></i>完成 <strong id="stat-done">0</strong></span>
          <span class="metric-chip m-active" id="chip-active"><i></i>处理中 <strong id="stat-active">0</strong></span>
          <span class="metric-chip m-queued"><i></i>排队 <strong id="stat-queued">0</strong></span>
          <span class="metric-chip m-failed" id="chip-failed"><i></i>失败 <strong id="stat-failed">0</strong></span>
          <span class="pct-label" id="stat-pct">0%</span>
        </div>
      </div>
      <div class="progress-track" role="progressbar" aria-label="队列处理进度" aria-valuemin="0" aria-valuemax="100" id="overall-track">
        <div class="progress-fill" id="overall-fill"></div>
      </div>
    </div>

    <div class="workspace">
      <aside class="queue-rail">
        <div class="rail-head">
          <span>课次队列与导出状态</span>
          <span id="queue-count">0 节</span>
        </div>
        <nav id="queue" aria-label="课次队列"></nav>
      </aside>
      <main id="inspection"></main>
    </div>

    <template id="task-detail">
      <article class="inspector">
        <div class="insp-head">
          <div class="insp-title-col">
            <div class="insp-eyebrow">
              <span class="job-chapter"></span>
              <span class="stage-pill" data-state="queued"><span class="live-dot"></span><span class="job-stage">排队中</span></span>
            </div>
            <h3 class="job-title"></h3>
            <div class="batch-row">
              <span class="batch">等待开始</span>
              <span class="batch-tag" hidden></span>
              <span class="batch-mini-track" hidden><span class="batch-mini-fill"></span></span>
            </div>
          </div>
          <div class="insp-exports">
            <div class="insp-exp-state"></div>
            <div class="exp-btn-group">
              <button type="button" class="btn-exp-primary btn-exp-bi" disabled>${ICONS.download}<span>单独导出中英 TXT</span></button>
              <button type="button" class="btn-exp-sec btn-exp-en" disabled>${ICONS.download}<span>英文 TXT</span></button>
              <button type="button" class="btn-exp-sec btn-exp-srt" disabled>${ICONS.file}<span>SRT</span></button>
            </div>
          </div>
        </div>

        <div class="insp-error" hidden>
          ${ICONS.alert}
          <div>
            <p class="insp-error-msg"></p>
            <p class="insp-error-tip">已完成的批次已缓存在本页，重新发起时自动复用；您可先单独导出其他已完成课次。</p>
          </div>
        </div>

        <div class="insp-body">
          <section class="stream-deck" data-view="split" data-live="idle">
            <div class="deck-bar">
              <div class="deck-left">
                <span class="deck-title">LLM 实时串流</span>
                <span class="live-pill" data-live="idle"><span class="live-dot"></span><span class="live-pill-text">等待响应</span></span>
                <span class="stream-metrics"></span>
              </div>
              <div class="seg-tabs" role="group" aria-label="串流视图模式">
                <button type="button" class="seg-tab" data-mode="split" aria-pressed="true">双栏</button>
                <button type="button" class="seg-tab" data-mode="answer" aria-pressed="false">仅译文流</button>
                <button type="button" class="seg-tab" data-mode="collapsed" aria-pressed="false">收起</button>
              </div>
            </div>
            <div class="stream-grid">
              <div class="stream-pane thought-pane" data-live="false">
                <div class="pane-head">
                  <span class="pane-head-left"><span class="pane-dot"></span><span>模型思考 · Reasoning</span></span>
                  <span class="pane-stat thought-stat">0 字</span>
                </div>
                <pre class="thought stream-text" data-empty="本次请求暂无思考流（仅返回译文时为空）"></pre>
              </div>
              <div class="stream-pane answer-pane" data-live="false">
                <div class="pane-head">
                  <span class="pane-head-left"><span class="pane-dot"></span><span>模型实时输出 · Live Stream</span></span>
                  <span class="pane-stat answer-stat">0 字</span>
                </div>
                <pre class="answer stream-text" data-empty="等待模型实时输出译文…"></pre>
              </div>
            </div>
          </section>

          <section class="feed-card">
            <div class="feed-head">
              <div class="feed-head-left">
                <h4 class="feed-title">中英逐句对照</h4>
                <span class="count-pill feed-count">0 句</span>
              </div>
              <button type="button" class="btn-copy" disabled>${ICONS.copy}<span>复制当前内容</span></button>
            </div>
            <div class="feed" tabindex="0" role="region" aria-label="字幕对照预览" data-empty="等待首批完整句对校验完成后实时展示…"></div>
          </section>
        </div>
      </article>
    </template>
  </dialog>

  <button type="button" id="toggle" aria-expanded="false" aria-controls="panel">
    ${ICONS.subtitles}
    <span id="toggle-label">慕课字幕</span>
    <span id="toggle-badge" hidden><span class="live-dot pulse" id="toggle-dot"></span><span id="toggle-badge-text"></span></span>
  </button>`;

  const el = id => ui.getElementById(id);
  const panel = el('panel');
  const monitor = el('monitor');

  let chapters = [], loadedTerm = 0, busy = false;
  let elapsedTimer;
  let session = null; // Holds current monitor/export session state

  function setToggleBadge(text, state = '') {
    const badge = el('toggle-badge');
    if (!text) { badge.hidden = true; return; }
    badge.hidden = false;
    badge.dataset.state = state;
    el('toggle-badge-text').textContent = text;
    el('toggle-dot').classList.toggle('pulse', state === 'running');
  }

  function showLiveCard({tone = 'idle', mode = '状态', meta = '', message = '', error = false, detail = '', progress = null, active = false}) {
    const card = el('live-card');
    card.hidden = false;
    card.dataset.tone = tone;
    el('live-mode-text').textContent = mode;
    el('live-mode-dot').classList.toggle('pulse', tone === 'running');
    el('live-meta').textContent = meta;
    el('status').textContent = message;
    el('status').toggleAttribute('data-error', error);
    const det = el('live-detail');
    det.textContent = detail;
    det.hidden = !detail;
    const barWrap = el('live-bar-wrap');
    if (progress === null) {
      barWrap.hidden = true;
    } else {
      barWrap.hidden = false;
      const bar = el('live-bar');
      bar.style.width = Math.max(0, Math.min(100, progress)) + '%';
      bar.dataset.active = String(Boolean(active));
      bar.dataset.state = tone === 'done' ? 'done' : tone === 'error' ? 'error' : 'running';
    }
  }

  function status(message, error = false) {
    if (!message) {
      if (!session) el('live-card').hidden = true;
      return;
    }
    showLiveCard({
      tone: error ? 'error' : 'idle',
      mode: error ? '操作提示' : '状态',
      meta: nowStamp(),
      message,
      error
    });
    if (!session) {
      el('live-list').hidden = true;
      el('live-actions').hidden = true;
    }
  }

  function updateModelBadge() {
    const modelName = el('model').value.trim();
    const urlVal = el('url').value.trim();
    const badge = el('model-badge');
    if (modelName && urlVal) {
      badge.textContent = modelName + (el('stream').checked ? ' · 流式' : '');
      badge.dataset.ready = 'true';
    } else {
      badge.textContent = '未配置';
      badge.dataset.ready = 'false';
    }
  }

  el('reopen').onclick = () => { if (session) monitor.showModal(); };
  el('minimize').onclick = () => monitor.close();
  monitor.addEventListener('close', () => {
    if (!panel.hidden && !el('reopen').hidden) el('reopen').focus();
  });

  function setPhase(message, error = false, state = '') {
    const phase = el('phase');
    phase.textContent = message;
    phase.toggleAttribute('data-error', error);
    const dotState = state || (error ? 'error' : 'active');
    el('phase-dot').dataset.state = dotState;
    if (session) {
      session.phaseMessage = message;
      session.phaseError = error;
      refreshLiveCard();
    }
  }

  function refreshExportSummary() {
    if (!session) return;
    const total = session.tasks.length;
    const readyCount = session.tasks.filter(t => t.done).length;
    const singleCount = session.tasks.filter(t => t.isIndividuallyExported()).length;
    const mergedDone = session.mergedExported;
    const pill = el('export-summary-pill');
    const mergedBtn = el('export-merged');
    const mergedLabel = el('export-merged-label');

    if (mergedDone && singleCount > 0) {
      pill.textContent = '合集已导出 · 单节 ' + singleCount + ' 节';
      pill.dataset.tone = 'ok';
    } else if (mergedDone) {
      pill.textContent = '合集已导出 · ' + session.mergedAt;
      pill.dataset.tone = 'ok';
    } else if (singleCount > 0) {
      pill.textContent = '已单独导出 ' + singleCount + ' / ' + total + ' 节';
      pill.dataset.tone = 'brand';
    } else if (readyCount > 0) {
      pill.textContent = readyCount + ' / ' + total + ' 节可单独导出';
      pill.dataset.tone = 'brand';
    } else {
      pill.textContent = '导出状态 · 等待完成';
      pill.dataset.tone = '';
    }

    if (readyCount > 0) {
      mergedBtn.hidden = false;
      if (mergedDone && readyCount === total) {
        mergedLabel.textContent = '重新导出合集 (' + readyCount + ')';
      } else if (readyCount === total) {
        mergedLabel.textContent = '导出合集 (' + readyCount + ' 节)';
      } else {
        mergedLabel.textContent = '导出已完成 (' + readyCount + ' 节)';
      }
    } else {
      mergedBtn.hidden = true;
    }
    refreshLiveCard();
  }

  function exportMergedFromSession() {
    if (!session) return;
    const readyTasks = session.tasks.filter(t => t.done);
    if (!readyTasks.length) return;
    const parts = [];
    let lastChapterId = null;
    for (const t of readyTasks) {
      const heading = session.multi && t.lesson.chapterId !== lastChapterId ? t.lesson.chapterName + '\n\n' : '';
      lastChapterId = t.lesson.chapterId;
      const body = session.mode === 'bilingual' ? t.bilingualBody : t.englishBody;
      parts.push(heading + t.lesson.title + '\n\n' + body);
    }
    const suffixLabel = session.mode === 'bilingual' ? ' 中英逐句对照' : ' 英文原文';
    const partialTag = readyTasks.length < session.tasks.length ? '（已完成 ' + readyTasks.length + ' 节）' : '';
    const file = download(session.exportBaseName + partialTag + suffixLabel, parts.join('\n\n\n'));
    session.mergedExported = true;
    session.mergedAt = nowStamp();
    session.mergedFilename = file;
    readyTasks.forEach(t => t.markMergedExported());
    refreshExportSummary();
    return file;
  }

  el('export-merged').onclick = () => {
    const file = exportMergedFromSession();
    if (file && session) setPhase('已导出合集：' + file, false, 'done');
  };

  function refreshLiveCard() {
    if (!session) return;
    const total = session.tasks.length;
    const done = session.tasks.filter(t => t.done).length;
    const failed = session.tasks.filter(t => t.failed).length;
    const activeTasks = session.tasks.filter(t => t.active);
    const finished = done + failed;
    const pct = total ? Math.round((finished / total) * 100) : 0;
    const isRunning = session.running;

    let tone = 'running';
    if (!isRunning) tone = failed > 0 ? 'error' : 'done';

    const modeLabel = session.mode === 'bilingual'
      ? (isRunning ? 'LLM 实时串流' : failed > 0 ? (done > 0 ? 'LLM 翻译 · 部分失败' : 'LLM 翻译失败') : 'LLM 翻译完成')
      : (isRunning ? '单独导出 · 英文 TXT' : failed > 0 ? (done > 0 ? '单独导出 · 部分失败' : '单独导出失败') : '单独导出完成 · TXT');

    let detail = '';
    if (session.mode === 'bilingual') {
      if (activeTasks.length) {
        detail = activeTasks.slice(0, 2).map(t => t.compactSummary()).join('  |  ');
      } else if (session.mergedFilename) {
        detail = '合集文件：' + session.mergedFilename;
      } else if (done > 0) {
        const singleCount = session.tasks.filter(t => t.isIndividuallyExported()).length;
        detail = '已完成 ' + done + ' 节' + (singleCount ? ' · 已单独导出 ' + singleCount + ' 节' : ' · 可在工作台单独导出');
      }
    } else {
      if (session.mergedFilename) detail = '已保存：' + session.mergedFilename;
      else if (activeTasks.length) detail = '正在提取：' + activeTasks.map(t => t.lesson.title).join('、');
    }

    showLiveCard({
      tone,
      mode: modeLabel,
      meta: done + '/' + total + ' 节 · ' + pct + '%',
      message: session.phaseMessage || ('完成 ' + done + ' / ' + total),
      error: !isRunning && failed > 0,
      detail,
      progress: pct,
      active: isRunning
    });

    // Show per-lesson compact export list directly inside panel for standalone English TXT mode
    const liveList = el('live-list');
    if (session.mode === 'english') {
      liveList.hidden = false;
      renderStandalonePanelList();
    } else {
      liveList.hidden = true;
    }

    el('live-actions').hidden = false;
    el('reopen').hidden = false;
    el('reopen-label').textContent = session.mode === 'bilingual'
      ? (isRunning ? '查看 LLM 实时串流' : '查看翻译工作台')
      : '展开导出工作台';

    const redl = el('live-redownload');
    if (done > 0) {
      redl.hidden = false;
      el('live-redownload-label').textContent = session.mergedExported
        ? '重新导出合集'
        : ('导出已完成 (' + done + ')');
      redl.onclick = () => {
        const file = exportMergedFromSession();
        if (file) setPhase('已导出合集：' + file, false, 'done');
      };
    } else {
      redl.hidden = true;
    }

    // Update collapsed FAB live indicator
    if (isRunning) {
      setToggleBadge((session.mode === 'bilingual' ? '串流 ' : '导出 ') + done + '/' + total, 'running');
    } else if (failed > 0) {
      setToggleBadge('失败 ' + failed + ' 节', 'error');
    } else if (done > 0) {
      setToggleBadge('已导出 ' + done + ' 节', 'done');
    }
  }

  function renderStandalonePanelList() {
    if (!session || session.mode !== 'english') return;
    const list = el('live-list');
    const frag = document.createDocumentFragment();
    for (const t of session.tasks) {
      const row = document.createElement('div');
      row.className = 'mini-row';
      const left = document.createElement('div');
      left.className = 'mini-row-left';
      const title = document.createElement('span');
      title.className = 'mini-row-title';
      title.textContent = (t.index + 1) + '. ' + t.lesson.title;
      title.title = t.lesson.title;
      left.append(title);

      const right = document.createElement('div');
      right.className = 'mini-row-right';
      const badge = document.createElement('span');
      badge.className = 'mini-state';
      if (t.failed) {
        badge.dataset.k = 'error';
        badge.textContent = '失败';
        badge.title = t.errorMessage;
      } else if (t.done) {
        badge.dataset.k = 'done';
        badge.textContent = t.exportState.english ? '已单节导出' : t.exportState.merged ? '已导出' : '已提取';
      } else if (t.active) {
        badge.dataset.k = 'active';
        badge.textContent = '提取中';
      } else {
        badge.dataset.k = 'queued';
        badge.textContent = '排队';
      }
      right.append(badge);

      if (t.done) {
        const btnTxt = document.createElement('button');
        btnTxt.type = 'button';
        btnTxt.className = 'mini-dl';
        btnTxt.dataset.keepEnabled = '';
        btnTxt.textContent = 'TXT';
        btnTxt.title = '单独导出本节英文 TXT';
        btnTxt.onclick = () => t.exportEnglish();

        const btnSrt = document.createElement('button');
        btnSrt.type = 'button';
        btnSrt.className = 'mini-dl';
        btnSrt.dataset.keepEnabled = '';
        btnSrt.textContent = 'SRT';
        btnSrt.title = '单独下载本节英文 SRT';
        btnSrt.onclick = () => t.exportSrt();
        right.append(btnTxt, btnSrt);
      }

      row.append(left, right);
      frag.append(row);
    }
    list.replaceChildren(frag);
  }

  function startMonitor({mode, meta, multi, exportBaseName, openDialog}) {
    clearInterval(elapsedTimer);
    el('queue').replaceChildren();
    el('inspection').replaceChildren();

    session = {
      mode,
      multi,
      exportBaseName,
      tasks: [],
      running: true,
      mergedExported: false,
      mergedAt: '',
      mergedFilename: '',
      phaseMessage: mode === 'bilingual' ? '正在启动 LLM 实时翻译队列' : '正在批量提取英文字幕',
      phaseError: false
    };

    el('monitor-title').textContent = mode === 'bilingual' ? 'LLM 实时翻译工作台' : '字幕单独导出工作台';
    el('mon-meta').textContent = meta;
    el('queue-count').textContent = '0 节';
    el('overall-fill').style.width = '0%';
    el('overall-fill').dataset.active = 'true';
    el('overall-fill').dataset.state = 'running';
    setPhase(session.phaseMessage, false, 'active');

    const started = performance.now();
    function tick() {
      const seconds = Math.floor((performance.now() - started) / 1000);
      el('elapsed').textContent = formatDuration(seconds);
    }
    tick();
    elapsedTimer = setInterval(tick, 1000);
    if (openDialog) monitor.showModal();
  }

  function createTask(lesson, index) {
    const isBilingual = session.mode === 'bilingual';
    const detail = el('task-detail').content.firstElementChild.cloneNode(true);
    const find = selector => detail.querySelector(selector);

    // Queue card (no nested buttons — accessible sibling controls)
    const card = document.createElement('div');
    card.className = 'q-card';
    card.dataset.state = 'queued';

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'q-select';
    selectBtn.innerHTML = '<div class="q-top"><div class="q-title-row"><span class="q-idx"></span><span class="q-title"></span></div><span class="q-dot"></span></div>'
      + '<div class="q-mid"><span class="q-stage">排队中</span><span class="q-batch-mini"></span></div>';
    selectBtn.querySelector('.q-idx').textContent = String(index + 1).padStart(2, '0');
    selectBtn.querySelector('.q-title').textContent = lesson.title;

    const expRow = document.createElement('div');
    expRow.className = 'q-exp-row';
    const expBadge = document.createElement('span');
    expBadge.className = 'exp-badge';
    expBadge.dataset.exp = 'pending';
    expBadge.textContent = '待完成';

    const quickExpBtn = document.createElement('button');
    quickExpBtn.type = 'button';
    quickExpBtn.className = 'q-exp-btn';
    quickExpBtn.hidden = true;
    quickExpBtn.innerHTML = ICONS.download + '<span>单独导出</span>';

    expRow.append(expBadge, quickExpBtn);

    const qBar = document.createElement('div');
    qBar.className = 'q-bar';
    const qBarFill = document.createElement('div');
    qBarFill.className = 'q-bar-fill';
    qBar.append(qBarFill);

    card.append(selectBtn, expRow, qBar);
    el('queue').append(card);

    // Inspector references
    const qStage = selectBtn.querySelector('.q-stage');
    const qBatchMini = selectBtn.querySelector('.q-batch-mini');
    const stagePill = find('.stage-pill');
    const stageText = find('.job-stage');
    const stageDot = stagePill.querySelector('.live-dot');
    const batchEl = find('.batch');
    const batchTag = find('.batch-tag');
    const batchMiniTrack = find('.batch-mini-track');
    const batchMiniFill = find('.batch-mini-fill');
    const inspExpState = find('.insp-exp-state');
    const btnBi = find('.btn-exp-bi');
    const btnEn = find('.btn-exp-en');
    const btnSrt = find('.btn-exp-srt');
    const errBox = find('.insp-error');
    const errMsg = find('.insp-error-msg');
    const streamDeck = find('.stream-deck');
    const livePill = find('.live-pill');
    const livePillText = find('.live-pill-text');
    const streamMetrics = find('.stream-metrics');
    const thoughtPane = find('.thought-pane');
    const answerPane = find('.answer-pane');
    const thoughtEl = find('.thought');
    const answerEl = find('.answer');
    const thoughtStat = find('.thought-stat');
    const answerStat = find('.answer-stat');
    const feedEl = find('.feed');
    const feedTitle = find('.feed-title');
    const feedCount = find('.feed-count');
    const btnCopy = find('.btn-copy');

    find('.job-chapter').textContent = lesson.chapterName;
    find('.job-title').textContent = lesson.title;

    if (!isBilingual) {
      streamDeck.hidden = true;
      btnBi.hidden = true;
      feedTitle.textContent = '英文字幕原文预览';
      feedEl.dataset.empty = '等待提取英文字幕…';
    }

    // Stream deck view switcher (双栏 / 仅译文流 / 收起)
    detail.querySelectorAll('.seg-tab').forEach(tab => {
      tab.onclick = () => {
        detail.querySelectorAll('.seg-tab').forEach(t => t.setAttribute('aria-pressed', String(t === tab)));
        streamDeck.dataset.view = tab.dataset.mode;
      };
    });

    function selectCard() {
      el('queue').querySelectorAll('.q-card[data-selected="true"]').forEach(c => { c.dataset.selected = 'false'; });
      card.dataset.selected = 'true';
      el('inspection').replaceChildren(detail);
    }
    selectBtn.onclick = selectCard;
    if (index === 0) selectCard();

    // State & telemetry
    let stateKind = 'queued';
    let thoughtChars = 0, answerChars = 0;
    let streamStartedAt = 0, answerStartedAt = 0;
    let totalBatches = 0, currentBatch = 0;
    let pairCount = 0;
    let metricFrame = 0;

    const exportState = {
      bilingual: null,
      english: null,
      srt: null,
      merged: false
    };

    const task = {
      index,
      lesson,
      active: false,
      done: false,
      failed: false,
      errorMessage: '',
      englishBody: '',
      srtRaw: '',
      bilingualBody: '',
      exportState,

      isIndividuallyExported() {
        return Boolean(isBilingual ? exportState.bilingual : (exportState.english || exportState.srt));
      },

      setEnglishData(raw, cues) {
        task.srtRaw = raw;
        task.englishBody = cues.join(' ');
        btnEn.disabled = false;
        btnSrt.disabled = false;
        btnCopy.disabled = false;
        if (!isBilingual) {
          feedEl.replaceChildren();
          const frag = document.createDocumentFragment();
          cues.forEach((line, idx) => {
            const row = document.createElement('div');
            row.className = 'pair';
            const num = document.createElement('span');
            num.className = 'pair-num';
            num.textContent = String(idx + 1).padStart(2, '0');
            const body = document.createElement('div');
            body.className = 'pair-body';
            const p = document.createElement('p');
            p.className = 'pair-en';
            p.lang = 'en';
            p.textContent = line;
            body.append(p);
            row.append(num, body);
            frag.append(row);
          });
          feedEl.append(frag);
          feedCount.textContent = cues.length + ' 条字幕';
          batchEl.textContent = '已提取 ' + cues.length + ' 条英文字幕';
          qBatchMini.textContent = cues.length + ' 条';
          qBarFill.style.width = '100%';
        }
      },

      setBilingualDone(body) {
        task.bilingualBody = body;
        task.done = true;
        task.active = false;
        btnBi.disabled = false;
        btnCopy.disabled = false;
        qBarFill.style.width = '100%';
        batchMiniFill.style.width = '100%';
        batchMiniFill.dataset.done = 'true';
        task.endStream();
        livePill.dataset.live = 'done';
        livePillText.textContent = '全部批次已完成';
        livePill.querySelector('.live-dot').classList.remove('pulse');
        updateExportBadges();
      },

      setEnglishDone() {
        task.done = true;
        task.active = false;
        updateExportBadges();
      },

      markMergedExported() {
        exportState.merged = true;
        updateExportBadges();
      },

      exportBilingual() {
        if (!task.bilingualBody) return;
        download(lesson.title + ' 中英逐句对照', lesson.title + '\n\n' + task.bilingualBody);
        const prev = exportState.bilingual;
        exportState.bilingual = {count: (prev?.count || 0) + 1, at: nowStamp()};
        updateExportBadges();
        refreshExportSummary();
      },

      exportEnglish() {
        if (!task.englishBody) return;
        download(lesson.title + ' 英文原文', lesson.title + '\n\n' + task.englishBody);
        const prev = exportState.english;
        exportState.english = {count: (prev?.count || 0) + 1, at: nowStamp()};
        updateExportBadges();
        refreshExportSummary();
      },

      exportSrt() {
        if (!task.srtRaw) return;
        download(lesson.title, task.srtRaw, '.en.srt');
        const prev = exportState.srt;
        exportState.srt = {count: (prev?.count || 0) + 1, at: nowStamp()};
        updateExportBadges();
        refreshExportSummary();
      },

      phase(label, kind = 'waiting') {
        stateKind = kind;
        const isError = kind === 'error';
        const isLive = ['fetching', 'waiting', 'thinking', 'streaming', 'verifying'].includes(kind);
        card.dataset.state = kind;
        stagePill.dataset.state = kind;
        stageDot.classList.toggle('pulse', isLive);
        stageText.textContent = label;
        qStage.textContent = isError ? '失败 · 点击查看原因' : label;

        if (isError) {
          task.failed = true;
          task.active = false;
          task.errorMessage = label;
          errMsg.textContent = label;
          errBox.hidden = false;
          batchEl.textContent = totalBatches ? ('在第 ' + currentBatch + ' / ' + totalBatches + ' 批处理中断') : '字幕提取阶段中断';
          livePill.dataset.live = 'error';
          livePillText.textContent = '已中断';
          livePill.querySelector('.live-dot').classList.remove('pulse');
          if (!thoughtChars && !answerChars) {
            streamDeck.dataset.view = 'collapsed';
            detail.querySelectorAll('.seg-tab').forEach(t => t.setAttribute('aria-pressed', String(t.dataset.mode === 'collapsed')));
          }
          task.endStream();
          updateExportBadges();
        }
        if (session && session.running) refreshLiveCard();
      },

      setBatch(idx, total, segStart, segEnd, isRetry, isCached) {
        currentBatch = idx;
        totalBatches = total;
        thoughtChars = 0;
        answerChars = 0;
        streamStartedAt = 0;
        answerStartedAt = 0;
        thoughtEl.replaceChildren();
        answerEl.replaceChildren();
        thoughtStat.textContent = '0 字';
        answerStat.textContent = '0 字';
        streamMetrics.textContent = '';

        batchEl.textContent = '第 ' + idx + ' / ' + total + ' 批 · 原文片段 ' + segStart + '–' + segEnd;
        qBatchMini.textContent = idx + '/' + total + ' 批';

        if (isRetry) {
          batchTag.hidden = false;
          batchTag.textContent = '分段重译';
        } else if (isCached) {
          batchTag.hidden = false;
          batchTag.textContent = '命中缓存';
        } else {
          batchTag.hidden = true;
        }

        batchMiniTrack.hidden = false;
        const pct = Math.round(((idx - 1) / total) * 100);
        batchMiniFill.style.width = pct + '%';
        qBarFill.style.width = pct + '%';

        if (isCached) {
          streamDeck.dataset.live = 'idle';
          livePill.dataset.live = 'cached';
          livePillText.textContent = '命中缓存';
          livePill.querySelector('.live-dot').classList.remove('pulse');
        } else {
          streamDeck.dataset.live = 'idle';
          livePill.dataset.live = 'idle';
          livePillText.textContent = '等待模型首字…';
          livePill.querySelector('.live-dot').classList.add('pulse');
        }
      },

      completeBatch(idx, total) {
        const pct = Math.round((idx / total) * 100);
        batchMiniFill.style.width = pct + '%';
        qBarFill.style.width = pct + '%';
        task.endStream();
      },

      appendStream(channel, text) {
        const now = performance.now();
        if (!streamStartedAt) streamStartedAt = now;
        const pane = channel === 'thought' ? thoughtEl : answerEl;
        const follow = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 32;
        if (!pane.firstChild) pane.append(document.createTextNode(''));
        pane.firstChild.appendData(text);
        if (follow) pane.scrollTop = pane.scrollHeight;

        if (channel === 'thought') {
          thoughtChars += text.length;
          if (stateKind !== 'thinking') task.phase('模型思考中', 'thinking');
          streamDeck.dataset.live = 'thought';
          thoughtPane.dataset.live = 'true';
          answerPane.dataset.live = 'false';
          livePill.dataset.live = 'thought';
          livePillText.textContent = 'THINKING · 深度思考中';
          livePill.querySelector('.live-dot').classList.add('pulse');
        } else {
          if (!answerStartedAt) answerStartedAt = now;
          answerChars += text.length;
          if (stateKind !== 'streaming') task.phase('正在实时串流译文', 'streaming');
          streamDeck.dataset.live = 'answer';
          thoughtPane.dataset.live = 'false';
          answerPane.dataset.live = 'true';
          livePill.dataset.live = 'answer';
          livePillText.textContent = 'LIVE · 实时串流中';
          livePill.querySelector('.live-dot').classList.add('pulse');
        }
        scheduleMetricFlush();
      },

      endStream() {
        thoughtPane.dataset.live = 'false';
        answerPane.dataset.live = 'false';
        streamDeck.dataset.live = 'idle';
        flushMetrics();
      },

      beginPreviewBatch() {
        const group = document.createElement('div');
        feedEl.append(group);
        let groupPairs = 0;
        return {
          append([en, zh]) {
            groupPairs++;
            pairCount++;
            const pair = document.createElement('div');
            pair.className = 'pair';
            const num = document.createElement('span');
            num.className = 'pair-num';
            num.textContent = String(pairCount).padStart(2, '0');
            const body = document.createElement('div');
            body.className = 'pair-body';
            const pEn = document.createElement('p');
            pEn.className = 'pair-en';
            pEn.lang = 'en';
            pEn.textContent = en;
            const pZh = document.createElement('p');
            pZh.className = 'pair-zh';
            pZh.lang = 'zh-CN';
            pZh.textContent = zh;
            body.append(pEn, pZh);
            pair.append(num, body);

            const follow = feedEl.scrollHeight - feedEl.clientHeight - feedEl.scrollTop < 32;
            group.append(pair);
            if (follow) feedEl.scrollTop = feedEl.scrollHeight;
            feedCount.textContent = '已校验 ' + pairCount + ' 句';
            btnCopy.disabled = false;
          },
          remove() {
            pairCount = Math.max(0, pairCount - groupPairs);
            group.remove();
            feedCount.textContent = pairCount ? ('已校验 ' + pairCount + ' 句') : '0 句';
          }
        };
      },

      compactSummary() {
        const speed = answerStartedAt
          ? Math.round(answerChars / Math.max(0.4, (performance.now() - answerStartedAt) / 1000))
          : 0;
        const batchInfo = totalBatches ? ('第 ' + currentBatch + '/' + totalBatches + ' 批') : '';
        const speedInfo = stateKind === 'streaming' && speed > 0 ? (' · ' + speed + ' 字/秒') : '';
        return lesson.title + (batchInfo ? '（' + batchInfo + speedInfo + '）' : '');
      }
    };

    function flushMetrics() {
      metricFrame = 0;
      thoughtStat.textContent = thoughtChars.toLocaleString() + ' 字';
      const elapsedSec = answerStartedAt ? Math.max(0.3, (performance.now() - answerStartedAt) / 1000) : 0;
      const speed = elapsedSec && answerChars ? Math.round(answerChars / elapsedSec) : 0;
      answerStat.textContent = answerChars.toLocaleString() + ' 字' + (speed ? ' · ' + speed + ' 字/秒' : '');
      const totalChars = thoughtChars + answerChars;
      if (totalChars > 0) {
        const parts = [];
        if (thoughtChars) parts.push('思考 ' + thoughtChars.toLocaleString() + ' 字');
        if (answerChars) parts.push('输出 ' + answerChars.toLocaleString() + ' 字');
        if (speed) parts.push(speed + ' 字/秒');
        streamMetrics.textContent = parts.join(' · ');
      }
    }

    function scheduleMetricFlush() {
      if (metricFrame) return;
      metricFrame = requestAnimationFrame(flushMetrics);
    }

    function updateExportBadges() {
      const singleRec = isBilingual ? exportState.bilingual : (exportState.english || exportState.srt);
      const hasMerged = exportState.merged;

      if (task.failed) {
        expBadge.dataset.exp = 'error';
        expBadge.textContent = '未导出 · 失败';
        quickExpBtn.hidden = true;
        inspExpState.textContent = '导出状态：本节处理失败';
        return;
      }

      if (!task.done) {
        expBadge.dataset.exp = 'pending';
        expBadge.textContent = task.active ? (isBilingual ? '翻译中' : '提取中') : '待完成';
        quickExpBtn.hidden = true;
        const extras = [];
        if (exportState.english) extras.push('英文 TXT ' + exportState.english.at);
        if (exportState.srt) extras.push('SRT ' + exportState.srt.at);
        inspExpState.textContent = extras.length ? ('已单独导出：' + extras.join(' · ')) : '单独导出状态：等待本节完成';
        return;
      }

      quickExpBtn.hidden = false;
      if (singleRec && hasMerged) {
        expBadge.dataset.exp = 'both';
        expBadge.innerHTML = ICONS.check + '<span>已单节+合并导出</span>';
        quickExpBtn.innerHTML = ICONS.download + '<span>再次导出</span>';
      } else if (singleRec) {
        expBadge.dataset.exp = 'single';
        expBadge.innerHTML = ICONS.check + '<span>已单独导出 ' + singleRec.at + '</span>';
        quickExpBtn.innerHTML = ICONS.download + '<span>再次导出</span>';
      } else if (hasMerged) {
        expBadge.dataset.exp = 'merged';
        expBadge.innerHTML = ICONS.check + '<span>已合并导出</span>';
        quickExpBtn.innerHTML = ICONS.download + '<span>单独导出</span>';
      } else {
        expBadge.dataset.exp = 'ready';
        expBadge.textContent = '可单独导出';
        quickExpBtn.innerHTML = ICONS.download + '<span>单独导出</span>';
      }

      const history = [];
      if (exportState.bilingual) history.push('中英 TXT (' + exportState.bilingual.at + ')');
      if (exportState.english) history.push('英文 TXT (' + exportState.english.at + ')');
      if (exportState.srt) history.push('SRT (' + exportState.srt.at + ')');
      if (hasMerged) history.push('合集已导出');
      inspExpState.textContent = history.length ? ('导出记录：' + history.join(' · ')) : '本节已就绪，可随时单独导出';
    }

    quickExpBtn.onclick = () => {
      if (isBilingual) task.exportBilingual();
      else task.exportEnglish();
    };
    btnBi.onclick = () => task.exportBilingual();
    btnEn.onclick = () => task.exportEnglish();
    btnSrt.onclick = () => task.exportSrt();

    btnCopy.onclick = async () => {
      const text = isBilingual
        ? (task.bilingualBody || Array.from(feedEl.querySelectorAll('.pair'), p => p.querySelector('.pair-en').textContent + '\n' + p.querySelector('.pair-zh').textContent).join('\n\n'))
        : task.englishBody;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(lesson.title + '\n\n' + text);
        const span = btnCopy.querySelector('span');
        const old = span.textContent;
        span.textContent = '已复制';
        setTimeout(() => { span.textContent = old; }, 1600);
      } catch {
        status('剪贴板写入受限，请直接使用导出按钮保存。', true);
      }
    };

    updateExportBadges();
    session.tasks.push(task);
    el('queue-count').textContent = session.tasks.length + ' 节';
    return task;
  }

  // ======================== SETTINGS & CONTROLS ========================
  const settings = GM_getValue('translator', {});
  const parallel = el('parallel');
  for (let i = 1; i <= 8; i++) parallel.add(new Option(i + ' 节并发', String(i)));
  const savedLimit = GM_getValue('concurrency', 2);
  parallel.value = Number.isInteger(savedLimit) && savedLimit >= 1 && savedLimit <= 8 ? String(savedLimit) : '2';
  parallel.onchange = () => GM_setValue('concurrency', Number(parallel.value));

  const installURL = 'https://raw.githubusercontent.com/x2146/mooc-subtitles/main/mooc-subtitles.user.js';
  const version = GM_info.script.version;
  el('version').textContent = 'v' + version;
  el('install').href = installURL;
  el('check-update').onclick = async () => {
    const button = el('check-update'), label = el('update-status');
    button.disabled = true;
    el('install').hidden = true;
    label.textContent = '正在检查…';
    try {
      const source = await remote(installURL, {nocache: true});
      const header = source.split('// ==/UserScript==')[0];
      const latest = header.match(/^\/\/\s*@version\s+(\d+\.\d+\.\d+)\s*$/m)?.[1];
      if (!latest || !source.startsWith('// ==UserScript==')) throw Error('未读取到版本信息。');
      const current = version.split('.').map(Number);
      const difference = latest.split('.').map((n, i) => Number(n) - current[i]).find(n => n !== 0);
      el('install').hidden = !(difference > 0);
      label.textContent = difference > 0 ? '发现 v' + latest : '已是最新';
    } catch (error) { label.textContent = '检查失败 · ' + error.message; }
    finally { button.disabled = false; }
  };

  el('url').value = settings.url || '';
  el('model').value = settings.model || '';
  el('key').value = settings.key || '';
  el('stream').checked = settings.stream !== false;
  el('effort').value = settings.effort || '';
  updateModelBadge();

  el('url').addEventListener('input', () => { el('key').value = ''; updateModelBadge(); });
  el('model').addEventListener('input', updateModelBadge);
  el('stream').addEventListener('change', updateModelBadge);
  el('key-toggle').onclick = () => {
    const input = el('key');
    input.type = input.type === 'password' ? 'text' : 'password';
  };

  function config() {
    const url = endpoint(el('url').value), model = el('model').value.trim();
    if (!model) throw Error('请填写翻译模型名称。');
    return {url, model, key: el('key').value.trim(), stream: el('stream').checked, effort: el('effort').value};
  }

  function termId() {
    const url = new URL(location.href);
    const id = Number(url.searchParams.get('tid') || new URLSearchParams(url.hash.split('?')[1]).get('tid'));
    if (!Number.isSafeInteger(id) || id <= 0) throw Error('请从课程的「课件」页打开，页面地址需要包含学期 tid。');
    return id;
  }

  const chapter = () => chapters.find(c => String(c.id) === el('chapter').value);

  function updateCheckedCount() {
    const count = el('checklist').querySelectorAll('input:checked').length;
    el('checked-count').textContent = String(count);
  }

  el('check-all').onclick = () => {
    el('checklist').querySelectorAll('input').forEach(i => { i.checked = true; });
    updateCheckedCount();
  };
  el('clear-all').onclick = () => {
    el('checklist').querySelectorAll('input').forEach(i => { i.checked = false; });
    updateCheckedCount();
  };

  function showLessons() {
    const multi = el('chapter').value === 'multi';
    el('checklist-wrap').hidden = !multi;
    el('lesson-field').hidden = multi;
    const lessons = chapter()?.videos || [];
    el('lesson').replaceChildren(
      new Option('整个单元（' + lessons.length + ' 节）', 'all'),
      ...lessons.map(l => new Option(l.title, String(l.unit)))
    );
    el('srt').hidden = true;
  }

  async function load() {
    const term = termId();
    const fresh = await listChapters(term);
    if (!fresh.length) throw Error('未读取到视频目录，请确认页面已登录并刷新。');
    chapters = fresh;
    loadedTerm = term;
    const totalLessons = chapters.reduce((sum, c) => sum + c.videos.length, 0);
    el('chapter-count').textContent = '共 ' + chapters.length + ' 章 · ' + totalLessons + ' 节';
    el('chapter').replaceChildren(...chapters.map(c => new Option(c.name, String(c.id))));
    el('chapter').add(new Option('多章选择…', 'multi'));
    el('checklist').replaceChildren(...chapters.map(c => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = String(c.id);
      input.onchange = updateCheckedCount;
      const nameSpan = document.createElement('span');
      nameSpan.className = 'ch-name';
      nameSpan.textContent = c.name;
      nameSpan.title = c.name;
      const countSpan = document.createElement('span');
      countSpan.className = 'ch-count';
      countSpan.textContent = c.videos.length + ' 节';
      label.append(input, nameSpan, countSpan);
      return label;
    }));
    updateCheckedCount();
    const current = new URL(location.href).searchParams.get('chapterId');
    if (chapters.some(c => String(c.id) === current)) el('chapter').value = current;
    showLessons();
    if (!session) status('');
  }

  async function run(bilingual) {
    if (termId() !== loadedTerm || !chapters.length) { await load(); return; }
    const multi = el('chapter').value === 'multi';
    const checked = new Set(Array.from(el('checklist').querySelectorAll(':checked'), input => input.value));
    const selected = multi ? chapters.filter(c => checked.has(String(c.id))) : [chapter()];
    if (!selected.length) throw Error('请至少勾选一个章节。');
    const unit = multi ? 'all' : el('lesson').value;
    const lessons = selected.flatMap(c => c.videos.filter(l => unit === 'all' || String(l.unit) === unit)
      .map(l => ({...l, chapterName: c.name, chapterId: c.id})));
    if (!lessons.length) throw Error('当前范围内没有可提取的视频课次。');

    let llm;
    if (bilingual) {
      try { llm = config(); }
      catch (error) { el('settings').open = true; throw error; }
      el('settings').open = false;
    }

    const exportBaseName = selected.length > 1
      ? selected[0].name + ' 等 ' + selected.length + ' 章'
      : unit === 'all' ? selected[0].name : lessons[0].title;

    const meta = bilingual
      ? ('模型 ' + llm.model + (llm.stream ? ' · 实时流式' : ' · 非流式') + (llm.effort ? ' · effort: ' + llm.effort : '') + ' · 并发 ' + parallel.value + ' 节')
      : ('单独导出英文 TXT · 共 ' + lessons.length + ' 节 · 并发 ' + parallel.value + ' 节');

    startMonitor({
      mode: bilingual ? 'bilingual' : 'english',
      meta,
      multi,
      exportBaseName,
      openDialog: bilingual
    });

    const tasks = lessons.map(createTask);
    const failures = [];
    let next = 0, active = 0, complete = 0;

    function totals() {
      const queued = lessons.length - next;
      const finished = complete + failures.length;
      const pct = Math.round((finished / lessons.length) * 100);
      el('stat-done').textContent = String(complete);
      el('stat-active').textContent = String(active);
      el('stat-queued').textContent = String(queued);
      el('stat-failed').textContent = String(failures.length);
      el('stat-pct').textContent = pct + '%';
      el('chip-active').dataset.live = String(active > 0);
      el('chip-failed').dataset.has = String(failures.length > 0);
      el('overall-fill').style.width = pct + '%';
      el('overall-track').setAttribute('aria-valuenow', String(pct));
      if (session.running) {
        session.phaseMessage = bilingual
          ? ('正在实时串流翻译 · 完成 ' + complete + ' / ' + lessons.length + (active ? '（' + active + ' 节处理中）' : ''))
          : ('正在提取英文字幕 · 完成 ' + complete + ' / ' + lessons.length + (active ? '（' + active + ' 节提取中）' : ''));
        el('phase').textContent = session.phaseMessage;
      }
      refreshExportSummary();
    }

    totals();

    async function worker() {
      while (next < lessons.length) {
        const index = next++, lesson = lessons[index], task = tasks[index];
        task.active = true;
        active++;
        totals();
        try {
          task.phase('正在读取英文字幕', 'fetching');
          const {raw, cues} = await english(lesson);
          task.setEnglishData(raw, cues);
          if (bilingual) {
            const body = await translate(lesson, cues, llm, task);
            task.setBilingualDone(body);
            task.phase('翻译完成', 'done');
          } else {
            task.setEnglishDone();
            task.phase('字幕已提取', 'done');
          }
          complete++;
        } catch (error) {
          failures.push(lesson.title + '：' + error.message);
          task.phase(error.message, 'error');
        } finally {
          task.active = false;
          active--;
          totals();
        }
      }
    }

    await Promise.all(Array.from({length: Math.min(Number(parallel.value), lessons.length)}, worker));
    session.running = false;
    el('overall-fill').dataset.active = 'false';

    if (failures.length) {
      el('overall-fill').dataset.state = 'error';
      const errSummary = failures.length + ' 节失败 · ' + failures[0];
      setPhase(complete > 0 ? (errSummary + '（其余 ' + complete + ' 节可单独或合并导出）') : errSummary, true, 'error');
      refreshExportSummary();
      return;
    }

    el('overall-fill').dataset.state = 'done';
    setPhase('正在导出合并文件…', false, 'active');
    const file = exportMergedFromSession();
    setPhase('已全部完成并导出 ' + complete + ' 节 · ' + file, false, 'done');
  }

  async function action(taskFn) {
    if (busy) return;
    busy = true;
    const controls = panel.querySelectorAll('button:not([data-keep-enabled]),select,input');
    controls.forEach(control => { control.disabled = true; });
    try { await taskFn(); }
    catch (error) { status(error.message || '操作失败，请重试。', true); }
    finally { busy = false; controls.forEach(control => { control.disabled = false; }); }
  }

  function setPanelOpen(open) {
    panel.hidden = !open;
    el('toggle').setAttribute('aria-expanded', String(open));
    el('toggle-label').textContent = open ? '收起字幕' : '慕课字幕';
    if (open) action(async () => { if (loadedTerm !== termId()) await load(); });
  }

  el('toggle').onclick = () => setPanelOpen(panel.hidden);
  el('close-panel').onclick = () => setPanelOpen(false);
  el('chapter').onchange = showLessons;
  el('lesson').onchange = () => { el('srt').hidden = el('lesson').value === 'all'; };

  el('srt').onclick = () => action(async () => {
    if (termId() !== loadedTerm) { await load(); return; }
    const lesson = chapter()?.videos.find(l => String(l.unit) === el('lesson').value);
    if (!lesson) throw Error('请选择一节课。');
    showLiveCard({
      tone: 'running',
      mode: '单独导出 · 英文 SRT',
      meta: '提取中',
      message: '正在读取「' + lesson.title + '」原始英文字幕…',
      progress: 45,
      active: true
    });
    el('live-list').hidden = true;
    el('live-actions').hidden = true;

    const {raw, cues} = await english(lesson);
    const filename = download(lesson.title, raw, '.en.srt');
    const stamp = nowStamp();
    showLiveCard({
      tone: 'done',
      mode: '单独导出完成 · SRT',
      meta: stamp,
      message: '已导出英文 SRT：' + filename,
      detail: '共 ' + cues.length + ' 条时间轴字幕 · 可直接重新下载或另存为纯文本',
      progress: 100,
      active: false
    });

    // Offer instant re-download & txt export right in the standalone status card
    el('live-actions').hidden = false;
    el('reopen').hidden = true;
    const redl = el('live-redownload');
    redl.hidden = false;
    el('live-redownload-label').textContent = '重新下载 SRT';
    redl.onclick = () => {
      download(lesson.title, raw, '.en.srt');
      el('live-meta').textContent = nowStamp();
    };
    setToggleBadge('SRT 已导出', 'done');
  });

  el('reload').onclick = () => action(load);

  el('original').onclick = () => action(async () => {
    try { await run(false); }
    catch (error) {
      if (session) {
        session.running = false;
        setPhase('导出失败 · ' + error.message, true, 'error');
      }
      throw error;
    } finally {
      clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  });

  el('both').onclick = () => action(async () => {
    try { await run(true); }
    catch (error) {
      if (session) {
        session.running = false;
        setPhase('翻译失败 · ' + error.message, true, 'error');
      }
      throw error;
    } finally {
      clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  });

  el('save').onclick = () => action(() => {
    const saved = config();
    GM_setValue('translator', saved);
    updateModelBadge();
    const btn = el('save');
    const prev = btn.textContent;
    btn.textContent = '已保存 ✓';
    setTimeout(() => { btn.textContent = prev; }, 1400);
    status('翻译设置已保存（' + saved.model + '）。');
  });
})();
