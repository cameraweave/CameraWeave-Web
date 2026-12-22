const $ = id => document.getElementById(id);
let cameras = [], focused = null, state = null, isoEdited = false, settingsEdited = false, pending = false;
async function api(path, method = 'GET', data, signal) {
  const sdp = typeof data === 'string';
  const response = await fetch('/api/' + path, {method,
    headers: {'Content-Type': sdp ? 'application/sdp' : 'application/json', 'X-Camweave-Control': '1'},
    body: sdp ? data : JSON.stringify(data), signal: AbortSignal.any([AbortSignal.timeout(sdp ? 20000 : 15000), ...(signal ? [signal] : [])])});

  const result = await response.json();
  if (!response.ok) { if (response.status === 401 && path !== 'login') signedOut(); throw Object.assign(Error(result.error || 'Request failed.'), {status: response.status}); }
  return result;
}
function signedOut() { cameraAudio.stop(); stopStreams(); tiles.clear(); $('grid').replaceChildren(); cameras=[]; focused=null; document.querySelectorAll('dialog[open]').forEach(d=>d.close()); $('library').hidden=true; $('login').hidden=false; $('logout').hidden=true; }
async function load() {
  cameras = await api('cameras'); $('login').hidden=true; $('library').hidden=false; $('logout').hidden=false;
  render();
}

