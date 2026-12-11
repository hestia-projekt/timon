---
type: fixed
---
A finished task's worktree and branch are removed after a squash merge, including one made on GitHub, when a merge commit recorded on the task or its chain is in the base or the remote target and that commit's tree is exactly the work. A commit added afterwards, including one that leaves the tree unchanged, a squash that does not carry the whole change, a task with no merge commit, a recorded sha that is not in the base or the remote target, and a branch that still holds another commit stay on disk. A check git cannot run keeps them too.
