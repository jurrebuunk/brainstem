/*
 * A deterministic stand-in for @receptron/laya: answers depend on
 * the state and question name (a hash), so different observations
 * get different decisions. tests/laya-remote.test.mjs serves the
 * same answers over HTTP to prove remote and local Laya decide
 * alike.
 */
import { createHash } from "node:crypto";

export function hashAnswers(state, questions) {
  const answers = {};

  for (const [name, question] of Object.entries(questions)) {
    const digest = createHash("sha256").update(`${state?.title}|${state?.message}|${name}`).digest();
    const unit = digest.readUInt16BE(0) / 0xffff;

    if (question.type === "choice") {
      const keys = Object.keys(question.criteria ?? { other: "" });
      const choice = keys[digest[2] % keys.length];
      answers[name] = {
        type: "choice",
        choice,
        probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 0.7 : round4(0.3 / (keys.length - 1 || 1))])),
        confidence: 0.4
      };
    }
    else if (question.type === "score") {
      const levels = (question.criteria ?? [0, 1, 2, 3]).length;
      answers[name] = {
        type: "score",
        score: round4(unit * (levels - 1)),
        legend: Object.fromEntries((question.criteria ?? []).map((text, index) => [String(index), text])),
        probabilities: { 0: 0.25, 1: 0.25, 2: 0.25, 3: 0.25 },
        confidence: 0.3
      };
    }
    else {
      answers[name] = { type: "noul", noul: round4(unit) };
    }
  }

  return { model: "laya", answers };
}

export class Laya {
  static async load(options = {}) {
    return new Laya(options);
  }

  constructor(options) {
    this.options = options;
  }

  async systemOne(state, questions) {
    return hashAnswers(state, questions);
  }

  async close() {}
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}
