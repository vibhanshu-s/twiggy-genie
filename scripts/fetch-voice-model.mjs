import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const model = "Xenova/whisper-base";
const revision = "64da57285918e20ea79ea5c88eed7197933abaa8";
const root = join("models", model);
const files = [
  ["config.json", 2248],
  ["generation_config.json", 3776],
  ["preprocessor_config.json", 339],
  ["tokenizer.json", 2480466],
  ["tokenizer_config.json", 282683],
  ["onnx/encoder_model_quantized.onnx", 23200850, "3e345e977b55620a37c0c2b2af0644e019afdfad562dcf71eb929bb7274285f9"],
  ["onnx/decoder_model_merged_quantized.onnx", 53707539, "a6beb6baabb66f00b6a686d828c95ffca6146d51900cbad0266cad38f64cf861"],
];

async function valid(file, size, checksum) {
  if ((await stat(file).catch(() => null))?.size !== size) return false;
  if (!checksum) return true;
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex") === checksum;
}

await Promise.all(files.map(async ([name, size, checksum]) => {
  const path = join(root, name);
  if (await valid(path, size, checksum)) return;
  await mkdir(dirname(path), { recursive: true });
  const partial = path + ".part";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const url = new URL(`https://huggingface.co/${model}/resolve/${revision}/${name}`);
      if (attempt > 1) url.searchParams.set("retry", String(Date.now()));
      const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
      if (!(await valid(partial, size, checksum))) throw new Error("download failed verification");
      await rename(partial, path);
      return;
    } catch (error) {
      if (attempt === 3) throw new Error(`Could not download ${name}`, { cause: error });
    } finally {
      await rm(partial, { force: true });
    }
  }
}));
console.log("Pinned Whisper model is ready.");
