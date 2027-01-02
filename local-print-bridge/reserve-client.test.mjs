import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReserveClient } from "./reserve-client.mjs";

async function seramet(t, answer) {
  const seen = { connections: 0, requests: [] };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.requests.push(`${request.method} ${request.url}`);
    answer(request, response, body, seen);
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    seen.connections += 1;
    sockets.add(socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = createReserveClient(
    new URL(`http://127.0.0.1:${server.address().port}/api/seramet/printing/consume`),
  );
  t.after(() => {
    client.close();
    server.closeAllConnections();
    server.close();
  });
  return { client, seen, sockets };
}
const json = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

test("slips share the connection opened ahead of the print", async (t) => {
  const { client, seen } = await seramet(t, (request, response) =>
    json(response, 200, request.method === "GET" ? { ok: true } : { reserved: true }),
  );
  const warmed = client.warm();
  client.warm();
  await warmed;
  await settle();
  await client.reserve({ payload: "a", signature: "b" });
  await client.reserve({ payload: "c", signature: "d" });
  client.warm();
  await settle();
  assert.equal(seen.connections, 1);
  assert.deepEqual(seen.requests, [
    "GET /api/seramet/health/live",
    "POST /api/seramet/printing/consume",
    "POST /api/seramet/printing/consume",
  ]);
});

test("only a clear yes releases a slip", async (t) => {
  let reply = [409, { code: "CONFLICT" }];
  const { client } = await seramet(t, (_request, response) => json(response, ...reply));
  for (reply of [
    [409, { reserved: true }],
    [302, { reserved: true }],
    [200, { reserved: "true" }],
    [200, {}],
  ])
    await assert.rejects(client.reserve({}), /DELIVERY_REQUIRES_RECONCILIATION/);
});

test("a dropped idle connection is asked again once, and a released slip stays refused", async (t) => {
  let released = 0;
  const { client, seen } = await seramet(t, (request, response, _body, state) => {
    // Released, but the reply is lost with the reused connection.
    if (state.requests.length === 2) {
      released += 1;
      return request.socket.destroy();
    }
    if (state.requests.length === 1) return json(response, 200, { reserved: true });
    return json(response, released ? 409 : 200, { reserved: !released });
  });
  await client.reserve({});
  await assert.rejects(client.reserve({}), /DELIVERY_REQUIRES_RECONCILIATION/);
  assert.equal(seen.requests.length, 3);
});

test("a server error or dropped line is asked again, and only a clear yes releases", async (t) => {
  const { client, seen } = await seramet(t, (request, response, _body, state) => {
    if (state.requests.length === 1) return json(response, 503, { code: "UNAVAILABLE" });
    if (state.requests.length === 2) return request.socket.destroy();
    return json(response, 200, { reserved: true });
  });
  await client.reserve({});
  assert.equal(seen.requests.length, 3);
});

test("no answer within the budget means nothing was sent, not a maybe", async (t) => {
  // A server that never answers: each ask times out, then the client gives up.
  const server = createServer(() => undefined);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = createReserveClient(
    new URL(`http://127.0.0.1:${server.address().port}/api/seramet/printing/consume`),
    { timeoutMs: 150, releaseBudgetMs: 700, retryDelays: [50, 50, 50] },
  );
  t.after(() => {
    client.close();
    server.closeAllConnections();
    server.close();
  });
  const started = Date.now();
  await assert.rejects(client.reserve({}), /RELEASE_UNAVAILABLE/);
  assert.ok(Date.now() - started < 1_500);
});

test("an unreachable Seramet is RELEASE_UNAVAILABLE; a refusal is never retried", async (t) => {
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const offline = createReserveClient(
    new URL(`http://127.0.0.1:${port}/api/seramet/printing/consume`),
    { retryDelays: [10, 10] },
  );
  t.after(() => offline.close());
  await assert.rejects(offline.reserve({}), /RELEASE_UNAVAILABLE/);

  const { client, seen } = await seramet(t, (_request, response) =>
    json(response, 409, { code: "ALREADY_RESERVED" }),
  );
  await assert.rejects(client.reserve({}), /DELIVERY_REQUIRES_RECONCILIATION/);
  assert.equal(seen.requests.length, 1);
});

test("preserves a structured release refusal without retry or raw server text", async (t) => {
  const { client, seen } = await seramet(t, (_request, response) =>
    json(response, 409, { code: "RELEASE_CLAIM_FENCED", message: "private diagnostic text" }),
  );
  await assert.rejects(
    client.reserve({}),
    (error) =>
      error.message === "DELIVERY_REQUIRES_RECONCILIATION" &&
      error.diagnosticCode === "RELEASE_CLAIM_FENCED",
  );
  assert.equal(seen.requests.length, 1);
});
