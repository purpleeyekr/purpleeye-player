/** 해설 제작 도구의 화면. 멈춤·해설·재개의 판단은 재생기(player/)의 코드를 그대로 쓴다. */
import { validateTrack, resolveTrackUrls, formatClock, formatSpoken } from './player/track.js';
import { PlayerController } from './player/controller.js';
import { Chime } from './player/chime.js';
import { Mode } from './player/machine.js';
import { YouTubeVideo } from './youtube-video.js';
import { NarrationPlayer } from './narration-player.js';
import { findPauses, waveform, snap } from './analyze.js';
import { readSound, readStrip, openSheets } from './media-read.js';
import { CRITERIA, AiError, estimateCost, findCues, toCues } from './ai.js';
import * as P from './project.js';

const $ = (id) => document.getElementById(id);
const STEPS = { upload: '강의 올리기', make: '해설 만들기', play: '재생해 확인하기' };
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4];
const YOUTUBE_MAX_RATE = 2;
const STRIP_COUNT = 16;

let project = null;
let video = null;
let controller = null;
let step = 'upload';
let asking = null; // AI에게 묻는 중이면 그만두게 하는 AbortController
let selected = null; // 고르고 있는 해설 (project.cues의 한 항목)
let opening = 0; // 강의를 새로 열 때마다 오르는 번호. 앞 강의의 늦은 결과를 버린다
const chime = new Chime();
const narration = new NarrationPlayer((no) => P.toLines(project.cues[Number(no) - 1].text));

const el = (tag, className, text) => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
};
const problem = (text) => {
  $('problem').textContent = text;
};
const say = (text) => {
  $('answer').textContent = '';
  if (text) setTimeout(() => { $('answer').textContent = text; }, 50); // 같은 말도 다시 읽히게
};
const isOff = (b) => b.getAttribute('aria-disabled') === 'true';
const setOff = (b, off) => b.setAttribute('aria-disabled', String(off));

// ---------- 단계 ----------

function go(next) {
  if (next !== 'upload' && !project) return;
  narration.pause();
  if (video && !video.paused) video.pause();
  if (controller) {
    controller.destroy();
    controller = null;
  }
  step = next;
  document.body.dataset.step = step;
  document.body.dataset.mode = '';
  $('upload').hidden = step !== 'upload';
  $('work').hidden = step === 'upload';
  for (const b of document.querySelectorAll('nav button')) {
    b.disabled = b.dataset.step !== 'upload' && !project;
    if (b.dataset.step === step) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  }
  $('title').textContent = step === 'upload' ? STEPS.upload : `${STEPS[step]}: ${project.name}`;
  document.title = `${STEPS[step]} | 퍼플아이 해설 제작 도구`;
  $('title').focus({ preventScroll: true });
  window.scrollTo(0, 0);
  problem('');
  say('');
  if (step === 'play') startPlayback();
  if (step !== 'upload') renderAll();
}

// ---------- 강의 열기 ----------

function mount(makeVideo) {
  narration.pause();
  if (controller) controller.destroy();
  controller = null;
  if (video && video.destroy) video.destroy();
  $('stage').replaceChildren();
  $('strip').replaceChildren();
  video = makeVideo();
  for (const type of ['loadedmetadata', 'timeupdate', 'seeked']) video.addEventListener(type, syncTime);
  for (const type of ['play', 'playing', 'pause', 'ended']) video.addEventListener(type, renderTransport);
  video.addEventListener('error', () => problem('강의 영상을 읽지 못했습니다. 파일 형식이나 인터넷 연결을 확인해 주세요.'));
  video.addEventListener('adstart', () => say('유튜브 광고가 나오고 있습니다. 광고가 끝나면 강의가 시작됩니다.'));
  video.addEventListener('adend', () => say(''));
}

