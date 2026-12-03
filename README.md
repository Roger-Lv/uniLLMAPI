# UniLLMAPI

在本机查看 Claude Code、Codex CLI 和 Qwen Code 的每次模型调用。选中一条记录，可以检查客户端发出的请求 JSON、上游返回的原始响应，以及从 SSE 事件拼接出的模型文本。一次对话触发多次模型请求时，每次请求都有独立记录。

## 快速开始

准备 Node.js 22.15 或更高版本、Git，以及至少一个已配置好凭据的客户端。`codex`、`claude` 或 `qwen` 应能在终端单独运行。

**首次安装**，在终端执行一次。已有本地源码时，也可以在 UniLLMAPI 目录依次执行 `npm ci` 和 `npm link`。

```sh
npm install --global git+https://github.com/Roger-Lv/uniLLMAPI.git
```

**日常使用原命令**。在 Bash 或 Zsh 中加载一次终端接入，再启动采集器。要对以后新开的终端生效，将第一行加入自己的 shell 启动文件。

```sh
eval "$(command unillmapi shell-hook)"
unillmapi start
```

在自己的项目目录按平常方式运行 `codex`、`claude` 或 `qwen`。停止后台服务后，新启动的客户端会直接使用原来的配置。

```sh
codex exec --skip-git-repo-check "只回复 AUTO_CAPTURE_OK"
unillmapi stop
```

参见[终端自动采集使用文档和实测示例](docs/terminal-capture.md)。也可以单次使用显式启动器，例如 `unillmapi run claude`。显式启动器会在服务离线时自动启动它。

