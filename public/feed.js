const unsupportedHEVC = 'HEVC playback is unavailable. Use a current browser and device with WebRTC H.265 decoding.';

function waitForIce(pc) {
  return new Promise((resolve, reject) => {
    const finish = () => {
      if (pc.iceGatheringState === 'complete') done();
      else if (pc.signalingState === 'closed') done(Error('Video session closed.'));
    };
    const done = error => {
      clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', finish);
      pc.removeEventListener('signalingstatechange', finish);
      if (error) reject(error); else resolve();
    };
    const timeout = setTimeout(() => done(Error('Camera network negotiation timed out.')), 5000);
    pc.addEventListener('icegatheringstatechange', finish);
    pc.addEventListener('signalingstatechange', finish);
    finish();
  });
}

// One player owns one visible tile, its status polling, and its camera-side peer.
function cameraFeed(camera, element, {preview = false, onStatus} = {}) {
  const base = 'cameras/' + camera.id;
  const overlay = document.createElement('span');
  overlay.className = 'overlay';
  element.append(overlay);
  const polling = new AbortController();
  let active = true, player, timer;
  function message(text) {
    overlay.textContent = text;
    overlay.hidden = !text;
  }
  function release(id) {
    if (id) void fetch('/api/' + base + '/webrtc?peer=' + encodeURIComponent(id), {
      method: 'DELETE', headers: {'X-Camweave-Control': '1'}, keepalive: true
    }).catch(() => {});
  }
  function closePlayer() {
    if (!player) return;
    const previous = player;
    player = null;
    clearTimeout(previous.watchdog);
    previous.pc?.close();
    previous.socket?.close();
    if (previous.url) URL.revokeObjectURL(previous.url);
    release(previous.id);
    if (previous.node.tagName === 'VIDEO') previous.node.srcObject = null;
    previous.node.removeAttribute('src');
    previous.node.remove();
  }
  async function connect(status, key, hevc) {
    const node = document.createElement(hevc ? 'video' : 'img');
    const current = player = {node, key};
    node.setAttribute('aria-label', camera.name + ' live view');
    element.prepend(node);
    function failed(text) {
      if (player !== current) return;
      closePlayer();
      message(text);
    }
    message('Connecting…');
    if (!hevc && preview) {
      // Grid previews use independent sockets so a wall of legacy cameras
      // cannot starve status and control requests on an HTTP/1.1 deployment.
      const url = new URL('/api/' + base + '/preview', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = current.socket = new WebSocket(url);
      socket.onmessage = ({data}) => {
        if (player !== current || current.url) return;
        current.url = URL.createObjectURL(new Blob([data], {type: 'image/jpeg'}));
        node.src = current.url;
      };
      node.onload = () => {
        if (player !== current) return;
        URL.revokeObjectURL(current.url);
        current.url = null;
        message('');
      };
      node.onerror = () => failed('Invalid camera image. Reconnecting…');
      socket.onclose = () => failed('Camera stream interrupted. Reconnecting…');
      return;
    }
    if (!hevc) {
      node.onload = () => { if (player === current) message(''); };
      node.onerror = () => failed('Camera stream interrupted. Reconnecting…');
      node.src = '/api/' + base + '/stream?t=' + Date.now();
      // The proxy bounds each multipart response to 60 seconds.
      current.watchdog = setTimeout(() => failed('Refreshing camera stream…'), 55000);
      return;
    }
    const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.('video')?.codecs ?? [];
    const h265 = codecs.filter(c => c.mimeType.toLowerCase() === 'video/h265');
    if (status.browserVideo !== 'hevc' || !h265.length || !globalThis.RTCPeerConnection ||
        !globalThis.RTCRtpTransceiver?.prototype.setCodecPreferences) {
      message(unsupportedHEVC);
      return;
    }
    node.autoplay = true;
    node.muted = true;
    node.playsInline = true;
    node.onplaying = () => {
      if (player === current) { clearTimeout(current.watchdog); message(''); }
    };
    const connectionError = 'WebRTC could not connect. Check that this browser can reach the camera on your LAN or VPN.';
    try {
      const pc = current.pc = new RTCPeerConnection({iceServers: []});
      const receiver = pc.addTransceiver('video', {direction: 'recvonly'});
      receiver.setCodecPreferences([...h265, ...codecs.filter(c => c.mimeType.toLowerCase() === 'video/rtx')]);
      pc.ontrack = event => {
        if (player === current) node.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') failed(connectionError);
      };
      await pc.setLocalDescription(await pc.createOffer());
      await waitForIce(pc);
      if (player !== current) return;
      const answer = await api(base + '/webrtc', 'POST', pc.localDescription.sdp);
      if (player !== current) { release(answer.id); return; }
      current.id = answer.id;
      if (!/^a=rtpmap:\d+ H265\/90000\s*$/im.test(answer.sdp)) {
        throw Object.assign(Error(unsupportedHEVC), {status: 415});
      }
      current.watchdog = setTimeout(() => failed(connectionError), 15000);
      await pc.setRemoteDescription({type: 'answer', sdp: answer.sdp});
    } catch (error) {
      if (player !== current) return;
      if (error.status === 415 || error.name === 'NotSupportedError') {
        closePlayer();
        // Retain the unsupported result until the camera session or mode changes.
        player = {node, key};
        message(unsupportedHEVC);
      } else failed(error.status ? error.message : connectionError);
    }
  }
  async function poll() {
    try {
      const query = player?.id ? '?peer=' + encodeURIComponent(player.id) : '';
      const status = await api(base + '/status' + query, 'GET', undefined, polling.signal);
      if (!active) return;
      onStatus?.(status);
      if (status.streaming === false) {
        closePlayer();
        message('Camera streaming is off.');
      } else {
        const hevc = status.browserVideo === 'hevc' || status.quality === 2160 || status.nativeStreamAvailable === false;
        const key = JSON.stringify([status.session, status.lens, status.quality, status.fps, hevc, status.browserVideo]);
        if (key !== player?.key) {
          closePlayer();
          await connect(status, key, hevc);
        }
      }
    } catch (error) {
      if (active) { closePlayer(); message(error.message); }
    } finally {
      if (active) timer = setTimeout(poll, 4000);
    }
  }
  message('Connecting…');
  void poll();
  return () => { active = false; polling.abort(); clearTimeout(timer); closePlayer(); overlay.remove(); };
}