// Live audio with the open camera: listen to it, and push-to-talk. The browser connects to the
// camera directly; this server relays signaling. Microphone access needs this page on HTTPS or localhost.
const cameraAudio = (() => {
  const panel = $('audio-controls'), listenButton = $('listen'), talkButton = $('talk'), note = $('audio-state'), out = $('audio-out'), volumeControl = $('volume-control'), volume = $('volume');
  const speakerControl = $('speaker-volume-control'), speaker = $('speaker-volume'), speakerValue = $('speaker-volume-value');
  const canTalk = !!(window.isSecureContext && navigator.mediaDevices?.getUserMedia);
  let camera = null, allowed = null, controls = true, speakerEditing = false, speakerHold = 0, speakerSending = false, speakerQueued = null, listening = false, held = false, talking = false, voice = null, mic = null;
  let renew = null, idle = null, retry = null, keepAlive = null, notice = '';
  function render() {
    const show = !!camera && !!allowed && (allowed.listen || allowed.talk);
    panel.hidden = !show;
    if (!show) return;
    listenButton.hidden = !allowed.listen;
    listenButton.setAttribute('aria-pressed', String(listening));
    volumeControl.hidden = !allowed.listen || !listening;
    talkButton.hidden = !allowed.talk;
    // Talk-back volume on the camera's speaker: any viewer may set it, even one that cannot talk here.
    const range = Array.isArray(allowed.volumeRange) && typeof allowed.volume === 'number' ? allowed.volumeRange : null;
    speakerControl.hidden = !allowed.talk || !range;
    if (range) {
      speaker.min = String(Math.round(range[0] * 100)); speaker.max = String(Math.round(range[1] * 100));
      if (!speakerEditing && Date.now() > speakerHold) speaker.value = String(Math.round(allowed.volume * 100));
      speakerValue.textContent = speaker.value + '%';
      speaker.disabled = !controls;
    }
    talkButton.disabled = !canTalk;
    talkButton.classList.toggle('active', talking);
    talkButton.textContent = talking ? 'Talking…' : 'Hold to talk';
    note.textContent = notice || (!canTalk && allowed.talk ? 'Push-to-talk needs this page on HTTPS (for example Tailscale Serve) or localhost.'
      : allowed.talking && !talking ? 'Another viewer is talking.' : '');
  }
  function close() {
    clearTimeout(idle); idle = null; clearInterval(keepAlive); keepAlive = null;
    if (voice) {
      const previous = voice; voice = null; previous.pc.close();
      if (previous.key) void fetch(`/api/cameras/${previous.camera}/audio?peer=${encodeURIComponent(previous.key)}`,
        {method: 'DELETE', headers: {'X-Camweave-Control': '1'}, keepalive: true}).catch(() => {});
    }
    if (mic) { mic.getTracks().forEach(track => track.stop()); mic = null; }
    out.srcObject = null;
  }
  function open(send) {
    if (voice && (voice.send || !send)) return voice.ready;
    close();
    const pc = new RTCPeerConnection({iceServers: []});
    const attempt = voice = {pc, send, camera: camera.id, key: null, ready: null};
    attempt.ready = (async () => {
      try {
        if (send) {
          try { mic = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true}}); }
          catch { if (voice === attempt) { close(); held = false; notice = 'Allow microphone access in your browser to talk.'; render(); } return false; }
          if (voice !== attempt) { mic.getTracks().forEach(track => track.stop()); return false; }
          const track = mic.getAudioTracks()[0]; track.enabled = false;
          pc.addTransceiver(track, {direction: 'sendrecv'});
        } else pc.addTransceiver('audio', {direction: 'recvonly'});
        pc.ontrack = event => {
          if (voice !== attempt) return;
          out.srcObject = event.streams[0] ?? new MediaStream([event.track]);
          out.muted = !listening; out.play().catch(() => {});
        };
        pc.onconnectionstatechange = () => { if (voice === attempt && pc.connectionState === 'failed') { close(); again(send); } };
        await pc.setLocalDescription(await pc.createOffer());
        await waitForIce(pc);
        if (voice !== attempt) return false;
        const answer = await api(`cameras/${attempt.camera}/audio`, 'POST', pc.localDescription.sdp);
        if (voice !== attempt) return false;
        attempt.key = answer.id;
        await pc.setRemoteDescription({type: 'answer', sdp: answer.sdp});
        // The server releases sessions it has not heard about for a minute.
        keepAlive = setInterval(() => { if (voice === attempt) api(`cameras/${attempt.camera}/status?peer=${encodeURIComponent(attempt.key)}`).catch(() => {}); }, 20000);
        return true;
      } catch (error) {
        if (voice !== attempt) return false;
        close();
        if ([403, 503, 502].includes(error.status)) { listening = false; held = false; notice = error.message; render(); }
        else again(send);
        return false;
      }
    })();
    return attempt.ready;
  }
  function again(send) {
    clearTimeout(retry);
    if (!listening && !held) return;
    retry = setTimeout(() => { retry = null; if (listening || held) void open(send && held); }, 2000);
  }
  function closeWhenIdle() {
    clearTimeout(idle);
    if (listening || held || !voice) return;
    idle = setTimeout(() => { idle = null; if (!listening && !held) close(); }, 10000);
  }
  async function talk(on) {
    if (!voice?.key) return 0;
    try { await api(`cameras/${voice.camera}/talk`, 'POST', {peer: voice.key, on}); return 202; }
    catch (error) { return error.status || 0; }
  }
  async function start() {
    if (!canTalk || !allowed?.talk || held) return;
    held = true; notice = ''; clearTimeout(idle); note.textContent = 'Connecting…';
    if (!await open(true) || !held) { render(); return; }
    const status = await talk(true);
    if (!held) { if (status === 202) void talk(false); return; }
    if (status === 202) {
      talking = true; mic?.getAudioTracks().forEach(track => { track.enabled = true; });
      clearInterval(renew);
      renew = setInterval(async () => {
        if (held && await talk(true) === 409) { mic?.getAudioTracks().forEach(track => { track.enabled = false; }); talking = false; notice = 'Another viewer is talking.'; render(); }
      }, 3000);
    } else notice = status === 409 ? 'Another viewer is talking.' : 'Talk-back is off on this camera.';
    render();
  }
  function end() {
    if (!held) return;
    held = false; clearInterval(renew); renew = null;
    mic?.getAudioTracks().forEach(track => { track.enabled = false; });
    if (talking) void talk(false);
    talking = false; render(); closeWhenIdle();
  }
  // Listening volume on this browser, 0–100 % of the system volume, remembered between visits.
  try { const saved = localStorage.getItem('camweaveVolume'); if (saved !== null && Number(saved) >= 0 && Number(saved) <= 1) out.volume = Number(saved); } catch {}
  volume.value = String(Math.round(out.volume * 100));
  volume.oninput = () => {
    out.volume = Math.min(1, Math.max(0, Number(volume.value) / 100));
    try { localStorage.setItem('camweaveVolume', String(out.volume)); } catch {}
  };
  // The camera follows the slider while it moves: one request at a time, then only the latest value.
  async function sendSpeaker() {
    if (speakerSending || speakerQueued === null || !camera) return;
    const level = speakerQueued, target = camera.id; speakerQueued = null; speakerSending = true;
    try { await api(`cameras/${target}/volume`, 'POST', {level}); if (allowed && camera?.id === target) allowed.volume = level; }
    catch (error) { if (error.status === 403) { controls = false; speakerQueued = null; notice = error.message; render(); } }
    finally { speakerSending = false; speakerHold = Date.now() + 2500; }
    await sendSpeaker();
  }
  speaker.oninput = () => {
    speakerEditing = true; speakerValue.textContent = speaker.value + '%';
    if (!camera || !allowed?.talk || !controls) return;
    speakerQueued = Number(speaker.value) / 100; speakerHold = Date.now() + 2500; void sendSpeaker();
  };
  speaker.onchange = () => { speakerEditing = false; speakerHold = Date.now() + 2500; };
  listenButton.onclick = () => {
    listening = !listening; notice = ''; out.muted = !listening;
    if (listening) { clearTimeout(idle); out.play().catch(() => {}); void open(voice?.send ?? false); }
    else closeWhenIdle();
    render();
  };
  talkButton.onpointerdown = event => { event.preventDefault(); talkButton.setPointerCapture?.(event.pointerId); void start(); };
  talkButton.onpointerup = end; talkButton.onpointercancel = end; talkButton.onlostpointercapture = end;
  talkButton.onkeydown = event => { if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) { event.preventDefault(); void start(); } };
  talkButton.onkeyup = event => { if (event.key === ' ' || event.key === 'Enter') end(); };
  talkButton.oncontextmenu = event => event.preventDefault();
  return {
    sync(status, target) {
      if (camera?.id !== target?.id) this.stop();
      camera = target;
      allowed = status && status.streaming !== false && status.audio ? status.audio : null;
      controls = status?.remoteControlsAllowed !== false;
      if (listening && !allowed?.listen) { listening = false; out.muted = true; closeWhenIdle(); }
      if (held && !allowed?.talk) end();
      if (!allowed && voice && !held) close();
      render();
    },
    stop() { end(); listening = false; clearTimeout(retry); close(); notice = ''; camera = null; allowed = null; render(); }
  };
})();

