/* 平江话录音 PWA（研究者版）v1.2.0
 * 合并：研究者试录版 1.0.5（稳健的麦克风启动、修改本条、录音时文字快照、分享/下载、绿联收集）
 *     ＋ 研究者版 1.1（连续录音、总进度、只导出新录音、全部未导出、示范音预留）
 * 清单：data/tasks.json（与程序分离；更换此文件即可更新清单）
 * 录音：优先 48kHz / 16bit / 单声道 PCM WAV；实际格式在界面显示并写入导出清单
 * 存储：IndexedDB（本机，库名 pg-voice，与 1.0.5 兼容），刷新或退出后可继续
 */
'use strict';
const APP_VERSION = '1.2.4';
const TASKS_URL = 'data/tasks.json';
const NAS_DEFAULT = 'https://ug.link/dxp8800plus-0fd/filemgr/collect-invite/?id=011466736dc14620a1eb0e848aa92205';
const $ = s => document.querySelector(s);

/* ---------------- IndexedDB ---------------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('pg-voice', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        const t = d.createObjectStore('takes', { keyPath: 'key' });
        t.createIndex('byGroup', ['spk', 'g']); t.createIndex('byItem', ['spk', 'id']);
        const s = d.createObjectStore('status', { keyPath: 'key' });
        s.createIndex('bySpk', 'spk'); s.createIndex('byGroup', ['spk', 'g']);
        d.createObjectStore('meta', { keyPath: 'key' });
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode = 'readonly') { return this.db.transaction(store, mode).objectStore(store); },
  req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  get(store, key) { return this.req(this.tx(store).get(key)); },
  put(store, val) { return this.req(this.tx(store, 'readwrite').put(val)); },
  del(store, key) { return this.req(this.tx(store, 'readwrite').delete(key)); },
  all(store, index, range) { const s = this.tx(store); return this.req((index ? s.index(index) : s).getAll(range)); },
};

/* ---------------- 状态 ---------------- */
const S = {
  data: null, groups: [], items: [], byGroup: {}, byId: {},
  spk: 'ZSK', hf: { on: false, sil: 1.2, gap: 0.8 }, nas: NAS_DEFAULT, dev: { mic: '', spk: '' }, proc: { agc: false, ns: false, ec: false },
  kind: 'sentence', g: null, idx: 0,
  edits: {}, status: {},
  audio: { stream: null, ctx: null, src: null, node: null, sink: null, chunks: [], rec: false, t0: 0, raf: 0, level: 0, track: null, frames: 0, mode: '', vad: null },
  playing: null, pre: null, p2i: null, last: null, busy: false, capture: null, hfTimer: 0,
};
const pad2 = n => String(n).padStart(2, '0');
const safeId = s => (s || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 16);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const stamp = () => { const d = new Date(); return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`; };
const localDay = iso => { if (!iso) return ''; const d = new Date(iso); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };

/* ---------------- 启动 ---------------- */
async function boot() {
  $('#ver').textContent = 'v' + APP_VERSION;
  if ('serviceWorker' in navigator) {
    // 有新版时：后台取新文件，取好后在不录音时自动刷新一次
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return; reloaded = true;
      const go = () => (S.audio.rec || S.busy) ? setTimeout(go, 2000) : location.reload();
      go();
    });
  }
  try { await DB.open(); } catch (e) { $('#loading').textContent = '本机存储不可用（可能是隐私模式）：' + e; return; }
  try {
    const r = await fetch(TASKS_URL, { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    S.data = await r.json();
  } catch (e) { $('#loading').textContent = '调查清单载入失败：' + e + '。请检查网络后刷新。'; return; }
  try { const r2 = await fetch('data/py2ipa.json', { cache: 'no-cache' }); if (r2.ok) S.p2i = await r2.json(); } catch (_) {}
  S.groups = S.data.groups; S.items = S.data.items;
  for (const it of S.items) { (S.byGroup[it.g] ||= []).push(it); S.byId[it.id] = it; }
  const prof = (await DB.get('meta', 'profile')) || {};
  S.spk = prof.spk || 'ZSK'; if (prof.hf) S.hf = prof.hf; if (prof.nas) S.nas = prof.nas; if (prof.dev) S.dev = prof.dev; if (prof.proc) S.proc = prof.proc;
  const oldVer = (await DB.get('meta', 'taskVersion'))?.v;
  await DB.put('meta', { key: 'taskVersion', v: S.data.version });
  $('#taskInfo').innerHTML = `调查清单：${esc(S.data.title)}　版本 ${esc(S.data.version)}<br>句子 ${S.data.counts.sentences} 条，词语 ${S.data.counts.words} 条，共 ${S.groups.length} 组` + (oldVer && oldVer !== S.data.version ? `<br><b>清单已从 ${esc(oldVer)} 更新；已录内容按编号保留。</b>` : '');
  if (navigator.storage?.persist) navigator.storage.persist().then(p => storeInfo(p)); else storeInfo(false);
  $('#loading').classList.add('hidden');
  bindUI();
  await loadStatus();
  openMain(await DB.get('meta', 'last|' + S.spk));
}
async function storeInfo(persisted) {
  let t = persisted ? '本机存储：已设为持久保存。' : '本机存储：浏览器未承诺持久保存，请定期导出。';
  if (navigator.storage?.estimate) { const e = await navigator.storage.estimate(); t += `　已用 ${(e.usage / 1048576).toFixed(1)} MB / 可用约 ${(e.quota / 1073741824).toFixed(1)} GB`; }
  $('#storeInfo').textContent = t;
}
async function saveProfile() { await DB.put('meta', { key: 'profile', spk: S.spk, hf: S.hf, nas: S.nas, dev: S.dev, proc: S.proc }); }

/* ---------------- 设置 ---------------- */
function openSetup() {
  $('#setup').classList.remove('hidden'); $('#main').classList.add('hidden');
  $('#spk').value = S.spk; $('#handsfree').checked = S.hf.on; $('#silSec').value = S.hf.sil; $('#gapSec').value = S.hf.gap; $('#nasUrl').value = S.nas;
  $('#procAGC').checked = S.proc.agc; $('#procNS').checked = S.proc.ns; $('#procEC').checked = S.proc.ec;
  listDevices();
}
async function saveSetup() {
  const spk = safeId($('#spk').value);
  if (!spk) { micStatus('请填写说话人ID，例如 ZSK（英文字母、数字、短横线）。', true); return; }
  const changed = spk !== S.spk; S.spk = spk;
  S.hf = { on: $('#handsfree').checked, sil: Math.min(4, Math.max(0.6, +$('#silSec').value || 1.2)), gap: Math.min(5, Math.max(0.3, +$('#gapSec').value || 0.8)) };
  const u = $('#nasUrl').value.trim(); S.nas = /^https:\/\//.test(u) ? u : NAS_DEFAULT;
  const dev = { mic: $('#micSel').value, spk: $('#spkSel').value }, proc = { agc: $('#procAGC').checked, ns: $('#procNS').checked, ec: $('#procEC').checked };
  if (JSON.stringify(dev) !== JSON.stringify(S.dev) || JSON.stringify(proc) !== JSON.stringify(S.proc)) { S.dev = dev; S.proc = proc; releaseMic(); }
  await saveProfile();
  if (changed) await loadStatus();
  openMain(await DB.get('meta', 'last|' + S.spk));
}
async function loadStatus() {
  S.status = {};
  for (const r of await DB.all('status', 'bySpk', S.spk)) S.status[r.id] = r;
  S.edits = (await DB.get('meta', 'edits|' + S.spk))?.items || {};
}

/* ---------------- 主界面 ---------------- */
function openMain(last) {
  $('#setup').classList.add('hidden'); $('#main').classList.remove('hidden');
  if (last && S.byGroup[last.g]) { S.kind = last.kind; S.g = last.g; }
  else { S.kind = 'sentence'; S.g = S.groups.find(g => g.kind === 'sentence').id; }
  $('#kind').value = S.kind; $('#hfQuick').checked = S.hf.on; $('#nasLink').href = S.nas;
  fillGroups(); selectGroup(S.g, last?.idx);
}
function groupDone(gid) { return (S.byGroup[gid] || []).filter(it => S.status[it.id]).length; }
function fillGroups() {
  const sel = $('#group'); sel.innerHTML = '';
  for (const g of S.groups.filter(g => g.kind === S.kind)) {
    const o = document.createElement('option'); o.value = g.id; const d = groupDone(g.id);
    o.textContent = `${d === g.count ? '✓ ' : ''}${g.typeName}｜${g.title}（${d}/${g.count}）`; sel.appendChild(o);
  }
  sel.value = S.g;
}
async function selectGroup(gid, idx) {
  if (S.busy || S.audio.rec) return;
  S.g = gid; $('#group').value = gid;
  if (idx == null) { const m = await DB.get('meta', `pos|${S.spk}|${gid}`); idx = m ? m.idx : firstTodo(gid); }
  S.idx = Math.max(0, Math.min(idx, S.byGroup[gid].length - 1));
  render();
}
function firstTodo(gid) { const a = S.byGroup[gid]; const i = a.findIndex(it => !S.status[it.id]); return i < 0 ? 0 : i; }
function original() { return S.byGroup[S.g][S.idx]; }
function effective(it) { const e = S.edits[it.id]; return e ? { ...it, t: e.t, py: e.py, ipa: e.ipa } : it; }
function cur() { return effective(original()); }
async function savePos() {
  await DB.put('meta', { key: `pos|${S.spk}|${S.g}`, idx: S.idx });
  await DB.put('meta', { key: 'last|' + S.spk, kind: S.kind, g: S.g, idx: S.idx });
}
function renderTotal() {
  let sent = 0, word = 0, skip = 0, td = 0; const today = localDay(new Date().toISOString());
  for (const s of Object.values(S.status)) {
    if (s.state === 'skip') { skip++; continue; }
    if (s.state !== 'done') continue;
    if (s.id.indexOf('WORD-') === 0) word++; else sent++;
    if (localDay(s.at) === today) td++;
  }
  $('#total').textContent = `总进度：句子 ${sent}/${S.data.counts.sentences}　词语 ${word}/${S.data.counts.words}　跳过 ${skip}　今天已录 ${td}　修改 ${Object.keys(S.edits).length}`;
}
function render() {
  const arr = S.byGroup[S.g], it = cur(), g = S.groups.find(x => x.id === S.g);
  const done = groupDone(S.g);
  $('#bar').style.width = (100 * done / arr.length) + '%';
  $('#groupMeta').textContent = `${g.typeName}｜${g.title}　已完成 ${done}/${arr.length}（含跳过）　说话人 ${S.spk}`;
  $('#itemId').textContent = it.id; $('#itemPos').textContent = `${S.idx + 1} / ${arr.length}`;
  $('#role').textContent = it.role ? '说话人：' + it.role : '';
  const ctx = g.kind === 'sentence' && /^(DIAL|STORY|OTHER|RHYME)$/.test(g.type);
  $('#prev').textContent = ctx && arr[S.idx - 1] ? '前文：' + effective(arr[S.idx - 1]).t : '';
  $('#next').textContent = ctx && arr[S.idx + 1] ? '后文：' + effective(arr[S.idx + 1]).t : '';
  $('#text').textContent = it.t || '（无汉字，照拼音读）';
  $('#py').textContent = it.py || '';
  $('#ipa').textContent = it.ipa || ''; $('#ipa').classList.toggle('hidden', !$('#showIpa').checked);
  $('#gloss').textContent = it.gloss ? '释义：' + it.gloss : '';
  const st = S.status[it.id], el = $('#state'), em = $('#editMark');
  if (S.edits[it.id]) { em.textContent = '已修改（本机）。原文：' + original().t + (st?.state === 'done' ? '；已有录音按当时文字保存，可重新录音。' : ''); em.classList.remove('hidden'); }
  else em.classList.add('hidden');
  el.className = 'state';
  if (st?.state === 'done') { el.textContent = `✓ 已录（第 ${st.take} 次，${st.dur?.toFixed(1)} 秒）`; el.classList.add('done'); }
  else if (st?.state === 'skip') { el.textContent = `↷ 已跳过：${reasonName(st.reason)}${st.note ? '（' + st.note + '）' : ''}`; el.classList.add('skip'); }
  else el.textContent = '未录';
  const locked = S.audio.rec || S.busy;
  const pk = playKey(it);
  $('#btnPlay').disabled = locked || !pk;
  $('#btnPlay').textContent = pk && pk.id !== it.id ? '▶ 试听上一条' : '▶ 试听';
  preload(pk);
  $('#btnRef').classList.toggle('hidden', !it.ref);
  if (!S.audio.rec) $('#btnRec').textContent = st?.state === 'done' ? '● 重新录音' : '● 录音';
  $('#btnPrev').disabled = locked || S.idx === 0; $('#btnNext').disabled = locked || S.idx >= arr.length - 1;
  renderTotal(); savePos();
}
const reasonName = r => ({ LATER: '以后再录', NOT_LOCAL: '平江话不这样说', TEXT_ERROR: '正文有误', OTHER: '其他', NOT_KNOWN: '不会读', NOT_UNDERSTOOD: '不理解' }[r] || r);
function move(d) { if (S.busy || S.audio.rec) return; const n = S.idx + d; if (n < 0 || n >= S.byGroup[S.g].length) return; stopPlay(); S.idx = n; render(); }
function nextTodoIdx() { const a = S.byGroup[S.g]; for (let k = 1; k <= a.length; k++) { const i = (S.idx + k) % a.length; if (!S.status[a[i].id]) return i; } return -1; }
function nextTodo() { if (S.busy || S.audio.rec) return; const i = nextTodoIdx(); if (i < 0) { alert('本组已全部完成。可以导出ZIP。'); return; } S.idx = i; render(); }


/* ---------------- 拼音→IPA（按清单里已有的对应自动换算；音位标记） ---------------- */
const PY_INI = ['zh', 'ch', 'sh', 'ng', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'z', 'c', 's', 'g', 'k', 'h', 'x'];
function sylIpa(s) {
  const T = S.p2i; if (T.syl[s]) return T.syl[s];
  let ini = '', fin = s;
  for (const i of PY_INI) if (s.startsWith(i) && s.length > i.length) { ini = i; fin = s.slice(i.length); break; }
  const I = ini ? T.ini[ini] : '';
  if (ini && I == null) return null;
  if (T.fin[fin] != null) return I + T.fin[fin];
  const m = fin.match(/^(.*?)([1-6])$/);
  if (m && T.fin0[m[1]] != null) return I + T.fin0[m[1]] + T.tone[m[2]];
  return null;
}
function py2ipa(py) {
  if (!S.p2i) return { ipa: null, bad: [] };
  const bad = [];
  const ipa = py.trim().split(/\s+/).filter(Boolean).map(tok => tok.split(/([/／])/).map(w => {
    if (w === '/' || w === '／' || !w || w === '***') return w;
    const ss = w.match(/[a-zâêô]+?(?:[1-6]|q)/g) || [];
    if (ss.join('') !== w) { bad.push(w); return '［' + w + '］'; }
    return ss.map(s => { const r = sylIpa(s); if (r == null) { bad.push(s); return '［' + s + '］'; } return r; }).join('');
  }).join('')).join(' ');
  return { ipa, bad };
}

/* ---------------- 修改本条 ---------------- */
function editCurrent() {
  if (S.busy || S.audio.rec) return;
  pauseHf();
  const orig = original(), actual = cur(), dlg = $('#editDlg'), who = S.spk;
  $('#editOriginal').textContent = '原文：' + orig.t;
  $('#editText').value = actual.t || ''; $('#editPy').value = actual.py || ''; $('#editIpa').value = actual.ipa || '';
  $('#editNote').value = S.edits[orig.id]?.note || '';
  $('#ipaWarn').textContent = '';
  $('#editPy').oninput = () => {
    if (!$('#autoIpa').checked) return;
    const r = py2ipa($('#editPy').value);
    if (r.ipa == null) { $('#ipaWarn').textContent = 'IPA 对照表未载入，请手动修改 IPA。'; return; }
    $('#editIpa').value = r.ipa;
    $('#ipaWarn').textContent = r.bad.length ? '以下拼音在清单里没有对应，IPA 里用［］标出，请手动改：' + r.bad.join('、') : '';
  };
  dlg.onclose = async () => {
    if (!['ok', 'restore'].includes(dlg.returnValue) || who !== S.spk) return;
    const updated = { ...S.edits };
    if (dlg.returnValue === 'restore') delete updated[orig.id];
    else {
      const t = $('#editText').value.trim(), py = $('#editPy').value.trim(), ipa = $('#editIpa').value.trim(), note = $('#editNote').value.trim();
      if (!t && !py) { alert('正文和拼音不能同时为空。'); return; }
      if (t === (orig.t || '') && py === (orig.py || '') && ipa === (orig.ipa || '') && !note) delete updated[orig.id];
      else updated[orig.id] = { id: orig.id, group: orig.g, original: { t: orig.t, py: orig.py, ipa: orig.ipa }, t, py, ipa, note, at: new Date().toISOString() };
    }
    try { await DB.put('meta', { key: 'edits|' + who, items: updated }); S.edits = updated; render(); }
    catch (e) { alert('保存修改失败：' + e.message); }
  };
  stopPlay(); dlg.showModal();
}

/* ---------------- 麦克风 ---------------- */
function micStatus(message, error = false) {
  for (const id of ['#micInfo', '#recordStatus']) { const e = $(id); if (e) { e.textContent = message; e.classList.toggle('error', error); } }
}
function micError(e) {
  const n = e?.name || '', m = e?.message || String(e);
  if (n === 'NotAllowedError' || n === 'SecurityError') return '麦克风权限被拒绝或网页不允许录音。安卓：Chrome 地址栏左侧“网站信息”里把麦克风设为允许；iPhone：设置→Safari→麦克风。若从微信或 ChatGPT 内嵌打开，请复制网址到浏览器。';
  if (n === 'NotFoundError' || n === 'DevicesNotFoundError') return '没有检测到麦克风，请检查设备。';
  if (n === 'NotReadableError' || n === 'TrackStartError') return '麦克风被其他应用占用或系统禁用。请关闭其他录音应用，再重试。';
  if (n === 'TimeoutError') return m;
  return '麦克风启动失败：' + n + ' ' + m + '。请使用最新版 Chrome / Safari 并检查麦克风权限。';
}
function timeout(p, ms, message, lateCleanup) {
  let expired = false, timer;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => { expired = true; const e = new Error(message); e.name = 'TimeoutError'; reject(e); }, ms);
    Promise.resolve(p).then(v => { clearTimeout(timer); if (expired) { lateCleanup?.(v); return; } resolve(v); }, e => { clearTimeout(timer); if (!expired) reject(e); });
  });
}
function cleanAudio() {
  const A = S.audio; cancelAnimationFrame(A.raf);
  try { A.node?.disconnect(); } catch (_) {}
  try { A.src?.disconnect(); A.sink?.disconnect(); } catch (_) {}
  try { A.stream?.getTracks().forEach(t => t.stop()); } catch (_) {}
  try { A.ctx?.close()?.catch(() => {}); } catch (_) {}
  Object.assign(A, { stream: null, ctx: null, src: null, node: null, sink: null, track: null, level: 0, frames: 0 });
}
async function ensureAudio() {
  const A = S.audio;
  if (A.stream && A.node && A.stream.getTracks().every(t => t.readyState === 'live') && A.ctx && A.ctx.state !== 'closed') {
    if (A.ctx.state === 'suspended') await timeout(A.ctx.resume(), 5000, '浏览器没有启动音频，请再次点击录音。');
    return;
  }
  cleanAudio();
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('此页面未提供安全的麦克风接口，请直接在浏览器中打开 HTTPS 网址。');
  const policy = document.permissionsPolicy || document.featurePolicy;
  if (policy?.allowsFeature && !policy.allowsFeature('microphone')) { const e = new Error('网页容器禁用了麦克风'); e.name = 'NotAllowedError'; throw e; }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new Error('浏览器不支持 PCM 音频，请使用 Chrome 或 Safari。');
  try {
    try { A.ctx = new AC({ sampleRate: 48000 }); } catch (_) { A.ctx = new AC(); }
    const resume = A.ctx.resume().catch(() => {});
    micStatus('正在请求麦克风权限… 请查看浏览器是否弹出“允许”。');
    const cleanStream = st => st?.getTracks().forEach(t => t.stop());
    const ask = audio => timeout(navigator.mediaDevices.getUserMedia({ audio }), 20000, '等待麦克风授权超时。请检查浏览器网站权限和系统设置中的麦克风权限。', cleanStream);
    try { A.stream = await ask(micConstraints(true)); }
    catch (e) {
      if (e.name !== 'OverconstrainedError' && e.name !== 'ConstraintNotSatisfiedError' && e.name !== 'TypeError' && e.name !== 'NotFoundError') throw e;
      if (S.dev.mic) { A.devWarn = '所选话筒未找到，已改用系统默认话筒。'; try { A.stream = await ask(micConstraints(false)); } catch (_) { A.stream = await ask(true); } }
      else A.stream = await ask(true);
    }
    A.track = A.stream.getAudioTracks()[0];
    if (!A.track) throw new Error('浏览器未返回音频轨道');
    await timeout(resume, 5000, '音频系统没有启动，请重新点击录音。');
    if (A.ctx.state === 'suspended') await timeout(A.ctx.resume(), 5000, '音频系统未启动，请点击重试。');
    try { A.src = A.ctx.createMediaStreamSource(A.stream); }
    catch (e) { await A.ctx.close(); A.ctx = new AC(); await timeout(A.ctx.resume(), 5000, '音频系统未启动，请点击重试。'); A.src = A.ctx.createMediaStreamSource(A.stream); }
    A.sink = A.ctx.createGain(); A.sink.gain.value = 0; A.sink.connect(A.ctx.destination);
    A.frames = 0; A.level = 0;
    const onChunk = ch => {
      if (!ch?.length) return;
      A.frames += ch.length;
      let sum = 0; for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
      const rms = Math.sqrt(sum / ch.length);
      A.level = Math.max(A.level * 0.85, rms);
      if (A.rec) { A.chunks.push(ch); if (A.vad) vadStep(rms, ch.length); }
    };
    function legacy() {
      if (!A.ctx.createScriptProcessor) throw new Error('当前浏览器不支持录音兼容模式');
      A.node = A.ctx.createScriptProcessor(2048, 1, 1);
      A.node.onaudioprocess = e => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
      A.mode = '兼容模式';
    }
    micStatus('已获得权限，正在连接录音组件…');
    if (A.ctx.audioWorklet && window.AudioWorkletNode) {
      try {
        await timeout(A.ctx.audioWorklet.addModule('recorder-worklet.js'), 4000, '录音组件加载超时');
        A.node = new AudioWorkletNode(A.ctx, 'pg-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        A.node.port.onmessage = e => onChunk(e.data);
        A.mode = 'AudioWorklet';
      } catch (_) { legacy(); }
    } else legacy();
    A.src.connect(A.node); A.node.connect(A.sink);
    // 有些 Android 浏览器声称支持 AudioWorklet，但实际没有送来 PCM 帧
    await new Promise(r => setTimeout(r, 450));
    if (!A.frames && A.mode === 'AudioWorklet') { A.src.disconnect(); A.node.disconnect(); A.node.port.onmessage = null; legacy(); A.src.connect(A.node); A.node.connect(A.sink); }
    for (let i = 0; i < 20 && !A.frames; i++) await new Promise(r => setTimeout(r, 100));
    if (!A.frames) throw new Error('已获得麦克风权限，但没有收到音频采样。请退出内嵌网页，用浏览器直接打开网址。');
    showFormat(); drawMeter();
  } catch (e) { cleanAudio(); throw e; }
}

/* ---------------- 话筒与音响 ---------------- */
async function listDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) { $('#devHint').textContent = '本浏览器不能列出设备，使用系统默认话筒。'; return; }
  let ds = [];
  try { ds = await navigator.mediaDevices.enumerateDevices(); } catch (_) {}
  const fill = (sel, kind, cur, noun) => {
    const list = ds.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    sel.innerHTML = '<option value="">系统默认</option>' + list.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || noun + ' ' + (i + 1))}</option>`).join('');
    if (cur && !list.some(d => d.deviceId === cur)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(cur)}">（上次选择的设备，现在未连接）</option>`);
    sel.value = cur || '';
    return list;
  };
  const mics = fill($('#micSel'), 'audioinput', S.dev.mic, '话筒');
  const canSink = 'setSinkId' in HTMLMediaElement.prototype;
  fill($('#spkSel'), 'audiooutput', S.dev.spk, '音响');
  $('#spkSel').disabled = !canSink;
  const noLabel = mics.length && !mics[0].label;
  $('#devHint').textContent = (noLabel ? '请先点“测试麦克风”并允许权限，才能显示设备名称。' : `找到话筒 ${mics.length} 个。`) +
    (canSink ? '' : ' 本浏览器不能在网页里选音响（iPhone 请在控制中心切换输出；安卓按系统设置）。') + ' 改完请点“保存”。';
}
function micConstraints(withDevice) {
  const c = { channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 }, echoCancellation: S.proc.ec, noiseSuppression: S.proc.ns, autoGainControl: S.proc.agc };
  if (withDevice && S.dev.mic) c.deviceId = { exact: S.dev.mic };
  return c;
}
function levelCheck(pcm) {
  let peak = 0, sum = 0, clip = 0;
  for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; sum += v * v; if (v > 0.98) clip++; }
  const rms = Math.sqrt(sum / Math.max(1, pcm.length));
  if (clip > pcm.length * 0.0005 || peak >= 0.999) return { warn: '声音过大，有破音。请离话筒远一点或调低话筒音量后重录。', peak, rms };
  if (peak < 0.08) return { warn: '声音很小。请靠近话筒、换话筒，或在设置里开“自动增益”后重录。', peak, rms };
  return { warn: '', peak, rms };
}
async function testMic() {
  if (S.busy || S.audio.rec) return;
  S.busy = true; $('#btnMicTest').disabled = true; $('#btnSaveSetup').disabled = true;
  micStatus('正在启动麦克风…');
  try {
    await ensureAudio();
    const A = S.audio; let peak = 0;
    micStatus('麦克风已连接。请说一句话，正在检测音量（3秒）…');
    for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 100)); peak = Math.max(peak, A.level); $('#micTestBar').style.width = Math.min(100, A.level * 400) + '%'; }
    listDevices();
    micStatus((A.devWarn ? A.devWarn + ' ' : '') + (peak > 0.003 ? '麦克风测试成功，已检测到声音。' : '麦克风已连接，但声音很小，请检查是否静音。') + ' ' + fmtText() + '（' + A.mode + '）');
  } catch (e) { micStatus(micError(e), true); }
  finally { S.busy = false; $('#btnMicTest').disabled = false; $('#btnSaveSetup').disabled = false; cleanAudio(); $('#micTestBar').style.width = '0%'; }
}
function fmtText() {
  const A = S.audio; if (!A.ctx) return '';
  const st = A.track?.getSettings ? A.track.getSettings() : {};
  const yn = v => v == null ? '未报告' : v ? '开' : '关';
  return `实际录音格式：${A.ctx.sampleRate} Hz · 16 bit · 单声道 · PCM WAV` + (A.ctx.sampleRate === 48000 ? '' : '（本机不支持48kHz，已按设备采样率录音）') +
    `　话筒：${esc(A.track?.label || '默认')}，${st.sampleRate ? st.sampleRate + ' Hz' : '采样率未报告'}，回声消除 ${yn(st.echoCancellation)}，降噪 ${yn(st.noiseSuppression)}，自动增益 ${yn(st.autoGainControl)}`;
}
function showFormat() { $('#fmt').textContent = fmtText() + (S.audio.mode ? '（' + S.audio.mode + '）' : ''); }
function drawMeter() {
  const c = $('#meter'), g = c.getContext('2d'), A = S.audio;
  cancelAnimationFrame(A.raf);
  const loop = () => {
    const w = c.width, h = c.height; g.clearRect(0, 0, w, h);
    const v = Math.min(1, A.level * 4); g.fillStyle = v > 0.9 ? '#c62828' : A.rec ? '#2e7d32' : '#9bb7d4'; g.fillRect(0, 0, w * v, h);
    if (A.vad && A.vad.thr) { g.fillStyle = '#333'; g.fillRect(Math.min(w - 2, w * Math.min(1, A.vad.thr * 4)), 0, 2, h); }
    if (A.rec) $('#timer').textContent = ((performance.now() - A.t0) / 1000).toFixed(1) + ' s';
    A.raf = requestAnimationFrame(loop);
  };
  loop();
}
function releaseMic() { if (!S.audio.rec && !S.busy) cleanAudio(); }
function lockRecording(locked) {
  for (const b of ['#btnMenu', '#kind', '#group', '#q', '#btnSearch', '#btnPrev', '#btnNext', '#btnSkip', '#btnNextTodo', '#btnPlay', '#btnExport', '#btnShareZip', '#btnEdit']) $(b).disabled = locked;
  $('#results').style.pointerEvents = locked ? 'none' : '';
  if (!locked) render();
}

