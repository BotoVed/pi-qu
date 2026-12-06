/**
 * pi-qu — Telegram machinery: API client, shared state (pending/answers), and the
 * singleton long-poll worker. No pi dependencies — unit/E2E testable standalone.
 *
 * State layout under $AGENT_DIR/tg-ask/:
 *   pending/<qid>.json   — questions waiting for an answer (shared between processes)
 *   answers/<qid>.json   — answer written by the poller, consumed by the asking process
 *   poller.lock          — singleton lock {pid, ts} with heartbeat
 *   poller.log           — poller diagnostics
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import {
	buildKeyboard,
	buildQuestionText,
	stripContextLine,
	CB,
	type TgInlineKeyboard,
	isLockStale,
	shortLabel,
	truncateTail,
	type PendingQuestion,
	type QuConfig,
	type QuPrompt,
	type TgAnswer,
} from "./lib.ts";

let AGENT_DIR = (globalThis as any).__piquAgentDir ?? "/home/boss/.pi/agent";
let STATE_DIR = `${AGENT_DIR}/tg-ask`;
let PENDING_DIR = `${STATE_DIR}/pending`;
let ANSWERS_DIR = `${STATE_DIR}/answers`;
let LOCK_FILE = `${STATE_DIR}/poller.lock`;
let LOG_FILE = `${STATE_DIR}/poller.log`;
let GEN_FILE = `${STATE_DIR}/poller.gen`;

/** Override the agent dir before first use (tests point it at a temp dir). */
export function setAgentDir(dir: string): void {
	AGENT_DIR = dir;
	STATE_DIR = `${dir}/tg-ask`;
	PENDING_DIR = `${STATE_DIR}/pending`;
	ANSWERS_DIR = `${STATE_DIR}/answers`;
	LOCK_FILE = `${STATE_DIR}/poller.lock`;
	LOG_FILE = `${STATE_DIR}/poller.log`;
	GEN_FILE = `${STATE_DIR}/poller.gen`;
}

/* ------------------------------ telegram ------------------------------ */

export interface TgResult<T> {
	ok: boolean;
	result?: T;
	description?: string;
	error_code?: number;
}

/** Last failed Bot API call, for diagnostics (live binding). */
export let tgLastError = "";

export async function tg<T = any>(cfg: QuConfig, method: string, payload?: Record<string, unknown>): Promise<TgResult<T>> {
	try {
		const res = await fetch(`${cfg.apiBase}/bot${cfg.token}/${method}`, {
			method: payload ? "POST" : "GET",
			headers: payload ? { "content-type": "application/json" } : undefined,
			body: payload ? JSON.stringify(payload) : undefined,
			signal: AbortSignal.timeout(60_000),
		});
		const r = (await res.json()) as TgResult<T>;
		if (!r.ok) tgLastError = `${method}: ${r.error_code ?? ""} ${r.description ?? ""}`.trim();
		return r;
	} catch (e) {
		tgLastError = `${method}: ${e instanceof Error ? e.message : String(e)}`;
		return { ok: false, description: tgLastError };
	}
}

export interface SentQuestion {
	chatId: string;
	messageId: number;
	/** exact text the message was sent with — used to keep the question on edit */
	text?: string;
}

/** Send one question; returns null when the API call fails or no chat is bound. */
export async function tgSendQuestion(
	cfg: QuConfig,
	prompt: QuPrompt,
	qid: string,
	session: string,
	context?: string,
): Promise<SentQuestion | null> {
	if (!cfg.chatId) return null;
	const text = buildQuestionText({
		session,
		header: prompt.header,
		question: prompt.question,
		context,
		options: prompt.options,
		multiple: prompt.multiple,
		custom: prompt.custom,
	});
	const res = await tg(cfg, "sendMessage", {
		chat_id: cfg.chatId,
		text,
		disable_web_page_preview: true,
		reply_markup: { inline_keyboard: buildKeyboard(prompt, qid) },
	});
	return res.ok && res.result
		? { chatId: String(res.result.chat?.id ?? cfg.chatId), messageId: res.result.message_id, text }
		: null;
}

/** Edit a question message; keeps the original text and appends the status line. */
export function tgEditMessage(
	cfg: QuConfig,
	s: SentQuestion,
	status: string,
	opts?: { clearKeyboard?: boolean },
): Promise<unknown> {
	const text = s.text ? `${stripContextLine(s.text)}\n\n${status}` : status;
	return tg(cfg, "editMessageText", {
		chat_id: s.chatId,
		message_id: s.messageId,
		text,
		...(opts?.clearKeyboard ? { reply_markup: { inline_keyboard: [] } } : {}),
	});
}

