// Lightweight memory logging — no dependencies, near-zero overhead.
// process.memoryUsage() costs microseconds; the background peak sampler
// runs every 5s and is unref'd so it never keeps the process alive.

const MB = (b) => Math.round(b / 1048576);

let peakRss = 0;

const sampler = setInterval(() => {
  const rss = process.memoryUsage.rss();
  if (rss > peakRss) peakRss = rss;
}, 5000);
sampler.unref();

export function resetPeakRss() {
  peakRss = process.memoryUsage.rss();
}

export function logMemory(stage) {
  const m = process.memoryUsage();
  if (m.rss > peakRss) peakRss = m.rss;
  console.log("========== MEMORY ==========");
  if (stage) console.log("Stage: " + stage);
  console.log("RSS: " + MB(m.rss) + " MB");
  console.log("Heap Used: " + MB(m.heapUsed) + " MB");
  console.log("Heap Total: " + MB(m.heapTotal) + " MB");
  console.log("External: " + MB(m.external) + " MB");
  console.log("Peak RSS: " + MB(peakRss) + " MB");
  console.log("============================");
}