// The camera device's battery: a small icon and the percentage, with a bolt while charging.
function batteryTag(status) {
  const b = status?.battery;
  const level = b && Number.isInteger(b.level) && b.level >= 0 && b.level <= 100 ? b.level : null;
  if (level === null) return null;
  const charging = b.charging === true, low = !charging && level <= 20, tone = low ? '#c42b1c' : 'currentColor';
  const tag = document.createElement('span');
  tag.className = 'battery';
  tag.setAttribute('role', 'img');
  const label = `Battery ${level}%` + (charging ? ' · Charging' : '');
  tag.setAttribute('aria-label', label);
  tag.title = label;
  // Charging: a full green battery with a bolt. Otherwise the percentage inside the battery, red at 20 % or less.
  tag.innerHTML = `<svg viewBox="0 0 29 13" aria-hidden="true"><rect x=".6" y=".6" width="25" height="11.8" rx="3.4" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="26.6" y="4" width="1.8" height="5" rx=".8" fill="currentColor"/>` +
    (charging ? `<rect x="2" y="2" width="22" height="9" rx="2.2" fill="#34a853"/><path d="M14.2 2.6 9.6 7.2h3l-1 3.6 4.8-4.8h-3Z" fill="#fff"/>`
      : `<rect x="2" y="2" width="${Math.max(1.5, 22 * level / 100).toFixed(1)}" height="9" rx="2.2" fill="${tone}" fill-opacity=".28"/><text x="13" y="9.6" text-anchor="middle" font-size="8.6" font-weight="700" font-family="system-ui,-apple-system,sans-serif" fill="${tone}">${level}</text>`) + `</svg>`;
  return tag;
}

