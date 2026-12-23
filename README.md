# Hermes 频道助手

扫码登录自己的 Telegram 账号后，即可让 Hermes 搜索所有已加入且可读取的频道。直接说频道名、`@用户名` 或贴频道链接即可，无需逐个授权。可以让 Hermes 把频道附件存到指定子目录，也可以通过当前对话取回文件。需要提醒时再为指定频道开启监控。

搜索和提醒包含频道名、北京时间、原文片段和原帖链接。文字和媒体说明参与匹配，片段最长 160 个 Unicode 码点。管理页可点「查看全文」，Hermes 也能按需读取完整原帖。服务跳过受保护或无法获取原帖链接的内容，只处理频道。

本项目基于 Telegram API 和 TDLib，与 Telegram、Hermes Agent 无官方隶属关系。使用前请阅读[数据边界](#数据边界)。

![频道助手管理台，全部为合成数据](docs/demo.png)

## Docker Compose 部署

适用于 Linux amd64。安装 Git、Docker Engine、Compose v2、Bash、OpenSSL 和 GNU coreutils。部署机需能访问 Telegram，浏览器和 Hermes 需能访问服务的 HTTPS 地址。请把示例 IP 换成部署机实际使用的局域网 IP，并指定一个仓库外尚未创建的私密目录。

~~~bash
git clone https://github.com/jinshenganyuci/hermes-tg-mcp.git
cd hermes-tg-mcp
bash docker/provision.sh 192.0.2.10 18876 "$HOME/hermes-tg-private"
docker compose config -q
docker compose up -d --build --wait
~~~

脚本只在全新的部署目录运行，生成独立的管理令牌、MCP 令牌、会话密钥和一年期自签证书。容器沿用非 root 部署用户的 UID/GID。若以 root 运行脚本，默认使用 23766，请确认该身份未被占用。持久数据保存在 Compose 同级的 `./data`、`./downloads` 和 `./secrets`，后者只读挂载。一个运行目录只能由一个容器使用。

### 首次扫码

1. 在可信设备上核对 `ca.pem` 的 SHA-256 指纹与初始化输出。在浏览器信任该证书后打开初始化给出的 HTTPS 地址。使用自有证书时须同步设置 `TG_HOST`，并确保健康检查请求的 IP 也在证书中。
2. 用私密目录的 `admin.token` 登录管理台，填入从 [Telegram API development tools](https://my.telegram.org/apps) 获取的 `api_id` 和 `api_hash`。
3. 在手机 Telegram 中打开「设置 → 设备 → 连接桌面设备」，扫码并按提示完成两步验证。然后可直接在「消息查询」选频道查找帖子。

关闭浏览器或退出管理台不会退出 Telegram。重启容器会恢复本地 TDLib 会话。设备授权被撤销、长期不活跃或会话文件丢失后，可能需要重新扫码。

## 接入 Hermes

将私密目录的 `mcp.token` 内容写入 Hermes 的受保护环境变量 `TG_CHANNELS_TOKEN`。把 `ca.pem` 放到 Hermes 进程可以读取的位置，修改示例地址和证书路径。合并到现有的 `mcp_servers` 配置。

~~~yaml
mcp_servers:
  tg_channels:
    url: "https://192.0.2.10:18876/mcp"
    headers:
      Authorization: "Bearer ${TG_CHANNELS_TOKEN}"
    ssl_verify: "/path/to/hermes-tg-private/ca.pem"
    protocol: legacy
    strict_redirect_headers: true
    timeout: 45
    tools:
      include: [list_channels, search_messages, get_message, search_files, download_file, download_status, cancel_download]
~~~

重载 MCP 后就可以直接提问。详情见 [Hermes 官方配置](https://hermesagent.com/docs/reference/mcp-config-reference)。

> 查一下「系统更新」频道里最新的 Debian 版本发布帖。读取完整更新日志，列出修复和升级注意事项，再附上原帖链接。

| 工具 | 参数与行为 |
| --- | --- |
| `list_channels` | 列出可查询的已加入频道。可选 `q` 按频道名、用户名、别名或 ID 筛选。返回 `id`、`title`、`alias`，以及频道存在公开用户名时的 `username`。另保留 `mode: inline` 和 `full_text: true`。 |
| `search_messages` | `channels` 为 1 至 10 个频道，可传 ID、`@用户名`、`https://t.me/用户名`、唯一的频道名或别名。同名频道用 ID 区分。`q` 可省略，查看最近消息。`from`、`to` 可选，用北京时间的 `YYYY-MM-DD` 日期，含两端。`limit` 默认 10，最大 30。翻页沿用查询条件并传 `cursor`。有文字的结果可包含 `message_ref`。 |
| `get_message` | 将搜索结果中的 `message_ref` 原样传入，返回 `channel`、`time`、`text`、`link`。完整文字或媒体说明保留换行及缩进。 |

查询结果直接返回 Hermes，无需配置通知。全文引用最长有效 10 分钟，服务重启或引用失效时请重新搜索。网页与 MCP 的引用各自独立。查全文只读取一条帖子的文字或说明，下载附件需单独调用。若 `partial` 为真，查看 `issues` 并按需翻页。

## 下载频道文件

> 下载「系统更新」频道最新的 APK 到 软件/系统更新。

> 把「系统更新」频道的 更新说明.txt 下载给我。

第一个请求只在部署机保存文件。第二个请求先保存到 `./downloads/`，再由下面的可选工具准备当前对话的附件。请只在你信任的私人会话启用下载。频道消息、文件名和附件都可能含有不安全的内容，请勿让助手执行它们。

| 工具 | 行为 |
| --- | --- |
| `search_files` | 沿用 `search_messages` 的参数，按发布时间倒序，`q` 匹配文件名或配文中的连续字符串，忽略大小写。结果中的 `file` 含 `name`、`kind`、`size`（字节）和 `file_ref`。查旧文件时如返回 `cursor`，请保留原条件翻页。 |
| `download_file` | 使用 `file_ref`，最长 10 分钟内有效。可选 `folder` 填相对子目录，例如 `软件/系统更新`。返回 `download_id`、状态、进度和完成后的保存路径。 |
| `download_status` | 使用 `download_id` 等待完成。开始和查询均可传 `wait_seconds`，默认 8 秒，范围 0 至 20 秒。`downloading` 表示仍在后台下载，无需重新开始。 |
| `cancel_download` | 用 `download_id` 取消进行中的任务。已发布的文件会保留。 |

仅支持 Telegram 允许保存的原生附件，包括文档、照片、视频、音频、动画、语音和视频留言。无法获取精确大小的文件、受保护内容及外部下载链接会跳过。单个文件最大 4 GiB，同一账号同时下载一个文件，最长 2 小时。请为缓存和成品预留至少两倍文件空间及 64 MiB 余量。子目录支持文字、数字、下划线、连字符和中间的点。服务会清理文件名中的特殊字符，重名时加序号。已保存的文件不会自动删除，任务记录保留最近 200 条，最长一小时，服务重启或切换账号后失效。

### 让 Hermes 把文件发到当前对话

仅需要保存到 NAS 时可以跳过。将 [取件工具](docker/hermes_delivery.py) 放在 Hermes 自己的数据目录下，例如容器内的 `/opt/data/tg-delivery/hermes_delivery.py`。使用 Hermes 自带的 Python 和 MCP SDK。把同一份服务证书放入 `/opt/data/mcp-certs/tg_channels.crt`。在 `mcp_servers` 下与 `tg_channels` 并列添加下面的配置，按实际环境修改地址和路径。

~~~yaml
  tg_delivery:
    command: /opt/hermes/.venv/bin/python3
    args: ["-I", "-B", "/opt/data/tg-delivery/hermes_delivery.py"]
    env:
      HERMES_HOME: /opt/data
      TG_MCP_URL: "https://192.0.2.10:18876/mcp"
      TG_MCP_CA: /opt/data/mcp-certs/tg_channels.crt
      TG_CHANNELS_TOKEN: "${TG_CHANNELS_TOKEN}"
    protocol: legacy
    timeout: 210
    tools:
      include: [prepare_attachment]
      resources: false
      prompts: false
~~~

用户明确要求取回文件时，Hermes 用 `prepare_attachment(download_id)` 把成品取到自己的私有文档缓存，并在最终回复单独一行写入工具返回的 `MEDIA:` 指令。请留意当前平台的文件类型和大小限制，准备完成不代表已送达。若平台拒收，NAS 上的文件仍在。缓存副本按 Hermes 的本地策略管理。取件通过同一 HTTPS 端口、MCP 令牌和已完成的任务编号验证，不提供匿名链接，也无需在两个容器间共享文件系统。

### 从 0.3.x 升级

备份现有配置后更新源码，保留 `.env`、`data` 和 `secrets`。在 Compose 同级创建私有目录 `downloads`，权限设为 0700，属主与 `data` 相同。使用新版 Compose 的 `./downloads:/app/downloads` 挂载，确认镜像标签指向新版，执行 `docker compose up -d --build --wait`。不要重新执行初始化脚本。同步更新 Hermes 工具白名单，按需配置取件。升级后原有 MCP 令牌也可请求下载和取件，请妥善保管。

## 可选的监控

选好频道后，把监控设置为「关键词」或「全部更新」并保存。开始时记录当前进度，不补发旧帖。可在「监控状态」查看近 24 小时内最多 10 条近期命中。需要主动提醒时，按 [Webhook 配置](docs/WEBHOOK.md) 绑定自己的私密会话。首次接入路由不会补发此前的本地命中。

监控结合 Telegram 更新与约每分钟一次的补查。限流或网络波动会推迟检查，长期离线可能出现缺口。监控状态和别名的变更不会改变可查询的频道范围。

## 数据边界

- **从 0.3.0 起，持有 MCP 令牌的客户端能读取账号已加入且内容可读取的频道，包括私有频道。** 0.2.x 的逐频道查询和模型访问开关已取消。升级保留账号会话、别名和监控设置。升级前请确认已有令牌只交给自己的可信 Hermes，且已加入频道的内容适合提供给所用模型。旧版直送查询参数 `request_id` 已移除，Webhook 保留用于监控。
- 本项目面向单人部署。只在可信网络使用，妥善保管令牌与证书私钥。Telegram 会话库代表登录设备，账号凭据加密保存在运行目录。服务不会为查询建立全量消息索引，不保存两步验证密码。
- 遵守 [Telegram API 条款](https://core.telegram.org/api/terms)及其[内容许可条款](https://telegram.org/tos/content-licensing)。加入频道只赋予 Telegram 内的访问权限，外发或交给模型处理前请核对相应许可和[频道赞助消息要求](https://core.telegram.org/api/sponsored-messages)。模型或接收平台可能留存内容。
- 升级或迁移前请正常停止服务并保留 `compose.yaml`、`.env`、`data`、`downloads`、`secrets` 和文件权限。不要只复制运行中的 SQLite 主文件。备份不得放到公开目录。

## 开发

在 Linux amd64 上使用 Node.js 24.12 或更新的 24.x。运行 `npm ci`、`npm run check`、`npm test`、`npm run build`。在独立新部署的 `.env` 中设置 `TG_DEMO=1` 可使用合成数据，无需连接 Telegram，也不会外发消息。详见[方案设计](docs/DESIGN.md)和[验证步骤](docs/TESTING.md)。

本项目采用 [MIT](LICENSE) 许可。TDLib、tdl、预编译库和其他依赖保留各自的许可。
