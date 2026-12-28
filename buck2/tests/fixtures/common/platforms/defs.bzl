# Custom execution-platform rule shared by fixtures testing `execution-platforms: keep` and `<target>`.

def _exec_platform_impl(ctx: AnalysisContext) -> list[Provider]:
    """Registers a local Buck2 execution platform with optional REAPI caching."""
    cfg = ConfigurationInfo(constraints = {}, values = {})
    name = ctx.label.raw_target()
    platform = ExecutionPlatformInfo(
        label = name,
        configuration = cfg,
        executor_config = CommandExecutorConfig(
            local_enabled = True,
            remote_enabled = False,
            remote_cache_enabled = ctx.attrs.cached,
            allow_cache_uploads = ctx.attrs.cached,
        ),
    )
    return [
        DefaultInfo(),
        platform,
        PlatformInfo(label = str(name), configuration = cfg),
        ExecutionPlatformRegistrationInfo(platforms = [platform]),
    ]

exec_platform = rule(
    impl = _exec_platform_impl,
    attrs = {"cached": attrs.bool(default = False)},
)
