import { Room, RoomEvent, Track, type RemoteAudioTrack } from 'livekit-client';
import QRCode from 'qrcode';
import { MicEffects } from './effects';
import { PlaybackLatency } from './latency';
import { createsFeedbackLoop, original, type ControlMessage, type Effects, type Session, type Snapshot } from './model';

const app = document.querySelector<HTMLDivElement>('#app')!;
const audio = document.createElement('div');
audio.hidden = true;
document.body.append(audio);
const room = new Room({ webAudioMix: true, stopLocalTrackOnUnpublish: false });
const playing = new Map<string, {
  track: RemoteAudioTrack; element: HTMLMediaElement; sourceId: string; latency: PlaybackLatency;
}>();
const supportsBufferTarget = typeof RTCRtpReceiver !== 'undefined' && 'jitterBufferTarget' in RTCRtpReceiver.prototype;
let lowLatency = localStorage.getItem('audio-low-latency') === 'true';
let state: Snapshot = { devices: [], routes: {} };
let session: Session | undefined;
let ws: WebSocket | undefined;
let code = '';
let name = localStorage.getItem('audio-name') ?? '';
let error = '';
let connecting = false;
let joining = false;
let reconnectTimer: number;
let retryDelay = 500;
let controlReady = false;
let micBusy = false;
let sending = false;
let monitoring = false;
let monitorVolume = 25;
let outputBusy = false;
let output = false;
let stream: MediaStream | undefined;
let mic: MicEffects | undefined;
let effects: Effects = original;
let effectKey = '';
let selectedOutput = '';
let selectedSource = '';
const spectrum = new Float32Array(256);
let needsPlayback = false;

const shareUrl = `${location.origin}/`;
let qr = '';
void QRCode.toDataURL(shareUrl, { width: 184, margin: 2 }).then(value => { qr = value; });

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]!);

function send(data: Record<string, unknown>) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function announce() {
  send({ type: 'state', name, source: sending, output });
}

function status(message: string) {
  error = message;
  render();
}

