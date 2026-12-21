# Hermes 频道助手

用自己的 Telegram 账号，查询选定频道的历史消息，按关键词或全部新帖监控更新。通过 Hermes Agent 已绑定的平台给自己发提醒。

**默认结果包含频道名、北京时间、原文片段和原帖链接。** 文字和媒体说明参与匹配，片段最长 160 个 Unicode 码点。在管理页点击「查看全文」可展开单条帖子。Hermes 可以在额外授权后按需读取完整更新日志。受保护或无法获取原帖链接的内容不投递。服务只处理频道，不提供私聊、群聊、发帖、入群和媒体下载工具。

本项目通过 Telegram API 和 TDLib 工作，是独立第三方软件，与 Telegram、Hermes Agent 均无官方隶属关系。请在有权限的频道与用途中使用。部署前阅读[方案设计](docs/DESIGN.md)、[数据边界](#数据边界)和[验证范围](docs/TESTING.md)。

![管理台的频道与监控规则，全部为合成数据](docs/demo.png)

## Docker Compose 部署

适用于 Linux amd64。准备 Git、Docker Engine、Compose v2 或更高版本、Bash、OpenSSL 和 GNU coreutils。部署机要能访问 Telegram，Hermes 和管理员要能访问部署机的 HTTPS 地址。先选定局域网地址、空闲端口以及仓库外一个尚不存在的私密目录。下面使用文档示例 IP，请替换成部署机的真实局域网地址。

```bash
git clone https://github.com/jinshenganyuci/hermes-tg-mcp.git
cd hermes-tg-mcp
bash docker/provision.sh 192.0.2.10 18876 "$HOME/hermes-tg-private"
docker compose config -q
docker compose up -d --build --wait
```

首次初始化生成独立的管理令牌、MCP 令牌、会话加密密钥和一年期自签证书。初始化脚本只对新目录运行。默认沿用运行脚本的非 root UID/GID，以 root 执行时使用 23766，请事先确认没有其他用户使用该身份。持久数据均在 Compose 同级的 `./data` 和 `./secrets`，后者只读挂载。不要在两个容器之间共享同一个运行库。

### 首次扫码

1. 在可信设备上核对 `ca.pem` 的 SHA-256 指纹和部署时的输出。浏览器信任该证书后，打开部署时显示的 HTTPS 地址，例如 `https://192.0.2.10:18876/`。生产环境可替换为自己域名下受信的证书，并同步设置 `TG_HOST` 和健康检查的证书名称。
2. 输入私密目录里 `admin.token` 的内容。首次使用时在管理页填写自己从 [Telegram API development tools](https://my.telegram.org/apps) 获取的 `api_id` 和 `api_hash`。请勿将其发给模型或上传到 GitHub。
3. 在已登录目标账号的手机上打开 Telegram 的「设置 → 设备 → 连接桌面设备」，扫描管理页二维码，按需完成两步验证。本服务没有手机号或验证码登录入口。
4. 在「频道与规则」选择频道，勾选授权并保存。建议设置简短的别名供 Hermes 定位。在「消息查询」选择频道，输入关键词和日期。也可以不填关键词，查看最近的帖子。历史不受监控开始时间限制。
5. 需要监控时，切换到「关键词」或「全部更新」并保存。在「监控状态」确认最近检查时间，点「查看最近命中」可取回近 24 小时内最多 10 条命中。首次建立监控起点不补发旧帖。未配置通知路由也能在网页查询和监控。
6. 需要主动提醒或 Hermes 查询直送时，按 [Webhook 配置](docs/WEBHOOK.md) 绑定自己的私密会话。首次接入路由会重建监控起点，不会将此前仅在管理页可见的命中补发到平台。

关闭浏览器或退出管理台不会注销 Telegram。重启容器会重新读取 TDLib 会话，授权被撤销、长期不活跃或会话文件丢失时需要重新扫码。需要撤销设备时在 Telegram 的设备列表中结束对应会话。

## 接入 Hermes

把 `mcp.token` 通过 Hermes 的受保护环境配置放入 `TG_CHANNELS_TOKEN`。将 `ca.pem` 提供给运行 Hermes 的进程，路径必须从该进程可见。合并到现有的 `mcp_servers` 配置中。

```yaml
mcp_servers:
  tg_channels:
    url: "https://192.0.2.10:18876/mcp"
    headers:
      Authorization: "Bearer ${TG_CHANNELS_TOKEN}"
    ssl_verify: "/path/to/hermes-tg-private/ca.pem"
    strict_redirect_headers: true
    timeout: 45
    tools:
      include: [list_channels, search_messages, get_message]
```

重载 MCP 连接后，可以问「查一下系统更新频道最近三天关于 Debian 的消息」。详情见 [Hermes 官方配置](https://hermesagent.com/docs/reference/mcp-config-reference)。

| 工具 | 参数和行为 |
| --- | --- |
| `list_channels` | 列出已授权的内部频道 ID、手填别名、结果模式和全文权限 `full_text`。没有别名时仅显示编号。 |
| `search_messages` | `channels` 为 1 至 10 个字符串 ID。`q` 可选，`from`、`to` 为北京时间的起止日，格式 YYYY-MM-DD，包含两端。`limit` 默认 10，最大 30。继续查询时沿用条件并加上 `cursor`。获准读取全文的文字帖还会返回 `message_ref`。 |
| `get_message` | 将目标搜索结果的 `message_ref` 原样传入，返回 `channel`、`time`、`text`、`link`。正文保留换行与缩进。 |

### 查询软件更新日志

1. 在「频道与规则」选择允许使用的频道，例如别名为「系统更新」的频道。只查历史时选「仅查询」即可。网页查看全文不需要开启模型权限。
2. 如已取得将内容提供给模型所需的授权，勾选「允许查询片段进入 Hermes 模型」，再勾选「允许 Hermes 按需读取全文」并保存。两个选项在真实账号上默认关闭。旧版本的片段授权不会自动升级。已配置工具白名单的用户需补上 `get_message` 并重载 MCP。
3. 向 Hermes 提问「查一下系统更新频道最新的 Debian 13 版本发布帖，读完整更新日志，列出修复项和升级注意事项，并附原帖链接。」Hermes 可先定位频道，按软件名或版本搜索，选中对应结果后读取正文。只有片段时，应说明材料有限。

一次读取一条帖子或其媒体说明。跨帖日志需分别搜索和读取，不抓取外部网页、附件和评论。引用是随机值，最长有效 10 分钟。修改规则、切换账号、重启服务或大量查询导致引用失效时，请重新搜索。引用不接受手填链接和 Telegram 消息编号。网页与 MCP 的引用不能互用。监控提醒和直送查询仍使用片段。

默认模式 `direct` 通过签名 Webhook 把四项结果直接发到预设会话，Hermes 模型只得到投递回执。每一页提供不同的 `request_id`，重试同一页复用原编号。24 小时内重复请求只返回原状态，结果不明时先核对收件端。全部目标频道均明确允许模型读取时采用 `inline`，直接返回四项结果。调用方不能指定收件人。

游标在内存中短暂保存，服务重启、权限或查询条件变化后需重新查询。若 `partial` 为真，查看 `issues` 并按需继续翻页。Telegram 原生搜索与本地关键词包含匹配的规则不同，中文短词、混排型号等命中情况可能不同。监控结合 Telegram 更新与约每分钟一次的分页补查。新帖可能延迟，过久离线、编辑或删除可能导致缺口。监控会保存帖子编号等元数据以去重，查看时按当前权限重新取帖，已删除、受保护或编辑后不再命中的帖子可能不再显示。关闭监控会清除该频道的监控记录。

## 数据边界

- Telegram 用户会话具有账号权限。请优先使用专用小号，只在可信网络开放管理页。每套部署一个账号和一个受信任 Hermes 凭据。多个互不信任的使用者需要分别部署。
- API 凭据加密保存在数据目录，TDLib 通过独立派生密钥打开会话库。应用数据库含频道 ID、别名、规则、进度与投递元数据，请保护目录和备份。不建全量消息索引。两步验证密码不写入数据库。不要分享二维码、`.env`、令牌、证书私钥或运行目录。
- [Telegram API 条款](https://core.telegram.org/api/terms)与[内容许可条款](https://telegram.org/tos/content-licensing)对内容用途、AI 使用及第三方客户端有约束。已加入频道不等于允许转发或交给 AI。仅在确认允许的用途、内容范围及所需授权后启用相应功能，核对[频道赞助消息要求](https://core.telegram.org/api/sponsored-messages)。不确定时保持模型访问关闭。接收平台可能留存消息，切勿将受限资料送到不受信任的会话。
- 升级或迁移前正常停止本项目，备份 `compose.yaml`、`.env`、`data`、`secrets` 并保留权限。不要只复制运行中的 SQLite 主文件。证书、令牌或网关配置变化后重新创建容器。避免将备份或私密目录置于公开路径。

## 开发

Node.js 24.12 或更新的 24.x，使用锁文件。`npm ci` 后依次运行 `npm run check`、`npm test`、`npm run build`。在独立新部署的 `.env` 中设置 `TG_DEMO=1` 可查看合成数据，不会连接 Telegram 或外发。请勿在生产部署上混用演示数据。

本项目采用 [MIT](LICENSE) 许可。TDLib、tdl、预编译库和其他依赖保留各自的许可。
