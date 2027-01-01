/** 고른 영상 파일을 이 브라우저 안에서 읽는다. 이 파일의 코드는 아무 데도 보내지 않는다. */
import { levels } from './analyze.js';
import { GRID } from './ai.js';

const MAX_SOUND_BYTES = 700e6; // 이보다 크면 메모리가 모자랄 수 있어 소리를 읽지 않는다

export async function readSound(file) {
  if (file.size > MAX_SOUND_BYTES) throw new Error('too-big');
  const ctx = new OfflineAudioContext(1, 1, 8000);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  return levels(buf.getChannelData(0), buf.sampleRate);
}

const once = (el, ok, ms = 8000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    el.addEventListener(ok, () => (clearTimeout(timer), resolve()), { once: true });
    el.addEventListener('error', () => (clearTimeout(timer), reject(new Error('media'))), { once: true });
  });

/** 고르게 뽑은 화면 count장. 한 장 뽑을 때마다 onFrame(번호, 그림)을 부른다. */
export async function readStrip(url, count, onFrame, isStale) {
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.src = url;
  await once(v, 'loadeddata');
  const canvas = document.createElement('canvas');
  canvas.height = 90;
  canvas.width = Math.round((90 * v.videoWidth) / v.videoHeight) || 160;
  const g = canvas.getContext('2d');
  for (let i = 0; i < count && !isStale(); i += 1) {
    const seeked = once(v, 'seeked');
    v.currentTime = ((i + 0.5) * v.duration) / count;
    await seeked;
    g.drawImage(v, 0, 0, canvas.width, canvas.height);
    onFrame(i, canvas.toDataURL('image/jpeg', 0.7));
  }
  v.removeAttribute('src');
  v.load();
}

/** AI에게 보여 줄 그림을 만드는 도구. sheet(시각 목록) → 화면을 바둑판으로 붙인 JPEG(base64). */
export async function openSheets(url) {
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.src = url;
  await once(v, 'loadeddata');
  const { cols, rows, width, height } = GRID;
  const canvas = document.createElement('canvas');
  canvas.width = cols * width;
  canvas.height = rows * height;
  const g = canvas.getContext('2d');
  const fit = Math.min(width / v.videoWidth, height / v.videoHeight);
  const w = v.videoWidth * fit;
  const h = v.videoHeight * fit;
  return {
    async sheet(times) {
      g.fillStyle = '#000';
      g.fillRect(0, 0, canvas.width, canvas.height);
      for (const [i, t] of times.entries()) {
        if (Math.abs(v.currentTime - t) > 0.001) {
          const seeked = once(v, 'seeked');
          v.currentTime = t;
          await seeked;
        }
        const x = (i % cols) * width;
        const y = Math.floor(i / cols) * height;
        g.drawImage(v, x + (width - w) / 2, y + (height - h) / 2, w, h);
        g.font = '700 22px sans-serif';
        const label = `${t}초`;
        g.fillStyle = '#000';
        g.fillRect(x, y, g.measureText(label).width + 12, 28);
        g.fillStyle = '#ff0';
        g.fillText(label, x + 6, y + 21);
      }
      return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    },
    close() {
      v.removeAttribute('src');
      v.load();
    },
  };
}
