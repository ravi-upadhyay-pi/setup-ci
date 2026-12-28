# Smoke-test Buck2 rules used by presubmit fixtures to verify REAPI caching end-to-end.

def _stamp_impl(ctx: AnalysisContext) -> list[Provider]:
    """Writes the per-run salt plus a nanosecond timestamp to `stamp.txt`.

    Because each execution yields a different timestamp, identical bytes after `buck2 clean`
    prove the rebuild hit the REAPI cache rather than re-running the action.
    """
    out = ctx.actions.declare_output("stamp.txt")
    ctx.actions.run(
        [
            "sh",
            "-c",
            'printf "%s:%s\n" "$(cat "$1")" "$(date +%s%N)" > "$2"',
            "--",
            ctx.attrs.salt,
            out.as_output(),
        ],
        category = "stamp",
    )
    return [DefaultInfo(default_output = out)]

stamp = rule(
    impl = _stamp_impl,
    attrs = {"salt": attrs.source()},
)

def _stamp_test_impl(ctx: AnalysisContext) -> list[Provider]:
    """Generates a tiny shell test asserting the stamped output starts with `salt-`."""
    script = ctx.actions.declare_output("check.sh")
    ctx.actions.run(
        [
            "sh",
            "-c",
            'printf \'#!/bin/sh\ngrep -q "^salt-" "$1"\n\' > "$1" && chmod +x "$1"',
            "--",
            script.as_output(),
        ],
        category = "gen_test",
    )
    return [
        DefaultInfo(default_output = script),
        ExternalRunnerTestInfo(
            type = "custom",
            command = [script, ctx.attrs.dep[DefaultInfo].default_outputs[0]],
        ),
    ]

stamp_test = rule(
    impl = _stamp_test_impl,
    attrs = {"dep": attrs.dep()},
)