/* ------------------------------- state -------------------------------- */

export function ensureDirs(): void {
	for (const d of [STATE_DIR, PENDING_DIR, ANSWERS_DIR]) {
		try {
			mkdirSync(d, { recursive: true });
		} catch {}
	}
}

const pendingPath = (qid: string) => `${PENDING_DIR}/${qid}.json`;
const answersPath = (qid: string) => `${ANSWERS_DIR}/${qid}.json`;

export function writePending(p: PendingQuestion): void {
	writeFileSync(pendingPath(p.qid), JSON.stringify(p));
}

function peekPending(qid: string): PendingQuestion | null {
	try {
		return JSON.parse(readFileSync(pendingPath(qid), "utf-8")) as PendingQuestion;
	} catch {
		return null;
	}
}

function takePending(qid: string): PendingQuestion | null {
	const p = peekPending(qid);
	if (p) rmSync(pendingPath(qid), { force: true });
	return p;
}

export function dropPending(qid: string): void {
	try {
		rmSync(pendingPath(qid), { force: true });
	} catch {}
}

function putAnswer(qid: string, answer: TgAnswer): void {
	writeFileSync(answersPath(qid), JSON.stringify(answer));
}

function listPending(): PendingQuestion[] {
	try {
		return readdirSync(PENDING_DIR)
			.filter((f) => f.endsWith(".json"))
			.map((f) => peekPending(f.slice(0, -5)))
			.filter((p): p is PendingQuestion => !!p)
			.sort((a, b) => a.ts - b.ts);
	} catch {
		return [];
	}
}

/* ------------------------------- poller ------------------------------- */


/**
 * Start the singleton poller if it is not running in this process yet.
 * `onConfigPatch` is called when the user (re)binds the chat (/start, /bind).
 */
let pollerStarted = false; // per module instance: one poller attempt per extension load

export function startPollerOnce(cfg: QuConfig, onConfigPatch?: (patch: { chatId?: string }) => void): void {
	if (pollerStarted) return;
	pollerStarted = true;
	ensureDirs();
	acquireLockAndPoll(cfg, onConfigPatch).catch((e) => logPoller(`fatal: ${e instanceof Error ? e.stack : e}`));
}

function logPoller(line: string): void {
	try {
		appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
	} catch {}
}

/** Read the poller generation counter (0 when absent/unreadable). */
function readGen(): number {
	try {
		const n = Number(readFileSync(GEN_FILE, "utf-8").trim());
		return Number.isFinite(n) ? n : 0;
	} catch {
		return 0;
	}
}

function bumpGen(): number {
	const next = readGen() + 1;
	try {
		writeFileSync(GEN_FILE, String(next));
	} catch {}
	return next;
}

function readLock(): { pid?: number; ts?: number; gen?: number } | null {
	try {
		return JSON.parse(readFileSync(LOCK_FILE, "utf-8")) as { pid?: number; ts?: number; gen?: number };
	} catch {
		return null;
	}
}

/** Take the singleton lock (with generation handover) and poll until superseded. */
async function acquireLockAndPoll(cfg: QuConfig, onConfigPatch?: (patch: { chatId?: string }) => void): Promise<void> {
	ensureDirs();
	const lock = readLock();
	const stale = !lock || isLockStale(lock);
	const samePid = lock?.pid === process.pid;
	if (!stale && !samePid) {
		logPoller(`healthy foreign poller pid=${lock?.pid} — not starting`);
		return;
	}
	const myGen = bumpGen();
	// Same-process predecessor on old code (no lock.gen): it ignores generations and
	// keeps long-polling — force-take the lock and win the getUpdates race (the old
	// loop exits permanently on its first 409).
	const forceHandover = samePid && !stale && lock.gen == null;
	if (forceHandover) {
		rmSync(LOCK_FILE, { force: true });
		logPoller(`force handover: in-process predecessor pid=${lock?.pid} runs pre-gen code`);
	} else if (!stale) {
		// Gen-aware predecessor in this process: wait for its graceful exit (its loop
		// checks the generation and releases the lock; getUpdates may block up to 45s).
		for (let i = 0; i < 120; i++) {
			if (!readLock()) break;
			await sleep(500);
		}
	}
	if (!acquireLock(myGen)) {
		logPoller("lost the lock race — not starting");
		return;
	}
	await pollLoop(cfg, myGen, forceHandover, onConfigPatch).finally(() => releaseLock(myGen));
}

