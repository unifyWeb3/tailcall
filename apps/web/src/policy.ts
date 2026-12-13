// The three risk policies: the probability each rule must clear (percent).
export const POLICIES = {
  conservative: { name: "Conservative", threshold_pct: 75 },
  balanced: { name: "Balanced", threshold_pct: 60 },
  speculative: { name: "Speculative", threshold_pct: 45 },
} as const;
export type PolicyKey = keyof typeof POLICIES;
