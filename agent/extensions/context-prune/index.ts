import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type ContextMessageLike,
	type RecentCompactionFiles,
	applyPrunedToolIds,
	collectRecentCompactionFiles,
	latestAssistantTimestamp,
	selectNewPrunableToolIds,
	slimCompactionSummary,
} from "./prune.ts";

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

function formatSavings(chars: number): string {
	const tokens = Math.round(chars / 4);
	const tok = tokens >= 1000 ? `~${(tokens / 1000).toFixed(1)}k tokens` : `~${tokens} tokens`;
	return `${tok}, ${(chars / 1024).toFixed(1)} KB`;
}

function readEnvIdleMs(): number | undefined {
	const parsed = Number(process.env.PI_CONTEXT_PRUNE_IDLE_MS);
	return process.env.PI_CONTEXT_PRUNE_IDLE_MS && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function restorePruneState(branch: readonly any[]): { ids: Set<string>; slimFiles: RecentCompactionFiles | null } {
	const ids = new Set<string>();
	let slimFiles: RecentCompactionFiles | null = null;
	let start = 0;
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		if (branch[i]?.type === "compaction") { start = i + 1; break; }
	}
	for (let i = start; i < branch.length; i += 1) {
		const data = branch[i]?.type === "custom" && branch[i]?.customType === ENTRY_TYPE ? branch[i].data : null;
		if (!data) continue;
		if (Array.isArray(data.ids)) {
			for (const id of data.ids) if (typeof id === "string" && id) ids.add(id);
		}
		if (Array.isArray(data.slimFiles?.readFiles) && Array.isArray(data.slimFiles?.modifiedFiles)) {
			slimFiles = data.slimFiles;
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

	const sync = (_event: unknown, ctx: ExtensionContext) => {
		({ ids: prunedIds, slimFiles } = restorePruneState(ctx.sessionManager.getBranch?.() ?? []));
	};
	pi.on("session_start", sync);
	pi.on("session_tree", sync);
	pi.on("session_compact", sync);

	pi.on("context", (event, ctx) => {
		const rawMessages = (event.messages ?? []) as unknown as readonly ContextMessageLike[];
		const thresholdMs = (ctx.model as { promptCache?: unknown } | undefined)?.promptCache ? warmedIdleThresholdMs : idleThresholdMs;
		const lastAssistantAt = latestAssistantTimestamp(rawMessages);

		if (lastAssistantAt !== undefined && now() - lastAssistantAt >= thresholdMs) {
			let newlySlimmedChars = 0;
			let newlySlimmedFiles: RecentCompactionFiles | undefined;
			if (!slimFiles) {
				const candidate = collectRecentCompactionFiles(ctx.sessionManager.getBranch?.() ?? []);
				const check = slimCompactionSummary(rawMessages, candidate);
				if (candidate && check.savedChars > 0) {
					slimFiles = candidate;
					newlySlimmedFiles = candidate;
					newlySlimmedChars = check.savedChars;
				}
			}

			const delta = selectNewPrunableToolIds(rawMessages, prunedIds, keepRecentToolResults, minPruneChars);
			for (const id of delta.newIds) prunedIds.add(id);

			if (delta.newIds.length > 0 || newlySlimmedFiles) {
				pi.appendEntry?.(ENTRY_TYPE, {
					...(delta.newIds.length > 0 ? { ids: delta.newIds } : {}),
					...(newlySlimmedFiles ? { slimFiles: newlySlimmedFiles } : {}),
				});
			}
			if (newlySlimmedChars > 0) {
				ctx.ui?.notify?.(`Slimmed compaction file list (${formatSavings(newlySlimmedChars)})`, "info");
			}
			if (delta.newIds.length > 0) {
				const noun = delta.newIds.length === 1 ? "output" : "outputs";
				ctx.ui?.notify?.(`Pruned ${delta.newIds.length} old tool ${noun} (${formatSavings(delta.savedChars)})`, "info");
			}
		}

		const slimmed = slimCompactionSummary(rawMessages, slimFiles);
		const applied = applyPrunedToolIds(slimmed.messages, prunedIds);
		if (applied.appliedCount === 0 && slimmed.savedChars === 0) return;
		return { messages: (applied.appliedCount > 0 ? applied.messages : slimmed.messages) as unknown as typeof event.messages };
	});
}
