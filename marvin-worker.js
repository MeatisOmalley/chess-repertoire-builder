"use strict";
let sessionPromise = null;

function initializeRuntime(runtimeBase) {
  const base = new URL(".", runtimeBase || self.location.href);
  importScripts(new URL("ort/ort.wasm.min.js", base).href);
  ort.env.wasm.wasmPaths = new URL("ort/", base).href;
  ort.env.wasm.numThreads = 1;
}

async function loadModel(modelUrl) {
  const response = await fetch(modelUrl);
  if (!response.ok) throw new Error(`Could not load Marvin model (${response.status})`);
  const bytes = await response.arrayBuffer();
  return ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
}

self.onmessage = async event => {
  const message = event.data || {};
  try {
    if (message.type === "init") {
      initializeRuntime(message.runtimeBase);
      sessionPromise = loadModel(message.modelUrl);
      await sessionPromise;
      self.postMessage({ type: "ready" });
      return;
    }
    if (message.type !== "infer") return;
    if (!sessionPromise) throw new Error("Marvin has not been initialized");
    const session = await sessionPromise;
    const input = message.input;
    const floats = (data, ...shape) => new ort.Tensor("float32", data, [1, ...shape]);
    const result = await session.run({
      board_history: new ort.Tensor("int64", BigInt64Array.from(input.boards, BigInt), [1, 8, 64]),
      time_history: floats(input.times, 8),
      rep_flags: floats(input.repeats, 8),
      castling: floats(input.castling, 4),
      ep_mask: floats(input.enPassant, 64),
      scalars: floats(input.scalars, 9),
      legal_mask: new ort.Tensor("bool", input.legal, [1, 4096])
    }, ["move_logits", "promo_logits"]);
    const moves = new Float32Array(result.move_logits.data);
    const promotions = new Float32Array(result.promo_logits.data);
    self.postMessage({ type: "result", id: message.id, moves: moves.buffer, promotions: promotions.buffer }, [moves.buffer, promotions.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", id: message.id, message: error?.message || String(error) });
  }
};