function acquireLock(myGen: number): boolean {
	try {
		const lock = readLock();
		if (lock && !isLockStale(lock)) return false;
		rmSync(LOCK_FILE, { force: true });
	} catch {}
	try {
		writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, ts: Date.now(), gen: myGen }), { flag: "wx" });
	} catch {
		return false; // lost the race
	}
	return true;
}

function releaseLock(myGen: number): void {
	try {
		const lock = readLock();
		if (lock?.pid === process.pid && lock.gen === myGen) rmSync(LOCK_FILE, { force: true });
	} catch {}
}

function heartbeat(myGen: number): void {
	try {
		writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, ts: Date.now(), gen: myGen }));
	} catch {}
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

async function pollLoop(
	cfg: QuConfig,
	myGen: number,
	forceHandover: boolean,
	onConfigPatch?: (patch: { chatId?: string }) => void,
): Promise<void> {
	let offset = 0;
	let forceDeadline = 0;
	logPoller(`poller start pid=${process.pid} gen=${myGen} api=${cfg.apiBase}${forceHandover ? " force-handover" : ""}`);
	const hb = setInterval(() => heartbeat(myGen), 5_000);
	if (typeof hb.unref === "function") hb.unref();
	try {
		while (true) {
			// A newer extension instance took over — hand the singleton over gracefully.
			if (readGen() !== myGen) {
				logPoller(`gen ${myGen} superseded by ${readGen()} — exiting`);
				return;
			}
			const res = await tg<{ update_id: number }[]>(cfg, "getUpdates", {
				offset,
				timeout: 45,
				allowed_updates: ["message", "callback_query"],
			});
			if (!res.ok) {
				logPoller(`getUpdates failed: ${res.error_code ?? ""} ${res.description ?? ""}`);
				if (res.error_code === 409) {
					// During a forced handover the pre-gen predecessor still long-polls —
					// retry until it dies (it exits permanently on its first 409).
					if (forceHandover) {
						if (!forceDeadline) forceDeadline = Date.now() + 90_000;
						if (Date.now() < forceDeadline) {
							await sleep(2_000);
							continue;
						}
					}
					return; // another poller owns the token / bad token
				}
				if (res.error_code === 401) return; // bad token
				await sleep(3_000);
				continue;
			}
			for (const update of res.result ?? []) {
				offset = Math.max(offset, update.update_id + 1);
				try {
					await handleUpdate(cfg, update as any, onConfigPatch);
				} catch (e) {
					logPoller(`update error: ${e instanceof Error ? e.message : e}`);
				}
			}
		}
	} finally {
		clearInterval(hb);
	}
}

async function handleUpdate(
	cfg: QuConfig,
	update: { callback_query?: any; message?: any },
	onConfigPatch?: (patch: { chatId?: string }) => void,
): Promise<void> {
	if (update.callback_query) return handleCallback(cfg, update.callback_query);
	if (update.message) return handleMessage(cfg, update.message, onConfigPatch);
}

interface CallbackQuery {
	id: string;
	data?: string;
	message?: { message_id: number; chat: { id: number } };
}

