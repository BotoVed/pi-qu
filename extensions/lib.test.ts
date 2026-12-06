import assert from "node:assert/strict";
import test from "node:test";
import {
	answerFromChoice,
	answerFromCustom,
	buildKeyboard,
	buildQuestionText,
	CB,
	type PendingQuestion,
	formatAnswers,
	stripContextLine,
	isLockStale,
	makeQid,
	mergeConfig,
	shortLabel,
	truncateTail,
} from "./lib.ts";

const cfg = (over: Record<string, unknown>) => mergeConfig(over as never, {});

test("mergeConfig: env overrides file, defaults applied", () => {
	assert.equal(mergeConfig({ token: "f", apiBase: "http://x" }, { PI_TG_ASK_TOKEN: "e" })?.token, "e");
	assert.equal(mergeConfig({ token: "f" }, { PI_TG_ASK_TOKEN: "e", PI_TG_ASK_APIBASE: "http://y" })?.apiBase, "http://y");
	const base = cfg({ token: "t" })!;
	assert.equal(base.apiBase, "https://api.telegram.org");
	assert.equal(base.answerTimeoutMin, 30);
	assert.equal(base.chatId, undefined);
	assert.equal(base.mirror, true);
});

test("mergeConfig: mirror flag (file + env)", () => {
	assert.equal(cfg({ token: "t", mirror: false })!.mirror, false);
	assert.equal(cfg({ token: "t", mirror: true })!.mirror, true);
	// env ON overrides file OFF; env OFF overrides file ON/absent
	assert.equal(mergeConfig({ token: "t", mirror: false }, { PI_TG_ASK_MIRROR: "on" })!.mirror, true);
	assert.equal(mergeConfig({ token: "t", mirror: true }, { PI_TG_ASK_MIRROR: "0" })!.mirror, false);
	assert.equal(mergeConfig({ token: "t" }, { PI_TG_ASK_MIRROR: "off" })!.mirror, false);
	assert.equal(mergeConfig({ token: "t", mirror: false }, { PI_TG_ASK_MIRROR: "no" })!.mirror, false);
	// junk env value falls back to "on" semantics
	assert.equal(mergeConfig({ token: "t" }, { PI_TG_ASK_MIRROR: "whatever" })!.mirror, true);
});

test("mergeConfig: null without token, timeout parsing", () => {
	assert.equal(mergeConfig({}, {}), null);
	assert.equal(cfg({ token: "t", answerTimeoutMin: 5 })?.answerTimeoutMin, 5);
	assert.equal(cfg({ token: "t", answerTimeoutMin: "10" })?.answerTimeoutMin, 10);
	assert.equal(cfg({ token: "t", answerTimeoutMin: -1 })?.answerTimeoutMin, 30);
});

test("truncateTail keeps tail and marks head", () => {
	assert.equal(truncateTail("hello"), "hello");
	const long = "x".repeat(800) + "TAIL";
	const t = truncateTail(long, 700);
	assert.equal(t.length, 701);
	assert.ok(t.endsWith("TAIL"));
	assert.ok(t.startsWith("…"));
});

test("shortLabel truncates", () => {
	assert.equal(shortLabel("abc"), "abc");
	assert.equal(shortLabel("a".repeat(30)).length, 24);
});

const prompt = {
	session: "MySession",
	header: "Deploy",
	question: "Деплоим?",
	options: [
		{ label: "Да", description: "прямо сейчас" },
		{ label: "Нет" },
	],
};

test("buildQuestionText: session line, context, question, numbering, custom hint", () => {
	const text = buildQuestionText({ ...prompt, context: "Контекст предыдущего сообщения" });
	assert.ok(text.startsWith("✳️ MySession:"));
	assert.ok(text.includes("ℹ️ Контекст предыдущего сообщения"));
	assert.ok(/\n\n▶️ Деплоим\?/.test(text));
	assert.ok(!text.includes("["));
	assert.ok(text.includes("1. Да — прямо сейчас"));
	assert.ok(text.includes("2. Нет"));
	assert.ok(text.includes("✏️"));
	const noCustom = buildQuestionText({ ...prompt, custom: false });
	assert.ok(!noCustom.includes("✏️"));
});

const p: PendingQuestion = {
	qid: "q1",
	chatId: "42",
	messageId: 7,
	session: "s",
	header: "h",
	question: "q",
	labels: ["Alpha", "Beta", "Gamma"],
	multiple: false,
	custom: true,
	ts: 1,
};

test("buildKeyboard: single choice — one column + cancel row", () => {
	const kb = buildKeyboard({ options: p.labels.map((l) => ({ label: l })) }, "q1");
	assert.deepEqual(kb.map((r) => r.map((b) => b.text)), [["1. Alpha"], ["2. Beta"], ["3. Gamma"], ["✖ Отмена"]]);
	assert.equal(kb[0][0].callback_data, `${CB.tap}|q1|0`);
});

test("buildKeyboard: multiple — control row on top, one option per row", () => {
	const kb = buildKeyboard({ options: p.labels.map((l) => ({ label: l })), multiple: true, custom: false }, "q1");
	assert.deepEqual(kb.at(-1)!.map((b) => b.text), ["🔄 Сброс", "🚫 Отмена", "🆗 ОК"]);
	assert.deepEqual(
		kb.at(-1)!.map((b) => b.callback_data),
		[`${CB.reset}|q1`, `${CB.cancel}|q1`, `${CB.done}|q1`],
	);
	assert.deepEqual(kb.slice(0, -1).map((r) => r[0].text), ["⚫️ Alpha", "⚫️ Beta", "⚫️ Gamma"]);
	assert.equal(kb.flat().filter((b) => b.callback_data === `${CB.done}|q1`).length, 1);
});

test("answers", () => {
	assert.deepEqual(answerFromChoice(p, 1), { question: "q", header: "h", answers: ["Beta"], custom: false });
	assert.deepEqual(answerFromCustom(p, "свой вариант"), { question: "q", header: "h", answers: ["свой вариант"], custom: true });
	assert.equal(formatAnswers([{ question: "q", header: "h", answers: ["a", "b"], custom: false }]), `"q"="a, b"`);
	assert.equal(formatAnswers([{ question: "q", header: "h", answers: [], custom: false }]), `"q"="Unanswered"`);
});

test("stripContextLine drops the context line, keeps the rest", () => {
	const full = "✳️ Чат:\nℹ️ какое-то пояснение\n\n▶️ Вопрос?\n• 1. Раз\n• 2. Два";
	const out = stripContextLine(full);
	assert.equal(out, "✳️ Чат:\n\n▶️ Вопрос?\n• 1. Раз\n• 2. Два");
	assert.ok(!out.includes("ℹ️"));
	assert.equal(stripContextLine("нет контекста"), "нет контекста");
});

test("makeQid unique enough", () => {
	const set = new Set(Array.from({ length: 2000 }, () => makeQid()));
	assert.ok(set.size > 1990);
});

test("isLockStale", () => {
	assert.ok(isLockStale(null));
	assert.ok(isLockStale({}));
	assert.ok(isLockStale({ ts: Date.now() - 60_000 }));
	assert.ok(!isLockStale({ ts: Date.now() }));
});
