# 用原命令采集模型调用

UniLLMAPI 0.3.0 提供 Bash 和 Zsh 终端接入。采集器运行时，照常输入 `codex`、`claude` 或 `qwen`，新启动的客户端会把模型请求发给本机采集器。采集器停止后，新启动的客户端直接使用原来的参数和环境。启动模式在每个 CLI 进程启动时确定。

## 首次启用

准备 Node.js 22.15 或更高版本及所需客户端，先确认要用的客户端能独立完成一次模型调用。从任意目录安装 UniLLMAPI。如果已有源码，可以在源码目录依次运行 `npm ci` 和 `npm link`。

```sh
npm install --global git+https://github.com/Roger-Lv/uniLLMAPI.git
unillmapi --version
```

在当前终端执行下面一行，立即启用。要让新开的终端自动启用，把同一行添加到 `~/.zshrc`（Zsh）或 `~/.bashrc`（Bash）。Bash 登录终端需从登录启动文件加载 `~/.bashrc`。已经打开的其他终端各执行一次即可。

```sh
if command -v unillmapi >/dev/null 2>&1; then eval "$(command unillmapi shell-hook)"; fi
```

`unillmapi shell-hook` 可单独运行以查看脚本。脚本为已安装的客户端定义当前 shell 的命令函数，保留已有的同名函数。可用 `type codex`、`type claude`、`type qwen` 查看实际解析结果。Claude Code 的原生命令是 `claude`。

## 每天怎么用

1. 运行 `unillmapi start`。用 `unillmapi status` 核对面板地址、记录目录和各客户端上游。
2. 在平常的项目目录运行客户端并发送消息。终端会打印 `本次调用面板 http://127.0.0.1:9428/?run=…`，链接只显示这次运行。
3. 选中一条记录。「请求体」显示客户端发送的 JSON，「原始响应」显示 JSON 或 SSE 事件，「返回文本」显示拼接后的模型文本。「下载」保存原始消息体字节。多轮请求分别列出。
4. 用完后退出已接入的 CLI，然后执行 `unillmapi stop`。已有记录保留，下次启动采集器后可以继续查看。已经打开的 CLI 若还要继续使用原上游，需退出并重新启动。

