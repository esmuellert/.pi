import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function chatRoot(home: string = homedir()): string {
	return resolve(join(home, ".pi", "agent", "chat"));
}

export function chatSessionsDir(home: string = homedir()): string {
	return resolve(join(home, ".pi", "agent", "sessions", "chat"));
}

/** True when `dir` is `~/.pi/agent/chat` or any directory nested under it. */
export function isChatDirectory(dir: string, home: string = homedir()): boolean {
	const rel = relative(chatRoot(home), resolve(dir));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readFlagValue(argv: readonly string[], name: string): string | undefined {
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === name && i + 1 < argv.length) return argv[i + 1];
		if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
	}
	return undefined;
}

function hasAnyFlag(argv: readonly string[], names: readonly string[]): boolean {
	return argv.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
}

export interface ChatLaunchPlan {
	chatDir: string;
	sessionsDir: string;
	args: string[];
}

/**
 * Compute the in-place re-exec plan for `pi --chat` when launched outside
 * `~/.pi/agent/chat/`. Returns `null` when no redirect is needed.
 */
export function planChatLaunch(
	argv: readonly string[],
	cwd: string,
	home: string = homedir(),
	createId: () => string = randomUUID,
): ChatLaunchPlan | null {
	const cliArgs = argv.slice(1);
	if (!cliArgs.includes("--chat")) return null;
	if (hasAnyFlag(cliArgs, ["--help", "-h", "--version", "-v", "--no-session"])) return null;
	if (isChatDirectory(cwd, home)) return null;

	const sessionsDir = chatSessionsDir(home);
	const hasExplicitSession = hasAnyFlag(cliArgs, ["--session", "--resume", "-r", "--continue", "-c"]);
	const existingId = readFlagValue(cliArgs, "--session-id");
	const sessionId = existingId || createId();
	const chatDir = hasExplicitSession ? chatRoot(home) : join(chatRoot(home), sessionId);

	const nextArgs = [...cliArgs];
	if (!hasAnyFlag(cliArgs, ["--session-dir"])) {
		nextArgs.push("--session-dir", sessionsDir);
	}
	if (!hasExplicitSession && !existingId) {
		nextArgs.push("--session-id", sessionId);
	}

	return { chatDir, sessionsDir, args: nextArgs };
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("chat", {
		type: "boolean",
		description: "Start an isolated general chat under ~/.pi/agent/chat/<session-id>",
		default: false,
	});

	const plan = planChatLaunch(process.argv, process.cwd());
	if (!plan) return;

	mkdirSync(plan.chatDir, { recursive: true });
	mkdirSync(plan.sessionsDir, { recursive: true });

	const execve = (process as NodeJS.Process & {
		execve?: (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => never;
	}).execve;

	if (process.platform !== "win32" && typeof execve === "function") {
		process.chdir(plan.chatDir);
		try {
			execve(process.execPath, [process.execPath, ...plan.args], process.env);
		} catch {
			// Fall through to inherited child handoff if execve is unsupported.
		}
	}

	// Windows (and platforms without execve): keep the parent alive with
	// inherited stdio so ConPTY console ownership and keyboard input stay intact.
	const result = spawnSync(process.execPath, plan.args, {
		cwd: plan.chatDir,
		stdio: "inherit",
		env: process.env,
	});
	process.exit(result.status ?? (result.error ? 1 : 0));
}
