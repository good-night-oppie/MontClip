'use strict';
// Explicit development entry: the sentence dialog in one language, and no false "partly kept" (VV / Deja 2026-11-02).
// Hidden offscreen window, fresh profile: imports a 2 s synthetic WAV, puts it on A1 under two captions that sit on frame
// boundaries, opens the dialog in zh-CN and in en and reads it; ticks one whole sentence and reads the summary;
// applies both sentences, reopens, ticks one again (a second pass over captions with provenance) and reads it.
//   electron desktop/sentence-dialog-smoke.cjs --montclip-smoke --user-data-dir=<fresh folder>   [MONTCLIP_SD_OUT=<abs folder>]
const electron=require('electron'),{app,BrowserWindow}=electron,fs=require('node:fs'),path=require('node:path');
if(!process.argv.includes('--montclip-smoke'))throw Error('Explicit smoke required');
const profileArg=process.argv.find(a=>a.startsWith('--user-data-dir='));
if(!profileArg||!profileArg.slice('--user-data-dir='.length).trim())throw Error('A fresh --user-data-dir is required');
const out=process.env.MONTCLIP_SD_OUT||null;if(out&&!path.isAbsolute(out))throw Error('MONTCLIP_SD_OUT must be an absolute folder');
const SETUP=`(async()=>{
 const sr=8000,n=sr*2,buf=new ArrayBuffer(44+n*2),v=new DataView(buf),w=(o,s)=>[...s].forEach((c,i)=>v.setUint8(o+i,c.charCodeAt(0)));
 w(0,"RIFF");v.setUint32(4,36+n*2,true);w(8,"WAVEfmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,sr,true);v.setUint32(28,sr*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);w(36,"data");v.setUint32(40,n*2,true);
 for(let i=0;i<n;i++)v.setInt16(44+i*2,Math.round(8000*Math.sin(2*Math.PI*440*i/sr)),true);
 const [m]=await importFiles([new File([buf],"two sentences.wav",{type:"audio/wav"})]);if(!m)throw Error("import failed");
 const f=(k)=>k/30;
 project.clips.push({id:"a1",mediaId:m.id,kind:"audio",track:"A1",start:0,in:0,duration:Math.min(2,m.duration||2),props:{}});
 project.clips.push({id:"s1",mediaId:null,kind:"text",track:"V2",start:f(4),duration:f(36)-f(4),props:{text:"第一句",caption:true}});
 project.clips.push({id:"s2",mediaId:null,kind:"text",track:"V2",start:f(36),duration:f(55)-f(36),props:{text:"第二句",caption:true}});
 rebuildClips();scheduleSave();await flushSave();return m.name;})()`;
// the dialog's own text (the sentence list is the user's captions and times, so it is left out)
const READ=`(()=>{const d=document.querySelector("dialog.sentence-dialog[open]");if(!d)return null;
 const c=d.cloneNode(true);c.querySelector("[data-sentences]").remove();c.querySelector("[data-summary]").remove();
 return {own:c.innerText.replace(/\\s+/g," ").trim(),summary:d.querySelector("[data-summary]").textContent};})()`;
