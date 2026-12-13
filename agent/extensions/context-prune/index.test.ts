import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import contextPrune from "./index.ts";
import { type ContextMessage } from "./prune.ts";

function bigOutput(label: string): string {
	return `${label}\n` + "x".repeat(2000);
}

function makeTurn(index: number, timestamp: number, toolName: string = "read"): ContextMessage[] {
	return [
		{ role: "user", content: `turn ${index}`, timestamp: timestamp - 500 } as unknown as ContextMessage,
		{
			role: "assistant",
			timestamp,
			content: [{ type: "toolCall", id: `call-${index}`, name: toolName, arguments: { path: `src/file-${index}.ts` } }],
		} as unknown as ContextMessage,
		{
			role: "toolResult",
			toolName,
			toolCallId: `call-${index}`,
			content: [{ type: "text", text: bigOutput(`file-${index}`) }],
			isError: false,
			timestamp: timestamp + 50,
		} as unknown as ContextMessage,
		{ role: "assistant", timestamp: timestamp + 100, content: [{ type: "text", text: `done ${index}` }] } as unknown as ContextMessage,
	];
}

function makeConversation(turns: number, baseTs: number = 1_000_000): ContextMessage[] {
	const messages: ContextMessage[] = [];
	for (let i = 1; i <= turns; i += 1) {
		messages.push(...makeTurn(i, baseTs + i * 1_000));
	}
	return messages;
}

function harness(options: {
	initialBranch?: any[];
	idleThresholdMs?: number;
	warmedIdleThresholdMs?: number;
	keepRecentToolResults?: number;
	hasPromptCache?: boolean;
	initialNow?: number;
} = {}) {
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
	let clock = options.initialNow ?? 1_010_000;
	const notices: string[] = [];
	let branch: any[] = options.initialBranch ? [...options.initialBranch] : [];

	const pi = {
		on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data, timestamp: clock });
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		hasUI: true,
		model: options.hasPromptCache ? { promptCache: { short: 300 } } : {},
		ui: {
			notify: (message: string) => { notices.push(message); },
		},
		sessionManager: {
			getBranch: () => branch,
		},
	} as unknown as ExtensionContext;

	contextPrune(pi, {
		idleThresholdMs: options.idleThresholdMs ?? 60_000,
		warmedIdleThresholdMs: options.warmedIdleThresholdMs ?? 300_000,
		keepRecentToolResults: options.keepRecentToolResults ?? 2,
		now: () => clock,
	});

	const emit = async (event: string, payload: any = {}) => {
		let last: any;
		for (const handler of handlers.get(event) ?? []) last = await handler(payload, ctx);
		return last;
	};

	return {
		emit,
		notices,
		getBranch: () => branch,
		setBranch: (next: any[]) => { branch = [...next]; },
		setNow: (ms: number) => { clock = ms; },
	};
}

