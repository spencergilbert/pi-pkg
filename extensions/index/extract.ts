/**
 * Skeleton extraction for the index tool.
 *
 * The extractors are intentionally independent of WASM loading so they can be
 * tested against a parsed tree directly. Each one returns folded, single-line
 * signatures with inclusive source line ranges; rendering and truncation
 * happen in `format.ts`.
 */

import type { Node } from "web-tree-sitter";

import type { LanguageId } from "./languages.ts";

export type Section = "imports" | "types" | "classes" | "functions" | "constants";

export const SECTION_ORDER: readonly Section[] = ["imports", "types", "classes", "functions", "constants"];

export interface SkeletonItem {
	text: string;
	startLine: number;
	endLine: number;
	children?: SkeletonItem[];
}

export type Skeleton = Record<Section, SkeletonItem[]>;

export function emptySkeleton(): Skeleton {
	return { imports: [], types: [], classes: [], functions: [], constants: [] };
}

function named(node: Node): Node[] {
	return node.namedChildren.filter((child): child is Node => child !== null);
}

function compact(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Byte-accurate slice: tree-sitter indices are UTF-8 byte offsets. */
function bytesBetween(source: Buffer, start: number, end: number): string {
	return source.subarray(start, Math.max(start, end)).toString("utf8");
}

function lineRange(node: Node): { startLine: number; endLine: number } {
	const startLine = node.startPosition.row + 1;
	const endsAtLineStart =
		node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row;
	const endLine = endsAtLineStart ? node.endPosition.row : node.endPosition.row + 1;
	return { startLine, endLine };
}

function item(node: Node, text: string, children?: SkeletonItem[]): SkeletonItem {
	const result: SkeletonItem = { text: compact(text), ...lineRange(node) };
	if (children && children.length > 0) result.children = children;
	return result;
}

function prefixText(prefix: string, text: string): string {
	return prefix ? `${prefix} ${text}` : text;
}

function beforeField(source: Buffer, node: Node, field: string): string {
	const end = node.childForFieldName(field);
	const text = end ? bytesBetween(source, node.startIndex, end.startIndex) : node.text;
	return compact(text).replace(/:\s*$/, "");
}

function collectByType(node: Node, type: string, out: Node[] = []): Node[] {
	if (node.type === type) out.push(node);
	for (const child of named(node)) collectByType(child, type, out);
	return out;
}

function isComment(node: Node): boolean {
	return node.type === "comment";
}

function contentChildren(node: Node): Node[] {
	return named(node).filter((child) => !isComment(child));
}

// ── TypeScript / JavaScript / TSX ────────────────────────────────────────────

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);

interface TsDeclaration {
	node: Node;
	prefix: string;
}

function unwrapTs(node: Node, source: Buffer): TsDeclaration {
	if (node.type !== "export_statement") return { node, prefix: "" };
	const declaration = node.childForFieldName("declaration");
	if (declaration) {
		const prefix = compact(bytesBetween(source, node.startIndex, declaration.startIndex));
		return { node: declaration, prefix };
	}
	// `export default class {}` / `export default function` may have no name,
	// but the declaration field is still present in the bundled grammars.
	return { node, prefix: "" };
}

function tsSignatureBeforeBody(source: Buffer, node: Node): string {
	return beforeField(source, node, "body");
}

function extractClassMembers(body: Node, source: Buffer): SkeletonItem[] {
	const children: SkeletonItem[] = [];
	for (const child of contentChildren(body)) {
		if (child.type === "method_definition" || child.type === "method_signature" || child.type === "abstract_method_signature") {
			const signature = tsSignatureBeforeBody(source, child);
			children.push(item(child, signature || compact(child.text)));
		} else {
			children.push(item(child, compact(child.text)));
		}
	}
	return children;
}

function extractInterfaceMembers(body: Node, source: Buffer): SkeletonItem[] {
	void source;
	return contentChildren(body).map((child) => item(child, compact(child.text)));
}

function extractTsVariables(decl: Node, prefix: string, source: Buffer, skeleton: Skeleton): void {
	const declarators = contentChildren(decl).filter((child) => child.type === "variable_declarator");
	if (declarators.length === 0) {
		skeleton.constants.push(item(decl, prefixText(prefix, compact(decl.text))));
		return;
	}
	const keyword = compact(bytesBetween(source, decl.startIndex, declarators[0].startIndex));
	for (const declarator of declarators) {
		const value = declarator.childForFieldName("value");
		if (value && FUNCTION_VALUES.has(value.type)) {
			const body = value.childForFieldName("body");
			const cut = body ? body.startIndex : value.endIndex;
			const signature = compact(bytesBetween(source, decl.startIndex, cut)).replace(/=>\s*$/, "=>");
			skeleton.functions.push(item(decl, prefixText(prefix, signature)));
			continue;
		}
		const text = `${keyword ? `${keyword} ` : ""}${compact(declarator.text)}`;
		skeleton.constants.push(item(declarator, prefixText(prefix, text)));
	}
}

