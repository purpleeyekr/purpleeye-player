/** 공개용 화면. 멈춤·해설·재개의 판단은 재생기(player/)의 코드를 그대로 쓴다. */
import { validateTrack, resolveTrackUrls, formatClock, formatSpoken } from './player/track.js';
import { PlayerController } from './player/controller.js';
import { Chime } from './player/chime.js';
import { Mode } from './player/machine.js';
import { YouTubeVideo } from './youtube-video.js';

const $ = (id) => document.getElementById(id);
const LECTURE_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]; // 유튜브 재생기는 2배까지
const NARRATION_RATES = [0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5, 4];

function showProblem(text) {
  $('problem').textContent = text;
}

function fillRates(select, rates) {
  for (const rate of rates) select.append(new Option(`${rate}배`, String(rate), rate === 1, rate === 1));
}

async function main() {
  const url = new URL('track/track.json', location.href);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const checked = validateTrack(await res.json());
  if (!checked.ok) throw new Error(checked.errors.join(' '));
  const track = resolveTrackUrls(checked.track, url.href);

  const video = new YouTubeVideo($('youtube'), track.video.source, '강의 영상 (유튜브)');
  const narration = $('narration');
  const chime = new Chime();
  const ui = { play: $('btn-play'), skip: $('btn-skip'), replay: $('btn-replay'), seek: $('seek'), time: $('time') };
  const setOff = (b, off) => b.setAttribute('aria-disabled', String(off));
  const isOff = (b) => b.getAttribute('aria-disabled') === 'true';

  const items = track.cues.map((cue, i) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = formatClock(cue.pause);
    const what = document.createElement('span');
    what.textContent = cue.display[0];
    b.append(when, what);
    b.setAttribute('aria-label', `${formatSpoken(cue.pause)} 해설 듣기. ${cue.display[0]}`);
    b.addEventListener('click', () => {
      controller.jumpToCue(i);
      $('player').scrollIntoView({ block: 'start' });
    });
    li.append(b);
    $('cue-list').append(li);
    return li;
  });

  let shown = null;
  function render() {
    const s = controller.state;
    document.body.dataset.mode = s.mode;
    const failed = s.mode === Mode.CUE && s.active.narrationFailed;
    const waiting = s.mode === Mode.IDLE || s.mode === Mode.ERROR;
    let label = '일시정지';
    if (failed) label = '계속';
    else if (s.mode === Mode.ENDED) label = '처음부터 재생';
    else if (waiting || s.mode === Mode.USER_PAUSED) label = '재생';
    ui.play.textContent = label;
    setOff(ui.play, waiting);
    const inCue = s.mode === Mode.CUE || s.mode === Mode.PAUSING || (s.mode === Mode.USER_PAUSED && s.resume === 'cue');
    setOff(ui.skip, !inCue);
    setOff(ui.replay, waiting);
    if (!failed) $('narration-alert').textContent = '';
    $('answer').textContent = '';

    const cue = controller.activeCue();
    if (cue && shown !== cue.id) {
      shown = cue.id;
      $('narration-text').replaceChildren(
        ...cue.display.map((line) => Object.assign(document.createElement('p'), { textContent: line })),
      );
    }
    $('now-label').textContent = cue ? '강의를 멈추고 해설하는 중' : shown ? '방금 들은 해설' : '해설';
    items.forEach((li, i) => {
      if (s.active && s.active.index === i) li.setAttribute('aria-current', 'true');
      else li.removeAttribute('aria-current');
    });
  }

  function onNote(note) {
    if (note.code === 'audio-failed') {
      const cue = track.cues[note.cueIndex];
      $('narration-alert').textContent = `해설 음성을 틀지 못해 글로 알려 드립니다. ${cue.display.join(' ')} 이어서 들으려면 계속 버튼을 누르세요.`;
    } else if (note.code === 'no-cue-to-replay') {
      setTimeout(() => {
        $('answer').textContent = '아직 지나온 해설이 없습니다.';
      }, 50);
    } else if (note.code === 'play-blocked') {
      showProblem('강의가 시작되지 않았습니다. 재생 버튼을 다시 누르거나 영상을 직접 눌러 주세요.');
    } else if (note.code === 'video-error') {
      showProblem('유튜브에서 강의 영상을 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.');
    }
  }

  const controller = new PlayerController({
    video,
    narration,
    chime,
    track,
    onChange: render,
    onNote,
  });

  // 휴대전화 브라우저는 사용자가 누른 순간에 한 번 틀어 본 소리만 나중에 스스로 틀게 해 준다
  let unlocked = false;
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    chime.unlock();
    if (!narration.src || !narration.paused) return;
    narration.muted = true;
    narration
      .play()
      .then(() => {
        if (controller.narrationEpoch < 0) {
          narration.pause();
          narration.currentTime = 0;
        }
      })
      .catch(() => {})
      .finally(() => {
        narration.muted = false;
      });
  }
  document.addEventListener('click', unlock, { capture: true });

  fillRates($('rate-lecture'), LECTURE_RATES);
  fillRates($('rate-narration'), NARRATION_RATES);

  // ----- 위치 막대 -----
  let scrubbing = false;
  const duration = () => (Number.isFinite(video.duration) ? video.duration : track.video.durationSec);
  function showTime(t) {
    ui.time.textContent = `${formatClock(t)} / ${formatClock(duration())}`;
    ui.seek.setAttribute('aria-valuetext', `${formatSpoken(t)}, 전체 ${formatSpoken(duration())}`);
  }
  function syncTime() {
    if (scrubbing) return;
    const t = video.currentTime;
    ui.time.textContent = `${formatClock(t)} / ${formatClock(duration())}`;
    // 막대에 초점이 있는 동안 값이 계속 바뀌면 화면낭독기가 매번 읽으므로 재생 중에는 그대로 둔다
    if (document.activeElement === ui.seek && !video.paused) return;
    ui.seek.value = String(Math.floor(t));
    showTime(t);
  }
  ui.seek.max = String(Math.floor(duration()));
  showTime(0);
  for (const type of ['loadedmetadata', 'timeupdate', 'seeked']) video.addEventListener(type, syncTime);
  ui.seek.addEventListener('keydown', () => {
    if (!scrubbing) ui.seek.value = String(Math.floor(video.currentTime));
  });
  ui.seek.addEventListener('input', () => {
    scrubbing = true;
    showTime(Number(ui.seek.value));
  });
  ui.seek.addEventListener('change', () => {
    scrubbing = false;
    controller.seek(Number(ui.seek.value));
  });

  // ----- 버튼과 단축키 -----
  const act = {
    toggle: () => {
      showProblem('');
      controller.toggle();
    },
    replay: () => !isOff(ui.replay) && controller.replayNarration(),
    skip: () => !isOff(ui.skip) && controller.skipNarration(),
    back: () => controller.seekBy(-10),
    forward: () => controller.seekBy(10),
  };
  ui.play.addEventListener('click', act.toggle);
  ui.replay.addEventListener('click', act.replay);
  ui.skip.addEventListener('click', act.skip);
  $('btn-back').addEventListener('click', act.back);
  $('btn-forward').addEventListener('click', act.forward);
  $('rate-lecture').addEventListener('change', (e) => controller.setLectureRate(Number(e.target.value)));
  $('rate-narration').addEventListener('change', (e) => controller.setNarrationRate(Number(e.target.value)));

  // 글자가 아니라 자판의 자리로 본다. 한글 입력 상태에서도 같은 키가 통한다
  const keys = { KeyK: act.toggle, KeyJ: act.back, KeyL: act.forward, KeyR: act.replay, KeyN: act.skip };
  document.addEventListener('keydown', (ev) => {
    if (!$('opt-keys').checked || ev.altKey || ev.ctrlKey || ev.metaKey || ev.isComposing) return;
    if (ev.target instanceof Element && ev.target.closest('select')) return;
    const fn = keys[ev.code];
    if (!fn) return;
    ev.preventDefault();
    unlock();
    fn();
  });

  video.addEventListener('adstart', () => {
    showProblem('');
    $('answer').textContent = '유튜브 광고가 나오고 있습니다. 광고가 끝나면 강의가 시작됩니다.';
  });
  video.addEventListener('adend', () => {
    $('answer').textContent = '';
  });

  render();
  window.__player = { controller, video };
}

main().catch((err) => {
  console.error(err);
  showProblem('해설을 불러오지 못했습니다. 새로고침해 주세요.');
});
