# SandboxNode

## 原理

项目由 Node.js、sing-box 和 cloudflared 组成一个 Docker 容器。Node.js 提供状态页并生成订阅内容；sing-box 在容器内的 `127.0.0.1:3001` 接收 VLESS over WebSocket 连接；cloudflared 将隧道连接转发到该端口。容器的 `3000` 端口用于状态页和订阅接口。

默认访问订阅接口时返回所有生成节点的明文 VLESS URI，不做 Base64 编码，每行一条节点 URI。带有 Clash 或 sing-box 客户端标识的请求仍会按原有逻辑返回对应格式；也可以通过 `?target=clash` 或 `?target=singbox` 显式指定。YAML/JSON 配置同样包含所有生成的入口。

## 如何使用

1. 使用 Docker 构建镜像，或从自己的镜像仓库拉取已构建的镜像。
2. 启动容器时必须设置 `UUID`。为避免公开固定凭据，程序没有内置 UUID 默认值；若使用固定隧道，再设置 `ARGO_TOKEN` 和 `ARGO_DOMAIN`，否则这两个变量保持默认空值，程序会启动临时隧道。

```sh
docker run -d --name sandboxnode \
  -p 3000:3000 \
  -e UUID=替换为自己的UUID \
  -e ARGO_TOKEN=固定隧道令牌 \
  -e ARGO_DOMAIN=自己的域名 \
  ghcr.io/OWNER/IMAGE:latest
```

3. 打开 `http://服务器地址:3000/` 查看状态页。订阅地址为 `http://服务器地址:3000/<UUID>`，其中 `<UUID>` 替换为运行时设置的 `UUID`。`/healthz` 用于健康检查。
4. 固定隧道的入口应指向容器内的 `http://127.0.0.1:3001`。状态页也会显示这条配置提示。

访问订阅地址的人能够读取生成的节点信息；请设置自己的 UUID，并妥善保管完整订阅地址。`UUID` 同时用于节点身份和订阅路径，不再需要单独的订阅令牌变量。

## 可配置环境变量

容器环境中的同名变量会覆盖程序默认值；`UUID` 没有默认值，必须在启动容器时提供。

| 变量 | 默认值 | 用途 |
|---|---|---|
| `UUID` | 无，启动必填 | VLESS 身份，同时作为订阅路径凭据。必须设置为自己的 UUID。 |
| `ARGO_TOKEN` | 空 | 固定隧道令牌；留空时启动临时隧道。 |
| `ARGO_DOMAIN` | 空 | 固定隧道域名；设置 `ARGO_TOKEN` 时必须同时设置。 |
| `SUB_PATH` | 空 | 可选订阅路径前缀；默认路径为 `/<UUID>`，例如设为 `/custom` 后路径为 `/custom/<UUID>`。 |
| `NODE_NAME` | `SandboxNode` | 生成的节点名称前缀。 |
| `WS_PATH` | `/ws` | WebSocket 路径，服务端和生成内容共用。 |
| `PUBLIC_PORTS` | `443` | 生成备用入口使用的端口，多个值以逗号分隔。 |
| `CF_HOSTS` | `www.visa.com,demo.axisnow.dev,saas.sin.fan` | 入口列表，格式为 `域名[:端口][#名称]`，多个值以逗号分隔；设置为 `off` 可关闭。 |
| `PUBLIC_HOST` | 空 | 强制指定生成内容中的域名；空值时使用隧道域名。 |
| `MULTIPLEX` | `1` | 是否启用服务端多路复用；`1`、`true`、`yes`、`on` 表示开启。 |
| `TUNNEL_PROTOCOL` | `auto` | 隧道协议，通过 cloudflared 的 `--protocol` 参数传入；可选 `auto`、`http2` 或 `quic`。 |
| `TUNNEL_IP_VERSION` | `4` | 隧道边缘 IP 版本，可选 `4`、`6` 或 `auto`。 |
| `PORT` | `3000` | Node.js HTTP 服务监听端口。 |
| `DISABLE_SINGBOX` | 空 | 设为 `1`、`true`、`yes` 或 `on` 时跳过 sing-box，主要用于测试。 |
| `DISABLE_TUNNEL` | 空 | 设为 `1`、`true`、`yes` 或 `on` 时跳过 cloudflared，主要用于测试。 |
| `SINGBOX_BIN` | `/usr/local/bin/sing-box` | sing-box 可执行文件路径。 |
| `CLOUDFLARED_BIN` | `/usr/local/bin/cloudflared` | cloudflared 可执行文件路径。 |
| `RUN_DIR` | `/tmp` | 保存运行时 sing-box 配置文件的目录。 |
| `NODE_ENV` | `production` | Node.js 运行环境标识，由 Dockerfile 设置。 |
| `TZ` | `Asia/Shanghai` | 容器时区，由 Dockerfile 设置。 |
| `NODE_OPTIONS` | `--max-old-space-size=64` | Node.js 启动选项，由 Dockerfile 设置。 |

数据服务端口固定为 `3001`，WebSocket early data 固定为 `2048` 字节，不单独配置。