async function handleCallback(cfg: QuConfig, cb: CallbackQuery): Promise<void> {
	const answerCb = async (text?: string): Promise<void> => {
		await tg(cfg, "answerCallbackQuery", { callback_query_id: cb.id, text });
	};
	const [kind, qid, idxRaw] = (cb.data ?? "").split("|");
	if (!qid) return answerCb();
	const s: SentQuestion = { chatId: String(cb.message?.chat?.id ?? ""), messageId: cb.message?.message_id ?? 0 };

	// Cross-chat taps on a still-pending question are refused.
	const p0 = peekPending(qid);
	if (p0 && cfg.chatId && p0.chatId !== cfg.chatId) return answerCb("Вопрос из другого чата");

	if (kind === CB.tap) {
		const pending = takePending(qid);
		if (!pending) return answerCb("Вопрос уже закрыт");
		if (pending.multiple) {
			toggleIdx(pending, Number(idxRaw));
			writePending(pending);
			await rebuildMultipleKeyboard(cfg, pending);
			return answerCb();
		}
		const idx = Number(idxRaw);
		s.text = pending.text;
		putAnswer(qid, { type: "choice", labels: [pending.labels[idx] ?? `вариант ${idx + 1}`], via: "tg" });
		await tgEditMessage(cfg, s, `✅ Ответ: ${pending.labels[idx] ?? ""}`, { clearKeyboard: true });
		return answerCb();
	}

	if (kind === CB.reset) {
		const pending = takePending(qid);
		if (!pending) return answerCb("Вопрос уже закрыт");
		pending.toggled = [];
		writePending(pending);
		await rebuildMultipleKeyboard(cfg, pending);
		return answerCb("Выбор сброшен");
	}

	if (kind === CB.done) {
		const pending = takePending(qid);
		if (!pending) return answerCb("Вопрос уже закрыт");
		const toggled = pending.toggled ?? [];
		if (!toggled.length) {
			writePending(pending); // keep waiting
			return answerCb("Ничего не выбрано");
		}
		s.text = pending.text;
		putAnswer(qid, { type: "choice", labels: toggled.map((i) => pending.labels[i] ?? `вариант ${i + 1}`), via: "tg" });
		await tgEditMessage(cfg, s, `✅ Ответ: ${toggled.map((i) => pending.labels[i]).join(", ")}`, { clearKeyboard: true });
		return answerCb();
	}

	if (kind === CB.cancel) {
		const pending = takePending(qid);
		if (!pending) return answerCb("Вопрос уже закрыт");
		s.text = pending.text;
		putAnswer(qid, { type: "cancel", via: "tg" });
		await tgEditMessage(cfg, s, "🚫 Отменено", { clearKeyboard: true });
		return answerCb();
	}

	return answerCb();
}

function toggleIdx(p: PendingQuestion, idx: number): number[] {
	const set = new Set(p.toggled ?? []);
	if (set.has(idx)) set.delete(idx);
	else set.add(idx);
	p.toggled = [...set].sort((a, b) => a - b);
	return p.toggled;
}

async function rebuildMultipleKeyboard(cfg: QuConfig, p: PendingQuestion): Promise<void> {
	const toggled = p.toggled ?? [];
	const rows: TgInlineKeyboard = buildKeyboard({ options: p.labels.map((label) => ({ label })), multiple: true, custom: false }, p.qid).map(
		(row) =>
			row.map((b) => {
				const idxRaw = b.callback_data.split("|")[2];
				if (idxRaw === undefined) return b; // Сброс / Отмена / ОК
				const idx = Number(idxRaw);
				return { ...b, text: `${toggled.includes(idx) ? "🔘" : "⚫️"} ${shortLabel(p.labels[idx])}` };
			}),
	);
	await tg(cfg, "editMessageReplyMarkup", { chat_id: p.chatId, message_id: p.messageId, reply_markup: { inline_keyboard: rows } });
}

async function handleMessage(
	cfg: QuConfig,
	msg: { text?: string; chat: { id: number } },
	onConfigPatch?: (patch: { chatId?: string }) => void,
): Promise<void> {
	const text = (msg.text ?? "").trim();
	const chatId = String(msg.chat.id);

	// Chat (re)binding is the ONLY thing handled outside active questions.
	if (text === "/start" || text === "/bind") {
		if (cfg.chatId !== chatId) {
			cfg.chatId = chatId; // live update for this process
			onConfigPatch?.({ chatId });
		}
		await tg(cfg, "sendMessage", { chat_id: chatId, text: "✅ Чат привязан к pi-qu. Вопросы будут приходить сюда." });
		return;
	}

	// Everything else outside active questions is ignored by design.
	const pendings = listPending().filter((p) => p.chatId === chatId);
	if (!pendings.length) return;
	const p = pendings.at(-1)!;
	dropPending(p.qid);
	putAnswer(p.qid, { type: "custom", text, via: "tg" });
	await tgEditMessage(
		cfg,
		{ chatId, messageId: p.messageId, text: p.text },
		`✏️ Ответ текстом: ${truncateTail(text, 200)}`,
		{ clearKeyboard: true },
	);
}

/* --------------------------- waiting for TG --------------------------- */

/** Resolve as soon as the poller (in any process) writes our answer file. */
export async function waitTgAnswer(qid: string, deadlineMs: number): Promise<TgAnswer> {
	const path = answersPath(qid);
	while (Date.now() < deadlineMs) {
		try {
			const raw = readFileSync(path, "utf-8");
			rmSync(path, { force: true });
			return JSON.parse(raw) as TgAnswer;
		} catch {
			await sleep(400);
		}
	}
	throw new Error("pi-qu-timeout");
}