async function connect() {
  if (connecting) return;
  connecting = true;
  joining = !session;
  render();
  try {
    const response = await fetch('/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, code, id: session?.id, key: session?.key }),
    });
    if (!response.ok) throw new Error((await response.json()).error ?? '无法加入');
    const next: Session = await response.json();
    if (session && session.id !== next.id) {
      await stopSending();
      await room.disconnect();
    }
    session = next;
    localStorage.setItem('audio-name', name);
    if (room.state === 'disconnected') {
      const rtcUrl = next.rtcUrl ?? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`;
      await room.connect(rtcUrl, next.token, { autoSubscribe: false });
    }
    const url = new URL('/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = new URLSearchParams({ id: next.id, key: next.key }).toString();
    const socket = new WebSocket(url);
    ws = socket;
    socket.onopen = () => {
      if (ws !== socket) return;
      controlReady = true;
      retryDelay = 500;
      error = '';
      announce();
      render();
    };
    socket.onmessage = event => {
      if (ws !== socket) return;
      const message = JSON.parse(event.data) as ControlMessage;
      if ('error' in message) {
        error = message.error;
        state = message.snapshot;
        delete document.querySelector<HTMLElement>('#routes')!.dataset.markup;
      } else {
        state = message;
      }
      const mine = state.devices.find(device => device.id === session?.id);
      if (mine) {
        effects = mine.effects;
        applyEffects();
      }
      syncPlayback();
      render();
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      controlReady = false;
      ws = undefined;
      reconnect();
    };
  } catch (cause) {
    error = cause instanceof Error ? cause.message : '连接失败';
    if (session) reconnect();
  } finally {
    connecting = false;
    joining = false;
    render();
  }
}

function reconnect() {
  if (!session) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(() => void connect(), retryDelay);
  retryDelay = Math.min(retryDelay * 2, 8000);
  render();
}

function applyEffects() {
  const key = JSON.stringify(effects);
  if (!mic || key === effectKey) return;
  const graph = mic;
  effectKey = key;
  void graph.apply(effects).catch(() => {
    if (mic === graph && effectKey === key) status('移调加载失败。原声仍在发送，可切回原声后重试。');
  });
}

async function releaseMic() {
  const graph = mic;
  const capture = stream;
  mic = undefined;
  stream = undefined;
  effectKey = '';
  capture?.getTracks().forEach(track => track.stop());
  await graph?.close();
}

async function stopSending() {
  if (!sending) return;
  sending = false;
  const track = mic?.destination.stream.getAudioTracks()[0];
  try {
    if (track) await room.localParticipant.unpublishTrack(track, false);
  } finally {
    if (!monitoring) await releaseMic();
  }
}

async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('请通过受信任的 HTTPS 地址打开网页');
  const context = new AudioContext({ latencyHint: 'interactive' });
  try {
    const capture = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, channelCount: 1 } });
    const [ready, result] = await Promise.allSettled([context.resume(), capture]);
    if (result.status === 'rejected') throw result.reason;
    stream = result.value;
    if (ready.status === 'rejected') throw ready.reason;
    const graph = new MicEffects(context, stream);
    const track = stream.getAudioTracks()[0];
    track.onmute = () => { if (mic === graph) status('麦克风暂时中断，可关闭后重新开启。'); };
    track.onunmute = () => { if (mic === graph) status(''); };
    track.onended = () => {
      if (mic !== graph) return;
      monitoring = false;
      graph.setMonitor(false, 0);
      const cleanup = sending ? stopSending() : releaseMic();
      void cleanup.catch(() => {}).finally(() => { announce(); status('麦克风已断开，请重新开启。'); });
    };
    mic = graph;
    return graph;
  } catch (cause) {
    await releaseMic();
    if (context.state !== 'closed') await context.close().catch(() => {});
    throw cause;
  }
}

async function toggleMic(localMonitor = false) {
  if (micBusy) return;
  micBusy = true;
  error = '';
  render();
  try {
    if (localMonitor && monitoring) {
      monitoring = false;
      mic?.setMonitor(false, 0);
      if (!sending) await releaseMic();
    } else if (!localMonitor && sending) {
      await stopSending();
    } else {
      const graph = mic ?? await openMic();
      if (localMonitor) {
        await graph.context.resume();
        if (graph !== mic) return;
        graph.setMonitor(true, monitorVolume / 100);
        monitoring = true;
      } else {
        applyEffects();
        await room.localParticipant.publishTrack(graph.destination.stream.getAudioTracks()[0], {
          source: Track.Source.Microphone, dtx: false,
        });
        if (graph === mic && room.state === 'connected') sending = true;
        else throw new Error('连接已中断，请重新开启发送。');
      }
    }
  } catch (cause) {
    if (!monitoring && !sending) await releaseMic().catch(() => {});
    error = cause instanceof DOMException && cause.name === 'NotAllowedError'
      ? '麦克风权限未开启，请在浏览器设置中允许后重试。'
      : cause instanceof Error ? cause.message : '无法启动麦克风';
  } finally {
    micBusy = false;
    announce();
    render();
  }
}

function syncPlayback() {
  const selected = session ? state.routes[session.id] ?? {} : {};
  for (const participant of room.remoteParticipants.values()) {
    const subscribed = output && typeof selected[participant.identity] === 'number';
    for (const publication of participant.audioTrackPublications.values()) {
      if (publication.isDesired !== subscribed) publication.setSubscribed(subscribed);
      if (subscribed) (publication.audioTrack as RemoteAudioTrack | undefined)?.setVolume(selected[participant.identity] / 100);
    }
  }
}

async function toggleOutput() {
  if (outputBusy) return;
  error = '';
  if (output) {
    output = false;
    for (const { track, element } of playing.values()) {
      track.detach(element);
      element.remove();
    }
    playing.clear();
    needsPlayback = false;
  } else {
    outputBusy = true;
    output = true;
    try {
      await room.startAudio();
      needsPlayback = !room.canPlaybackAudio;
    } catch {
      needsPlayback = true;
      error = '浏览器暂时无法播放，请再次点击开启播放。';
    } finally {
      outputBusy = false;
    }
  }
  announce();
  syncPlayback();
  render();
}

function renderLatency() {
  const panel = document.querySelector<HTMLElement>('#playback-latency')!;
  panel.hidden = !output;
  if (!output) return;
  const rows = [];
  for (const { sourceId, latency } of playing.values()) {
    const source = state.devices.find(device => device.id === sourceId);
    const { bufferMs, rttMs } = latency.reading;
    const buffer = bufferMs === undefined ? '—' : `${Math.round(bufferMs)} ms`;
    const rtt = rttMs === undefined ? '—' : `${Math.round(rttMs)} ms`;
    rows.push(`<tr><th scope="row">${escape(source?.name ?? '音源')}</th><td>${buffer}</td><td>${rtt}</td></tr>`);
  }
  const table = document.querySelector<HTMLTableElement>('#latency-table')!;
  table.hidden = rows.length === 0;
  document.querySelector<HTMLElement>('#latency-empty')!.hidden = rows.length > 0;
  setMarkup('#latency-rows', rows.join(''));
}

async function sampleLatency() {
  if (output && document.visibilityState === 'visible') {
    await Promise.all([...playing.values()].map(async ({ track, latency }) => {
      try { await latency.sample(track); }
      catch { latency.reading = {}; }
    }));
    renderLatency();
  }
  window.setTimeout(sampleLatency, 1000);
}

room.on(RoomEvent.TrackPublished, syncPlayback);
room.on(RoomEvent.ConnectionStateChanged, () => render());
room.on(RoomEvent.Reconnected, () => { announce(); syncPlayback(); });
room.on(RoomEvent.Disconnected, () => {
  if (ws) {
    const socket = ws;
    ws = undefined;
    controlReady = false;
    socket.close();
  }
  void stopSending().catch(() => {}).finally(reconnect);
});
room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
  const value = session && state.routes[session.id]?.[participant.identity];
  if (!output || track.kind !== Track.Kind.Audio || value === undefined || playing.has(publication.trackSid)) return;
  const remote = track as RemoteAudioTrack;
  const element = remote.attach();
  audio.append(element);
  remote.setVolume(value / 100);
  const latency = new PlaybackLatency();
  latency.applyPreference(remote, lowLatency);
  playing.set(publication.trackSid, { track: remote, element, sourceId: participant.identity, latency });
  renderLatency();
});
room.on(RoomEvent.TrackUnsubscribed, (_track, publication) => {
  const entry = playing.get(publication.trackSid);
  if (!entry) return;
  entry.track.detach(entry.element);
  entry.element.remove();
  playing.delete(publication.trackSid);
  renderLatency();
});
room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
  needsPlayback = !room.canPlaybackAudio;
  render();
});

function render() {
  const ready = controlReady && room.state === 'connected';
  document.querySelector('#connection')!.textContent = ready ? '已连接' : session ? '连接中' : '未连接';
  document.querySelector('#connection')!.classList.toggle('online', ready);
  const message = document.querySelector<HTMLElement>('#message')!;
  message.textContent = error;
  message.hidden = !error;
  const gate = document.querySelector<HTMLFormElement>('#join')!;
  gate.hidden = Boolean(session);
  gate.querySelector<HTMLButtonElement>('button')!.disabled = joining;
  const monitorButton = document.querySelector<HTMLButtonElement>('#monitor')!;
  monitorButton.disabled = micBusy;
  monitorButton.textContent = monitoring ? '停止耳返' : '开启耳返';
  monitorButton.classList.toggle('active', monitoring);
  document.querySelector<HTMLElement>('#monitor-volume')!.hidden = !monitoring;
  const panel = document.querySelector<HTMLElement>('#console')!;
  panel.hidden = !session;
  if (!session) return;

  const micButton = document.querySelector<HTMLButtonElement>('#mic')!;
  micButton.disabled = micBusy || (!sending && !ready);
  micButton.textContent = micBusy ? '处理中…' : sending ? '停止麦克风' : '开启麦克风';
  micButton.classList.toggle('active', sending);
  const outputButton = document.querySelector<HTMLButtonElement>('#output')!;
  outputButton.disabled = outputBusy || (!output && !ready);
  outputButton.textContent = output ? '停止播放' : '在此播放';
  const resumeButton = document.querySelector<HTMLButtonElement>('#resume-playback')!;
  resumeButton.hidden = !output || !needsPlayback;
  resumeButton.disabled = !ready;
  outputButton.classList.toggle('active', output && !needsPlayback);
  const destinations = state.devices.filter(device => device.output && session && Object.hasOwn(state.routes[device.id] ?? {}, session.id));
  document.querySelector('#mic-caption')!.textContent = sending
    ? destinations.length ? `发送至 ${destinations.map(device => device.name).join('、')}` : '麦克风已开 · 等待分配输出'
    : '将本机麦克风作为音源';
  document.querySelector('#output-caption')!.textContent = output ? '通过本机默认设备播放' : '播放其他设备传来的声音';
  renderLatency();
  const rename = document.querySelector<HTMLInputElement>('#device-name')!;
  if (document.activeElement !== rename) rename.value = name;
  document.querySelector('#device-count')!.textContent = `${state.devices.length} 台在线`;

  const outputs = state.devices.filter(device => device.output);
  if (!outputs.some(device => device.id === selectedOutput)) {
    selectedOutput = outputs.find(device => device.id === session?.id)?.id ?? outputs[0]?.id ?? '';
  }
  setMarkup('#outputs', outputs.map(device => `<button type="button" class="chip ${device.id === selectedOutput ? 'chosen' : ''}" data-output="${device.id}" aria-pressed="${device.id === selectedOutput}">${escape(device.name)}${device.id === session?.id ? ' · 本机' : ''}</button>`).join('') || '<p class="muted">在任一设备点击「在此播放」后，它会出现在这里。</p>');

  const sources = state.devices.filter(device => device.source);
  if (!sources.some(device => device.id === selectedSource)) selectedSource = sources.find(device => device.id === session?.id)?.id ?? sources[0]?.id ?? '';
  const inputRoutes = state.routes[selectedOutput] ?? {};
  const eligible = sources.filter(device => device.id !== selectedOutput);
  setMarkup('#routes', selectedOutput && eligible.length ? eligible.map(device => {
    const level = inputRoutes[device.id];
    const enabled = level !== undefined;
    const blocked = !enabled && createsFeedbackLoop(state.routes, device.id, selectedOutput);
    return `<div class="route"><label class="route-name"><input type="checkbox" data-source="${device.id}" ${enabled ? 'checked' : ''} ${ready && !blocked ? '' : 'disabled'}><span>${escape(device.name)}${blocked ? '<small class="muted">会形成回传，已阻止</small>' : ''}</span></label><input type="range" min="0" max="100" value="${level ?? 80}" data-level="${device.id}" aria-label="${escape(device.name)}音量" ${enabled && ready ? '' : 'disabled'}><output>${enabled ? `${level}%` : '—'}</output></div>`;
  }).join('') : `<p class="muted">${selectedOutput ? '等待其他设备开启麦克风。' : '选择一个播放设备，分配它要听的音源。'}</p>`);

  setMarkup('#sources', sources.map(device => `<button type="button" class="chip ${device.id === selectedSource ? 'chosen' : ''}" data-effect-source="${device.id}" aria-pressed="${device.id === selectedSource}">${escape(device.name)}</button>`).join('') || '<p class="muted">开启麦克风后即可调节音效。</p>');
  const source = sources.find(device => device.id === selectedSource);
  document.querySelector<HTMLButtonElement>('#reset')!.disabled = !source || !ready;
  document.querySelector<HTMLElement>('#effects')!.hidden = !source;
  if (!source) return;
  const pitch = document.querySelector<HTMLInputElement>('#pitch')!;
  const reverb = document.querySelector<HTMLSelectElement>('#reverb')!;
  const wet = document.querySelector<HTMLInputElement>('#wet')!;
  const pitchLabel = document.querySelector<HTMLOutputElement>('#pitch-value')!;
  const wetLabel = document.querySelector<HTMLOutputElement>('#wet-value')!;
  const serverKey = JSON.stringify([source.id, source.effects]);
  if (pitch.dataset.snapshot !== serverKey) {
    pitch.dataset.snapshot = serverKey;
    pitch.value = String(source.effects.pitch);
    reverb.value = source.effects.reverb;
    wet.value = String(source.effects.wet);
  }
  pitchLabel.value = `${Number(pitch.value) > 0 ? '+' : ''}${pitch.value} 半音`;
  wetLabel.value = `${wet.value}%`;
  wet.disabled = !ready || reverb.value === 'off';
  pitch.disabled = reverb.disabled = !ready;
}

function setMarkup(selector: string, markup: string) {
  const element = document.querySelector<HTMLElement>(selector)!;
  if (element.dataset.markup === markup) return;
  element.dataset.markup = markup;
  element.innerHTML = markup;
}

app.innerHTML = `
<header class="top"><div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><div><strong>声场</strong><small>局域网音频</small></div></div><div class="top-actions"><span id="connection" class="connection"></span><button id="invite" class="ghost" type="button">连接设备</button></div></header>
<main>
  <p id="message" class="error" role="status" hidden></p>
  <form id="join" class="join card"><h1>加入声场</h1><p class="muted">让这台设备发送或播放局域网音频。</p><label>设备名称<input name="name" placeholder="例如：书房电脑" maxlength="40" required></label><label>配对码<input name="code" type="password" autocomplete="off" required></label><button class="primary" type="submit">加入</button></form>
  <div id="console" hidden>
    <section class="intro"><div><h1>音频控制台</h1><p class="muted">选好音源和播放设备，即可开始传输。</p></div><label class="device-label">本机名称<input id="device-name" maxlength="40"></label></section>
    <section class="actions" aria-label="本机收发">
      <article class="card action"><div class="action-heading"><span class="symbol" aria-hidden="true">◉</span><h2>麦克风</h2></div><p id="mic-caption" class="muted"></p><meter id="meter" aria-label="麦克风电平" min="0" max="1" value="0"></meter><button id="mic" class="primary" type="button"></button></article>
      <article class="card action"><div class="action-heading"><span class="symbol playback" aria-hidden="true">▶</span><h2>播放</h2></div><p id="output-caption" class="muted"></p><button id="output" class="secondary" type="button"></button><button id="resume-playback" class="ghost" type="button" hidden>恢复出声</button></article>
    </section>
    <p class="muted feedback-hint">设备靠近时请用耳机，或将扬声器远离麦克风，避免外放声被再次收录。</p>
    <div class="workspace">
      <section class="card"><div class="section-heading"><h2>音频路由</h2><span id="device-count" class="muted"></span></div><h3>播放设备</h3><div id="outputs" class="chips"></div><h3>接收的音源</h3><div id="routes"></div></section>
      <section class="card"><div class="section-heading"><h2>麦克风音效</h2><button id="reset" class="text-button" type="button">恢复原声</button></div><div id="sources" class="chips"></div><div id="effects" hidden><label class="effect-label" for="pitch">升降调<output id="pitch-value"></output></label><input id="pitch" type="range" min="-12" max="12" value="0"><label class="effect-label" for="reverb">混响空间</label><select id="reverb"><option value="off">关闭</option><option value="room">小房间</option><option value="hall">大厅</option></select><label class="effect-label" for="wet">混响强度<output id="wet-value"></output></label><input id="wet" type="range" min="0" max="70" value="25"></div></section>
    </div>
    <section id="playback-latency" class="card latency" hidden>
      <div class="section-heading"><h2>本机接收延迟</h2><label id="latency-preference"><input id="low-latency" type="checkbox">低延迟</label></div>
      <p id="latency-mode-note" class="muted"></p>
      <p id="latency-empty" class="muted">等待接收音源。</p>
      <table id="latency-table" hidden><thead><tr><th scope="col">音源</th><th scope="col">接收缓冲</th><th scope="col">到 NAS 往返</th></tr></thead><tbody id="latency-rows"></tbody></table>
      <p class="muted">这里只测接收链路。手机采集、升降调和蓝牙输出的耗时需另外考虑。</p>
    </section>
  </div>
  <section id="local-monitor" class="card latency" aria-labelledby="monitor-title">
    <div class="section-heading"><h2 id="monitor-title">本机耳返</h2><button id="monitor" class="primary" type="button">开启耳返</button></div>
    <p class="muted">直接听本机麦克风的原声。请先戴上耳机，避免外放啸叫。</p>
    <div id="monitor-volume" hidden><label class="effect-label" for="monitor-level">耳返音量<output id="monitor-value" for="monitor-level">25%</output></label><input id="monitor-level" type="range" min="0" max="100" value="25"></div>
  </section>
</main>
<dialog id="share" class="card"><div class="section-heading"><h2>连接设备</h2><form method="dialog"><button class="ghost" aria-label="关闭">关闭</button></form></div><p class="muted">用同一局域网的设备扫码打开，再输入配对码。</p><img id="qr" width="184" height="184" alt="本页地址二维码" hidden><input id="share-link" readonly aria-label="局域网访问地址"><button id="copy" class="primary" type="button">复制地址</button></dialog>`;

const joinForm = document.querySelector<HTMLFormElement>('#join')!;
joinForm.querySelector<HTMLInputElement>('[name=name]')!.value = name;
joinForm.addEventListener('submit', event => {
  event.preventDefault();
  const fields = new FormData(joinForm);
  name = String(fields.get('name')).trim();
  code = String(fields.get('code')).trim();
  if (!name || !code) return;
  error = '';
  void connect();
});

document.querySelector('#mic')!.addEventListener('click', () => void toggleMic());
document.querySelector('#monitor')!.addEventListener('click', () => void toggleMic(true));
document.querySelector('#monitor-level')!.addEventListener('input', event => {
  monitorVolume = Number((event.target as HTMLInputElement).value);
  document.querySelector('#monitor-value')!.textContent = `${monitorVolume}%`;
  if (monitoring) mic?.setMonitor(true, monitorVolume / 100);
});
document.querySelector('#output')!.addEventListener('click', () => void toggleOutput());
document.querySelector('#device-name')!.addEventListener('change', event => {
  name = (event.target as HTMLInputElement).value.trim() || name;
  localStorage.setItem('audio-name', name);
  announce();
  render();
});

document.querySelector('#outputs')!.addEventListener('click', event => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-output]');
  if (button?.dataset.output) selectedOutput = button.dataset.output;
  render();
});
document.querySelector('#sources')!.addEventListener('click', event => {
  const button = (event.target as Element).closest<HTMLButtonElement>('[data-effect-source]');
  if (button?.dataset.effectSource) selectedSource = button.dataset.effectSource;
  render();
});
document.querySelector('#resume-playback')!.addEventListener('click', async () => {
  try {
    await room.startAudio();
    needsPlayback = !room.canPlaybackAudio;
    status(needsPlayback ? '浏览器暂时无法播放，请再次点击恢复出声。' : '');
  } catch {
    status('浏览器暂时无法播放，请再次点击恢复出声。');
  }
});
document.querySelector('#routes')!.addEventListener('change', event => {
  const input = event.target as HTMLInputElement;
  const source = input.dataset.source ?? input.dataset.level;
  if (!source) return;
  const volume = input.dataset.level ? Number(input.value) : input.checked ? 80 : null;
  send({ type: 'route', source, output: selectedOutput, volume });
});
document.querySelector('#routes')!.addEventListener('input', event => {
  const input = event.target as HTMLInputElement;
  if (input.dataset.level && input.nextElementSibling) input.nextElementSibling.textContent = `${input.value}%`;
});

const pitchInput = document.querySelector<HTMLInputElement>('#pitch')!;
const reverbInput = document.querySelector<HTMLSelectElement>('#reverb')!;
const wetInput = document.querySelector<HTMLInputElement>('#wet')!;
for (const control of [pitchInput, reverbInput, wetInput]) {
  control.addEventListener('change', () => {
    send({ type: 'effects', id: selectedSource, effects: {
      pitch: Number(pitchInput.value), reverb: reverbInput.value, wet: Number(wetInput.value),
    } });
  });
}
pitchInput.addEventListener('input', render);
wetInput.addEventListener('input', render);
document.querySelector('#reset')!.addEventListener('click', () => send({ type: 'effects', id: selectedSource, effects: original }));

const lowLatencyInput = document.querySelector<HTMLInputElement>('#low-latency')!;
lowLatencyInput.checked = lowLatency && supportsBufferTarget;
document.querySelector<HTMLElement>('#latency-preference')!.hidden = !supportsBufferTarget;
document.querySelector('#latency-mode-note')!.textContent = supportsBufferTarget
  ? '低延迟模式请求较短缓冲，网络波动时可能出现断续。'
  : '当前浏览器自动调节接收缓冲。';
lowLatencyInput.addEventListener('change', () => {
  lowLatency = lowLatencyInput.checked;
  localStorage.setItem('audio-low-latency', String(lowLatency));
  for (const { track, latency } of playing.values()) latency.applyPreference(track, lowLatency);
});

const share = document.querySelector<HTMLDialogElement>('#share')!;
const link = document.querySelector<HTMLInputElement>('#share-link')!;
link.value = shareUrl;
document.querySelector('#invite')!.addEventListener('click', () => {
  const image = document.querySelector<HTMLImageElement>('#qr')!;
  if (qr) { image.src = qr; image.hidden = false; }
  share.showModal();
});
document.querySelector('#copy')!.addEventListener('click', async event => {
  const button = event.currentTarget as HTMLButtonElement;
  try { await navigator.clipboard.writeText(shareUrl); button.textContent = '已复制'; }
  catch { link.select(); }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (mic && mic.context.state !== 'running') {
    const graph = mic;
    void graph.context.resume().then(() => {
      if (mic === graph && graph.context.state !== 'running') status('音频采集已暂停，请重新开启麦克风。');
    }).catch(() => status('音频采集已暂停，请重新开启麦克风。'));
  }
});

const meter = document.querySelector<HTMLMeterElement>('#meter')!;
function tick() {
  if (mic) {
    mic.analyser.getFloatTimeDomainData(spectrum);
    let energy = 0;
    for (const sample of spectrum) energy += sample * sample;
    meter.value = Math.min(1, Math.sqrt(energy / spectrum.length) * 4);
  } else if (meter.value) meter.value = 0;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
render();
window.setTimeout(sampleLatency, 1000);