/* ---------------- 连续录音：能量检测 ---------------- */
function vadStep(rms, n) {
  const A = S.audio, V = A.vad, sr = A.ctx.sampleRate;
  V.samples += n; const t = V.samples / sr;
  if (t <= 0.3) { V.noise.push(rms); return; }
  if (!V.thr) { const a = V.noise.slice().sort((x, y) => x - y); const med = a[Math.floor(a.length / 2)] || 0.001; V.thr = Math.max(med * 3.5, 0.012); }
  if (rms > V.thr) {
    V.loud += n / sr; V.quiet = 0;
    if (!V.speech && V.loud >= 0.12) { V.speech = true; V.speechStart = Math.max(0, t - V.loud); setHf('正在录音…说完停顿即自动保存'); }
  } else {
    V.loud = Math.max(0, V.loud - n / sr / 2);
    if (V.speech) { if (!V.quiet) V.quietStart = t - n / sr; V.quiet += n / sr; if (V.quiet >= S.hf.sil && !V.done) { V.done = true; V.endAt = V.quietStart; setTimeout(() => stopRec(true), 0); } }
  }
  if (!V.speech && t > 8 && !V.done) { V.done = true; setTimeout(() => stopRec(true, true), 0); }
  if (t > 45 && !V.done) { V.done = true; setTimeout(() => stopRec(true), 0); }
}
function setHf(msg) { const e = $('#hfState'); e.textContent = msg || ''; e.classList.toggle('hidden', !msg); }
function pauseHf(msg) { if (S.hfTimer) { clearTimeout(S.hfTimer); S.hfTimer = 0; setHf(msg || ''); } }

