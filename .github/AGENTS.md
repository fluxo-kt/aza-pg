# GitHub Actions

- **Require success for every required job.** An intentionally omitted route must be excluded before the gate. Exercise success and a skipped prerequisite through the actual gate when changing it.
- **Close the dependency issue only on a complete, current report.** Use the checker’s verdict. Replay a failed lookup alone and alongside a known update through the reporting step, since both can produce valid JSON.
- **Bind evidence to what it checks.** Reuse static validation from successful CI for the exact release SHA. Test and scan the built release candidate by immutable digest. For an image archive, require the requested tag when selection is ambiguous and verify any required revision before retagging.
- **Keep whole-package cleanup inside the workflow that owns the testing package.** Hold the same concurrency group from preflight through cleanup so a sweep cannot delete a retry's candidate. Reject the production destination before cleanup or candidate creation.
- **Reuse one scanner result only when verdicts and reports use the same scan scope.** Preserve scanner selection and exercise clean, findings and execution-error outcomes before changing the gate or its diagnostic outputs.
- **Compare the work before comparing CI timings.** Use the [image build cache guide](../docs/BUILD.md#image-build-cache) before attributing a slowdown or changing caching or timeouts.
