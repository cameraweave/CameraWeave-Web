import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp, cameraURL, blockedAddress} from '../server.mjs';

test('viewing links and metadata destinations are constrained',()=>{
  const hosts=new Set(['camera.example']);
  assert.equal(cameraURL('http://camera.example:8080/watch/abcde',hosts),'http://camera.example:8080/watch/abcde/');
  for(const input of ['file:///watch/abcde','http://other/watch/abcde','http://camera.example/watch/abcd/','http://user:pass@camera.example/watch/abcde','http://camera.example/watch/abcde/?token=secret','http://camera.example/watch/abcde/stream'])assert.throws(()=>cameraURL(input,hosts));
  for(const ip of ['169.254.169.254','100.100.100.200','0.0.0.0','::','fe80::1','::ffff:169.254.169.254','224.0.0.1'])assert.equal(blockedAddress(ip),true);
  for(const ip of ['192.168.1.5','100.125.221.95','fd7a:115c:a1e0::1'])assert.equal(blockedAddress(ip),false);
});
test('authenticated camera lifecycle, controls, streams and boundaries',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'camweave-web-'));
  let quality=720,fps=10,iso=80,automatic=true,redirect=false,requests=0;
  const rear = {frameRatesByQuality: {720:[5,10,30,60], 1080:[5,30], 2160:[5,10,15]}};
  const front = {frameRatesByQuality: {720:[10,30], 1080:[5,30]}, camera:{name:'Front',width:1920,height:1080,maximumFPS:30}};
  const lenses = {rear,front,external:{frameRatesByQuality:{1440:[25,50]}}};
  rear.zoomSteps = [0.5, 1, 2, 'x', -1];
  let zoom = 1;
  let lens = 'rear', codecAccepted = true;
  const peers = new Set();
  let holdStreams = false;
  const upstreamStreams = new Set();
  const audioPeers = new Set();
  let audio = {listen:true,talk:true,talking:false,listeners:0}, talker = null;
  const fixture=http.createServer(async (req,res)=>{
    requests++;const u=new URL(req.url,'http://fixture');
    if(redirect){res.writeHead(302,{Location:'http://169.254.169.254/'});return res.end();}
    if (u.pathname.endsWith('/webrtc')) {
      if (req.method === 'DELETE') {
        assert.ok(peers.delete(u.searchParams.get('peer')));
        res.writeHead(204); return res.end();
      }
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['content-type'], 'application/sdp');
      let sdp = '';
      for await (const chunk of req) sdp += chunk;
      assert.equal(Number(req.headers['content-length']), Buffer.byteLength(sdp));
      assert.match(sdp, /H265/);
      if (!codecAccepted) { res.writeHead(415); return res.end(); }
      const id = crypto.randomUUID();
      peers.add(id);
      res.writeHead(200, {'Content-Type':'application/json'});
      return res.end(JSON.stringify({id,sdp}));
    }
    if (u.pathname.endsWith('/audio')) {
      if (req.method === 'DELETE') {
        assert.ok(audioPeers.delete(u.searchParams.get('peer')));
        if (talker === u.searchParams.get('peer')) talker = null;
        res.writeHead(204); return res.end();
      }
      let sdp = '';
      for await (const chunk of req) sdp += chunk;
      assert.match(sdp, /m=audio/);
      if (!audio.listen && !audio.talk) { res.writeHead(403); return res.end(); }
      const id = crypto.randomUUID();
      audioPeers.add(id);
      res.writeHead(200, {'Content-Type':'application/json'});
      return res.end(JSON.stringify({id,sdp}));
    }
    if (u.pathname.endsWith('/talk')) {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['x-camera-control'],'1');
      const peer = u.searchParams.get('peer');
      if (!audioPeers.has(peer)) { res.writeHead(404); return res.end(); }
      if (!audio.talk) { res.writeHead(403); return res.end(); }
      if (u.searchParams.get('on') === '1') {
        if (talker && talker !== peer) { res.writeHead(409); return res.end(); }
        talker = peer;
      } else if (talker === peer) talker = null;
      res.writeHead(202); return res.end();
    }
    if (u.pathname.endsWith('/stream')) {
      res.writeHead(200, {'Content-Type':'multipart/x-mixed-replace; boundary=frame'});
      const frame = Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n\xff\xd8\xff\xd9\r\n', 'latin1');
      if (!holdStreams) return res.end(frame);
      upstreamStreams.add(res);
      const timer = setInterval(() => res.write(frame), 50);
      res.once('close', () => { clearInterval(timer); upstreamStreams.delete(res); });
      return;
    }
    if(req.method==='POST'){
      assert.equal(req.headers['x-camera-control'],'1');
      if(u.pathname.endsWith('/volume')){
        const level=Number(u.searchParams.get('level'));
        if(!audio.talk){res.writeHead(403);return res.end();}
        if(!(level>=0.25&&level<=2.5)){res.writeHead(400);return res.end();}
        audio.volume=level;res.writeHead(202);return res.end();
      }
      if(u.pathname.endsWith('/zoom')){
        const value=Number(u.searchParams.get('value'));
        if(u.searchParams.get('session')!=='fixture'||u.searchParams.get('lens')!==lens){res.writeHead(409);return res.end();}
        if(![0.5,1,2].includes(value)){res.writeHead(400);return res.end();}
        zoom=value;res.writeHead(202);return res.end();
      }
      if(u.pathname.endsWith('/settings')){
        const target = u.searchParams.get('lens') ?? lens;
        const q = Number(u.searchParams.get('quality')), f = Number(u.searchParams.get('fps'));
        if (!lenses[target]?.frameRatesByQuality[q]?.includes(f)) { res.writeHead(400); return res.end(); }
        lens = target; quality = q; fps = f;
      }
      else {automatic=u.searchParams.get('mode')==='auto';iso=automatic?80:Number(u.searchParams.get('iso'));}
      res.writeHead(202);return res.end();
    }
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({quality,fps,lens,lenses,capabilities:lenses[lens],supportedFPS:lenses[lens].frameRatesByQuality[quality],browserVideo:'hevc',nativeStreamAvailable:quality!==2160,streaming:true,remoteControlsAllowed:true,session:'fixture',viewers:0,zoom,frames:1,frameAge:0,privateField:'never-forward',battery:{level:64,charging:true,cells:3},audio:{...audio,talking:talker!==null,listeners:audioPeers.size,secret:'x'},exposure:{iso,selectedISO:iso,minimum:33,maximum:4125,automatic,supported:true,seconds:1/120}}));
  });
  await new Promise(r=>fixture.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:18087', password='test-password-not-for-production';
  const options={publicURL:base,password,cameraHosts:['127.0.0.1'],dataDir:directory};
  const app=await createApp(options);await new Promise(r=>app.listen(18087,'127.0.0.1',r));
  t.after(async()=>{app.closeAllConnections();fixture.closeAllConnections();await Promise.all([new Promise(r=>app.close(r)),new Promise(r=>fixture.close(r))]);await rm(directory,{recursive:true,force:true});});
  let cookie;
  async function call(path,method='GET',data,extra={}) {return fetch(base+path,{method,headers:{Origin:base,'Content-Type':'application/json','X-Camweave-Control':'1',...(cookie?{Cookie:cookie}:{}),...extra},body:data===undefined?undefined:JSON.stringify(data)});}
  assert.equal((await call('/api/cameras')).status,401);
  assert.equal((await call('/api/login','POST',{password},{Origin:'https://evil.test'})).status,403);
  assert.equal((await call('/api/login','POST',{password:'wrong'})).status,401);
  let response=await call('/api/login','POST',{password});assert.equal(response.status,200);assert.match(response.headers.get('set-cookie'),/HttpOnly; SameSite=Strict/);cookie=response.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('/api/cameras','POST',{name:'Bad',url:'http://169.254.169.254/watch/abcde/'})).status,400);
  const url=`http://127.0.0.1:${fixture.address().port}/watch/test-only-code/`;
  response=await call('/api/cameras','POST',{name:'Garden',url});assert.equal(response.status,201);const {id}=await response.json();
  const list=await (await call('/api/cameras')).json();assert.equal(list.length,1);assert.equal(list[0].name,'Garden');assert.ok(!JSON.stringify(list).includes('test-only-code'));
  assert.equal((await call('/api/cameras','POST',{name:'Duplicate',url})).status,409);
  assert.equal(JSON.parse(await readFile(join(directory,'cameras.json'),'utf8'))[0].url,url);assert.equal((await stat(join(directory,'cameras.json'))).mode&0o777,0o600);
  let status=await (await call(`/api/cameras/${id}/status`)).json();assert.equal(status.quality,720);assert.equal(status.privateField,undefined);assert.deepEqual(status.battery,{level:64,charging:true});
  assert.equal((await call(`/api/cameras/${id}/settings`,'POST',{quality:1080,fps:5})).status,202);
  assert.equal((await call(`/api/cameras/${id}/exposure`,'POST',{mode:'manual',iso:1200})).status,202);
  status=await (await call(`/api/cameras/${id}/status`)).json();assert.equal(status.quality,1080);assert.equal(status.fps,5);assert.equal(status.exposure.iso,1200);assert.equal(status.exposure.seconds,1/120);
  assert.deepEqual(status.lenses, {...lenses, rear: {...rear, zoomSteps: [0.5, 1, 2]}});
  // Only valid zoom steps pass through; the camera decides which value and session are current.
  assert.deepEqual(status.capabilities, {...rear, zoomSteps: [0.5, 1, 2]});
  assert.equal(status.zoom, 1);
  const zoomTo=(data,extra)=>call(`/api/cameras/${id}/zoom`,'POST',data,extra);
  assert.equal((await zoomTo({session:'fixture',lens:'rear',value:0.5})).status,202);
  assert.equal((await (await call(`/api/cameras/${id}/status`)).json()).zoom,0.5);
  assert.equal((await zoomTo({session:'fixture',lens:'rear',value:3})).status,400);
  assert.equal((await zoomTo({session:'fixture',lens:'rear',value:'1&x=2'})).status,400);
  assert.equal((await zoomTo({session:'old',lens:'rear',value:1})).status,409);
  assert.equal((await zoomTo({lens:'rear',value:1})).status,400);
  assert.equal((await zoomTo({session:'fixture',lens:'rear',value:1},{'X-Camweave-Control':''})).status,403);
  assert.equal(status.browserVideo, 'hevc');
  const basePath = '/api/cameras/' + id;
  assert.equal((await call(basePath+'/settings','POST',{lens:'external',quality:1440,fps:25})).status,202);
  assert.deepEqual((await (await call(basePath+'/status')).json()).supportedFPS,[25,50]);
  assert.equal((await call(basePath+'/settings','POST',{lens:'front',quality:2160,fps:10})).status,400);
  assert.equal((await call(basePath+'/settings','POST',{lens:'front',quality:1080,fps:30})).status,202);
  status=await (await call(basePath+'/status')).json();
  assert.equal(status.lens,'front'); assert.deepEqual(status.capabilities,front); assert.deepEqual(status.supportedFPS,[5,30]);
  assert.equal((await call(basePath+'/settings','POST',{lens:'rear',quality:2160,fps:15})).status,202);
  status=await (await call(basePath+'/status')).json();
  assert.equal(status.quality,2160); assert.equal(status.nativeStreamAvailable,false);

  const offer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\na=rtpmap:96 H265/90000\r\n';
  const sendOffer = () => fetch(base+basePath+'/webrtc',{method:'POST',headers:{
    Origin:base,Cookie:cookie,'X-Camweave-Control':'1','Content-Type':'application/sdp'},body:offer});
  codecAccepted=false;
  assert.equal((await sendOffer()).status,415);
  codecAccepted=true;
  const active = [];
  for (let n=0;n<6;n++) {
    const result=await sendOffer(); assert.equal(result.status,200);
    const answer=await result.json(); assert.equal(answer.sdp,offer); active.push(answer.id);
  }
  assert.equal(peers.size,6);
  assert.equal((await call(basePath+'/stream')).status,200);
  assert.equal((await call(basePath+'/status?peer='+active[0])).status,200);
  const previewURL = base.replace('http:', 'ws:') + basePath + '/preview';
  const openPreview = (origin, credentials) => new WebSocket(previewURL, {origin, headers:{Cookie:credentials}});
  for (const [origin, credentials] of [['https://other.example',cookie], [base,'']]) {
    const denied = openPreview(origin, credentials);
    await once(denied, 'error');
  }
  holdStreams = true;
  const sockets = Array.from({length: 7}, () => openPreview(base, cookie));
  try {
    const frames = await Promise.all(sockets.map(ws => once(ws, 'message', {signal: AbortSignal.timeout(5000)})));
    for (const [frame] of frames) assert.deepEqual(frame, Buffer.from([255,216,255,217]));
    assert.equal(upstreamStreams.size, 7);
    assert.equal((await call(basePath+'/status')).status,200);
  } finally {
    await Promise.all(sockets.map(ws => {
      const closed = once(ws, 'close');
      ws.close();
      return closed;
    }));
    holdStreams = false;
  }
  for (let i=0; i<100 && upstreamStreams.size; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(upstreamStreams.size, 0);
  const audioOffer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\na=rtpmap:111 opus/48000/2\r\n';
  const openAudio = () => fetch(base+basePath+'/audio',{method:'POST',headers:{
    Origin:base,Cookie:cookie,'X-Camweave-Control':'1','Content-Type':'application/sdp'},body:audioOffer});
  const voices = [];
  for (let n=0;n<2;n++) {
    const result=await openAudio(); assert.equal(result.status,200);
    const answer=await result.json(); assert.equal(answer.sdp,audioOffer); voices.push(answer.id);
  }
  status=await (await call(basePath+'/status')).json();
  assert.deepEqual(status.audio,{listen:true,talk:true,talking:false,listeners:2});
  assert.equal((await call(basePath+'/talk','POST',{peer:voices[0],on:'yes'})).status,400);
  assert.equal((await call(basePath+'/talk','POST',{peer:active[0],on:true})).status,410);
  assert.equal((await call(basePath+'/talk','POST',{peer:voices[0],on:true})).status,202);
  assert.equal((await call(basePath+'/talk','POST',{peer:voices[1],on:true})).status,409);
  assert.equal((await (await call(basePath+'/status')).json()).audio.talking,true);
  assert.equal((await call(basePath+'/talk','POST',{peer:voices[0],on:false})).status,202);
  audio.talk=false;
  assert.equal((await call(basePath+'/talk','POST',{peer:voices[1],on:true})).status,403);
  audio.listen=false;
  assert.equal((await openAudio()).status,403);
  audio={listen:true,talk:true};
  audio={listen:true,talk:true,volume:1,volumeRange:[0.25,2.5]};
  assert.deepEqual((await (await call(basePath+'/status')).json()).audio,{listen:true,talk:true,talking:false,listeners:2,volume:1,volumeRange:[0.25,2.5]});
  assert.equal((await call(basePath+'/volume','POST',{level:'x'})).status,400);
  assert.equal((await call(basePath+'/volume','POST',{level:1.5})).status,202);
  assert.equal((await (await call(basePath+'/status')).json()).audio.volume,1.5);
  assert.equal((await call(basePath+'/volume','POST',{level:5})).status,502,'the camera rejects levels outside its range');
  audio.talk=false;
  assert.equal((await call(basePath+'/volume','POST',{level:1})).status,403);
  audio={listen:true,talk:true};
  assert.equal((await call(basePath+'/webrtc?peer='+voices[0],'DELETE')).status,410);
  assert.equal((await call(basePath+'/audio?peer='+active[0],'DELETE')).status,410);
  for (const key of voices) assert.equal((await call(basePath+'/audio?peer='+key,'DELETE')).status,204);
  assert.equal(audioPeers.size,0);
  assert.equal((await call(basePath+'/talk','POST',{peer:voices[0],on:true})).status,410);
  const ownerCookie=cookie;
  cookie=(await call('/api/login','POST',{password})).headers.get('set-cookie').split(';')[0];
  assert.equal((await call(basePath+'/webrtc?peer='+active[0],'DELETE')).status,410);
  cookie=ownerCookie;
  for (const key of active) assert.equal((await call(basePath+'/webrtc?peer='+key,'DELETE')).status,204);
  assert.equal(peers.size,0);
  assert.equal((await call(basePath+'/status?peer='+active[0])).status,410);
  assert.equal((await call(basePath+'/settings','POST',{lens:'rear',quality:1080,fps:5})).status,202);
  response=await call(`/api/cameras/${id}/stream`);assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/multipart/);assert.match(await response.text(),/Content-Length: 4/);
  assert.equal((await call(`/api/cameras/${id}/settings`,'POST',{quality:999,fps:5})).status,400);
  assert.equal((await call(`/api/cameras/${id}/exposure`,'POST',{mode:'manual',iso:-1})).status,400);
  assert.equal((await call(`/api/cameras/${id}/exposure`,'POST',{mode:'auto'},{'X-Camweave-Control':''})).status,403);
  redirect=true;const before=requests;assert.equal((await call(`/api/cameras/${id}/status`)).status,502);assert.equal(requests,before+1);redirect=false;
  const wrongHost=await new Promise((resolve,reject)=>{const req=http.get(base+'/api/cameras',{headers:{Host:'evil.test',Cookie:cookie}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);});
  assert.equal(wrongHost,403);
  assert.equal((await call(`/api/cameras/${id}`,'DELETE')).status,200);assert.equal((await (await call('/api/cameras')).json()).length,0);
  assert.equal((await call('/api/logout','POST',{})).status,200);assert.equal((await call('/api/cameras')).status,401);
});
