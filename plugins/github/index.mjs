import { defineInputPlugin } from "@brainstem-dev/sdk";

import {
  fetchIssues,
  fetchOwnerRepos,
  fetchPullRequests
} from "./api.mjs";
import { normalizeConfig } from "./config.mjs";
import {
  toObservation,
  toPullRequestObservation
} from "./observation.mjs";
import {
  nextIssueCheckpoint,
  shouldEmitIssueObservation
} from "./state.mjs";

/*
 * GitHub inputs: issues and pull requests, of one repository or of all
 * of an owner's repositories. Both keep the same checkpoint shape (items
 * by number, or "owner/name#number" with owner).
 */
const KINDS = {
  issues: {
    label: "issues",
    requireIssues: true,
    fetch: fetchIssues,
    // The issues API lists pull requests too; they have their own input.
    keep: item => !item.pull_request,
    toObservation
  },

  pull_requests: {
    label: "pull requests",
    requireIssues: false,
    fetch: fetchPullRequests,
    keep: (item, config) => config.drafts || !item.draft,
    toObservation: toPullRequestObservation
  }
};

export default defineInputPlugin({
  apiVersion: "brainstem.input/v1",
  name: "@brainstem/github",

  inputs: {
    issues: {
      mode: "poll",
      defaultIntervalMs: 60_000,

      async *poll(ctx) {
        yield* poll(ctx, KINDS.issues);
      }
    },

    pull_requests: {
      mode: "poll",
      defaultIntervalMs: 60_000,

      async *poll(ctx) {
        yield* poll(ctx, KINDS.pull_requests);
      }
    }
  }
});

async function* poll(ctx, kind) {
  const config =
    normalizeConfig(ctx.config);

  const checkpoint =
    await ctx.checkpoint?.get() ?? {};

  const repos = config.owner
    ? await fetchOwnerRepos(config, ctx.signal, { requireIssues: kind.requireIssues })
    : [config.repo];

  const items = [];
  const polled = [];

  for (const repo of repos) {
    try {
      for (const item of await kind.fetch(config, ctx.signal, repo)) {
        items.push({ repo, item });
      }

      polled.push(repo);
    }
    catch (error) {
      // One repository failing doesn't stop an owner's others; its
      // items keep their checkpoint entries until it answers.
      if (!config.owner || ctx.signal?.aborted) {
        throw error;
      }

      ctx.logger?.warn?.(
        `github ${kind.label} repository skipped`,
        {
          repo,
          error: error.message
        }
      );
    }
  }

  const observations = [];
  let emitted = 0;

  for (const { repo, item } of items) {
    // Skipped items stay out of the checkpoint, so a draft that is
    // marked ready later is new to it then.
    if (!kind.keep(item, config)) {
      continue;
    }

    const observation =
      kind.toObservation(
        ctx,
        repo,
        item,
        config
      );

    observations.push(
      observation
    );

    const result =
      shouldEmitIssueObservation({
        config,
        checkpoint,
        observation
      });

    if (result.emit) {
      emitted += 1;
      yield observation;
    }
  }

  ctx.logger?.debug?.(
    `github ${kind.label} poll result`,
    {
      repo: config.repo ?? undefined,
      owner: config.owner ?? undefined,
      repos: repos.length,
      fetched: items.length,
      observations: observations.length,
      emitted
    }
  );

  ctx.checkpoint?.defer(
    nextIssueCheckpoint({
      config,
      checkpoint,
      observations,
      repos: config.owner ? polled : undefined
    })
  );
}
