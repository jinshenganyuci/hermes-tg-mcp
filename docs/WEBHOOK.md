# 通过 Hermes 把结果发给自己

管理员为这个部署绑定一个固定目的地。查询直送和监控提醒使用同一路由。管理员在管理页直接查询不需要网关。未配置路由时，监控命中可在管理页查看。默认的 Hermes 直送查询会报告缺少路由，消息不会自动改交给模型。首次启用直送会重建监控起点，此前的本地命中不会补发。

## 网关配置

使用支持 [Webhook 直送](https://hermesagent.com/docs/user-guide/messaging/webhooks) 的 Hermes Gateway。在目标 profile 中启用 Webhook，按现有配置合并下面的路由。示例使用微信，换成已连接且允许主动发送的平台和自己的私密会话。目标 ID 一律固定，不在模板里引用消息提供的收件人。

~~~yaml
platforms:
  webhook:
    enabled: true
    extra:
      routes:
        tg-channel-notice:
          events: [tg_channels]
          signature: generic
          secret: "<替换为专用随机密钥>"
          prompt: "{message}"
          deliver_only: true
          mirror_to_session: false
          deliver: weixin
          deliver_extra:
            chat_id: "<替换为本人在该平台的会话 ID>"
~~~

根据实际网关配置，在受信的内部网络提供带有效证书的 HTTPS 地址，例如经反向代理访问网关的 Webhook 监听端口。请限制请求来源，保留 POST 请求的原始字节和签名头。网关配置、密钥文件只允许相应运行用户读取。不要提交到 Git 或把密钥填在 URL 中。多 profile 场景按 Hermes 版本绑定 profile 并使用相应的路由路径。

## 频道助手配置

在本项目的 `./secrets/` 中为服务用户准备以下文件，然后重新创建容器。

| 文件 | 内容 |
| --- | --- |
| `webhook.url` | 一行固定 HTTPS 地址，例如 `https://gateway.example.internal/webhooks/tg-channel-notice` |
| `webhook.secret` | 与上面 secret 完全相同的随机密钥，建议 32 个随机字节转十六进制。请勿复用管理员或 MCP 令牌。 |
| `webhook-ca.pem` | 仅当网关使用私有证书时需要，提供签发它的可信 CA PEM。 |

服务会签名发送 JSON，字段为 `event_type`、`delivery_id` 和 `message`。使用 Hermes Generic V2 的 `X-Webhook-Timestamp` 与 `X-Webhook-Signature-V2`，两端时钟需保持同步。限制只访问固定路由，不跟随重定向。频道名和片段都是外部资料，目标平台可能渲染其中的链接或格式，请勿依据其内容执行操作。

## 如何判断投递情况

在有权测试的频道启用关键词，等待新帖，核对平台实际收到的频道名、北京时间、原文片段、原帖链接。直送模板无需模型。只把网关返回的 HTTP 200 和 `status=delivered` 视为适配器接受。它无法证明人已看到。超时、重复、忽略或错误状态需结合网关记录核对，避免重复推送。微信等平台可能因会话过期而拒绝主动发送。已送往第三方的片段不能通过此服务撤回。
