---
name: bytecanteen
description: 字节食堂菜单查询与登录 Skill。用户询问字节食堂、园区餐厅、指定日期早午晚餐、按办公楼查菜单、搜索食堂楼宇、生成菜单图片，或需要保存和刷新 bytecanteen 的 Lark session 时使用。通过 bytecanteen CLI 扫码登录并查询 SmartCanteen；即使没有明确提到 CLI，只要目标是字节食堂菜单或楼宇检索，也应触发。
metadata:
  version: "1.2.0"
  author: "guyu.chan@bytedance.com"
---

# ByteCanteen

使用 `bytecanteen` CLI 查询字节 SmartCanteen 的楼宇和菜单。查询输出单行 JSON；登录的 `--json` 模式输出逐行 JSON 事件（NDJSON）。向用户展示精炼后的结果，不要默认倾倒原始 JSON。

需要已安装的 CLI、Node.js 26+ 和网络连接。扫码登录不需要浏览器；菜单图片渲染使用 Puppeteer。

## 工作流

1. 运行 `bytecanteen auth status` 检查认证状态。
2. 如果 `smartcanteenSessionUsable` 为 `true`，可直接查询。如果食堂会话缺失或过期但 `larkSessionSaved` 为 `true`，也直接查询，CLI 会自动沿 Lark Mina → SmartCanteen login 链路换取并保存食堂会话。两者均不可用时，按下方「扫码登录与刷新」运行 `auth login --json`。
3. 如果用户没有给出明确楼名、园区名或地址，可使用环境变量 `DEFAULT_BYTECANTEEN_BUILDING_CODE` （若有）作为默认 building code。
4. 用户给出的是楼名、园区名或地址而非 building code 时，先用 `bytecanteen buildings` 搜索。
5. 只在结果唯一或存在明确精确匹配时继续；多个合理候选时列出名称、地址和 `mdmCode`，请用户选择。
6. 将日期解析为上海时区的 `YYYY-MM-DD`，将餐段映射为 `breakfast`、`lunch` 或 `dinner`，再查询菜单。
7. 按档口和菜品整理结果；没有菜单时说明接口返回的隐藏原因或该餐段暂无菜单。

## 命令

```bash
# 查看认证状态，不会输出凭证
bytecanteen auth status

# 人类用户：终端显示二维码，扫码并在手机飞书确认
bytecanteen auth login

# Agent：输出二维码 PNG 路径和逐行状态事件
bytecanteen auth login --json --timeout-ms 180000

# 强制重新扫码，成功后替换旧会话
bytecanteen auth refresh --json --timeout-ms 180000

# 手动导入单个 session ID；使用本机私密文件通过 stdin 输入
bytecanteen auth set-lark-session --stdin < /absolute/path/private-session.txt

# 按楼名、园区名或地址关键词查 building code
bytecanteen buildings "2号楼" --page 1 --size 20

# 查询菜单；省略 --date 时使用上海当天
bytecanteen menu MDBD00000302 lunch
bytecanteen menu MDBD00000302 dinner --date 2026-08-04

# 同时生成菜单图片，命令仍会在 stdout 返回菜单 JSON
bytecanteen menu MDBD00000302 lunch --date 2026-08-04 --output /absolute/path/menu.webp
```

## 扫码登录与刷新