async function openExample() {
  opening += 1;
  const mine = opening;
  problem('');
  const get = async (path) => {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`${path} ${res.status}`);
    return res.json();
  };
  try {
    const [track, analysis] = await Promise.all([get('track/track.json'), get('example/analysis.json')]);
    if (mine !== opening) return;
    release();
    project = {
      kind: 'example',
      name: track.title,
      videoRef: track.video.src,
      videoUrl: track.video.src,
      duration: track.video.duration_sec,
      loudness: track.video.loudness,
      narrationLufs: track.narration_audio.integrated_lufs,
      wave: analysis.wave,
      pauses: analysis.pauses.map(([start, end]) => ({ start, end })),
      subs: [],
      sound: 'done',
      cues: track.cues.map((c) => {
        const text = c.narration_display.join('\n');
        return { pause: c.pause_at_sec, text, voicedText: text, audioUrl: new URL(`track/${c.audio_file}`, location.href).href, audioName: c.audio_file };
      }),
    };
    selected = project.cues[0];
    mount(() => {
      const holder = el('div');
      $('stage').append(holder);
      return new YouTubeVideo(holder, track.video.source, '강의 영상 (유튜브)');
    });
    go('make');
  } catch (err) {
    console.error(err);
    problem('예제를 불러오지 못했습니다. 새로고침해 주세요.');
  }
}

let pendingSubs = [];

async function openFile(file) {
  if (!file) return;
  opening += 1;
  const mine = opening;
  problem('');
  const url = URL.createObjectURL(file);
  const probe = document.createElement('video');
  const duration = await new Promise((resolve) => {
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => resolve(probe.duration);
    probe.onerror = () => resolve(NaN);
    probe.src = url;
  });
  if (mine !== opening) {
    URL.revokeObjectURL(url);
    return;
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    URL.revokeObjectURL(url);
    problem(`"${file.name}"을 읽지 못했습니다. 이 브라우저가 재생할 수 있는 영상(MP4, WebM)인지 확인해 주세요.`);
    return;
  }
  release();
  project = {
    kind: 'file',
    name: file.name.replace(/\.[^.]+$/, ''),
    videoRef: file.name,
    videoUrl: url,
    saveKey: `purpleeye:${file.name}:${file.size}`,
    duration,
    wave: [],
    pauses: [],
    subs: pendingSubs,
    sound: 'busy',
    strip: 0,
    cues: [],
  };
  $('ai-status').textContent = '';
  pendingSubs = []; // 다음 영상에 이 자막이 따라가지 않게 비운다
  $('file-subs').value = '';
  const kept = restore();
  selected = project.cues[0] || null;
  mount(() => {
    const v = document.createElement('video');
    v.playsInline = true;
    v.preload = 'auto';
    v.src = url;
    v.setAttribute('aria-label', '강의 영상');
    $('stage').append(v);
    return v;
  });
  go('make');
  if (kept) say(`지난번에 이 브라우저에서 쓰던 해설 ${kept}곳을 불러왔습니다.`);

  const current = project;
  const stale = () => current !== project;
  readSound(file)
    .then((db) => {
      if (stale()) return;
      current.pauses = findPauses(db);
      current.wave = waveform(db, 1200);
      current.sound = 'done';
    })
    .catch(() => {
      current.sound = 'none';
    })
    .finally(() => !stale() && renderAll());
  readStrip(url, STRIP_COUNT, (i, src) => {
    if (stale()) return;
    const img = el('img');
    img.alt = '';
    img.src = src;
    $('strip').append(img);
    current.strip = i + 1;
    renderStages();
  }, stale).catch(() => {
    if (stale()) return;
    current.strip = -1;
    renderStages();
  });
}

function release() {
  if (asking) asking.abort();
  if (!project) return;
  if (project.kind === 'file') URL.revokeObjectURL(project.videoUrl);
  for (const c of project.cues) if (c.audioUrl && c.audioUrl.startsWith('blob:')) URL.revokeObjectURL(c.audioUrl);
}

// 글과 시각은 이 브라우저에 남긴다. 음성 파일은 남기지 않는다.
function keep() {
  if (!project.saveKey) return;
  try {
    localStorage.setItem(project.saveKey, JSON.stringify(project.cues.map(({ pause, text, draft, why, unsure }) => ({ pause, text, draft, why, unsure }))));
  } catch {
    /* 저장 공간을 쓸 수 없는 브라우저: 내려받기로 남긴다 */
  }
}
function restore() {
  try {
    const old = JSON.parse(localStorage.getItem(project.saveKey) || '[]');
    project.cues = old.filter((c) => typeof c.pause === 'number' && c.pause < project.duration && typeof c.text === 'string');
  } catch {
    project.cues = [];
  }
  return project.cues.length;
}

// ---------- 그리기 ----------

function renderAll() {
  renderStages();
  renderAi();
  renderList();
  renderEditor();
  renderTransport();
  syncTime();
  drawWave();
  $('credit').hidden = project.kind !== 'example';
}