/* ---------------- 录音 ---------------- */
async function toggleRec() {
  const A = S.audio;
  if (S.busy) return;
  if (A.rec) return stopRec(false);
  pauseHf();
  S.busy = true; lockRecording(true); $('#btnRec').disabled = true;
  stopPlay();
  micStatus('正在启动麦克风，请稍候…');
  try {
    await ensureAudio();
    S.capture = { item: { ...cur() }, spk: S.spk, g: S.g, idx: S.idx };
    A.vad = S.hf.on ? { noise: [], thr: 0, loud: 0, quiet: 0, speech: false, samples: 0, done: false } : null;
    A.chunks = []; A.rec = true; A.t0 = performance.now();
    $('#btnRec').textContent = '■ 停止'; $('#btnRec').classList.add('recording');
    if (A.vad) setHf('测噪声…请稍候再说'); else setHf('');
    micStatus(A.vad ? '连续录音中：说完停顿即自动保存；按“停止”或空格可暂停。' : '正在录音，点击停止后自动保存。');
  } catch (e) { micStatus(micError(e), true); }
  finally { S.busy = false; $('#btnRec').disabled = false; if (!A.rec) { releaseMic(); lockRecording(false); } }
}
async function stopRec(auto = false, noSpeech = false) {
  const A = S.audio; if (!A.rec || S.busy) return;
  S.busy = true; A.rec = false; const V = A.vad; A.vad = null; $('#btnRec').disabled = true;
  $('#btnRec').classList.remove('recording');
  const capture = S.capture; let continueHf = false;
  try {
    let n = 0; for (const c of A.chunks) n += c.length;
    let pcm = new Float32Array(n); let o = 0; for (const c of A.chunks) { pcm.set(c, o); o += c.length; }
    A.chunks = [];
    const sr = A.ctx.sampleRate;
    if (noSpeech) { setHf('8秒内没有听到声音，连续录音已暂停。按“录音”继续。'); micStatus(''); return; }
    if (auto && V && V.speech) {       // 保留说话前后各约0.3秒
      const a = Math.max(0, Math.floor((V.speechStart - 0.3) * sr));
      const b = Math.min(pcm.length, Math.ceil(((V.endAt || pcm.length / sr) + 0.3) * sr));
      pcm = pcm.slice(a, b);
    }
    const dur = pcm.length / sr;
    if (dur < 0.3) { micStatus('录音太短，请重录。', true); setHf(''); return; }
    const wav = PGWav.encodeWav(pcm, sr);
    const it = capture.item, spk = capture.spk;
    const prev = await DB.all('takes', 'byItem', [spk, it.id]);
    const take = prev.reduce((m, t) => Math.max(m, t.take), 0) + 1;
    const st = A.track?.getSettings ? A.track.getSettings() : {};
    const rec = { key: spk + '|' + it.id + '|' + take, spk, id: it.id, g: it.g, take, wav: wav.buffer, sr, bits: 16, ch: 1, dur, at: new Date().toISOString(), exported: false, auto: !!auto,
      prompt: { t: it.t, py: it.py, ipa: it.ipa, taskVersion: S.data.version },
      level: (l => ({ peak: +l.peak.toFixed(4), rms: +l.rms.toFixed(4), warn: l.warn || null }))(levelCheck(pcm)), mic: { label: A.track?.label || null, deviceId: st.deviceId || null, sampleRate: st.sampleRate || null, echoCancellation: st.echoCancellation ?? null, noiseSuppression: st.noiseSuppression ?? null, autoGainControl: st.autoGainControl ?? null } };
    const status = { key: spk + '|' + it.id, spk, id: it.id, g: it.g, state: 'done', take, dur, sr, at: rec.at };
    await new Promise((resolve, reject) => { const tx = DB.db.transaction(['takes', 'status'], 'readwrite'); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); tx.objectStore('takes').put(rec); tx.objectStore('status').put(status); });
    S.status[it.id] = status; S.last = { id: it.id, take };
    const lv = rec.level;
    micStatus('录音已保存：' + it.id + '，第 ' + take + ' 次。' + (lv.warn ? ' ⚠ ' + lv.warn : ''), !!lv.warn);
    if (lv.warn && S.hf.on && auto) { auto = false; setHf('⚠ ' + lv.warn + ' 连续录音已暂停。'); }
    $('#timer').textContent = dur.toFixed(1) + ' s';
    fillGroups();
    if (S.hf.on && auto) {
      const i = nextTodoIdx();
      if (i < 0) setHf('本组已全部录完。');
      else { S.idx = i; continueHf = true; }
    } else if (!lv.warn) { setHf(''); if ($('#autoNext').checked && S.idx < S.byGroup[S.g].length - 1) S.idx++; }
  } catch (e) { micStatus('录音保存失败，请重录或检查存储空间：' + e.message, true); }
  finally {
    S.capture = null; S.busy = false; $('#btnRec').disabled = false; lockRecording(false);
    if (document.hidden) releaseMic();
    if (continueHf) {
      setHf(`已保存。${S.hf.gap} 秒后录下一条…（按空格或“停止”可暂停）`);
      $('#btnRec').textContent = '■ 停止';
      S.hfTimer = setTimeout(() => { S.hfTimer = 0; if (!document.hidden && S.hf.on && !S.audio.rec && !document.querySelector('dialog[open]')) toggleRec(); else { setHf(''); render(); } }, S.hf.gap * 1000);
    }
  }
}
// 试听：本条已录则放本条；否则放刚保存的上一条（连续录音时有用）。
// 录音数据先在画面切换时读好，点击时同步播放（iPhone 需要在点击当下开始播放）。
function playKey(it) {
  const st = S.status[it.id];
  if (st?.state === 'done') return { id: it.id, take: st.take };
  if (S.last && S.status[S.last.id]?.state === 'done') return S.last;
  return null;
}
async function preload(k) {
  const key = k ? `${S.spk}|${k.id}|${k.take}` : '';
  if (S.pre?.key === key) return;
  if (S.pre?.url) URL.revokeObjectURL(S.pre.url);
  S.pre = { key, url: null };
  if (!k) return;
  const t = await DB.get('takes', key);
  if (S.pre.key !== key || !t) return;
  S.pre.url = URL.createObjectURL(new Blob([t.wav], { type: 'audio/wav' }));
}
async function play() {
  if (S.audio.rec || S.busy) return;
  pauseHf();
  const k = playKey(cur()); if (!k) return;
  const key = `${S.spk}|${k.id}|${k.take}`;
  if (S.pre?.key !== key || !S.pre.url) await preload(k);
  if (!S.pre?.url) { micStatus('找不到这条录音。', true); return; }
  stopPlay();
  cleanAudio();   // 先关麦克风：iPhone 开着麦克风时声音会很小或从听筒出
  const a = new Audio(S.pre.url); S.playing = a;
  if (S.dev.spk && a.setSinkId) a.setSinkId(S.dev.spk).catch(() => {});
  a.play().then(() => micStatus('正在试听：' + k.id + ' 第 ' + k.take + ' 次')).catch(e => micStatus('无法播放：' + (e.message || e.name) + '。请把手机静音开关关掉、调大音量后再试。', true));
}
function playRef() { const it = cur(); if (!it.ref) return; stopPlay(); const a = new Audio(it.ref); S.playing = a; a.play(); }
function stopPlay() { if (S.playing) { S.playing.pause(); S.playing = null; } }

