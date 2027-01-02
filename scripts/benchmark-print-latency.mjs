// Isolated loopback only. Time the signed HTTP submission through receipt of
// the entire ESC/POS stream, including durable queue writes and serialization.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createBridge } from "../local-print-bridge/server.mjs";
const dir = await mkdtemp(join(tmpdir(), "seramet-latency-"));
const scope = { tenantId: "simulation", branchId: "test", bridgeId: "benchmark" };
const signingKey = randomBytes(32).toString("hex"),
  token = randomBytes(32).toString("hex");
const starts = new Map(),
  received = new Set(),
  latencies = [];
const printer = createServer((socket) => {
  const chunks = [];
  socket.on("data", (b) => chunks.push(b));
  socket.on("end", () => {
    const end = performance.now();
    const bytes = Buffer.concat(chunks).toString("latin1");
    const id = bytes.match(/SPEED[0-9]+/)?.[0];
    assert.ok(id && starts.has(id) && !received.has(id));
    assert.ok(bytes.includes("END OF TICKET"));
    received.add(id);
    latencies.push(end - starts.get(id));
  });
});
printer.listen(0, "127.0.0.1");
await once(printer, "listening");
const releaseMs = Number(process.env.SIMULATED_RELEASE_MS ?? 60);
assert.ok(Number.isFinite(releaseMs) && releaseMs >= 0);
const bridge = await createBridge(
  { ...scope, signingKey, token, dataDir: dir },
  { localTest: true, consume: async () => wait(releaseMs) },
);
bridge.server.listen(0, "127.0.0.1");
await once(bridge.server, "listening");
try {
  const submit = async (i) => {
    const id = "SPEED" + i;
    starts.set(id, performance.now());
    const payload = Buffer.from(
      JSON.stringify({
        ...scope,
        id,
        v: 1,
        localTest: true,
        expiresAt: Date.now() + 60000,
        target: {
          id: "simulation",
          transport: "TCP",
          host: "127.0.0.1",
          port: printer.address().port,
        },
        documentType: ["FOOD_KOT", "BAR_TICKET", "RECEIPT", "BILL"][i % 4],
        profile: {
          paperWidth: i % 2 ? "58mm" : "80mm",
          encoding: "ascii",
          cutter: "partial",
          emphasis: true,
        },
        content: [
          id,
          "2 x Beef Dry Fry",
          "No salt",
          "1 x Rice",
          "1 x Lemonade",
          "END OF TICKET",
        ].join("\n"),
      }),
    ).toString("base64url");
    const signature = createHmac("sha256", signingKey).update(payload).digest("hex");
    const response = await fetch("http://127.0.0.1:" + bridge.server.address().port + "/jobs", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ authorization: { payload, signature } }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 202, await response.text());
  };
  for (let i = 0; i < 1000; i += 5) {
    await Promise.all(Array.from({ length: 5 }, (_, j) => submit(i + j)));
    const deadline = performance.now() + 10000;
    while (received.size < i + 5 && performance.now() < deadline) await wait(2);
    assert.equal(received.size, i + 5);
  }
  latencies.sort((a, b) => a - b);
  console.log({
    releaseMs,
    count: latencies.length,
    p50: latencies[499],
    p95: latencies[949],
    p99: latencies[989],
    max: latencies.at(-1),
    overBudget: latencies.filter((t) => t >= 1000).length,
  });
  assert.ok(latencies.at(-1) < 1000, "One or more tickets took at least one second");
} finally {
  await bridge.close();
  printer.close();
  await rm(dir, { recursive: true, force: true });
}