function renderStages() {
  if (!project) return;
  const written = project.cues.filter((c) => P.toLines(c.text).length > 0).length;
  const voiced = project.cues.filter((c) => P.hasOwnVoice(c) && P.toLines(c.text).length > 0).length;
  const items = [['길이', formatSpoken(project.duration)]];
  items.push(['말의 쉼', { busy: '소리를 읽는 중', done: `${project.pauses.length}곳`, none: '소리를 읽지 못함' }[project.sound], project.sound === 'busy']);
  if (project.kind === 'file') {
    const n = project.strip;
    items.push(['화면', n < 0 ? '읽지 못함' : n < STRIP_COUNT ? `${n}/${STRIP_COUNT}장 읽는 중` : `${n}장`, n >= 0 && n < STRIP_COUNT]);
  }
  items.push(['해설 글', `${written}곳`], ['음성 파일', `${voiced}곳`]);
  if (written > voiced) items.push(['브라우저 음성', `${written - voiced}곳`]);
  $('stages').replaceChildren(
    ...items.map(([name, value, busy]) => {
      const li = el('li', busy ? 'busy' : '', `${name} `);
      li.append(el('b', 'num', value));
      return li;
    }),
  );
}

function renderAi() {
  $('ai').hidden = project.kind !== 'file';
  $('editor-empty').hidden = Boolean(selected) || project.kind !== 'file';
  const dollars = estimateCost(project.duration);
  $('ai-cost').textContent = `이 강의(${formatSpoken(project.duration)})의 예상 비용은 약 ${dollars.toFixed(1)}달러입니다. 어림한 값이라 더 나올 수 있습니다.${project.subs.length ? '' : ' 자막을 넣으면 강사의 말도 함께 보고 고릅니다.'}`;
  const waiting = project.sound === 'busy';
  $('ai-start').hidden = Boolean(asking);
  $('ai-stop').hidden = !asking;
  setOff($('ai-start'), waiting);
  for (const id of ['ai-key', 'ai-style']) $(id).disabled = Boolean(asking);
}

const voiceLabel = (c) => {
  if (P.toLines(c.text).length === 0) return '글 없음';
  if (P.hasOwnVoice(c)) return '음성 파일';
  return c.audioUrl ? '글이 바뀜, 브라우저 음성' : '브라우저 음성';
};

function renderList() {
  const list = $('cue-list');
  if (project.cues.length === 0) {
    list.replaceChildren(el('li', 'none', step === 'play' ? '아직 해설이 없습니다. 만들기에서 해설을 넣으면 여기에 나옵니다.' : '아직 해설이 없습니다.'));
  } else {
    list.replaceChildren(
      ...project.cues.map((c, i) => {
        const li = el('li');
        const b = el('button');
        b.type = 'button';
        b.append(el('span', 'num', String(i + 1)), el('span', 't num', P.formatTime(c.pause)), el('span', '', P.toLines(c.text)[0] || '(글을 쓰지 않음)'), el('span', 'v', c.draft ? `AI 초안, ${voiceLabel(c)}` : voiceLabel(c)));
        b.addEventListener('click', () => pickCue(i));
        li.append(b);
        return li;
      }),
    );
  }
  for (const id of ['save-track', 'save-text']) setOff($(id), !project.cues.some((c) => P.toLines(c.text).length));
  markCurrent();
}

function markCurrent() {
  let now = step === 'make' ? project.cues.indexOf(selected) : -1;
  if (controller && controller.state.active) now = Number(controller.activeCue().id) - 1;
  [...$('cue-list').children].forEach((li, i) => {
    if (i === now) li.setAttribute('aria-current', 'true');
    else li.removeAttribute('aria-current');
  });
}

function renderEditor() {
  const c = selected;
  $('editor-body').hidden = !c;
  $('editor-empty').hidden = Boolean(c) || project.kind !== 'file';
  $('editor-h').textContent = c ? `해설 ${project.cues.indexOf(c) + 1} / ${project.cues.length}` : '해설';
  if (!c) return;
  $('cue-time').value = P.formatTime(c.pause);
  if ($('cue-text').value !== c.text) $('cue-text').value = c.text;
  $('cue-why').hidden = !c.why;
  $('cue-why').replaceChildren(el('p', '', `AI가 고른 까닭: ${c.why || ''}`), ...(c.unsure ? [el('p', '', `확인할 것: ${c.unsure}`)] : []));
  const heard = P.subtitlesNear(project.subs, c.pause);
  $('cue-subs').hidden = !heard;
  $('cue-subs').textContent = heard ? `이때 강사의 말: ${heard}` : '';
  $('cue-snap').disabled = project.pauses.length === 0;
  renderEditorNotes();
}

