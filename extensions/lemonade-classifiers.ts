/**
 * Lemonade classifiers extension
 *
 * Registers the System One decision models that a Lemonade server answers on
 * `/v1/systemone` as Pi classifier models, so codemode's `models.classify()`
 * can reach local GGUF decision models (Julia-1, Laya, Kev, lev, OpenJev).
 *
 * `models.json` cannot declare classifier models: its schema has no `type`
 * discriminant and `modelFromJson` always builds chat models (#12140, #10791,
 * both closed as not planned). Classifiers come from built-in providers or
 * from an extension via `pi.registerProvider()`, which is what this does.
 *
 * Classification is delegated to Pi's built-in `typesafe-system-one` transport
 * through `builtinModels()`. Importing the transport directly
 * (`@earendil-works/pi-ai/api/typesafe-system-one.lazy`) only works from a dev
 * checkout, not from an installed extension (#11452).
 *
 * Lemonade is optional. Models are discovered from `GET <baseUrl>/models`,
 * where Lemonade labels native decision models with `systemone`; the encoder
 * prompt routers it serves with `zero-shot` are skipped because
 * `/v1/systemone` rejects them. When the server is unreachable, slow, or serves
 * no decision model, the extension registers nothing and says nothing: no
 * startup error, no phantom models that fail later on classify. Restart Pi
 * after starting or loading models. If Lemonade goes away mid-session,
 * `models.classify()` returns a `stopReason: "error"` result, which codemode
 * scripts already have to check.
 *
 * Configuration:
 *   LEMONADE_BASE_URL   OpenAI-compatible base URL (default http://desktop:13305/v1)
 *   LEMONADE_API_KEY    optional; Lemonade ignores it unless configured with one
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ClassifierContext, ClassifierModel, ClassifierOptions, ClassifierResult } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

const PROVIDER_ID = "lemonade-classifiers";
const CLASSIFIER_API = "typesafe-system-one";
const DEFAULT_BASE_URL = "http://desktop:13305/v1";
const DISCOVERY_TIMEOUT_MS = 1000;
const DEFAULT_CONTEXT_WINDOW = 32768;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

interface DiscoveredModel {
	id: string;
	name: string;
	contextWindow: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/**
 * Lists Lemonade models that answer `/v1/systemone`, matching its `systemone` label.
 * Returns an empty list for any failure, including an unreachable or slow server,
 * so a missing Lemonade never fails extension loading.
 */
async function discoverModels(baseUrl: string): Promise<DiscoveredModel[]> {
	const models: DiscoveredModel[] = [];
	try {
		const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
		if (!response.ok) return models;
		const payload: unknown = await response.json();
		const entries = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
		for (const entry of entries) {
			if (!isRecord(entry) || typeof entry.id !== "string") continue;
			const labels = Array.isArray(entry.labels) ? entry.labels : [];
			if (!labels.includes("systemone")) continue;
			models.push({
				id: entry.id,
				name: entry.id,
				contextWindow:
					positiveInteger(entry.context_length) ??
					positiveInteger(entry.max_context_window) ??
					DEFAULT_CONTEXT_WINDOW,
			});
		}
	} catch {
		return [];
	}
	return models;
}

export default async function (pi: ExtensionAPI): Promise<void> {
	const baseUrl = (process.env.LEMONADE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/u, "");
	const apiKey = process.env.LEMONADE_API_KEY?.trim() || "no-key";
	const models = await discoverModels(baseUrl);
	// Nothing to offer: registering an empty provider would only make it look configured.
	if (models.length === 0) return;
	const systemOne = builtinModels().getProvider("typesafe");

	pi.registerProvider(PROVIDER_ID, {
		name: "Lemonade classifiers",
		baseUrl,
		apiKey,
		models: models.map((model) => ({
			type: "classifier" as const,
			id: model.id,
			name: model.name,
			api: CLASSIFIER_API,
			baseUrl,
			input: ["text"] as ("text" | "image")[],
			cost: ZERO_COST,
			contextWindow: model.contextWindow,
		})),
		classifiers: {
			[CLASSIFIER_API]: {
				classify: (
					model: ClassifierModel<string>,
					context: ClassifierContext,
					options?: ClassifierOptions,
				): Promise<ClassifierResult> => {
					if (!systemOne?.classify) {
						throw new Error("Pi exposes no typesafe-system-one classifier transport");
					}
					return systemOne.classify(model, context, options);
				},
			},
		},
	});
}
