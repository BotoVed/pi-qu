/**
 * pi-qu — pure helpers, no runtime deps on pi (unit-testable with node --experimental-strip-types).
 */

export interface QuConfig {
	token: string;
	apiBase: string; // default https://api.telegram.org
	chatId?: string; // bound chat (user id for private chats)
	answerTimeoutMin: number; // default 30
	mirror: boolean; // false = no Telegram mirroring, local dialog only (default true)
}

export interface QuOption {
	label: string;
	description?: string;
}

export interface QuPrompt {
	question: string;
	header: string;
	options: QuOption[];
	multiple?: boolean;
	custom?: boolean;
}

export interface QuAnswer {
	question: string;
	header: string;
	answers: string[];
	custom: boolean;
}

export interface PendingQuestion {
	qid: string;
	chatId: string;
	messageId: number;
	session: string;
	header: string;
	question: string;
	labels: string[];
	multiple: boolean;
	custom: boolean;
	ts: number;
	/** multiple-mode toggle state (indices), maintained by the poller */
	toggled?: number[];
	/** exact text the TG message was sent with — poller keeps it on edit */
	text?: string;
}

export type TgAnswer =
	| { type: "choice"; labels: string[]; via: "tg" }
	| { type: "custom"; text: string; via: "tg" }
	| { type: "cancel"; via: "tg" };

/* ------------------------------- config ------------------------------- */

export function defaultApiBase(): string {
	return "https://api.telegram.org";
}

export function mergeConfig(
	file: Partial<QuConfig> | null,
	env: Record<string, string | undefined>,
): QuConfig | null {
	const token = (env.PI_TG_ASK_TOKEN ?? file?.token ?? "").trim();
	if (!token) return null;
	const mirrorEnv = (env.PI_TG_ASK_MIRROR ?? "").trim().toLowerCase();
	return {
		token,
		apiBase: (env.PI_TG_ASK_APIBASE ?? file?.apiBase ?? "").trim() || defaultApiBase(),
		chatId: (env.PI_TG_ASK_CHAT_ID ?? file?.chatId ?? "").trim() || undefined,
		answerTimeoutMin: positiveNumber(file?.answerTimeoutMin) ?? 30,
		mirror: mirrorEnv ? !OFF_VALUES.has(mirrorEnv) : file?.mirror !== false,
	};
}

const OFF_VALUES = new Set(["0", "false", "off", "no"]);

function positiveNumber(v: unknown): number | undefined {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

/* ------------------------------- text --------------------------------- */

const CONTEXT_MAX = 700;
const OPTION_LABEL_MAX = 24;

/** Keep the tail (closest to the question) of long context text. */
export function truncateTail(text: string, max = CONTEXT_MAX): string {
	const t = text.replace(/\s+$/g, "").trim();
	if (t.length <= max) return t;
	return `…${t.slice(-max)}`;
}

export function shortLabel(label: string, max = OPTION_LABEL_MAX): string {
	return label.length > max ? `${label.slice(0, max - 1)}…` : label;
}

export interface BuildTextArgs {
	session: string;
	header: string;
	question: string;
	context?: string; // previous assistant message
	options: QuOption[];
	multiple?: boolean;
	custom?: boolean;
}

/**
 * Message body: [session] header, context, question, option list.
 * Plain text — no parse_mode, no escaping issues.
 */
export function buildQuestionText(a: BuildTextArgs): string {
	const lines: string[] = [];
	lines.push(`✳️ ${a.session}:`);
	if (a.context?.trim()) lines.push(`ℹ️ ${truncateTail(a.context)}`);
	lines.push("", `▶️ ${a.question}`);
	a.options.forEach((o, i) => {
		lines.push(`${a.multiple ? "□" : "•"} ${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`);
	});
	if (a.custom !== false) lines.push("", "✏️ Можно ответить текстом (custom).");
	else lines.push("", "…или кнопкой выше.");
	if (a.multiple) lines.push("Множественный выбор: жмите варианты, затем «Готово».");
	return lines.join("\n");
}

/* ------------------------------ keyboard ------------------------------ */

export interface TgInlineButton {
	text: string;
	callback_data: string;
}

export type TgInlineKeyboard = TgInlineButton[][];

export const CB = {
	tap: "c", // c|qid|idx  — single choice / multiple toggle
	done: "d", // d|qid      — multiple done
	cancel: "x", // x|qid    — cancel
} as const;

export function buildKeyboard(prompt: Pick<QuPrompt, "options" | "multiple" | "custom">, qid: string): TgInlineKeyboard {
	const rows: TgInlineKeyboard = [];
	// One button per row for small sets; two columns once there are five or more.
	const perRow = prompt.options.length >= 5 ? 2 : 1;
	if (prompt.multiple) {
		for (let i = 0; i < prompt.options.length; i += perRow) {
			rows.push(
				prompt.options.slice(i, i + perRow).map((o, j) => ({
					text: shortLabel(o.label),
					callback_data: `${CB.tap}|${qid}|${i + j}`,
				})),
			);
		}
		rows.push([{ text: "✔ Готово", callback_data: `${CB.done}|${qid}` }]);
	} else {
		for (let i = 0; i < prompt.options.length; i += perRow) {
			rows.push(
				prompt.options.slice(i, i + perRow).map((o, j) => ({
					text: `${i + j + 1}. ${shortLabel(o.label)}`,
					callback_data: `${CB.tap}|${qid}|${i + j}`,
				})),
			);
		}
	}
	const cancelRow: TgInlineButton[] = [{ text: "✖ Отмена", callback_data: `${CB.cancel}|${qid}` }];
	if (rows.length && rows[rows.length - 1].length < perRow) rows.push([...rows.pop()!, ...cancelRow]);
	else rows.push(cancelRow);
	return rows;
}

/* ------------------------------ answers ------------------------------- */

/** Same format as the upstream question tool: "question"="a, b", … joined by ", ". */
export function formatAnswers(answers: QuAnswer[]): string {
	return answers
		.map((a) => `"${a.question}"="${a.answers.length ? a.answers.join(", ") : "Unanswered"}"`)
		.join(", ");
}

export function answerFromChoice(p: PendingQuestion, idx: number): QuAnswer {
	return {
		question: p.question,
		header: p.header,
		answers: [p.labels[idx] ?? String(idx + 1)],
		custom: false,
	};
}

export function answerFromCustom(p: PendingQuestion, text: string): QuAnswer {
	return { question: p.question, header: p.header, answers: [text], custom: true };
}

/* ------------------------------- misc --------------------------------- */

export function makeQid(): string {
	return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}

export const LOCK_STALE_MS = 20_000;

export function isLockStale(lock: { ts?: number } | null | undefined): boolean {
	return !lock || typeof lock.ts !== "number" || Date.now() - lock.ts > LOCK_STALE_MS;
}
