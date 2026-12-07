# 本地 API

## 基础信息

- 默认地址：`http://127.0.0.1:17888`
- 当前接口版本：`0.1.30`
- 默认认证：`Authorization: Bearer local-doubao-key`
- 除 `/health` 外，其余接口均需要 Bearer Token。
- 建议在“配置管理”中修改默认 API Key。

## 健康检查

```http
GET /health
```

## 查询账号

```http
GET /api/accounts
Authorization: Bearer <api-key>
```

## 提交视频生成

```http
POST /api/generate
Authorization: Bearer <api-key>
Content-Type: multipart/form-data
```

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 视频提示词 |
| `model` | 否 | `seedance_2_0_mini` 或 `seedance_2_0_fast` |
| `referenceImage` | 否 | 上传的参考图片文件，可重复提交多个（作为多参考图传给豆包生成） |
| `referenceImagePath` | 否 | 本机参考图片绝对路径，可填写多个（JSON 数组或逗号分隔） |
| `referenceImageUrl` | 否 | 可下载的参考图片 URL |
| `callbackUrl` | 否 | 状态变化时接收 JSON 的回调地址 |
| `source` | 否 | 请求来源名称 |
| `duration` | 否 | 视频时长，`4s`–`15s`，如 `10s`。与 `aspectRatio` 必须成对传入，都不传时沿用豆包默认参数 |
| `aspectRatio` | 否 | 视频比例，`1:1` / `3:4` / `4:3` / `9:16` / `16:9` / `21:9`。与 `duration` 必须成对传入 |

多参考图限制：最多 `10` 张，单张大小不超过 `5MB`。超出任一限制时接口返回 HTTP 400 并提示具体原因。重复提交 `referenceImage` 字段或 `referenceImagePath` 数组（最多 10 项）均会被收集为参考图列表，依次上传至豆包。

时长与比例是**成对的可选参数**：要么两个都不传（沿用豆包默认参数，行为与此前完全一致），要么两个都传。只传其中一个时接口返回 HTTP 400 `duration and aspectRatio must be provided together` —— 只传一个会让调用方以为另一个也按预期配置了，实际拿到的是豆包自己的默认值。传入但不在白名单内（如 `30s`、`1:2`）时返回 400（`unsupported duration` / `unsupported aspectRatio`），同样不会静默忽略。

配置过程遵循「只点击页面可见控件 + 每次点击后回读校验」：比例通过创作栏「比例 · 时长」组合控件选择精确选项，时长通过滑杆用真实键盘事件驱动（`Home` 回到 4s，每次右移加 1 秒）。任一步回读不到目标值、或出现会员 / 登录拦截，任务立即失败并退回预扣额度，不会带着不受控的参数提交。

`GET /api/requests/:requestId` 与回调报文会回显 `duration`、`aspectRatio`（未指定时为 `null`）。

生成请求固定执行最终 MP4 结果验证。去水印失败、平台不支持或没有取得可播放 MP4 时，任务状态为 `failed`。

Gemini 账号与图片任务必须走代理。未在「配置管理 → Gemini 代理地址」中填写有效代理时，账号窗口与图片任务都会直接失败，不会直连。

## OpenAI 兼容图片生成接口

```http
POST /v1/images/generations
Authorization: Bearer <api-key>
Content-Type: application/json
```

请求体（OpenAI Images API 风格）：

```json
{
  "model": "gemini_image",
  "prompt": "一只戴着红色帽子的橘猫，卡通风格",
  "n": 1,
  "size": "1024x1024",
  "response_format": "url"
}
```

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 图片提示词 |
| `model` | 否 | 固定 `gemini_image`（可省略） |
| `n` | 否 | 图片数量，仅支持 `1` |
| `size` | 否 | OpenAI 风格像素尺寸 `WIDTHxHEIGHT` 或 `auto`；映射到 Gemini 比例：`1:1`、`3:4`、`4:3`、`9:16`、`16:9`。标准尺寸 `1536x1024` / `1024x1536` 分别为 `16:9` / `9:16`，其他尺寸按最近比例映射。不传或 `auto` 时用 Gemini 默认 |
| `aspect_ratio` | 否 | 本项目扩展字段，明确指定 `1:1`、`3:4`、`4:3`、`9:16`、`16:9`；与 `size` 同时提供且不一致时返回 400 |
| `response_format` | 否 | `url`（默认）返回可访问 URL，或 `b64_json` 返回 base64 |

推荐对比例有明确要求时同时传 `size` 与一致的 `aspect_ratio`，例如 `"size": "1024x1536", "aspect_ratio": "9:16"`。非标准尺寸的最近比例映射存在天然歧义，明确指定 `aspect_ratio` 可避免误解。

成功时同步返回（接口会阻塞等待生成完成）：

```json
{
  "created": 1730000000,
  "data": [
    { "url": "http://127.0.0.1:17888/v1/images/files/gemini-xxxxxxxx-0" }
  ]
}
```