function renderEditorNotes() {
  const c = selected;
  const rest = project.pauses.find((p) => c.pause >= p.start - 0.02 && c.pause <= p.end + 0.02);
  let note = '';
  if (project.sound === 'done') note = rest ? `말이 ${(rest.end - rest.start).toFixed(1)}초 쉬는 곳입니다.` : '강사가 말하는 도중일 수 있습니다.';
  $('cue-time-note').textContent = note;
  $('cue-hints').replaceChildren(...P.reviewText(c.text).map((t) => el('li', '', t)));
  const label = {
    '글 없음': '',
    '음성 파일': `음성: ${c.audioName}`,
    '브라우저 음성': '음성 파일이 없어 브라우저 음성으로 읽습니다.',
    '글이 바뀜, 브라우저 음성': '글이 음성 파일과 달라져 브라우저 음성으로 읽습니다. 새 음성 파일을 넣어 주세요.',
  };
  $('cue-voice').textContent = label[voiceLabel(c)];
  $('cue-listen').textContent = narration.paused ? '해설 듣기' : '해설 멈추기';
  setOff($('cue-listen'), P.toLines(c.text).length === 0);
}

function renderTransport() {
  if (!project) return;
  let label = video.paused ? '재생' : '일시정지';
  if (controller) {
    const s = controller.state;
    const failed = s.mode === Mode.CUE && s.active.narrationFailed;
    const waiting = s.mode === Mode.IDLE || s.mode === Mode.ERROR;
    label = failed ? '계속' : s.mode === Mode.ENDED ? '처음부터 재생' : waiting || s.mode === Mode.USER_PAUSED ? '재생' : '일시정지';
    const inCue = s.mode === Mode.CUE || s.mode === Mode.PAUSING || (s.mode === Mode.USER_PAUSED && s.resume === 'cue');
    setOff($('btn-skip'), !inCue);
    setOff($('btn-replay'), waiting || controller.cues.length === 0);
  }
  $('btn-play').textContent = label;
}

function drawWave() {
  const canvas = $('wave');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!project || !w) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const x = (t) => (t / project.duration) * w;
  const mid = h * 0.58;
  const reach = h * 0.34;
  g.font = '600 12px "Pretendard Variable", sans-serif';
  // 시각 눈금
  const every = [10, 30, 60, 120, 300, 600, 1800].find((s) => x(s) >= 56) || 3600;
  g.fillStyle = '#cbd6cc';
  for (let t = 0; t < project.duration; t += every) {
    g.fillRect(x(t), h - 5, 1, 5);
    if (x(t) < w - 34) g.fillText(formatClock(t), x(t) + 4, h - 5);
  }
  // 말소리. 막대 하나가 3px
  g.fillStyle = '#e9ebdf';
  const bars = Math.floor(w / 3);
  if (project.wave.length === 0) g.fillRect(0, mid, w, 1);
  else {
    for (let i = 0; i < bars; i += 1) {
      const a = Math.floor((i * project.wave.length) / bars);
      const z = Math.max(a + 1, Math.floor(((i + 1) * project.wave.length) / bars));
      const v = Math.max(...project.wave.slice(a, z));
      const tall = Math.max(1, v * v * reach);
      g.fillRect(i * 3, mid - tall, 2, tall * 2);
    }
  }
  // 해설 자리
  let labelEnd = -99;
  project.cues.forEach((c, i) => {
    const on = c === selected && step === 'make';
    g.fillStyle = '#f3d56b';
    g.fillRect(x(c.pause) - (on ? 2 : 1), 22, on ? 4 : 2, h - 40);
    const lx = Math.min(w - 18, Math.max(0, x(c.pause) - 9, labelEnd + 2));
    g.fillRect(lx, 4, 18, 18);
    g.fillStyle = '#18231e';
    g.textAlign = 'center';
    g.fillText(String(i + 1), lx + 9, 17);
    g.textAlign = 'left';
    labelEnd = lx + 18;
  });
  // 지금 위치
  g.fillStyle = '#ff8f5a';
  g.fillRect(x(video.currentTime) - 1, 0, 2, h);
  canvas.setAttribute('aria-label', `강의 소리의 파형. 해설 ${project.cues.length}곳: ${project.cues.map((c) => formatSpoken(c.pause)).join(', ')}`);
}

