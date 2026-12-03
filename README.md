# UniLLMAPI

在本机查看 Claude Code、Codex CLI 和 Qwen Code 的每次模型调用。选中一条记录，可以检查客户端发出的请求 JSON、上游返回的原始响应，以及从 SSE 事件拼接出的模型文本。一次对话触发多次模型请求时，每次请求都有独立记录。

## 快速开始

准备 Node.js 22.15 或更高版本，并安装要观察的 CLI。项目只使用 Node.js 标准库。

```sh
git clone https://github.com/Roger-Lv/uniLLMAPI.git
cd uniLLMAPI
npm start
```

打开 [本机面板](http://127.0.0.1:9428)。点击「示例数据」可以体验界面。要看自己的调用，在项目目录的另一个终端选择一条命令运行，然后在客户端发一条消息。

```sh
node bin/unillmapi.js run claude
node bin/unillmapi.js run codex
node bin/unillmapi.js run qwen
```

要在其他项目目录调用启动器，可以在安装目录执行一次 `npm link`，随后在目标目录运行 `unillmapi run claude` 等命令。启动器将后续参数交给原 CLI，如 `unillmapi run codex exec "回复 OK"`。本项目的 `qcode` 是 `qwen` 的命令别名，调用已安装的 Qwen Code。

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

采集覆盖经这些本地模型端点发出的请求。Codex 启动器关闭 WebSocket，Qwen 启动器使用 OpenAI 兼容 API Key 模式。已有独立模型配置的 Qwen 用户应确认所选模型实际使用面板中的基地址。Claude 的启动器占用 `--settings` 参数，需要传自己的设置时，可使用下方的手动接入方式。

## 自定义上游

在服务启动目录创建 `unillmapi.config.json`，也可通过 `UNILLMAPI_CONFIG` 指定文件的绝对路径。修改后重启服务。下例让 Codex 使用 OpenAI API Key，并将数据写到配置文件旁的隐藏目录。仅需配置要覆盖的字段。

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
| `GET /api/calls/<id>` | 元数据、请求和响应预览、提取的文本 |
| `GET /api/calls/<id>/request` | 原始请求体下载 |
| `GET /api/calls/<id>/response` | 原始响应体下载 |

## 验证

运行 `npm test` 可在本机以测试上游验证三种协议的字节一致性、并发、流式首包、压缩响应、错误与中断和重启后的记录恢复。测试使用 Node.js 自带的测试运行器。

## 许可证

项目采用 [MIT License](LICENSE)，源代码同步在 [GitHub](https://github.com/Roger-Lv/uniLLMAPI) 和 [Gitee](https://gitee.com/pkudataspace/unillmapi)。
