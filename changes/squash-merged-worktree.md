---
type: fixed
---
A done task whose branch was squash-merged no longer keeps its worktree and branch on disk. Timon removes them once the squash commit is in the base, or in the copy of that base last fetched, and the commit's tree is exactly the branch. A commit added afterwards, a squash that carries only part of the branch, and a check that could not be finished all leave them in place.