打开终端打印的 `http://127.0.0.1:9428/?run=…`，向客户端发一条消息，等请求出现在列表中。点击一条记录，依次查看「请求体」「原始响应」「返回文本」。在这个链接中，列表和指标都只统计本次运行；点「查看全部调用」或打开[本机面板首页](http://127.0.0.1:9428)即可查看历史。历史记录在客户端退出后仍可查看。运行链接打印到标准错误，原 CLI 的标准输出可继续用于脚本。

显式启动器的 `run qcode` 和 `run qwen` 都启动 Qwen Code，使用 OpenAI 兼容 API Key 模式。缺少 `qwen` 命令时，可通过 `npm install --global @qwen-code/qwen-code` 安装客户端。先在 CLI 的环境中设置对应服务的 `OPENAI_API_KEY`，第三方模型还需核对下方的上游配置。终端接入和显式启动器均对新启动的 CLI 进程生效。

### 管理后台服务

| 命令 | 用途 |
| --- | --- |
| `unillmapi start` | 单独启动面板，或显示已有服务地址 |
| `unillmapi status` | 查看面板地址、服务版本、实际记录目录、调用数及各客户端的上游地址 |
| `unillmapi stop` | 停止自动启动的后台服务，保留所有记录。仍有调用在转发时会提示稍后再试 |
| `unillmapi serve` | 在前台运行，使用 Ctrl+C 结束。已有的 `npm start` 用法也可继续使用 |

若终端提示找不到 `unillmapi`，可以直接使用源码中的启动器。在要分析的项目目录运行 `node /你的安装目录/uniLLMAPI/bin/unillmapi.js run codex`。如果面板没有记录，先用 `unillmapi status` 核对端口和上游，再确认打开的是当前终端打印的运行链接，以及 CLI 已实际发出一条模型请求。

## 采集方式

```text
CLI ──HTTP 请求──▶ 本机 UniLLMAPI ──▶ 已配置的模型服务
CLI ◀──JSON / SSE── 本机 UniLLMAPI ◀── 上游响应
                         │
                         └── 每次请求的 body、响应 body、元数据 → 本机面板
```

启动器仅为本次 CLI 进程指定模型基地址，不用安装根证书或编辑全局代理。采集器一边转发一边写入 HTTP 消息体，响应保留 SSE 原始事件顺序与分隔符，遇到内容压缩时保留压缩字节。TLS、HTTP 分帧和请求头不在采集范围内。CLI 重试或在工具调用后再次请求模型时，采集器会生成新记录。「同次运行」可筛选同一启动器进程发出的调用。

| 客户端 | 接入方式 | 上游配置 |
| --- | --- | --- |
| Claude Code | 通过本进程的 `ANTHROPIC_BASE_URL` 和 `--settings` 指向采集器，记录 `POST /v1/messages` | 优先读取项目配置中的 `claude.upstream`，其次是环境变量及 Claude 用户 settings 中的 `env.ANTHROPIC_BASE_URL`，默认使用 Anthropic |
| Codex CLI | 注册临时 Responses provider，使用 HTTP/SSE 记录 `POST /responses` | 默认使用已有 ChatGPT 登录。用 API Key 时配置 `codex.auth` 为 `api-key`，并在 CLI 进程中设置 `OPENAI_API_KEY` |
| Qwen Code | 选用 `openai` 认证模式，通过 `--openai-base-url` 记录 `POST /chat/completions` | 设置与模型匹配的 `OPENAI_API_KEY`，上游依次取 `qwen.upstream`、`OPENAI_BASE_URL`、DashScope 中国内地兼容端点 |

采集覆盖经这些本地模型端点发出的请求。Codex 启动器关闭 WebSocket，Qwen 启动器使用 OpenAI 兼容 API Key 模式。Qwen 使用 OAuth、订阅登录或独立模型基地址时，终端自动模式将保留原来的启动方式并提示此次跳过采集。Claude 的启动器占用 `--settings` 参数，需要传自己的设置时，可使用下方的手动接入方式。

### 已有模型网关

需要覆盖未加载终端接入脚本的客户端时，可在模型网关采集。若团队已有自己管理的模型 API 网关，可在网关的模型路由接入采集，客户端继续访问原地址。headless 启动和恢复已有 session 都可以沿用原命令，采集从接入后的新请求开始。接入时需保留原有出口代理、认证、模型协议及流式转发行为。

先确认「代理」的类型。提供 `/responses` 或 `/chat/completions` 的模型网关能处理 API 正文。仅用于 HTTPS CONNECT 隧道或 SOCKS 转发的出口代理所见的 HTTPS 正文仍是密文。桌面应用需要按它自己的 API 入口分别验证。

## 自定义上游

采集器访问 HTTPS 上游时支持 HTTP(S) 出口代理。后台启动时会读取 `HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY`（也支持小写）。没有显式设置出口代理的 macOS 会读取系统固定 HTTPS 代理和绕过列表。本机回环上游直接连接。更改出口代理后重启采集器。

需要在多个项目中复用配置时，将配置文件放在 `~/.unillmapi/config.json`，或用 `UNILLMAPI_CONFIG` 显式指定一个文件。后台自动启动默认使用这份配置，业务项目中的同名配置不会自动接管新服务的上游。前台 `serve` 和在 UniLLMAPI 安装目录启动时也支持 `unillmapi.config.json`。`UNILLMAPI_CONFIG` 优先级最高。修改后，用原端口执行 `unillmapi stop`，再执行 `unillmapi start`。前台服务则在原终端按 Ctrl+C 重启。下例让 Codex 使用 OpenAI API Key，并将数据写到配置文件旁的隐藏目录。仅需配置要覆盖的字段。

```json
{
  "data": ".unillmapi",
  "codex": {
    "auth": "api-key",
    "upstream": "https://api.openai.com/v1"
  }
}
```

完整配置示例见 [config.example.json](config.example.json)。若使用自建网关或其他区域的 DashScope，请填写原 CLI 实际使用且与其凭据匹配的 HTTPS 基地址。OpenAI 兼容上游通常包含 `/v1`，Claude 上游通常由其 SDK 追加 `/v1/messages`。

手动接入时，在**客户端**中把模型基地址指向下表地址。在**采集服务**中保留真实上游。若 SDK 自动追加端点路径，直接使用表中的基地址即可。

| 协议 | 客户端基地址 | SDK 追加的路径 |
| --- | --- | --- |
| Anthropic Messages | `http://127.0.0.1:9428/p/claude` | `/v1/messages` |
| OpenAI Responses | `http://127.0.0.1:9428/p/codex` | `/responses` |
| OpenAI Chat Completions | `http://127.0.0.1:9428/p/qwen` | `/chat/completions` |

`UNILLMAPI_PORT` 可覆盖默认端口 9428。使用自定义端口时，启动器也须使用同一端口。`UNILLMAPI_DATA` 可覆盖数据目录。

## 原始记录和面板

面板按时间列出请求，支持客户端筛选及按模型名、端点、状态码、调用 ID 或运行 ID 搜索。请求体标签格式化 JSON 以便阅读，「下载」提供实际记录的字节。原始响应保留工具调用、错误响应和流式事件。「返回文本」从已识别的事件中提取可读输出。单个消息体的解析预览上限为 8 MiB，长预览在页面中再截取前 48,000 个字符显示，完整文件可单独下载。

采集器只监听 `127.0.0.1`。默认记录目录是 `~/.unillmapi/calls/<调用 UUID>/`，每条记录包含 `request.body`、`response.body` 和 `meta.json`。连接在返回响应前中断时，响应文件可能为空或尚未创建。上游认证头仅在转发时使用。消息体本身可能包含代码、工具结果、系统指令以及用户输入的密钥，按原样保存在本机。记录会持续保留；清理时可停止服务，删除指定记录目录后重启。

| 本地只读 API | 返回内容 |
| --- | --- |
| `GET /api/calls?agent=claude&q=内容&offset=0` | 汇总指标及最多 100 条匹配记录 |
| `GET /api/calls?run=<运行 UUID>` | 本次运行的调用和汇总指标 |
| `GET /api/calls/<id>` | 元数据、请求和响应预览、提取的文本 |
| `GET /api/calls/<id>/request` | 原始请求体下载 |
| `GET /api/calls/<id>/response` | 原始响应体下载 |

## 验证

运行 `npm test` 可在本机以测试上游验证三种协议的字节一致性、并发、流式首包、压缩响应、错误与中断、重启后的记录恢复，以及启动器的并发启动、运行链接和后台启停。测试使用 Node.js 自带的测试运行器。

在源码目录运行 `npm run test:stability` 可做约一分钟的压力测试。测试使用独立端口和临时目录，同时保持三条 SSE 连接，发送 600 次短请求，并轮询面板。服务重启后逐条下载两侧消息体，与测试上游及客户端观察到的 SHA-256 校验。常规测试还覆盖流中强制结束采集进程、上游断连和超过 8 MiB 的原文下载。

异常退出后，服务会将已确认原进程结束的记录标为中断，并从现存文件恢复字节数。已落盘的响应保留，准确耗时未知时面板显示「—」。

## 许可证

项目采用 [MIT License](LICENSE)，源代码同步在 [GitHub](https://github.com/Roger-Lv/uniLLMAPI) 和 [Gitee](https://gitee.com/pkudataspace/unillmapi)。