`response_format: "b64_json"` 时返回：

```json
{
  "created": 1730000000,
  "data": [
    { "b64_json": "..." }
  ]
}
```

返回的 `url` 直接指向本服务内存中的图片字节，可立即用 `GET` 下载（无需鉴权）。失败时返回 OpenAI 风格错误：

```json
{ "error": { "message": "没有可用的 Gemini 账号，或剩余额度不足", "type": "server_error", "param": null, "code": null } }
```

## 查询任务状态

```http
GET /api/requests/:requestId
Authorization: Bearer <api-key>
```

状态：

| 状态 | 说明 |
| --- | --- |
| `accepted` | 已接收并进入队列 |
| `running` | 正在操作豆包或等待生成 |
| `success` | 已取得经过验证的 MP4 地址或本地 MP4 文件 |
| `failed` | 提交、生成、解析或 MP4 验证失败 |
| `stopped` | 任务已停止 |

## 恢复历史结果

```http
POST /api/requests/:requestId/retry-result
Authorization: Bearer <api-key>
```

该接口只重新查找并解析历史生成结果，不会再次提交视频生成，也不会重复扣除额度。

## 单独解析视频结果

```http
POST /api/watermark/parse
Authorization: Bearer <api-key>
Content-Type: application/json

{
  "url": "<supported-source-url>"
}
```

成功时返回经过验证的 `cleanVideoUrl`；失败时返回 HTTP 422 和 `status: "failed"`。

去水印服务存在短暂的资源准备延迟。程序会先验证返回地址确实是可播放 MP4，未就绪时使用短间隔重试；重试状态会按任务顺序异步通知回调，不会阻塞视频结果解析。

## 成功语义

外部接口不会把豆包分享页、聊天页或 thread 页面地址当作视频结果。只有满足以下任一条件才返回 `status: "success"`：

- `cleanVideoUrl` 是经过验证、可访问的 MP4 视频地址。
- `outputVideoPath` 是已经保存成功的本地 `.mp4` 文件路径。

## 作为 waoo-video 的 Provider 接入

waoo-video（`../waoo-video`）已内置 `doubao-pool` Provider，直接调用本接口，无需任何中间层：提交走 `POST /api/generate`，轮询走 `GET /api/requests/:requestId`，任务 id 封装成 `DOUBAO_POOL:VIDEO:<providerId>:<requestId>`。

在 waoo-video 侧配置 Provider 实例（apiKey 为本接口的 Bearer Token）：

| 环境变量 | 说明 | 默认 |
| --- | --- | --- |
| `PLATFORM_DOUBAO_POOL_API_KEY` | 本接口的 API Key | 无，必填 |
| `PLATFORM_DOUBAO_POOL_BASE_URL` | 本接口地址 | `http://127.0.0.1:17888` |

字段映射：

| waoo-video 入参 | 本接口字段 | 说明 |
| --- | --- | --- |
| `modelId: seedance_2_0_mini` / `seedance_2_0_fast` | `model` | 与本地模型 id 同名，无需转换 |
| `options.prompt` | `prompt` | 超过 4000 字符会被本接口 400 拒绝 |
| `options.duration`（整数秒） | `duration` | 只接受 4–15 |
| `options.aspectRatio` | `aspectRatio` | 只接受 `1:1` / `3:4` / `4:3` / `9:16` / `16:9` / `21:9` |
| `imageUrl`（首帧） | `referenceImage` 文件 | 公网 URL 与 `data:` URL 都由 waoo-video 侧解析后以 multipart `referenceImage` 上传 |
| `options.referenceImages`（参考图数组，最多 10 张） | `referenceImage` 文件（可重复） | 每张参考图作为一个 multipart `referenceImage` 部分依次上传 |
| — | `source` | 固定传 `waoo-video`，便于在本接口的日志里区分来源 |

接入约定：

- **时长与比例成对**：本接口要求两个参数同时出现或同时缺省。waoo-video 的任务信封只带时长，因此 Provider 在只收到一个时用默认值补齐（时长缺省 10 秒，比例缺省 `16:9`），不会丢弃已指定的那一个。
- **参考图**：Provider 声明 `text_to_video`、`first_frame` 与 `reference` 三种输入模式；参考图最多 10 张（与豆包界面一致），不声明尾帧、音频与视频参考。
- **分辨率不可控**：豆包自行决定输出档位，Provider 用单一占位档位计费，不会把分辨率下发到本接口。
- **没有取消接口**：Provider 不报告 `queued` 阶段，队列超时由 waoo-video 自身的生成超时兜底。
- **代理**：如果 waoo-video 配置了全局出站代理，`NO_PROXY` 必须包含池子地址，否则 `127.0.0.1` 的回环请求会被代理拦截。
- **结果**：只有 `status: "success"` 且 `cleanVideoUrl`（或 `outputVideoPath`）非空才算完成；`failed` / `stopped` 都会让 waoo-video 侧任务失败。
