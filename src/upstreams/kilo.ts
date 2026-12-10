import { modelDef, type ModelDef, type Upstream } from "./types";

export const KILO_CHAT_URL = "https://api.kilo.ai/api/gateway/chat/completions";
export const KILO_CATALOG_URL = "https://api.kilo.ai/api/gateway/models";

export interface KiloApiModel {
  id: string;
  name?: string;
  context_length?: number;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
  pricing?: { prompt?: string; completion?: string };
  top_provider?: { context_length?: number; max_completion_tokens?: number };
}

export function isFreeKiloModel(m: KiloApiModel): boolean {
  const prompt = Number(m.pricing?.prompt);
  const completion = Number(m.pricing?.completion);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return m.id.endsWith(":free");
  return prompt === 0 && completion === 0;
}

export function isChatKiloModel(m: KiloApiModel): boolean {
  const out = m.architecture?.output_modalities;
  return !Array.isArray(out) || (out.length === 1 && out[0] === "text");
}

export function kiloModel(m: KiloApiModel): ModelDef {
  const modalities = m.architecture?.input_modalities ?? [];
  const input: ModelDef["input"] = modalities.includes("image") ? ["text", "image"] : ["text"];
  const context = Number(m.context_length ?? m.top_provider?.context_length ?? 0);
  const output = Number(m.top_provider?.max_completion_tokens ?? 0);
  const tools = m.supported_parameters
    ? { supportsTools: m.supported_parameters.includes("tools") }
    : {};
  return modelDef({
    id: m.id,
    name: m.name ? m.name : m.id,
    source: "kilo",
    reasoning: m.supported_parameters?.includes("reasoning") ?? false,
    contextWindow: context > 0 ? context : 200_000,
    maxTokens: output > 0 ? output : 32_768,
    input,
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
    ...tools,
  });
}

export const kiloUpstream: Upstream = {
  id: "kilo",
  kind: "remote-keyless",
  relayAllowed: true,
  chatUrl: KILO_CHAT_URL,

  async fetchCatalog(): Promise<ModelDef[] | null> {
    try {
      const res = await fetch(KILO_CATALOG_URL, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: KiloApiModel[] };
      const live = json.data ?? [];
      const free = live.filter((m) => m.id && isFreeKiloModel(m) && isChatKiloModel(m));
      const twins = new Set(
        free.filter((m) => m.id.endsWith(":free")).map((m) => m.id.slice(0, -":free".length)),
      );
      const offered = free.filter((m) => m.id.endsWith(":free") || !twins.has(m.id));
      if (offered.length === 0) return null;
      return offered.map(kiloModel);
    } catch {
      return null;
    }
  },

  requestHeaders(): Record<string, string> {
    return {};
  },
};