默认面板为[本机调用工作台](http://127.0.0.1:9428/)。模型提示词、代码和工具结果可能出现在完整消息体中。需要查看采集文件位置时，以 `unillmapi status` 输出为准。

## 三个命令示例

从下面选择一个客户端。它们都可以在已经加载终端接入的同一个终端中运行。

| 客户端 | 直接进入交互模式 | 发一条便于在面板核对的消息 | 通常看到的端点 |
| --- | --- | --- | --- |
| Codex CLI | `codex` | `codex exec --skip-git-repo-check "只回复 AUTO_CAPTURE_OK"` | `/responses` |
| Claude Code | `claude` | `claude -p "只回复 CLAUDE_CAPTURE_OK"` | `/v1/messages` |
| Qwen Code | `qwen` | `qwen "只回复 QWEN_CAPTURE_OK"` | `/chat/completions` |

Codex 默认使用 ChatGPT 登录和 HTTP/SSE。Codex 使用 API Key 或自建服务时，应先配置采集器的 `codex.auth` 和 `codex.upstream`。Claude Code 可复用 `ANTHROPIC_BASE_URL`。Qwen 采集使用 OpenAI 兼容 API Key 模式，需要与上游匹配的模型和凭据。安装 Qwen CLI 可用 `npm install --global @qwen-code/qwen-code`。自建或不同区域的服务请参见 [README 的上游配置](../README.md#自定义上游)。

新安装的 Qwen 可以先运行 `qwen` 完成认证。若已有兼容端点的 API Key，可在启动客户端的终端设置 `OPENAI_API_KEY` 和 `OPENAI_MODEL`。使用其他区域或网关时，先设置与这把 Key 匹配的 `OPENAI_BASE_URL`，再启动采集器与客户端。已选择 Qwen OAuth、订阅登录或模型专属基地址的客户端会按原方式运行，终端会提示这次跳过采集。

## 两次云端调用在面板中是什么样

在已加载接入脚本的新 Zsh 中直接运行 Codex CLI 和 Claude Code，使用本机已配置的登录或上游。两次调用均返回 HTTP 200。表中大小为面板「下载」提供的原始消息体字节数。

| 客户端 | 请求路径 | 请求体 | 响应体 | 终端与面板「返回文本」 |
| --- | --- | ---: | ---: | --- |
| Codex CLI | `POST /responses` | 84,875 B | 59,030 B | `AUTO_CAPTURE_OK` |
| Claude Code | `POST /v1/messages` | 11,043 B | 3,168 B | `CLAUDE_CAPTURE_OK` |

在 Codex 记录的请求体中搜索 `AUTO_CAPTURE_OK`，可以找到下面这段用户输入。完整请求还包含模型名和客户端提供的上下文。

```json
{"type":"input_text","text":"Reply with exactly AUTO_CAPTURE_OK. Do not use tools."}
```

在同一条记录的原始响应中搜索 `response.output_text.delta`，按顺序能看到三个文本增量 `AUTO`、`_CAPTURE`、`_OK`。面板把它们拼成终端显示的 `AUTO_CAPTURE_OK`。Claude 这次的响应通过 `content_block_delta` 事件返回，最后一个文本增量是 `_OK`。事件切分和消息体大小会随调用变化。

## 同一终端的开关实测

在 macOS 的同一个 Zsh 进程中一次加载接入脚本，分别在启动前、运行中和停止后执行相同的三个原生 CLI 命令。三个真实客户端均使用本机测试上游和测试凭据。测试使用 Codex CLI 0.147.0、Claude Code 2.1.309、Qwen Code 0.29.3。Qwen 的云端账号调用需要另行配置匹配的 API Key。

| 服务状态 | Claude Code 发出的请求 | Codex 发出的请求 | Qwen Code 发出的请求 | 采集器新增记录 |
| --- | ---: | ---: | ---: | ---: |
| 启动前 | 1 | 1 | 2 | 0 |
| 执行 `unillmapi start` 后 | 1 | 1 | 2 | 4 |
| 执行 `unillmapi stop` 后 | 1 | 1 | 2 | 0 |

采集期间的四条记录都通过了逐字节 SHA-256 比对。Qwen Code 此次对同一条用户消息发起两次模型请求，面板中同一运行链接下可以看到两条记录。每轮请求数会随模型和客户端行为变化。

## 常见问题

- **新终端能抓，旧窗口抓不到。** 在旧窗口执行一次「首次启用」中的加载命令，再启动新的 CLI。已经在运行的客户端沿用启动时选定的地址。
- **面板没有记录。** 用 `type codex` 等检查命令是否进入终端函数，再看 `unillmapi status`。绝对路径、`command codex` 和程序直接创建的子进程可绕过 shell 函数。单次显式接入可用 `unillmapi run codex`。
- **想临时直连一次。** 运行 `command codex`、`command claude` 或 `command qwen`，可以在当前终端跳过接入函数。
- **使用特殊配置时提示“此次按原命令启动”。** 自动模式会保留显式指定的 Codex provider/profile、Claude `--settings`、Qwen 基地址或其他认证模式，并在标准错误中说明此次直连。采集器离线、配置失效或指定端口被其他服务占用时，原客户端仍能启动。
- **CLI 直连正常，采集时提示上游连接失败。** 核对面板中的上游和本机网络。采集器在启动时读取 `HTTPS_PROXY` / `ALL_PROXY`、`NO_PROXY`，在 macOS 也可以沿用系统的固定 HTTPS 代理。使用 PAC、SOCKS 或代理自动发现时，可向采集器提供可用的 HTTP(S) 出口地址后重启。
- **如何永久关闭。** 从 shell 启动文件删除加载 `unillmapi shell-hook` 的那一行，然后新开终端。需要停止后台服务时运行 `unillmapi stop`。
