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

const NOISE_PATH_RE = /(?:^|\/)(?:tmp|private\/tmp|var\/folders|node_modules|\.pnpm)(?:\/|$)/i;

function isNoisePath(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	return NOISE_PATH_RE.test(normalized);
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
	const re = new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, "g");
	if (!re.test(text)) return text;
	const replacement = files.length > 0 ? `<${tag}>\n${files.join("\n")}\n</${tag}>` : "";
	return text.replace(re, replacement).replace(/\n{3,}/g, "\n\n").trimEnd();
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

export interface PruneResult {
	messages: ContextMessageLike[];
	prunedCount: number;
	savedChars: number;
}

/**
 * Find the index before the last `keepRecentTurns` user messages.
 * Everything at or after this index is protected from pruning.
 */
export function findTurnCutoff(messages: readonly ContextMessageLike[], keepRecentTurns: number): number {
	if (keepRecentTurns <= 0) return messages.length;
	let userTurns = 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i]?.role === "user") {
			userTurns += 1;
			if (userTurns >= keepRecentTurns) return i;
		}
	}
	return 0;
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
	const oneLine = candidate.replace(/\s+/g, " ").trim();
	if (!oneLine) return undefined;
	return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

function collectToolSummaries(messages: readonly ContextMessageLike[], limit: number): Map<string, string> {
	const map = new Map<string, string>();
	for (let i = 0; i < limit; i += 1) {
		const msg = messages[i];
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
 * Deterministically replace oversized text payloads in `toolResult` messages
 * strictly before `watermark`. Preserves message structure, non-text parts,
 * and tool_use/tool_result pairing.
 */
export function pruneBeforeWatermark(
	messages: readonly ContextMessageLike[],
	watermark: number,
	minPruneChars: number,
): PruneResult {
	const limit = Math.min(Math.max(0, watermark), messages.length);
	if (limit === 0) return { messages: [...messages], prunedCount: 0, savedChars: 0 };

	const targets = collectToolSummaries(messages, limit);
	let prunedCount = 0;
	let savedChars = 0;
	const out = messages.map((msg, index) => {
		if (index >= limit || msg?.role !== "toolResult") return msg;
		const { chars, lines } = measureText(msg.content);
		if (chars < minPruneChars) return msg;

		const target = typeof msg.toolCallId === "string" ? targets.get(msg.toolCallId) : undefined;
		const note = placeholder(msg.toolName, target, lines, chars);
		prunedCount += 1;
		savedChars += Math.max(0, chars - note.length);

		if (typeof msg.content === "string") {
			return { ...msg, content: note };
		}
		if (Array.isArray(msg.content)) {
			const nonText = msg.content.filter((part) => part?.type !== "text");
			return { ...msg, content: [{ type: "text", text: note }, ...nonText] };
		}
		return msg;
	});

	return { messages: out, prunedCount, savedChars };
}
