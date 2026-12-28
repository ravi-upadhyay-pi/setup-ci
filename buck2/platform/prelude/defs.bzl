load("@prelude//cfg/exec_platform:marker.bzl", "get_exec_platform_marker")

def _use_persistent_workers() -> bool:
    """Reads `[build] use_persistent_workers` from root `.buckconfig`, defaulting to True.

    Preserves each repository's worker setting when replacing the default execution platform.
    """
    value = read_root_config("build", "use_persistent_workers", None)
    return value == None or value.lower() in ("true", "1", "yes", "on")

def _cached_execution_platform_impl(ctx: AnalysisContext) -> list[Provider]:
    """Builds a Buck2 execution platform that runs actions locally and caches outputs via REAPI.

    Mirrors `prelude//platforms:default` for the runner's CPU and OS so host-targeted `select()`
    branches keep working, while enabling remote cache lookup and upload against localhost.
    """
    # Combine host CPU and OS constraints so prelude `select()` rules match the CI runner.
    constraints = {}
    constraints.update(ctx.attrs.cpu_configuration[ConfigurationInfo].constraints)
    constraints.update(ctx.attrs.os_configuration[ConfigurationInfo].constraints)
    cfg = ConfigurationInfo(constraints = constraints, values = {})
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
        # Register this target for `[build] execution_platforms`; prelude requires its exec marker.
        ExecutionPlatformRegistrationInfo(
            platforms = [platform],
            exec_marker_constraint = get_exec_platform_marker(),
        ),
    ]

# Defines a prelude-compatible execution platform with local execution and REAPI caching enabled.
cached_execution_platform = rule(
    impl = _cached_execution_platform_impl,
    attrs = {
        "cpu_configuration": attrs.dep(providers = [ConfigurationInfo]),
        "os_configuration": attrs.dep(providers = [ConfigurationInfo]),
        "use_persistent_workers": attrs.bool(default = _use_persistent_workers()),
    },
)
