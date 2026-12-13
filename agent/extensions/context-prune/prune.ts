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
const SKIP_TOOLS = new Set(["edit", "write"]);

function isNoisePath(filePath: string): boolean {
	const normalized = filePath.replaceAll("\\", "/");
	if (normalized.startsWith("/private/tmp/") || normalized.startsWith("/var/folders/")) return true;
	return normalized.split("/").some((seg) => NOISE_SEGMENTS.has(seg.toLowerCase()));
}

/** Collect LRU read/modified file paths across the latest `keepCompactions` compactions. */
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
			if (++compactionsSeen > keepCompactions) break;
			continue;
		}
		const content = entry?.type === "message" && entry.message?.role === "assistant" ? entry.message.content : null;
		if (!Array.isArray(content)) continue;
		for (let j = content.length - 1; j >= 0; j -= 1) {
			const part = content[j];
			const filePath = part?.type === "toolCall" ? part.arguments?.path : undefined;
			if (typeof filePath !== "string" || !filePath.trim() || isNoisePath(filePath)) continue;
			if (part.name === "edit" || part.name === "write") modifiedSet.add(filePath);
			else if (part.name === "read") readSet.add(filePath);
		}
	}

	if (compactionsSeen === 0) return null;
	return { readFiles: [...readSet].filter((p) => !modifiedSet.has(p)), modifiedFiles: [...modifiedSet] };
}

function replaceFileTag(text: string, tag: "read-files" | "modified-files", files: readonly string[]): string {
	const openTag = `<${tag}>`;
	const closeTag = `</${tag}>`;
	const start = text.indexOf(openTag);
	if (start === -1) return text;
	const end = text.indexOf(closeTag, start + openTag.length);
	if (end === -1) return text;
	const body = files.length > 0 ? `${openTag}\n${files.join("\n")}\n${closeTag}` : "";
	return (text.slice(0, start) + body + text.slice(end + closeTag.length)).replaceAll("\n\n\n", "\n\n").trimEnd();
}

/** Rewrite `<read-files>` / `<modified-files>` on the leading `compactionSummary` message. */
export function slimCompactionSummary(
	messages: readonly ContextMessageLike[],
	recent: RecentCompactionFiles | null,
): { messages: ContextMessageLike[]; savedChars: number } {
	const first = recent && messages[0];
	if (!first || first.role !== "compactionSummary" || typeof first.summary !== "string") {
		return { messages: [...messages], savedChars: 0 };
	}
	const next = replaceFileTag(replaceFileTag(first.summary, "read-files", recent.readFiles), "modified-files", recent.modifiedFiles);
	if (next.length >= first.summary.length) return { messages: [...messages], savedChars: 0 };
	return {
		messages: [{ ...first, summary: next }, ...messages.slice(1)],
		savedChars: first.summary.length - next.length,
	};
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

function collectToolSummaries(messages: readonly ContextMessageLike[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const msg of messages) {
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
			const a = part.arguments;
			const raw = a && (a.path ?? a.command ?? a.pattern ?? a.url ?? a.query);
			if (typeof raw !== "string") continue;
			const oneLine = raw.split(/\s+/).join(" ").trim();
			if (oneLine) map.set(part.id, oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine);
		}
	}
	return map;
}

function placeholder(toolName: string | undefined, target: string | undefined, lines: number, chars: number): string {
	const detail = target ? ` (${target})` : "";
	return `[pruned old ${toolName || "tool"} output${detail}: ${lines} lines, ${(chars / 1024).toFixed(1)} KB — re-run tool if needed]`;
}

export function latestAssistantTimestamp(messages: readonly ContextMessageLike[]): number | undefined {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg?.role !== "assistant") continue;
		const ts = typeof msg.timestamp === "string" ? Date.parse(msg.timestamp) : msg.timestamp;
		if (typeof ts === "number" && Number.isFinite(ts)) return ts;
	}
	return undefined;
}

export function selectNewPrunableToolIds(
	messages: readonly ContextMessageLike[],
	prunedIds: ReadonlySet<string>,
	keepRecentToolResults: number,
	minPruneChars: number,
): { newIds: string[]; savedChars: number } {
	const eligible = messages.filter(
		(m) => m?.role === "toolResult" && typeof m.toolCallId === "string" && m.toolCallId && !(m.toolName && SKIP_TOOLS.has(m.toolName)),
	);
	const cutoff = Math.max(0, eligible.length - Math.max(0, keepRecentToolResults));
	if (cutoff === 0) return { newIds: [], savedChars: 0 };

	const targets = collectToolSummaries(messages);
	const newIds: string[] = [];
	let savedChars = 0;
	for (let i = 0; i < cutoff; i += 1) {
		const msg = eligible[i];
		const id = msg.toolCallId as string;
		if (prunedIds.has(id)) continue;
		const { chars, lines } = measureText(msg.content);
		if (chars < minPruneChars) continue;
		newIds.push(id);
		savedChars += Math.max(0, chars - placeholder(msg.toolName, targets.get(id), lines, chars).length);
	}
	return { newIds, savedChars };
}

export function applyPrunedToolIds(
	messages: readonly ContextMessageLike[],
	prunedIds: ReadonlySet<string>,
): { messages: ContextMessageLike[]; appliedCount: number } {
	if (prunedIds.size === 0) return { messages: [...messages], appliedCount: 0 };
	const targets = collectToolSummaries(messages);
	let appliedCount = 0;
	const messagesOut = messages.map((msg) => {
		if (msg?.role !== "toolResult" || typeof msg.toolCallId !== "string" || !prunedIds.has(msg.toolCallId)) return msg;
		const { chars, lines } = measureText(msg.content);
		const note = placeholder(msg.toolName, targets.get(msg.toolCallId), lines, chars);
		appliedCount += 1;
		if (typeof msg.content === "string") return { ...msg, content: note };
		if (Array.isArray(msg.content)) {
			return { ...msg, content: [{ type: "text", text: note }, ...msg.content.filter((p) => p?.type !== "text")] };
		}
		return msg;
	});
	return { messages: messagesOut, appliedCount };
}
