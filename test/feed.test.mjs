import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const script = await readFile(new URL('../public/feed.js', import.meta.url), 'utf8');

// Exercise status polling with a browser that only advertises VP8.
for (const quality of [1080, 2160]) {
  test('an HEVC camera at ' + quality + 'p never opens a fallback stream', async () => {
    const requests = [], media = [], overlay = {};
    let nextPoll;
    const document = {
      createElement(tagName) {
        if (tagName === 'span') return overlay;
        media.push(tagName);
        return {tagName: tagName.toUpperCase(), setAttribute() {}, removeAttribute() {}, remove() {}};
      }
    };
    const context = vm.createContext({
      document, AbortController,
      RTCRtpReceiver: {getCapabilities: () => ({codecs:[{mimeType:'video/VP8'}]})},
      api: async path => {
        requests.push(path);
        return {quality, fps:10, browserVideo:'hevc', streaming:true, nativeStreamAvailable:quality !== 2160};
      },
      setTimeout: fn => { nextPoll = fn; }, clearTimeout() {}
    });
    context.element = {append() {}, prepend() {}};
    vm.runInContext(script, context);
    vm.runInContext("cameraFeed({id:'test',name:'Test'}, element)", context);
    await new Promise(setImmediate);
    await nextPoll();
    assert.deepEqual(requests, ['cameras/test/status', 'cameras/test/status']);
    assert.deepEqual(media, ['video']);
    assert.match(overlay.textContent, /HEVC playback is unavailable/);
    assert.equal(overlay.hidden, false);
  });
}
