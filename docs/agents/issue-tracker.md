# Issue tracker: GitHub

Issues and specs for this repo live as GitHub Issues at https://github.com/cooler1oo/dsh-doubao-connect.

This environment reaches GitHub through the GitHub MCP server (preferred) or the `gh` CLI (logged in via keyring). Use whichever is available; never file issues into `mattpocock/skills` or the upstream `Wahwayhale/dsh-connect-doubao` unless the user owns them.

## Conventions

- **Create an issue**: GitHub MCP `issue_write`, or `gh issue create --title "..." --body "..."`.
- **Read an issue**: GitHub MCP `issue_read`, or `gh issue view <n> --json number,title,body,labels,comments`.
- **List issues**: GitHub MCP `list_issues`, or `gh issue list --state open`.
- **Sub-issues / blocking**: prefer GitHub native sub-issues and issue dependencies (MCP `sub_issue_write`, or `gh issue create --parent` / `--blocked-by`). Where unavailable, put `Part of #<parent>` and `Blocked by: #<n>` at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Comment**: GitHub MCP `add_issue_comment`, or `gh issue comment <n> --body "..."`.
- **Labels / close**: `gh issue edit <n> --add-label "..."` / `gh issue close <n>`; post the explanation as a comment first.
- Infer the repo from `git remote -v`.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Flip to `yes` here if this repo later treats external PRs as feature requests.)_

## When a skill says "publish to the issue tracker" / "fetch the relevant ticket"

Create / read a GitHub issue as above.

## Wayfinding operations (used by `/wayfinder`)

- **Map**: a single issue labelled `wayfinder:map`, holding Notes / Decisions-so-far / Fog.
- **Child ticket**: an issue linked to the map as a sub-issue. Labels `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, assign it to the driving dev.
- **Blocking**: see above.
- **Frontier**: open map children with no open blocker and no assignee; first in map order wins.
- **Claim**: assign to self — the session's first write.
- **Resolve**: comment the answer, close the ticket, append a context pointer to the map.
