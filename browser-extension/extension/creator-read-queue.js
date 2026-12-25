// A reader may briefly open a second tab to verify the account. Keep enough
// capacity for two platforms while limiting tabs created by maintenance jobs.
const limit = 2;
let active = 0;
const publishing = new Map();
const waiting = [];
const resumeWaiters = [];

function isPaused(platform) {
  return platform ? publishing.has("") || publishing.has(platform) : publishing.size > 0;
}

function drain() {
  waiting.sort((a, b) => b.priority - a.priority);
  while (active < limit && waiting.length) {
    const index = waiting.findIndex(item => !isPaused(item.platform));
    if (index < 0) return;
    active += 1;
    waiting.splice(index, 1)[0].resolve();
  }
}

// During uploads, defer metrics and reads of the same platform. Read-only
// results from other platforms can still be checked in background tabs.
export function pauseCreatorReads(platform = "") {
  publishing.set(platform, (publishing.get(platform) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = publishing.get(platform) - 1;
    if (left) publishing.set(platform, left);
    else publishing.delete(platform);
    for (let i = resumeWaiters.length - 1; i >= 0; i--) {
      if (!isPaused(resumeWaiters[i].platform)) resumeWaiters.splice(i, 1)[0].resolve();
    }
    drain();
  };
}

export async function waitForCreatorReadWindow(platform = "") {
  if (!isPaused(platform)) return;
  await new Promise(resolve => resumeWaiters.push({ resolve, platform }));
}

export async function runBackgroundCreatorRead(read, priority = 0, platform = "") {
  await new Promise(resolve => {
    waiting.push({ resolve, priority, platform });
    drain();
  });
  try {
    await waitForCreatorReadWindow(platform);
    return await read();
  } finally {
    active -= 1;
    drain();
  }
}