/* ---------------- 跳过 ---------------- */
function skip() {
  if (S.busy || S.audio.rec) return;
  pauseHf();
  const d = $('#skipDlg'); $('#skipNote').value = '';
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const it = cur(), reason = d.querySelector('input[name=r]:checked').value, note = $('#skipNote').value.trim();
    const old = S.status[it.id];
    const s = { key: `${S.spk}|${it.id}`, spk: S.spk, id: it.id, g: it.g, state: 'skip', reason, note, take: old?.take || 0, at: new Date().toISOString() };
    await DB.put('status', s); S.status[it.id] = s; fillGroups();
    if (S.idx < S.byGroup[S.g].length - 1) S.idx++; render();
  };
  d.showModal ? d.showModal() : (d.returnValue = confirm('跳过此条？') ? 'ok' : 'cancel', d.onclose());
}

/* ---------------- 搜索 ---------------- */
function search() {
  const q = $('#q').value.trim(), box = $('#results');
  if (!q) { box.classList.add('hidden'); return; }
  const Q = q.toUpperCase();
  const hits = S.items.filter(it => it.id.toUpperCase().includes(Q) || (it.t && it.t.includes(q)) || (S.edits[it.id]?.t || '').includes(q)).slice(0, 60);
  box.innerHTML = hits.length ? hits.map(it => `<div data-id="${esc(it.id)}"><span class="mono">${esc(it.id)}</span>　${esc(effective(it).t)}${S.status[it.id] ? '　✓' : ''}</div>`).join('') : '<div>没有找到</div>';
  box.classList.remove('hidden');
}
function jump(id) {
  if (S.busy || S.audio.rec) return;
  const it = S.byId[id]; if (!it) return;
  pauseHf();
  const g = S.groups.find(x => x.id === it.g);
  S.kind = g.kind; $('#kind').value = S.kind; S.g = it.g; fillGroups();
  selectGroup(it.g, S.byGroup[it.g].indexOf(it));
  $('#results').classList.add('hidden'); $('#q').value = '';
}

