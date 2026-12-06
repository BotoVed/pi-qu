/**
 * pi-qu — Telegram mirror for the pi `question` tool.
 *
 * Overrides the `question` tool (registered by @janvitos/pi-plan-build) in every session
 * that loads this package: each question is sent to Telegram (inline buttons) AND shown
 * in the local session UI at the same time; the first answer wins.
 *
 * The bot is strictly a question/answer relay: messages outside an active question are
 * ignored, except /start and /bind which (re)bind the target chat.
 *
 * Config: $AGENT_DIR/tg-ask.json  { token, apiBase?, chatId?, answerTimeoutMin?, mirror? }
 * Env:    PI_TG_ASK_TOKEN, PI_TG_ASK_APIBASE, PI_TG_ASK_CHAT_ID (override the file),
 *         PI_TG_ASK_MIRROR=0|false|off|no — disable Telegram mirroring (local dialog only)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import {
	type QuAnswer,
	type QuConfig,
	type QuPrompt,
	formatAnswers,
	defaultApiBase,
	makeQid,
	mergeConfig,
} from "./lib.ts";
import {
	dropPending,
	setAgentDir,
	startPollerOnce,
	tgEditMessage,
	tgSendQuestion,
	tgLastError,
	waitTgAnswer,
	writePending,
	type SentQuestion,
} from "./tg.ts";

setAgentDir(getAgentDir());

const STATE_DIR = `${getAgentDir()}/tg-ask`;

/** Lightweight file diagnostics for battle-testing (tg-ask/tool.log). */
function diag(line: string): void {
	try {
		appendFileSync(`${STATE_DIR}/tool.log`, `${new Date().toISOString()} ${line}\n`);
	} catch {}
}

diag(`extension loaded (agentDir=${getAgentDir()})`);

const CONFIG_FILE = `${getAgentDir()}/tg-ask.json`;

/* ------------------------------- config ------------------------------- */

function readConfigFile(): Partial<QuConfig> | null {
	try {
		const raw = JSON.parse(readFileSync(CONFIG_FILE, "utf-8"));
		return raw && typeof raw === "object" ? raw : null;
	} catch {
		return null;
	}
}

function loadConfig(): QuConfig | null {
	return mergeConfig(readConfigFile(), process.env);
}

function writeConfigFile(patch: Partial<QuConfig>): void {
	try {
		mkdirSync(getAgentDir(), { recursive: true });
	} catch {}
	let current: Partial<QuConfig> = {};
	try {
		current = JSON.parse(readFileSync(CONFIG_FILE, "utf-8")) ?? {};
	} catch {}
	writeFileSync(CONFIG_FILE, JSON.stringify({ ...current, ...patch }, null, "\t") + "\n");
}

/* --------------------------- local question UI ------------------------ */

const CANCELLED_TEXT = "You chose not to answer the question(s). Awaiting your instructions.";
const TIMEOUT_TEXT = "Telegram question expired without an answer. Awaiting your instructions.";

class QuestionCancelledError extends Error {
	constructor(message = CANCELLED_TEXT) {
		super(message);
		this.name = "QuestionCancelledError";
	}
}

/** Local dialog path — mirrors the upstream tool's UX (MIT, @janvitos/pi-plan-build). */
async function askOneLocal(ctx: any, prompt: QuPrompt, signal: AbortSignal | undefined): Promise<QuAnswer> {
	const allowCustom = prompt.custom !== false;
	const labels = prompt.options.map((o) => (o.description ? `${o.label} — ${o.description}` : o.label));
	const selected: string[] = [];
	let usedCustom = false;

	if (!prompt.multiple) {
		const choices = [...labels, ...(allowCustom ? ["Type your own answer"] : [])];
		const choice = await ctx.ui.select(`${prompt.header}: ${prompt.question}`, choices, { signal });
		if (!choice) throw new QuestionCancelledError();
		if (allowCustom && choice === "Type your own answer") {
			const custom = await ctx.ui.input(prompt.header, prompt.question, { signal });
			if (!custom?.trim()) throw new QuestionCancelledError();
			selected.push(custom.trim());
			usedCustom = true;
		} else {
			selected.push(prompt.options[labels.indexOf(choice)]?.label ?? choice);
		}
	} else {
		const remaining = prompt.options.map((o) => o.label);
		while (true) {
			const choices = [
				...remaining.map((l) => `Add: ${l}`),
				...(allowCustom ? ["Add a custom answer"] : []),
				...(selected.length ? [`Done (${selected.join(", ")})`] : []),
			];
			const choice = await ctx.ui.select(`${prompt.header}: ${prompt.question}`, choices, { signal });
			if (!choice) throw new QuestionCancelledError();
			if (choice.startsWith("Done (")) break;
			if (choice === "Add a custom answer") {
				const custom = await ctx.ui.input(prompt.header, prompt.question, { signal });
				if (custom?.trim()) {
					selected.push(custom.trim());
					usedCustom = true;
				}
				continue;
			}
			const label = choice.slice("Add: ".length);
			selected.push(label);
			remaining.splice(remaining.indexOf(label), 1);
			if (!remaining.length && !allowCustom) break;
		}
	}

	return { question: prompt.question, header: prompt.header, answers: selected, custom: usedCustom };
}

