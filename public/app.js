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
function signedOut() { stopStreams(); tiles.clear(); $('grid').replaceChildren(); cameras=[]; focused=null; document.querySelectorAll('dialog[open]').forEach(d=>d.close()); $('library').hidden=true; $('login').hidden=false; $('logout').hidden=true; }
async function load() {
  cameras = await api('cameras'); $('login').hidden=true; $('library').hidden=false; $('logout').hidden=false;
  render();
}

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
            $('settings').hidden = false;
            $('detail-status').textContent = camera.host;
          } : undefined;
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
    const name = document.createElement('strong');
    name.textContent = camera.name;
    const host = document.createElement('span');
    host.textContent = camera.host + ' ↗';
    info.append(name, host);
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
    $('iso').disabled=!e.supported||e.minimum===e.maximum;$('exposure-reading').textContent=`Actual ISO ${Math.round(e.iso)} · ${(e.seconds*1000).toFixed(1)} ms · Range ${Math.round(e.minimum)}–${Math.round(e.maximum)}`;isoUI();}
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
$('detail').addEventListener('close',()=>{focused=null;stopStreams();observeFeeds();});
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>{if(b.dataset.close==='detail'&&pending)return;$(b.dataset.close).close();});
$('help-button').onclick = () => { stopStreams(); $('help').showModal(); };
for (const id of ['help', 'add-dialog']) $(id).addEventListener('close', observeFeeds);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopStreams(); else observeFeeds();
});
window.addEventListener('pagehide', stopStreams);
window.addEventListener('pageshow', event => {
  if (event.persisted && !document.hidden) document.dispatchEvent(new Event('visibilitychange'));
});
load().catch(()=>{});
