import { defineInputPlugin } from "@brainstem-dev/sdk";

import { fetchIssues, fetchOwnerRepos } from "./api.mjs";
import { normalizeConfig } from "./config.mjs";
import { toObservation } from "./observation.mjs";
import {
  nextIssueCheckpoint,
  shouldEmitIssueObservation
} from "./state.mjs";

export default defineInputPlugin({
  apiVersion: "brainstem.input/v1",
  name: "@brainstem/github",

  inputs: {
    issues: {
      mode: "poll",
      defaultIntervalMs: 60_000,

      async *poll(ctx) {
        const config =
          normalizeConfig(ctx.config);

        const checkpoint =
          await ctx.checkpoint?.get() ?? {};

        const repos = config.owner
          ? await fetchOwnerRepos(config, ctx.signal)
          : [config.repo];

        const issues = [];
        const polled = [];

        for (const repo of repos) {
          try {
            for (const issue of await fetchIssues(config, ctx.signal, repo)) {
              issues.push({ repo, issue });
            }

            polled.push(repo);
          }
          catch (error) {
            // One repository failing doesn't stop an owner's others;
            // its issues keep their checkpoint entries until it answers.
            if (!config.owner || ctx.signal?.aborted) {
              throw error;
            }

            ctx.logger?.warn?.(
              "github issues repository skipped",
              {
                repo,
                error: error.message
              }
            );
          }
        }

        const observations = [];
        let emitted = 0;

        for (const { repo, issue } of issues) {
          if (issue.pull_request) {
            continue;
          }

          const observation =
            toObservation(
              ctx,
              repo,
              issue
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
          "github issues poll result",
          {
            repo: config.repo ?? undefined,
            owner: config.owner ?? undefined,
            repos: repos.length,
            fetched: issues.length,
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
    }
  }
});
