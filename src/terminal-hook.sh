# Source this hook in an interactive Bash or Zsh terminal.
function _unillmapi_launch_client {
  if command -v unillmapi >/dev/null 2>&1; then
    command unillmapi auto "$@"
  else
    command "$@"
  fi
}

# Keep existing functions and aliases when the hook is loaded again.
if command -v codex >/dev/null 2>&1 && ! typeset -f codex >/dev/null; then
  function codex { _unillmapi_launch_client 'codex' "$@"; }
fi
if command -v claude >/dev/null 2>&1 && ! typeset -f claude >/dev/null; then
  function claude { _unillmapi_launch_client 'claude' "$@"; }
fi
if command -v qwen >/dev/null 2>&1 && ! typeset -f qwen >/dev/null; then
  function qwen { _unillmapi_launch_client 'qwen' "$@"; }
fi
