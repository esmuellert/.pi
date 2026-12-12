import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ContextMessageLike, findTurnCutoff, pruneBeforeWatermark } from "./prune.ts";

// Default exceeds Pi's 30-minute idle cache warming window so pruning only
// advances once the prompt cache has genuinely expired.
export const DEFAULT_IDLE_THRESHOLD_MS = 35 * 60 * 1000;
export const DEFAULT_KEEP_RECENT_TURNS = 4;
export const DEFAULT_MIN_PRUNE_CHARS = 1500;

export interface ContextPruneOptions {
	idleThresholdMs?: number;
	keepRecentTurns?: number;
	minPruneChars?: number;
	now?: () => number;
}

function readEnvIdleMs(): number | undefined {
	const raw = process.env.PI_CONTEXT_PRUNE_IDLE_MS;
	if (!raw) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function latestBranchTimestamp(branch: readonly any[]): number | undefined {
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		const ts = entry?.message?.timestamp ?? entry?.timestamp;
		if (typeof ts === "number" && Number.isFinite(ts)) return ts;
		if (typeof ts === "string") {
			const parsed = Date.parse(ts);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	return undefined;
}

export default function (pi: ExtensionAPI, options: ContextPruneOptions = {}) {
	const idleThresholdMs = options.idleThresholdMs ?? readEnvIdleMs() ?? DEFAULT_IDLE_THRESHOLD_MS;
	const keepRecentTurns = options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS;
	const minPruneChars = options.minPruneChars ?? DEFAULT_MIN_PRUNE_CHARS;
	const now = options.now ?? Date.now;

	let watermark = 0;
	let lastActivityAt: number | undefined;

	pi.on("session_start", (_event, ctx) => {
		watermark = 0;
		const branch = ctx.sessionManager.getBranch?.() ?? [];
		lastActivityAt = latestBranchTimestamp(branch) ?? now();
	});

	pi.on("session_compact", () => {
		watermark = 0;
		lastActivityAt = now();
	});

	pi.on("context", (event) => {
		const messages = (event.messages ?? []) as unknown as readonly ContextMessageLike[];
		const currentNow = now();

		if (lastActivityAt !== undefined && currentNow - lastActivityAt >= idleThresholdMs) {
			const nextCutoff = findTurnCutoff(messages, keepRecentTurns);
			if (nextCutoff > watermark) watermark = nextCutoff;
		}
		lastActivityAt = currentNow;

		if (watermark === 0) return;

		const result = pruneBeforeWatermark(messages, watermark, minPruneChars);
		if (result.prunedCount === 0) return;
		return { messages: result.messages as unknown as typeof event.messages };
	});

	pi.on("agent_end", () => {
		lastActivityAt = now();
	});
}
