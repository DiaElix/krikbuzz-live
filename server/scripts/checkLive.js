// Checks the live balls of a running server, as many viewers at once would see them:
//   node scripts/checkLive.js [address] [viewers] [seconds]
//   node scripts/checkLive.js https://my-server.example 50 45
//
// It only reads. Every fifth viewer leaves again and again, and comes back with its last
// seq. The check fails if any viewer has a gap, a repeated ball or a ball more than 1 s
// after the first viewer got it, or if two balls are more than 3 s apart.
const { WebSocket } = require("ws");

const [address = "http://localhost:5000", viewers = "50", seconds = "45"] = process.argv.slice(2);
const base = address.replace(/\/$/, "");
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
const percentile = (sorted, part) => sorted[Math.min(Math.floor(sorted.length * part), sorted.length - 1)];

const getJson = async (path) => {
  const response = await fetch(base + path);
  if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
  return response.json();
};

const arrivals = new Map(); // seq -> when each viewer got it live
const problems = [];

const watch = (index, since) => {
  const viewer = { got: [], last: since, returns: 0, isDone: false };
  const connect = () => {
    const url = `${base.replace(/^http/, "ws")}/ws?matchId=demo&since=${viewer.last}`;
    const socket = new WebSocket(url);
    viewer.socket = socket;
    const openedAt = Date.now();
    socket.on("message", (data) => {
      if (socket !== viewer.socket) return; // it has left this connection
      const now = Date.now();
      const message = JSON.parse(data);
      if (message.type === "error") return problems.push(`viewer ${index} got: ${data}`);
      if (message.type !== "ball") return; // such as a new leaderboard
      if (message.seq !== viewer.last + 1) {
        problems.push(`viewer ${index} got ${message.seq} after ${viewer.last}`);
      }
      viewer.last = message.seq;
      viewer.got.push(message.seq);
      // Balls that were missed come late on purpose, so only live ones are measured.
      if (Date.parse(message.createdAt) < openedAt) return;
      if (!arrivals.has(message.seq)) arrivals.set(message.seq, { saved: message.createdAt, at: [] });
      arrivals.get(message.seq).at.push(now);
    });
    socket.on("error", (error) => problems.push(`viewer ${index}: ${error.message}`));
    socket.on("close", (code) => {
      if (!viewer.isDone && socket === viewer.socket) problems.push(`viewer ${index} closed: ${code}`);
    });
  };
  connect();
  if (index % 5 === 0) {
    (async () => {
      for (;;) {
        await wait(4000 + index * 100);
        if (viewer.isDone) return;
        const old = viewer.socket;
        viewer.socket = null;
        old.terminate();
        await wait(3500); // long enough to miss a ball
        if (viewer.isDone) return;
        viewer.returns++;
        connect();
      }
    })();
  }
  return viewer;
};

const run = async () => {
  const health = await getJson("/api/health");
  if (health.status !== "ok") problems.push("health is not ok");
  const { balls } = await getJson("/api/matches/demo/balls?since=0");
  const since = balls.at(-1)?.seq ?? 0;
  balls.forEach(({ seq }, i) => {
    if (i > 0 && seq !== balls[i - 1].seq + 1) problems.push(`REST has ${seq} after ${balls[i - 1].seq}`);
  });
  const all = Array.from({ length: Number(viewers) }, (_, index) => watch(index, since));
  await wait(Number(seconds) * 1000);
  // Everyone must end with the same ball, so the last one is not cut off half way.
  const later = (await getJson(`/api/matches/demo/balls?since=${since}`)).balls;
  const end = later.at(-1)?.seq ?? since;
  for (let i = 0; i < 100 && all.some(({ last }) => last < end); i++) await wait(100);
  for (const viewer of all) {
    viewer.isDone = true;
    viewer.socket?.close();
  }
  all.forEach(({ last, got }, index) => {
    if (last < end) problems.push(`viewer ${index} ended at ${last} instead of ${end}`);
    if (new Set(got).size !== got.length) problems.push(`viewer ${index} got a ball twice`);
  });

  const measured = [...arrivals].sort(([a], [b]) => a - b).map(([, value]) => value);
  const spreads = measured.map(({ at }) => Math.max(...at) - Math.min(...at)).sort((a, b) => a - b);
  const delays = measured.flatMap(({ saved, at }) => at.map((time) => time - Date.parse(saved)));
  delays.sort((a, b) => a - b);
  const firsts = measured.map(({ at }) => Math.min(...at));
  const pauses = firsts.slice(1).map((time, i) => time - firsts[i]);
  if (measured.length === 0) problems.push("no live ball arrived");
  if (spreads.at(-1) > 1000) problems.push("a ball took more than 1 s to reach everyone");
  if (Math.max(...pauses) > 3000) problems.push("two balls were more than 3 s apart");

  console.log(`Viewers: ${viewers}, who came back ${all.reduce((sum, v) => sum + v.returns, 0)} times`);
  console.log(`Balls: ${since + 1} to ${end}, ${measured.length} of them live`);
  console.log(`From the first viewer to the last: at most ${spreads.at(-1)} ms`);
  console.log(
    `From being written to arriving: half within ${percentile(delays, 0.5)} ms, ` +
      `99 % within ${percentile(delays, 0.99)} ms, at most ${delays.at(-1)} ms ` +
      "(exact only if both computers' clocks agree)"
  );
  console.log(`Longest pause between two balls: ${Math.max(...pauses)} ms`);
  for (const problem of problems.slice(0, 20)) console.log(`PROBLEM: ${problem}`);
  console.log(problems.length === 0 ? "PASSED" : `FAILED with ${problems.length} problems`);
  process.exit(problems.length === 0 ? 0 : 1);
};

run().catch((error) => {
  console.error("FAILED:", error.message);
  process.exit(1);
});
