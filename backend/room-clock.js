const { performance } = require('node:perf_hooks');

const STEP_MS = 30_000;
const BANK_MS = 180_000;

function createRoomClock(now = () => performance.now()) {
  const banks = [BANK_MS, BANK_MS];
  const steps = [STEP_MS, STEP_MS];
  let seat = null;
  let startedAt = null;

  function snapshot(at = now()) {
    const elapsed = startedAt === null ? 0 : Math.max(0, at - startedAt);
    const players = banks.map((bankMs, index) => seat === index
      ? { stepMs: Math.max(0, steps[index] - elapsed), bankMs: Math.max(0, bankMs - Math.max(0, elapsed - steps[index])) }
      : { stepMs: steps[index], bankMs });
    return { activeSeat: startedAt === null ? null : seat, players };
  }
  function pause(at = now()) {
    if (startedAt === null) return;
    const active = snapshot(at).players[seat];
    steps[seat] = active.stepMs;
    banks[seat] = active.bankMs;
    startedAt = null;
  }
  function start(nextSeat, { newTurn = false, at = now() } = {}) {
    pause(at);
    if (newTurn && seat !== null) steps[seat] = STEP_MS;
    seat = nextSeat;
    startedAt = at;
  }
  function remaining(at = now()) {
    if (seat === null) return null;
    const { stepMs, bankMs } = snapshot(at).players[seat];
    return stepMs + bankMs;
  }
  return { snapshot, pause, start, remaining };
}

module.exports = { createRoomClock };