function extractTypeScript(root: Node, source: Buffer): Skeleton {
	const skeleton = emptySkeleton();
	for (const top of contentChildren(root)) {
		if (top.type === "import_statement") {
			skeleton.imports.push(item(top, compact(top.text)));
			continue;
		}
		const { node, prefix } = unwrapTs(top, source);
		switch (node.type) {
			case "function_declaration":
			case "generator_function_declaration": {
				skeleton.functions.push(item(node, prefixText(prefix, tsSignatureBeforeBody(source, node))));
				break;
			}
			case "class_declaration": {
				const body = node.childForFieldName("body");
				const header = tsSignatureBeforeBody(source, node);
				skeleton.classes.push(item(node, prefixText(prefix, header), body ? extractClassMembers(body, source) : undefined));
				break;
			}
			case "interface_declaration": {
				const body = node.childForFieldName("body");
				const header = tsSignatureBeforeBody(source, node);
				skeleton.types.push(item(node, prefixText(prefix, header), body ? extractInterfaceMembers(body, source) : undefined));
				break;
			}
			case "type_alias_declaration":
				skeleton.types.push(item(node, prefixText(prefix, compact(node.text))));
				break;
			case "enum_declaration": {
				const body = node.childForFieldName("body");
				const header = tsSignatureBeforeBody(source, node);
				const members = body
					? contentChildren(body).map((child) => item(child, compact(child.text)))
					: undefined;
				skeleton.types.push(item(node, prefixText(prefix, header), members));
				break;
			}
			case "lexical_declaration":
			case "variable_declaration":
				extractTsVariables(node, prefix, source, skeleton);
				break;
			default:
				break;
		}
	}
	return skeleton;
}

// ── Python ───────────────────────────────────────────────────────────────────

interface PythonDeclaration {
	definition: Node;
	decorators: string[];
	rangeNode: Node;
}

function unwrapPython(node: Node): PythonDeclaration | null {
	if (node.type === "decorated_definition") {
		const definition = node.childForFieldName("definition");
		if (!definition) return null;
		const decorators = contentChildren(node)
			.filter((child) => child.type === "decorator")
			.map((child) => compact(child.text));
		return { definition, decorators, rangeNode: node };
	}
	if (node.type === "function_definition" || node.type === "class_definition") {
		return { definition: node, decorators: [], rangeNode: node };
	}
	return null;
}

function pythonFunctionText(declaration: PythonDeclaration, source: Buffer): string {
	const body = declaration.definition.childForFieldName("body");
	let signature = compact(
		bytesBetween(source, declaration.definition.startIndex, body ? body.startIndex : declaration.definition.endIndex),
	);
	signature = signature.replace(/^(?:async\s+)?def\s+/, "").replace(/:\s*$/, "");
	return [...declaration.decorators, signature].join(" ");
}

function pythonAssignment(node: Node): Node | null {
	if (node.type !== "expression_statement") return null;
	const first = contentChildren(node)[0];
	if (!first) return null;
	return first.type.includes("assignment") ? first : null;
}

function pythonConstName(assignment: Node): string | null {
	const left = assignment.childForFieldName("left");
	const name = left?.text.trim();
	if (!name) return null;
	return /^[A-Z][A-Z0-9_]*$/.test(name) ? name : null;
}

function extractPythonClassMembers(body: Node, source: Buffer): SkeletonItem[] {
	const children: SkeletonItem[] = [];
	for (const child of contentChildren(body)) {
		if (child.type === "function_definition" || child.type === "decorated_definition") {
			const declaration = unwrapPython(child);
			if (declaration?.definition.type === "function_definition") {
				children.push(item(declaration.rangeNode, pythonFunctionText(declaration, source)));
			}
			continue;
		}
		const assignment = pythonAssignment(child);
		if (assignment) {
			children.push(item(child, compact(child.text)));
		}
	}
	return children;
}

