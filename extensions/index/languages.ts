/**
 * Language detection for the index tool.
 *
 * Only grammars bundled in `tree-sitter-wasms` are mapped here. Keeping the
 * mapping in one place makes an unsupported language a clean, predictable
 * error instead of a parser-load failure.
 */

import { basename, extname } from "node:path";

export type LanguageId = "go" | "javascript" | "typescript" | "tsx" | "python" | "bash";
export type GrammarId = "go" | "tsx" | "typescript" | "python" | "bash";

export interface LanguageSpec {
	id: LanguageId;
	label: string;
	grammar: GrammarId;
}

const SPECS: Record<LanguageId, LanguageSpec> = {
	go: { id: "go", label: "Go", grammar: "go" },
	javascript: { id: "javascript", label: "JavaScript", grammar: "tsx" },
	typescript: { id: "typescript", label: "TypeScript", grammar: "typescript" },
	tsx: { id: "tsx", label: "TSX", grammar: "tsx" },
	python: { id: "python", label: "Python", grammar: "python" },
	bash: { id: "bash", label: "Bash", grammar: "bash" },
};

const EXTENSION_TO_LANGUAGE: Record<string, LanguageId> = {
	".go": "go",
	".js": "javascript",
	".jsx": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "tsx",
	".py": "python",
	".pyi": "python",
	".sh": "bash",
	".bash": "bash",
};

const BASENAME_TO_LANGUAGE: Record<string, LanguageId> = {
	".bashrc": "bash",
	".bash_profile": "bash",
	".bash_login": "bash",
	".bash_logout": "bash",
	".bash_aliases": "bash",
	".profile": "bash",
};

/** The grammar to load for a detected language. */
export function detectLanguage(path: string): LanguageSpec | null {
	const fileName = basename(path).toLowerCase();
	const byName = BASENAME_TO_LANGUAGE[fileName];
	if (byName) return SPECS[byName];
	const extension = extname(fileName);
	const id = EXTENSION_TO_LANGUAGE[extension];
	return id ? SPECS[id] : null;
}

export function languageSpec(id: LanguageId): LanguageSpec {
	return SPECS[id];
}

/** Human-readable reason for a fallback error. */
export function unsupportedLanguageMessage(path: string): string {
	const extension = extname(path);
	const suffix = extension ? ` (${extension})` : "";
	return `Unsupported language for index${suffix}. Use read instead. Supported languages: Go, JavaScript, TypeScript, TSX, Python, Bash.`;
}

export function grammarWasmName(grammar: GrammarId): string {
	return `tree-sitter-${grammar}.wasm`;
}
