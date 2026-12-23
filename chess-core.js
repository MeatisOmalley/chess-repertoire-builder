"use strict";
(() => {
  const FILES = "abcdefgh";
  const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

  // A state is { b: { square: piece }, turn, cast, ep, half, full } and is never
  // changed once made: apply() returns a new one. That lets keys and legal
  // moves be remembered per state. Move generation works on a 64-entry array
  // (a1 = 0, b1 = 1 ... h8 = 63) and tables of the squares each piece reaches.
  const NAMES = Array.from({ length: 64 }, (_, i) => FILES[i & 7] + ((i >> 3) + 1));
  const INDEX = new Map(NAMES.map((name, i) => [name, i]));
  const at = (file, rank) => file >= 0 && file < 8 && rank >= 0 && rank < 8 ? rank * 8 + file : -1;
  const table = fn => Array.from({ length: 64 }, (_, i) => fn(i & 7, i >> 3));
  const steps = offsets => table((f, r) => offsets.map(([df, dr]) => at(f + df, r + dr)).filter(i => i >= 0));
  const rays = directions => table((f, r) => directions.map(([df, dr]) => {
    const squares = [];
    for (let nf = f + df, nr = r + dr; at(nf, nr) >= 0; nf += df, nr += dr) squares.push(at(nf, nr));
    return squares;
  }).filter(squares => squares.length));
  const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const KNIGHT = steps([[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]);
  const KING = steps([[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]]);
  const BISHOP = rays(DIAGONAL);
  const ROOK = rays(STRAIGHT);
  const QUEEN = rays([...DIAGONAL, ...STRAIGHT]);
  // Squares a pawn of each colour captures on.
  const PAWN = { w: steps([[-1, 1], [1, 1]]), b: steps([[-1, -1], [1, -1]]) };

  const color = piece => piece < "a" ? "w" : "b";
  const type = piece => piece.toLowerCase();
  const opp = side => side === "w" ? "b" : "w";

  function parseFen(fen) {
    const [rows, turn = "w", cast = "-", ep = "-", half = "0", full = "1"] = fen.trim().split(/\s+/);
    const b = {};
    let rank = 8;
    for (const row of rows.split("/")) {
      let file = 0;
      for (const char of row) {
        if (char >= "0" && char <= "9") file += +char;
        else b[FILES[file++] + rank] = char;
      }
      rank--;
    }
    return { b, turn, cast, ep, half: +half, full: +full };
  }

  function placement(s) {
    let out = "";
    for (let rank = 7; rank >= 0; rank--) {
      let empty = 0;
      for (let file = 0; file < 8; file++) {
        const piece = s.b[NAMES[rank * 8 + file]];
        if (!piece) { empty++; continue; }
        if (empty) { out += empty; empty = 0; }
        out += piece;
      }
      if (empty) out += empty;
      if (rank) out += "/";
    }
    return out;
  }

  function boardOf(s) {
    const board = new Array(64).fill("");
    for (const square in s.b) {
      const index = INDEX.get(square);
      if (index !== undefined) board[index] = s.b[square];
    }
    return board;
  }

  function attacked(board, target, by) {
    const white = by === "w";
    for (const from of PAWN[opp(by)][target]) if (board[from] === (white ? "P" : "p")) return true;
    for (const from of KNIGHT[target]) if (board[from] === (white ? "N" : "n")) return true;
    for (const from of KING[target]) if (board[from] === (white ? "K" : "k")) return true;
    const queen = white ? "Q" : "q";
    for (const [lines, slider] of [[BISHOP, white ? "B" : "b"], [ROOK, white ? "R" : "r"]]) {
      for (const line of lines[target]) {
        for (let i = 0; i < line.length; i++) {
          const piece = board[line[i]];
          if (!piece) continue;
          if (piece === queen || piece === slider) return true;
          break;
        }
      }
    }
    return false;
  }

  function inCheck(board, side) {
    const king = board.indexOf(side === "w" ? "K" : "k");
    return king < 0 || attacked(board, king, opp(side));
  }

  // FEN names an en-passant square only when a legal capture onto it exists
  // (the X-FEN rule Lichess follows). Positions therefore compare equal however
  // they were reached: 1.e4 e6 2.d4 and 1.d4 e6 2.e4 are one position.
  function legalEp(s) {
    if (!s.ep || s.ep === "-") return "-";
    const target = INDEX.get(s.ep);
    const white = s.turn === "w";
    if (target === undefined || target >> 3 !== (white ? 5 : 2)) return "-";
    const victim = target + (white ? -8 : 8);
    if (s.b[NAMES[victim]] !== (white ? "p" : "P")) return "-";
    const pawn = white ? "P" : "p";
    for (const from of PAWN[opp(s.turn)][target]) {
      if (s.b[NAMES[from]] !== pawn) continue;
      const board = boardOf(s);
      board[from] = board[victim] = "";
      board[target] = pawn;
      if (!inCheck(board, s.turn)) return s.ep;
    }
    return "-";
  }

  const keys = new WeakMap();
  // The first four FEN fields: what makes two positions the same position.
  function key(s) {
    let value = keys.get(s);
    if (value === undefined) {
      value = `${placement(s)} ${s.turn} ${s.cast || "-"} ${legalEp(s)}`;
      keys.set(s, value);
    }
    return value;
  }

  function fen(s) {
    return `${key(s)} ${s.half} ${s.full}`;
  }

  function pseudo(s, board) {
    const out = [];
    const side = s.turn;
    const white = side === "w";
    const ep = INDEX.has(s.ep) ? INDEX.get(s.ep) : -1;
    for (const square in s.b) {
      const from = INDEX.get(square);
      const piece = s.b[square];
      if (from === undefined || color(piece) !== side) continue;
      const t = type(piece);
      const add = (to, promotion = null, flags = "") => {
        const target = board[to];
        if (target && color(target) === side) return;
        out.push({ from: square, to: NAMES[to], promotion, flags, captured: target || null, piece: t });
      };
      const slide = lines => {
        for (const line of lines[from]) for (const to of line) {
          add(to);
          if (board[to]) break;
        }
      };
      if (t === "p") {
        const forward = white ? 8 : -8;
        const rank = from >> 3;
        const promotes = rank === (white ? 6 : 1);
        const one = from + forward;
        if (one >= 0 && one < 64 && !board[one]) {
          if (promotes) for (const promotion of "qrbn") add(one, promotion, "p");
          else add(one);
          if (rank === (white ? 1 : 6) && !board[one + forward]) add(one + forward, null, "b");
        }
        for (const to of PAWN[side][from]) {
          const passing = to === ep && !board[to];
          if (!board[to] && !passing) continue;
          if (promotes) for (const promotion of "qrbn") add(to, promotion, "p");
          else add(to, null, passing ? "ep" : "");
        }
      } else if (t === "n") for (const to of KNIGHT[from]) add(to);
      else if (t === "b") slide(BISHOP);
      else if (t === "r") slide(ROOK);
      else if (t === "q") slide(QUEEN);
      else if (t === "k") {
        for (const to of KING[from]) add(to);
        const home = white ? 4 : 60;
        const rook = white ? "R" : "r";
        const free = (...squares) => squares.every(to => !board[to]);
        const safe = (...squares) => squares.every(to => !attacked(board, to, opp(side)));
        if (from !== home || !/[KQkq]/.test(s.cast)) continue;
        if (s.cast.includes(white ? "K" : "k") && board[home + 3] === rook && free(home + 1, home + 2) && safe(home, home + 1, home + 2)) add(home + 2, null, "k");
        if (s.cast.includes(white ? "Q" : "q") && board[home - 4] === rook && free(home - 1, home - 2, home - 3) && safe(home, home - 1, home - 2)) add(home - 2, null, "q");
      }
    }
    return out;
  }

  // Would this move leave the mover's own king attacked? Plays it on the
  // working board and takes it back.
  function leavesCheck(board, m, side) {
    const from = INDEX.get(m.from);
    const to = INDEX.get(m.to);
    const victim = m.flags === "ep" ? to + (side === "w" ? -8 : 8) : -1;
    const moved = board[from];
    const target = board[to];
    const taken = victim >= 0 ? board[victim] : "";
    board[from] = "";
    if (victim >= 0) board[victim] = "";
    board[to] = moved;
    const check = inCheck(board, side);
    board[to] = target;
    if (victim >= 0) board[victim] = taken;
    board[from] = moved;
    return check;
  }

  let legalState = null;
  let legalMoves = [];
  // Callers ask for the same position's moves several times in a row (to find a
  // move, name it, then play it), so the last answer is kept.
  function legal(s) {
    if (s === legalState) return legalMoves;
    const board = boardOf(s);
    legalMoves = pseudo(s, board).filter(m => !leavesCheck(board, m, s.turn));
    legalState = s;
    return legalMoves;
  }

  function hasLegalMove(s) {
    const board = boardOf(s);
    return pseudo(s, board).some(m => !leavesCheck(board, m, s.turn));
  }

  function apply(s, m) {
    const b = { ...s.b };
    const piece = b[m.from];
    const side = color(piece);
    const white = side === "w";
    const pawn = type(piece) === "p";
    const rank = white ? 1 : 8;
    delete b[m.from];
    if (m.flags === "ep") delete b[m.to[0] + (+m.to[1] + (white ? -1 : 1))];
    b[m.to] = m.promotion ? (white ? m.promotion.toUpperCase() : m.promotion) : piece;
    if (m.flags === "k") { b[`f${rank}`] = b[`h${rank}`]; delete b[`h${rank}`]; }
    if (m.flags === "q") { b[`d${rank}`] = b[`a${rank}`]; delete b[`a${rank}`]; }
    let cast = s.cast;
    if (type(piece) === "k") cast = cast.replace(white ? /[KQ]/g : /[kq]/g, "");
    for (const [corner, right] of [["a1", "Q"], ["h1", "K"], ["a8", "q"], ["h8", "k"]]) {
      if (m.from === corner || m.to === corner) cast = cast.replace(right, "");
    }
    return {
      b,
      turn: opp(side),
      cast: cast || "-",
      ep: m.flags === "b" ? m.from[0] + (+m.from[1] + +m.to[1]) / 2 : "-",
      half: pawn || m.captured || m.flags === "ep" ? 0 : s.half + 1,
      full: s.full + (white ? 0 : 1)
    };
  }

  function san(s, m) {
    let text = "";
    if (m.flags === "k") text = "O-O";
    else if (m.flags === "q") text = "O-O-O";
    else {
      const capture = !!m.captured || m.flags === "ep";
      if (m.piece !== "p") {
        text = m.piece.toUpperCase();
        const peers = legal(s).filter(other => other.to === m.to && other.from !== m.from && other.piece === m.piece);
        if (peers.length) {
          const sameFile = peers.some(other => other.from[0] === m.from[0]);
          const sameRank = peers.some(other => other.from[1] === m.from[1]);
          text += !sameFile ? m.from[0] : !sameRank ? m.from[1] : m.from;
        }
      } else if (capture) text = m.from[0];
      text += (capture ? "x" : "") + m.to;
      if (m.promotion) text += "=" + m.promotion.toUpperCase();
    }
    const next = apply(s, m);
    if (!inCheck(boardOf(next), next.turn)) return text;
    return text + (hasLegalMove(next) ? "+" : "#");
  }

  const uciOf = m => m.from + m.to + (m.promotion || "");

  function moveUci(s, uci) {
    return legal(s).find(m => uciOf(m) === uci) || null;
  }

  function matchTransition(fromState, toPlacement) {
    let hit = null;
    for (const m of legal(fromState)) {
      const state = apply(fromState, m);
      if (placement(state) !== toPlacement) continue;
      if (hit) return null;
      hit = { m, state };
    }
    return hit && { move: { ...hit.m, san: san(fromState, hit.m), uci: uciOf(hit.m) }, state: hit.state };
  }

  // Exact SAN first; then the lenient forms other tools write (e8Q, Ngf3 when
  // unambiguous, Pe4, exd6e.p.), accepted only when they name one legal move.
  function moveSan(s, text) {
    const norm = String(text).replace(/[!?+#]+$/g, "").replace(/e\.?p\.?$/i, "").replace(/0/g, "O").trim();
    const moves = legal(s);
    const castle = norm === "O-O" ? "k" : norm === "O-O-O" ? "q" : "";
    if (castle) return moves.find(m => m.flags === castle) || null;
    // Naming a move is costly, so name only those that go to a square the text mentions.
    const exact = moves.find(m => norm.includes(m.to) && san(s, m).replace(/[+#]$/, "") === norm);
    if (exact) return exact;
    const p = norm.match(/^([PNBRQK])?([a-h])?([1-8])?[x:-]?([a-h][1-8])(?:=?([NBRQnbrq]))?$/);
    if (!p) return null;
    const piece = (p[1] || "P").toLowerCase();
    const promotion = p[5] ? p[5].toLowerCase() : null;
    const hits = moves.filter(m => m.piece === piece && m.to === p[4] && (!p[2] || m.from[0] === p[2]) && (!p[3] || m.from[1] === p[3]) && (m.promotion || null) === promotion);
    return hits.length === 1 ? hits[0] : null;
  }

  window.CRBChess = { START, parseFen, fen, key, placement, legal, apply, san, matchTransition, moveSan, moveUci };
})();