// Zoom steps of a phone camera's own lenses (0.5× / 1× / 2×), over the picture like in its camera app.
const cameraZoom = (() => {
  const panel = $('zoom-steps');
  const label = value => (Number.isInteger(value) ? value : value.toFixed(1)) + '×';
  let camera = null, status = null, busy = false, key = '';
  function render() {
    const steps = status?.capabilities?.zoomSteps ?? [];
    panel.hidden = steps.length < 2 || status.streaming === false || status.remoteControlsAllowed === false ||
      !Number.isFinite(status.zoom) || !status.session;
    if (panel.hidden) return;
    // Rebuild only on a change, so a status update never swallows a click.
    const next = JSON.stringify([steps, status.zoom, busy]);
    if (next === key) return;
    key = next;
    panel.replaceChildren(...steps.map(value => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label(value);
      button.setAttribute('aria-label', 'Zoom ' + label(value));
      button.setAttribute('aria-pressed', String(Math.abs(value - status.zoom) < 0.05));
      button.disabled = busy;
      button.onclick = () => pick(value);
      return button;
    }));
  }
  async function pick(value) {
    if (busy || !camera || !status || Math.abs(value - status.zoom) < 0.05) return;
    const target = camera;
    busy = true; render();
    try {
      const command = {session: status.session, value};
      if (status.lens) command.lens = status.lens;
      await api(`cameras/${target.id}/zoom`, 'POST', command);
      if (camera?.id === target.id && status) status = {...status, zoom: value};
    } catch (error) { if (camera?.id === target.id) $('apply-result').textContent = error.message; }
    finally { busy = false; render(); }
  }
  return {
    sync(data, target) { if (!busy || camera?.id !== target?.id) { camera = target; status = data; } render(); },
    stop() { camera = null; status = null; render(); }
  };
})();