/* ---------------- 导出 ---------------- */
const CSV = rows => '\ufeff' + rows.map(r => r.map(v => { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',')).join('\r\n');
const HEAD = ['文件名', '语料ID', '组', '组内序号', '朗读正文（录音时）', '平江拼音', 'IPA', '录音次数', '状态', '跳过原因', '备注', '采样率Hz', '位深bit', '声道', '时长秒', '录音时间', '说话人ID', '自动停止', '话筒', '峰值', '音量提示'];
const EDIT_HEAD = ['语料ID', '组', '原文', '修改正文', '原拼音', '修改拼音', '原IPA', '修改IPA', '理由', '修改时间'];
const editRows = list => list.map(e => [e.id, e.group, e.original.t, e.t, e.original.py, e.py, e.original.ipa, e.ipa, e.note, e.at]);
async function collectGroup(gid, onlyNew, allTakes, prefix) {
  const items = S.byGroup[gid], takes = await DB.all('takes', 'byGroup', [S.spk, gid]);
  const files = [], rows = [], man = [], used = [];
  for (const it of items) {
    const st = S.status[it.id];
    let use = takes.filter(t => t.id === it.id).sort((a, b) => a.take - b.take);
    if (!allTakes) use = use.filter(t => t.take === st?.take);
    if (onlyNew) use = use.filter(t => !t.exported);
    for (const t of use) {
      const name = `${S.spk}_${it.id}_${pad2(t.take)}.wav`, isCur = t.take === st?.take, sp = t.prompt || it;
      files.push({ name: prefix + 'wav/' + name, data: new Uint8Array(t.wav) }); used.push(t);
      rows.push([name, it.id, gid, it.n, sp.t, sp.py, sp.ipa, t.take, isCur ? '采用' : '旧录次', '', '', t.sr, 16, 1, t.dur.toFixed(3), t.at, S.spk, t.auto ? '是' : '否', t.mic?.label || '', t.level?.peak ?? '', t.level?.warn || '']);
      man.push({ file: name, id: it.id, group: gid, n: it.n, text: sp.t, pinyin: sp.py, ipa: sp.ipa, promptVersion: t.prompt?.taskVersion || null, take: t.take, current: isCur, sampleRate: t.sr, bits: 16, channels: 1, duration: +t.dur.toFixed(3), recordedAt: t.at, autoStopped: !!t.auto, level: t.level || null, mic: t.mic });
    }
    if (st?.state === 'skip' && (!onlyNew || !st.exported)) {
      rows.push(['', it.id, gid, it.n, effective(it).t, effective(it).py, effective(it).ipa, '', '跳过', reasonName(st.reason), st.note || '', '', '', '', '', st.at, S.spk, '']);
      man.push({ id: it.id, group: gid, n: it.n, text: effective(it).t, skipped: true, reason: st.reason, note: st.note || '' }); used.push(st);
    }
  }
  const corrections = items.filter(it => S.edits[it.id]).map(it => S.edits[it.id]);
  return { files, rows, man, used, items, corrections };
}
function infoFor(gids, counts) {
  return { app: 'pg-voice ' + APP_VERSION, taskVersion: S.data.version, groups: gids, speaker: S.spk, exportedAt: new Date().toISOString(),
    naming: '说话人ID_语料ID_录音次数.wav', format: '16 bit 单声道 PCM WAV（采样率见各文件）', userAgent: navigator.userAgent, counts };
}
async function markExported(used) { for (const u of used) { u.exported = true; await DB.put(u.wav ? 'takes' : 'status', u); } }
async function deliver(blob, fname, share) {
  const file = new File([blob], fname, { type: 'application/zip' });
  if (share && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: fname }); return true; } catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fname; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  return true;
}
async function exportGroup(share = false) {
  pauseHf();
  const gid = S.g, g = S.groups.find(x => x.id === gid), enc = new TextEncoder();
  const c = await collectGroup(gid, $('#onlyNew').checked, $('#allTakes').checked, '');
  if (!c.man.length && !c.corrections.length) { alert($('#onlyNew').checked ? '本组没有新的录音、修改或跳过记录（可取消“只导出新录音”）。' : '本组还没有录音、修改或跳过记录。'); return; }
  const text = [`# ${g.typeName}｜${g.title}（${gid}）`, `# 清单版本 ${S.data.version}`, '序号\t编号\t朗读正文\t平江拼音\tIPA', ...c.items.map(it => `${it.n}\t${it.id}\t${it.t}\t${it.py}\t${it.ipa}`)].join('\n');
  const info = infoFor([gid], { files: c.files.length, skipped: c.man.filter(m => m.skipped).length, corrections: c.corrections.length });
  const files = c.files.concat([
    { name: '录音清单.csv', data: enc.encode(CSV([HEAD, ...c.rows])) },
    { name: 'manifest.json', data: enc.encode(JSON.stringify({ info, items: c.man }, null, 1)) },
    { name: '例句修改记录.csv', data: enc.encode(CSV([EDIT_HEAD, ...editRows(c.corrections)])) },
    { name: '例句修改记录.json', data: enc.encode(JSON.stringify({ taskVersion: S.data.version, speaker: S.spk, corrections: c.corrections }, null, 1)) },
    { name: '调查正文.txt', data: enc.encode(text) },
    { name: '录音信息.json', data: enc.encode(JSON.stringify(info, null, 1)) }]);
  const blob = PGZip.makeZip(files), fname = `${S.spk}_${gid}_${stamp()}.zip`;
  $('#exportInfo').textContent = `已生成 ${fname}（${(blob.size / 1048576).toFixed(1)} MB，录音 ${info.counts.files} 个，跳过 ${info.counts.skipped} 条，修改 ${info.counts.corrections} 条）`;
  if (await deliver(blob, fname, share)) await markExported(c.used);
}
async function exportAllNew() {
  const enc = new TextEncoder(); let files = [], rows = [], man = [], used = [], gids = [];
  for (const g of S.groups) {
    const c = await collectGroup(g.id, true, false, g.id + '/');
    if (!c.man.length) continue;
    gids.push(g.id); files = files.concat(c.files); rows = rows.concat(c.rows); man = man.concat(c.man); used = used.concat(c.used);
  }
  const corr = Object.values(S.edits);
  if (!man.length && !corr.length) { alert('没有未导出的录音或修改。'); return; }
  const info = infoFor(gids, { files: files.length, skipped: man.filter(m => m.skipped).length, corrections: corr.length });
  files.push({ name: '录音清单.csv', data: enc.encode(CSV([HEAD, ...rows])) }, { name: 'manifest.json', data: enc.encode(JSON.stringify({ info, items: man }, null, 1)) },
    { name: '例句修改记录.csv', data: enc.encode(CSV([EDIT_HEAD, ...editRows(corr)])) }, { name: '录音信息.json', data: enc.encode(JSON.stringify(info, null, 1)) });
  const blob = PGZip.makeZip(files), fname = `${S.spk}_新录音_${stamp()}.zip`;
  micStatus(`已生成 ${fname}（${(blob.size / 1048576).toFixed(1)} MB，${gids.length} 组，录音 ${info.counts.files} 个，修改 ${corr.length} 条）`);
  if (await deliver(blob, fname, false)) await markExported(used);
}
async function exportProgress() {
  const st = await DB.all('status', 'bySpk', S.spk);
  const blob = new Blob([JSON.stringify({ app: APP_VERSION, taskVersion: S.data.version, speaker: S.spk, exportedAt: new Date().toISOString(), status: st, corrections: Object.values(S.edits) }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${S.spk}_进度_${stamp()}.json`; a.click();
}
async function deleteGroup() {
  if (!S.g) return;
  if (!confirm(`删除说话人 ${S.spk} 在本组（${S.g}）的全部录音和跳过记录？此操作不能恢复。请先导出并确认绿联已收到。`)) return;
  if (prompt('请输入组编号以确认删除：' + S.g) !== S.g) return;
  for (const t of await DB.all('takes', 'byGroup', [S.spk, S.g])) await DB.del('takes', t.key);
  for (const s of await DB.all('status', 'byGroup', [S.spk, S.g])) { await DB.del('status', s.key); delete S.status[s.id]; }
  alert('已删除。'); fillGroups(); render();
}

/* ---------------- 绑定 ---------------- */
function bindUI() {
  $('#btnMenu').onclick = () => { if (S.audio.rec || S.busy) return; pauseHf(); $('#setup').classList.contains('hidden') ? openSetup() : openMain({ kind: S.kind, g: S.g, idx: S.idx }); };
  $('#btnSaveSetup').onclick = async () => { try { await saveSetup(); } catch (e) { micStatus('无法保存设置：' + e.message, true); } };
  $('#btnMicTest').onclick = testMic; $('#btnDevices').onclick = listDevices;
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!$('#setup').classList.contains('hidden')) listDevices(); });
  $('#kind').onchange = () => { pauseHf(); S.kind = $('#kind').value; S.g = S.groups.find(g => g.kind === S.kind).id; fillGroups(); selectGroup($('#group').value); };
  $('#group').onchange = () => { pauseHf(); selectGroup($('#group').value); };
  $('#btnEdit').onclick = editCurrent; $('#btnRec').onclick = () => { if (S.hfTimer) { pauseHf('连续录音已暂停。'); render(); return; } toggleRec(); };
  $('#btnPlay').onclick = play; $('#btnRef').onclick = playRef;
  $('#btnPrev').onclick = () => { pauseHf(); move(-1); }; $('#btnNext').onclick = () => { pauseHf(); move(1); }; $('#btnNextTodo').onclick = () => { pauseHf(); nextTodo(); }; $('#btnSkip').onclick = skip;
  $('#showIpa').onchange = () => $('#ipa').classList.toggle('hidden', !$('#showIpa').checked);
  $('#hfQuick').onchange = async () => { S.hf.on = $('#hfQuick').checked; await saveProfile(); if (!S.hf.on) pauseHf(); };
  $('#btnSearch').onclick = search; $('#q').onkeydown = e => { if (e.key === 'Enter') search(); };
  $('#results').onclick = e => { const d = e.target.closest('[data-id]'); if (d) jump(d.dataset.id); };
  $('#btnExport').onclick = () => exportGroup(false).catch(e => { $('#exportInfo').textContent = '导出失败：' + e.message; });
  $('#btnShareZip').onclick = () => exportGroup(true).catch(e => { $('#exportInfo').textContent = '分享失败：' + e.message; });
  $('#btnExportAllNew').onclick = () => exportAllNew().catch(e => micStatus('导出失败：' + e.message, true));
  $('#btnExportAll').onclick = exportProgress; $('#btnDeleteGroup').onclick = deleteGroup;
  document.addEventListener('keydown', e => {
    if ($('#main').classList.contains('hidden') || document.querySelector('dialog[open]') || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); if (S.hfTimer) { pauseHf('连续录音已暂停。'); render(); return; } toggleRec(); }
    else if (e.key === 'ArrowRight' && !S.audio.rec) { pauseHf(); move(1); }
    else if (e.key === 'ArrowLeft' && !S.audio.rec) { pauseHf(); move(-1); }
    else if ((e.key === 'p' || e.key === 'P') && !S.audio.rec) play();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { pauseHf(); if (S.audio.rec) stopRec(false); setTimeout(releaseMic, 500); } });
  window.addEventListener('beforeunload', e => { if (S.audio.rec || S.busy) { e.preventDefault(); e.returnValue = ''; } });
}
boot().catch(e => { $('#loading').classList.remove('hidden'); $('#loading').textContent = '启动失败：' + e.message + '。请刷新或用浏览器直接打开网页。'; });
