---
name: bytecanteen
description: 字节食堂菜单查询 Skill。用户询问字节食堂、园区餐厅、今天或指定日期早午晚餐吃什么、按办公楼查菜单、搜索食堂楼宇，或希望把菜单生成 PNG/WebP/JPEG 图片时使用。通过 bytecanteen CLI 查询 SmartCanteen；即使用户没有明确提到 CLI，只要目标是字节食堂菜单或楼宇检索，也应触发。
compatibility: Requires the bytecanteen CLI, Node.js 26+, network access, and an interactive browser for first-time Lark authentication.
metadata:
  version: "1.0.0"
  author: "guyu.chan@bytedance.com"
---

# ByteCanteen

使用 `bytecanteen` CLI 查询字节 SmartCanteen 的楼宇和菜单。CLI 输出单行 JSON；向用户展示精炼后的结果，不要默认倾倒原始 JSON。

## 工作流

1. 运行 `bytecanteen auth status` 检查认证状态。
2. 如果认证不可用，运行 `bytecanteen auth login`。该命令会打开浏览器；请用户在浏览器中完成飞书登录，命令会在获取会话后自动退出。
3. 如果用户没有给出明确楼名、园区名或地址，可使用环境变量 `DEFAULT_BYTECANTEEN_BUILDING_CODE` （若有）作为默认 building code。
3. 用户给出的是楼名、园区名或地址而非 building code 时，先用 `bytecanteen buildings` 搜索。
4. 只在结果唯一或存在明确精确匹配时继续；多个合理候选时列出名称、地址和 `mdmCode`，请用户选择。
5. 将日期解析为上海时区的 `YYYY-MM-DD`，将餐段映射为 `breakfast`、`lunch` 或 `dinner`，再查询菜单。
6. 按档口和菜品整理结果；没有菜单时说明接口返回的隐藏原因或该餐段暂无菜单。

## 命令

```bash
# 查看认证状态，不会输出凭证
bytecanteen auth status

# 首次登录或刷新失效的飞书会话
bytecanteen auth login

# 按楼名、园区名或地址关键词查 building code
bytecanteen buildings "2号楼" --page 1 --size 20

# 查询菜单；省略 --date 时使用上海当天
bytecanteen menu MDBD00000302 lunch
bytecanteen menu MDBD00000302 dinner --date 2026-08-04

# 同时生成菜单图片，命令仍会在 stdout 返回菜单 JSON
bytecanteen menu MDBD00000302 lunch --date 2026-08-04 --output /absolute/path/menu.webp
```

## 参数约定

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
- 不要主动使用 `auth set-lark-session` 或 `auth set-smartcanteen-session`；仅在用户明确提供会话并要求写入时使用。
- 查询出现 session、token、login、auth、登录、认证或会话错误时，先运行 `bytecanteen auth login`，然后只重试原查询一次。
- 浏览器登录需要用户交互；不要声称可以绕过登录。
- 如果 `bytecanteen` 不在 PATH，说明 CLI 未安装，不要猜测远程安装来源。
