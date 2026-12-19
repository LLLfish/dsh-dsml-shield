# Third-party notices

`dsh-dsml-shield` is MIT-licensed. The following MIT project is vendored and modified:

## Nicolas-One / dsh-llm-sub2api-dsml

- Source: <https://github.com/Nicolas-One/dsh-llm-sub2api-dsml>
- Commit: `20973c9e76bd0df585c5784d29717c8a8109b6ce`
- License: MIT, Copyright (c) 2026 wwj
- Upstream files used as the base for `lib/parser.js`, `lib/text-buffer.js`,
  `lib/orphan-buffer.js`, `lib/markdown-context.js`, `lib/tag-observer.js` and
  the layout/state-machine shape of `lib/stream.js`.
- Modifications: marker grammar widened to one/two bars and both bar widths;
  strict + lenient parser split; Ajv validation centralised in `lib/schema.js`;
  tool-call tracking and `INVALID_TOOL_ARGUMENTS` catch repair added; residual
  DSML tags are removed outside protected Markdown; failure-to-self-heal and
  replayState-dropping rules added; chunk-stream bookkeeping rewritten.

`dsh-tool-call-leak-fix` (IRwDONE, commit `3638a04e3420fb3d8c6603e07c2f2f8bb399e3c1`)
and `dsh-tool-call-leak-fix`'s documented runtime probes informed the
`agent/turn-stopping` + `agent.inject()` + `runtime-context` message shape; no
code was copied from that project.

`@goodandready/dsh-dsml-artifact-guard` 0.2.26 (commit
`64783d24f6832ab2dd3c0c2e1b659e90a344b00f`) was inspected only to confirm the
order-sensitive `llm/stream` overlap and its single-bar/text-only scope; no code
was copied from it.