// ---------- 위치 ----------

let scrubbing = false;
function showTime(t) {
  $('time').textContent = `${formatClock(t)} / ${formatClock(project.duration)}`;
  $('seek').setAttribute('aria-valuetext', `${formatSpoken(t)}, 전체 ${formatSpoken(project.duration)}`);
}
function syncTime() {
  if (!project || step === 'upload') return;
  drawWave();
  if (scrubbing) return;
  const t = video.currentTime;
  $('seek').max = String(Math.floor(project.duration));
  $('time').textContent = `${formatClock(t)} / ${formatClock(project.duration)}`;
  // 막대에 초점이 있는 동안 값이 계속 바뀌면 화면낭독기가 매번 읽으므로 재생 중에는 그대로 둔다
  if (document.activeElement === $('seek') && !video.paused) return;
  $('seek').value = String(Math.floor(t));
  showTime(t);
}
function seek(t) {
  const to = Math.min(Math.max(0, t), project.duration - 0.05);
  if (controller) controller.seek(to);
  else video.currentTime = to;
  drawWave();
}
$('seek').addEventListener('keydown', () => {
  if (!scrubbing) $('seek').value = String(Math.floor(video.currentTime));
});
$('seek').addEventListener('input', () => {
  scrubbing = true;
  showTime(Number($('seek').value));
});
$('seek').addEventListener('change', () => {
  scrubbing = false;
  seek(Number($('seek').value));
});
$('wave').addEventListener('click', (ev) => {
  const box = $('wave').getBoundingClientRect();
  const t = ((ev.clientX - box.left) / box.width) * project.duration;
  const near = project.cues.findIndex((c) => (Math.abs(c.pause - t) / project.duration) * box.width < 8);
  if (near >= 0 && step === 'make') pickCue(near);
  else seek(t);
});
new ResizeObserver(drawWave).observe($('wave'));

// ---------- AI가 자리 고르기 ----------

$('ai-rules').append(...CRITERIA.map((c) => el('li', '', c)));

$('ai').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const status = (t) => {
    $('ai-status').textContent = t;
  };
  if (asking) return;
  if (isOff($('ai-start'))) {
    status('강의 소리를 읽고 있습니다. 다 읽으면 누를 수 있습니다.');
    return;
  }
  const key = $('ai-key').value.trim();
  if (!key) {
    status('API 키를 먼저 넣어 주세요.');
    $('ai-key').focus();
    return;
  }
  const n = project.cues.length;
  if (n && !window.confirm(`지금 있는 해설 ${n}곳이 AI가 고른 자리로 바뀝니다. 되돌릴 수 없습니다. 계속할까요?`)) return;
  const current = project;
  const job = new AbortController();
  asking = job;
  let spent = 0;
  let sheets = null;
  renderAi();
  $('ai-stop').focus();
  const paid = () => (spent ? ` 쓴 비용은 약 ${spent.toFixed(2)}달러입니다.` : '');
  try {
    status('강의 화면을 뽑는 중입니다.');
    sheets = await openSheets(current.videoUrl);
    const found = await findCues({
      auth: { 'x-api-key': key },
      duration: current.duration,
      subs: current.subs,
      style: $('ai-style').value,
      signal: job.signal,
      getSheet: (times) => sheets.sheet(times),
      onCost: (c) => {
        spent += c;
      },
      onStep: (s) => {
        const where = s.parts > 1 ? `${s.parts}부분 가운데 ${s.part}째. ` : '';
        if (s.stage === 'asking') status(`${where}AI가 화면을 보고 자리를 고르는 중입니다. 몇 분 걸릴 수 있습니다.`);
        else if (s.sheet === 1) status(`${where}강의 화면을 뽑는 중입니다.`);
      },
    });
    if (job.signal.aborted || current !== project) return;
    const cues = toCues(found, current.pauses, current.duration);
    if (cues.length === 0) {
      status(`AI가 멈출 자리를 찾지 못했습니다. 있던 해설은 그대로 두었습니다.${paid()}`);
      return;
    }
    narration.pause();
    current.cues = cues;
    selected = cues[0];
    if (step === 'play') go('play');
    else changed();
    status(`AI가 ${cues.length}곳을 골랐습니다.${paid()} 글은 초안이니 하나씩 확인해 주세요.`);
  } catch (err) {
    if (current !== project) return;
    if (job.signal.aborted) status(`그만두었습니다. 있던 해설은 그대로입니다.${paid()}`);
    else {
      if (!(err instanceof AiError)) console.error(err);
      status(`${err instanceof AiError ? err.message : '강의 화면을 뽑지 못했습니다.'}${paid()}`);
    }
  } finally {
    if (sheets) sheets.close();
    if (asking === job) asking = null;
    if (project) renderAi();
  }
});
$('ai-stop').addEventListener('click', () => asking && asking.abort());

