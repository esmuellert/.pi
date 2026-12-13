export interface ContentPart {
	type: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ContextMessageLike {
	role?: string;
	toolName?: string;
	toolCallId?: string;
	content?: string | ContentPart[];
	summary?: string;
	timestamp?: number;
	[key: string]: unknown;
}

export interface RecentCompactionFiles {
	readFiles: string[];
	modifiedFiles: string[];
}

const NOISE_SEGMENTS = new Set(["tmp", "var", "node_modules", ".pnpm"]);

function isNoisePath(filePath: string): boolean {
	const normalized = filePath.replaceAll("\\", "/");
	if (normalized.startsWith("/private/tmp/") || normalized.startsWith("/var/folders/")) return true;
	const parts = normalized.split("/");
	return parts.some((seg) => NOISE_SEGMENTS.has(seg.toLowerCase()));
}

/**
 * Walk `branch` backwards across at most `keepCompactions` compaction boundaries
 * and collect recently read / modified file paths in LRU order (most recent first),
 * excluding transient/dependency noise paths.
 */
export function collectRecentCompactionFiles(
	branch: readonly any[],
	keepCompactions: number = 3,
): RecentCompactionFiles | null {
	let compactionsSeen = 0;
	const readSet = new Set<string>();
	const modifiedSet = new Set<string>();

	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry?.type === "compaction") {
			compactionsSeen += 1;
			if (compactionsSeen > keepCompactions) break;
			continue;
		}
		if (entry?.type !== "message") continue;
		const msg = entry.message;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (let j = msg.content.length - 1; j >= 0; j -= 1) {
			const part = msg.content[j];
			if (part?.type !== "toolCall") continue;
			const filePath = part?.arguments?.path;
			if (typeof filePath !== "string" || !filePath.trim() || isNoisePath(filePath)) continue;
			if (part.name === "edit" || part.name === "write") {
				modifiedSet.add(filePath);
			} else if (part.name === "read") {
				readSet.add(filePath);
			}
		}
	}

	if (compactionsSeen === 0) return null;

	const modifiedFiles = [...modifiedSet];
	const readFiles = [...readSet].filter((p) => !modifiedSet.has(p));
	return { readFiles, modifiedFiles };
}

function replaceFileTag(text: string, tag: "read-files" | "modified-files", files: readonly string[]): string {
	const openTag = `<${tag}>`;
	const closeTag = `</${tag}>`;
	const start = text.indexOf(openTag);
	if (start === -1) return text;
	const end = text.indexOf(closeTag, start + openTag.length);
	if (end === -1) return text;
	const replacement = files.length > 0 ? `${openTag}\n${files.join("\n")}\n${closeTag}` : "";
	const updated = text.slice(0, start) + replacement + text.slice(end + closeTag.length);
	return updated.replaceAll("\n\n\n", "\n\n").trimEnd();
}

/**
 * Replace the ever-growing `<read-files>` / `<modified-files>` sections in the
 * leading compaction summary message with the bounded LRU file lists.
 */
export function slimCompactionSummary(
	messages: readonly ContextMessageLike[],
	recent: RecentCompactionFiles | null,
): { messages: ContextMessageLike[]; savedChars: number } {
	if (!recent || messages.length === 0) return { messages: [...messages], savedChars: 0 };
	const first = messages[0];
	if (!first || (first.role !== "user" && first.role !== "compactionSummary")) {
		return { messages: [...messages], savedChars: 0 };
	}

	const rewriteText = (text: string): { text: string; saved: number } => {
		if (!text.includes("<read-files>") && !text.includes("<modified-files>")) {
			return { text, saved: 0 };
		}
		let next = replaceFileTag(text, "read-files", recent.readFiles);
		next = replaceFileTag(next, "modified-files", recent.modifiedFiles);
		if (next.length >= text.length) return { text, saved: 0 };
		return { text: next, saved: text.length - next.length };
	};

	if (typeof first.summary === "string") {
		const { text, saved } = rewriteText(first.summary);
		if (saved === 0) return { messages: [...messages], savedChars: 0 };
		return { messages: [{ ...first, summary: text }, ...messages.slice(1)], savedChars: saved };
	}

	if (typeof first.content === "string") {
		const { text, saved } = rewriteText(first.content);
		if (saved === 0) return { messages: [...messages], savedChars: 0 };
		return { messages: [{ ...first, content: text }, ...messages.slice(1)], savedChars: saved };
	}

	if (Array.isArray(first.content)) {
		let savedTotal = 0;
		const nextParts = first.content.map((part) => {
			if (part?.type !== "text" || typeof part.text !== "string") return part;
			const { text, saved } = rewriteText(part.text);
			savedTotal += saved;
			return saved > 0 ? { ...part, text } : part;
		});
		if (savedTotal === 0) return { messages: [...messages], savedChars: 0 };
		return { messages: [{ ...first, content: nextParts }, ...messages.slice(1)], savedChars: savedTotal };
	}

	return { messages: [...messages], savedChars: 0 };
}

