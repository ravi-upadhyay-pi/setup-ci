def _use_persistent_workers() -> bool:
    """Reads `[build] use_persistent_workers` from root `.buckconfig`, defaulting to True.

    Preserves each repository's worker setting when replacing the default execution platform.
    """
    value = read_root_config("build", "use_persistent_workers", None)
    return value == None or value.lower() in ("true", "1", "yes", "on")

def _cached_execution_platform_impl(ctx: AnalysisContext) -> list[Provider]:
    """Builds a standalone Buck2 execution platform with local execution and REAPI caching.

    Used by minimal repositories that do not declare a `prelude` cell, so it avoids any
    `@prelude//...` loads and registers an unconstrained host execution platform.
    """
    cfg = ConfigurationInfo(constraints = {}, values = {})
    name = ctx.label.raw_target()
    # Run every action locally on the runner, but read/write outputs through the REAPI cache.
    platform = ExecutionPlatformInfo(
        label = name,
        configuration = cfg,
        executor_config = CommandExecutorConfig(
            local_enabled = True,
            remote_enabled = False,
            remote_cache_enabled = True,
            allow_cache_uploads = True,
            use_persistent_workers = ctx.attrs.use_persistent_workers,
            use_windows_path_separators = host_info().os.is_windows,
        ),
    )
    return [
        DefaultInfo(),
        platform,
        PlatformInfo(label = str(name), configuration = cfg),
        # Register this target so Buck2 accepts it under `[build] execution_platforms`.
        ExecutionPlatformRegistrationInfo(platforms = [platform]),
    ]

# Defines a prelude-free execution platform with local execution and REAPI caching enabled.
cached_execution_platform = rule(
    impl = _cached_execution_platform_impl,
    attrs = {
        "use_persistent_workers": attrs.bool(default = _use_persistent_workers()),
    },
)