/* --------------------------- previous message ------------------------- */

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: any) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("\n");
}

function lastAssistantMessage(ctx: any): string | undefined {
	try {
		const entries = ctx.sessionManager.getEntries() as any[];
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e?.type === "message" && e.message?.role === "assistant") {
				const text = extractText(e.message.content).trim();
				if (text) return text;
			}
		}
	} catch {}
	return undefined;
}

/* ------------------------------- tool --------------------------------- */

const OptionSchema = Type.Object({
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Explanation shown with the option" })),
});

const PromptSchema = Type.Object({
	question: Type.String({ description: "The question to ask" }),
	header: Type.String({ description: "Short header; prefer 12 characters or fewer" }),
	options: Type.Array(OptionSchema, { minItems: 2, maxItems: 4 }),
	multiple: Type.Optional(Type.Boolean({ description: "Allow more than one selection" })),
	custom: Type.Optional(Type.Boolean({ description: "Allow a custom answer; defaults to true" })),
});

const QuestionParameters = Type.Object({
	questions: Type.Array(PromptSchema, { minItems: 1, description: "Questions to ask the user" }),
});

export default function (pi: ExtensionAPI) {
	if (process.env.PI_QU_DISABLE === "1") return;

	pi.registerTool({
		name: "question",
		label: "Question (pi-qu)",
		description:
			'Use this tool when you need to ask the user questions during execution. The question is mirrored to Telegram (inline buttons) and shown locally at the same time; the first answer wins. When custom is enabled (default), do not add an Other option yourself. Put the recommended option first and suffix its label with "(Recommended)".',
		parameters: QuestionParameters,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			diag("execute: pi-qu tool fired");
			if (!ctx.hasUI) throw new Error("The question tool requires an interactive TUI or RPC client");
			if (!params.questions.length) throw new Error("At least one question is required");

			const cfg = loadConfig();
			diag(`execute: cfg=${cfg ? `token…${cfg.token.slice(-4)} api=${cfg.apiBase} chat=${cfg.chatId ?? "—"}` : "null"}`);
			const session = pi.getSessionName() || "pi";
			const answers: QuAnswer[] = [];

			try {
				for (const prompt of params.questions) {
					answers.push(await askCombined(ctx, cfg, prompt, session, signal));
				}
				return {
					content: [{ type: "text", text: `Answers: ${formatAnswers(answers)}` }],
					details: { answers },
				};
			} catch (error) {
				if (!(error instanceof QuestionCancelledError)) throw error;
				return {
					content: [{ type: "text", text: error.message }],
					details: { cancelled: true },
					terminate: true,
				};
			}
		},
	});

	/* ----------------------------- commands ----------------------------- */

	async function setupHandler(args: string, ctx: any): Promise<void> {
		// Quick toggle: /tg-ask-setup mirror off | on — no wizard.
		const quick = /^mirror\s+(on|off|true|false)\s*$/i.exec(args.trim());
		if (quick) {
			const on = /^(on|true)$/i.test(quick[1]);
			writeConfigFile({ mirror: on });
			ctx.ui.notify(
				`pi-qu: зеркалирование в Telegram ${on ? "включено" : "выключено — вопросы только в сессии"}`,
				"info",
			);
			return;
		}
		const current = loadConfig();
		const token = (
			await ctx.ui.input("pi-qu: токен бота (от BotFather)", current?.token ? "(Enter = оставить текущий)" : "123456:ABC-DEF…")
		)?.trim();
		if (token && token !== "(Enter = оставить текущий)" && !/^\d+:[\w-]+$/.test(token)) {
			ctx.ui.notify("Токен выглядит некорректно — конфиг не сохранён", "error");
			return;
		}
		// Server choice after the token: native Bot API by default, or a custom address.
		const nativeBase = defaultApiBase();
		const cur = current?.apiBase?.trim();
		const hasCustom = !!cur && cur !== nativeBase;
		const serverChoice = await ctx.ui.select("pi-qu: сервер Bot API", hasCustom
			? [
				`Штатный (${nativeBase})`,
				`Свой — оставить текущий (${cur})`,
				"Свой — ввести другой адрес",
			]
			: [
				`Штатный (${nativeBase})`,
				"Свой — ввести адрес",
			]);
		let apiBase = nativeBase;
		if (serverChoice.startsWith("Свой — оставить")) apiBase = cur as string;
		else if (serverChoice.includes("ввести")) {
			apiBase = (await ctx.ui.input("pi-qu: адрес Bot API", nativeBase))?.trim() || nativeBase;
		}
		const chatId = (await ctx.ui.input("pi-qu: chat id (пусто = привязать командой /start боту)", current?.chatId ?? ""))?.trim();

		const patch: Partial<QuConfig> = {};
		if (token && token !== "(Enter = оставить текущий)") patch.token = token;
		if (apiBase) patch.apiBase = apiBase;
		if (chatId !== undefined) patch.chatId = chatId || undefined;
		writeConfigFile(patch);

		const cfg = loadConfig();
		if (cfg) {
			startPollerOnce(cfg, writeConfigFile);
			const where = cfg.chatId ? `чат ${cfg.chatId}` : "чат НЕ привязан — открой чат с ботом и нажми /start";
			ctx.ui.notify(`pi-qu: конфиг сохранён (${cfg.apiBase}, ${where}${cfg.mirror ? "" : ", зеркало ВЫКЛ"})`, "info");
		} else {
			ctx.ui.notify("pi-qu: токен не задан — зеркалирование выключено", "error");
		}
	}

	pi.registerCommand("tg-ask-setup", {
		description: "pi-qu: настроить Telegram-зеркало вопросов (токен, apiBase, чат)",
		handler: setupHandler,
	});
	pi.registerCommand("pi-qu-setup", {
		description: "pi-qu: alias of tg-ask-setup",
		handler: setupHandler,
	});

	const bootCfg = loadConfig();
	if (bootCfg && bootCfg.mirror) startPollerOnce(bootCfg, writeConfigFile);

	/* ------------------------- combined asking -------------------------- */

	type Combined =
		| { kind: "local"; answer: QuAnswer }
		| { kind: "tg"; answer: Awaited<ReturnType<typeof waitTgAnswer>> }
		| { kind: "cancel" }
		| { kind: "timeout" };

	async function askCombined(
		ctx: any,
		cfg: QuConfig | null,
		prompt: QuPrompt,
		session: string,
		agentSignal: AbortSignal | undefined,
	): Promise<QuAnswer> {
		const localController = new AbortController();
		const onAgentAbort = () => localController.abort();
		agentSignal?.addEventListener?.("abort", onAgentAbort, { once: true });

		// 1) Mirror to Telegram (silently skipped when unconfigured / send fails).
		let qid: string | undefined;
		let sent: SentQuestion | null = null;
		if (cfg?.token && cfg.chatId && cfg.mirror) {
			qid = makeQid();
			try {
				sent = await tgSendQuestion(cfg, prompt, qid, session, lastAssistantMessage(ctx));
			} catch (e) {
				diag(`tgSend threw: ${e instanceof Error ? e.message : e}`);
			}
			if (!sent) {
				diag(`tgSend failed (local-only): lastError=${tgLastError}`);
				qid = undefined; // TG send failed → local-only
			} else {
				writePending({
					qid,
					chatId: cfg.chatId,
					messageId: sent.messageId,
					session,
					header: prompt.header,
					question: prompt.question,
					labels: prompt.options.map((o) => o.label),
					multiple: !!prompt.multiple,
					custom: prompt.custom !== false,
					ts: Date.now(),
					text: sent.text,
				});
			}
		}
		if (qid && cfg) startPollerOnce(cfg, writeConfigFile);

		const deadline = Date.now() + (cfg?.answerTimeoutMin ?? 30) * 60_000;
		try {
			ctx.ui.setStatus?.("pi-qu", "waiting for answer (local/telegram)…");
		} catch {}

		const localPromise: Promise<Combined> = askOneLocal(ctx, prompt, localController.signal)
			.then((answer): Combined => ({ kind: "local", answer }))
			.catch((e: unknown) => (e instanceof QuestionCancelledError ? { kind: "cancel" } : Promise.reject(e)));
		const tgPromise: Promise<Combined> = qid
			? waitTgAnswer(qid, deadline)
					.then((answer): Combined => ({ kind: "tg", answer }))
					.catch((e: unknown) =>
						e instanceof Error && e.message === "pi-qu-timeout" ? { kind: "timeout" } : Promise.reject(e),
					)
			: new Promise<Combined>(() => {});

		let winner: Combined;
		try {
			winner = await Promise.race([localPromise, tgPromise]);
		} finally {
			agentSignal?.removeEventListener?.("abort", onAgentAbort);
			try {
				ctx.ui.setStatus?.("pi-qu", "");
			} catch {}
		}

		// Stop the losing branch.
		if (winner.kind !== "local") localController.abort();
		if (qid) dropPending(qid);

		if (winner.kind === "local") {
			if (sent && cfg) void tgEditMessage(cfg, sent, `✅ Ответ (в сессии): ${winner.answer.answers.join(", ")}`, { clearKeyboard: true });
			return winner.answer;
		}
		if (winner.kind === "cancel") {
			if (sent && cfg) void tgEditMessage(cfg, sent, "🚫 Отменено в сессии", { clearKeyboard: true });
			throw new QuestionCancelledError();
		}
		if (winner.kind === "timeout") {
			if (sent && cfg) void tgEditMessage(cfg, sent, "⏰ Истекло без ответа", { clearKeyboard: true });
			throw new QuestionCancelledError(TIMEOUT_TEXT);
		}

		// Telegram answer.
		const a = winner.answer;
		if (a.type === "cancel") throw new QuestionCancelledError();
		return a.type === "choice"
			? { question: prompt.question, header: prompt.header, answers: a.labels, custom: false }
			: { question: prompt.question, header: prompt.header, answers: [a.text], custom: true };
	}
}
