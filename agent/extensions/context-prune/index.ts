import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type ContextMessageLike,
	type RecentCompactionFiles,
	applyPrunedToolIds,
	collectRecentCompactionFiles,
	latestAssistantTimestamp,
	selectNewPrunableToolIds,
	slimCompactionSummary,
} from "./prune.ts";

// Models without Pi idle cache warming (e.g. Gemini) use a 10-minute idle
// threshold; models with promptCache (e.g. Claude Opus 5.5, warmed for 30 min)
// wait 35 minutes so pruning only runs after the cache has genuinely expired.
export const DEFAULT_IDLE_THRESHOLD_MS = 10 * 60 * 1000;
export const DEFAULT_WARMED_IDLE_THRESHOLD_MS = 35 * 60 * 1000;
export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 5;
export const DEFAULT_MIN_PRUNE_CHARS = 1500;
export const ENTRY_TYPE = "context-prune";

export interface ContextPruneOptions {
	idleThresholdMs?: number;
	warmedIdleThresholdMs?: number;
	keepRecentToolResults?: number;
	minPruneChars?: number;
	now?: () => number;
}

export interface RestoredPruneState {
	ids: Set<string>;
	slimFiles: RecentCompactionFiles | null;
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

/**
 * Rebuild the active prune state (`ids` + optional `slimFiles`) from the
 * current session branch since the latest compaction boundary.
 */
export function restorePruneState(branch: readonly any[]): RestoredPruneState {
	const ids = new Set<string>();
	let slimFiles: RecentCompactionFiles | null = null;
	let start = 0;
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		if (branch[i]?.type === "compaction") {
			start = i + 1;
			break;
		}
	}
	for (let i = start; i < branch.length; i += 1) {
		const entry = branch[i];
		if (entry?.type !== "custom" || entry?.customType !== ENTRY_TYPE) continue;
		const data = entry?.data;
		if (Array.isArray(data?.ids)) {
			for (const id of data.ids) {
				if (typeof id === "string" && id) ids.add(id);
			}
		}
		if (data?.slimFiles && Array.isArray(data.slimFiles.readFiles) && Array.isArray(data.slimFiles.modifiedFiles)) {
			slimFiles = {
				readFiles: data.slimFiles.readFiles.filter((x: unknown) => typeof x === "string"),
				modifiedFiles: data.slimFiles.modifiedFiles.filter((x: unknown) => typeof x === "string"),
			};
		}
	}
	return { ids, slimFiles };
}

export default function (pi: ExtensionAPI, options: ContextPruneOptions = {}) {
	const envIdleMs = readEnvIdleMs();
	const idleThresholdMs = options.idleThresholdMs ?? envIdleMs ?? DEFAULT_IDLE_THRESHOLD_MS;
	const warmedIdleThresholdMs = options.warmedIdleThresholdMs ?? envIdleMs ?? DEFAULT_WARMED_IDLE_THRESHOLD_MS;
	const keepRecentToolResults = options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS;
	const minPruneChars = options.minPruneChars ?? DEFAULT_MIN_PRUNE_CHARS;
	const now = options.now ?? Date.now;

	let prunedIds = new Set<string>();
	let slimFiles: RecentCompactionFiles | null = null;

	const syncFromBranch = (branch: readonly any[]) => {
		const restored = restorePruneState(branch);
		prunedIds = restored.ids;
		slimFiles = restored.slimFiles;
	};

	pi.on("session_start", (_event, ctx) => {
		syncFromBranch(ctx.sessionManager.getBranch?.() ?? []);
	});

	pi.on("session_tree", (_event, ctx) => {
		syncFromBranch(ctx.sessionManager.getBranch?.() ?? []);
	});

	pi.on("session_compact", (_event, ctx) => {
		syncFromBranch(ctx.sessionManager.getBranch?.() ?? []);
	});

	pi.on("context", (event, ctx) => {
		const rawMessages = (event.messages ?? []) as unknown as readonly ContextMessageLike[];
		const hasPromptCache = Boolean((ctx.model as { promptCache?: unknown } | undefined)?.promptCache);
		const thresholdMs = hasPromptCache ? warmedIdleThresholdMs : idleThresholdMs;
		const lastAssistantAt = latestAssistantTimestamp(rawMessages);
		const isIdleExpired = lastAssistantAt !== undefined && now() - lastAssistantAt >= thresholdMs;

		if (isIdleExpired) {
			let newlySlimmedChars = 0;
			let newlySlimmedFiles: RecentCompactionFiles | undefined;
			if (!slimFiles) {
				const candidate = collectRecentCompactionFiles(ctx.sessionManager.getBranch?.() ?? []);
				if (candidate) {
					const check = slimCompactionSummary(rawMessages, candidate);
					if (check.savedChars > 0) {
						slimFiles = candidate;
						newlySlimmedFiles = candidate;
						newlySlimmedChars = check.savedChars;
					}
				}
			}

			const delta = selectNewPrunableToolIds(rawMessages, prunedIds, keepRecentToolResults, minPruneChars);
			if (delta.newIds.length > 0) {
				for (const id of delta.newIds) prunedIds.add(id);
			}

			if (delta.newIds.length > 0 || newlySlimmedFiles) {
				const payload: { ids?: string[]; slimFiles?: RecentCompactionFiles } = {};
				if (delta.newIds.length > 0) payload.ids = delta.newIds;
				if (newlySlimmedFiles) payload.slimFiles = newlySlimmedFiles;
				pi.appendEntry?.(ENTRY_TYPE, payload);
			}

			if (newlySlimmedChars > 0) {
				const kb = (newlySlimmedChars / 1024).toFixed(1);
				ctx.ui?.notify?.(
					`Slimmed compaction file list (${formatApproxTokens(newlySlimmedChars)}, ${kb} KB)`,
					"info",
				);
			}
			if (delta.newIds.length > 0) {
				const kb = (delta.savedChars / 1024).toFixed(1);
				const noun = delta.newIds.length === 1 ? "output" : "outputs";
				ctx.ui?.notify?.(
					`Pruned ${delta.newIds.length} old tool ${noun} (${formatApproxTokens(delta.savedChars)}, ${kb} KB)`,
					"info",
				);
			}
		}

		const slimmed = slimCompactionSummary(rawMessages, slimFiles);
		const applied = applyPrunedToolIds(slimmed.messages, prunedIds);
		if (applied.appliedCount === 0 && slimmed.savedChars === 0) return;
		const finalMessages = applied.appliedCount > 0 ? applied.messages : slimmed.messages;
		return { messages: finalMessages as unknown as typeof event.messages };
	});
}
