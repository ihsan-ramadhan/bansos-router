import { modelDef, type ModelDef, type Upstream } from "./types";

export const OVH_BASE_URL = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1";
export const OVH_PREFIX = "ovh/";

function ovhModel(
  id: string,
  name: string,
  reasoning: boolean,
  contextWindow: number,
  maxTokens: number,
  vision: boolean,
): ModelDef {
  return modelDef({
    id: `${OVH_PREFIX}${id}`,
    name: `${name} (OVH)`,
    source: "ovh",
    reasoning,
    contextWindow,
    maxTokens,
    input: vision ? ["text", "image"] : ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  });
}

export const OVH_MODELS: ModelDef[] = [
  ovhModel("gpt-oss-120b", "GPT-OSS 120B", true, 131_072, 32_768, false),
  ovhModel("gpt-oss-20b", "GPT-OSS 20B", true, 131_072, 32_768, false),
  ovhModel("DeepSeek-V4.1-Flash-1017", "DeepSeek V4.1 Flash", true, 1_048_576, 32_768, false),
  ovhModel("Qwen3.5-397B-A17B", "Qwen3.5 397B A17B", true, 262_144, 65_536, true),
  ovhModel("Qwen3.8-27B", "Qwen3.8 27B", true, 262_144, 32_768, true),
  ovhModel("Qwen3.6-27B", "Qwen3.6 27B", true, 262_144, 65_536, true),
  ovhModel("qwen3.6-35b-a3b", "Qwen3.6 35B A3B", true, 262_144, 32_768, true),
  ovhModel("Qwen3.5-9B", "Qwen3.5 9B", true, 262_144, 65_536, true),
  ovhModel("qwen3-vl-30b-a3b", "Qwen3 VL 30B A3B", false, 32_768, 32_768, true),
  ovhModel("nemotron3-nano-30b", "Nemotron 3 Nano 30B", true, 262_144, 32_768, false),
  ovhModel("nemotron3-omni-30b", "Nemotron 3 Omni 30B", true, 131_072, 32_768, true),
  ovhModel("gemma-4-26b-a4b", "Gemma 4 26B A4B", false, 262_144, 32_768, true),
  ovhModel("Mistral-Small-3.2-24B-Instruct-2506", "Mistral Small 3.2 24B", false, 131_072, 16_384, true),
  ovhModel("Meta-Llama-3_3-70B-Instruct", "Llama 3.3 70B", false, 131_072, 16_384, false),
  ovhModel("Qwen2.5-VL-72B-Instruct", "Qwen2.5 VL 72B", false, 32_768, 32_768, true),
  ovhModel("laguna-xs-2.1", "Laguna XS 2.1", false, 131_072, 16_384, false),
  ovhModel("Olala-v1.0-mini-7A1B", "Olala 1.0 Mini 7A1B", false, 32_768, 16_384, false),
];

interface OvhApiModel {
  id: string;
  context_length?: number;
  max_completion_tokens?: number;
}

const NOT_CHAT_OVH = /embed|bge|whisper|tts|stable-diffusion|guard|solaria|nvr-/i;

async function ovhAnswersChat(id: string): Promise<boolean> {
  try {
    const res = await fetch(`${OVH_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: id, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return false;
    }
    const body = (await res.json()) as { choices?: unknown[] };
    return Array.isArray(body.choices) && body.choices.length > 0;
  } catch {
    return false;
  }
}

function ovhLiveModel(m: OvhApiModel): ModelDef | null {
  if (!m.id || NOT_CHAT_OVH.test(m.id)) return null;
  const context = Number(m.context_length ?? 0);
  if (!(context > 0)) return null;
  const known = OVH_MODELS.find((k) => k.id === `${OVH_PREFIX}${m.id}`);
  if (known) return { ...known, contextWindow: context };
  const out = Number(m.max_completion_tokens ?? 0);
  return ovhModel(m.id, m.id, false, context, out > 0 ? out : 16_384, false);
}

export const ovhUpstream: Upstream = {
  id: "ovh",
  kind: "remote-keyless",
  relayAllowed: false,
  chatUrl: `${OVH_BASE_URL}/chat/completions`,

  async fetchCatalog(): Promise<ModelDef[] | null> {
    try {
      const res = await fetch(`${OVH_BASE_URL}/models`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: OvhApiModel[] };
      if (!Array.isArray(body.data)) return null;
      const listed = body.data.map(ovhLiveModel).filter((m): m is ModelDef => m !== null);
      const verified: ModelDef[] = [];
      for (const m of listed) {
        if (OVH_MODELS.some((k) => k.id === m.id)) verified.push(m);
        else if (await ovhAnswersChat(m.id.slice(OVH_PREFIX.length))) verified.push(m);
      }
      return verified.length > 0 ? verified : null;
    } catch {
      return null;
    }
  },

  requestHeaders(): Record<string, string> {
    return {};
  },

  transformRequestBody(body: Record<string, unknown>, model: ModelDef): Record<string, unknown> {
    return { ...body, model: model.id.slice(OVH_PREFIX.length) };
  },
};
