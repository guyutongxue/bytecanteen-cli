---
name: bytecanteen
description: 字节食堂菜单查询 Skill。用户询问字节食堂、园区餐厅、今天或指定日期早午晚餐吃什么、按办公楼查菜单、搜索食堂楼宇，或希望把菜单生成 PNG/WebP/JPEG 图片时使用。通过 bytecanteen CLI 查询 SmartCanteen，使用用户手动指定的 Lark session 自动获取食堂会话；即使用户没有明确提到 CLI，只要目标是字节食堂菜单或楼宇检索，也应触发。
metadata:
  version: "1.1.0"
  author: "guyu.chan@bytedance.com"
---

# ByteCanteen

使用 `bytecanteen` CLI 查询字节 SmartCanteen 的楼宇和菜单。CLI 输出单行 JSON；向用户展示精炼后的结果，不要默认倾倒原始 JSON。

需要已安装的 CLI、Node.js 26+ 和网络连接。Lark session 由用户手动指定；菜单图片渲染仍使用 Puppeteer。

## 工作流

1. 运行 `bytecanteen auth status` 检查认证状态。
2. 如果 `smartcanteenSessionUsable` 为 `true`，可直接查询。如果食堂会话缺失或过期但 `larkSessionSaved` 为 `true`，也直接查询，CLI 会自动沿 Lark Mina → SmartCanteen login 链路换取并保存食堂会话。两者均不可用时，请用户在本机执行 `bytecanteen auth set-lark-session '<LARK_SESSION>'`，其中占位符替换为飞书网页 `session` Cookie 的实际值。
3. 如果用户没有给出明确楼名、园区名或地址，可使用环境变量 `DEFAULT_BYTECANTEEN_BUILDING_CODE` （若有）作为默认 building code。
4. 用户给出的是楼名、园区名或地址而非 building code 时，先用 `bytecanteen buildings` 搜索。
5. 只在结果唯一或存在明确精确匹配时继续；多个合理候选时列出名称、地址和 `mdmCode`，请用户选择。
6. 将日期解析为上海时区的 `YYYY-MM-DD`，将餐段映射为 `breakfast`、`lunch` 或 `dinner`，再查询菜单。
7. 按档口和菜品整理结果；没有菜单时说明接口返回的隐藏原因或该餐段暂无菜单。

## 命令

```bash
# 查看认证状态，不会输出凭证
bytecanteen auth status

# 用户在本机手动设置或更新飞书会话；替换占位符
bytecanteen auth set-lark-session '<LARK_SESSION>'

# 按楼名、园区名或地址关键词查 building code
bytecanteen buildings "2号楼" --page 1 --size 20

# 查询菜单；省略 --date 时使用上海当天
bytecanteen menu MDBD00000302 lunch
bytecanteen menu MDBD00000302 dinner --date 2026-08-04

# 同时生成菜单图片，命令仍会在 stdout 返回菜单 JSON
bytecanteen menu MDBD00000302 lunch --date 2026-08-04 --output /absolute/path/menu.webp
```

## 参数约定

- 设置 Lark session 会清除缓存的食堂 session 及过期时间；下一次菜单或楼宇查询自动换取新会话，无需手动设置食堂 session。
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
- 优先让用户在本机终端配置 Lark session，无需将凭证发送到对话中；用户已明确提供并要求配置时，可使用 `auth set-lark-session`。
- 食堂查询被拒绝认证时，CLI 会使用已保存的 Lark session 自动换取食堂会话并重试一次。若仍报错，展示错误；不要循环重试。
- Lark session 缺失或鉴权链路拒绝该会话时，请用户通过 `auth set-lark-session` 手动补充或更新；更新后重试原查询一次。
- `auth status` 只检查本地缓存，不验证 Lark session 是否有效。CLI 已移除 `auth login` 和浏览器会话获取功能。
- 如果 `bytecanteen` 不在 PATH，说明 CLI 未安装，不要猜测远程安装来源。