const TICK=(i)=>`(()=>{const d=document.querySelector("dialog.sentence-dialog[open]");const b=d.querySelectorAll("[data-sentences] input")[${i}];b.click();return d.querySelector("[data-summary]").textContent;})()`;
const original=BrowserWindow.prototype.loadURL;
BrowserWindow.prototype.loadURL=async function(...args){await original.apply(this,args);const win=this,read=s=>win.webContents.executeJavaScript(s),wait=ms=>new Promise(r=>setTimeout(r,ms));
 const results={};if(process.env.MONTCLIP_VERIFY_AUDITION)win.webContents.on('console-message',(_e,_l,m)=>process.stdout.write('PAGE '+m+'\n'));
 try{await read(`(async()=>{const until=Date.now()+15000;while(!state.connected&&Date.now()<until)await new Promise(r=>setTimeout(r,25));})()`);
  win.setContentSize(1270,800);await wait(600);
  await read(SETUP);await wait(500);
  const PARTIAL={'zh-CN':/一部分声音/,en:/part of (its|their) sound/};
  for(const language of ['zh-CN','en']){
   await read(`updateMontClipView({language:${JSON.stringify(language)}});true`);await wait(200);
   await read(`showSentenceSelection();true`);await wait(700);
   const r=await read(READ);if(!r)throw Error('dialog did not open');
   const summary=await read(TICK(1));await wait(200);
   if(out)fs.writeFileSync(path.join(out,`sentence-dialog-${language}.png`),(await win.webContents.capturePage()).toPNG());
   const other=language==='en'?/[一-鿿]/:/[A-Za-z]{2,}/;
   results[language]={own:r.own,summary,checks:{oneLanguage:!other.test(r.own.replace(/SRT/g,'')),summaryOneLanguage:!other.test(summary.replace(/\\d|[sS]\\b/g,'')),noFalsePartial:!PARTIAL[language].test(summary)}};
   await read(`document.querySelector("dialog.sentence-dialog[open]").close();true`);await wait(300);
  }
  // #380: preview, listen through the next sentence twice, stop: nothing is written — the project, the ticks, the
  // undo history, IN / OUT and the export range are as they were; then 保留选段 and one undo bring the timeline back
  await read('project.inPoint=0.1;project.outPoint=1.9;scheduleSave();flushSave()'); await wait(200);
  await read('showSentenceSelection();true'); await wait(350); await read(TICK(0));
  const snapshot = 'JSON.stringify({project:projectJSON(),selection:[...document.querySelectorAll("[data-sentences] input")].map(i=>i.checked),inOut:[project.inPoint,project.outPoint],exportRange:exportRange(),timeline:projDur(),undo:runtime.undo.length,redo:runtime.redo.length,summary:document.querySelector("[data-summary]").textContent})';
  const before = await read(snapshot), stops = [];
  for (const button of ['preview','next','next']) {
    await read('document.querySelector("[data-'+button+']").click();true');
    // the furthest the playhead gets before the audition ends by itself (the extended one first reads its sound)
    let far=0;for(let k=0;k<80;k++){await wait(100);far=Math.max(far,await read('state.time'));if(k>15&&!(await read('state.playing')))break;}
    stops.push(far);
    await read('document.querySelector("[data-stop]").click();true');
  }
  const after = await read(snapshot);
  const clipsOf = 'JSON.stringify(projectJSON().clips)', clipsBefore = await read(clipsOf);
  await read('document.querySelector("dialog.sentence-dialog[open] [data-apply]").click();true'); await wait(800);
  const kept = await read('JSON.stringify({timeline:projDur(),exportRange:exportRange(),undo:runtime.undo.length})');
  await read('undo();true'); await wait(300); await read('flushSave()'); await wait(200);
  const undone = await read(clipsOf), restored = await read('JSON.stringify({timeline:projDur(),exportRange:exportRange()})');
  // the last sentence has no next one: 〔试听到下一句说完〕 plays it as 〔试听选段〕 does, to its own end (55 frames)
  await read('showSentenceSelection();true'); await wait(350); await read(TICK(1));
  await read('document.querySelector("[data-next]").click();true');
  let last=0;for(let k=0;k<80;k++){await wait(100);last=Math.max(last,await read('state.time'));if(k>15&&!(await read('state.playing')))break;}
  await read('document.querySelector("[data-stop]").click();document.querySelector("dialog.sentence-dialog[open]").close();true'); await wait(150);
  stops.push(last);
  // QQ on #381: stop while it is still reading the sound, and while it plays, then listen again; and a second track
  // that reads while the voice's sound fails (or is offline) plays as 〔试听选段〕, never past the next caption
  const far = async () => { let f=0;for(let k=0;k<80;k++){await wait(100);f=Math.max(f,await read('state.time'));if(k>15&&!(await read('state.playing')))break;} return f; };
  const quiet = async (ms) => { const t0=await read('state.time');let moved=false,played=false;for(let k=0;k<ms/100;k++){await wait(100);if(await read('state.playing'))played=true;if(Math.abs(await read('state.time')-t0)>0.05)moved=true;}return {played,moved}; };
  await read('showSentenceSelection();true'); await wait(350); await read(TICK(0));
  await read('document.querySelector("[data-next]").click();document.querySelector("[data-stop]").click();true');
  const waitingStop = await quiet(1500);
  await read('document.querySelector("[data-next]").click();true'); const afterWaitingStop = await far();
  await read('document.querySelector("[data-stop]").click();true');
  await read('document.querySelector("[data-next]").click();true');
  for(let k=0;k<80;k++){await wait(50);if(await read('state.playing&&state.time>0.5'))break;}
  await read('document.querySelector("[data-stop]").click();true');
  const playingStop = await quiet(1000);
  await read('document.querySelector("[data-next]").click();true'); const afterPlayingStop = await far();
  await read('document.querySelector("[data-stop]").click();document.querySelector("dialog.sentence-dialog[open]").close();true'); await wait(150);
  // a second sound track, the same file on A2 (it reads); then the voice on A1 fails to decode, then its file is offline
  await read('{const a=project.clips.find(c=>c.id==="a1");project.clips.push({...a,id:"a2",track:"A2",props:{}});rebuildClips();true}');
  await read('window.__realSource=exportAudioSource;exportAudioSource=(m,c,...r)=>c.id==="a1"?Promise.reject(Error("synthetic decode failure")):window.__realSource(m,c,...r);true');
  await read('showSentenceSelection();true'); await wait(350); await read(TICK(0));
  await read('document.querySelector("[data-next]").click();true'); const voiceFailed = await far();
  await read('document.querySelector("[data-stop]").click();true');
  await read('exportAudioSource=window.__realSource;true');
  await read('document.querySelector("[data-next]").click();true'); const bothRead = await far();
  await read('document.querySelector("[data-stop]").click();true');
  await read('mediaOffline.add(project.clips.find(c=>c.id==="a1").mediaId);true');
  await read('document.querySelector("[data-next]").click();true'); const voiceOffline = await far();
  await read('mediaOffline.clear();document.querySelector("[data-stop]").click();document.querySelector("dialog.sentence-dialog[open]").close();project.clips=project.clips.filter(c=>c.id!=="a2");rebuildClips();true'); await wait(150);
  const verifyMode = process.env.MONTCLIP_VERIFY_AUDITION, extendedTo = (t) => verifyMode==='fallback' ? Math.abs(t-stops[0])<0.1 : t>=55/30;
  results.stopAndReplay = {waitingStop, afterWaitingStop, playingStop, afterPlayingStop, voiceFailed, bothRead, voiceOffline, checks:{
    waitingStopSilent:!waitingStop.played&&!waitingStop.moved, playingStopHolds:!playingStop.played&&!playingStop.moved,
    replayAfterWaiting:!verifyMode||extendedTo(afterWaitingStop), replayAfterPlaying:!verifyMode||extendedTo(afterPlayingStop),
    partialFailurePlain:!verifyMode||Math.abs(voiceFailed-stops[0])<0.1, bothTracksExtend:!verifyMode||extendedTo(bothRead),
    offlinePlain:!verifyMode||Math.abs(voiceOffline-stops[0])<0.1}};
  const B = JSON.parse(before), K = JSON.parse(kept), R = JSON.parse(restored);
  results.audition = {stops,before:B,after:JSON.parse(after),kept:K,restored:R,checks:{unchanged:before===after,
    lastSentencePlain:Math.abs(last-55/30)<0.1,
    // MONTCLIP_VERIFY_AUDITION=1: the model is there, the audition runs past the next caption's end (55 frames);
    // =fallback: no model, it plays the ticked range as 〔试听选段〕 does
    extended:!process.env.MONTCLIP_VERIFY_AUDITION || (process.env.MONTCLIP_VERIFY_AUDITION==='fallback'
      ? stops.slice(0,3).every(t=>Math.abs(t-stops[0])<0.1) : stops.slice(1,3).every(t=>t>=55/30 && t>stops[0]+0.4)),
    repeatSame:!process.env.MONTCLIP_VERIFY_AUDITION || Math.abs(stops[1]-stops[2])<0.05,
    keptIsOriginalCut:K.timeline<B.timeline-0.5&&K.undo===B.undo+1, undoRestores:undone===clipsBefore&&R.timeline===B.timeline}};
  process.stdout.write('SD table '+JSON.stringify({before:{timeline:B.timeline,inOut:B.inOut,exportRange:B.exportRange,undo:B.undo},
    afterAudition:{timeline:JSON.parse(after).timeline,exportRange:JSON.parse(after).exportRange,undo:JSON.parse(after).undo},kept:K,undone:R,stops})+'\n');
  await read(`showSentenceSelection();true`);await wait(700);await read(TICK(0));await read(TICK(1));await wait(200);
  await read(`document.querySelector("dialog.sentence-dialog[open] [data-apply]").click();true`);await wait(800);
  await read(`flushSave()`);await wait(300);
  await read(`showSentenceSelection();true`);await wait(700);
  const again=await read(TICK(1));await wait(200);
  results.secondPass={summary:again,checks:{noFalsePartial:!PARTIAL.en.test(again)&&!PARTIAL['zh-CN'].test(again),planned:/→/.test(again)}};
  if(out)fs.writeFileSync(path.join(out,'sentence-dialog-second-pass.png'),(await win.webContents.capturePage()).toPNG());
  await read(`document.querySelector("dialog.sentence-dialog[open]").close();true`);
  const ok=Object.values(results).every(x=>Object.values(x.checks).every(Boolean));
  for(const [k,v] of Object.entries(results))process.stdout.write('SD '+k+' '+JSON.stringify(v)+'\n');
  if(out)fs.writeFileSync(path.join(out,'sentence-dialog.json'),JSON.stringify(results,null,1)+'\n');
  process.stdout.write((ok?'SD_PASS':'SD_FAIL')+'\n');
 }catch(e){process.stdout.write('SD_FAIL '+e.message+'\n');}finally{setTimeout(()=>app.exit(0),300);}};
// Hidden, offscreen window: nothing on the desktop, no focus taken; capturePage still gets real frames.
{const Module=require('node:module'),load=Module._load;Module._load=function(id,...args){if(id==='electron'){Module._load=load;return{...electron,BrowserWindow:class extends BrowserWindow{constructor(o){super({...o,show:false,webPreferences:{...o.webPreferences,offscreen:true,backgroundThrottling:false}});}}};}return load.call(this,id,...args);};}
require('./main');