// ---------- 만들기 ----------

function pickCue(i) {
  const c = project.cues[i];
  if (step === 'play') {
    const k = controller.cues.findIndex((x) => x.id === String(i + 1));
    if (k < 0) return say('글이 없는 해설이라 재생하지 않습니다.');
    controller.jumpToCue(k);
    return undefined;
  }
  narration.pause();
  selected = c;
  if (!video.paused) video.pause();
  seek(c.pause);
  renderEditor();
  markCurrent();
  drawWave();
  return undefined;
}

function changed() {
  project.cues.sort((a, b) => a.pause - b.pause);
  keep();
  renderStages();
  renderList();
  renderEditor();
  drawWave();
}

$('cue-add').addEventListener('click', () => {
  if (!video.paused) video.pause();
  const near = project.pauses.length ? snap(video.currentTime, project.pauses, 1, 3) : { t: video.currentTime };
  const at = Math.round(near.t * 1000) / 1000;
  const same = project.cues.find((c) => Math.abs(c.pause - at) < 0.3);
  if (same) {
    selected = same;
    say('이 자리에는 이미 해설이 있습니다.');
  } else {
    selected = { pause: at, text: '' };
    project.cues.push(selected);
  }
  changed();
  seek(selected.pause);
  $('cue-text').focus();
});

function moveCue(t) {
  if (project.cues.some((c) => c !== selected && Math.abs(c.pause - t) < 0.3)) {
    say('다른 해설과 너무 가깝습니다. 0.3초 넘게 띄워 주세요.');
    renderEditor();
    return;
  }
  selected.pause = Math.round(Math.min(Math.max(0, t), project.duration - 0.1) * 1000) / 1000;
  changed();
  seek(selected.pause);
}
$('cue-time').addEventListener('change', () => {
  const t = P.parseTime($('cue-time').value);
  if (t === null) {
    say('시각은 1:22.5처럼 적어 주세요.');
    renderEditor();
  } else moveCue(t);
});
$('cue-here').addEventListener('click', () => moveCue(video.currentTime));
$('cue-snap').addEventListener('click', () => {
  const s = snap(selected.pause, project.pauses);
  if (s.snapped) moveCue(s.t);
  else say('가까운 곳에 말이 쉬는 자리가 없습니다.');
});
$('cue-text').addEventListener('input', () => {
  narration.pause();
  selected.text = $('cue-text').value;
  selected.draft = false; // 사람이 고친 글
  keep();
  renderStages();
  renderList();
  renderEditorNotes();
});
$('cue-listen').addEventListener('click', () => {
  if (isOff($('cue-listen'))) return;
  if (!narration.paused) narration.pause();
  else {
    if (!video.paused) video.pause();
    narration.src = P.hasOwnVoice(selected) ? selected.audioUrl : `speech:${project.cues.indexOf(selected) + 1}`;
    narration.volume = 1;
    narration.playbackRate = 1;
    narration
      .play()
      .catch((err) => {
        if (err.name !== 'AbortError') say('해설 음성을 틀지 못했습니다. 이 브라우저에 한국어 음성이 없을 수 있습니다.');
      })
      .finally(renderEditorNotes);
  }
  renderEditorNotes();
});
narration.addEventListener('ended', () => step === 'make' && selected && renderEditorNotes());
$('cue-audio').addEventListener('change', (ev) => {
  const [file] = ev.target.files;
  ev.target.value = '';
  if (!file) return;
  if (P.toLines(selected.text).length === 0) {
    say('해설 글을 먼저 써 주세요. 글과 음성을 짝지어 둡니다.');
    return;
  }
  selected.audioUrl = URL.createObjectURL(file);
  selected.audioName = file.name;
  selected.voicedText = selected.text;
  changed();
});
$('cue-delete').addEventListener('click', () => {
  const i = project.cues.indexOf(selected);
  if (selected.text.trim() && !window.confirm(`해설 ${i + 1}을 지울까요? 되돌릴 수 없습니다.`)) return;
  narration.pause();
  project.cues.splice(i, 1);
  selected = project.cues[Math.min(i, project.cues.length - 1)] || null;
  changed();
  $('cue-add').focus();
});

