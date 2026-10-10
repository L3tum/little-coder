---
name: delete-guidance
type: tool-guidance
target_tool: delete
priority: 10
token_cost: 100
user-invocable: false
description: Guidance for deleting only scratch files created earlier in the current session with the write tool.
keywords: [delete, remove, scratch, temp]
---

## Delete Tool

Delete a **file** that the `write` tool created earlier in the CURRENT session.

REQUIRED: path (absolute or relative path of the file to delete)

**`delete` only deletes files written in the current session with the write tool.** Any other target is **refused** with an error that restates the contract — do NOT retry `delete` on a refused path; it will be refused again.

WHEN TO USE delete:

- Cleaning up scratch/temp files you created with `write` earlier in this session

WHEN NOT TO USE delete:

- Files that existed before this session — `delete` will refuse them; modify with `edit` instead, and use an approved shell command to remove them
- Protected files (`.env`, SSH keys, `.git`, …) — hard-blocked by the security gate even when session-tracked; protected paths win over the tracker in every mode
- Directories or bulk cleanup — `delete` removes exactly one single file; use an approved shell command for those
- Replacing file content — `delete` does not modify content; use `edit`

EXAMPLE:

```tool
{"name": "delete", "input": {"path": "/tmp/work/scratch-notes.md"}}
```
