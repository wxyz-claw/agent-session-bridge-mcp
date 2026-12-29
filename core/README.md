# Agent Session Bridge control core

This is the provider-independent decision library used by Agent Session Bridge MCP. It accepts normalized records and explicit policy inputs. It does no I/O and never starts a runtime.

Use classifyReplay after owner-scoped lookup and inside the same serialized transaction as publication. Use mergeEvidence and strongest to reconcile terminal evidence for the same run. An unknown outcome is not permission to repeat work. Resource release requires separate adapter evidence. Recheck claimStatus after asynchronous authorization and immediately before consuming an entry. Session changes are copy-on-write. Caller policy determines whether resources can be shared.

The declarations in index.d.ts are the interface. The root project tests and packs this exact directory. Do not copy decision functions into downstream adapters. Upgrade the version and integrity pin together, then run the contract and consumer regressions. MIT licensed.
