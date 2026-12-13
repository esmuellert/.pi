import type { ContextEvent, SessionEntry } from "@earendil-works/pi-coding-agent";

export type ContextMessage = ContextEvent["messages"][number];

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
	branch: readonly SessionEntry[],
	keepCompactions: number = 3,
): RecentCompactionFiles | null {
	let compactionsSeen = 0;
	const readSet = new Set<string>();
	const modifiedSet = new Set<string>();

	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry.type === "compaction") {
			if (++compactionsSeen > keepCompactions) break;
			continue;
		}
		if (entry.type !== "message") continue;
		const recordOp = (name: string, args: Record<string, unknown> | undefined) => {
			const filePath = args?.path;
			if (typeof filePath !== "string" || !filePath.trim() || isNoisePath(filePath)) return;
			if (name === "edit" || name === "write") modifiedSet.add(filePath);
			else if (name === "read") readSet.add(filePath);
		};
		if (entry.message.role === "toolResult" && entry.message.nestedCalls) {
			const calls = entry.message.nestedCalls.calls;
			for (let j = calls.length - 1; j >= 0; j -= 1) recordOp(calls[j].name, calls[j].arguments);
		} else if (entry.message.role === "assistant") {
			const content = entry.message.content;
			for (let j = content.length - 1; j >= 0; j -= 1) {
				const part = content[j];
				if (part.type === "toolCall") recordOp(part.name, part.arguments);
			}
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
	messages: readonly ContextMessage[],
	recent: RecentCompactionFiles | null,
): { messages: ContextMessage[]; savedChars: number } {
	const first = recent && messages[0];
	if (!first || first.role !== "compactionSummary") return { messages: [...messages], savedChars: 0 };
	const next = replaceFileTag(replaceFileTag(first.summary, "read-files", recent.readFiles), "modified-files", recent.modifiedFiles);
	if (next.length >= first.summary.length) return { messages: [...messages], savedChars: 0 };
	return {
		messages: [{ ...first, summary: next }, ...messages.slice(1)],
		savedChars: first.summary.length - next.length,
	};
}

function measureToolResult(msg: Extract<ContextMessage, { role: "toolResult" }>): { chars: number; lines: number } {
	let chars = 0;
	let lines = 0;
	for (const part of msg.content) {
		if (part.type === "text") {
			chars += part.text.length;
			lines += part.text.length === 0 ? 0 : part.text.split("\n").length;
		}
	}
	return { chars, lines };
}

function collectToolSummaries(messages: readonly ContextMessage[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		for (const part of msg.content) {
			if (part.type !== "toolCall") continue;
			const a = part.arguments;
			const raw = a.path ?? a.command ?? a.pattern ?? a.url ?? a.query;
			if (typeof raw !== "string") continue;
			const oneLine = raw.split(/\s+/).join(" ").trim();
			if (oneLine) map.set(part.id, oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine);
		}
	}
	return map;
}

function placeholder(toolName: string, target: string | undefined, lines: number, chars: number): string {
	const detail = target ? ` (${target})` : "";
	return `[pruned old ${toolName} output${detail}: ${lines} lines, ${(chars / 1024).toFixed(1)} KB — re-run tool if needed]`;
}

export function latestAssistantTimestamp(messages: readonly ContextMessage[]): number | undefined {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg.role === "assistant") return msg.timestamp;
	}
	return undefined;
}

export function selectNewPrunableToolIds(
	messages: readonly ContextMessage[],
	prunedIds: ReadonlySet<string>,
	keepRecentToolResults: number,
	minPruneChars: number,
): { newIds: string[]; savedChars: number } {
	const eligible = messages.filter(
		(m): m is Extract<ContextMessage, { role: "toolResult" }> => m.role === "toolResult" && !SKIP_TOOLS.has(m.toolName),
	);
	const cutoff = Math.max(0, eligible.length - Math.max(0, keepRecentToolResults));
	if (cutoff === 0) return { newIds: [], savedChars: 0 };

	const targets = collectToolSummaries(messages);
	const newIds: string[] = [];
	let savedChars = 0;
	for (let i = 0; i < cutoff; i += 1) {
		const msg = eligible[i];
		if (prunedIds.has(msg.toolCallId)) continue;
		const { chars, lines } = measureToolResult(msg);
		if (chars < minPruneChars) continue;
		newIds.push(msg.toolCallId);
		savedChars += Math.max(0, chars - placeholder(msg.toolName, targets.get(msg.toolCallId), lines, chars).length);
	}
	return { newIds, savedChars };
}

export function applyPrunedToolIds(
	messages: readonly ContextMessage[],
	prunedIds: ReadonlySet<string>,
): { messages: ContextMessage[]; appliedCount: number } {
	if (prunedIds.size === 0) return { messages: [...messages], appliedCount: 0 };
	const targets = collectToolSummaries(messages);
	let appliedCount = 0;
	const messagesOut = messages.map((msg): ContextMessage => {
		if (msg.role !== "toolResult" || !prunedIds.has(msg.toolCallId)) return msg;
		const { chars, lines } = measureToolResult(msg);
		const note = placeholder(msg.toolName, targets.get(msg.toolCallId), lines, chars);
		appliedCount += 1;
		return { ...msg, content: [{ type: "text", text: note }, ...msg.content.filter((p) => p.type !== "text")] };
	});
	return { messages: messagesOut, appliedCount };
}
