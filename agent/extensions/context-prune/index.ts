import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type ContextMessageLike,
	type RecentCompactionFiles,
	collectRecentCompactionFiles,
	findTurnCutoff,
	pruneBeforeWatermark,
	slimCompactionSummary,
} from "./prune.ts";

// Models without Pi idle cache warming (e.g. Gemini) use a 10-minute idle
// threshold; models with promptCache (e.g. Claude Opus 5.5, warmed for 30 min)
// wait 35 minutes so pruning only advances after the cache has genuinely expired.
export const DEFAULT_IDLE_THRESHOLD_MS = 10 * 60 * 1000;
export const DEFAULT_WARMED_IDLE_THRESHOLD_MS = 35 * 60 * 1000;
export const DEFAULT_KEEP_RECENT_TURNS = 4;
export const DEFAULT_MIN_PRUNE_CHARS = 1500;

export interface ContextPruneOptions {
	idleThresholdMs?: number;
	warmedIdleThresholdMs?: number;
	keepRecentTurns?: number;
	minPruneChars?: number;
	now?: () => number;
}

function formatApproxTokens(chars: number): string {
	const tokens = Math.round(chars / 4);
	if (tokens >= 1000) return `~${(tokens / 1000).toFixed(1)}k tokens`;
	return `~${tokens} tokens`;
}

function readEnvIdleMs(): number | undefined {
	const raw = process.env.PI_CONTEXT_PRUNE_IDLE_MS;
	if (!raw) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export const ENTRY_TYPE = "context-prune-state";

function latestWatermark(branch: readonly any[]): number {
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry?.type === "compaction") return 0;
		if (entry?.type === "custom" && entry?.customType === ENTRY_TYPE) {
			const w = entry?.data?.watermark;
			if (typeof w === "number" && Number.isInteger(w) && w >= 0) return w;
		}
	}
	return 0;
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
	const envIdleMs = readEnvIdleMs();
	const idleThresholdMs = options.idleThresholdMs ?? envIdleMs ?? DEFAULT_IDLE_THRESHOLD_MS;
	const warmedIdleThresholdMs = options.warmedIdleThresholdMs ?? envIdleMs ?? DEFAULT_WARMED_IDLE_THRESHOLD_MS;
	const keepRecentTurns = options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS;
	const minPruneChars = options.minPruneChars ?? DEFAULT_MIN_PRUNE_CHARS;
	const now = options.now ?? Date.now;

	let watermark = 0;
	let lastActivityAt: number | undefined;
	let recentCompactionFiles: RecentCompactionFiles | null = null;
	let notifiedSlim = false;

	const syncFromBranch = (branch: readonly any[]) => {
		watermark = latestWatermark(branch);
		lastActivityAt = latestBranchTimestamp(branch) ?? now();
		recentCompactionFiles = collectRecentCompactionFiles(branch);
		notifiedSlim = false;
	};

	pi.on("session_start", (_event, ctx) => {
		syncFromBranch(ctx.sessionManager.getBranch?.() ?? []);
	});

	pi.on("session_tree", (_event, ctx) => {
		syncFromBranch(ctx.sessionManager.getBranch?.() ?? []);
	});

	pi.on("session_compact", (_event, ctx) => {
		watermark = 0;
		lastActivityAt = now();
		recentCompactionFiles = collectRecentCompactionFiles(ctx.sessionManager.getBranch?.() ?? []);
		notifiedSlim = false;
	});

	pi.on("context", (event, ctx) => {
		const rawMessages = (event.messages ?? []) as unknown as readonly ContextMessageLike[];
		const slimmed = slimCompactionSummary(rawMessages, recentCompactionFiles);
		const messages = slimmed.messages;
		if (slimmed.savedChars > 0 && !notifiedSlim) {
			notifiedSlim = true;
			const kb = (slimmed.savedChars / 1024).toFixed(1);
			ctx.ui?.notify?.(
				`Slimmed compaction file list (${formatApproxTokens(slimmed.savedChars)}, ${kb} KB)`,
				"info",
			);
		}

		const currentNow = now();
		const hasPromptCache = Boolean((ctx.model as { promptCache?: unknown } | undefined)?.promptCache);
		const thresholdMs = hasPromptCache ? warmedIdleThresholdMs : idleThresholdMs;
		const safeCutoff = findTurnCutoff(messages, keepRecentTurns);

		let advanced = false;
		if (lastActivityAt !== undefined && currentNow - lastActivityAt >= thresholdMs) {
			if (safeCutoff > watermark) {
				watermark = safeCutoff;
				advanced = true;
				pi.appendEntry?.(ENTRY_TYPE, { watermark });
			}
		}
		lastActivityAt = currentNow;

		const effectiveWatermark = Math.min(watermark, safeCutoff);
		if (effectiveWatermark === 0) {
			return slimmed.savedChars > 0 ? { messages: messages as unknown as typeof event.messages } : undefined;
		}

		const result = pruneBeforeWatermark(messages, effectiveWatermark, minPruneChars);
		if (result.prunedCount === 0) {
			return slimmed.savedChars > 0 ? { messages: messages as unknown as typeof event.messages } : undefined;
		}
		if (advanced) {
			const kb = (result.savedChars / 1024).toFixed(1);
			const noun = result.prunedCount === 1 ? "output" : "outputs";
			ctx.ui?.notify?.(
				`Pruned ${result.prunedCount} old tool ${noun} (${formatApproxTokens(result.savedChars)}, ${kb} KB)`,
				"info",
			);
		}
		return { messages: result.messages as unknown as typeof event.messages };
	});

	pi.on("agent_end", () => {
		lastActivityAt = now();
	});
}
