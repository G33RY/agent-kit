// List prices for pricing token usage: subscription providers record a cost of 0.
// USD per million tokens (platform.claude.com pricing, read 2026-12-23; same table as the eval).
// Cache writes are priced as 5-minute writes: the run file does not split 5m and 1h writes.
export const PRICES = {
	opus: { input: 4, write: 5, read: 0.2, output: 20 },
	sonnet: { input: 2, write: 2.5, read: 0.1, output: 10 },
	fable: { input: 8, write: 10, read: 0.2, output: 40 },
	haiku: { input: 0.1, write: 0.125, read: 0.01, output: 0.5 },
}

export function family(model) {
	const m = String(model ?? '').toLowerCase()
	return Object.keys(PRICES).find((f) => m.includes(f)) ?? null
}

export function price(model, u) {
	const p = PRICES[family(model)]
	if (!p || !u) return null
	return ((u.input ?? 0) * p.input + (u.cacheWrite ?? 0) * p.write + (u.cacheRead ?? 0) * p.read + ((u.output ?? 0) + (u.reasoning ?? 0)) * p.output) / 1e6
}