- `auth login` 先通过 Mina 校验保存的 Lark session；可用则直接返回 `complete` 且 `reused: true`。失效时尝试复用已保存 Cookie，仍不可用才创建二维码。
- `auth refresh` 始终创建新二维码，适用于会话被拒绝或用户要求重新登录、切换账号。这里的刷新是重新扫码认证，不保证无需用户操作就能延长会话。
- Agent 使用 `--json`，以可持续读取输出的进程方式运行。读取到 `event: "qr"` 后，立即向用户展示 `qrImagePath` 指向的 PNG，提示用手机飞书扫码并确认；保持原进程运行并继续读取事件。不要等命令退出才取图片，也不要再次启动登录来轮询状态。
- 事件可能依次出现 `qr`、`waiting`、`scanned`、`approved`、`complete`；复用会话时可能只有 `complete`。`approved` 只表示手机确认，收到 `complete` 才代表 Mina 校验及保存成功，随后继续原菜单或楼宇查询。
- `qr.expiresAt` 是本次命令的本地超时截止时间，服务端二维码可能更早过期。默认总超时 120000 ms、轮询间隔 1500 ms，可用 `--timeout-ms`、`--poll-interval-ms` 调整。
- `event: "error"` 包含 `code`、`message`，进程以非零状态退出。`QR_EXPIRED` / `TIMEOUT` 说明需重新扫码；`CANCELLED` 表示已取消。告知用户后结束本次尝试，不自动循环创建二维码。
- 二维码图片在成功、失败、超时或 SIGINT/SIGTERM 取消后删除。登录失败保留原有凭证。如果交互环境无法在进程运行时展示图片，让用户在本机终端运行 `bytecanteen auth login`。
- CLI 使用飞书 Cookie 的 **`session_list` 完整字符串值**，格式示例为 `XN0YXJ0-${uuidv4}-WVuZA`。它是单个不透明凭证，原样传给 Mina 的 `sessionid` 并保存；不要解析为 JSON，也不要使用 `session` Cookie。手动设置时传完整 Cookie 值，不含 `session_list=` 或其他 Cookie header 内容。需要更换账号时使用 `auth refresh`。

## 参数约定

- 保存新的 Lark session 会清除缓存的食堂 session 及过期时间；下一次菜单或楼宇查询自动换取新会话，无需手动设置食堂 session。仅复用已有 ID 不会清除缓存。手动设置同时清除旧 Cookie jar。
- 餐段只接受 `breakfast`、`lunch`、`dinner`。
- 日期只接受有效的 `YYYY-MM-DD`；相对日期按 `Asia/Shanghai` 解释。
- 图片扩展名只接受 `.png`、`.webp`、`.jpg`、`.jpeg`。
- 生成图片时优先使用绝对路径，并在回复中给出实际输出路径。
- 楼宇搜索默认 `--page 1 --size 20`；无结果时缩短关键词后再试一次。

## 输出处理

楼宇搜索返回 JSON 数组，主要字段为：

- `mdmCode`: 菜单查询使用的 building code
- `cityName`
- `regionName`
- `address`

菜单 JSON 的主要字段为：

- `buildingName` / `buildingCode`
- `mealTimeName`, `menuStartTime`, `menuEndTime`
- `menuSites`: 每个档口的 `siteLabel`、`boxMealItems`、`selfServiceItems`
- 菜品字段：`foodName`、`typeName`、`kindName`、`description`
- `hidingReason`: `menuSites` 为 `null` 时解释菜单不可见的原因

默认回复包含楼宇、日期、餐段和按档口整理的菜品。只有用户明确要求机器可读结果时，才返回完整 JSON。

## 安全与错误处理

- 不要在回复、日志或命令回显中暴露 Lark session 或 SmartCanteen token。
- 优先扫码登录，无需用户将凭证发送到对话中；手动导入优先 `auth set-lark-session --stdin`，避免凭证进入 shell 历史和进程参数。兼容旧命令 `auth set-lark-session '<ID>'`。
- 食堂查询被拒绝认证时，CLI 会使用已保存的 Lark session 自动换取食堂会话并重试一次。若仍报错，展示错误；不要循环重试。
- Lark session 缺失时使用 `auth login --json`；鉴权链路拒绝该会话时使用 `auth refresh --json`。更新成功后重试原查询一次。
- `auth status` 只检查本地缓存，不验证远端有效性；需要验证和恢复时运行 `auth login`。菜单查询不会隐式发起扫码流程。
- 凭证与 Feishu Cookie 保存在 `${XDG_STATE_HOME:-~/.local/state}/bytecanteen-bot/credentials.json`，目录权限 0700、文件权限 0600。不要读取并粘贴该文件到对话或日志。
- 如果 `bytecanteen` 不在 PATH，说明 CLI 未安装，不要猜测远程安装来源。
