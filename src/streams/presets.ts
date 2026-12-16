import type { MockPreset } from "../domain/streams.js";

export const MOCK_PRESETS: MockPreset[] = [
  { key: "clean", label: "Clean", description: "Pass-through sem modificação." },
  {
    key: "subway_3g",
    label: "Subway 3G",
    description: "1500–3000 ms de latência artificial e 10% de chance de HTTP 504.",
  },
  {
    key: "cdn_degradation",
    label: "CDN Degradation",
    description: "20% dos pedidos de segmento falham com HTTP 500.",
  },
  {
    key: "stale_live_manifest",
    label: "Stale Live Manifest",
    description: "Refresh do manifesto atrasado em 4000 ms.",
  },
  {
    key: "drm_license_latency",
    label: "DRM License Latency",
    description: "Licenças ClearKey atrasadas em 3000 ms.",
  },
  {
    key: "drm_license_failure",
    label: "DRM License Failure",
    description: "Pedidos de licença ClearKey falham com HTTP 503.",
  },
  {
    key: "drm_license_recovery",
    label: "DRM License Recovery",
    description: "As duas primeiras licenças falham, depois recuperam.",
  },
  {
    key: "drm_wrong_key",
    label: "DRM Wrong Key",
    description: "A licença devolve uma chave deliberadamente errada.",
  },
  {
    key: "drm_malformed_license",
    label: "DRM Malformed License",
    description: "O servidor de licença devolve JSON malformado.",
  },
];

const VALID_PRESETS = new Set(MOCK_PRESETS.map((p) => p.key));

export function isValidPreset(preset: string): boolean {
  return VALID_PRESETS.has(preset);
}

export type ChaosEffect = {
  delayMs: number;
  injectedStatus?: number;
  intervention?: string;
};

export function evaluatePresetChaos(
  preset: string,
  kind: "master" | "variant" | "segment" | "asset" | "license",
): ChaosEffect {
  switch (preset) {
    case "subway_3g": {
      const delayMs = 1500 + Math.floor(Math.random() * 1500);
      if (kind === "segment" && Math.random() < 0.1) {
        return { delayMs, injectedStatus: 504, intervention: "subway_3g:504" };
      }
      return { delayMs, intervention: "subway_3g:latency" };
    }
    case "cdn_degradation": {
      if (kind === "segment" && Math.random() < 0.2) {
        return { delayMs: 0, injectedStatus: 500, intervention: "cdn_degradation:500" };
      }
      return { delayMs: 0 };
    }
    case "stale_live_manifest": {
      if (kind === "master" || kind === "variant") {
        return { delayMs: 4000, intervention: "stale_live_manifest:delay" };
      }
      return { delayMs: 0 };
    }
    case "drm_license_latency": {
      if (kind === "license") {
        return { delayMs: 3000, intervention: "drm_license_latency:delay" };
      }
      return { delayMs: 0 };
    }
    case "drm_license_failure": {
      if (kind === "license") {
        return { delayMs: 0, injectedStatus: 503, intervention: "drm_license_failure:503" };
      }
      return { delayMs: 0 };
    }
    default:
      return { delayMs: 0 };
  }
}
