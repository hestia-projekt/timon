---
type: fixed
---
A finished task's worktree and branch are removed after a squash merge, including one made on GitHub, only when the commit still checked out is a source head recorded at the close and a merge commit recorded on the task or its chain is in the base or the remote target and that commit's tree is exactly the work. A later commit, even one that restores the same files, a task closed before any head was recorded, a squash that does not carry the whole change, a task with no merge commit, a recorded sha that is not in the base or the remote target, and a branch that still holds another commit stay on disk. Proving that squash needs Git 2.38 or newer, and an older Git refuses the close.
