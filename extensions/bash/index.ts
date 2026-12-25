/**
 * Bash guidance extension
 *
 * Overrides the built-in `bash` tool only to replace its misleading prompt
 * snippet with generic command guidance. Execution, parameters, output schema,
 * truncation, rendering, and codemode behavior stay with `createBashTool()`.
 *
 * A `tool_result` handler appends a concise note when a plain file-ish command
 * could have used an active `read` or `grep` tool. The command still runs and
 * its output, details, structuredContent, and isError stay intact.
 *
 * Behavior, limits, and credits are documented in README.md.
 */

import {
	createBashTool,
	isBashToolResult,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type BashToolDetails,
	type BashToolInput,
	type ExtensionAPI,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import { bashFileToolNote } from "./detector.ts";

const BASH_PROMPT_SNIPPET = "Run git, build, test, process, and file-management commands";
const BASH_GUIDELINE =
	"Use bash for git, build, test, process, and file-management work; prefer the dedicated file tools when active.";
const PI_ENV_GUIDELINE = "You can inspect PI_* environment variables for current model and session details.";

export default function bashExtension(pi: ExtensionAPI) {
	const bash = createBashTool(process.cwd());
	pi.registerTool({
		...bash,
		promptSnippet: BASH_PROMPT_SNIPPET,
		promptGuidelines: [PI_ENV_GUIDELINE, BASH_GUIDELINE],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const settings = pi.getSettings();
			const current = createBashTool(ctx.cwd, {
				shellPath: settings.shellPath,
				commandPrefix: settings.shellCommandPrefix,
			});
			const run = current.execute as unknown as (
				toolCallId: string,
				params: BashToolInput,
				signal: AbortSignal | undefined,
				onUpdate: AgentToolUpdateCallback<BashToolDetails | undefined> | undefined,
				ctx: ExtensionToolContext,
			) => Promise<AgentToolResult<BashToolDetails | undefined>>;
			return run(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	pi.on("tool_result", async (event) => {
		if (!isBashToolResult(event) || event.parentToolCallId) return;
		const command = typeof event.input.command === "string" ? event.input.command : "";
		if (!command.trim()) return;
		let note: string | undefined;
		try {
			note = await bashFileToolNote(command, pi.getActiveTools());
		} catch {
			return;
		}
		if (!note) return;

		const content = event.content.map((part) => ({ ...part }));
		const textIndex = content.findIndex((part) => part.type === "text");
		if (textIndex < 0) return;
		const textPart = content[textIndex];
		if (!textPart || textPart.type !== "text") return;
		content[textIndex] = { ...textPart, text: `${note}\n${textPart.text}` };

		return {
			content,
			details: event.details,
			structuredContent: event.structuredContent,
			isError: event.isError,
		};
	});
}
