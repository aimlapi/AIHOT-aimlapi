// The AI/ML API preset: the admin can pick it for any step, including one that needs images; its calls
// carry its own key to its own address, and the key never reaches another provider or a host a
// redirect names.
import "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import { z } from "zod";
import { closeDb } from "@aihot/backend/db";
import { modelsOverview } from "@aihot/backend/admin/models";
import { CAPABILITIES, capabilityAcceptsModel } from "@aihot/backend/editorial/models";
import { chatJson, MODELS } from "@aihot/backend/providers/llm";
import { tag } from "./setup.ts";

const PRESET = "aimlapi-gpt-4o-mini";
const KEY = "aimlapi-test-key";
const T = tag();

interface Seen { host: string; path: string; authorization: string | undefined; body: string }

async function server(handle: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
  const seen: Seen[] = [];
  const s = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ host: req.headers.host ?? "", path: req.url ?? "/", authorization: req.headers.authorization, body });
      handle(req, res, body);
    });
  });
  // Two loopback names give two origins, so a redirect between them is cross-origin.
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  const { port } = s.address() as { port: number };
  return { port, seen, close: () => new Promise<void>((resolve) => s.close(() => resolve())) };
}

const ok = (res: http.ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "aimlapi-stub", choices: [{ message: { content: JSON.stringify({ value: "ok" }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
};
const ask = (name: string, model = PRESET) => chatJson({
  model, purpose: "summarize_article", subject: `aimlapi:${T}:${name}`, promptVersion: "aimlapi-test",
  system: "Return the requested value.", user: `${T}:${name}`, schema: z.object({ value: z.string() }),
});

after(closeDb);

test("the AI/ML API preset is a choice on the model page, for steps that need images too", async () => {
  const spec = MODELS[PRESET];
  assert.ok(spec, "registered as a named model");
  assert.deepEqual([spec.service, spec.model, spec.baseUrlEnv, spec.apiKeyEnv], ["aimlapi", "openai/gpt-4o-mini", "AIMLAPI_BASE_URL", "AIMLAPI_API_KEY"]);
  assert.equal(capabilityAcceptsModel({ ...CAPABILITIES.understand, vision: true }, spec), true);
  const overview = await modelsOverview(1);
  assert.deepEqual(overview.choices.find((choice) => choice.key === PRESET), { key: PRESET, service: "aimlapi", vision: true });
});

test("a call sends the AI/ML API key to its own address only, in JSON mode, and not to other providers", async () => {
  const aimlapi = await server((_req, res) => ok(res));
  const other = await server((_req, res) => ok(res));
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      AIMLAPI_BASE_URL: `http://127.0.0.1:${aimlapi.port}/v1`, AIMLAPI_API_KEY: KEY,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${other.port}/v1`, DEEPSEEK_API_KEY: "deepseek-test-key",
    });
    const result = await ask("direct");
    assert.equal(result.model, PRESET);
    assert.equal(result.data.value, "ok");
    assert.equal(aimlapi.seen.length, 1);
    const [hit] = aimlapi.seen;
    assert.equal(hit!.path, "/v1/chat/completions");
    assert.equal(hit!.authorization, `Bearer ${KEY}`);
    const body = JSON.parse(hit!.body) as { model: string; response_format?: unknown };
    assert.equal(body.model, "openai/gpt-4o-mini");
    assert.deepEqual(body.response_format, { type: "json_object" });

    await ask("other-provider", "deepseek-flash");
    assert.equal(aimlapi.seen.length, 1, "another preset's call does not reach AI/ML API");
    assert.equal(other.seen.length, 1);
    assert.equal(other.seen[0]!.authorization, "Bearer deepseek-test-key");
  } finally {
    for (const name of ["AIMLAPI_BASE_URL", "AIMLAPI_API_KEY", "DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    await Promise.all([aimlapi.close(), other.close()]);
  }
});

test("a redirect to another host does not carry the AI/ML API key there", async () => {
  const elsewhere = await server((_req, res) => ok(res));
  // localhost and 127.0.0.1 are different origins for the same loopback server.
  const aimlapi = await server((_req, res) => {
    res.writeHead(307, { location: `http://localhost:${elsewhere.port}/v1/chat/completions` });
    res.end();
  });
  const saved = { url: process.env.AIMLAPI_BASE_URL, key: process.env.AIMLAPI_API_KEY };
  try {
    Object.assign(process.env, { AIMLAPI_BASE_URL: `http://127.0.0.1:${aimlapi.port}/v1`, AIMLAPI_API_KEY: KEY });
    await ask("redirect").catch(() => undefined);
    assert.equal(aimlapi.seen.length, 1);
    assert.equal(aimlapi.seen[0]!.authorization, `Bearer ${KEY}`);
    for (const hit of elsewhere.seen) assert.equal(hit.authorization, undefined, "the key stays with the host it was configured for");
    assert.ok(!elsewhere.seen.some((hit) => hit.body.includes(KEY)));
  } finally {
    if (saved.url === undefined) delete process.env.AIMLAPI_BASE_URL; else process.env.AIMLAPI_BASE_URL = saved.url;
    if (saved.key === undefined) delete process.env.AIMLAPI_API_KEY; else process.env.AIMLAPI_API_KEY = saved.key;
    await Promise.all([aimlapi.close(), elsewhere.close()]);
  }
});
