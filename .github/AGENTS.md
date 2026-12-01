# GitHub Actions

- **Require success for every required job.** An intentionally omitted route must be excluded before the gate. Exercise success and a skipped prerequisite through the actual gate when changing it.
- **Bind evidence to what it checks.** Reuse static validation from successful CI for the exact release SHA. Test and scan the built release candidate by immutable digest. For an image archive, require the requested tag when selection is ambiguous and verify any required revision before retagging.
- **Reuse one scanner result only when verdicts and reports use the same scan scope.** Preserve scanner selection and exercise clean, findings and execution-error outcomes before changing the gate or its diagnostic outputs.
- **Diagnose slow image builds from the job steps and Nix build plan.** Use the [cache paths](../docs/BUILD.md#image-build-cache) to distinguish a finished-image miss, a store restore miss and derivations absent from a restored store before changing caching or timeouts.
