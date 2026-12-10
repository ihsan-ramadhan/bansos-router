import test from "node:test";
import assert from "node:assert/strict";
import {
  isChatKiloModel,
  isFreeKiloModel,
  kiloModel,
  kiloUpstream,
  type KiloApiModel,
} from "../src/upstreams/kilo";
import { withFetch } from "./fetch-stub";

test("a zero price is what makes a kilo model free, not the name", () => {
  assert.equal(isFreeKiloModel({ id: "stealth/glyph-cluster", pricing: { prompt: "0", completion: "0" } }), true);
  assert.equal(isFreeKiloModel({ id: "meta/muse-ember-1.1:free", pricing: { prompt: "0", completion: "0" } }), true);
  assert.equal(isFreeKiloModel({ id: "some/paid:free", pricing: { prompt: "0.5", completion: "1" } }), false);
  assert.equal(isFreeKiloModel({ id: "openai/gpt-5.4", pricing: { prompt: "1", completion: "2" } }), false);
});

test("a model with no pricing at all falls back to the free suffix", () => {
  assert.equal(isFreeKiloModel({ id: "mystery/free:free" }), true);
  assert.equal(isFreeKiloModel({ id: "mystery/paid" }), false);
});

test("a generator with a free price still never becomes a chat model", () => {
  assert.equal(
    isChatKiloModel({ id: "flux/image", architecture: { output_modalities: ["image"] } }),
    false,
  );
  assert.equal(
    isChatKiloModel({ id: "chat/model", architecture: { output_modalities: ["text"] } }),
    true,
  );
  assert.equal(isChatKiloModel({ id: "unstated/model" }), true);
});

test("a model reads its limits, modalities and tools from the listing", () => {
  const m = kiloModel({
    id: "stealth/glyph-cluster",
    name: "Glyph Cluster",
    context_length: 262_144,
    architecture: { input_modalities: ["text", "image"] },
    supported_parameters: ["tools", "reasoning"],
  });

  assert.equal(m.name, "Glyph Cluster");
  assert.equal(m.contextWindow, 262_144);
  assert.equal(m.reasoning, true);
  assert.equal(m.supportsTools, true);
  assert.deepEqual(m.input, ["text", "image"]);
});

test("a listing that states nothing still yields a usable model", () => {
  const m = kiloModel({ id: "bare/model" });
  assert.equal(m.name, "bare/model");
  assert.ok(m.contextWindow > 0);
  assert.ok(m.maxTokens > 0);
  assert.deepEqual(m.input, ["text"]);
});

test("the catalog is whatever the gateway lists as free and answers", async () => {
  const listing = {
    data: [
      { id: "good/free", name: "Good", context_length: 131_072, pricing: { prompt: "0", completion: "0" } },
      { id: "paid/model", pricing: { prompt: "1", completion: "2" } },
      { id: "image/route", pricing: { prompt: "0", completion: "0" }, architecture: { output_modalities: ["image"] } },
      { id: "twin:free", pricing: { prompt: "0", completion: "0" } },
      { id: "twin", pricing: { prompt: "0", completion: "0" } },
    ],
  } satisfies { data: KiloApiModel[] };

  await withFetch(
    (async () => Response.json(listing)) as typeof fetch,
    async () => {
      const live = await kiloUpstream.fetchCatalog();
      assert.deepEqual(live?.map((m) => m.id), ["good/free", "twin:free"]);
    },
  );
});

test("an unreachable listing keeps the last-known catalog", async () => {
  await withFetch(
    (async () => new Response("down", { status: 503 })) as typeof fetch,
    async () => {
      assert.equal(await kiloUpstream.fetchCatalog(), null);
    },
  );
});
