const MAX_RECORDING_MS = 20_000;
const TRANSCRIPTION_TIMEOUT_MS = 120_000;
const SAMPLE_RATE = 16_000;

const stopTracks = (stream) => stream?.getTracks().forEach((track) => track.stop());

async function speechSamples(recording) {
  const audio = new AudioContext();
  try {
    const decoded = await audio.decodeAudioData(await recording.arrayBuffer());
    const mono = new OfflineAudioContext(1, Math.ceil(decoded.duration * SAMPLE_RATE), SAMPLE_RATE);
    const source = mono.createBufferSource();
    source.buffer = decoded;
    source.connect(mono.destination);
    source.start();
    return (await mono.startRendering()).getChannelData(0);
  } finally {
    await audio.close();
  }
}

function microphoneError(error) {
  if (error.name === "NotAllowedError" || error.name === "SecurityError")
    return "Microphone blocked. Allow it in this site’s browser permissions, or open Genie in Chrome or Edge if you’re in an embedded browser.";
  if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError")
    return "No microphone was found. Connect one and try again.";
  if (error.name === "NotReadableError")
    return "The microphone is unavailable. Check whether another app is using it and try again.";
  return "Genie couldn’t start the microphone. Check your device settings and try again.";
}

export function mountVoice(button, status, onTranscript) {
  let active;
  let worker;
  const label = "Speak your order";
  const show = (text = "", failed = false) => {
    status.textContent = text;
    status.classList.toggle("warn", failed);
  };
  const resetButton = () => {
    button.disabled = false;
    button.classList.remove("listening");
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", "false");
  };
  const discardWorker = () => {
    worker?.terminate();
    worker = undefined;
  };
  const finish = (run, text, failed = false) => {
    if (active !== run) return;
    active = undefined;
    clearTimeout(run.timer);
    run.cancelTranscription?.();
    if (run.recorder?.state === "recording") run.recorder.stop();
    stopTracks(run.stream);
    resetButton();
    show(text, failed);
  };

  function transcribe(samples, run) {
    worker ??= new Worker(new URL("./voice-worker.js", import.meta.url), { type: "module" });
    const current = worker;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        run.cancelTranscription = undefined;
        current.removeEventListener("message", result);
        current.removeEventListener("error", fail);
      };
      const fail = () => {
        cleanup();
        discardWorker();
        reject(new Error("Voice recognition unavailable"));
      };
      const result = ({ data }) => {
        if (data.failed) return fail();
        cleanup();
        resolve(data.text);
      };
      const timeout = setTimeout(fail, TRANSCRIPTION_TIMEOUT_MS);
      run.cancelTranscription = fail;
      current.addEventListener("message", result);
      current.addEventListener("error", fail);
      current.postMessage(samples, [samples.buffer]);
    });
  }

  async function useRecording(run) {
    if (active !== run) return;
    clearTimeout(run.timer);
    stopTracks(run.stream);
    resetButton();
    button.disabled = true;
    show(worker ? "Transcribing…" : "Preparing voice recognition. The first use downloads a speech model.");
    try {
      const recording = new Blob(run.chunks, { type: run.recorder.mimeType });
      if (!recording.size) return finish(run, "I didn’t hear anything. Try recording again.", true);
      const samples = await speechSamples(recording);
      if (active !== run) return;
      if (samples.length < SAMPLE_RATE / 5 || !samples.some((n) => Math.abs(n) > 0.005))
        return finish(run, "I didn’t hear anything. Try speaking closer to the mic.", true);
      const text = await transcribe(samples, run);
      if (active !== run) return;
      if (!text) return finish(run, "I couldn’t make out the words. Try recording again.", true);
      finish(run, onTranscript(text) ? "Transcript added. Review it before sending." : "Your draft is full.", false);
    } catch {
      finish(run, "Voice recognition couldn’t finish. Try again on a stable connection, or type your message.", true);
    }
  }

  function stopRecording(run) {
    if (run.recorder?.state !== "recording") return;
    button.disabled = true;
    button.classList.remove("listening");
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", "false");
    show("Processing recording…");
    run.recorder.stop();
  }

  button.addEventListener("click", async () => {
    if (active) return stopRecording(active);
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.AudioContext || !window.OfflineAudioContext) {
      return show("Microphone recording is unavailable in this browser. Open Genie in Chrome or Edge to try voice input.", true);
    }
    const run = { chunks: [] };
    active = run;
    button.disabled = true;
    show("Waiting for microphone access…");
    try {
      window.speechSynthesis?.cancel();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } });
      if (active !== run) return stopTracks(stream);
      run.stream = stream;
      const recorder = new MediaRecorder(stream);
      run.recorder = recorder;
      recorder.addEventListener("dataavailable", (event) => { if (event.data.size) run.chunks.push(event.data); });
      recorder.addEventListener("stop", () => useRecording(run), { once: true });
      recorder.addEventListener("error", () => finish(run, "The recording stopped unexpectedly. Try again.", true), { once: true });
      recorder.start();
      button.disabled = false;
      button.classList.add("listening");
      button.setAttribute("aria-label", "Stop recording");
      button.setAttribute("aria-pressed", "true");
      show("Recording. Tap the mic when you’re done.");
      run.timer = setTimeout(() => stopRecording(run), MAX_RECORDING_MS);
    } catch (error) {
      finish(run, microphoneError(error), true);
    }
  });
  const cancel = () => { if (active) finish(active); else show(); };
  window.addEventListener("pagehide", cancel);
  return cancel;
}
