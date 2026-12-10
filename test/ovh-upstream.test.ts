import test from "node:test";
import assert from "node:assert/strict";
import { RuntimeCatalog } from "../src/daemon/catalog";
import { pickFailover } from "../src/daemon/server";
import { createLogger } from "../src/logger";
import { OVH_MODELS, ovhUpstream } from "../src/upstreams/ovh";
import { modelDef } from "../src/upstreams/types";
import { withFetch } from "./fetch-stub";

function listing(
  models: Array<{ id: string; context_length?: number; max_completion_tokens?: number }>,
  answers: (id: string) => boolean = () => true,
): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      const id = JSON.parse(String(init.body)).model as string;
      return answers(id)
        ? Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] })
        : new Response("not found", { status: 404 });
    }
    return new Response(JSON.stringify({ object: "list", data: models }));
  }) as typeof fetch;
}

test("the live listing decides the catalog and non-chat tools stay out", async () => {
  const live = await withFetch(
    listing([
      { id: "gpt-oss-120b", context_length: 131_072 },
      { id: "Qwen3.6-27B", context_length: 200_000 },
      { id: "bge-m3", context_length: 8_192 },
      { id: "whisper-large-v3", context_length: 0 },
      { id: "Qwen3Guard-Gen-8B", context_length: 32_768 },
    ]),
    () => ovhUpstream.fetchCatalog(),
  );

  assert.deepEqual(live?.map((m) => m.id), ["ovh/gpt-oss-120b", "ovh/Qwen3.6-27B"]);
  assert.equal(live?.[1]?.contextWindow, 200_000, "the live context wins over the seed");
  assert.ok(live?.every((m) => m.source === "ovh"));
});

test("a model with no context is not servable and drops out", async () => {
  const live = await withFetch(listing([{ id: "gpt-oss-20b", context_length: 0 }]), () =>
    ovhUpstream.fetchCatalog(),
  );
  assert.equal(live, null, "an empty catalog is reported as unreachable, not as zero models");
});

test("a listed model that cannot answer a chat turn is dropped", async () => {
  const live = await withFetch(
    listing(
      [
        { id: "brand-new-chat", context_length: 32_768 },
        { id: "Olala-v1.0-translate", context_length: 8_192 },
      ],
      (id) => id === "brand-new-chat",
    ),
    () => ovhUpstream.fetchCatalog(),
  );
  assert.deepEqual(live?.map((m) => m.id), ["ovh/brand-new-chat"]);
});

test("a seeded model is trusted without a probe on every refresh", async () => {
  let probed = 0;
  const live = await withFetch(
    listing([{ id: "gpt-oss-120b", context_length: 131_072 }], () => {
      probed += 1;
      return false;
    }),
    () => ovhUpstream.fetchCatalog(),
  );
  assert.deepEqual(live?.map((m) => m.id), ["ovh/gpt-oss-120b"]);
  assert.equal(probed, 0);
});

test("a chat model the seed never knew still makes the catalog", async () => {
  const live = await withFetch(
    listing([{ id: "brand-new-chat", context_length: 32_768, max_completion_tokens: 8_192 }]),
    () => ovhUpstream.fetchCatalog(),
  );
  assert.deepEqual(live?.map((m) => m.id), ["ovh/brand-new-chat"]);
  assert.equal(live?.[0]?.contextWindow, 32_768);
  assert.equal(live?.[0]?.maxTokens, 8_192);
});

test("an unreachable or malformed listing keeps the last-known models", async () => {
  const down = await withFetch((async () => new Response("bad gateway", { status: 502 })) as typeof fetch, () =>
    ovhUpstream.fetchCatalog(),
  );
  assert.equal(down, null);

  const garbled = await withFetch((async () => new Response("{}")) as typeof fetch, () =>
    ovhUpstream.fetchCatalog(),
  );
  assert.equal(garbled, null);
});

test("the prefix stays local and no credential is sent", () => {
  const model = OVH_MODELS.find((m) => m.id === "ovh/Qwen3.5-397B-A17B")!;
  const body = ovhUpstream.transformRequestBody!({ model: model.id, stream: true }, model);
  assert.equal(body.model, "Qwen3.5-397B-A17B");
  assert.equal(body.stream, true);
  assert.deepEqual(ovhUpstream.requestHeaders(model), {});
});

test("an ovh model is a failover candidate for a same-sized model elsewhere", () => {
  const catalog = new RuntimeCatalog([], createLogger({ level: "error" }));
  const origin = modelDef({
    id: "cat-jam-free",
    name: "Cat Jam",
    source: "zen",
    reasoning: true,
    contextWindow: 262_144,
    maxTokens: 131_072,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  });
  catalog.seed([origin, ...OVH_MODELS]);

  const picked = pickFailover(catalog, origin);
  assert.equal(picked?.source, "ovh");
  assert.equal(picked?.contextWindow, 262_144);
});