function extractPython(root: Node, source: Buffer): Skeleton {
	const skeleton = emptySkeleton();
	for (const top of contentChildren(root)) {
		if (top.type === "import_statement" || top.type === "import_from_statement") {
			skeleton.imports.push(item(top, compact(top.text)));
			continue;
		}
		const declaration = unwrapPython(top);
		if (declaration) {
			if (declaration.definition.type === "function_definition") {
				skeleton.functions.push(item(declaration.rangeNode, pythonFunctionText(declaration, source)));
				continue;
			}
			const body = declaration.definition.childForFieldName("body");
			let header = compact(
				bytesBetween(
					source,
					declaration.definition.startIndex,
					body ? body.startIndex : declaration.definition.endIndex,
				),
			).replace(/:\s*$/, "");
			header = [...declaration.decorators, header].join(" ");
			skeleton.classes.push(
				item(
					declaration.rangeNode,
					header,
					body ? extractPythonClassMembers(body, source) : undefined,
				),
			);
			continue;
		}
		const assignment = pythonAssignment(top);
		if (assignment && pythonConstName(assignment)) {
			skeleton.constants.push(item(top, compact(top.text)));
		}
	}
	return skeleton;
}

// ── Go ───────────────────────────────────────────────────────────────────────

function goSignature(source: Buffer, node: Node): string {
	const body = node.childForFieldName("body");
	return compact(bytesBetween(source, node.startIndex, body ? body.startIndex : node.endIndex));
}

function extractGoTypeSpec(spec: Node, source: Buffer, skeleton: Skeleton): void {
	if (spec.type === "type_alias") {
		skeleton.types.push(item(spec, `type ${compact(spec.text)}`));
		return;
	}
	const name = spec.childForFieldName("name");
	if (!name) return;
	const typeNode = spec.childForFieldName("type");
	if (typeNode?.type === "struct_type") {
		const list = collectByType(typeNode, "field_declaration_list")[0];
		const fields = list
			? contentChildren(list).map((field) => item(field, compact(field.text)))
			: undefined;
		skeleton.types.push(item(spec, `type ${name.text} struct`, fields));
		return;
	}
	if (typeNode?.type === "interface_type") {
		const members = contentChildren(typeNode).map((child) => item(child, compact(child.text)));
		skeleton.types.push(item(spec, `type ${name.text} interface`, members));
		return;
	}
	skeleton.types.push(item(spec, `type ${compact(spec.text)}`));
}

function extractGo(root: Node, source: Buffer): Skeleton {
	const skeleton = emptySkeleton();
	for (const top of contentChildren(root)) {
		if (top.type === "import_declaration") {
			const specs = collectByType(top, "import_spec").map((spec) => compact(spec.text));
			const text = specs.length === 1 ? `import ${specs[0]}` : `import (${specs.join(", ")})`;
			skeleton.imports.push(item(top, text));
			continue;
		}
		if (top.type === "const_declaration" || top.type === "var_declaration") {
			const kind = top.type === "const_declaration" ? "const" : "var";
			const specs = collectByType(top, kind === "const" ? "const_spec" : "var_spec");
			if (specs.length === 0) {
				skeleton.constants.push(item(top, compact(top.text)));
				continue;
			}
			for (const spec of specs) {
				skeleton.constants.push(item(spec, `${kind} ${compact(spec.text)}`));
			}
			continue;
		}
		if (top.type === "type_declaration") {
			const specs = contentChildren(top).filter((child) => child.type === "type_spec" || child.type === "type_alias");
			for (const spec of specs.length > 0 ? specs : [top]) extractGoTypeSpec(spec, source, skeleton);
			continue;
		}
		if (top.type === "function_declaration" || top.type === "method_declaration") {
			skeleton.functions.push(item(top, goSignature(source, top)));
		}
	}
	return skeleton;
}

// ── Bash ─────────────────────────────────────────────────────────────────────

const BASH_CONST = /^[A-Z_][A-Z0-9_]*$/;

function extractBash(root: Node): Skeleton {
	const skeleton = emptySkeleton();
	for (const top of contentChildren(root)) {
		if (top.type === "function_definition") {
			const name = top.childForFieldName("name")?.text.trim();
			if (name) skeleton.functions.push(item(top, `${name}()`));
			continue;
		}
		if (top.type === "variable_assignment") {
			const name = top.childForFieldName("name")?.text.trim();
			if (name && BASH_CONST.test(name)) skeleton.constants.push(item(top, compact(top.text)));
			continue;
		}
		if (top.type === "declaration_command") {
			const keyword = compact(top.text).split(/\s+/)[0] ?? "";
			for (const assignment of collectByType(top, "variable_assignment")) {
				skeleton.constants.push(item(assignment, `${keyword} ${compact(assignment.text)}`));
			}
		}
	}
	return skeleton;
}

export function extractSkeleton(root: Node, source: Buffer, language: LanguageId): Skeleton {
	switch (language) {
		case "go":
			return extractGo(root, source);
		case "python":
			return extractPython(root, source);
		case "bash":
			return extractBash(root);
		case "javascript":
		case "typescript":
		case "tsx":
			return extractTypeScript(root, source);
	}
}