const tiles = new Map();
const playing = new Map();
const starting = new Map();
let observer;
function stopFeed(element) {
  clearTimeout(starting.get(element));
  starting.delete(element);
  playing.get(element)?.();
  playing.delete(element);
}
function stopStreams() {
  observer?.disconnect();
  observer = null;
  for (const element of starting.keys()) stopFeed(element);
  for (const element of playing.keys()) stopFeed(element);
}
function observeFeeds() {
  if (document.hidden || $('library').hidden || $('help').open || $('add-dialog').open) return;
  const detail = $('detail-feed');
  if (!observer) observer = new IntersectionObserver((entries, source) => {
    if (source !== observer || document.hidden) return;
    for (const {target, isIntersecting, intersectionRect} of entries) {
      const camera = target === detail ? focused : tiles.get(target);
      if (!camera || !isIntersecting || !intersectionRect.width || !intersectionRect.height) {
        stopFeed(target);
      } else if (!starting.has(target) && !playing.has(target)) {
        starting.set(target, setTimeout(() => {
          starting.delete(target);
          if (observer !== source || document.hidden) return;
          const onStatus = target === detail ? data => {
            if (focused?.id !== camera.id || pending) return;
            showState(data, state === null);
            cameraAudio.sync(data, camera);
            cameraZoom.sync(data, camera);
            $('settings').hidden = false;
            const battery = batteryTag(data);
            $('detail-status').replaceChildren(camera.host, ...(battery ? [battery] : []));
          } : data => {
            const slot = target.parentElement?.querySelector('.battery-slot');
            const battery = batteryTag(data);
            const badges = [];
            if (data?.recording === true) {
              const rec = document.createElement('span');
              rec.className = 'rec';
              rec.textContent = '● REC';
              badges.push(rec);
            }
            if (battery) badges.push(battery);
            slot?.replaceChildren(...badges);
          };
          playing.set(target, cameraFeed(camera, target, {preview: target !== detail, onStatus}));
        }, 150));
      }
    }
  }, {threshold: [0, 0.000001]});
  if (focused) observer.observe(detail);
  else for (const element of tiles.keys()) observer.observe(element);
}
function render() {
  $('empty').hidden = !!cameras.length;
  $('summary').textContent = cameras.length + (cameras.length === 1 ? ' saved camera' : ' saved cameras');
  const ids = new Set(cameras.map(camera => camera.id));
  for (const [element, camera] of tiles) {
    if (ids.has(camera.id)) continue;
    observer?.unobserve(element);
    stopFeed(element);
    tiles.delete(element);
    element.parentElement.remove();
  }
  const existing = new Set(Array.from(tiles.values(), camera => camera.id));
  for (const camera of cameras) {
    if (existing.has(camera.id)) continue;
    const card = document.createElement('button');
    card.className = 'camera';
    card.setAttribute('aria-label', 'Open ' + camera.name);
    const picture = document.createElement('div');
    picture.className = 'feed';
    const info = document.createElement('div');
    info.className = 'info';
    // Name on its own line, cut with "…"; the address, REC and battery on the line below, so
    // every card in a row is the same height (same as the apps, 2026-12-17).
    const title = document.createElement('div');
    title.className = 'row';
    const name = document.createElement('strong');
    name.textContent = camera.name;
    name.title = camera.name;
    const arrow = document.createElement('span');
    arrow.textContent = '↗';
    title.append(name, arrow);
    const line = document.createElement('div');
    line.className = 'row';
    const host = document.createElement('span');
    host.className = 'host';
    host.textContent = camera.host;
    const battery = document.createElement('span');
    battery.className = 'battery-slot';
    line.append(host, battery);
    info.append(title, line);
    card.append(picture, info);
    card.onclick = () => openCamera(camera);
    $('grid').append(card);
    tiles.set(picture, camera);
  }
  observeFeeds();
}
function validExposure(e) {return e && [e.iso,e.selectedISO,e.minimum,e.maximum,e.seconds].every(Number.isFinite)&&e.minimum>=1&&e.maximum>=e.minimum&&e.maximum<=10000000&&e.iso>0&&e.iso<=10000000;}
function selectedISO() {const e=state.exposure;return Math.min(e.maximum,Math.max(e.minimum,Math.round(e.minimum*Math.pow(e.maximum/e.minimum,Number($('iso').value)))));}
function isoUI() {$('iso-label').hidden=$('mode').value==='auto';if(state&&validExposure(state.exposure))$('iso-value').textContent=selectedISO();}
function setOptions(select, choices, wanted, label) {
  const options = choices.map(value => new Option(label(value), String(value)));
  const previous = Array.from(select.options);
  if (options.length !== previous.length || options.some((opt, i) => opt.value !== previous[i].value || opt.text !== previous[i].text)) {
    select.replaceChildren(...options);
  }
  select.value = String(choices.includes(wanted) ? wanted : choices[0] ?? '');
}
function cameraChoices(data, draft) {
  const lens = $('lens'), quality = $('quality'), fps = $('fps');
  const wantedQuality = draft ? Number(quality.value) : data.quality;
  const wantedFPS = draft ? Number(fps.value) : data.fps;
  const lenses = Object.keys(data.lenses ?? {});
  setOptions(lens, lenses, draft ? lens.value : data.lens, key =>
    data.lenses[key].camera?.name || (key === 'rear' ? 'Rear camera' : key === 'front' ? 'Front camera' : key));
  $('lens-label').hidden = !lenses.length;
  const capabilities = data.lenses?.[lens.value] ?? data.capabilities;
  // Older cameras only report rates for the active quality.
  const rates = capabilities?.frameRatesByQuality ?? {[data.quality]: data.supportedFPS ?? [data.fps]};
  const available = Object.keys(rates).filter(q => rates[q].length).map(Number).sort((a, b) => a - b);
  const preferred = (values, target) => values.filter(n => n <= target).at(-1) ?? values[0];
  setOptions(quality, available, preferred(available, wantedQuality), n => n === 2160 ? '4K' : n + 'p');
  const validRates = rates[quality.value] ?? [];
  setOptions(fps, validRates, preferred(validRates, wantedFPS), n => n + ' FPS');
}
function updateControlAccess() {
  const off = state.streaming === false, locked = state.remoteControlsAllowed === false;
  const disabled = pending || off || locked;
  for (const id of ['quality', 'fps', 'lens', 'mode', 'iso', 'apply']) $(id).disabled = disabled;
  $('apply').disabled ||= !$('quality').value || !$('fps').value;
  const e = state.exposure;
  $('iso').disabled ||= !validExposure(e) || !e.supported || e.minimum === e.maximum;
  $('control-state').textContent = off ? 'Camera streaming is off.' : locked ? 'Remote controls are disabled on this camera.' : '';
}
function showState(data, initialize) {
  state = data;
  if (initialize) { settingsEdited = false; isoEdited = false; }
  cameraChoices(data, settingsEdited);
  const valid=validExposure(data.exposure);$('iso-controls').hidden=!valid;$('iso-unavailable').hidden=!!valid;
  if(valid){const e=data.exposure;$('mode').options[1].disabled=!e.supported;
    if(!isoEdited){$('mode').value=e.automatic?'auto':'manual';const iso=e.automatic?e.iso:e.selectedISO;$('iso').value=e.maximum===e.minimum?0:Math.log(Math.min(e.maximum,Math.max(e.minimum,iso))/e.minimum)/Math.log(e.maximum/e.minimum);}
    $('iso').disabled=!e.supported||e.minimum===e.maximum;isoUI();}
  updateControlAccess();
}
function openCamera(camera) {
  focused=camera;state=null;isoEdited=false;stopStreams();$('detail-name').textContent=camera.name;$('detail-feed').replaceChildren();$('apply-result').textContent='';$('detail-status').textContent='Connecting…';$('settings').hidden=true;$('detail').showModal();observeFeeds();
}
async function confirmSettings(id, matches) {
  for(let i=0;i<10;i++){await new Promise(r=>setTimeout(r,750));const data=await api(`cameras/${id}/status`);if(matches(data))return data;}
  throw Error('Not confirmed. Your choices are kept — check the camera and try again.');
}
$('settings').onsubmit=async event=>{
  event.preventDefault();if(pending||!state||!focused||$('apply').disabled)return;const id=focused.id;
  const quality=Number($('quality').value),fps=Number($('fps').value),exposure=isoEdited?{mode:$('mode').value,iso:selectedISO()}:null;
  const lens = $('lens').value;
  pending=true;updateControlAccess();$('apply-result').textContent='Applying settings…';
  try {
    let data=state;
    if (data.quality !== quality || data.fps !== fps || (lens && data.lens !== lens)) {
      const settings = {quality, fps};
      if (lens) settings.lens = lens;
      await api(`cameras/${id}/settings`, 'POST', settings);
      data = await confirmSettings(id, d => d.quality === quality && d.fps === fps && (!lens || d.lens === lens));
    }
    if(exposure){if(!validExposure(data.exposure))throw Error('ISO is currently unavailable.');exposure.iso=Math.min(data.exposure.maximum,Math.max(data.exposure.minimum,exposure.iso));await api(`cameras/${id}/exposure`,'POST',exposure);data=await confirmSettings(id,d=>validExposure(d.exposure)&&d.exposure.automatic===(exposure.mode==='auto')&&(exposure.mode==='auto'||Math.abs(d.exposure.iso-exposure.iso)<=Math.max(2,exposure.iso*.02)));}
    if(focused?.id===id){showState(data,true);$('apply-result').textContent='Settings applied.';}
  }catch(e){
    if (e.status === 403 && state) state.remoteControlsAllowed = false;
    $('apply-result').textContent=e.message;
  }finally{pending=false;if(state)updateControlAccess();}
};
for (const id of ['lens', 'quality', 'fps']) $(id).onchange = () => {
  settingsEdited = true;
  cameraChoices(state, true);
  updateControlAccess();
};
$('mode').onchange=()=>{isoEdited=true;if($('mode').value==='manual'&&state?.exposure?.automatic){const e=state.exposure;$('iso').value=e.maximum===e.minimum?0:Math.log(Math.min(e.maximum,Math.max(e.minimum,e.iso))/e.minimum)/Math.log(e.maximum/e.minimum);}isoUI();};
$('iso').oninput=()=>{isoEdited=true;isoUI();};
$('login-form').onsubmit=async event=>{event.preventDefault();$('login-error').textContent='';try{await api('login','POST',{password:$('password').value});$('password').value='';await load();}catch(e){$('login-error').textContent=e.message;}};
$('logout').onclick=async()=>{try{await api('logout','POST',{});signedOut();}catch(e){$('notice').textContent=e.message;}};
$('add-button').onclick=()=>{$('add-error').textContent='';$('add-form').reset();stopStreams();$('add-dialog').showModal();};
$('add-form').onsubmit=async event=>{event.preventDefault();try{await api('cameras','POST',{name:$('camera-name').value,url:$('camera-url').value});$('camera-url').value='';$('add-dialog').close();await load();}catch(e){$('add-error').textContent=e.message;}};
$('remove').onclick=async()=>{if(pending||!focused||!confirm(`Remove “${focused.name}” from this server? You can add it again using its viewing link.`))return;try{await api(`cameras/${focused.id}`,'DELETE');$('detail').close();await load();}catch(e){$('apply-result').textContent=e.message;}};
$('detail').addEventListener('cancel',e=>{if(pending)e.preventDefault();});
$('detail').addEventListener('close',()=>{focused=null;cameraAudio.stop();cameraZoom.stop();stopStreams();observeFeeds();});
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>{if(b.dataset.close==='detail'&&pending)return;$(b.dataset.close).close();});
$('help-button').onclick = () => { stopStreams(); $('help').showModal(); };
for (const id of ['help', 'add-dialog']) $(id).addEventListener('close', observeFeeds);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { cameraAudio.stop(); stopStreams(); } else observeFeeds();
});
window.addEventListener('pagehide', () => { cameraAudio.stop(); stopStreams(); });
window.addEventListener('pageshow', event => {
  if (event.persisted && !document.hidden) document.dispatchEvent(new Event('visibilitychange'));
});
load().catch(()=>{});