// ---------- 재생 ----------

function startPlayback() {
  const checked = validateTrack(P.toTrack(project));
  if (!checked.ok) {
    problem(checked.errors.join(' '));
    return;
  }
  const track = resolveTrackUrls(checked.track, location.href);
  let shown = null;
  $('narration-alert').textContent = '';
  $('now-label').textContent = '해설';
  $('narration-text').replaceChildren(el('p', '', track.cues.length ? '재생하면 해설 자리에서 강의가 멈추고, 두 음이 울린 뒤 해설이 나옵니다.' : '아직 해설이 없습니다. 만들기에서 해설을 넣어 주세요.'));
  $('log').replaceChildren();
  logEmpty();

  // 강의가 이미 준비돼 있으면 만드는 도중에 onChange가 불린다. 다 만든 뒤 아래에서 그린다
  let c = null;
  c = new PlayerController({
    video,
    narration,
    chime,
    track,
    onChange: () => c && c === controller && renderPlayback(),
    onNote: (note) => c && c === controller && onNote(note),
  });
  controller = c;
  controller.setLectureRate(Number($('rate-lecture').value));
  controller.setNarrationRate(Number($('rate-narration').value));
  if (video.readyState >= 1) controller.seek(video.currentTime); // 지금 위치 뒤의 해설부터 잡는다

  function renderPlayback() {
    const s = c.state;
    document.body.dataset.mode = s.mode;
    renderTransport();
    markCurrent();
    if (!(s.mode === Mode.CUE && s.active.narrationFailed)) $('narration-alert').textContent = '';
    const cue = c.activeCue();
    if (cue && shown !== cue.id) {
      shown = cue.id;
      $('narration-text').replaceChildren(...cue.display.map((line) => el('p', '', line)));
    }
    if (cue) $('now-label').textContent = `해설 ${cue.id}, 강의 멈춤`;
    else if (shown) $('now-label').textContent = `해설 ${shown}, 끝남`;
  }

  function onNote(note) {
    if (note.code === 'audio-failed') {
      $('narration-alert').textContent = '해설 음성을 틀지 못했습니다. 위의 글을 읽고 계속 버튼을 누르세요.';
    } else if (note.code === 'no-cue-to-replay') say('아직 지나온 해설이 없습니다.');
    else if (note.code === 'play-blocked') problem('강의가 시작되지 않았습니다. 재생 버튼을 다시 누르거나 영상을 직접 눌러 주세요.');
    else if (note.code === 'pause-measured') addLog(c.pauseMeasurements.at(-1), track);
  }
  renderPlayback();
}

function logEmpty() {
  const tr = el('tr');
  const td = el('td', '', '해설 자리에서 멈출 때마다 여기에 적습니다.');
  td.colSpan = 5;
  tr.append(td);
  $('log').replaceChildren(tr);
}
function addLog(m, track) {
  if ($('log').querySelector('[colspan]')) $('log').replaceChildren();
  const want = track.cues.find((x) => x.id === m.cueId).pause;
  const tr = el('tr');
  const diff = `${m.errorMs >= 0 ? '+' : ''}${m.errorMs.toFixed(1)}ms`;
  for (const text of [m.cueId, P.formatTime(want), P.formatTime(m.at), diff, `${m.rate}배`]) tr.append(el('td', '', text));
  $('log').append(tr);
}

// ---------- 조작 ----------

const act = {
  toggle: () => {
    problem('');
    if (controller) controller.toggle();
    else if (video.paused) {
      narration.pause();
      video.play().catch((err) => {
        if (err.name !== 'AbortError') problem('강의가 시작되지 않았습니다. 재생 버튼을 다시 누르거나 영상을 직접 눌러 주세요.');
      }).finally(renderTransport);
    } else video.pause();
    renderTransport();
  },
  back: () => seek(video.currentTime - 10),
  forward: () => seek(video.currentTime + 10),
  replay: () => controller && !isOff($('btn-replay')) && controller.replayNarration(),
  skip: () => controller && !isOff($('btn-skip')) && controller.skipNarration(),
};
$('btn-play').addEventListener('click', act.toggle);
$('btn-back').addEventListener('click', act.back);
$('btn-forward').addEventListener('click', act.forward);
$('btn-replay').addEventListener('click', act.replay);
$('btn-skip').addEventListener('click', act.skip);