describe("context-prune (Set<toolCallId> microcompact)", () => {
	it("does nothing when time since last assistant message is below threshold", async () => {
		const messages = makeConversation(5, 1_000_000); // last assistant at ~1_005_100
		const app = harness({ idleThresholdMs: 60_000, keepRecentToolResults: 2, initialNow: 1_020_000 });
		await app.emit("session_start");

		const res = await app.emit("context", { messages });
		assert.equal(res, undefined);
		assert.equal(app.notices.length, 0);
	});

	it("prunes old tool results on idle expiry, keeps prefix identical on active turns, and counts only incremental prunes on the next idle gap", async () => {
		const messages = makeConversation(5, 1_000_000); // last assistant at 1_005_100
		const app = harness({ idleThresholdMs: 60_000, keepRecentToolResults: 2, initialNow: 1_100_000 });
		await app.emit("session_start");

		// First idle gap -> prunes call-1, call-2, call-3; keeps call-4, call-5.
		const first = await app.emit("context", { messages });
		assert.ok(first?.messages);
		assert.equal(app.notices.length, 1);
		assert.match(app.notices[0], /^Pruned 3 old tool outputs \(~[\d.]+k? tokens, [\d.]+ KB\)$/);

		const toolResults1 = first.messages.filter((m: ContextMessage) => m.role === "toolResult");
		assert.match((toolResults1[0].content[0] as any).text, /^\[pruned old read output \(src\/file-1\.ts\):/);
		assert.match((toolResults1[2].content[0] as any).text, /^\[pruned old read output \(src\/file-3\.ts\):/);
		assert.match((toolResults1[3].content[0] as any).text, /^file-4\n/);
		assert.match((toolResults1[4].content[0] as any).text, /^file-5\n/);

		// Active follow-up turn 5 seconds later -> previously pruned call-1..3 stay pruned, no new notice.
		const withTurn6 = [...messages, ...makeTurn(6, 1_105_000)];
		app.setNow(1_110_000);
		const second = await app.emit("context", { messages: withTurn6 });
		assert.ok(second?.messages);
		assert.deepEqual(second.messages.slice(0, messages.length), first.messages);
		assert.equal(app.notices.length, 1);

		// Second idle gap 2 minutes later -> ONLY call-4 is newly eligible (call-5 & call-6 are the 2 kept recent).
		// Notice must report 1 output (incremental), NOT 4 (cumulative)!
		app.setNow(1_250_000);
		const third = await app.emit("context", { messages: withTurn6 });
		assert.ok(third?.messages);
		assert.equal(app.notices.length, 2);
		assert.match(app.notices[1], /^Pruned 1 old tool output \(~[\d.]+k? tokens, [\d.]+ KB\)$/);

		// Third idle gap with NO new tool calls -> 0 new eligible -> no entry appended, no notice.
		const branchLenBefore = app.getBranch().length;
		const withChatOnly = [
			...withTurn6,
			{ role: "user", content: "just chatting", timestamp: 1_260_000 } as unknown as ContextMessage,
			{ role: "assistant", timestamp: 1_261_000, content: [{ type: "text", text: "reply" }] } as unknown as ContextMessage,
		];
		app.setNow(1_400_000);
		await app.emit("context", { messages: withChatOnly });
		assert.equal(app.notices.length, 2);
		assert.equal(app.getBranch().length, branchLenBefore);
	});

	it("skips edit and write tool results", async () => {
		const messages = [
			...makeTurn(1, 1_001_000, "edit"),
			...makeTurn(2, 1_002_000, "read"),
			...makeTurn(3, 1_003_000, "read"),
		];
		const app = harness({ idleThresholdMs: 60_000, keepRecentToolResults: 1, initialNow: 1_100_000 });
		await app.emit("session_start");

		const res = await app.emit("context", { messages });
		assert.ok(res?.messages);
		// call-1 (edit) is skipped; call-2 (read) is pruned; call-3 (read) is kept recent.
		assert.equal(app.notices.length, 1);
		assert.match(app.notices[0], /^Pruned 1 old tool output /);
		const toolResults = res.messages.filter((m: ContextMessage) => m.role === "toolResult");
		assert.match((toolResults[0].content[0] as any).text, /^file-1\n/);
		assert.match((toolResults[1].content[0] as any).text, /^\[pruned old read output/);
		assert.match((toolResults[2].content[0] as any).text, /^file-3\n/);
	});

	it("restores pruned IDs across /reload and scopes correctly across /tree and session_compact", async () => {
		const messages = makeConversation(4, 1_000_000);
		const app = harness({ idleThresholdMs: 60_000, keepRecentToolResults: 2, initialNow: 1_100_000 });
		await app.emit("session_start");

		const first = await app.emit("context", { messages });
		assert.ok(first?.messages);

		// Immediate /reload (< threshold) restores call-1 & call-2 from branch custom entry.
		const messagesAfterReply = [
			...messages,
			{ role: "assistant", timestamp: 1_100_500, content: [{ type: "text", text: "ok" }] } as unknown as ContextMessage,
		];
		app.setNow(1_102_000);
		await app.emit("session_start");
		const reloaded = await app.emit("context", { messages: messagesAfterReply });
		assert.deepEqual(reloaded?.messages.slice(0, messages.length), first.messages);

		// /tree back to an earlier branch without the custom entry clears prunedIds.
		app.setBranch([]);
		await app.emit("session_tree");
		assert.equal(await app.emit("context", { messages: messagesAfterReply }), undefined);
	});

	it("uses the longer warmed threshold for models with promptCache", async () => {
		const messages = makeConversation(4, 1_000_000);
		const app = harness({
			idleThresholdMs: 60_000,
			warmedIdleThresholdMs: 300_000,
			keepRecentToolResults: 2,
			hasPromptCache: true,
			initialNow: 1_150_000,
		});
		await app.emit("session_start");

		assert.equal(await app.emit("context", { messages }), undefined);
		app.setNow(1_400_000);
		assert.ok(await app.emit("context", { messages }));
		assert.equal(app.notices.length, 1);
	});

	it("slims compactionSummary file lists only on idle expiry (same trigger as tool pruning) and persists across /reload", async () => {
		const toolEntry = (name: "read" | "edit", path: string) => ({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: `c-${path}`, name, arguments: { path } }],
			},
		});
		const branch = [
			toolEntry("read", "/repo/ancient-read.ts"),
			{ type: "compaction", timestamp: 100 },
			toolEntry("read", "/repo/c1-read.ts"),
			{ type: "compaction", timestamp: 200 },
			toolEntry("edit", "/repo/c2-mod.ts"),
			{ type: "compaction", timestamp: 300 },
			toolEntry("read", "/tmp/scratch.txt"),
			toolEntry("read", "/repo/c3-read.ts"),
			{ type: "compaction", timestamp: 400 },
			toolEntry("edit", "/repo/latest-mod.ts"),
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "cm-1",
					toolName: "codemode",
					content: [{ type: "text", text: "ok" }],
					nestedCalls: {
						calls: [{ id: "cm-1/0", name: "edit", arguments: { path: "/repo/codemode-mod.ts" }, status: "ok" }],
						complete: true,
					},
					isError: false,
					timestamp: 500,
				},
			},
		];
		const app = harness({ initialBranch: branch, idleThresholdMs: 60_000, initialNow: 1_010_000 });
		await app.emit("session_start");

		const summaryMsg = {
			tokensBefore: 10000,
			timestamp: 999_000,
			role: "compactionSummary",
			summary: [
				"Summary body",
				"<read-files>",
				"/repo/ancient-read-1.ts",
				"/repo/ancient-read-2.ts",
				"/repo/ancient-read-3.ts",
				"/repo/c1-read.ts",
				"/repo/c3-read.ts",
				"/tmp/scratch.txt",
				"/repo/node_modules/pkg/index.js",
				"</read-files>",
				"<modified-files>",
				"/repo/ancient-mod.ts",
				"/repo/c2-mod.ts",
				"/repo/latest-mod.ts",
				"</modified-files>",
			].join("\n"),
		} as ContextMessage;
		const msgs = [
			summaryMsg,
			{ role: "user", content: "hi", timestamp: 1_000_000 },
			{ role: "assistant", timestamp: 1_001_000, content: [{ type: "text", text: "hello" }] },
			{ role: "user", content: "next", timestamp: 1_005_000 },
		] as unknown as ContextMessage[];

		// Active turn (< 60s) -> does NOT touch compactionSummary so hot cache stays intact.
		assert.equal(await app.emit("context", { messages: msgs }), undefined);
		assert.equal(app.notices.length, 0);

		// Idle-expired turn (>= 60s) -> slims compactionSummary, persists slimFiles, notifies once.
		app.setNow(1_100_000);
		const res = await app.emit("context", { messages: msgs });
		assert.ok(res?.messages);
		const text = res.messages[0].summary as string;
		assert.doesNotMatch(text, /ancient-read|scratch\.txt/);
		assert.match(text, /\/repo\/c3-read\.ts/);
		assert.match(text, /\/repo\/codemode-mod\.ts/);
		assert.equal(app.notices.length, 1);
		assert.match(app.notices[0], /^Slimmed compaction file list /);

		// Immediate /reload (< 60s) -> restores slimFiles from branch and keeps prefix identical without re-notifying.
		const afterIdleReply: ContextMessage[] = [
			...msgs,
			{ role: "assistant", timestamp: 1_100_500, content: [{ type: "text", text: "ok" }] } as unknown as ContextMessage,
		];
		app.setNow(1_102_000);
		await app.emit("session_start");
		const reloaded = await app.emit("context", { messages: afterIdleReply });
		assert.equal(reloaded?.messages[0].summary, text);
		assert.equal(app.notices.length, 1);
	});
});
