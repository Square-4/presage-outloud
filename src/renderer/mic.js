// mic.js: the microphone in Speak mode. Turns it into 16 kHz mono sound and hands it on in small
// pieces; keeps nothing. Everything stops, and the system's microphone icon goes away, on stop().

'use strict';

async function openMic(onSound, onLost) {
  // Echo cancelling would remove sound that also comes out of this computer's speakers.
  const stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  let ctx = null;
  const stop = () => { for (const t of stream.getTracks()) t.stop(); if (ctx) ctx.close().catch(() => {}); ctx = null; };
  try {
    ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.audioWorklet.addModule('./src/renderer/mic-worklet.js');
    const node = new AudioWorkletNode(ctx, 'outloud-mic', { numberOfOutputs: 0 });
    node.port.onmessage = (e) => { if (ctx) onSound(e.data, Date.now()); };
    ctx.createMediaStreamSource(stream).connect(node);
    if (ctx.state === 'suspended') await ctx.resume();
  } catch (e) { stop(); throw e; }
  stream.getAudioTracks()[0].addEventListener('ended', () => { if (ctx) onLost(); });
  return { stop, label: stream.getAudioTracks()[0].label };
}

module.exports = { openMic };