for (const id of ['rate-lecture', 'rate-narration']) for (const r of RATES) $(id).append(new Option(`${r}배`, String(r), r === 1, r === 1));
$('rate-lecture').addEventListener('change', (ev) => {
  let rate = Number(ev.target.value);
  if (project.kind === 'example' && rate > YOUTUBE_MAX_RATE) {
    rate = YOUTUBE_MAX_RATE;
    ev.target.value = String(rate);
    say('유튜브 강의는 2배까지 빨리 틀 수 있습니다.');
  }
  if (controller) controller.setLectureRate(rate);
});
$('rate-narration').addEventListener('change', (ev) => controller && controller.setNarrationRate(Number(ev.target.value)));

// 글자가 아니라 자판의 자리로 본다. 한글 입력 상태에서도 같은 키가 통한다
const keys = { KeyK: act.toggle, KeyJ: act.back, KeyL: act.forward, KeyR: act.replay, KeyN: act.skip };
document.addEventListener('keydown', (ev) => {
  if (step !== 'play' || !$('opt-keys').checked || ev.altKey || ev.ctrlKey || ev.metaKey || ev.isComposing) return;
  if (ev.target instanceof Element && ev.target.closest('select')) return;
  const fn = keys[ev.code];
  if (!fn) return;
  ev.preventDefault();
  chime.unlock();
  fn();
});

// 휴대전화 브라우저는 사용자가 누른 순간에 한 번 틀어 본 소리만 나중에 스스로 틀게 해 준다
let unlocked = false;
document.addEventListener('click', () => {
  if (unlocked || step !== 'play') return;
  unlocked = true;
  chime.unlock();
  if (window.speechSynthesis && !speechSynthesis.speaking) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  const a = narration.audio;
  if (!a.src || !a.paused || !narration.paused) return;
  a.muted = true;
  a.play()
    .then(() => {
      if (!controller || controller.narrationEpoch < 0) {
        a.pause();
        a.currentTime = 0;
      }
    })
    .catch(() => {})
    .finally(() => {
      a.muted = false;
    });
}, { capture: true });

// ---------- 올리기와 내려받기 ----------

for (const b of document.querySelectorAll('nav button')) b.addEventListener('click', () => b.dataset.step !== step && go(b.dataset.step));
$('open-example').addEventListener('click', openExample);
$('file-video').addEventListener('change', (ev) => {
  openFile(ev.target.files[0]);
  ev.target.value = '';
});
$('file-subs').addEventListener('change', async (ev) => {
  const [file] = ev.target.files;
  pendingSubs = file ? P.parseSubtitles(await file.text()) : [];
  if (file && pendingSubs.length === 0) problem('자막을 읽지 못했습니다. SRT나 VTT 파일인지 확인해 주세요.');
  else if (file && project && project.kind === 'file') {
    // 영상을 이미 열어 둔 상태: 그 영상의 자막으로 쓰고 작업대로 돌아간다
    project.subs = pendingSubs;
    pendingSubs = [];
    ev.target.value = '';
    go('make');
    say(`"${project.name}"에 자막을 넣었습니다.`);
  }
});
const drop = $('drop');
for (const type of ['dragenter', 'dragover']) {
  drop.addEventListener(type, (ev) => {
    ev.preventDefault();
    drop.classList.add('over');
  });
}
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
// 놓는 자리를 벗어나도 브라우저가 영상 파일을 열어 화면이 바뀌지 않게 한다
for (const type of ['dragover', 'drop']) window.addEventListener(type, (ev) => ev.preventDefault());
drop.addEventListener('drop', (ev) => {
  drop.classList.remove('over');
  openFile([...ev.dataTransfer.files].find((f) => f.type.startsWith('video/')) || ev.dataTransfer.files[0]);
});

function download(name, type, body) {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([body], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('save-track').addEventListener('click', () => !isOff($('save-track')) && download(`${project.name}_해설트랙.json`, 'application/json', P.exportTrack(project)));
$('save-text').addEventListener('click', () => !isOff($('save-text')) && download(`${project.name}_해설글.txt`, 'text/plain;charset=utf-8', P.exportText(project)));

document.body.dataset.step = step;
window.__tool = { get project() { return project; }, get controller() { return controller; }, get video() { return video; }, narration, openFile, go };
