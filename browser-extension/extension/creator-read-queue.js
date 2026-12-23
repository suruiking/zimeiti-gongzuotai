// A reader may briefly open a second tab to verify the account. Keep enough
// capacity for two platforms while limiting tabs created by maintenance jobs.
const limit = 2;
let active = 0;
let publishing = 0;
const waiting = [];
const resumeWaiters = [];

function drain() {
  while (!publishing && active < limit && waiting.length) {
    waiting.sort((a, b) => b.priority - a.priority);
    active += 1;
    waiting.shift().resolve();
  }
}

// Uploads keep priority. Existing reads can finish their current page; no new
// maintenance tab starts until the publication session releases its slot.
export function pauseCreatorReads() {
  publishing += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    publishing -= 1;
    if (!publishing) while (resumeWaiters.length) resumeWaiters.shift()();
    drain();
  };
}

export async function waitForCreatorReadWindow() {
  if (!publishing) return;
  await new Promise(resolve => resumeWaiters.push(resolve));
}

export async function runBackgroundCreatorRead(read, priority = 0) {
  await new Promise(resolve => {
    waiting.push({ resolve, priority });
    drain();
  });
  try {
    await waitForCreatorReadWindow();
    return await read();
  } finally {
    active -= 1;
    drain();
  }
}
