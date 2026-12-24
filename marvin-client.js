"use strict";
(() => {
  const WORKER_URL = chrome.runtime.getURL("marvin-worker.js");
  const MODEL_URL = chrome.runtime.getURL("marvin/marvin_23m_fp16.onnx");
  const PIECES = "PNBRQKpnbrqk";
  const PROMOTIONS = "qrbn";
  const HISTORY = 8;
  // The ratings Marvin was trained on. Anything outside is played at the nearest.
  const MIN_RATING = 1200;
  const MAX_RATING = 2500;
  // Marvin expects clocks, but practice has none. It is always told this is a
  // 5+0 game in which every move takes four seconds. Of the made-up clocks
  // tried, this one predicted real players' moves best.
  const BASE_SECONDS = 300;
  const SECONDS_PER_MOVE = 4;
  const LOWEST_CLOCK = 60;
  let worker = null;
  let readyPromise = null;
  let nextId = 1;
  let status = "idle";
  let lastError = "";
  const pending = new Map();

  function setStatus(next) {
    status = next;
    document.dispatchEvent(new CustomEvent("crb-marvin-status", { detail: next }));
  }

  function describeError(error) {
    return error?.message || String(error || "Unknown Marvin error");
  }

  function rejectPending(error) {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function ensureWorker() {
    if (readyPromise) return readyPromise;
    lastError = "";
    setStatus("loading");
    readyPromise = (async () => {
      let blobUrl = "";
      try {
        // A content script has the page's origin for Worker construction.
        // Chrome rejects a direct chrome-extension:// worker on Chess.com, so
        // fetch the declared web-accessible worker and bootstrap it from Blob.
        const response = await fetch(WORKER_URL);
        if (!response.ok) throw new Error(`Could not load Marvin worker (${response.status})`);
        blobUrl = URL.createObjectURL(new Blob([await response.text()], { type: "text/javascript" }));
        worker = new Worker(blobUrl);
      } catch (error) {
        readyPromise = null;
        setStatus("error");
        lastError = describeError(error);
        console.error("[Chess Repertoire Builder] Marvin worker could not start:", error);
        throw error;
      } finally {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      }
      await new Promise((resolve, reject) => {
        let initTimeout = null;
        const fail = message => {
          if (initTimeout) clearTimeout(initTimeout);
          const error = message instanceof Error ? message : new Error(String(message || "Marvin worker failed"));
          lastError = describeError(error);
          console.error("[Chess Repertoire Builder] Marvin failed:", error);
          rejectPending(error);
          readyPromise = null;
          worker?.terminate();
          worker = null;
          setStatus("error");
          reject(error);
        };
        worker.onerror = event => fail(event.error || event.message || "Marvin worker crashed");
        worker.onmessage = event => {
          const message = event.data || {};
          if (message.type === "ready") { if (initTimeout) clearTimeout(initTimeout); setStatus("ready"); resolve(); return; }
          if (message.type === "error" && message.id == null) { fail(message.message); return; }
          const request = pending.get(message.id);
          if (!request) return;
          pending.delete(message.id);
          if (message.type === "error") {
            const error = new Error(message.message || "Marvin inference failed");
            lastError = describeError(error);
            console.error("[Chess Repertoire Builder] Marvin inference failed:", error);
            request.reject(error);
          } else request.resolve({ moves: new Float32Array(message.moves), promotions: new Float32Array(message.promotions) });
        };
        initTimeout = setTimeout(() => fail("Marvin initialization timed out"), 30000);
        worker.postMessage({ type: "init", modelUrl: MODEL_URL, runtimeBase: chrome.runtime.getURL("") });
      });
    })();
    return readyPromise;
  }

  function mirrorSquare(square) {
    return square[0] + String(9 - Number(square[1]));
  }

  function mirrorMove(uci) {
    return mirrorSquare(uci.slice(0, 2)) + mirrorSquare(uci.slice(2, 4)) + uci.slice(4);
  }

  // Marvin sees every board from the side to move: for Black, the ranks are
  // flipped and the colours swapped. Codes are 1-6 for the mover's P N B R Q K
  // and 7-12 for the other side's.
  function boardCodes(fen) {
    const [placement, turn] = fen.split(/\s+/);
    const black = turn === "b";
    const codes = new Array(64).fill(0);
    placement.split("/").forEach((row, rowIndex) => {
      const rank = black ? rowIndex : 7 - rowIndex;
      let file = 0;
      for (const char of row) {
        if (/\d/.test(char)) { file += Number(char); continue; }
        const piece = PIECES.indexOf(char);
        codes[rank * 8 + file++] = (black ? (piece + 6) % 12 : piece) + 1;
      }
    });
    return codes;
  }

  function effectiveRating(rating) {
    return Math.max(MIN_RATING, Math.min(MAX_RATING, Number(rating) || 1500));
  }

  function clockAfter(moves) {
    return Math.max(LOWEST_CLOCK, BASE_SECONDS - moves * SECONDS_PER_MOVE);
  }

  // fens: the current position, then the ones before it, newest first.
  // passedSquare: the square a pawn just skipped, or "-". Marvin is told about
  // every two-square pawn move; a FEN only mentions those that can be captured.
  function encode(fens, passedSquare, rating, legalUcis) {
    const [, turn, castling = "-", , half = "0", full = "1"] = fens[0].split(/\s+/);
    const black = turn === "b";
    const boards = new Int32Array(HISTORY * 64);
    const repeats = new Float32Array(HISTORY);
    const seen = new Set();
    fens.slice(0, HISTORY).forEach((fen, index) => {
      const codes = boardCodes(fen);
      const key = codes.join();
      boards.set(codes, index * 64);
      repeats[index] = seen.has(key) ? 1 : 0;
      seen.add(key);
    });
    const times = new Float32Array(HISTORY).fill(SECONDS_PER_MOVE, 0, Math.min(HISTORY, fens.length - 1));
    const enPassant = new Float32Array(64);
    if (passedSquare && passedSquare !== "-") enPassant[squareIndex(passedSquare)] = 1;
    const legal = new Uint8Array(4096);
    for (const uci of legalUcis) legal[moveIndex(black ? mirrorMove(uci) : uci)] = 1;
    const ply = (Math.max(1, Number(full) || 1) - 1) * 2 + (black ? 1 : 0);
    const own = Math.floor(ply / 2);
    const scaledRating = (effectiveRating(rating) - 1900) / 700;
    return {
      boards,
      times,
      repeats,
      castling: Float32Array.from("KQkq", right => castling.includes(right) ? 1 : 0),
      enPassant,
      scalars: Float32Array.of(scaledRating, scaledRating, ply / 100, clockAfter(own), clockAfter(ply - own), 0, 0, (Number(half) || 0) / 100, BASE_SECONDS),
      legal
    };
  }

  function squareIndex(square) {
    return (Number(square[1]) - 1) * 8 + "abcdefgh".indexOf(square[0]);
  }

  function moveIndex(uci) {
    return squareIndex(uci.slice(0, 2)) * 64 + squareIndex(uci.slice(2, 4));
  }

  // All promotions of a pawn move share one move score; a second table says how
  // that score divides between the pieces, by the file promoted on.
  function moveScore(output, uci) {
    const score = output.moves[moveIndex(uci)];
    if (uci.length < 5) return score;
    const file = "abcdefgh".indexOf(uci[2]);
    const pieces = output.promotions.subarray(file * 4, file * 4 + 4);
    const max = Math.max(...pieces);
    const total = pieces.reduce((sum, value) => sum + Math.exp(value - max), 0);
    return score + pieces[PROMOTIONS.indexOf(uci[4].toLowerCase())] - max - Math.log(total);
  }

  function randomUnit() {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    return value[0] / 0x100000000;
  }

  function sampleMove(output, legalUcis, blackToMove) {
    const scored = legalUcis
      .map(uci => ({ uci, logit: moveScore(output, blackToMove ? mirrorMove(uci) : uci) }))
      .filter(item => Number.isFinite(item.logit));
    if (!scored.length) throw new Error("Marvin found no legal move");
    const max = Math.max(...scored.map(item => item.logit));
    const weights = scored.map(item => Math.exp(item.logit - max));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let target = randomUnit() * total;
    for (let index = 0; index < scored.length; index++) {
      target -= weights[index];
      if (target <= 0) return scored[index].uci;
    }
    return scored[scored.length - 1].uci;
  }

  async function infer(input) {
    await ensureWorker();
    // The worker can crash between becoming ready and this request.
    if (!worker) throw new Error(lastError || "Marvin worker is not running");
    const id = nextId++;
    const result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Marvin inference timed out"));
      }, 30000);
      pending.set(id, {
        resolve: value => { clearTimeout(timeout); resolve(value); },
        reject: error => { clearTimeout(timeout); reject(error); }
      });
    });
    worker.postMessage({ type: "infer", id, input });
    return result;
  }

  // legalUcis must be every legal move, since Marvin is told which are legal.
  async function chooseMove(fens, passedSquare, rating, legalUcis) {
    if (!Array.isArray(legalUcis) || !legalUcis.length) throw new Error("No legal moves available");
    const output = await infer(encode(fens, passedSquare, rating, legalUcis));
    return sampleMove(output, legalUcis, fens[0].split(/\s+/)[1] === "b");
  }

  window.CRBMarvin = {
    load: ensureWorker,
    chooseMove,
    effectiveRating,
    get status() { return status; },
    get lastError() { return lastError; }
  };
})();
