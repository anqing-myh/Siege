const E = require('../frontend/siege_engine');

function replay(actions) {
  if (!Array.isArray(actions) || !actions.length || actions.length > 84) return null;
  const state = E.newGame();
  let end = null;
  for (const action of actions) {
    if (end || !Number.isInteger(action) || !E.legalActions(state, state.currentPlayer).includes(action)) return null;
    E.applyAction(state, state.currentPlayer, action);
    end = E.terminalInfo(state);
  }
  return end;
}

function forfeitedAreas(state, winner) {
  const [s0, s1, separated] = E.computeRegions(state);
  // Only count cells connected to a player on the committed board.
  const remaining = s0 + (separated ? s1 : 0) - 1;
  return winner === 0 ? { s0: remaining, s1: 1 } : { s0: 1, s1: remaining };
}

function view(state, hostBlue, end, preview) {
  const turn = state.currentPlayer;
  const players = state.players.map((p, i) => ({ ...p, regionSize: end ? (i ? end.s1 : end.s0) : 0 }));
  if (preview) Object.assign(players[turn], { row: preview.row, col: preview.col });
  return {
    board: state.board, players, currentPlayer: turn, turnCount: state.turnCount,
    stepRemaining: preview ? preview.stepRemaining : 3, phase: preview?.phase || 'move',
    movePath: preview?.movePath || [players[turn]], wallDir: preview?.wallDir || null,
    gameOver: !!end, winner: end?.winner ?? null, hostBlue
  };
}

function readPreview(state, input) {
  if (!input || !Array.isArray(input.movePath) || input.movePath.length > 4 ||
      !Number.isInteger(input.stepRemaining) || input.stepRemaining < 0 || input.stepRemaining > 3 ||
      !['move', 'wall'].includes(input.phase)) return null;
  const point = input.players?.[state.currentPlayer];
  if (!E.reachable(state, state.currentPlayer).some(p => p.row === point?.row && p.col === point?.col)) return null;
  if (!input.movePath.every(p => Number.isInteger(p?.row) && Number.isInteger(p?.col) && E.inBounds(p.row, p.col))) return null;
  return { row: point.row, col: point.col, stepRemaining: input.stepRemaining, phase: input.phase,
    movePath: input.movePath.map(({ row, col }) => ({ row, col })),
    wallDir: E.WALL_DIRS.includes(input.wallDir) ? input.wallDir : null };
}

function compactReplay(actions) {
  const state = E.newGame();
  const keys = [], moves = [], turns = [];
  for (const action of actions) {
    const { row, col, dirIdx } = E.actionDecode(action);
    keys.push(Buffer.from(E.stateKey(state, state.currentPlayer)));
    turns.push(state.turnCount);
    const step = E.reachable(state, state.currentPlayer).find(p => p.row === row && p.col === col).steps;
    moves.push(row * E.BOARD_SIZE + col, dirIdx | (step << 3));
    const turn = state.currentPlayer, count = state.turnCount;
    E.applyAction(state, turn, action);
    if (E.terminalInfo(state)) { state.currentPlayer = turn; state.turnCount = count; }
  }
  keys.push(Buffer.from(E.stateKey(state, state.currentPlayer)));
  turns.push(state.turnCount);
  moves.push(255, 0);
  return { n: turns.length, keys: Buffer.concat(keys).toString('base64'),
    moves: Buffer.from(moves).toString('base64'), turns: Buffer.from(turns).toString('base64') };
}

module.exports = { E, replay, forfeitedAreas, view, readPreview, compactReplay };
