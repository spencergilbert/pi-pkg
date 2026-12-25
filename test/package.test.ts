import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("the top changelog entry matches package.json and package-lock.json", () => {
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as { version?: unknown };
	const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf-8")) as {
		version?: unknown;
		packages?: Record<string, { version?: unknown }>;
	};
	const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf-8");
	const top = changelog.match(/^##\s+(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\s*$/m);
	assert.equal(typeof pkg.version, "string");
	assert.equal(top?.[1], pkg.version, "top CHANGELOG heading must match package.json version");
	assert.equal(lock.version, pkg.version, "package-lock.json version must match package.json");
	assert.equal(lock.packages?.[""]?.version, pkg.version, "package-lock.json root version must match package.json");
});
