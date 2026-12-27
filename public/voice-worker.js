import { env, pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js";

env.allowLocalModels = false;
env.backends.onnx.wasm.numThreads = 1;

let transcriber;
self.addEventListener("message", async ({ data: samples }) => {
  try {
    transcriber ??= pipeline("automatic-speech-recognition", "Xenova/whisper-base", {
      revision: "64da57285918e20ea79ea5c88eed7197933abaa8",
      device: "wasm",
      dtype: "q8",
    });
    const transcribe = await transcriber;
    const { text } = await transcribe(samples, { task: "transcribe", max_new_tokens: 128 });
    self.postMessage({ text: text.trim() });
  } catch (error) {
    transcriber = undefined;
    console.error("Voice transcription failed:", error);
    self.postMessage({ failed: true });
  }
});