function measureText(content: string | ContentPart[] | undefined): { chars: number; lines: number } {
	if (typeof content === "string") {
		return { chars: content.length, lines: content.length === 0 ? 0 : content.split("\n").length };
	}
	if (!Array.isArray(content)) return { chars: 0, lines: 0 };
	let chars = 0;
	let lines = 0;
	for (const part of content) {
		if (part?.type === "text" && typeof part.text === "string") {
			chars += part.text.length;
			lines += part.text.length === 0 ? 0 : part.text.split("\n").length;
		}
	}
	return { chars, lines };
}

function summarizeToolArgs(args: Record<string, unknown> | undefined): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const candidate =
		(typeof args.path === "string" && args.path) ||
		(typeof args.command === "string" && args.command) ||
		(typeof args.pattern === "string" && args.pattern) ||
		(typeof args.url === "string" && args.url) ||
		(typeof args.query === "string" && args.query) ||
		undefined;
	if (!candidate) return undefined;
	const oneLine = candidate.split(/\s+/).join(" ").trim();
	if (!oneLine) return undefined;
	return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

function collectToolSummaries(messages: readonly ContextMessageLike[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const msg of messages) {
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
			const summary = summarizeToolArgs(part.arguments);
			if (summary) map.set(part.id, summary);
		}
	}
	return map;
}

function placeholder(toolName: string | undefined, target: string | undefined, lines: number, chars: number): string {
	const name = toolName || "tool";
	const kb = (chars / 1024).toFixed(1);
	const detail = target ? ` (${target})` : "";
	return `[pruned old ${name} output${detail}: ${lines} lines, ${kb} KB — re-run tool if needed]`;
}

/**
 * Latest timestamp among `assistant` messages in `messages`, matching Claude
 * Code's time-based microcompact anchor.
 */
export function latestAssistantTimestamp(messages: readonly ContextMessageLike[]): number | undefined {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg?.role !== "assistant") continue;
		const ts = msg.timestamp;
		if (typeof ts === "number" && Number.isFinite(ts)) return ts;
		if (typeof ts === "string") {
			const parsed = Date.parse(ts);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	return undefined;
}

const SKIP_TOOLS = new Set(["edit", "write"]);

export interface NewlyPrunedResult {
	newIds: string[];
	savedChars: number;
}

/**
 * Select oversized `toolResult` IDs not yet in `prunedIds`, keeping the most
 * recent `keepRecentToolResults` eligible tool results intact (matching Claude
 * Code's `keepRecent = 5` microcompact rule).
 */
export function selectNewPrunableToolIds(
	messages: readonly ContextMessageLike[],
	prunedIds: ReadonlySet<string>,
	keepRecentToolResults: number,
	minPruneChars: number,
): NewlyPrunedResult {
	const eligibleIndices: number[] = [];
	for (let i = 0; i < messages.length; i += 1) {
		const msg = messages[i];
		if (msg?.role !== "toolResult") continue;
		if (typeof msg.toolCallId !== "string" || !msg.toolCallId) continue;
		if (msg.toolName && SKIP_TOOLS.has(msg.toolName)) continue;
		eligibleIndices.push(i);
	}

	const cutoffCount = Math.max(0, eligibleIndices.length - Math.max(0, keepRecentToolResults));
	if (cutoffCount === 0) return { newIds: [], savedChars: 0 };

	const targets = collectToolSummaries(messages);
	const newIds: string[] = [];
	let savedChars = 0;

	for (let k = 0; k < cutoffCount; k += 1) {
		const msg = messages[eligibleIndices[k]];
		const id = msg.toolCallId as string;
		if (prunedIds.has(id)) continue;
		const { chars, lines } = measureText(msg.content);
		if (chars < minPruneChars) continue;
		const note = placeholder(msg.toolName, targets.get(id), lines, chars);
		newIds.push(id);
		savedChars += Math.max(0, chars - note.length);
	}

	return { newIds, savedChars };
}

/**
 * Deterministically replace text payloads for every `toolResult` whose
 * `toolCallId` is in `prunedIds`. Preserves message structure, non-text parts,
 * and tool_use/tool_result pairing.
 */
export function applyPrunedToolIds(
	messages: readonly ContextMessageLike[],
	prunedIds: ReadonlySet<string>,
): { messages: ContextMessageLike[]; appliedCount: number } {
	if (prunedIds.size === 0) return { messages: [...messages], appliedCount: 0 };

	const targets = collectToolSummaries(messages);
	let appliedCount = 0;

	const out = messages.map((msg) => {
		if (msg?.role !== "toolResult" || typeof msg.toolCallId !== "string") return msg;
		if (!prunedIds.has(msg.toolCallId)) return msg;

		const { chars, lines } = measureText(msg.content);
		const note = placeholder(msg.toolName, targets.get(msg.toolCallId), lines, chars);
		appliedCount += 1;

		if (typeof msg.content === "string") {
			return { ...msg, content: note };
		}
		if (Array.isArray(msg.content)) {
			const nonText = msg.content.filter((part) => part?.type !== "text");
			return { ...msg, content: [{ type: "text", text: note }, ...nonText] };
		}
		return msg;
	});

	return { messages: out, appliedCount };
}
