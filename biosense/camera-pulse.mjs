// YogAI BioSense — local camera-based fingertip pulse estimate.
// Frames are processed in-browser only. No camera image or video is uploaded.
export function createCameraPulseMonitor({
  onUpdate = () => {},
  mediaDevices = globalThis.navigator?.mediaDevices,
  requestFrame = globalThis.requestAnimationFrame?.bind(globalThis),
  cancelFrame = globalThis.cancelAnimationFrame?.bind(globalThis),
} = {}) {
  let stream = null;
  let track = null;
  let frameId = 0;
  let running = false;
  let torchOn = false;
  let lastSampleAt = 0;
  let baseline = null;
  let samples = [];
  let filtered = [];
  let intervals = [];
  let reliableReadings = [];
  let lastPeakAt = 0;
  let currentFrameTime = 0;
  let measurementStartedAt = null;
  let lastStatusAt = 0;
  let videoEl = null;
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = 160;
  sampleCanvas.height = 120;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  function getSummary() {
    const recent = reliableReadings.filter((r) => currentFrameTime - r.t <= 20000);
    const span = recent.length > 1 ? recent[recent.length - 1].t - recent[0].t : 0;
    const values = recent.map((r) => r.bpm);
    return {
      meanBpm: values.length ? Math.round(values.reduce((x, y) => x + y, 0) / values.length) : null,
      minBpm: values.length ? Math.min(...values) : null,
      maxBpm: values.length ? Math.max(...values) : null,
      readingCount: values.length,
      durationSec: Math.floor((currentFrameTime - (measurementStartedAt ?? currentFrameTime)) / 1000),
      reliableSpanSec: Math.floor(span / 1000),
      hasReliableData: values.length > 0,
    };
  }

  function emit(patch) {
    const summary = getSummary();
    const elapsedSec = measurementStartedAt === null ? 0 : Math.floor((currentFrameTime - measurementStartedAt) / 1000);
    onUpdate({
      bpm: null, ...summary, elapsedSec,
      reportReady: elapsedSec >= 20 && summary.hasReliableData,
      status: 'Collecting signal', quality: 'Waiting for signal',
      torch: 'Flash: not started', ...patch,
    });
  }

  function reset() {
    samples = [];
    filtered = [];
    intervals = [];
    reliableReadings = [];
    baseline = null;
    lastPeakAt = 0;
    currentFrameTime = 0;
    measurementStartedAt = null;
    lastSampleAt = 0;
    emit({ bpm: null, status: 'Collecting signal', quality: 'Waiting for signal' });
  }

  async function stop() {
    running = false;
    if (frameId && cancelFrame) cancelFrame(frameId);
    frameId = 0;
    if (track && torchOn) {
      try { await track.applyConstraints({ advanced: [{ torch: false }] }); } catch { /* torch may already be unavailable */ }
    }
    torchOn = false;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    track = null;
    if (videoEl) {
      try { videoEl.pause(); } catch { /* no-op */ }
      videoEl.srcObject = null;
      videoEl = null;
    }
    emit({ bpm: null, status: 'Stopped', quality: 'Measurement stopped', torch: 'Flash: off' });
  }

  function qualityOf(tail) {
    if (tail.length < 30) return 'Waiting for signal';
    const lo = Math.min(...tail);
    const hi = Math.max(...tail);
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    const variance = tail.reduce((a, b) => a + (b - mean) ** 2, 0) / tail.length;
    const sd = Math.sqrt(variance);
    return hi - lo < 0.65 || sd < 0.16 ? 'Poor signal' : (hi - lo > 2 ? 'Good signal' : 'Fair signal');
  }

  function analyse(ts) {
    currentFrameTime = ts;
    let acceptedNewBeat = false;
    const tail = filtered.slice(-100);
    const quality = qualityOf(tail);
    if (quality === 'Poor signal') {
      emit({ bpm: null, status: 'Poor signal', quality });
      return;
    }
    if (filtered.length < 40) {
      emit({ bpm: null, status: 'Collecting signal', quality });
      return;
    }
    const recent = tail.slice(-80);
    const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
    const variance = recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length;
    const threshold = Math.max(0.22, Math.sqrt(variance) * 0.42);
    const i = filtered.length - 2;
    if (i > 1 && filtered[i] > filtered[i - 1] && filtered[i] >= filtered[i + 1] && filtered[i] - mean > threshold) {
      const peakAt = samples[i].t;
      if (!lastPeakAt || peakAt - lastPeakAt >= 300) {
        if (lastPeakAt) {
          const interval = peakAt - lastPeakAt;
          if (interval >= 333 && interval <= 1500) {
            intervals.push(interval);
            acceptedNewBeat = true;
            if (intervals.length > 7) intervals.shift();
          }
        }
        lastPeakAt = peakAt;
      }
    }
    if (lastPeakAt && ts - lastPeakAt > 2600) {
      emit({ bpm: null, status: 'Poor signal', quality: 'Pulse not clear — reposition fingertip' });
      return;
    }
    if (intervals.length < 4) {
      emit({ bpm: null, status: 'Collecting signal', quality });
      return;
    }
    const sorted = [...intervals].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const deviations = sorted.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
    const mad = deviations[Math.floor(deviations.length / 2)];
    const bpm = Math.round(60000 / median);
    if (mad / median > 0.22 || bpm < 40 || bpm > 180) {
      emit({ bpm: null, status: 'Poor signal', quality: 'Unstable pulse signal — keep still' });
      return;
    }
    if (acceptedNewBeat) reliableReadings.push({ t: ts, bpm });
    while (reliableReadings.length && ts - reliableReadings[0].t > 20000) reliableReadings.shift();
    emit({ bpm, status: 'Pulse detected', quality });
  }

  function loop(ts) {
    if (!running) return;
    currentFrameTime = ts;
    if (measurementStartedAt === null) measurementStartedAt = ts;
    if (ts - lastSampleAt >= 50 && videoEl && videoEl.readyState >= 2) {
      lastSampleAt = ts;
      try {
        sampleCtx.drawImage(videoEl, 0, 0, 160, 120);
        const data = sampleCtx.getImageData(48, 36, 64, 48).data;
        let red = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) { red += data[i]; count += 1; }
        const raw = red / Math.max(count, 1);
        baseline = baseline === null ? raw : baseline + 0.035 * (raw - baseline);
        const ac = raw - baseline;
        samples.push({ t: ts, raw });
        filtered.push(ac);
        while (samples.length > 220) { samples.shift(); filtered.shift(); }
        analyse(ts);
      } catch {
        emit({ bpm: null, status: 'Poor signal', quality: 'Camera frame unavailable' });
      }
    }
    frameId = requestFrame ? requestFrame(loop) : 0;
  }

  async function start(video) {
    if (running) return true;
    if (!mediaDevices?.getUserMedia || !requestFrame) {
      emit({ bpm: null, status: 'Poor signal', quality: 'Camera access is not supported in this browser. Use HTTPS and a supported browser.' });
      return false;
    }
    videoEl = video;
    reset();
    emit({ bpm: null, status: 'Collecting signal', quality: 'Requesting camera permission…', torch: 'Flash: starting' });
    try {
      stream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      track = stream.getVideoTracks()[0] || null;
      videoEl.srcObject = stream;
      await videoEl.play();
      let torch = 'Flash: unavailable on this device/browser';
      const caps = track?.getCapabilities?.();
      if (caps?.torch) {
        try {
          await track.applyConstraints({ advanced: [{ torch: true }] });
          torchOn = true;
          torch = 'Flash: on';
        } catch {
          torch = 'Flash: unavailable; use good lighting';
        }
      }
      running = true;
      emit({ bpm: null, status: 'Collecting signal', quality: 'Cover the rear camera gently with your fingertip', torch });
      frameId = requestFrame(loop);
      return true;
    } catch (error) {
      await stop();
      const message = error?.name === 'NotAllowedError'
        ? 'Camera permission denied. Allow camera access in browser settings.'
        : error?.name === 'NotFoundError'
          ? 'No camera was found on this device.'
          : `Could not start camera: ${error?.message || 'unknown error'}`;
      emit({ bpm: null, status: 'Poor signal', quality: message, torch: 'Flash: off' });
      return false;
    }
  }

  function generateEstimate() { return getSummary(); }
  return { start, stop, isRunning: () => running, generateEstimate };
}
