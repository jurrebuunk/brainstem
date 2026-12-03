/*
 * Laya stand-in whose answers are written in the questions:
 * a noul question answers the number in its instructions
 * ("... [0.8]"), so a test can see which question set was used.
 * Calls are counted in globalThis.instructionLayaCalls.
 */
export class Laya {
  static async load() {
    return new Laya();
  }

  async systemOne(state, questions) {
    globalThis.instructionLayaCalls = (globalThis.instructionLayaCalls ?? 0) + 1;

    const answers = {};

    for (const [name, question] of Object.entries(questions)) {
      const value = Number(/\[([\d.]+)\]/.exec(question.instructions)?.[1] ?? 0);

      answers[name] = question.type === "choice"
        ? { type: "choice", choice: Object.keys(question.criteria ?? { general: "" })[0], probabilities: {} }
        : question.type === "score"
          ? { type: "score", score: value }
          : { type: "noul", noul: value };
    }

    return { answers };
  }

  async close() {}
}
