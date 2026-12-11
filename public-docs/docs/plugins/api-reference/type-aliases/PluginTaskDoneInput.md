
<!-- Generated file. Do not edit by hand. Run npm run gen:sdk. -->

# Type Alias: PluginTaskDoneInput

> **PluginTaskDoneInput** = `object`

Closing a task as done. `comment` is required: the pilot and the board read it.

## Properties

### comment

> **comment**: `string`

***

### mergedSha?

> `optional` **mergedSha?**: `string`

7–40 hex characters, or 64; a `merge` task cannot be closed without it.

***

### summary?

> `optional` **summary?**: `string`

Human-facing one-liner shown on the board.
