---
id: video-focus
title: One reading target per beat in both chnl.dev films
after: [video-pipeline-and-guest-episode]
---

## Goal

The operator found both cuts overloaded and hard to read. Replace them on PR #28 with two 24-second stories.

## Acceptance Criteria

- **R1** Put one focal point first in the playbook. Enforce optional manifest limits on active words and focal elements. Both cuts use one active group, at most 16 active words, at least half the canvas open, a three-item Watch header and dimmed history. Remove feature grids, rain and extra status text.
- **R2** LOCKED IN uses the supplied beats at 0, 2.6, 5.4, 7.8, 10.6, 13.6, 16.2, 18 and 20.2 seconds. Show the encrypted diff, MCP approval at 12.2, fix and uninterrupted flow.
- **R3** NO INSTALL uses beats at 0, 2.5, 5.7, 7.9, 10.5, 13.3, 15.7, 17.5 and 20.2 seconds. Show the agent joining by link, guest-local retry at 12 and human choice to install.
- **R4** Both heroes click at 22.2. Export both 1,440-frame 1080p60 films under ~/Videos with retimed scores, zero clips and −4 to −1.5 dBTP before and after encoding. Inspect all 32 stills at native and 390px scales. Record [evidence](../evidence/video-focus/checks.md). Pass typecheck, build, tests, Flow review and PR CI.

## Boundaries

Video and Flow evidence only. Keep PR #28 open and unmerged.

## Decision Context

The operator requested the follow-up on the same branch as its unmerged prerequisite. This supersedes its durations, script and visual treatment. Use a 960×540 design grid at 2× output. Show the pinned base guest command first, then the agent's JSONL option for the scripted retry. Count active copy separately from subdued chrome, history and the optional whisper.
