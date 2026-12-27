import { join, sep } from "node:path";
import type { AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";

export const MAX_VOICE_BYTES = 20 * 16_000 * Float32Array.BYTES_PER_ELEMENT;
const MIN_SAMPLES = 16_000 / 5;
let model: Promise<AutomaticSpeechRecognitionPipeline> | undefined;
let running = false;

async function loadModel() {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.localModelPath = join(process.cwd(), "models") + sep;
  return pipeline("automatic-speech-recognition", "Xenova/whisper-base", {
    dtype: "q8",
    device: "cpu",
    session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
}

function decodeRecording(buffer: Buffer) {
  const sampleBytes = Float32Array.BYTES_PER_ELEMENT;
  if (buffer.byteLength % sampleBytes !== 0 || buffer.byteLength < MIN_SAMPLES * sampleBytes)
    throw Object.assign(new Error("Record at least a moment of speech and try again."), { status: 400 });
  const samples = new Float32Array(buffer.byteLength / sampleBytes);
  let audible = false;
  for (let i = 0; i < samples.length; i++) {
    const sample = buffer.readFloatLE(i * sampleBytes);
    if (!Number.isFinite(sample)) throw Object.assign(new Error("This audio could not be read."), { status: 400 });
    samples[i] = Math.max(-1, Math.min(1, sample));
    audible ||= Math.abs(sample) > 0.005;
  }
  if (!audible) throw Object.assign(new Error("I didn’t hear anything. Try speaking closer to the mic."), { status: 422 });
  return samples;
}

export async function transcribeRecording(recording: Buffer) {
  const audio = decodeRecording(recording);
  if (running) throw Object.assign(new Error("Voice transcription is busy. Try again in a moment."), { status: 503 });
  running = true;
  try {
    const transcribe = await (model ??= loadModel().catch((error) => { model = undefined; throw error; }));
    const result = await transcribe(audio, { task: "transcribe", max_new_tokens: 128 });
    const transcript = (Array.isArray(result) ? result[0]?.text : result.text)?.trim();
    if (!transcript) throw Object.assign(new Error("I couldn’t make out the words. Try recording again."), { status: 422 });
    return transcript;
  } finally {
    running = false;
  }
}
