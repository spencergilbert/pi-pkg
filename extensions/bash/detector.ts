/**
 * Conservative post-call file-tool detector for bash commands.
 *
 * The detector ports maki's allowlist/glue model: only plain file-ish commands
 * are recognized, and only with the flags the dedicated tools can replace
 * without changing intent. Parsing uses the Bash WASM grammar already shipped
 * with tree-sitter-wasms. Anything complex or unrecognized returns no note.
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { Language, Parser, type Node, type Tree } from "web-tree-sitter";

export type FileTool = "read" | "grep";

export interface FileToolUse {
	tool: FileTool;
	command: string;
}

interface FileToolSpec {
	tool: FileTool;
	flags: ReadonlySet<string>;
	require?: RegExp;
	digits?: boolean;
}

const FILE_TOOLS: Record<string, FileToolSpec> = {
	cat: { tool: "read", flags: new Set(["-n"]) },
	head: { tool: "read", flags: new Set(["-n"]), digits: true },
	tail: { tool: "read", flags: new Set(["-n"]), digits: true },
	sed: {
		tool: "read",
		flags: new Set(["-n"]),
		require: /\s-n\s+['"]?\d+,?\d*p['"]?\s/,
	},
	grep: {
		tool: "grep",
		flags: new Set(["-n", "-i", "-r", "-R", "-E", "-H", "-e", "-A", "-B", "-C", "-c", "-l", "--include"]),
	},
	rg: {
		tool: "grep",
		flags: new Set(["-n", "-i", "-e", "-A", "-B", "-C", "-c", "-l", "-g", "--glob", "-t", "--type"]),
	},
};

const GLUE_COMMANDS = new Set(["echo", "cd"]);
const GLUE_TYPES = new Set(["comment", "variable_assignment", "file_redirect"]);
const WALK_TYPES = new Set(["program", "list", "pipeline", "redirected_statement"]);
const STDIN_REDIRECT_TYPES = new Set(["heredoc_redirect", "herestring_redirect"]);
const UNSAFE_TYPES = new Set([
	"command_substitution",
	"process_substitution",
	"subshell",
	"arithmetic_expansion",
	"heredoc_redirect",
	"heredoc_body",
	"herestring_redirect",
	"if_statement",
	"for_statement",
	"c_style_for_statement",
	"while_statement",
	"do_group",
	"case_statement",
	"function_definition",
	"select_statement",
	"coproc_statement",
]);
const SUBSTITUTION_MARKERS = ["$(", "`", "<(", ">("];
const MISREAD_LINE_BREAKS = ["$\\\n", "\\\r\n"];
const HEAD_SINK_PATTERNS = [/^head$/, /^head\s+-n\s*\d+$/, /^head\s+-\d+$/];
const SHORT_FLAGS_PATTERN = /^-([A-Za-z0-9]+)$/;
const REDIRECT_PATTERN = /^(?:&>>|&>|>>?&|>>?\||>>?|<>|<<<|<<-?|<<|<)/;

let parserInit: Promise<void> | undefined;
let bashLanguage: Promise<Language> | undefined;

function packageDir(name: string): string {
	return dirname(createRequire(import.meta.url).resolve(name));
}

async function loadBashLanguage(): Promise<Language> {
	if (!parserInit) {
		const parserDir = packageDir("web-tree-sitter");
		parserInit = Parser.init({ locateFile: (file: string) => join(parserDir, file) }).catch((error) => {
			parserInit = undefined;
			throw error;
		});
	}
	await parserInit;
	if (!bashLanguage) {
		const wasm = join(packageDir("tree-sitter-wasms/package.json"), "out", "tree-sitter-bash.wasm");
		bashLanguage = Language.load(wasm).catch((error) => {
			bashLanguage = undefined;
			throw error;
		});
	}
	return bashLanguage;
}

async function parseBash(command: string): Promise<Tree> {
	const language = await loadBashLanguage();
	const parser = new Parser();
	try {
		parser.setLanguage(language);
		const tree = parser.parse(command);
		if (!tree) throw new Error("tree-sitter returned no tree");
		return tree;
	} finally {
		parser.delete();
	}
}

function named(node: Node): Node[] {
	return node.namedChildren.filter((child): child is Node => child !== null);
}

function nodeText(node: Node): string {
	return node.text.trim();
}

function hasUnsafeNode(node: Node): boolean {
	if (UNSAFE_TYPES.has(node.type)) return true;
	for (const child of named(node)) {
		if (hasUnsafeNode(child)) return true;
	}
	return false;
}

function flagAllowed(flags: ReadonlySet<string>, flag: string, allowDigits: boolean): boolean {
	if (flags.has(flag)) return true;
	const short = SHORT_FLAGS_PATTERN.exec(flag);
	if (!short) return false;
	for (const char of short[1] ?? "") {
		if (/\d/.test(char)) {
			if (!allowDigits) return false;
			continue;
		}
		if (!flags.has(`-${char}`)) return false;
	}
	return true;
}

function commandArguments(command: Node): string[] {
	const args: string[] = [];
	for (const child of named(command)) {
		if (child.type === "command_name") continue;
		// Shell strips quotes before the command sees an option word; remove
		// them so `cat "-A" file` is recognized as the unknown flag it is.
		args.push(child.text.trim().replace(/['"]/g, ""));
	}
	return args;
}

function fileToolFor(name: string, text: string, args: readonly string[]): FileTool | null {
	const spec = FILE_TOOLS[name];
	if (!spec) return null;
	if (spec.require && !spec.require.test(text)) return null;
	for (const token of args) {
		if (!token.startsWith("-") || token === "-") continue;
		const flag = token.startsWith("--") ? token.split("=")[0] ?? token : token;
		if (!flagAllowed(spec.flags, flag, spec.digits === true)) return null;
	}
	return spec.tool;
}

function commandName(command: Node): string | null {
	const nameNode = command.childForFieldName("name") ?? named(command).find((child) => child.type === "command_name");
	const text = nameNode?.text.trim();
	return text || null;
}

function fileToolUse(command: Node): FileToolUse | null {
	const name = commandName(command);
	if (!name) return null;
	const tool = fileToolFor(name, nodeText(command), commandArguments(command));
	return tool ? { tool, command: name } : null;
}

function headLimitedCommand(pipeline: Node): Node | null {
	const commands = named(pipeline);
	if (commands.length !== 2 || commands[0]?.type !== "command" || commands[1]?.type !== "command") return null;
	const sink = nodeText(commands[1]);
	if (!HEAD_SINK_PATTERNS.some((pattern) => pattern.test(sink))) return null;
	return commands[0] ?? null;
}

function redirectTarget(text: string): { operator: string; target: string } | null {
	let rest = text.trim();
	const fd = /^\d+/.exec(rest);
	if (fd) rest = rest.slice(fd[0].length).trimStart();
	const match = REDIRECT_PATTERN.exec(rest);
	if (!match) return null;
	const operator = match[0];
	const target = rest.slice(operator.length).trim().replace(/^['"]|['"]$/g, "");
	return { operator, target };
}

function fileRedirectWritesFile(node: Node): boolean {
	const parsed = redirectTarget(nodeText(node));
	if (!parsed) return true;
	const { operator, target } = parsed;
	if (!operator.includes(">")) return false;
	if (target === "/dev/null") return false;
	if (operator === ">&" || operator === ">>&") {
		return !(/^\d+$/.test(target) || target === "-");
	}
	return true;
}

function redirectRulesOutFileTool(node: Node): boolean {
	for (const child of named(node)) {
		const kind = child.type;
		if (STDIN_REDIRECT_TYPES.has(kind)) return true;
		if (kind === "file_redirect" && fileRedirectWritesFile(child)) return true;
	}
	return false;
}

function collectFileToolUses(node: Node, uses: FileToolUse[]): boolean {
	if (redirectRulesOutFileTool(node)) return false;
	const kind = node.type;
	if (GLUE_TYPES.has(kind)) return true;
	if (kind === "command") {
		const use = fileToolUse(node);
		if (use) uses.push(use);
		return use !== null || GLUE_COMMANDS.has(commandName(node) ?? "");
	}
	if (kind === "pipeline") {
		const limited = headLimitedCommand(node);
		const use = limited ? fileToolUse(limited) : null;
		if (!use) return false;
		uses.push(use);
		return true;
	}
	if (!WALK_TYPES.has(kind)) return false;
	for (const child of named(node)) {
		if (!collectFileToolUses(child, uses)) return false;
	}
	return true;
}

export async function detectBashFileToolUses(command: string): Promise<FileToolUse[]> {
	if (!command.trim()) return [];
	if (MISREAD_LINE_BREAKS.some((marker) => command.includes(marker))) return [];
	if (SUBSTITUTION_MARKERS.some((marker) => command.includes(marker))) return [];
	const tree = await parseBash(command);
	try {
		const root = tree.rootNode;
		if (root.hasError || hasUnsafeNode(root)) return [];
		const uses: FileToolUse[] = [];
		if (!collectFileToolUses(root, uses)) return [];
		const seen = new Set<string>();
		return uses.filter((use) => {
			const key = `${use.tool}:${use.command}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	} finally {
		tree.delete();
	}
}

export function formatFileToolNote(uses: readonly FileToolUse[], activeTools: readonly string[]): string | undefined {
	const active = new Set(activeTools);
	const items: string[] = [];
	const seen = new Set<string>();
	for (const use of uses) {
		if (!active.has(use.tool)) continue;
		const item = `the ${use.tool} tool instead of ${use.command}`;
		if (seen.has(item)) continue;
		seen.add(item);
		items.push(item);
	}
	if (items.length === 0) return undefined;
	return `[Use dedicated tools for files, not bash: ${items.join(", ")}. The command still ran.]`;
}

export async function bashFileToolNote(command: string, activeTools: readonly string[]): Promise<string | undefined> {
	return formatFileToolNote(await detectBashFileToolUses(command), activeTools);
}
