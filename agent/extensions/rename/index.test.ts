import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import renameExtension from "./index.ts";

function harness(options: {
	sessionFile?: string;
	initialName?: string;
	nameFor?: () => Promise<string | undefined>;
} = {}) {
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
	let sessionName = options.initialName;
	const setCalls: string[] = [];

	const pi = {
		on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand: () => undefined,
		getSessionName: () => sessionName,
		setSessionName: (name: string) => {
			sessionName = name;
			setCalls.push(name);
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		modelRegistry: {},
		sessionManager: {
			getSessionFile: () => options.sessionFile,
			buildContextEntries: () => [],
		},
		ui: { notify: () => undefined, setWorkingMessage: () => undefined },
	} as unknown as ExtensionContext;

	renameExtension(pi, { nameFor: options.nameFor as never });

	const emit = async (event: string, payload: any = {}) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};

	return {
		emit,
		setCalls,
		getSessionName: () => sessionName,
		setSessionName: (name: string) => { sessionName = name; },
	};
}

describe("automatic fallback session naming", () => {
	it("names an unnamed persisted session once on agent_settled", async () => {
		let calls = 0;
		const app = harness({
			sessionFile: "/tmp/session-1.jsonl",
			nameFor: async () => {
				calls += 1;
				return "修复自动命名";
			},
		});

		await app.emit("session_start");
		await app.emit("context", {
			messages: [{ role: "user", content: "给 session 加一个自动起名兜底" }],
		});
		await app.emit("agent_settled", { aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 10));

		assert.equal(calls, 1);
		assert.equal(app.getSessionName(), "修复自动命名");

		// Subsequent turns must not re-name the session.
		await app.emit("agent_settled", { aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(calls, 1);
	});

	it("never overwrites an existing session name", async () => {
		let calls = 0;
		const app = harness({
			sessionFile: "/tmp/session-2.jsonl",
			initialName: "手动名字",
			nameFor: async () => {
				calls += 1;
				return "自动名字";
			},
		});

		await app.emit("session_start");
		await app.emit("context", { messages: [{ role: "user", content: "hello" }] });
		await app.emit("agent_settled", { aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 10));

		assert.equal(calls, 0);
		assert.equal(app.getSessionName(), "手动名字");
	});

	it("skips ephemeral (--no-session) sessions", async () => {
		let calls = 0;
		const app = harness({
			sessionFile: undefined,
			nameFor: async () => {
				calls += 1;
				return "不应该出现";
			},
		});

		await app.emit("session_start");
		await app.emit("context", { messages: [{ role: "user", content: "hello" }] });
		await app.emit("agent_settled", { aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 10));

		assert.equal(calls, 0);
		assert.equal(app.getSessionName(), undefined);
	});

	it("does not overwrite a name set manually while auto-naming is in flight", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const app = harness({
			sessionFile: "/tmp/session-3.jsonl",
			nameFor: async () => {
				await gate;
				return "自动名字";
			},
		});

		await app.emit("session_start");
		await app.emit("context", { messages: [{ role: "user", content: "hello" }] });
		await app.emit("agent_settled", { aborted: false });
		app.setSessionName("用户手改的名字");
		release();
		await new Promise((resolve) => setTimeout(resolve, 10));

		assert.equal(app.getSessionName(), "用户手改的名字");
	});
});
